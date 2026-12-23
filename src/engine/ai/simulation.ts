import { clearSight, settle } from '../surfaces';
import { Vector3 } from 'three';
import { advance, detour } from '../movement';
import type { Entity, SceneData } from '../scene';
import type { Zone } from '../world';
import type { NavDirector, NavEvent } from '../navigation/director';
import type { GameKeyStore } from '../gameplay/gameKeys';
import type { PlayerDataStore } from '../gameplay/playerData';
import { DialogueDirector, type DialogueAgentContext } from './dialogue';
import { FactBag } from './factBag';
import { appraiseStimulus, computeEmotionBaseline, decayEmotion, NpcMind, rollNpcTraits } from './mind';
import { SituationEvaluator } from './situations';
import { StimulusBus, type EmitStimulusOptions } from './stimulusBus';
import type {
  AiAgentConfig,
  DialoguePoolDefinition,
  NpcDialogueSpokenEvent,
  NpcTaskKind,
  NpcTraits,
  SavedNpcState,
  SituationDefinition,
  Stimulus,
  UtilityActionCandidate,
  Vec3,
} from './types';
import { evaluateUtility } from './utilityScorer';
import { resolveEntityAffordances } from './affordances';

const PERCEPTION_INTERVAL_SEC = 0.5;
const DEFAULT_SPEC: Required<
  Pick<
    AiAgentConfig,
    | 'enabled'
    | 'role'
    | 'dialogueRole'
    | 'sightRadius'
    | 'hearingRadius'
    | 'moveSpeed'
    | 'movementProfile'
    | 'decisionCooldown'
    | 'softmaxTemperature'
    | 'conspicuous'
    | 'useBuiltInLocomotion'
  >
> = {
  enabled: true,
  role: 'scout',
  dialogueRole: 'any',
  sightRadius: 18,
  hearingRadius: 28,
  moveSpeed: 3.6,
  movementProfile: 'human',
  decisionCooldown: 1.6,
  softmaxTemperature: 13,
  conspicuous: false,
  useBuiltInLocomotion: true,
};

function classifyRelationshipTier(value: number): string {
  if (value <= -7) return 'hatred';
  if (value <= -4) return 'strong_dislike';
  if (value < 0) return 'distrust';
  if (value < 1e-6) return 'neutral';
  if (value < 4) return 'acquaintance';
  if (value < 7) return 'friendly';
  if (value < 9) return 'trusted_ally';
  if (value < 10) return 'close_companion';
  return 'deep_bond';
}

export interface NpcAgent {
  entityId: string;
  spec: AiAgentConfig;
  traits: NpcTraits;
  hpRatio: number;
  mind: NpcMind;
  situations: SituationEvaluator;
  perceptionCooldown: number;
  decisionCooldown: number;
  nearbyThreats: number;
  nearbyAllies: number;
  currentAction?: UtilityActionCandidate;
  actionTimer: number;
  stuckTimer: number;
  lastPos?: Vec3;
}

export interface AiHostCallbacks {
  getZone: () => Zone;
  getScene: () => SceneData;
  getPlayers: () => { actorId: string; position: Vec3 }[];
  getPlayerData: () => PlayerDataStore;
  getGameKeys: () => GameKeyStore;
  maxSlope: number;
  onSituationEntered: (entityId: string, situation: SituationDefinition) => void;
  onNpcSpeak: (evt: NpcDialogueSpokenEvent) => void;
  onCollectCandidates: (entityId: string, agent: NpcAgent) => UtilityActionCandidate[];
  onDecision: (
    entityId: string,
    agent: NpcAgent,
    action: UtilityActionCandidate,
  ) => UtilityActionCandidate | null;
  onInteract: (actorEntityId: string, targetEntityId: string) => void;
  getArchetypeAi?: (archetypeId: string) => AiAgentConfig | undefined;
  /** Per-zone navigation director; absent on non-authoritative sides. */
  getNavDirector?: () => NavDirector | undefined;
}

/** Authoritative NPC & AI simulation manager running over Inkforge's heightfield and spatial grid. */
export class AiSimulationManager {
  readonly stimulusBus = new StimulusBus();
  readonly dialogueDirector = new DialogueDirector();
  private agents = new Map<string, NpcAgent>();
  private situations = new Map<string, SituationDefinition>();
  private dialoguePools = new Map<string, DialoguePoolDefinition>();
  private simTime = 0;

  constructor(private readonly host: AiHostCallbacks) {
    this.dialogueDirector.onDialogueSpoken = (evt) => {
      this.host.onNpcSpeak(evt);
    };
    // Defensive early registration when the host already exposes a director.
    // Integration (Simulation) wires `director.onNavEvent -> ai.handleNavEvent`.
    const director = this.host.getNavDirector?.();
    if (director) {
      const previous = director.onNavEvent;
      director.onNavEvent = (entityId, event) => {
        previous?.(entityId, event);
        this.handleNavEvent(entityId, event);
      };
    }
  }

  loadZoneDefinitions(zone: Zone): void {
    for (const [id, situation] of Object.entries(zone.ai?.situations ?? {})) {
      this.registerSituation({ ...situation, id });
    }
    for (const [id, pool] of Object.entries(zone.ai?.dialoguePools ?? {})) {
      this.registerDialoguePool({ ...pool, id });
    }
  }

  registerSituation(def: SituationDefinition): void {
    if (!def?.id) return;
    this.situations.set(def.id.toLowerCase(), structuredClone(def));
  }

  registerDialoguePool(def: DialoguePoolDefinition): void {
    if (!def?.id) return;
    this.dialoguePools.set(def.id.toLowerCase(), structuredClone(def));
  }

  getSituations(): SituationDefinition[] {
    return [...this.situations.values()].map((s) => structuredClone(s));
  }

  getDialoguePools(): DialoguePoolDefinition[] {
    return [...this.dialoguePools.values()].map((p) => structuredClone(p));
  }

  clearDefinitions(): void {
    this.situations.clear();
    this.dialoguePools.clear();
  }

  emitStimulus(kind: string, opts: EmitStimulusOptions = {}): Stimulus {
    return this.stimulusBus.emit(this.simTime, kind, opts);
  }

  resolveSocialId(entity: Entity, agent?: NpcAgent): string {
    if (agent?.spec.socialId?.trim()) return agent.spec.socialId.trim();
    for (const tag of entity.tags ?? []) {
      const low = tag.toLowerCase();
      if (low.startsWith('npc:') || low.startsWith('faction:')) return tag;
    }
    return entity.id;
  }

  private resolveFactionTag(entity: Entity): string | undefined {
    for (const tag of entity.tags ?? []) {
      if (tag.toLowerCase().startsWith('faction:')) return tag;
    }
    return undefined;
  }

  resolveEntityAi(entity: Entity): AiAgentConfig | undefined {
    const archAi = entity.npc ? this.host.getArchetypeAi?.(entity.npc) : undefined;
    if (entity.ai?.enabled === false) return undefined;
    if (!entity.ai?.enabled && !archAi?.enabled) return undefined;
    const traitBiases = {
      ...(archAi?.traitBiases ?? {}),
      ...(entity.ai?.traitBiases ?? {}),
    };
    return {
      ...DEFAULT_SPEC,
      ...(archAi ?? {}),
      ...(entity.ai ?? {}),
      ...(Object.keys(traitBiases).length ? { traitBiases } : {}),
      enabled: true,
    };
  }

  enableAgent(entity: Entity, spec?: Partial<AiAgentConfig>, writeToEntity = true): NpcAgent {
    const archAi = entity.npc ? this.host.getArchetypeAi?.(entity.npc) : undefined;
    const traitBiases = {
      ...(archAi?.traitBiases ?? {}),
      ...(entity.ai?.traitBiases ?? {}),
      ...(spec?.traitBiases ?? {}),
    };
    const merged: AiAgentConfig = {
      ...DEFAULT_SPEC,
      ...(archAi ?? {}),
      ...(entity.ai ?? {}),
      ...(spec ?? {}),
      ...(Object.keys(traitBiases).length ? { traitBiases } : {}),
      enabled: true,
    };
    if (writeToEntity) entity.ai = merged;

    const existing = this.agents.get(entity.id);
    if (existing) {
      existing.spec = merged;
      return existing;
    }

    const phase = NpcMind.phaseFromId(entity.id);
    const ev = new SituationEvaluator();
    ev.onSituationEntered = (actorId, sit) => {
      this.host.onSituationEntered(actorId, sit);
    };
    const agent: NpcAgent = {
      entityId: entity.id,
      spec: merged,
      traits: rollNpcTraits(merged.traitBiases),
      hpRatio: 1,
      mind: new NpcMind(),
      situations: ev,
      perceptionCooldown: phase,
      decisionCooldown: phase + (merged.decisionCooldown ?? DEFAULT_SPEC.decisionCooldown) * 0.5,
      nearbyThreats: 0,
      nearbyAllies: 0,
      actionTimer: 0,
      stuckTimer: 0,
    };
    this.agents.set(entity.id, agent);
    return agent;
  }

  disableAgent(entity: Entity): void {
    if (entity.ai) entity.ai.enabled = false;
    this.host.getNavDirector?.()?.cancel(entity.id, 'ai');
    this.agents.delete(entity.id);
  }

  getAgent(entityId: string): NpcAgent | undefined {
    return this.agents.get(entityId);
  }

  /**
   * Handle a navigation director event for an agent.
   * Integration wires `director.onNavEvent -> ai.handleNavEvent`.
   */
  handleNavEvent(entityId: string, event: NavEvent): void {
    // Only the AI's own intents drive AI bookkeeping: a Lua-issued intent may
    // never complete/fail/alter an AI task (and vice versa).
    if (event.owner !== 'ai') return;
    const agent = this.agents.get(entityId);
    if (!agent) return;
    // Built-in locomotion disabled: the AI does not react to navigation events.
    if ((agent.spec.useBuiltInLocomotion ?? true) === false) return;
    switch (event.kind) {
      case 'arrived': {
        if (agent.currentAction?.task === 'ApproachEntity') {
          const targetEntityId = agent.currentAction.targetEntityId;
          const scene = this.host.getScene();
          if (targetEntityId && scene.nodes.has(targetEntityId)) {
            const selfPos = scene.nodes.has(entityId)
              ? scene.position(entityId)
              : (agent.lastPos ?? { x: 0, y: 0, z: 0 });
            this.host.onInteract(entityId, targetEntityId);
            this.emitStimulus('entity_interacted', {
              tags: ['interaction'],
              worldPos: selfPos,
              radius: 14,
              intensity: 0.45,
              actorId: entityId,
              targetId: targetEntityId,
              entityId: targetEntityId,
            });
          }
        }
        agent.currentAction = { task: 'Idle', label: 'Idle', score: 0, durationSec: 0.8 };
        agent.actionTimer = 0.8;
        agent.stuckTimer = 0;
        break;
      }
      case 'failed': {
        agent.mind.emotion.frustration = Math.min(1, agent.mind.emotion.frustration + 0.15);
        agent.currentAction = { task: 'Idle', label: 'Idle', score: 0, durationSec: 0.8 };
        agent.actionTimer = 0.8;
        agent.stuckTimer = 0;
        break;
      }
      case 'replanned': {
        agent.mind.emotion.frustration = Math.min(1, agent.mind.emotion.frustration + 0.05);
        break;
      }
      case 'cancelled':
      default:
        break;
    }
  }

  syncEntities(): void {
    const scene = this.host.getScene();
    const director = this.host.getNavDirector?.();
    for (const entity of scene.nodes.values()) {
      const resolved = this.resolveEntityAi(entity);
      if (resolved) {
        this.enableAgent(entity, resolved, !!entity.ai?.enabled);
      } else if (this.agents.has(entity.id)) {
        // Still present in the scene but no longer AI-eligible: only the AI's
        // own intent is cancelled (a Lua-issued intent stays intact).
        director?.cancel(entity.id, 'ai');
        this.agents.delete(entity.id);
      }
    }
    for (const id of [...this.agents.keys()]) {
      if (!scene.nodes.has(id)) {
        // Entity removed from the scene: its record is torn down, so cancel
        // any intent owner (AI or Lua).
        director?.cancel(id);
        this.agents.delete(id);
      }
    }
  }

  hydrateState(saved: Record<string, SavedNpcState>): void {
    const scene = this.host.getScene();
    for (const [entityId, state] of Object.entries(saved)) {
      const entity = scene.nodes.get(entityId);
      const resolved = entity ? this.resolveEntityAi(entity) : undefined;
      if (!entity || !resolved) continue;
      const agent = this.enableAgent(
        entity,
        { ...resolved, ...state.spec, enabled: true },
        !!entity.ai?.enabled,
      );
      if (state.traits) agent.traits = { ...state.traits };
      if (typeof state.hpRatio === 'number' && Number.isFinite(state.hpRatio)) {
        agent.hpRatio = Math.min(1, Math.max(0, state.hpRatio));
      }
      if (state.mind) agent.mind.hydrate(state.mind);
    }
  }

  exportState(): Record<string, SavedNpcState> {
    const out: Record<string, SavedNpcState> = {};
    for (const [id, agent] of this.agents) {
      out[id] = {
        spec: structuredClone(agent.spec),
        traits: { ...agent.traits },
        hpRatio: agent.hpRatio,
        mind: agent.mind.createSnapshot(),
      };
    }
    return out;
  }

  private hasLineOfSight(from: Vec3, to: Vec3): boolean {
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const dist = Math.hypot(dx, dz);
    if (!clearSight(this.host.getScene(), from, to, 1.4)) return false;
    const terrain = this.host.getZone().terrain;
    const steps = Math.min(16, Math.max(2, Math.ceil(dist / 2)));
    const eyeFromY = from.y + 1.4;
    const eyeToY = to.y + 1.4;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const sx = from.x + dx * t;
      const sz = from.z + dz * t;
      const rayY = eyeFromY + (eyeToY - eyeFromY) * t;
      const sample = terrain.sample(sx, sz);
      if (sample && sample.y > rayY + 0.35) return false;
    }
    return true;
  }

  private isStimulusRelevant(agent: NpcAgent, selfPos: Vec3, s: Stimulus): boolean {
    if (
      s.actorId?.toLowerCase() === agent.entityId.toLowerCase() ||
      s.targetId?.toLowerCase() === agent.entityId.toLowerCase()
    ) {
      return true;
    }
    if (!s.worldPos) return false;
    const sight = agent.spec.sightRadius ?? DEFAULT_SPEC.sightRadius;
    const hear = agent.spec.hearingRadius ?? DEFAULT_SPEC.hearingRadius;
    const dx = selfPos.x - s.worldPos.x;
    const dy = selfPos.y - s.worldPos.y;
    const dz = selfPos.z - s.worldPos.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    const radSq = s.radius * s.radius;
    const maxRange = s.loud ? Math.max(hear * hear, radSq) : Math.min(sight * sight, radSq);
    return distSq <= maxRange;
  }

  buildFactBag(
    agent: NpcAgent,
    self: Entity,
    selfPos: Vec3,
    focusActorId?: string,
    focusName?: string,
    focusDistance = 0,
    focusTags?: string[],
  ): FactBag {
    const bag = new FactBag();
    const zone = this.host.getZone();
    bag.set('self.hpRatio', agent.hpRatio);
    bag.set('self.stress', agent.mind.emotion.stress);
    bag.set('self.excitement', agent.mind.emotion.excitement);
    bag.set('self.frustration', agent.mind.emotion.frustration);
    bag.set('self.boredom', agent.mind.emotion.boredom);
    bag.set('self.courage', agent.traits.courage);
    bag.set('self.curiosity', agent.traits.curiosity);
    bag.set('self.greed', agent.traits.greed);
    bag.set('self.patience', agent.traits.patience);
    bag.set('self.teamwork', agent.traits.teamwork);
    bag.set('self.role', agent.spec.role ?? DEFAULT_SPEC.role);
    bag.set('self.socialId', this.resolveSocialId(self, agent));
    bag.set('social.nearbyThreats', agent.nearbyThreats);
    bag.set('social.nearbyAllies', agent.nearbyAllies);

    for (const sitId of agent.mind.situations.keys()) bag.addTag(`situation:${sitId}`);
    for (const tag of self.tags ?? []) bag.addTag(tag);

    const sample = zone.terrain.sample(selfPos.x, selfPos.z);
    const waterDepth = zone.terrain.depthAt(selfPos.x, selfPos.z, zone.environment.water);
    const surfaceId = sample ? (zone.library.surfaces[sample.material]?.id ?? 'unknown') : 'unknown';
    bag.set('world.zone', zone.id);
    bag.set('world.height', sample?.y ?? selfPos.y);
    bag.set('world.slope', sample?.slope ?? 0);
    bag.set('world.surface', surfaceId);
    bag.set('world.biome', surfaceId);
    bag.set('world.waterDepth', waterDepth);
    bag.set('world.submerged', waterDepth > 0.25);

    if (focusName) {
      bag.set('focus.name', focusName);
      bag.set('focus.distance', focusDistance);
    }
    if (focusTags) {
      for (const tag of focusTags) bag.addTag(tag);
    }

    // Project world GameKeys
    for (const key of this.host.getGameKeys().list()) {
      bag.set(`world.key.${key.name}.state`, key.state);
      if (key.state !== 'consumed' && key.value !== undefined) {
        bag.set(`world.key.${key.name}`, key.value);
        if (key.value === true) bag.addTag(`world_key:${key.name}`);
      }
    }

    // Project realm-scoped PlayerData for a focused player (never ambient perception)
    if (focusActorId && focusActorId.trim()) {
      const pd = this.host.getPlayerData();
      const socialId = this.resolveSocialId(self, agent);
      bag.set('focus.actorId', focusActorId);

      const rels = pd.get(focusActorId, 'relationships', 'realm');
      const relMap =
        rels && typeof rels === 'object' && !Array.isArray(rels)
          ? (rels as Record<string, unknown>)
          : {};
      const relVal = typeof relMap[socialId] === 'number' ? (relMap[socialId] as number) : 0;
      const tier = classifyRelationshipTier(relVal);
      bag.set('social.relationship', relVal);
      bag.set('social.relationshipTier', tier);
      bag.addTag(`relationship_tier:${tier}`);

      const faction = this.resolveFactionTag(self);
      if (faction) {
        const fVal = typeof relMap[faction] === 'number' ? (relMap[faction] as number) : 0;
        bag.set('social.factionRelationship', fVal);
      }

      const lore = pd.get(focusActorId, 'lore_keys', 'realm');
      if (lore && typeof lore === 'object' && !Array.isArray(lore)) {
        for (const [k, v] of Object.entries(lore as Record<string, unknown>)) {
          if (typeof v === 'boolean') {
            bag.set(`player.lore.${k}`, v);
            if (v) bag.addTag(`player_lore:${k}`);
          }
        }
      }

      const events = pd.get(focusActorId, 'world_events', 'realm');
      if (events && typeof events === 'object' && !Array.isArray(events)) {
        for (const [k, v] of Object.entries(events as Record<string, unknown>)) {
          if (typeof v === 'number') {
            bag.set(`player.event.${k}`, v);
            if (v > 0) bag.addTag(`player_event:${k}`);
          }
        }
      }
    }

    return bag;
  }

  private perceive(agent: NpcAgent, self: Entity, selfPos: Vec3): void {
    const dt = Math.max(0, this.simTime - agent.mind.lastPerceptionAt);
    agent.mind.lastPerceptionAt = this.simTime;

    const scene = this.host.getScene();
    const sight = agent.spec.sightRadius ?? DEFAULT_SPEC.sightRadius;
    const hear = agent.spec.hearingRadius ?? DEFAULT_SPEC.hearingRadius;
    const sightSq = sight * sight;
    const queryRadius = Math.max(sight, hear);

    let nearbyThreats = 0;
    let nearbyAllies = 0;

    for (const otherId of scene.spatial.near(selfPos.x, selfPos.z, queryRadius)) {
      if (otherId === self.id) continue;
      const other = scene.nodes.get(otherId);
      if (!other || !scene.enabled.has(otherId)) continue;
      const otherPos = scene.position(otherId);
      const distSq =
        (selfPos.x - otherPos.x) ** 2 + (selfPos.y - otherPos.y) ** 2 + (selfPos.z - otherPos.z) ** 2;
      if (distSq > sightSq) continue;

      const conspicuous = Boolean(other.ai?.conspicuous);
      if (!conspicuous && !this.hasLineOfSight(selfPos, otherPos)) continue;

      agent.mind.noteEntity(other.id, other.prefab, otherPos, true, this.simTime);
      const tags = (other.tags ?? []).map((t) => t.toLowerCase());
      const danger = resolveEntityAffordances(this.host.getZone(), other).values.danger ?? 0;
      if (other.ai?.enabled || tags.includes('npc') || tags.includes('player')) {
        agent.mind.noteAcquaintance(other.id, other.name, this.simTime);
        if (tags.includes('hostile') || danger >= 0.5) nearbyThreats++;
        else nearbyAllies++;
      } else if (danger >= 0.6) {
        nearbyThreats++;
      }
    }

    // Also perceive connected players within sight
    for (const pl of this.host.getPlayers()) {
      const distSq =
        (selfPos.x - pl.position.x) ** 2 +
        (selfPos.y - pl.position.y) ** 2 +
        (selfPos.z - pl.position.z) ** 2;
      if (distSq > sightSq) continue;
      if (!this.hasLineOfSight(selfPos, pl.position)) continue;
      agent.mind.noteEntity(pl.actorId, 'player', pl.position, true, this.simTime);
      agent.mind.noteAcquaintance(pl.actorId, pl.actorId, this.simTime);
      nearbyAllies++;
    }

    agent.nearbyThreats = nearbyThreats;
    agent.nearbyAllies = nearbyAllies;

    const stimuli = this.stimulusBus.readSince(agent.mind.lastConsumedStimulusId);
    for (const s of stimuli) {
      if (s.id > agent.mind.lastConsumedStimulusId) agent.mind.lastConsumedStimulusId = s.id;
      if (!this.isStimulusRelevant(agent, selfPos, s)) continue;
      appraiseStimulus(agent.traits, agent.mind.emotion, s);
      if (s.kind.toLowerCase() !== 'situation_entered' && s.kind.toLowerCase() !== 'situation_ended') {
        const important =
          s.intensity >= 0.35 ||
          s.tags.some((t) =>
            ['threat', 'danger', 'reward', 'discovery', 'secret', 'loss'].includes(t.toLowerCase()),
          );
        if (important) {
          agent.mind.addMemory({
            at: s.at,
            kind: s.kind,
            salience: s.intensity,
            entityId: s.entityId,
            position: s.worldPos,
            tags: s.tags,
          });
        }
      }
    }

    const facts = this.buildFactBag(agent, self, selfPos);
    agent.decisionCooldown = agent.situations.evaluate(
      this.situations,
      agent.mind,
      facts,
      this.stimulusBus,
      self.id,
      selfPos,
      this.simTime,
      dt,
      agent.decisionCooldown,
    );

    decayEmotion(agent.mind.emotion, computeEmotionBaseline(agent.hpRatio), dt);
    agent.mind.recordPeaks();
    agent.mind.prune();
  }

  private routes = new WeakMap<NpcAgent, { until: number; path: Vec3[] }>();

  private profileNameFor(agent: NpcAgent): string {
    return agent.spec.movementProfile?.trim() || DEFAULT_SPEC.movementProfile;
  }

  /** Submit the navigation intent for a newly adopted task (once per decision). */
  private submitIntent(agent: NpcAgent, selfPos: Vec3, action: UtilityActionCandidate): void {
    // Built-in locomotion disabled: the AI never submits, replaces or cancels
    // any navigation intent (Lua/other intents stay untouched; stepLocomotion
    // clears any stale AI-owned intent).
    if ((agent.spec.useBuiltInLocomotion ?? true) === false) return;
    const director = this.host.getNavDirector?.();
    if (!director) return;
    const entityId = agent.entityId;
    const profileName = this.profileNameFor(agent);
    switch (action.task) {
      case 'Idle':
        director.cancel(entityId, 'ai');
        return;
      case 'Wander': {
        const radius = 8 + Math.random() * 8;
        // Reachability-proven sample around the agent's current standing point.
        const sampled = director.samplePointNear(selfPos.x, selfPos.z, radius, profileName, selfPos.y);
        const fallback = action.targetCoord
          ? director.groundPoint(action.targetCoord.x, action.targetCoord.z, action.targetCoord.y)
          : undefined;
        const dest = sampled ?? fallback;
        if (dest)
          director.moveToPoint(entityId, dest.x, dest.y, dest.z, {
            stopDistance: 0.7,
            profileName,
            owner: 'ai',
          });
        return;
      }
      case 'ApproachEntity':
      case 'Socialize': {
        if (action.targetEntityId) {
          director.moveToEntity(entityId, action.targetEntityId, {
            stopDistance: 1.8,
            profileName,
            owner: 'ai',
          });
        } else if (action.targetCoord) {
          const g = director.groundPoint(
            action.targetCoord.x,
            action.targetCoord.z,
            action.targetCoord.y,
          );
          director.moveToPoint(entityId, g.x, g.y, g.z, {
            stopDistance: 1.8,
            profileName,
            owner: 'ai',
          });
        }
        return;
      }
      case 'InteractEntity':
        director.cancel(entityId, 'ai');
        return;
      case 'InvestigateStimulus': {
        const target = action.targetCoord;
        if (target) {
          const g = director.groundPoint(target.x, target.z, target.y);
          director.moveToPoint(entityId, g.x, g.y, g.z, {
            stopDistance: 0.7,
            profileName,
            owner: 'ai',
          });
        }
        return;
      }
      case 'FleeDanger': {
        // Legacy locomotion overrode the away-point with the threat's live position
        // when targetEntityId was set, steering the NPC TOWARD the threat. The
        // director intent deliberately uses the scorer's away-point targetCoord only.
        const target = action.targetCoord;
        if (target) {
          const g = director.groundPoint(target.x, target.z, target.y);
          director.moveToPoint(entityId, g.x, g.y, g.z, {
            stopDistance: 0.7,
            profileName,
            owner: 'ai',
          });
        }
        return;
      }
    }
  }

  private stepLocomotion(agent: NpcAgent, self: Entity, selfPos: Vec3, dt: number): void {
    const graph = this.host.getScene();
    const grounded = settle(this.host.getZone(), graph, selfPos, dt);
    if (grounded !== selfPos && !self.parent) {
      Object.assign(self.transform, grounded);
      graph.refresh(self.id);
      selfPos = grounded;
    }
    const action = agent.currentAction;
    if (!action || action.task === 'Idle') return;
    if ((agent.spec.useBuiltInLocomotion ?? true) === false) {
      // Built-in locomotion disabled: only a stale AI-owned intent is cleared
      // so it cannot linger; a Lua-issued intent stays untouched.
      this.host.getNavDirector?.()?.cancel(agent.entityId, 'ai');
      return;
    }

    const director = this.host.getNavDirector?.();
    if (director) {
      const speed = agent.spec.moveSpeed ?? DEFAULT_SPEC.moveSpeed;
      const moved = director.follow(agent.entityId, self, dt, speed);
      if (moved) {
        const p = graph.position(self.id);
        agent.lastPos = { x: p.x, y: p.y, z: p.z };
      }
      return;
    }

    // Legacy steering fallback (used when no navigation director is available).
    const scene = this.host.getScene();
    const zone = this.host.getZone();
    let target = action.targetCoord;
    if (action.targetEntityId && scene.nodes.has(action.targetEntityId)) {
      target = scene.position(action.targetEntityId);
    }
    if (!target) return;

    const route = this.routes.get(agent);
    if (
      scene.solidRevision &&
      (!clearSight(scene, selfPos, target, 1) || Math.abs(target.y - selfPos.y) > 1.8)
    ) {
      if (!route || route.until < this.simTime)
        this.routes.set(agent, {
          until: this.simTime + 1.5,
          path: detour(zone, scene, selfPos, target),
        });
      const path = this.routes.get(agent)!.path;
      while (path.length && Math.hypot(path[0].x - selfPos.x, path[0].z - selfPos.z) < 0.28)
        path.shift();
      if (path.length) target = path[0];
    } else this.routes.delete(agent);
    const dx = target.x - selfPos.x;
    const dz = target.z - selfPos.z;
    const dist = Math.hypot(dx, dz);
    const stopDist = this.routes.get(agent)?.path.length ? 0 : action.targetEntityId ? 1.8 : 0.7;

    if (
      dist <= stopDist &&
      Math.abs(target.y - selfPos.y) < 1.8 &&
      clearSight(scene, selfPos, target, 1)
    ) {
      if (action.task === 'ApproachEntity' || action.task === 'InteractEntity') {
        if (action.targetEntityId && scene.nodes.has(action.targetEntityId)) {
          this.host.onInteract(self.id, action.targetEntityId);
          this.emitStimulus('entity_interacted', {
            tags: ['interaction'],
            worldPos: selfPos,
            radius: 14,
            intensity: 0.45,
            actorId: self.id,
            targetId: action.targetEntityId,
            entityId: action.targetEntityId,
          });
        }
      }
      agent.currentAction = { task: 'Idle', label: 'Idle', score: 0, durationSec: 0.8 };
      agent.actionTimer = 0.8;
      agent.stuckTimer = 0;
      return;
    }

    const speed = agent.spec.moveSpeed ?? DEFAULT_SPEC.moveSpeed;
    if (!dist) return;
    const stepLen = Math.min(dist, speed * dt);
    const next = advance(
      zone,
      scene,
      selfPos,
      (dx / dist) * stepLen,
      (dz / dist) * stepLen,
      this.host.maxSlope,
    );
    const moved = Math.hypot(next.x - selfPos.x, next.z - selfPos.z);
    if (moved < speed * dt * 0.15) {
      agent.stuckTimer += dt;
      if (agent.stuckTimer >= 1.5) {
        agent.mind.emotion.frustration = Math.min(1, agent.mind.emotion.frustration + 0.15);
        agent.actionTimer = 0;
        agent.stuckTimer = 0;
      }
      return;
    }
    agent.stuckTimer = 0;

    const v = new Vector3(next.x, next.y, next.z);
    if (self.parent) v.applyMatrix4(scene.world.get(self.parent)!.clone().invert());
    self.transform.x = v.x;
    self.transform.y = v.y;
    self.transform.z = v.z;
    self.transform.yaw = (Math.atan2(dx, dz) * 180) / Math.PI;
    scene.refresh(self.id);
    agent.lastPos = { x: next.x, y: next.y, z: next.z };
  }

  tick(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    this.simTime += dt;
    this.syncEntities();
    if (this.agents.size === 0) return;

    const scene = this.host.getScene();
    const dialogueAgents: DialogueAgentContext[] = [];
    const players = this.host.getPlayers();
    const playerSet = new Set(players.map((p) => p.actorId.toLowerCase()));

    for (const agent of this.agents.values()) {
      const self = scene.nodes.get(agent.entityId);
      if (!self || !scene.enabled.has(self.id)) continue;
      const selfPos = scene.position(self.id);

      agent.perceptionCooldown -= dt;
      if (agent.perceptionCooldown <= 0) {
        agent.perceptionCooldown = PERCEPTION_INTERVAL_SEC;
        this.perceive(agent, self, selfPos);
      }

      agent.decisionCooldown -= dt;
      agent.actionTimer -= dt;
      if (agent.decisionCooldown <= 0 && agent.actionTimer <= 0) {
        const extra = this.host.onCollectCandidates(self.id, agent);
        const chosen = evaluateUtility({
          selfId: self.id,
          position: selfPos,
          spec: agent.spec,
          traits: agent.traits,
          hpRatio: agent.hpRatio,
          mind: agent.mind,
          resolveEntity: (id) => {
            const e = scene.nodes.get(id);
            if (!e || !scene.enabled.has(id)) return undefined;
            return {
              id,
              name: e.name,
              position: scene.position(id),
              affordances: resolveEntityAffordances(this.host.getZone(), e).values,
            };
          },
          extraCandidates: extra,
        });
        const finalAction = this.host.onDecision(self.id, agent, chosen);
        if (finalAction) {
          agent.currentAction = finalAction;
          agent.actionTimer = Math.max(0.2, finalAction.durationSec ?? 2.5);
          if (finalAction.task === 'InteractEntity' && finalAction.targetEntityId) {
            this.host.onInteract(self.id, finalAction.targetEntityId);
          }
          this.submitIntent(agent, selfPos, finalAction);
        } else {
          agent.currentAction = undefined;
          agent.actionTimer = 0.5;
          this.host.getNavDirector?.()?.cancel(self.id, 'ai');
        }
        agent.decisionCooldown = agent.spec.decisionCooldown ?? DEFAULT_SPEC.decisionCooldown;
      }

      this.stepLocomotion(agent, self, selfPos, dt);

      dialogueAgents.push({
        entityId: self.id,
        name: self.name,
        position: scene.position(self.id),
        dialogueRole: agent.spec.dialogueRole ?? 'any',
        sightRadius: agent.spec.sightRadius ?? DEFAULT_SPEC.sightRadius,
        hearingRadius: agent.spec.hearingRadius ?? DEFAULT_SPEC.hearingRadius,
        traits: agent.traits,
        mind: agent.mind,
        buildFacts: (focusActorId, focusName, focusDistance, focusTags) =>
          this.buildFactBag(
            agent,
            self,
            scene.position(self.id),
            focusActorId,
            focusName,
            focusDistance,
            focusTags,
          ),
      });
    }

    this.dialogueDirector.tick(
      dialogueAgents,
      this.dialoguePools,
      this.stimulusBus,
      this.simTime,
      (id) => {
        const e = scene.nodes.get(id);
        if (!e) return undefined;
        return { name: e.name, position: scene.position(id), tags: e.tags ?? [] };
      },
      (id) => id.toLowerCase().startsWith('player:') || playerSet.has(id.toLowerCase()),
    );
  }

  getAgentStateSnapshot(entityId: string):
    | {
        traits: NpcTraits;
        emotion: NpcMind['emotion'];
        hpRatio: number;
        socialId: string;
        task: NpcTaskKind | 'None';
        actionLabel: string;
        situations: string[];
        nearbyThreats: number;
        nearbyAllies: number;
      }
    | undefined {
    const agent = this.agents.get(entityId);
    const self = this.host.getScene().nodes.get(entityId);
    if (!agent || !self) return undefined;
    return {
      traits: { ...agent.traits },
      emotion: { ...agent.mind.emotion },
      hpRatio: agent.hpRatio,
      socialId: this.resolveSocialId(self, agent),
      task: agent.currentAction?.task ?? 'None',
      actionLabel: agent.currentAction?.label ?? '',
      situations: [...agent.mind.situations.keys()],
      nearbyThreats: agent.nearbyThreats,
      nearbyAllies: agent.nearbyAllies,
    };
  }

  clear(): void {
    const director = this.host.getNavDirector?.();
    if (director) for (const id of this.agents.keys()) director.cancel(id, 'ai');
    this.agents.clear();
    this.stimulusBus.clear();
    this.dialogueDirector.clear();
    this.situations.clear();
    this.dialoguePools.clear();
    this.simTime = 0;
  }
}
