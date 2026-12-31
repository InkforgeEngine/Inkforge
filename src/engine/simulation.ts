import { support, settle, clearSight } from './surfaces';
import { isSpawnerPrefab } from './scene';
import { resolveRespawnSpawn } from './respawn';
import { isCallbackModule } from './callbackModule';
import {
  normalizeSheet,
  parseCatalog,
  sourceFor,
  type Catalog,
  type Sheet,
  type Verb,
} from './gameplay/catalog';
import {
  applyLibraries,
  librariesFor,
  resourceLibrariesFor,
  type DialogueView,
  type JournalView,
} from './gameplay/library';
import { heightfieldLos } from './gameplay/los';
import type { EngineBridge } from '../scripting/runtime';
import { walk, advance } from './movement';
import type { Network } from '../../Server/packages/shared/network';
import { interactionRadius, type CharacterIntent } from '../../Server/packages/shared/protocol';
import { localClock } from '../scripting/clock';
import {
  SceneData,
  entity,
  uid,
  type Entity,
  type InteractionAction,
  type Script,
  type Value,
} from './scene';
import type { Zone, Destination } from './world';
import type { Point } from './terrain';
import { PlayerDataStore, type PlayerDataScope } from './gameplay/playerData';
import { UiManager, type UiOpenParams } from './ui/manager';
import type {
  UiActionContract,
  UiActionRequest,
  UiControlMessage,
} from '../ui/declarative/contracts';
import { applyNpcRepresentationDefault, applyNpcRepresentationDefaults } from './gameplay/appearance';
import { GameKeyStore } from './gameplay/gameKeys';
import {
  AiSimulationManager,
  type LuaFactInvocation,
  type LuaStepInvocation,
} from './ai/simulation';
import { resolveEntityAffordances } from './ai/affordances';
import { NavDirector } from './navigation/director';
import type { NavEvent } from './navigation/director';
import type { GeometryBounds } from './navigation/query';
import {
  AnimationController,
  type AnimationStateSnapshot,
  type PlayAnimationOptions,
  type StopAnimationOptions,
} from './animation/controller';
import { LocomotionTracker } from './animation/locomotion';
import type { AnimationProfile } from './animation/profile';
import type {
  DialoguePoolDefinition,
  NpcDialogueSpokenEvent,
  SavedNpcState,
  SituationDefinition,
  Vec3,
} from './ai/types';
import { Vector3 } from 'three';
import { SpawnerRuntime, type SpawnerHost } from './spawner';

export type SimulationSide = 'client' | 'server' | 'standalone';

type Dispatch = (op: string, ...args: unknown[]) => any;

export interface InteractionOption {
  key: string;
  entityId: string;
  entityName: string;
  actionId: string;
  actionLabel: string;
  distance: number;
  worldPos: Point;
}

export type ActorVitalsEvent = {
  entityId: string;
  actorId: string;
  poolId: string;
  current: number;
  max: number;
  kind: string;
  sourceId: string;
  amount: number;
  playerId?: number;
  isHealth?: boolean;
};

export type FeedbackEvent = {
  text: string;
  kind?: string;
  x?: number;
  y?: number;
  z?: number;
  actorId?: string;
};

export type AudioEvent = {
  frequency: number;
  duration: number;
  type?: OscillatorType;
  volume?: number;
  maxDistance?: number;
  x?: number;
  y?: number;
  z?: number;
};

export type HudConfig = {
  vitals?: boolean;
  target?: boolean;
  feedback?: boolean;
  dialogue?: boolean;
  journal?: boolean;
  hotbar?: boolean;
  interactions?: boolean;
};

export type ChatMessage = {
  id: string;
  channel: 'zone' | 'system' | 'whisper' | 'emote';
  sender?: string;
  text: string;
  timestamp: number;
  x?: number;
  y?: number;
  z?: number;
};

export type DeployableRecord = {
  id: string;
  prefab: string;
  owner: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  ttlSeconds: number;
  expiresAt: number;
};

type SpawnPrefabOptions = {
  id?: string;
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  parent?: string;
  name?: string;
  faction?: string;
  tags?: string[];
  persistent?: boolean;
  owner?: string;
  ttlSeconds?: number;
  maxPerOwner?: number;
  validatePlacement?: boolean;
  persist?: boolean;
};

/** Authority is supplied by the host, independently of catalog or ownership. */
export interface ExecutionContext {
  side: SimulationSide;
  localActorId?: string;
  network?: Network;
  can?: (account: string, key: string) => boolean;
  hasRole?: (account: string, role: string) => boolean;
  clock?: typeof localClock;
  playerInfo?: (account: string) => Point | undefined;
  getPlayers?: () => { actorId: string; position: Vec3; yaw?: number }[];
  teleport?: (account: string, x: number, z: number) => void;
  travel?: (account: string, key: string) => void;
  interact?: (id: string, action?: string) => void;
  allowRestricted?: (id: string, script: Script, entity: Entity) => boolean;
  playerData?: PlayerDataStore;
  gameKeys?: GameKeyStore;
  stdlibModules?: Record<string, string>;
  onNpcSpeak?: (evt: NpcDialogueSpokenEvent) => void;
  initialNpcState?: Record<string, SavedNpcState>;
  projectWorld?: (
    x: number,
    y: number,
    z: number,
  ) => { x: number; y: number; visible: boolean } | undefined;
  onActorVitals?: (evt: ActorVitalsEvent) => void;
  onFeedback?: (evt: FeedbackEvent) => void;
  onAudio?: (evt: AudioEvent) => void;
  onDialogueView?: (actorId: string, view: DialogueView | null) => void;
  onJournalView?: (actorId: string, view: JournalView) => void;
  onHudConfig?: (cfg: HudConfig) => void;
  onUiControl?: (target: 'all' | string, msg: UiControlMessage) => void;
  onLocalUiControl?: (
    msg: UiControlMessage,
    handlers?: {
      onAction?: (action: string, payload?: Record<string, unknown>) => void;
      onClose?: () => void;
    },
  ) => void;
  resolveUiActions?: (docRef: string) => Readonly<Record<string, UiActionContract>> | undefined;
  checkUiProximity?: (actorId: string, entityId: string) => boolean;
  onChat?: (msg: ChatMessage, recipient?: string) => void;
  onDeployableChanged?: (record: DeployableRecord | null, id: string) => void;
  initialDeployables?: DeployableRecord[];
  resolveAnimationProfile?: (entityId: string) => AnimationProfile | undefined;
  resolveClipDuration?: (
    entityId: string,
    spec: { bank?: string; clip: string },
  ) => number | undefined;
  onAnimationChanged?: (entityId: string, snapshot: AnimationStateSnapshot) => void;
}

function scriptRunsOnSide(script: Script, side: SimulationSide): boolean {
  const audience = script.audience ?? 'client';
  if (side === 'standalone') return true;
  if (audience === 'shared') return true;
  return audience === side;
}

function safeJsonParse<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export class Simulation {
  scene: SceneData;
  player: Point;
  goal?: Point;
  speed = 6;
  maxSlope = 46;
  readonly playerData: PlayerDataStore;
  readonly gameKeys: GameKeyStore;
  readonly ai: AiSimulationManager;
  /** Per-zone navigation director (authoritative sides only). */
  readonly navDirector?: NavDirector;
  /** Authoritative Entity.spawner runtime (server/standalone only). */
  readonly spawnerRuntime?: SpawnerRuntime;
  readonly actorVitals = new Map<string, Record<string, { current: number; max: number }>>();
  readonly deadActors = new Set<string>();
  private readonly healthPools = new Set<string>();
  readonly transientEntities = new Set<string>();
  readonly deployables = new Map<string, DeployableRecord>();
  private deployableSweep = 0;
  private chatSeq = 0;
  hudConfig: HudConfig = {};
  private factions = new Map<string, Set<string>>();
  readonly animations: AnimationController;
  readonly ui: UiManager;
  readonly locomotion = new LocomotionTracker();
  private rpgCatalog?: Catalog;
  private triggers = new Set<string>();
  private pending = new Set<string>();
  private created: Entity[] = [];
  private enabled = new Set<string>();
  private elapsed = 0;
  private dispatch: Dispatch;
  private scripted: string[] = [];
  private unsubPd?: () => void;
  private keyUnsubs: (() => void)[] = [];
  private disposed = false;
  private adminActorCheck?: { actor: string; can: (permission: string) => boolean };
  transfer?: Destination;
  luaMS = 0;
  timeMS = 0;
  count = 0;

  get isAuthoritative(): boolean {
    return this.context.side === 'server' || this.context.side === 'standalone';
  }

  constructor(
    public zone: Zone,
    private readonly bridge: EngineBridge,
    bootstrap: string,
    private log: (s: string) => void,
    spawn = zone.spawns.start,
    readonly context: ExecutionContext = { side: 'standalone' },
  ) {
    this.animations = new AnimationController({
      resolveProfile: (entityId) => this.context.resolveAnimationProfile?.(entityId),
      resolveClipDuration: (entityId, spec) => this.context.resolveClipDuration?.(entityId, spec),
      onMarker: (entityId, clip, name) => {
        if (!this.disposed) this.dispatch('animation_marker', entityId, clip, name);
      },
      onComplete: (entityId, clip, slot) => {
        if (slot.owner === 'ai' && slot.token) {
          this.ai.handleAnimationComplete(entityId, slot.token);
        }
        if (!this.disposed) this.dispatch('animation_complete', entityId, clip);
      },
      onInterrupted: (entityId, clip, reason, slot) => {
        if (slot.owner === 'ai' && slot.token) {
          this.ai.handleAnimationInterrupted(entityId, slot.token, reason);
        }
        if (!this.disposed) this.dispatch('animation_interrupted', entityId, clip, reason);
      },
      onChanged: (entityId, snapshot) => {
        const node = this.scene?.nodes.get(entityId);
        if (node) {
          // Only mirror node.clip for legacy/Yam entities; resource-backed glTF
          // entities replicate animation state exclusively through Op.Anim.
          const isResourceModel =
            Boolean(node.representation?.base) ||
            Boolean(node.mesh && /^[a-z][a-z0-9.-]*:/i.test(node.mesh));
          if (!isResourceModel) {
            const nextClip = snapshot.active ? snapshot.stateId : undefined;
            if (node.clip !== nextClip) {
              node.clip = nextClip;
              this.scene.changed.add(entityId);
            }
          }
        }
        this.context.onAnimationChanged?.(entityId, snapshot);
      },
    });
    this.ui = new UiManager({
      onControl: (target, message) => {
        if (this.context.side === 'client') {
          const handlers =
            message.op === 'open'
              ? {
                  onAction: (action: string, payload?: Record<string, unknown>) => {
                    this.handleUiAction(
                      this.context.localActorId ?? 'player:local',
                      { instanceId: message.instanceId, generation: message.generation, action, payload },
                    );
                  },
                  onClose: () => {
                    this.handleUiClientClose(
                      this.context.localActorId ?? 'player:local',
                      message.instanceId,
                      message.generation,
                    );
                  },
                }
              : undefined;
          this.context.onLocalUiControl?.(message, handlers);
        } else {
          this.context.onUiControl?.(target, message);
        }
      },
      resolveActions: this.context.resolveUiActions,
      checkProximity: this.context.checkUiProximity,
      onClientClose: (ownerKey, handle, actorId) => {
        if (!this.disposed) this.dispatch('gui_closed', ownerKey, handle, actorId);
      },
    });
    const remembered = [
      ...(librariesFor(zone) ?? []),
      ...(resourceLibrariesFor(zone) ?? []),
    ];
    if (remembered.length) {
      this.zone = applyLibraries(zone, remembered);
      zone = this.zone;
    }
    this.player = { ...spawn };
    this.playerData = context.playerData ?? new PlayerDataStore();
    this.gameKeys = context.gameKeys ?? new GameKeyStore();
    for (const [fac, hostiles] of Object.entries(zone.factions ?? {})) {
      const k = fac.trim().toLowerCase();
      if (!k) continue;
      let set = this.factions.get(k);
      if (!set) this.factions.set(k, (set = new Set()));
      for (const h of hostiles) {
        const hk = h.trim().toLowerCase();
        if (hk) set.add(hk);
      }
    }
    this.scene = new SceneData(zone.entities);
    this.player.y = support(zone, this.scene, spawn) ?? spawn.y;
    if (context.side === 'server') this.scene.changed.clear();

    const catalog = parseCatalog(sourceFor(zone));
    this.rpgCatalog = catalog;
    applyNpcRepresentationDefaults(this.zone, catalog);
    if (this.isAuthoritative) {
      // Merge archetype default tags onto placed NPC entities before AI sync.
      for (const e of this.scene.nodes.values()) {
        const archTags = e.npc ? catalog.npcs[e.npc]?.tags : undefined;
        if (!archTags?.length) continue;
        const merged = [...(e.tags ?? [])];
        for (const t of archTags) {
          if (!merged.some((x) => x.toLowerCase() === t.toLowerCase())) merged.push(t);
        }
        e.tags = merged;
      }
    }

    this.ai = new AiSimulationManager({
      getZone: () => this.zone,
      getScene: () => this.scene,
      getArchetypeAi: (archetypeId) => this.rpgCatalog?.npcs[archetypeId]?.ai,
      getPlayers: () => {
        if (context.getPlayers) return context.getPlayers();
        if (context.side === 'standalone') {
          return [{ actorId: context.localActorId ?? 'player:local', position: { ...this.player } }];
        }
        return [];
      },
      getPlayerData: () => this.playerData,
      getGameKeys: () => this.gameKeys,
      maxSlope: this.maxSlope,
      onSituationEntered: (entityId, sit) => {
        if (!this.disposed) this.dispatch('ai_situation', entityId, JSON.stringify(sit));
      },
      onNpcSpeak: (evt) => {
        if (!this.disposed) this.dispatch('ai_speak', evt.speakerEntityId, JSON.stringify(evt));
        context.onNpcSpeak?.(evt);
      },
      onCollectCandidates: (entityId, agent) => {
        if (this.disposed) return [];
        const raw = this.dispatch(
          'ai_candidates',
          entityId,
          JSON.stringify(
            this.ai.getAgentStateSnapshot(entityId) ?? {
              traits: agent.traits,
              emotion: agent.mind.emotion,
            },
          ),
        );
        const parsed = safeJsonParse<unknown>(raw);
        return Array.isArray(parsed) ? parsed : [];
      },
      onDecision: (entityId, agent, candidate) => {
        if (this.disposed) return candidate;
        const raw = this.dispatch(
          'ai_decision',
          entityId,
          JSON.stringify({
            actionId: candidate.actionId,
            label: candidate.label,
            score: candidate.score ?? null,
            targetEntityId: candidate.target.entityId,
            targetPoint: candidate.target.point,
            targetKey: candidate.target.key,
          }),
          JSON.stringify(
            this.ai.getAgentStateSnapshot(entityId) ?? {
              traits: agent.traits,
              emotion: agent.mind.emotion,
            },
          ),
        );
        if (raw === '__CANCEL__') return null;
        const parsed = safeJsonParse<unknown>(raw);
        return parsed && typeof parsed === 'object' ? parsed : candidate;
      },
      onInteract: (actorEntityId, targetEntityId, interaction) => {
        return this.performActionInteraction(actorEntityId, targetEntityId, interaction);
      },
      playAnimation: (entityId, clip, opts, token) => {
        return this.startActionAnimation(entityId, clip, opts, token);
      },
      stopAnimation: (entityId, token) => {
        this.stopActionAnimation(entityId, token);
      },
      invokeLuaStep: (call) => this.invokeActionLuaStep(call),
      cancelLuaStep: (token, reason) => {
        if (!this.disposed) this.dispatch('ai_lua_cancel', token, reason);
      },
      evaluateLuaFact: (call) => this.evaluateActionLuaFact(call),
      // Lazy: the director is constructed below (after the scene exists); read at
      // intent-submission time, not at manager construction.
      getNavDirector: () => this.navDirector,
    });

    if (this.isAuthoritative) {
      this.navDirector = new NavDirector(this.zone, this.scene);
      // Single event slot fans out to the AI manager (arrival/failure bookkeeping)
      // and, via dispatchNavEvent, to Lua entity signals.
      this.navDirector.onNavEvent = (entityId, event) => this.dispatchNavEvent(entityId, event);
      this.ai.loadZoneDefinitions(zone);
      this.ai.syncEntities();
      if (context.initialNpcState) this.ai.hydrateState(context.initialNpcState);
    }

    bridge.setGlobal('InkforgeHost', this.api);
    this.dispatch = bridge.executeRaw<Dispatch>(bootstrap);
    bridge.setGlobal('InkforgeHost', undefined);
    if (context.network) context.network.dispatch = this.dispatch;

    // Forward PlayerData changes into Lua subscribers.
    this.unsubPd = this.playerData.onChanged((actorId, section, newVal, oldVal, scope) => {
      if (this.disposed) return;
      this.dispatch(
        'pd_changed',
        actorId,
        section,
        newVal === undefined ? '' : JSON.stringify(newVal),
        oldVal === undefined ? '' : JSON.stringify(oldVal),
        scope,
      );
    });
    for (const k of this.gameKeys.list()) this.bindKeyListeners(k.name);

    this.enabled = new Set(this.scene.enabled);

    // 1. Register bundled stdlib modules (`core.*`, `lib.*`, `engine.*`).
    for (const [modName, source] of Object.entries(context.stdlibModules ?? {})) {
      this.dispatch('register_stdlib', modName, source);
    }

    // 2. Register eligible zone `module` scripts.
    const sortedScripts = Object.entries(zone.scripts).sort(([a], [b]) => a.localeCompare(b));
    for (const [id, s] of sortedScripts) {
      if ((s.kind ?? 'behaviour') !== 'module') continue;
      if (!scriptRunsOnSide(s, context.side)) continue;
      const restricted = !!(s.profile === 'restricted' || zone.imports?.[id]);
      if (restricted && !context.allowRestricted?.(id, s, entity(id))) continue;
      this.dispatch('register_module', id, s.source, restricted);
    }

    if (this.isAuthoritative && context.stdlibModules?.['core.Character'] && this.rpgCatalog) {
      const catalog = this.rpgCatalog;
      for (const group of [catalog.items, catalog.effects, catalog.powers, catalog.npcs]) {
        for (const d of Object.values(group)) {
          if (d.script && !isCallbackModule(zone, d.script))
            throw Error('Invalid RPG callback module ' + d.script);
        }
      }
      this.dispatch('configure_character', JSON.stringify(catalog));
      for (const e of this.scene.nodes.values()) {
        if (e.npc && catalog.npcs[e.npc]) {
          this.dispatch('npc_join', e.id, e.npc);
        }
      }
    }
    // 3. Execute eligible `init` scripts (`init.lua` first, then alphabetical).
    const initScripts = sortedScripts
      .filter(([, s]) => s.kind === 'init' && scriptRunsOnSide(s, context.side))
      .sort(([a], [b]) => (a === 'init.lua' ? -1 : b === 'init.lua' ? 1 : a.localeCompare(b)));
    for (const [id, s] of initScripts) {
      const restricted = !!(s.profile === 'restricted' || zone.imports?.[id]);
      if (restricted && !context.allowRestricted?.(id, s, entity(id))) continue;
      this.dispatch('run_world_script', id, s.source, 'init', restricted);
    }

    // 4. Attach entity-level `behaviour` scripts and wires.
    for (const id of this.scene.world.keys()) {
      const e = this.scene.nodes.get(id)!;
      if (e.scripts.length || e.wires.length) this.scripted.push(id);
      for (const a of e.scripts) {
        const s = zone.scripts[a.script];
        if (!s) {
          log(e.name + ' · Missing ' + a.script);
          continue;
        }
        if ((s.kind ?? 'behaviour') !== 'behaviour') continue;
        if (!scriptRunsOnSide(s, context.side)) continue;
        const restricted = !!(s.profile === 'restricted' || e.build || zone.imports?.[a.script]);
        if (restricted && !context.allowRestricted?.(a.script, s, e)) {
          log(e.name + ' · Restricted script disabled · ' + a.script);
          continue;
        }
        const props = { ...s.defaults, ...a.props };
        if (
          restricted &&
          Object.values(props).some((v) => !['boolean', 'string', 'number'].includes(typeof v))
        )
          throw Error('Invalid restricted properties');
        this.dispatch(
          'attach',
          id,
          a.script,
          s.source,
          restricted ? undefined : props,
          restricted,
          ...(restricted ? Object.entries(props).flat() : []),
        );
      }
      for (const w of e.wires) {
        const target = this.scene.nodes.get(w.target);
        if (
          e.build &&
          (target?.build?.space !== e.build.space || target.build.creator !== e.build.creator)
        )
          continue;
        this.dispatch('wire', id, w.signal, w.target, w.method);
      }
    }
    for (const id of this.scripted) this.dispatch('ready', id);
    for (const id of this.scripted) if (this.enabled.has(id)) this.dispatch('enable', id, true);

    // 5. Execute eligible `main` scripts (`main.lua` first, then alphabetical).
    const mainScripts = sortedScripts
      .filter(([, s]) => s.kind === 'main' && scriptRunsOnSide(s, context.side))
      .sort(([a], [b]) => (a === 'main.lua' ? -1 : b === 'main.lua' ? 1 : a.localeCompare(b)));
    for (const [id, s] of mainScripts) {
      const restricted = !!(s.profile === 'restricted' || zone.imports?.[id]);
      if (restricted && !context.allowRestricted?.(id, s, entity(id))) continue;
      this.dispatch('run_world_script', id, s.source, 'main', restricted);
    }

    // 6. Fire World.OnReady and restore persisted deployables.
    if (this.isAuthoritative && context.initialDeployables?.length) {
      this.restoreDeployables(context.initialDeployables);
    }
    this.dispatch('world_ready', zone.id, zone.name);
    if (this.isAuthoritative) {
      this.spawnerRuntime = new SpawnerRuntime(this.createSpawnerHost());
      this.spawnerRuntime.start();
    }
    if (context.side === 'standalone') {
      this.playerJoined(context.localActorId ?? 'player:local');
    }
    this.count = this.dispatch('count');
  }

  private boundKeys = new Set<string>();
  private bindKeyListeners(name: string) {
    const low = name.toLowerCase();
    if (this.boundKeys.has(low)) return;
    this.boundKeys.add(low);
    this.keyUnsubs.push(
      this.gameKeys.onChanged(name, (n, o) => {
        if (!this.disposed) {
          this.dispatch(
            'gk_changed',
            'changed',
            name,
            n === undefined ? '' : JSON.stringify(n),
            o === undefined ? '' : JSON.stringify(o),
          );
        }
      }),
      this.gameKeys.onBurned(name, (v) => {
        if (!this.disposed) {
          this.dispatch('gk_changed', 'burned', name, v === undefined ? '' : JSON.stringify(v), '');
        }
      }),
      this.gameKeys.onConsumed(name, () => {
        if (!this.disposed) this.dispatch('gk_changed', 'consumed', name, '', '');
      }),
    );
  }

  playerJoined(actorId: string): void {
    if (!this.disposed && actorId) this.dispatch('player_joined', actorId);
  }

  playerLeft(actorId: string): void {
    this.ui.playerLeft(actorId);
    if (!this.disposed && actorId) this.dispatch('player_left', actorId);
  }

  getUiSnapshot(actorId: string, serverNowMs = Date.now()) {
    return this.ui.snapshotForPlayer(actorId, serverNowMs);
  }

  handleUiAction(
    actorId: string,
    req: UiActionRequest,
    checkProximity?: (actorId: string, entityId: string) => boolean,
  ): boolean {
    const res = this.ui.handleAction(actorId, req, checkProximity);
    if (!res.ok) {
      this.log(`[GUI] Rejected action from ${actorId}: ${res.error}`);
      return false;
    }
    if (!this.disposed) {
      this.dispatch('gui_action', res.ownerKey, res.handle, actorId, res.action, JSON.stringify(res.payload));
    }
    return true;
  }

  handleUiClientClose(actorId: string, instanceId: string, generation: number): void {
    this.ui.handleClientClose(actorId, instanceId, generation);
  }

  getHudConfig(): HudConfig {
    return { ...this.hudConfig };
  }

  exportNpcState(): Record<string, SavedNpcState> {
    return this.ai.exportState();
  }

  character(actor: string, verb: Verb = 'view', id = '', uid = '', intent?: CharacterIntent): Sheet {
    if (!this.isAuthoritative || this.disposed) throw Error('Character unavailable');
    const raw = this.dispatch('character', actor, verb, id, uid, JSON.stringify(intent ?? {}));
    if (!raw) throw Error('Character module unavailable');
    return normalizeSheet(JSON.parse(raw) as Sheet);
  }

  dialogueStart(actorId: string, conversationId: string, entityId = ''): boolean {
    if (!this.isAuthoritative || this.disposed) return false;
    return Boolean(this.dispatch('dialogue_start', actorId, conversationId, entityId));
  }

  dialogueChoose(actorId: string, choiceId: string): boolean {
    if (!this.isAuthoritative || this.disposed) return false;
    return Boolean(this.dispatch('dialogue_choose', actorId, choiceId));
  }

  dialogueClose(actorId: string): boolean {
    if (!this.isAuthoritative || this.disposed) return false;
    return Boolean(this.dispatch('dialogue_close', actorId));
  }

  journalSync(actorId: string): boolean {
    if (!this.isAuthoritative || this.disposed) return false;
    return Boolean(this.dispatch('journal_sync', actorId));
  }

  isFactionHostile(a?: string, b?: string): boolean {
    const ka = a?.trim().toLowerCase();
    const kb = b?.trim().toLowerCase();
    if (!ka || !kb || ka === kb) return false;
    return Boolean(this.factions.get(ka)?.has(kb));
  }

  private spawnerLuaCall<T = unknown>(op: string, args: Record<string, unknown>): T | undefined {
    if (this.disposed || !this.isAuthoritative) return undefined;
    try {
      const raw = this.dispatch('spawner_call', op, JSON.stringify(args));
      if (typeof raw === 'string') return safeJsonParse<T>(raw) ?? (raw as unknown as T);
      return raw as T | undefined;
    } catch {
      return undefined;
    }
  }

  private createSpawnerHost(): SpawnerHost {
    // Plain archetypes and caches can share one scene rebuild per wave.
    // Scripted prefabs still run their existing attachment lifecycle immediately.
    const wave: Entity[] = [];
    return {
      commitWave: () => { if (wave.length) this.integrateRuntimeEntities(wave.splice(0)); },
      zone: () => this.zone,
      scene: () => this.scene,
      isDeadActor: (actorId) => this.deadActors.has(actorId),
      hasNpcSource: (source) => {
        const nodes = this.zone.prefabs[source]?.nodes;
        // A spawner prefab could recursively create new spawners every tick.
        return nodes?.length
          ? isSpawnerPrefab(this.zone.prefabs[source])
          : !!this.rpgCatalog?.npcs[source];
      },
      hasLootTable: (source) =>
        this.spawnerLuaCall<boolean>('LootTableExists', { tableId: source }) === true,
      spawnNpc: (source, point, spawnerId) => this.spawnerSpawnNpc(source, point, spawnerId, wave),
      spawnLoot: (source, point, spawnerId, lootId, containerId) =>
        this.spawnerSpawnLoot(source, point, spawnerId, wave, lootId, containerId),
      remove: (ids) => this.removeSpawnedEntities(ids),
      releaseLoot: (containerId) => {
        this.spawnerLuaCall('ReleaseLoot', { containerId });
      },
      lootCount: (containerId) => {
        const count = this.spawnerLuaCall<number>('LootCount', { containerId });
        return Number.isFinite(Number(count)) ? Math.max(0, Number(count)) : 0;
      },
      collect: (actorId, containerId) => {
        const result = this.spawnerLuaCall<{
          ok?: boolean;
          taken?: number;
          remaining?: number;
          error?: string;
        }>('CollectLoot', { containerId, actorId });
        if (!result || typeof result !== 'object') return { ok: false, error: 'unavailable' };
        return {
          ok: result.ok === true,
          ...(Number.isFinite(result.taken) ? { taken: Number(result.taken) } : {}),
          ...(Number.isFinite(result.remaining) ? { remaining: Number(result.remaining) } : {}),
          ...(typeof result.error === 'string' ? { error: result.error } : {}),
        };
      },
      warn: (message) => this.log(message),
    };
  }

  private integrateRuntimeEntities(nodes: Entity[]) {
    if (!nodes.length) return;
    const prevChanged = new Set(this.scene.changed);
    for (const node of nodes) this.transientEntities.add(node.id);
    this.zone.entities.push(...nodes);
    this.scene = new SceneData(this.zone.entities);
    if (this.context.side === 'server') {
      this.scene.changed.clear();
      for (const id of prevChanged) if (this.scene.nodes.has(id)) this.scene.changed.add(id);
    }
    for (const node of nodes) this.scene.changed.add(node.id);
    this.syncNavGeometry(this.structuralGeometryBounds(nodes, this.scene));
    for (const node of nodes) {
      if (node.npc && this.rpgCatalog?.npcs[node.npc]) {
        this.dispatch('npc_join', node.id, node.npc);
      }
    }
    this.ai.syncEntities();
    this.count = this.dispatch('count');
  }

  private spawnerSpawnNpc(
    source: string,
    point: Point,
    spawnerId: string,
    wave: Entity[],
  ): string | undefined {
    if (!this.isAuthoritative) return undefined;
    if (this.zone.prefabs[source]?.nodes?.length) {
      return this.spawnPrefab(source, {
        x: point.x,
        y: point.y,
        z: point.z,
        persistent: false,
      });
    }
    const def = this.rpgCatalog?.npcs[source];
    if (!def) return undefined;
    const node = entity(def.name ?? source, point);
    node.id = `spawner_npc_${node.id}`;
    node.npc = source;
    node.collider = 0.6;
    node.interactive = true;
    node.tags = [...(def.tags ?? [])];
    node.name = def.name ?? source;
    if (this.rpgCatalog) applyNpcRepresentationDefault(node, this.rpgCatalog);
    node.tags.push('spawner:' + spawnerId);
    wave.push(node);
    return node.id;
  }

  private spawnerSpawnLoot(
    source: string,
    point: Point,
    spawnerId: string,
    wave: Entity[],
    lootId: string,
    containerId: string,
  ): string | undefined {
    if (!this.isAuthoritative) return undefined;
    const seeded = this.spawnerLuaCall<{ ok?: boolean; total?: number }>('SeedLoot', {
      containerId,
      tableId: source,
      spawnerId,
      capacity: 24,
    });
    if (!seeded || seeded.ok !== true || !(Number(seeded.total) > 0)) return undefined;
    if (this.scene.nodes.has(lootId)) return undefined;
    const node = entity('Loot Cache', { x: point.x, y: point.y, z: point.z });
    node.id = lootId;
    node.collider = 0.35;
    node.interactive = true;
    node.tags = ['spawner_loot', `spawner:${spawnerId}`, `loot:${source}`];
    node.interactions = [{ id: 'collect', label: 'Collect' }];
    wave.push(node);
    return node.id;
  }

  private removeSpawnedEntities(ids: string[]): void {
    if (!ids.length || this.disposed) return;
    let any = false;
    for (const id of ids) {
      if (!this.scene.nodes.has(id)) continue;
      for (const node of this.scene.branch(id)) {
        this.deadActors.delete('npc:' + node.id);
      }
      this.pending.add(id);
      any = true;
    }
    if (any) this.flush();
  }

  private spawnPrefab(prefabId: string, opts: SpawnPrefabOptions): string | undefined {
    if (!this.isAuthoritative) return undefined;
    const prefab = this.zone.prefabs[prefabId];
    if (!prefab?.nodes?.length) return undefined;

    const hasCoords = Number.isFinite(opts.x) || Number.isFinite(opts.z);
    const px = opts.x ?? 0;
    const pz = opts.z ?? 0;
    const baseY = (() => {
      if (Number.isFinite(opts.y)) return opts.y!;
      if (hasCoords) {
        return (
          support(this.zone, this.scene, {
            x: px,
            z: pz,
            y: this.zone.spawns.start.y,
          }) ?? 0
        );
      }
      return 0;
    })();

    if (opts.validatePlacement) {
      if (!Number.isFinite(px) || !Number.isFinite(pz)) return undefined;
      const land = this.zone.terrain.sample(px, pz);
      if (land && land.slope > 38) return undefined;
      const sup = support(this.zone, this.scene, { x: px, y: baseY, z: pz }, 38);
      if (sup === undefined) return undefined;
      if (this.zone.terrain.grid.empty && Math.abs(sup - baseY) > 3) return undefined;
      const checkRadius = Math.max(0.5, prefab.nodes[0].collider ?? 0.65);
      for (const cid of this.scene.spatial.near(px, pz, checkRadius + 2)) {
        const node = this.scene.nodes.get(cid);
        if (!node?.collider || !this.scene.enabled.has(cid)) continue;
        const pos = this.scene.position(cid);
        const r = node.collider * (this.scene.world.get(cid)?.getMaxScaleOnAxis() ?? 1);
        if (Math.hypot(pos.x - px, pos.z - pz) < r + checkRadius * 0.65) return undefined;
      }
    }

    // Enforce per-owner cap by removing oldest matching deployable first.
    if (opts.owner && opts.maxPerOwner && opts.maxPerOwner > 0) {
      const owned = [...this.deployables.values()]
        .filter((r) => r.owner === opts.owner && r.prefab === prefabId)
        .sort((a, b) => a.expiresAt - b.expiresAt);
      while (owned.length >= opts.maxPerOwner) {
        const oldest = owned.shift()!;
        this.pending.add(oldest.id);
        this.deployables.delete(oldest.id);
        this.context.onDeployableChanged?.(null, oldest.id);
      }
      if (this.pending.size) this.flush();
    }

    const idMap = new Map<string, string>();
    const rootOldIds = new Set(
      prefab.nodes
        .filter((n) => !n.parent || !prefab.nodes.some((x) => x.id === n.parent))
        .map((n) => n.id),
    );
    let usedForcedId = false;
    for (const node of prefab.nodes) {
      if (opts.id && !usedForcedId && rootOldIds.has(node.id) && !this.scene.nodes.has(opts.id)) {
        idMap.set(node.id, opts.id);
        usedForcedId = true;
      } else {
        idMap.set(node.id, uid());
      }
    }
    const spawned: Entity[] = prefab.nodes.map((src) => {
      const cloned = structuredClone(src);
      const newId = idMap.get(src.id)!;
      const isRoot = rootOldIds.has(src.id);
      cloned.id = newId;
      cloned.prefab = prefabId;
      cloned.parent =
        src.parent && idMap.has(src.parent) ? idMap.get(src.parent) : isRoot ? opts.parent : undefined;
      if (isRoot) {
        if (opts.name) cloned.name = opts.name;
        if (opts.faction) cloned.faction = opts.faction;
        if (opts.tags?.length) {
          const merged = [...(cloned.tags ?? [])];
          for (const t of opts.tags) {
            if (!merged.some((x) => x.toLowerCase() === t.toLowerCase())) merged.push(t);
          }
          cloned.tags = merged;
        }
        if (hasCoords) {
          cloned.transform.x += opts.x ?? 0;
          cloned.transform.y = Number.isFinite(opts.y) ? opts.y! : baseY + cloned.transform.y;
          cloned.transform.z += opts.z ?? 0;
        }
        if (Number.isFinite(opts.yaw)) cloned.transform.yaw = opts.yaw!;
      }
      if (this.rpgCatalog) applyNpcRepresentationDefault(cloned, this.rpgCatalog);
      if (cloned.npc && this.rpgCatalog?.npcs[cloned.npc]?.tags?.length) {
        const merged = [...(cloned.tags ?? [])];
        for (const t of this.rpgCatalog.npcs[cloned.npc].tags!) {
          if (!merged.some((x) => x.toLowerCase() === t.toLowerCase())) merged.push(t);
        }
        cloned.tags = merged;
      }
      cloned.wires = (cloned.wires ?? []).map((w) => ({
        ...w,
        target: idMap.get(w.target) ?? w.target,
      }));
      cloned.interactive =
        cloned.interactive ||
        cloned.scripts.length > 0 ||
        (cloned.interactions?.length ?? 0) > 0 ||
        !!cloned.npc;
      if (!opts.persistent) this.transientEntities.add(newId);
      return cloned;
    });

    const prevChanged = new Set(this.scene.changed);
    this.zone.entities.push(...spawned);
    this.scene = new SceneData(this.zone.entities);
    if (this.context.side === 'server') {
      this.scene.changed.clear();
      for (const id of prevChanged) if (this.scene.nodes.has(id)) this.scene.changed.add(id);
    }
    for (const e of spawned) this.scene.changed.add(e.id);
    this.syncNavGeometry(this.structuralGeometryBounds(spawned, this.scene));

    const spawnedScripted: string[] = [];
    for (const e of spawned) {
      if (e.npc && this.rpgCatalog?.npcs[e.npc]) {
        this.dispatch('npc_join', e.id, e.npc);
      }
      if (e.scripts.length || e.wires.length) {
        this.scripted.push(e.id);
        spawnedScripted.push(e.id);
      }
      for (const a of e.scripts) {
        const s = this.zone.scripts[a.script];
        if (!s) {
          this.log(e.name + ' · Missing ' + a.script);
          continue;
        }
        if ((s.kind ?? 'behaviour') !== 'behaviour') continue;
        if (!scriptRunsOnSide(s, this.context.side)) continue;
        const restricted = !!(s.profile === 'restricted' || e.build || this.zone.imports?.[a.script]);
        if (restricted && !this.context.allowRestricted?.(a.script, s, e)) continue;
        const props = { ...s.defaults, ...a.props };
        if (
          restricted &&
          Object.values(props).some((v) => !['boolean', 'string', 'number'].includes(typeof v))
        )
          continue;
        this.dispatch(
          'attach',
          e.id,
          a.script,
          s.source,
          restricted ? undefined : props,
          restricted,
          ...(restricted ? Object.entries(props).flat() : []),
        );
      }
      for (const w of e.wires) {
        const target = this.scene.nodes.get(w.target);
        if (
          e.build &&
          (target?.build?.space !== e.build.space || target.build.creator !== e.build.creator)
        )
          continue;
        this.dispatch('wire', e.id, w.signal, w.target, w.method);
      }
    }
    this.ai.syncEntities();
    for (const id of spawnedScripted) this.dispatch('ready', id);
    for (const id of spawnedScripted) {
      if (this.scene.enabled.has(id)) {
        this.enabled.add(id);
        this.dispatch('enable', id, true);
      }
    }
    this.count = this.dispatch('count');
    const rootNode =
      spawned.find((n) => rootOldIds.has([...idMap.entries()].find(([, v]) => v === n.id)?.[0] ?? '')) ??
      spawned[0];
    if (rootNode && (opts.owner || (opts.ttlSeconds && opts.ttlSeconds > 0))) {
      const ttl = Math.max(0, opts.ttlSeconds ?? 0);
      const rec: DeployableRecord = {
        id: rootNode.id,
        prefab: prefabId,
        owner: opts.owner ?? '',
        x: rootNode.transform.x,
        y: rootNode.transform.y,
        z: rootNode.transform.z,
        yaw: rootNode.transform.yaw,
        ttlSeconds: ttl,
        expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : 0,
      };
      this.deployables.set(rootNode.id, rec);
      if (opts.persist) this.context.onDeployableChanged?.(rec, rootNode.id);
    }
    return rootNode?.id;
  }

  restoreDeployables(records: DeployableRecord[]) {
    const now = Date.now();
    for (const rec of records) {
      if (rec.ttlSeconds > 0 && rec.expiresAt > 0 && rec.expiresAt <= now) {
        this.context.onDeployableChanged?.(null, rec.id);
        continue;
      }
      const spawnedId = this.spawnPrefab(rec.prefab, {
        id: rec.id,
        x: rec.x,
        y: rec.y,
        z: rec.z,
        yaw: rec.yaw,
        owner: rec.owner,
        ttlSeconds: rec.ttlSeconds,
        persistent: true,
        persist: false,
      });
      if (spawnedId) {
        const stored = this.deployables.get(spawnedId);
        if (stored && rec.expiresAt > 0) stored.expiresAt = rec.expiresAt;
      }
    }
  }

  touchDeployable(entityId: string) {
    const rec = this.deployables.get(entityId);
    if (!rec || rec.ttlSeconds <= 0) return false;
    rec.expiresAt = Date.now() + rec.ttlSeconds * 1000;
    this.context.onDeployableChanged?.(rec, entityId);
    return true;
  }

  submitChat(sender: string, rawText: string) {
    if (!this.isAuthoritative || this.disposed) return;
    const text = String(rawText ?? '')
      .trim()
      .slice(0, 300);
    if (!text) return;
    if (text.startsWith('/')) {
      const tokens: string[] = [];
      const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
      let match: RegExpExecArray | null;
      const body = text.slice(1);
      while ((match = regex.exec(body)) !== null) {
        tokens.push(match[1] ?? match[2] ?? match[3]);
      }
      const name = (tokens.shift() ?? '').toLowerCase();
      if (!name) return;
      const rawArgs = body.slice(name.length).trim();
      const handled = this.dispatch('chat_command', name, sender, JSON.stringify(tokens), rawArgs);
      if (!handled) {
        this.emitChat(
          {
            id: `chat_${++this.chatSeq}`,
            channel: 'system',
            text: `Unknown command /${name}. Try /help.`,
            timestamp: Date.now(),
          },
          sender,
        );
      }
      return;
    }
    const pos = this.resolveActorPos(sender);
    this.emitChat({
      id: `chat_${++this.chatSeq}`,
      channel: 'zone',
      sender,
      text,
      timestamp: Date.now(),
      ...(pos ? { x: pos.x, y: pos.y, z: pos.z } : {}),
    });
  }

  private emitChat(msg: ChatMessage, recipient?: string) {
    this.context.onChat?.(msg, recipient);
  }

  /** Execute a server-side Lua command registered via Admin.RegisterCommand. */
  execAdminCommand(
    actor: string,
    rawLine: string,
    canActor?: (permission: string) => boolean,
  ): {
    ok: boolean;
    notFound?: boolean;
    denied?: boolean;
    lines?: string[];
    commands?: { name: string; description?: string; usage?: string; permission?: string }[];
    error?: string;
  } {
    if (!this.isAuthoritative || this.disposed) {
      return { ok: false, error: 'Simulation unavailable' };
    }
    const text = String(rawLine ?? '')
      .trim()
      .replace(/^\/+/, '');
    if (!text) return { ok: false, error: 'Empty command' };
    const tokens: string[] = [];
    const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      tokens.push(match[1] ?? match[2] ?? match[3]);
    }
    const name = (tokens.shift() ?? '').toLowerCase();
    const rawArgs = text.slice(name.length).trim();
    const previous = this.adminActorCheck;
    this.adminActorCheck = canActor
      ? { actor: String(actor ?? '').toLowerCase(), can: canActor }
      : undefined;
    let raw: string | null | undefined;
    try {
      raw = this.dispatch('admin_command', name, actor, JSON.stringify(tokens), rawArgs);
    } finally {
      this.adminActorCheck = previous;
    }
    if (!raw) return { ok: false, notFound: true, error: `Unknown admin command: ${name}` };
    try {
      return JSON.parse(raw);
    } catch {
      return { ok: false, error: 'Malformed admin command response' };
    }
  }

  /** Kill an actor through the authoritative Vitals lifecycle so death events fire normally. */
  killActor(actorId: string, source: string, reason?: string): boolean {
    if (!this.isAuthoritative || this.disposed) return false;
    return Boolean(this.dispatch('kill_actor', actorId, source, reason ?? 'Administrative kill'));
  }

  /** Send a system or private whisper message through the existing chat channel. */
  sendSystemChat(
    recipient: string | undefined,
    text: string,
    sender = 'Admin',
    channel: 'system' | 'whisper' = 'system',
  ) {
    const clean = String(text ?? '')
      .trim()
      .slice(0, 300);
    if (!clean) return false;
    this.emitChat(
      {
        id: `chat_${++this.chatSeq}`,
        channel,
        sender,
        text: clean,
        timestamp: Date.now(),
      },
      recipient,
    );
    return true;
  }

  getVitalsSnapshot(actorId: string): Record<string, { current: number; max: number }> {
    const bucket = this.actorVitals.get(actorId);
    return bucket ? structuredClone(bucket) : {};
  }

  isActorDead(actorId: string): boolean {
    return this.deadActors.has(actorId);
  }

  isHealthPool(poolId: string): boolean {
    return poolId === 'health' || poolId === 'hp' || this.healthPools.has(poolId);
  }

  getHealthPoolId(actorId: string): string | undefined {
    const snap = this.actorVitals.get(actorId);
    if (!snap) return undefined;
    const ids = Object.keys(snap);
    if (!ids.length) return undefined;
    const deadHealth = ids.find((id) => this.isHealthPool(id) && snap[id].current <= 0);
    if (deadHealth) return deadHealth;
    return ids.find((id) => this.isHealthPool(id)) ?? ids.find((id) => snap[id].current <= 0) ?? ids[0];
  }

  respawnLocalPlayer() {
    const localActor = this.context.localActorId ?? 'player:local';
    if (!this.isActorDead(localActor)) return;
    try {
      this.dispatch('respawn_local', localActor);
      // Only the authoritative revive event unlocks movement. Lua owns the destination.
      if (!this.isActorDead(localActor)) this.goal = undefined;
    } catch (error) {
      this.log('Respawn failed: ' + String(error));
    }
  }

  private resolveActorPos(actorId: string): Point | undefined {
    const npcEntityId = actorId.startsWith('npc:') ? actorId.slice(4) : undefined;
    if (npcEntityId && this.scene.nodes.has(npcEntityId)) {
      return this.scene.position(npcEntityId);
    }
    if (this.scene.nodes.has(actorId)) {
      return this.scene.position(actorId);
    }
    if (this.context.playerInfo) {
      const p = this.context.playerInfo(actorId);
      if (p) return p;
    }
    const found = this.context.getPlayers?.().find((pl) => pl.actorId === actorId);
    if (found) return { x: found.position.x, y: found.position.y, z: found.position.z };
    if (this.context.side === 'standalone') {
      const local = this.context.localActorId ?? 'player:local';
      if (!actorId || actorId === local || actorId === 'player') return { ...this.player };
    }
    return undefined;
  }

  private resolveActorYawDeg(actorId: string): number {
    const npcEntityId = actorId.startsWith('npc:') ? actorId.slice(4) : undefined;
    if (npcEntityId && this.scene.nodes.has(npcEntityId)) {
      return this.scene.nodes.get(npcEntityId)!.transform.yaw;
    }
    if (this.scene.nodes.has(actorId)) {
      return this.scene.nodes.get(actorId)!.transform.yaw;
    }
    const found = this.context.getPlayers?.().find((pl) => pl.actorId === actorId);
    if (found && Number.isFinite(found.yaw)) return (found.yaw! * 180) / Math.PI;
    return 0;
  }

  private api = (op: string, id: string, ...args: any[]): unknown => {
    const s = this.scene,
      e = s.nodes.get(id) ?? this.created.find((n) => n.id === id),
      [a, b, c, d, f, g] = args;
    switch (op) {
      case 'epoch':
        return Date.now() / 1000;
      case 'item_uid':
        return crypto.randomUUID();
      case 'mode':
        return this.context.side;
      case 'localActorId':
        return this.context.localActorId ?? 'player:local';
      case 'side':
        return this.context.network?.side;
      case 'json_encode':
        return JSON.stringify(a);
      case 'json_decode':
        return safeJsonParse(a);
      case 'net':
        return this.context.network?.host(id, a, b, c, ...args.slice(3));
      case 'can': {
        if (
          this.adminActorCheck &&
          typeof a === 'string' &&
          a.toLowerCase() === this.adminActorCheck.actor
        ) {
          return this.adminActorCheck.can(String(b ?? ''));
        }
        if (this.context.can) return this.context.can(a, b);
        return this.context.side === 'standalone';
      }
      case 'role':
        if (this.context.hasRole) return this.context.hasRole(a, b);
        return this.context.side === 'standalone';
      case 'player':
        if (this.context.playerInfo) return this.context.playerInfo(a);
        if (this.context.side === 'standalone') return { ...this.player };
        return undefined;
      case 'players_all': {
        const list = this.context.getPlayers
          ? this.context.getPlayers().map((p) => p.actorId)
          : this.context.side === 'standalone'
            ? [this.context.localActorId ?? 'player:local']
            : [];
        return JSON.stringify(list);
      }
      case 'teleport':
        if (this.context.teleport) return this.context.teleport(a, b, c);
        if (this.context.side === 'standalone' && Number.isFinite(b) && Number.isFinite(c)) {
          const ground = support(this.zone, this.scene, { x: b, z: c, y: this.player.y });
          if (ground !== undefined) {
            this.player = {
              x: b,
              z: c,
              y: ground,
            };
          }
        }
        break;
      case 'travel':
        return this.context.travel?.(a, b);
      case 'log':
        this.log((e?.name ?? id) + ' · ' + a);
        break;
      case 'find':
        return s.nodes.has(a) ? a : this.zone.entities.find((n) => n.name === a)?.id;
      case 'entities_all':
        return JSON.stringify([...s.nodes.keys()]);
      case 'parent':
        return e?.parent;
      case 'child':
        return s.child(id, a);
      case 'children': {
        const list: string[] = [];
        for (const node of s.nodes.values()) if (node.parent === id) list.push(node.id);
        return JSON.stringify(list);
      }
      case 'position':
        return s.nodes.has(id)
          ? s.position(id)
          : e
            ? { x: e.transform.x, y: e.transform.y, z: e.transform.z }
            : undefined;
      case 'move':
        if (e && [a, b, c].every(Number.isFinite)) {
          const v = new Vector3(a, b, c);
          if (e.parent) v.applyMatrix4(s.world.get(e.parent)!.clone().invert());
          Object.assign(e.transform, { x: v.x, y: v.y, z: v.z });
          if (s.nodes.has(id)) s.refresh(id);
        }
        break;
      case 'get_yaw':
        return e?.transform.yaw ?? 0;
      case 'set_yaw':
        if (e && this.isAuthoritative && Number.isFinite(a)) {
          e.transform.yaw = a;
          if (s.nodes.has(id)) s.refresh(id);
        }
        break;
      case 'get_transform':
        return e?.transform?.[a as keyof Entity['transform']];
      case 'set_transform':
        if (e && this.isAuthoritative && ['pitch', 'roll', 'scale'].includes(a) && Number.isFinite(b) && (a !== 'scale' || b > 0)) {
          e.transform[a as 'pitch' | 'roll' | 'scale'] = b;
          if (s.nodes.has(id)) s.refresh(id);
        }
        break;
      case 'face_point':
        if (e && Number.isFinite(a) && Number.isFinite(c)) {
          const pos = s.nodes.has(id) ? s.position(id) : e.transform;
          const dx = a - pos.x;
          const dz = c - pos.z;
          if (Math.hypot(dx, dz) > 0.001) {
            e.transform.yaw = (Math.atan2(dx, dz) * 180) / Math.PI;
            if (s.nodes.has(id)) s.refresh(id);
          }
          return e.transform.yaw;
        }
        return e?.transform.yaw ?? 0;
      case 'face_entity':
        if (e && typeof a === 'string' && s.nodes.has(a)) {
          const pos = s.nodes.has(id) ? s.position(id) : e.transform;
          const other = s.position(a);
          const dx = other.x - pos.x;
          const dz = other.z - pos.z;
          if (Math.hypot(dx, dz) > 0.001) {
            e.transform.yaw = (Math.atan2(dx, dz) * 180) / Math.PI;
            if (s.nodes.has(id)) s.refresh(id);
          }
          return e.transform.yaw;
        }
        return e?.transform.yaw ?? 0;
      case 'faction_get':
        return e?.faction;
      case 'faction_set':
        if (e && this.isAuthoritative) {
          const nextFac = typeof a === 'string' && a.trim() ? a.trim() : undefined;
          e.faction = nextFac;
          if (s.nodes.has(id)) s.changed.add(id);
          return true;
        }
        return false;
      case 'faction_set_hostile':
        if (this.isAuthoritative && typeof a === 'string' && typeof b === 'string') {
          const ka = a.trim().toLowerCase();
          const kb = b.trim().toLowerCase();
          if (!ka || !kb) return false;
          let set = this.factions.get(ka);
          if (!set) this.factions.set(ka, (set = new Set()));
          if (c !== false) set.add(kb);
          else set.delete(kb);
          return true;
        }
        return false;
      case 'faction_is_hostile':
        return this.isFactionHostile(
          typeof a === 'string' ? a : undefined,
          typeof b === 'string' ? b : undefined,
        );
      case 'anim_play': {
        if (!e || !s.enabled.has(id) || typeof a !== 'string' || !a.trim()) return false;
        const clip = a.trim();
        const opts =
          safeJsonParse<{
            loop?: boolean;
            duration?: number;
            durationSec?: number;
            speed?: number;
            startPhase?: number;
            fadeIn?: number;
            onComplete?: 'return' | 'hold';
            markers?: { time: number; name: string }[];
            restart?: boolean;
          }>(b) ?? {};
        const durationSec = opts.durationSec ?? opts.duration;
        return this.animations.play(id, {
          state: clip,
          loop: opts.loop,
          durationSec,
          speed: opts.speed,
          startPhase: opts.startPhase,
          fadeIn: opts.fadeIn,
          onComplete: opts.onComplete,
          markers: opts.markers,
          owner: 'script',
          restart: opts.restart,
        });
      }
      case 'anim_stop':
        if (!e) return false;
        return this.animations.stop(id, { owner: 'script', reason: 'stop' });
      case 'anim_state': {
        const snap = this.animations.getState(id);
        return snap ? JSON.stringify(snap) : undefined;
      }
      case 'world_query': {
        const opts =
          safeJsonParse<{
            x?: number;
            y?: number;
            z?: number;
            radius?: number;
            faction?: string;
            hostileTo?: string;
            tag?: string;
            npc?: string;
            kind?: 'entity' | 'player' | 'all';
            excludeId?: string;
            limit?: number;
          }>(a) ?? {};
        const ox = Number.isFinite(opts.x) ? opts.x! : this.player.x;
        const oy = Number.isFinite(opts.y) ? opts.y! : this.player.y;
        const oz = Number.isFinite(opts.z) ? opts.z! : this.player.z;
        const radius = Number.isFinite(opts.radius) && opts.radius! > 0 ? opts.radius! : 12;
        const kindFilter = opts.kind ?? 'entity';
        const tagLow = opts.tag?.toLowerCase();
        const facLow = opts.faction?.toLowerCase();
        const out: Record<string, unknown>[] = [];
        if (kindFilter === 'entity' || kindFilter === 'all') {
          for (const eid of s.spatial.near(ox, oz, radius)) {
            if (!s.enabled.has(eid) || eid === opts.excludeId) continue;
            const node = s.nodes.get(eid);
            if (!node) continue;
            const pos = s.position(eid);
            const dist = Math.hypot(pos.x - ox, pos.y - oy, pos.z - oz);
            if (dist > radius) continue;
            if (facLow && node.faction?.toLowerCase() !== facLow) continue;
            if (opts.hostileTo && !this.isFactionHostile(opts.hostileTo, node.faction)) continue;
            if (opts.npc && node.npc !== opts.npc) continue;
            if (tagLow && !node.tags?.some((t) => t.toLowerCase() === tagLow)) continue;
            out.push({
              id: eid,
              kind: 'entity',
              name: node.name,
              x: pos.x,
              y: pos.y,
              z: pos.z,
              distance: dist,
              faction: node.faction,
              npc: node.npc,
              tags: node.tags ?? [],
              actorId: node.npc ? 'npc:' + eid : undefined,
            });
          }
        }
        if (kindFilter === 'player' || kindFilter === 'all') {
          const players = this.context.getPlayers
            ? this.context.getPlayers()
            : this.context.side === 'standalone'
              ? [{ actorId: this.context.localActorId ?? 'player:local', position: { ...this.player } }]
              : [];
          for (const pl of players) {
            if (pl.actorId === opts.excludeId) continue;
            const dist = Math.hypot(pl.position.x - ox, pl.position.y - oy, pl.position.z - oz);
            if (dist > radius) continue;
            out.push({
              id: pl.actorId,
              actorId: pl.actorId,
              kind: 'player',
              x: pl.position.x,
              y: pl.position.y,
              z: pl.position.z,
              distance: dist,
            });
          }
        }
        out.sort((l, r) => (l.distance as number) - (r.distance as number));
        const limit = Number.isFinite(opts.limit) && opts.limit! > 0 ? Math.floor(opts.limit!) : 64;
        return JSON.stringify(out.slice(0, limit));
      }
      case 'world_los': {
        const [fx, fy, fz, tx, ty, tz, clearance] = args;
        if (![fx, fy, fz, tx, ty, tz].every(Number.isFinite)) return false;
        const from = { x: fx, y: fy, z: fz };
        const to = { x: tx, y: ty, z: tz };
        if (
          !clearSight(s, from, to) ||
          !heightfieldLos(this.zone.terrain, from, to, Number.isFinite(clearance) ? clearance : 0.4)
        ) {
          return false;
        }
        const dx = tx - fx;
        const dy = ty - fy;
        const dz = tz - fz;
        const lenSq = dx * dx + dy * dy + dz * dz;
        if (lenSq > 1e-4) {
          const midX = (fx + tx) * 0.5;
          const midZ = (fz + tz) * 0.5;
          const halfLen = Math.sqrt(lenSq) * 0.5 + 2;
          for (const cid of s.spatial.near(midX, midZ, halfLen)) {
            const node = s.nodes.get(cid);
            if (!node?.collider || !s.enabled.has(cid)) continue;
            const pos = s.position(cid);
            const r = node.collider * s.world.get(cid)!.getMaxScaleOnAxis();
            const dFrom = Math.hypot(pos.x - fx, pos.z - fz);
            const dTo = Math.hypot(pos.x - tx, pos.z - tz);
            if (dFrom <= r + 0.5 || dTo <= r + 0.5) continue;
            const t = Math.max(
              0,
              Math.min(1, ((pos.x - fx) * dx + (pos.y - fy) * dy + (pos.z - fz) * dz) / lenSq),
            );
            const px = fx + dx * t;
            const py = fy + dy * t;
            const pz = fz + dz * t;
            if (Math.hypot(pos.x - px, pos.y - py, pos.z - pz) < r) return false;
          }
        }
        return true;
      }
      case 'actor_pos': {
        const pos = this.resolveActorPos(String(a ?? ''));
        return pos ? JSON.stringify(pos) : undefined;
      }
      case 'actor_facing':
        return this.resolveActorYawDeg(String(a ?? ''));
      case 'world_project': {
        if (!this.context.projectWorld || ![a, b, c].every(Number.isFinite)) return undefined;
        const proj = this.context.projectWorld(a, b, c);
        return proj ? JSON.stringify(proj) : undefined;
      }
      case 'spawn_prefab': {
        const opts = safeJsonParse<SpawnPrefabOptions>(b) ?? {};
        return this.spawnPrefab(String(a ?? ''), opts);
      }
      case 'touch_entity':
        return this.touchDeployable(String(a ?? id ?? ''));
      case 'entity_owner':
        return this.deployables.get(String(a ?? id ?? ''))?.owner;
      case 'count_owned': {
        const actor = String(a ?? '');
        const prefabFilter = b ? String(b) : undefined;
        let count = 0;
        for (const rec of this.deployables.values()) {
          if (rec.owner === actor && (!prefabFilter || rec.prefab === prefabFilter)) count++;
        }
        return count;
      }
      case 'chat_send': {
        const recipient = a ? String(a) : undefined;
        const text = String(b ?? '').slice(0, 300);
        const channel = (
          ['zone', 'system', 'whisper', 'emote'].includes(String(c)) ? String(c) : 'system'
        ) as ChatMessage['channel'];
        const sender = d ? String(d) : undefined;
        if (!text) return false;
        const pos = sender ? this.resolveActorPos(sender) : undefined;
        this.emitChat(
          {
            id: `chat_${++this.chatSeq}`,
            channel,
            ...(sender ? { sender } : {}),
            text,
            timestamp: Date.now(),
            ...(pos ? { x: pos.x, y: pos.y, z: pos.z } : {}),
          },
          recipient || undefined,
        );
        return true;
      }
      case 'default_spawn':
        return JSON.stringify(this.zone.spawns.start ?? null);
      case 'respawn_point': {
        const point = resolveRespawnSpawn(this.zone, this.scene, this.resolveActorPos(String(a ?? '')));
        return point ? JSON.stringify(point) : undefined;
      }
      case 'dialogue_def': {
        const def = this.zone.dialogue?.conversations[String(a ?? '')];
        return def ? JSON.stringify(def) : undefined;
      }
      case 'narrative_defs':
        return JSON.stringify(this.zone.narrative?.entries ?? {});
      case 'encounter_def': {
        const def = this.zone.encounters?.[String(a ?? '')];
        return def ? JSON.stringify(def) : undefined;
      }
      case 'actor_vitals': {
        const [entityId, actorId, poolId, current, max, kind, sourceId, amount] = [
          id,
          String(a ?? ''),
          String(b ?? ''),
          Number(c) || 0,
          Number(d) || 0,
          String(f ?? 'set'),
          String(g ?? ''),
          Number(args[6]) || 0,
        ];
        const isHealth = args[7] === true || args[7] === 1 || args[7] === '1' || args[7] === 'true';
        if (!actorId || !poolId) break;
        if (isHealth || poolId === 'health' || poolId === 'hp') this.healthPools.add(poolId);
        let bucket = this.actorVitals.get(actorId);
        if (!bucket) this.actorVitals.set(actorId, (bucket = {}));
        bucket[poolId] = { current, max };
        const healthPool = isHealth || this.isHealthPool(poolId);
        if (kind === 'death' || (healthPool && current <= 0)) {
          this.deadActors.add(actorId);
        } else if (kind === 'revive' || (healthPool && current > 0)) {
          this.deadActors.delete(actorId);
        }
        if (entityId) {
          const ag = this.ai.getAgent(entityId);
          if (ag && max > 0) ag.hpRatio = Math.min(1, Math.max(0, current / max));
          if (this.isAuthoritative && (kind === 'damage' || kind === 'death')) {
            const pos = s.nodes.has(entityId) ? s.position(entityId) : undefined;
            if (pos) {
              this.ai.emitStimulus(kind === 'death' ? 'actor_killed' : 'actor_damaged', {
                worldPos: pos,
                entityId,
                actorId: sourceId || undefined,
                targetId: actorId,
                radius: 18,
                intensity: kind === 'death' ? 1 : Math.min(1, Math.max(0.25, amount / Math.max(1, max))),
                loud: kind === 'death',
              });
              if (kind === 'damage' && sourceId) {
                this.ai.emitStimulus('combat_threat', {
                  worldPos: pos,
                  entityId,
                  actorId: sourceId,
                  targetId: actorId,
                  radius: 18,
                  intensity: 0.8,
                });
              }
            }
          }
        }
        this.context.onActorVitals?.({
          entityId,
          actorId,
          poolId,
          current,
          max,
          kind,
          sourceId,
          amount,
          ...(healthPool ? { isHealth: true } : {}),
        });
        break;
      }
      case 'dialogue_emit': {
        const view = safeJsonParse<DialogueView | null>(b) ?? null;
        if (view && !Array.isArray(view.choices)) view.choices = [];
        this.context.onDialogueView?.(String(a ?? ''), view);
        break;
      }
      case 'journal_emit': {
        const parsed = safeJsonParse<unknown>(b);
        const view: JournalView = Array.isArray(parsed) ? (parsed as JournalView) : [];
        this.context.onJournalView?.(String(a ?? ''), view);
        break;
      }
      case 'audio_tone': {
        const opts = safeJsonParse<{ type?: OscillatorType; volume?: number }>(c) ?? {};
        this.context.onAudio?.({
          frequency: Number(a) || 440,
          duration: Number(b) || 0.15,
          type: opts.type,
          volume: opts.volume,
        });
        return true;
      }
      case 'audio_at': {
        const [px, py, pz, freq, dur, rawOpts] = args;
        const opts =
          safeJsonParse<{ type?: OscillatorType; volume?: number; maxDistance?: number }>(rawOpts) ?? {};
        this.context.onAudio?.({
          x: Number(px) || 0,
          y: Number(py) || 0,
          z: Number(pz) || 0,
          frequency: Number(freq) || 440,
          duration: Number(dur) || 0.15,
          type: opts.type,
          volume: opts.volume,
          maxDistance: opts.maxDistance,
        });
        return true;
      }
      case 'gui_set_hud': {
        const cfg = safeJsonParse<HudConfig>(a);
        if (!cfg || typeof cfg !== 'object') return false;
        this.hudConfig = { ...this.hudConfig, ...cfg };
        this.context.onHudConfig?.(this.hudConfig);
        return true;
      }
      case 'gui_get_hud':
        return JSON.stringify(this.hudConfig);
      case 'gui_feedback': {
        const opts = safeJsonParse<Omit<FeedbackEvent, 'text'>>(b) ?? {};
        this.context.onFeedback?.({ text: String(a ?? ''), ...opts });
        return true;
      }
      case 'gui_open': {
        const ownerKey = String(a ?? '');
        const spec = safeJsonParse<Record<string, unknown>>(b);
        if (!ownerKey || !spec || typeof spec.docRef !== 'string') return undefined;
        const mode: 'hud' | 'modal' = spec.mode === 'hud' ? 'hud' : 'modal';
        const authoritative = this.context.side !== 'client';
        const target =
          typeof spec.target === 'string' && spec.target ? spec.target : 'all';
        const openParams: UiOpenParams = {
          ownerKey,
          ...(id && id !== '__world__' && !id.startsWith('__mod__:') ? { ownerEntityId: id } : {}),
          docRef: spec.docRef,
          ...(typeof spec.name === 'string' && spec.name ? { name: spec.name } : {}),
          mode,
          ...(typeof spec.anchor === 'string' ? { anchor: spec.anchor as UiOpenParams['anchor'] } : {}),
          ...(typeof spec.dismissible === 'boolean' ? { dismissible: spec.dismissible } : {}),
          ...(typeof spec.passive === 'boolean' ? { passive: spec.passive } : {}),
          ...(typeof spec.order === 'number' ? { order: spec.order } : {}),
          target: authoritative ? target : (this.context.localActorId ?? 'player:local'),
          ...(typeof spec.joinSync === 'boolean' ? { joinSync: spec.joinSync } : {}),
          ...(typeof spec.entityId === 'string' && spec.entityId ? { entityId: spec.entityId } : {}),
          ...(spec.proximityPolicy === 'none' || spec.proximityPolicy === 'open-only' || spec.proximityPolicy === 'continuous'
            ? { proximityPolicy: spec.proximityPolicy }
            : {}),
          ...(spec.state && typeof spec.state === 'object' && !Array.isArray(spec.state)
            ? { state: spec.state as Record<string, unknown> }
            : {}),
          authoritative,
        };
        const res = this.ui.open(openParams, Date.now());
        if (!res.ok) {
          this.log(`[GUI] Open rejected: ${res.error}`);
          return undefined;
        }
        return res.instance.handle;
      }
      case 'gui_patch': {
        const ownerKey = String(a ?? '');
        const handle = String(b ?? '');
        const delta = safeJsonParse<Record<string, unknown>>(c);
        if (!ownerKey || !handle || !delta) return false;
        const res = this.ui.patch(handle, ownerKey, delta, Date.now());
        if (!res.ok) this.log(`[GUI] Patch rejected: ${res.error}`);
        return res.ok;
      }
      case 'gui_set': {
        const ownerKey = String(a ?? '');
        const handle = String(b ?? '');
        const state = safeJsonParse<Record<string, unknown>>(c);
        if (!ownerKey || !handle || !state) return false;
        const res = this.ui.set(handle, ownerKey, state, Date.now());
        if (!res.ok) this.log(`[GUI] Set rejected: ${res.error}`);
        return res.ok;
      }
      case 'gui_close': {
        const ownerKey = String(a ?? '');
        const handle = String(b ?? '');
        if (!ownerKey || !handle) return false;
        return this.ui.close(handle, ownerKey);
      }
      case 'gui_close_all': {
        const ownerKey = String(a ?? '');
        if (!ownerKey) return 0;
        return this.ui.closeOwnedBy(ownerKey);
      }
      case 'get':
        if (
          e &&
          ['name', 'mesh', 'collider', 'trigger', 'light', 'lightOffsetX', 'lightOffsetY', 'lightOffsetZ', 'enabled', 'active', 'clip'].includes(a)
        )
          return e[a as keyof Entity];
        break;
      case 'set':
        if (e && typeof a === 'string') {
          if ((a === 'active' || a === 'enabled') && typeof b === 'boolean') e[a] = b;
          else if (
            (a === 'mesh' || a === 'clip' || a === 'name' || a === 'light') &&
            typeof b === 'string'
          )
            e[a] = b;
          else if (this.isAuthoritative && ['lightOffsetX', 'lightOffsetY', 'lightOffsetZ'].includes(a) && Number.isFinite(b))
            e[a as 'lightOffsetX' | 'lightOffsetY' | 'lightOffsetZ'] = b;
          else if ((a === 'collider' || a === 'trigger') && Number.isFinite(b) && b >= 0) e[a] = b;
          else break;
          if (s.nodes.has(id)) s.refresh(id);
        }
        break;
      case 'destroy':
        if (s.nodes.has(id)) this.pending.add(id);
        else this.created = this.created.filter((n) => n.id !== id);
        break;
      case 'create':
        if (typeof a === 'string' && [b, c, d].every(Number.isFinite)) {
          const node = entity(a, { x: b, y: c, z: d });
          this.created.push(node);
          return node.id;
        }
        break;
      case 'near':
        return s.spatial.near(a, b, c);
      case 'support':
        if ([a, b, c].every(Number.isFinite))
          return support(this.zone, this.scene, { x: a, y: b, z: c }, this.maxSlope);
        return;
      case 'terrain': {
        const p = this.zone.terrain.sample(a, b);
        const surfaces = this.zone.library.surfaces;
        return (
          p && {
            ...p,
            material: surfaces[p.material].id,
            resource: p.resource >= 0 ? surfaces[p.resource]?.id : undefined,
            cover: p.cover >= 0 ? surfaces[p.cover]?.id : undefined,
            effect: p.effect >= 0 ? surfaces[p.effect]?.id : undefined,
            waterDepth: this.zone.terrain.depthAt(a, b, this.zone.environment.water),
          }
        );
      }
      case 'resource':
        return Object.hasOwn(this.zone.assets, a) ||
          Object.hasOwn(this.zone.scripts, a) ||
          Object.hasOwn(this.zone.prefabs, a)
          ? a
          : undefined;
      case 'zone':
        return { id: this.zone.id, name: this.zone.name, dimension: this.zone.dimension };
      case 'transition':
        if (this.context.network) break;
        if (Object.hasOwn(this.zone.transitions, a)) this.transfer = this.zone.transitions[a];
        break;
      // ---- Tags & Affordances ----
      case 'tags_get':
        return JSON.stringify(e?.tags ?? []);
      case 'tags_has':
        return Boolean(e?.tags?.some((t) => t.toLowerCase() === String(a).toLowerCase()));
      case 'tags_add':
        if (e && typeof a === 'string' && a.trim()) {
          const clean = a.trim();
          e.tags = e.tags ?? [];
          if (!e.tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
            e.tags.push(clean);
            if (s.nodes.has(id)) s.changed.add(id);
            return true;
          }
        }
        return false;
      case 'tags_remove':
        if (e?.tags && typeof a === 'string') {
          const low = a.trim().toLowerCase();
          const idx = e.tags.findIndex((t) => t.toLowerCase() === low);
          if (idx >= 0) {
            e.tags.splice(idx, 1);
            if (s.nodes.has(id)) s.changed.add(id);
            return true;
          }
        }
        return false;
      case 'affordances_get':
        return JSON.stringify(e ? resolveEntityAffordances(this.zone, e).values : {});
      case 'affordances_set':
        if (e) {
          const parsed = safeJsonParse<Entity['affordances']>(a);
          if (parsed && typeof parsed === 'object') e.affordances = parsed;
        }
        break;
      case 'get_npc_archetype':
        return e?.npc;
      case 'set_npc_archetype': {
        if (!e || !this.isAuthoritative) return false;
        const archId = typeof a === 'string' && a.trim() ? a.trim() : undefined;
        if (archId && !this.rpgCatalog?.npcs[archId]) return false;
        e.npc = archId;
        if (archId && this.rpgCatalog?.npcs[archId]?.tags?.length) {
          const merged = [...(e.tags ?? [])];
          for (const t of this.rpgCatalog.npcs[archId].tags!) {
            if (!merged.some((x) => x.toLowerCase() === t.toLowerCase())) merged.push(t);
          }
          e.tags = merged;
        }
        this.ai.syncEntities();
        if (archId) this.dispatch('npc_join', e.id, archId);
        if (s.nodes.has(id)) s.changed.add(id);
        return true;
      }
      case 'get_interactions':
        return JSON.stringify(e?.interactions ?? []);
      case 'set_interactions': {
        if (!e) return false;
        const parsed = safeJsonParse<unknown>(a);
        const list: InteractionAction[] = [];
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (list.length >= 16) break;
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const actionId = typeof rec.id === 'string' ? rec.id.trim().slice(0, 64) : '';
            const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 64) : '';
            if (actionId && label) list.push({ id: actionId, label });
          }
        }
        if (list.length) {
          e.interactions = list;
          e.interactive = true;
        } else {
          delete e.interactions;
          e.interactive = e.scripts.length > 0 || !!e.npc;
        }
        if (s.nodes.has(id)) s.changed.add(id);
        return true;
      }
      // ---- NPC / AI ----
      case 'ai_lua_done':
        if (typeof id !== 'string' || !id) return false;
        this.ai.handleLuaDone(id, Boolean(a), typeof b === 'string' ? b : undefined);
        return true;
      case 'ai_enable':
        if (e && this.isAuthoritative) {
          this.ai.enableAgent(e, safeJsonParse(a), true);
          return true;
        }
        return false;
      case 'ai_disable':
        if (e) {
          this.ai.disableAgent(e);
          return true;
        }
        return false;
      case 'ai_has':
        return Boolean(this.ai.getAgent(id));
      case 'ai_traits': {
        const ag = this.ai.getAgent(id);
        return ag ? JSON.stringify(ag.traits) : undefined;
      }
      case 'ai_emotion': {
        const ag = this.ai.getAgent(id);
        return ag ? JSON.stringify(ag.mind.emotion) : undefined;
      }
      case 'ai_social_id':
        return e ? this.ai.resolveSocialId(e, this.ai.getAgent(id)) : id;
      case 'ai_state': {
        const snap = this.ai.getAgentStateSnapshot(id);
        return snap ? JSON.stringify(snap) : undefined;
      }
      case 'ai_set_hp': {
        const ag = this.ai.getAgent(id);
        if (ag && Number.isFinite(a)) ag.hpRatio = Math.min(1, Math.max(0, a));
        break;
      }
      case 'ai_emit_entity_stimulus': {
        if (!e || !this.isAuthoritative) return false;
        const pos = s.nodes.has(id)
          ? s.position(id)
          : { x: e.transform.x, y: e.transform.y, z: e.transform.z };
        const opts = safeJsonParse<Record<string, any>>(b) ?? {};
        this.ai.emitStimulus(a, {
          worldPos: pos,
          entityId: id,
          actorId: opts.actorId ?? id,
          targetId: opts.targetId,
          radius: opts.radius,
          intensity: opts.intensity,
          loud: opts.loud,
          tags: Array.isArray(opts.tags) ? opts.tags : undefined,
        });
        return true;
      }
      case 'ai_emit_stimulus': {
        if (!this.isAuthoritative) return false;
        const opts = safeJsonParse<Record<string, any>>(b) ?? {};
        this.ai.emitStimulus(a, {
          worldPos:
            opts.worldPos ??
            (Number.isFinite(opts.x) ? { x: opts.x, y: opts.y ?? 0, z: opts.z ?? 0 } : undefined),
          entityId: opts.entityId,
          actorId: opts.actorId,
          targetId: opts.targetId,
          radius: opts.radius,
          intensity: opts.intensity,
          loud: opts.loud,
          tags: Array.isArray(opts.tags) ? opts.tags : undefined,
        });
        return true;
      }
      case 'ai_register_situation': {
        const def = safeJsonParse<SituationDefinition>(a);
        if (def) this.ai.registerSituation(def);
        break;
      }
      case 'ai_register_dialogue': {
        const def = safeJsonParse<DialoguePoolDefinition>(a);
        if (def) this.ai.registerDialoguePool(def);
        break;
      }
      case 'ai_get_situations':
        return JSON.stringify(this.ai.getSituations());
      case 'ai_get_dialogues':
        return JSON.stringify(this.ai.getDialoguePools());
      case 'ai_clear_defs':
        this.ai.clearDefinitions();
        break;
      // ---- Navigation (authoritative-only intents + state) ----
      case 'nav_move':
        if (!e || !this.isAuthoritative) return false;
        if (![a, b, c].every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
        return this.navDirector?.moveToPoint(id, a, b, c) ?? false;
      case 'nav_move_entity': {
        if (!e || !this.isAuthoritative || typeof a !== 'string' || !a) return false;
        if (!s.nodes.has(a)) return false;
        return this.navDirector?.moveToEntity(id, a) ?? false;
      }
      case 'nav_stop':
        if (!e || !this.isAuthoritative) return false;
        return this.navDirector?.cancel(id) ?? false;
      case 'nav_state': {
        const snap = this.navDirector?.state(id);
        return snap ? JSON.stringify(snap) : '';
      }
      case 'nav_sample': {
        if (!this.isAuthoritative) return '';
        const point = this.navDirector?.samplePointNear(a, b, c);
        return point ? [point.x, point.y, point.z] : '';
      }
      // ---- PlayerData (dual-scope: 'realm' | 'world') ----
      case 'pd_normalize':
        return this.playerData.normalizeActorId(String(a ?? ''));
      case 'pd_get': {
        const val = this.playerData.get(a, b ?? undefined, c as PlayerDataScope);
        return val === undefined ? undefined : JSON.stringify(val);
      }
      case 'pd_set':
        return this.playerData.set(a, b, safeJsonParse(c), d as PlayerDataScope);
      case 'pd_patch': {
        const patch = safeJsonParse<Record<string, unknown>>(c) ?? {};
        return JSON.stringify(this.playerData.patch(a, b, patch, d as PlayerDataScope));
      }
      case 'pd_delete':
        return this.playerData.delete(a, b ?? undefined, c as PlayerDataScope);
      case 'pd_has':
        return this.playerData.has(a, b ?? undefined, c as PlayerDataScope);
      case 'pd_list_actors':
        return JSON.stringify(this.playerData.listActors(a as PlayerDataScope));
      case 'pd_list_sections':
        return JSON.stringify(this.playerData.listSections(a, b as PlayerDataScope));
      case 'pd_transfer':
        return this.playerData.transfer(a, b, c, d, f, g as PlayerDataScope);
      // ---- GameKeys ----
      case 'gk_create': {
        const snap = this.gameKeys.create(a, safeJsonParse(b), c ? { description: c } : undefined);
        this.bindKeyListeners(snap.name);
        return JSON.stringify(snap);
      }
      case 'gk_get': {
        const snap = this.gameKeys.get(a);
        return snap ? JSON.stringify(snap) : undefined;
      }
      case 'gk_get_id': {
        const snap = this.gameKeys.getById(a);
        return snap ? JSON.stringify(snap) : undefined;
      }
      case 'gk_has':
        return this.gameKeys.has(a);
      case 'gk_list':
        return JSON.stringify(this.gameKeys.list());
      case 'gk_set':
        return JSON.stringify(this.gameKeys.setValue(a, safeJsonParse(b)));
      case 'gk_burn':
        return JSON.stringify(this.gameKeys.burn(a));
      case 'gk_consume':
        return JSON.stringify(this.gameKeys.consume(a));
    }
  };

  emit(id: string, signal: string, ...args: Value[]) {
    if (this.scene.enabled.has(id)) this.dispatch('emit', id, signal, ...args);
  }

  /**
   * Navigation event fan-out: the director's single event slot feeds the AI
   * manager's arrival/failure bookkeeping (owner-gated to AI intents) and the
   * Lua entity signals: `navigation.arrived` with the entity's ACTUAL arrival
   * position (falling back to the destination), `navigation.failed` with the
   * failure reason (including `'budget'`), `navigation.interrupted` on cancel.
   */
  private dispatchNavEvent(entityId: string, event: NavEvent) {
    if (this.disposed) return;
    this.ai.handleNavEvent(entityId, event);
    if (event.kind === 'arrived') {
      const p = event.arrival ?? event.destination;
      this.emit(entityId, 'navigation.arrived', p ? p.x : 0, p ? p.y : 0, p ? p.z : 0);
    } else if (event.kind === 'failed') {
      this.emit(entityId, 'navigation.failed', event.reason ?? '');
    } else if (event.kind === 'cancelled') {
      this.emit(entityId, 'navigation.interrupted');
    }
  }

  nearbyInteractions(catalog?: Catalog): InteractionOption[] {
    const p = this.player;
    const out: InteractionOption[] = [];
    const candidates = this.scene.spatial
      .near(p.x, p.z, interactionRadius)
      .filter((k) => {
        if (!this.scene.enabled.has(k)) return false;
        const n = this.scene.nodes.get(k);
        if (!n) return false;
        return (
          n.scripts.length > 0 ||
          !!n.interactive ||
          (n.interactions?.length ?? 0) > 0 ||
          !!n.npc ||
          !!n.transfer
        );
      })
      .map((k) => {
        const n = this.scene.nodes.get(k)!;
        const q = this.scene.position(k);
        const dist = Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
        return { n, q, dist };
      })
      .filter(
        (item) =>
          item.dist <= interactionRadius && clearSight(this.scene, p, item.q, 1, item.n.id),
      )
      // Spatial-query order can vary when entities are inserted or rebuilt. Use
      // entity id as a deterministic tie-breaker so equally close options do not
      // shuffle the interaction menu between polls.
      .sort((a, b) => a.dist - b.dist || a.n.id.localeCompare(b.n.id));

    for (const { n, q, dist } of candidates) {
      let actions: InteractionAction[];
      if (n.interactions?.length) {
        actions = n.interactions;
      } else if (n.transfer) {
        actions = [{ id: 'travel', label: 'Travel' }];
      } else {
        actions = [{ id: 'interact', label: 'Interact' }];
      }
      for (const act of actions) {
        out.push({
          key: `${n.id}:${act.id}`,
          entityId: n.id,
          entityName: n.name || n.id,
          actionId: act.id,
          actionLabel: act.label,
          distance: dist,
          worldPos: q,
        });
      }
    }
    return out;
  }

  private tryCoreInteraction(
    actorId: string,
    targetId: string,
    interaction?: string,
  ): { status: 'missing' | 'ok' | 'rejected'; error?: string } {
    if (!this.isAuthoritative) return { status: 'missing' };
    if (typeof this.dispatch !== 'function') return { status: 'missing' };
    const raw = this.dispatch(
      'ai_interaction_try',
      actorId,
      targetId,
      JSON.stringify(interaction !== undefined ? { actionId: interaction } : {}),
    );
    const text = String(raw ?? '');
    if (text === 'ok') return { status: 'ok' };
    if (text === 'missing' || text === '') return { status: 'missing' };
    if (text.startsWith('rejected:')) {
      return { status: 'rejected', error: text.slice(9) || 'interaction-rejected' };
    }
    return { status: 'rejected', error: text || 'interaction-rejected' };
  }

  /**
   * Actor-aware authoritative interaction boundary shared by players and AI.
   * Entity interaction identifiers are validated, core.Interaction access/reach and
   * decision hooks are consulted when a spec exists, and the existing entity
   * `interacted` dispatch is emitted once on success.
   */
  performActorInteraction(
    actorEntityId: string | undefined,
    actorId: string,
    targetEntityId: string,
    interaction?: string,
    opts: {
      actorPos?: { x: number; y: number; z: number };
      emitStimulus?: boolean;
      skipRangeCheck?: boolean;
    } = {},
  ): boolean | string {
    if (this.disposed) return 'simulation-disposed';
    const target = this.scene.nodes.get(targetEntityId);
    if (!target || !this.scene.enabled.has(targetEntityId)) return 'target-unavailable';
    let actorPos = opts.actorPos;
    if (actorEntityId !== undefined) {
      const actor = this.scene.nodes.get(actorEntityId);
      if (!actor || !this.scene.enabled.has(actorEntityId)) return 'actor-unavailable';
      actorPos = this.scene.position(actorEntityId);
    }
    if (!actorPos) return 'actor-unavailable';
    const interactions = target.interactions ?? [];
    let actionId = interaction;
    if (actionId !== undefined) {
      if (interactions.length && !interactions.some((item) => item.id === actionId)) {
        return 'unknown-interaction';
      }
    } else if (interactions.length > 1) {
      return 'ambiguous-interaction';
    } else if (interactions.length === 1) {
      actionId = interactions[0].id;
    }
    const targetPos = this.scene.position(targetEntityId);
    if (this.scene.solidRevision && !clearSight(this.scene, actorPos, targetPos, 1, targetEntityId)) {
      return 'out-of-sight';
    }
    const core = this.tryCoreInteraction(actorId, targetEntityId, actionId);
    if (core.status === 'rejected') return core.error || 'interaction-rejected';
    if (core.status === 'missing' && !opts.skipRangeCheck) {
      if (
        Math.hypot(actorPos.x - targetPos.x, actorPos.y - targetPos.y, actorPos.z - targetPos.z) >
        interactionRadius + 0.35
      ) {
        return 'out-of-range';
      }
    }
    if (this.spawnerRuntime?.isLootEntity(targetEntityId)) {
      if (!this.isAuthoritative) return 'interaction-rejected';
      if (actionId !== undefined && actionId !== 'collect') return 'unknown-interaction';
      const result = this.spawnerRuntime.collect(actorId, targetEntityId);
      if (!result.ok) return result.error || 'interaction-rejected';
      this.emit(targetEntityId, 'interacted', actorId, actionId ?? 'collect');
      return true;
    }
    if (actionId !== undefined) this.emit(targetEntityId, 'interacted', actorId, actionId);
    else this.emit(targetEntityId, 'interacted', actorId);
    if (this.isAuthoritative && this.deployables.has(targetEntityId)) {
      this.touchDeployable(targetEntityId);
    }
    if (opts.emitStimulus !== false) {
      this.ai.emitStimulus('entity_interacted', {
        tags: ['interaction'],
        worldPos: targetPos,
        radius: 14,
        intensity: 0.45,
        actorId,
        targetId: targetEntityId,
        entityId: targetEntityId,
      });
    }
    return true;
  }

  private performActionInteraction(
    actorEntityId: string,
    targetEntityId: string,
    interaction?: string,
  ): boolean | string {
    return this.performActorInteraction(
      actorEntityId,
      actorEntityId,
      targetEntityId,
      interaction,
    );
  }

  playAnimation(entityId: string, opts: PlayAnimationOptions): boolean {
    if (this.disposed) return false;
    const node = this.scene.nodes.get(entityId);
    if (!node || !this.scene.enabled.has(entityId)) return false;
    return this.animations.play(entityId, opts);
  }

  stopAnimation(entityId: string, opts: StopAnimationOptions = {}): boolean {
    if (this.disposed) return false;
    return this.animations.stop(entityId, opts);
  }

  getAnimationState(entityId: string): AnimationStateSnapshot | undefined {
    return this.animations.getState(entityId);
  }

  getActiveAnimations(): AnimationStateSnapshot[] {
    return this.animations.getActiveSnapshots();
  }

  private startActionAnimation(
    entityId: string,
    clip: string,
    opts: {
      durationSec?: number;
      loop?: boolean;
      speed?: number;
      onComplete?: 'return' | 'hold';
      fadeIn?: number;
    },
    token: string,
  ): boolean {
    const e = this.scene.nodes.get(entityId);
    if (!e || !this.scene.enabled.has(entityId) || !clip.trim()) return false;
    return this.animations.play(entityId, {
      state: clip.trim(),
      durationSec: opts.durationSec,
      loop: opts.loop,
      speed: opts.speed,
      onComplete: opts.onComplete,
      fadeIn: opts.fadeIn,
      owner: 'ai',
      token,
    });
  }

  private stopActionAnimation(entityId: string, token: string): void {
    this.animations.stop(entityId, { token, reason: 'stop' });
  }

  private invokeActionLuaStep(
    call: LuaStepInvocation,
  ): { status: 'pending' | 'done' | 'failed' | 'cancelled'; error?: string } {
    if (this.disposed) return { status: 'failed', error: 'simulation-disposed' };
    try {
      const raw = this.dispatch(
        'ai_lua_invoke',
        call.token,
        call.module,
        call.export,
        JSON.stringify({
          agentId: call.agentId,
          targetEntityId: call.targetEntityId,
          targetPoint: call.targetPoint,
          actionId: call.actionId,
          stepIndex: call.stepIndex,
          executionId: call.executionId,
          args: call.args,
        }),
        String(call.timeoutSec ?? 1),
      );
      if (raw === 'pending') return { status: 'pending' };
      if (raw === 'done') return { status: 'done' };
      if (raw === 'cancelled') return { status: 'cancelled' };
      const text = String(raw ?? '');
      if (text.startsWith('failed:')) return { status: 'failed', error: text.slice(7) || 'lua-failed' };
      return { status: 'failed', error: text || 'lua-failed' };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }

  private evaluateActionLuaFact(
    call: LuaFactInvocation,
  ): { ok: boolean; value?: unknown; error?: string } {
    if (this.disposed) return { ok: false, error: 'simulation-disposed' };
    try {
      const raw = this.dispatch(
        'ai_fact_provider',
        call.module,
        call.export,
        JSON.stringify(call.context),
        String(call.timeoutSec ?? 0.1),
      );
      const text = String(raw ?? '');
      if (text === 'missing') return { ok: true, value: undefined };
      if (text.startsWith('ok:')) {
        return { ok: true, value: safeJsonParse<unknown>(text.slice(3)) };
      }
      if (text.startsWith('error:')) return { ok: false, error: text.slice(6) };
      return { ok: false, error: 'invalid fact provider response' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  interact(id?: string, action?: string) {
    const p = this.player;
    const target =
      id ??
      this.scene.spatial
        .near(p.x, p.z, interactionRadius)
        .filter((k) => {
          const n = this.scene.nodes.get(k)!;
          return (
            n.scripts.length ||
            n.interactive ||
            (n.interactions?.length ?? 0) > 0 ||
            !!n.npc ||
            !!n.transfer
          );
        })
        .sort((a, b) => this.distance(a) - this.distance(b))[0];
    if (!target || !this.scene.enabled.has(target)) return;
    const door = this.scene.nodes.get(target)?.transfer;
    if (door && !this.context.network && (!action || action === 'travel')) {
      const q = this.scene.position(target);
      if (
        Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) > interactionRadius ||
        !clearSight(this.scene, p, q, 1, target)
      )
        return;
      this.transfer = this.zone.transitions[door.key];
      return;
    }
    const actor = this.context.localActorId ?? 'player:local';
    const result = this.performActorInteraction(undefined, actor, target, action, {
      actorPos: p,
      // Explicit player target selection is validated by the caller/UI; preserve
      // the established direct-interact semantics when no core spec is registered.
      skipRangeCheck: id !== undefined && !this.context.interact,
    });
    if (result !== true) return;
    this.context.interact?.(target, action);
  }

  private distance(id: string) {
    const p = this.scene.position(id);
    return Math.hypot(this.player.x - p.x, this.player.y - p.y, this.player.z - p.z);
  }

  private structuralGeometryBounds(
    entities: Iterable<Entity>,
    scene: SceneData,
  ): { bounds?: GeometryBounds; full: boolean } {
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    let full = false;
    const v = new Vector3();
    for (const e of entities) {
      if (!e || (!e.solid && !e.dungeon)) continue;
      if (!scene.nodes.has(e.id) || !scene.enabled.has(e.id)) continue;
      if (e.dungeon) {
        full = true;
        continue;
      }
      const solid = e.solid!;
      const world = scene.world.get(e.id);
      if (!world) {
        full = true;
        continue;
      }
      const { width, height, depth } = solid;
      for (let sx = -1; sx <= 1; sx += 2) {
        for (let sz = -1; sz <= 1; sz += 2) {
          for (const y of [0, -height]) {
            v.set((sx * width) / 2, y, (sz * depth) / 2).applyMatrix4(world);
            if (v.x < minX) minX = v.x;
            if (v.x > maxX) maxX = v.x;
            if (v.z < minZ) minZ = v.z;
            if (v.z > maxZ) maxZ = v.z;
          }
        }
      }
    }
    if (full) return { full: true };
    if (!Number.isFinite(minX)) return { full: false };
    return { bounds: { minX, minZ, maxX, maxZ }, full: false };
  }

  private mergeStructuralBounds(
    a: { bounds?: GeometryBounds; full: boolean },
    b: { bounds?: GeometryBounds; full: boolean },
  ): { bounds?: GeometryBounds; full: boolean } {
    if (a.full || b.full) return { full: true };
    if (!a.bounds) return b;
    if (!b.bounds) return a;
    return {
      full: false,
      bounds: {
        minX: Math.min(a.bounds.minX, b.bounds.minX),
        minZ: Math.min(a.bounds.minZ, b.bounds.minZ),
        maxX: Math.max(a.bounds.maxX, b.bounds.maxX),
        maxZ: Math.max(a.bounds.maxZ, b.bounds.maxZ),
      },
    };
  }

  /** Keep the director's geometry source on the current scene and invalidate changed regions. */
  private syncNavGeometry(change: { bounds?: GeometryBounds; full: boolean }): void {
    const director = this.navDirector;
    if (!director) return;
    director.setScene(this.scene);
    if (change.full) director.invalidate();
    else if (change.bounds) director.invalidate(change.bounds);
  }

  private flush() {
    if (this.pending.size || this.created.length) {
      const removed = new Set<string>();
      for (const id of this.pending) for (const n of this.scene.branch(id)) removed.add(n.id);
      this.pending.clear();
      const oldScene = this.scene;
      const removedEntities: Entity[] = [];
      for (const id of removed) {
        const node = oldScene.nodes.get(id);
        if (node) removedEntities.push(node);
      }
      const createdEntities = this.created.slice();
      for (const id of [...removed].reverse()) {
        this.transientEntities.delete(id);
        this.animations.clearEntity(id, 'destroy');
        this.ui.closeOwnedByEntity(id);
        this.locomotion.clearEntity(id);
        this.actorVitals.delete('npc:' + id);
        if (this.deployables.delete(id)) {
          this.context.onDeployableChanged?.(null, id);
        }
        this.dispatch('npc_leave', id);
        this.dispatch('remove', id);
        this.context.network?.remove(id);
      }
      this.scripted = this.scripted.filter((id) => !removed.has(id));
      const changed = this.scene.changed;
      for (const e of this.created) changed.add(e.id);
      this.zone.entities = this.zone.entities.filter((n) => !removed.has(n.id)).concat(this.created);
      this.created = [];
      this.scene = new SceneData(this.zone.entities);
      if (this.isAuthoritative) this.ai.syncEntities();
      if (this.navDirector) {
        const removedChange = this.structuralGeometryBounds(removedEntities, oldScene);
        const createdChange = this.structuralGeometryBounds(createdEntities, this.scene);
        this.syncNavGeometry(this.mergeStructuralBounds(removedChange, createdChange));
      }
      if (this.context.side === 'server') {
        this.scene.changed.clear();
        for (const id of changed) if (this.scene.nodes.has(id)) this.scene.changed.add(id);
      }
      this.count = this.dispatch('count');
    }
    for (const id of this.scripted) {
      const now = this.scene.enabled.has(id);
      if (now !== this.enabled.has(id)) {
        this.dispatch('enable', id, now);
        if (now) this.enabled.add(id);
        else {
          this.enabled.delete(id);
          this.ui.closeOwnedByEntity(id);
        }
      }
    }
  }

  replicate(add: Entity[], remove: string[]) {
    for (const id of remove) if (this.scene.nodes.has(id)) this.pending.add(id);
    this.created.push(...add);
    this.flush();
  }

  walk(x: number, z: number) {
    const next = walk(this.zone, this.scene, this.player, x, z, this.maxSlope);
    if (next) this.player = next;
    return !!next;
  }

  private step(dt: number) {
    const localActor = this.context.localActorId ?? 'player:local';
    const localDead = this.isActorDead(localActor);
    if (!this.context.network) this.player = settle(this.zone, this.scene, this.player, dt);
    if (!this.context.network && !localDead && this.goal) {
      const p = this.player,
        dx = this.goal.x - p.x,
        dz = this.goal.z - p.z,
        dist = Math.hypot(dx, dz);
      const k = Math.min(1, (this.speed * dt) / (dist || 1));
      const next = advance(this.zone, this.scene, p, dx * k, dz * k, this.maxSlope);
      if (dist < 0.001 || p === next) this.goal = undefined;
      this.player = next;
    } else if (localDead) {
      this.goal = undefined;
    }
    if (!this.context.network && !localDead) {
      this.triggers = this.checkTriggers(
        localActor,
        this.player,
        this.triggers,
      );
    }
    if (this.isAuthoritative) {
      this.ai.tick(dt);
      this.navDirector?.tick(dt);
      this.spawnerRuntime?.tick(dt);
      this.deployableSweep += dt;
      if (this.deployableSweep >= 1) {
        this.deployableSweep = 0;
        const now = Date.now();
        for (const [did, rec] of this.deployables) {
          if (rec.ttlSeconds > 0 && rec.expiresAt > 0 && now >= rec.expiresAt) {
            this.pending.add(did);
            this.deployables.delete(did);
            this.context.onDeployableChanged?.(null, did);
          }
        }
      }
    }
    if (this.context.resolveAnimationProfile && this.isAuthoritative) {
      for (const [id] of this.scene.nodes) {
        if (!this.scene.enabled.has(id)) {
          this.locomotion.clearEntity(id);
          continue;
        }
        const profile = this.context.resolveAnimationProfile(id);
        if (!profile) {
          this.locomotion.clearEntity(id);
          continue;
        }
        this.locomotion.update(id, this.scene.position(id), dt, profile, this.animations);
      }
    }
    for (const id of this.animations.getAllActiveEntityIds()) {
      if (!this.scene.nodes.has(id)) {
        this.animations.clearEntity(id, 'destroy');
        this.ui.closeOwnedByEntity(id);
      } else if (!this.scene.enabled.has(id)) {
        this.animations.clearEntity(id, 'disable');
        this.ui.closeOwnedByEntity(id);
      }
    }
    this.animations.tick(dt, (id) => this.scene.nodes.has(id) && this.scene.enabled.has(id));
    this.ui.tick(Date.now());
    const start = performance.now();
    (this.context.clock ?? localClock).tickClock(dt);
    this.dispatch('tick', true, dt);
    this.luaMS += performance.now() - start;
    this.flush();
  }

  checkTriggers(actor: string, p: Point, prior: Set<string>) {
    const s = this.scene,
      next = new Set<string>();
    for (const id of s.spatial.near(p.x, p.z, s.maxRadius)) {
      const r = s.nodes.get(id)!.trigger;
      if (!r) continue;
      const q = s.position(id);
      if (
        Math.hypot(p.x - q.x, s.solidRevision ? p.y - q.y : 0, p.z - q.z) <=
        r * s.world.get(id)!.getMaxScaleOnAxis()
      ) {
        next.add(id);
        if (!prior.has(id)) this.emit(id, 'entered', actor);
      }
    }
    for (const id of prior) if (!next.has(id)) this.emit(id, 'exited', actor);
    return next;
  }

  update(dt: number) {
    this.context.network?.tick();
    const start = performance.now();
    this.luaMS = 0;
    this.ai.beginUpdate();
    this.elapsed += Math.min(0.25, dt);
    while (this.elapsed >= 1 / 60) {
      this.step(1 / 60);
      this.elapsed -= 1 / 60;
    }
    this.ai.endUpdate();
    const luaStart = performance.now();
    this.dispatch('tick', false, dt);
    this.luaMS += performance.now() - luaStart;
    this.timeMS = performance.now() - start;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.dispatch('world_unloading', this.zone.id);
    for (const id of [...this.scripted].reverse()) this.dispatch('remove', id);
    this.scripted = [];
    this.count = 0;
    this.unsubPd?.();
    for (const fn of this.keyUnsubs) fn();
    this.keyUnsubs = [];
    this.ui.dispose();
    this.spawnerRuntime?.dispose();
    this.ai.clear();
    this.navDirector?.dispose();
    (this.context.clock ?? localClock).clearClock();
  }
}
