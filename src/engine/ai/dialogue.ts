import type { FactBag } from './factBag';
import type { NpcMind } from './mind';
import type { StimulusBus } from './stimulusBus';
import type {
  DialogueLineDefinition,
  DialoguePoolDefinition,
  NpcDialogueSpokenEvent,
  NpcTraits,
  Stimulus,
  Vec3,
} from './types';

export interface DialogueAgentContext {
  entityId: string;
  name: string;
  position: Vec3;
  dialogueRole: string;
  sightRadius: number;
  hearingRadius: number;
  traits: NpcTraits;
  mind: NpcMind;
  buildFacts: (
    focusActorId?: string,
    focusName?: string,
    focusDistance?: number,
    focusTags?: string[],
  ) => FactBag;
}

function pickWeighted<T>(items: T[], weight: (item: T) => number, rng: () => number): T | undefined {
  if (items.length === 0) return undefined;
  let total = 0;
  for (const item of items) total += Math.max(0.01, weight(item));
  let roll = rng() * total;
  for (const item of items) {
    roll -= Math.max(0.01, weight(item));
    if (roll <= 0) return item;
  }
  return items[items.length - 1];
}

function substituteTokens(
  template: string,
  speakerName: string,
  targetName: string | undefined,
  surface: string,
  zone: string,
): string {
  return template
    .replaceAll('{speaker}', speakerName)
    .replaceAll('{target}', targetName && targetName.trim() ? targetName : 'that')
    .replaceAll('{biome}', surface)
    .replaceAll('{surface}', surface)
    .replaceAll('{zone}', zone);
}

function buildTriggerKeys(s: Stimulus): string[] {
  const keys: string[] = [];
  if (s.kind.toLowerCase() === 'situation_entered') {
    if (s.situationId) keys.push(`situation:${s.situationId}`);
    return keys;
  }
  keys.push(`stimulus:${s.kind}`);
  for (const tag of s.tags) keys.push(`stimulus:tag:${tag}`);
  return keys;
}

function matchesAnyTrigger(pool: DialoguePoolDefinition, triggers: string[]): boolean {
  for (const pt of pool.triggers) {
    const pLow = pt.toLowerCase();
    for (const t of triggers) {
      if (pLow === t.toLowerCase()) return true;
    }
  }
  return false;
}

function isStimulusRelevantTo(agent: DialogueAgentContext, s: Stimulus): boolean {
  if (
    s.actorId?.toLowerCase() === agent.entityId.toLowerCase() ||
    s.targetId?.toLowerCase() === agent.entityId.toLowerCase()
  ) {
    return true;
  }
  if (!s.worldPos) return false;
  const dx = agent.position.x - s.worldPos.x;
  const dy = agent.position.y - s.worldPos.y;
  const dz = agent.position.z - s.worldPos.z;
  const distSq = dx * dx + dy * dy + dz * dz;
  const sightSq = agent.sightRadius * agent.sightRadius;
  const hearSq = agent.hearingRadius * agent.hearingRadius;
  const radSq = s.radius * s.radius;
  const maxRange = s.loud ? Math.max(hearSq, radSq) : Math.min(sightSq, radSq);
  return distSq <= maxRange;
}

/** Matches stimuli, situations, and idle chatter against dialogue pools with cooldowns and anti-repeat. */
export class DialogueDirector {
  private globalPoolCooldowns = new Map<string, number>();
  private lastProcessedStimulusId = 0;
  onDialogueSpoken?: (evt: NpcDialogueSpokenEvent) => void;

  clear(): void {
    this.globalPoolCooldowns.clear();
    this.lastProcessedStimulusId = 0;
  }

  tick(
    agents: DialogueAgentContext[],
    pools: ReadonlyMap<string, DialoguePoolDefinition>,
    bus: StimulusBus,
    now: number,
    resolveFocus?: (entityId: string) => { name: string; position: Vec3; tags: string[] } | undefined,
    isPlayerActor?: (id: string) => boolean,
    rng: () => number = Math.random,
  ): void {
    if (agents.length === 0 || pools.size === 0) return;

    const stimuli = bus.readSince(this.lastProcessedStimulusId);
    for (const s of stimuli) {
      if (s.id > this.lastProcessedStimulusId) this.lastProcessedStimulusId = s.id;
      if (s.kind.toLowerCase() === 'situation_ended') continue;
      const triggers = buildTriggerKeys(s);
      if (triggers.length === 0) continue;
      this.trySpeakForTriggers(agents, pools, triggers, s, now, resolveFocus, isPlayerActor, rng);
    }

    // Occasional idle chatter
    for (const agent of agents) {
      if (now - agent.mind.lastSpokeAt < 18) continue;
      if (rng() > 0.08) continue;
      this.trySpeakSingle(agent, pools, ['idle'], undefined, now, resolveFocus, isPlayerActor, rng);
    }
  }

  private trySpeakForTriggers(
    agents: DialogueAgentContext[],
    pools: ReadonlyMap<string, DialoguePoolDefinition>,
    triggers: string[],
    stimulus: Stimulus,
    now: number,
    resolveFocus?: (entityId: string) => { name: string; position: Vec3; tags: string[] } | undefined,
    isPlayerActor?: (id: string) => boolean,
    rng: () => number = Math.random,
  ): boolean {
    if (stimulus.actorId) {
      const actor = agents.find((a) => a.entityId.toLowerCase() === stimulus.actorId!.toLowerCase());
      if (actor && this.trySpeakSingle(actor, pools, triggers, stimulus, now, resolveFocus, isPlayerActor, rng)) {
        return true;
      }
    }
    if (stimulus.targetId) {
      const target = agents.find((a) => a.entityId.toLowerCase() === stimulus.targetId!.toLowerCase());
      if (
        target &&
        this.trySpeakSingle(target, pools, triggers, stimulus, now, resolveFocus, isPlayerActor, rng)
      ) {
        return true;
      }
    }
    for (const agent of agents) {
      if (!isStimulusRelevantTo(agent, stimulus)) continue;
      if (this.trySpeakSingle(agent, pools, triggers, stimulus, now, resolveFocus, isPlayerActor, rng)) {
        return true;
      }
    }
    return false;
  }

  private trySpeakSingle(
    agent: DialogueAgentContext,
    pools: ReadonlyMap<string, DialoguePoolDefinition>,
    triggers: string[],
    stimulus: Stimulus | undefined,
    now: number,
    resolveFocus?: (entityId: string) => { name: string; position: Vec3; tags: string[] } | undefined,
    isPlayerActor?: (id: string) => boolean,
    rng: () => number = Math.random,
  ): boolean {
    if (now - agent.mind.lastSpokeAt < 4) return false;

    const focusActorId =
      stimulus?.actorId && isPlayerActor?.(stimulus.actorId)
        ? stimulus.actorId
        : stimulus?.targetId && isPlayerActor?.(stimulus.targetId)
          ? stimulus.targetId
          : undefined;

    let focusName: string | undefined;
    let focusDistance = 0;
    let focusTags: string[] | undefined;
    if (stimulus?.entityId && stimulus.entityId.toLowerCase() !== agent.entityId.toLowerCase()) {
      const target = resolveFocus?.(stimulus.entityId);
      if (target) {
        focusName = target.name;
        focusDistance = Math.hypot(
          agent.position.x - target.position.x,
          agent.position.y - target.position.y,
          agent.position.z - target.position.z,
        );
        focusTags = target.tags;
      }
    } else if (focusActorId) {
      focusName = focusActorId;
    }

    const facts = agent.buildFacts(focusActorId, focusName, focusDistance, focusTags);
    const eligible: { pool: DialoguePoolDefinition; lines: DialogueLineDefinition[] }[] = [];

    for (const pool of pools.values()) {
      if (!matchesAnyTrigger(pool, triggers)) continue;
      const role = pool.role ?? 'any';
      if (role.toLowerCase() !== 'any' && role.toLowerCase() !== agent.dialogueRole.toLowerCase()) continue;

      const globalUntil = this.globalPoolCooldowns.get(pool.id.toLowerCase());
      if (globalUntil !== undefined && globalUntil > now) continue;

      const speakerUntil = agent.mind.poolCooldowns.get(pool.id.toLowerCase());
      if (speakerUntil !== undefined && speakerUntil > now) continue;

      if (!facts.evaluate(pool.condition)) continue;
      const lines = pool.lines.filter((l) => facts.evaluate(l.condition));
      if (lines.length > 0) eligible.push({ pool, lines });
    }

    if (eligible.length === 0) return false;

    const topPriority = Math.max(...eligible.map((e) => e.pool.priority ?? 30));
    const band = eligible.filter((e) => (e.pool.priority ?? 30) === topPriority);
    const picked = pickWeighted(band, (e) => e.pool.weight ?? 1, rng);
    if (!picked) return false;

    const fresh = picked.lines.filter((l) => !agent.mind.recentLineIds.includes(l.key || l.text));
    const line = pickWeighted(fresh.length ? fresh : picked.lines, (l) => l.weight ?? 1, rng);
    if (!line) return false;

    const surface = facts.getString('world.surface', 'unknown');
    const zone = facts.getString('world.zone', 'unknown');
    const text = substituteTokens(line.text, agent.name, focusName, surface, zone);

    agent.mind.lastSpokeAt = now;
    agent.mind.poolCooldowns.set(picked.pool.id.toLowerCase(), now + (picked.pool.speakerCooldown ?? 6));
    this.globalPoolCooldowns.set(picked.pool.id.toLowerCase(), now + (picked.pool.cooldown ?? 10));
    agent.mind.recordRecentLine(line.key || line.text);

    this.onDialogueSpoken?.({
      speakerEntityId: agent.entityId,
      speakerName: agent.name,
      poolId: picked.pool.id,
      lineKey: line.key ?? '',
      tone: line.tone ?? 'neutral',
      text,
      at: now,
    });
    return true;
  }
}
