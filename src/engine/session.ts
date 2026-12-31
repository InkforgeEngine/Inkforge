import {
  sourceFor,
  validateBindings,
  parseCatalog,
  type ItemStack,
  type Sheet,
  type Verb,
} from './gameplay/catalog';
import { PlayerDataStore } from './gameplay/playerData';
import { playerRepresentationForZone } from './gameplay/appearance';
import {
  validateModelRegionSet,
  validateModelRepresentation,
  type ModelRepresentation,
  type ModelRegion,
} from './representation';
import { createRuntimeAnimationResolver } from './animation/runtimeResolver';
import {
  validateRigCalibration,
  type RigCalibration,
} from './animation/calibration';
import {
  animationProfileBankReferences,
  parseAnimationProfilePayload,
  validateAnimationProfile,
  type AnimationProfile,
} from './animation/profile';
import {
  captureLocalDocument,
  hydrateLocalDocument,
  loadCachedDocument,
  saveLocalDocument,
  swapWorldScope,
  type LocalPlayerDataDocument,
} from './gameplay/localPlayerData';
import {
  clearResourceLibraries,
  effectiveZone,
  librariesFor,
  materializePaletteMaterial,
  materializeSurface,
  rememberLibraries,
  type DialogueView,
  type GameLibrary,
  type JournalView,
} from './gameplay/library';
import { validateZoneAi } from './ai/content';
import type { AiAgentConfig } from './ai/types';
import type { DungeonViewMode } from '../render/stone';
import { soundEngine } from './audio';
import {
  Multiplayer,
  type RealmSession,
  type Gateway,
  type NetworkTimeouts,
} from '../multiplayer/client';
import { RemoteAuthorSession } from '../multiplayer/author';
import { GatewayContentSession } from '../resources/gatewayContent';
import { extractStrokePatch, type AuthorDelta } from '../../Server/packages/shared/authoring';
import type { DownloadCache } from '../resources/cache';
import type { CharacterIntent, Route } from '../../Server/packages/shared/protocol';
import type { Network } from '../../Server/packages/shared/network';
import type { ModelCacheStats } from '../render/modelCache';
import { Resources } from '../resources/resolver';
import {
  content,
  importContent,
  validatePrefab,
  mountLocalModelRegions,
  mountLocalRigCalibrations,
  mountLocalAnimationProfiles,
  removeLocalModelRegions,
  removeLocalRigCalibration,
  removeLocalAnimationProfile,
  mountLocalUiResources,
  removeLocalUiResource,
  mountLocalRepresentations,
  removeLocalRepresentation,
} from '../resources/project';
import { extractUiDocumentDependencies } from '../ui/declarative/compiler';
import { ClientUiRuntime } from '../ui/declarative/runtime';
import type { UiActionContract, UiControlMessage } from '../ui/declarative/contracts';
import { clearSight } from './surfaces';
import { interactionRadius } from '../../Server/packages/shared/protocol';
import {
  parseResourceRestrictions,
  reference,
  resourceId,
  sha256,
  validateRestrictionProvenance,
  type Descriptor,
  type Ref,
  type ResourceId,
  type ResourceRestriction,
  type ResourceRestrictionProvenance,
} from '../resources/catalog';
import {
  hydrateAuthoringResources,
  projectAuthoringZone,
  referencedAuthoringResourceIds,
  type HydratedAuthoringResources,
} from '../resources/authoringHydration';
import { payloadRequiredReferences, serializePrefab } from '../resources/authoringSchemas';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type {
  ContentResourceDetail,
  ContentVisibility,
} from '../../Server/packages/shared/content';
import { History, Modes, type Mode, type Grant } from './access';
import { inputArbiter } from '../ui/inputArbiter';
import {
  syncLandmarks,
  type Zone,
  instance,
  type Destination,
  type LocalModelRegions,
  type LocalRigCalibration,
  type LocalAnimationProfile,
  type LocalRepresentation,
  type LocalUiResource,
  localAppearanceDigest,
} from './world';
import { SceneData, instantiate, uid, type Entity, type Prefab, type Script } from './scene';
import { authorEntities, type Operation } from './authoring';
import {
  clearOverridePath,
  cloneValue,
  detachPrefabSource,
  duplicatePrefabSource as clonePrefabSource,
  entityPatch,
  formatPrefabDiagnostics,
  mappedParentFor,
  prefabSourceFor,
  instanceGroups,
  recordEntityOverrides,
  resolvePrefabNode,
  setOverrideEntry,
  syncPrefabInstances,
  syncAllPrefabInstances,
  validatePrefabEntity,
  validatePrefabOverrides,
  type PrefabSource,
} from './prefab';
import { surfaceRole } from './materials';
import { Stroke, type Brush, type Point } from './terrain';
import {
  Simulation,
  type ActorVitalsEvent,
  type AudioEvent,
  type ChatMessage,
  type FeedbackEvent,
  type HudConfig,
} from './simulation';
import type { EngineBridge } from '../scripting/runtime';
import { getStdlibModules } from '../scripting/vfs';
export type Shelf =
  | 'Dimensions'
  | 'Scene'
  | 'Terrain'
  | 'Library'
  | 'Materials'
  | 'Zone'
  | 'Lua'
  | 'RPG'
  | 'AI';
type Store = {
  load(id: string): Promise<Zone>;
  save(zone: Zone): Promise<void>;
  saveModelRegions?(record: LocalModelRegions): Promise<void>;
};
export type DungeonTool = 'select' | 'move' | 'resize' | 'rotate' | 'drawTunnel' | 'cutTunnel';
export type DungeonSelection = { entityId: string; kind: 'section' | 'tunnel'; id: string };
export interface PrefabEditContext {
  prefabId: string;
  pin?: Ref;
  owner: 'local' | 'library' | 'resource';
  libraryId?: string;
  libraryIndex?: number;
  originalPrefab: Prefab;
  originalZone: Zone;
  originalScene: SceneData;
  originalHistory: History;
  originalSaved: number;
  originalSelected: string;
  originalShelf: Shelf;
  originalPlacement?: Session['placement'];
}
export class Session extends EventTarget {
  history: History;
  saved = 0;
  drafts = new Map<string, { source: string; defaults: string; descriptions?: Record<string, string> }>();
  applyDrafts() {
    if (!this.drafts.size) return true;
    this.access.edit('editor.scripts');
    const scripts = { ...this.zone.scripts };
    try {
      for (const [id, { source, defaults, descriptions }] of this.drafts) {
        const props = JSON.parse(defaults);
        if (
          !props ||
          Array.isArray(props) ||
          typeof props !== 'object' ||
          Object.values(props).some((v) => !['boolean', 'number', 'string'].includes(typeof v))
        )
          throw Error(id + ' needs a JSON object of numbers, strings and booleans');
        this.bridge.setGlobal('InkforgeSource', source);
        const err = this.bridge.executeRaw<string | undefined>(
          'local f,err=load(InkforgeSource,"@resource","t",{}); InkforgeSource=nil; return err',
        );
        if (err) throw Error(id + ' · ' + err);
        const rawDescriptions = descriptions ?? scripts[id]?.propertyDescriptions;
        const cleanedDescriptions: Record<string, string> = {};
        if (rawDescriptions) {
          for (const [k, v] of Object.entries(rawDescriptions)) {
            if (!Object.hasOwn(props, k) || typeof v !== 'string') continue;
            const trimmed = v.trim();
            if (trimmed) cleanedDescriptions[k] = trimmed;
          }
        }
        const nextScript: Script = { ...scripts[id], source, defaults: props };
        if (Object.keys(cleanedDescriptions).length) nextScript.propertyDescriptions = cleanedDescriptions;
        else delete nextScript.propertyDescriptions;
        scripts[id] = nextScript;
      }
      this.drafts.clear();
      const prevScripts = this.zone.scripts;
      this.change('scripts', scripts, 'editor.scripts');
      if (this.remoteAuthor && !this.applyingRemote) {
        const upsert: typeof scripts = {};
        for (const [k, v] of Object.entries(scripts)) {
          if (prevScripts[k] !== v) upsert[k] = v;
        }
        if (Object.keys(upsert).length) this.emitRemoteDelta({ kind: 'scripts', upsert });
      }
      return true;
    } catch (error) {
      this.error(error);
      return false;
    }
  }
  sim?: Simulation;
  scene: SceneData;
  selected = '';
  shelf: Shelf = 'Scene';
  brush: Brush = {
    tool: 'Raise',
    radius: 3,
    strength: 0.32,
    falloff: 1,
    target: 1,
    material: 0,
    layer: 'base',
  };
  stroke?: Stroke;
  placement?: { prefab: Prefab; ref?: string; pin?: Ref };
  prefabEdit?: PrefabEditContext;
  gizmo: 'translate' | 'rotate' = 'translate';
  snap = false;
  dungeonView: DungeonViewMode = 'interior';
  dungeonTool: DungeonTool = 'select';
  dungeonSelection?: DungeonSelection;
  dungeonNewTunnel = { width: 4, height: 4 };
  dungeonDrawFrom?: { entityId: string; sectionId: string };
  rotation = 0;
  scale = 1;
  consoleOpen = false;
  navDebug = false;
  navProfile = 'human';
  logs: string[] = [];
  message = '';
  stats = '';
  loading = false;
  version = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private localRegionRecords = new Map<string, LocalModelRegions>();
  private localRigCalibrationRecords = new Map<string, LocalRigCalibration>();
  private localAnimationProfileRecords = new Map<string, LocalAnimationProfile>();
  private localRepresentationRecords = new Map<string, LocalRepresentation>();
  private localUiRecords = new Map<string, LocalUiResource>();
  constructor(
    public zone: Zone,
    public access: Modes,
    private bridge: EngineBridge,
    private bootstrap: string,
    private store: Store,
    private resetUI: () => void,
    readonly resources = new Resources(),
    private readonly options: {
      undoLimit?: () => number;
      defaultSnap?: boolean;
      networkTimeouts?: () => NetworkTimeouts;
      downloadCache?: DownloadCache;
      persistSharedLibrary?: (
        session: Session,
        id: string,
        library: GameLibrary,
      ) => void | Promise<void | { affectedZones?: { id: string; state: string }[]; warning?: string }>;
    } = {},
  ) {
    super();
    this.history = new History(access, options.undoLimit);
    this.snap = options.defaultSnap ?? false;
    this.scene = new SceneData(zone.entities);
    this.uiRuntime = new ClientUiRuntime({
      resources: this.resources,
      sendAction: (req) => {
        if (this.remote) this.remote.sendUiAction(req);
        else this.sim?.handleUiAction('player:local', req);
      },
      sendClose: (instanceId, generation) => {
        if (this.remote) this.remote.sendUiClose(instanceId, generation);
        else this.sim?.handleUiClientClose('player:local', instanceId, generation);
      },
      onError: (msg) => this.log(msg),
    });
    this.loadLocalResources(zone);
    if (this.mode !== 'editor') this.run(zone);
  }

  private loadLocalResources(zone: Zone) {
    this.localRegionRecords.clear();
    this.localRigCalibrationRecords.clear();
    this.localAnimationProfileRecords.clear();
    this.localRepresentationRecords.clear();
    this.localUiRecords.clear();
    for (const record of zone.modelRegionResources ?? []) {
      this.localRegionRecords.set(record.id, record);
      try {
        mountLocalModelRegions(this.resources, [record], true);
      } catch (error) {
        this.logs.push(`Local model regions ${record.id}: ${(error as Error).message}`);
      }
    }
    for (const record of zone.rigCalibrationResources ?? []) {
      this.localRigCalibrationRecords.set(record.id, record);
      try {
        mountLocalRigCalibrations(this.resources, [record], true);
      } catch (error) {
        this.logs.push(`Local rig calibration ${record.id}: ${(error as Error).message}`);
      }
    }
    for (const record of zone.animationProfileResources ?? []) {
      this.localAnimationProfileRecords.set(record.id, record);
      try {
        mountLocalAnimationProfiles(this.resources, [record], true);
      } catch (error) {
        this.logs.push(`Local animation profile ${record.id}: ${(error as Error).message}`);
      }
    }
    for (const record of zone.representationResources ?? []) {
      this.localRepresentationRecords.set(record.id, record);
      try {
        mountLocalRepresentations(this.resources, [record], true);
      } catch (error) {
        this.logs.push(`Local representation ${record.id}: ${(error as Error).message}`);
      }
    }
    for (const record of zone.uiResources ?? []) {
      this.localUiRecords.set(record.id, record);
      try {
        mountLocalUiResources(this.resources, [record], true);
      } catch (error) {
        this.logs.push(`Local UI resource ${record.id}: ${(error as Error).message}`);
      }
    }
  }

  private persistLocalResources(zone = this.zone) {
    if (this.localRegionRecords.size) {
      zone.modelRegionResources = [...this.localRegionRecords.values()];
    } else {
      delete zone.modelRegionResources;
    }
    if (this.localRigCalibrationRecords.size) {
      zone.rigCalibrationResources = [...this.localRigCalibrationRecords.values()];
    } else {
      delete zone.rigCalibrationResources;
    }
    if (this.localAnimationProfileRecords.size) {
      zone.animationProfileResources = [...this.localAnimationProfileRecords.values()];
    } else {
      delete zone.animationProfileResources;
    }
    if (this.localRepresentationRecords.size) {
      zone.representationResources = [...this.localRepresentationRecords.values()];
    } else {
      delete zone.representationResources;
    }
    if (this.localUiRecords.size) {
      zone.uiResources = [...this.localUiRecords.values()];
    } else {
      delete zone.uiResources;
    }
  }
  get active() {
    return this.sim?.zone ?? this.zone;
  }
  get graph() {
    if (this.sim) return this.sim.scene;
    if (this.mode === 'editor') return this.authoringRenderScene();
    return this.scene;
  }
  get mode() {
    return this.access.mode;
  }
  get dirty() {
    if (this.remoteAuthor)
      return this.remoteAuthor.dirty || this.drafts.size > 0 || !!this.stroke?.hasChanges;
    return this.drafts.size > 0 || this.history.revision !== this.saved || !!this.stroke?.hasChanges;
  }
  get current() {
    return this.scene.nodes.get(this.selected);
  }
  subscribe = (fn: () => void) => {
    this.addEventListener('change', fn);
    return () => this.removeEventListener('change', fn);
  };
  notify = () => {
    this.version++;
    this.dispatchEvent(new Event('change'));
  };
  log = (s: string) => {
    if (!this.access.can('developer.console')) return;
    this.logs = [...this.logs.slice(-199), s];
    if (this.consoleOpen) this.notify();
  };
  toast = (text: string) => {
    this.message = text;
    this.notify();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.message = '';
      this.notify();
    }, 3800);
  };
  error = (e: unknown) => {
    this.log(String(e));
    this.toast(String(e));
  };
  private approvals = new Map<string, string>();
  approved(id: string) {
    return this.approvals.has(id) && this.approvals.get(id) === this.zone.scripts[id]?.source;
  }
  approve(id: string, allow: boolean) {
    this.access.edit('editor.scripts');
    this.access.require('developer.execute');
    if (allow) this.approvals.set(id, this.zone.scripts[id].source);
    else this.approvals.delete(id);
    this.notify();
  }
  private localSheet?: Sheet;
  characterError = '';
  selectedWeapon?: { id: string; uid?: string };
  targetId = '';
  aimPoint?: Point;
  playerYaw = 0;
  /** Authoritative appearance for the local player (null means procedural fallback). */
  playerAppearance: ModelRepresentation | null = null;
  /** Read-only visual model state hook installed by the active viewport. */
  modelState?: (target: string | number) =>
    | {
        state: string;
        ref?: string;
        key?: string;
        format?: string;
        parts?: number;
        meshes?: number;
        materials?: number;
        animation?: import('../render/characterVisual').CharacterAnimationDiagnostics;
        downedPose?: 'clip' | 'fallback';
        textureFingerprints?: readonly string[];
        error?: string;
      }
    | undefined;
  /** Read-only decoded model cache counters installed by the active viewport. */
  modelStats?: () => ModelCacheStats;
  readonly actorVitals = new Map<string, Record<string, { current: number; max: number }>>();
  dialogue: DialogueView | null = null;
  journal: JournalView = [];
  journalOpen = false;
  feedback: {
    id: number;
    text: string;
    kind?: string;
    x?: number;
    y?: number;
    z?: number;
    at: number;
  }[] = [];
  hudConfig: HudConfig = {};
  chatMessages: ChatMessage[] = [];
  chatBubbles: {
    id: string;
    sender: string;
    text: string;
    expiresAt: number;
    x?: number;
    y?: number;
    z?: number;
  }[] = [];
  runtimePlacement?: { item: ItemStack; prefab: string; range: number; yaw: number };
  lastChatAt = 0;
  readonly deadActors = new Set<string>();
  readonly deadPeerIds = new Set<number>();
  readonly actorPlayerIds = new Map<string, number>();
  localDeathInfo?: { source?: string; at: number };
  actorPosition?: (actorId: string) => { x: number; y: number; z: number } | undefined;
  projectWorld?: (
    x: number,
    y: number,
    z: number,
  ) => { x: number; y: number; visible: boolean } | undefined;
  private feedbackSeq = 0;
  private chatMessageSeq = 0;
  private feedbackTimers: ReturnType<typeof setTimeout>[] = [];
  readonly uiRuntime: ClientUiRuntime;
  private readonly uiActionsCache = new Map<string, Readonly<Record<string, UiActionContract>>>();
  get characterSheet(): Sheet | undefined {
    return this.remote ? this.remote.sheet : this.localSheet;
  }
  get localActorId(): string {
    return (
      this.sim?.context.localActorId ??
      this.realm?.account ??
      this.characterSheet?.actor ??
      'player:local'
    );
  }
  isActorDead(actorId: string): boolean {
    return this.deadActors.has(actorId);
  }
  isPeerDead(playerId: number): boolean {
    return this.deadPeerIds.has(playerId);
  }
  get isLocalPlayerDead(): boolean {
    return this.deadActors.has(this.localActorId);
  }
  requestRespawn() {
    if (!this.isLocalPlayerDead) return;
    if (this.remote) this.remote.requestRespawn();
    else this.sim?.respawnLocalPlayer();
  }
  setTarget(id: string) {
    if (this.targetId === id) return;
    this.targetId = id;
    this.notify();
  }
  setActorVitals(
    actorId: string,
    snap: Record<string, { current: number; max: number; isHealth?: boolean }>,
  ) {
    this.actorVitals.set(actorId, { ...snap });
    const healthPools = Object.entries(snap).filter(
      ([id, pool]) => pool.isHealth === true || id === 'health' || id === 'hp',
    );
    if (!healthPools.length) return;
    if (healthPools.some(([, pool]) => pool.current <= 0)) {
      this.deadActors.add(actorId);
      if (actorId === this.localActorId && !this.localDeathInfo) {
        this.localDeathInfo = { at: Date.now() };
      }
    } else {
      this.deadActors.delete(actorId);
      if (actorId === this.localActorId) this.localDeathInfo = undefined;
    }
  }
  handleVitalsEvent(evt: ActorVitalsEvent) {
    const prev = this.actorVitals.get(evt.actorId) ?? {};
    this.actorVitals.set(evt.actorId, {
      ...prev,
      [evt.poolId]: { current: evt.current, max: evt.max },
    });
    if (evt.playerId !== undefined) {
      this.actorPlayerIds.set(evt.actorId, evt.playerId);
    }
    const peerId = evt.playerId ?? this.actorPlayerIds.get(evt.actorId);
    const isHpPool = evt.isHealth === true || evt.poolId === 'health' || evt.poolId === 'hp';
    if (evt.kind === 'death' || (isHpPool && evt.current <= 0)) {
      this.deadActors.add(evt.actorId);
      if (peerId !== undefined) this.deadPeerIds.add(peerId);
      if (evt.actorId === this.localActorId) {
        this.localDeathInfo = { source: evt.sourceId || undefined, at: Date.now() };
        this.remote?.cancelMovement();
      }
    } else if (evt.kind === 'revive' || (isHpPool && evt.current > 0)) {
      this.deadActors.delete(evt.actorId);
      if (peerId !== undefined) this.deadPeerIds.delete(peerId);
      if (evt.actorId === this.localActorId) {
        this.localDeathInfo = undefined;
      }
    }
    const resolvePos = () => {
      if (evt.entityId && this.graph.nodes.has(evt.entityId)) {
        const p = this.graph.position(evt.entityId);
        return { x: p.x, y: p.y + 1.9, z: p.z };
      }
      return this.actorPosition?.(evt.actorId);
    };
    if ((evt.kind === 'damage' || evt.kind === 'death') && evt.amount > 0) {
      const pos = resolvePos();
      this.handleFeedbackEvent({
        text: `-${Math.round(evt.amount)}`,
        kind: 'damage',
        ...(pos ? { x: pos.x, y: pos.y, z: pos.z } : {}),
      });
    } else if (evt.kind === 'heal' && evt.amount > 0) {
      const pos = resolvePos();
      this.handleFeedbackEvent({
        text: `+${Math.round(evt.amount)}`,
        kind: 'heal',
        ...(pos ? { x: pos.x, y: pos.y, z: pos.z } : {}),
      });
    }
    this.notify();
  }
  handleFeedbackEvent(evt: FeedbackEvent) {
    const id = ++this.feedbackSeq;
    const item = {
      id,
      text: evt.text,
      kind: evt.kind,
      x: evt.x,
      y: evt.y,
      z: evt.z,
      at: performance.now(),
    };
    this.feedback = [...this.feedback.slice(-24), item];
    const timer = setTimeout(() => {
      const idx = this.feedbackTimers.indexOf(timer);
      if (idx >= 0) this.feedbackTimers.splice(idx, 1);
      this.feedback = this.feedback.filter((f) => f.id !== id);
      this.notify();
    }, 1150);
    this.feedbackTimers.push(timer);
    this.notify();
  }
  handleAudioEvent(evt: AudioEvent) {
    if (evt.x !== undefined && evt.z !== undefined && this.sim) {
      soundEngine.playPositionalTone(
        { x: evt.x, y: evt.y ?? 0, z: evt.z },
        { ...this.sim.player, yaw: this.playerYaw },
        evt.frequency,
        evt.duration,
        { type: evt.type, volume: evt.volume, maxDistance: evt.maxDistance },
      );
    } else {
      soundEngine.playTone(evt.frequency, evt.duration, { type: evt.type, volume: evt.volume });
    }
  }
  setDialogueView(view: DialogueView | null) {
    this.dialogue = view;
    this.notify();
  }
  setJournalView(view: JournalView) {
    this.journal = Array.isArray(view) ? view : [];
    this.notify();
  }
  setHudConfig(cfg: HudConfig) {
    this.hudConfig = { ...cfg };
    this.notify();
  }
  handleUiControl(msg: UiControlMessage) {
    this.uiRuntime.handleControl(msg);
  }
  private preloadUiActions() {
    this.uiActionsCache.clear();
    for (const desc of this.resources.listAll('ui')) {
      void this.resources
        .read(desc)
        .then(async (blob) => {
          const parsed = extractUiDocumentDependencies(await blob.text(), desc.id);
          this.uiActionsCache.set(`${desc.id}@${desc.revision}`, parsed.actions);
          if (!this.uiActionsCache.has(desc.id)) this.uiActionsCache.set(desc.id, parsed.actions);
        })
        .catch(() => undefined);
    }
  }
  private resolveUiActionsFromZone(docRef: string): Readonly<Record<string, UiActionContract>> | undefined {
    const cached = this.uiActionsCache.get(docRef);
    if (cached) return cached;
    const local = this.active.uiResources?.find((entry) => entry.id === docRef);
    if (!local) return undefined;
    try {
      return extractUiDocumentDependencies(local.value, local.id).actions;
    } catch {
      return undefined;
    }
  }
  chooseDialogue(choiceId: string) {
    if (this.remote) this.remote.chooseDialogue(choiceId);
    else if (this.sim) this.sim.dialogueChoose('player:local', choiceId);
  }
  closeDialogue() {
    if (this.remote) this.remote.closeDialogue();
    else if (this.sim) this.sim.dialogueClose('player:local');
    this.dialogue = null;
    this.notify();
  }
  requestJournalSync() {
    if (this.remote) this.remote.requestJournalSync();
    else if (this.sim) this.sim.journalSync('player:local');
  }
  toggleJournal() {
    this.journalOpen = !this.journalOpen;
    if (this.journalOpen) this.requestJournalSync();
    this.notify();
  }
  private reconcileWeapon(sheet?: Sheet) {
    if (!this.selectedWeapon) return;
    const match = sheet?.items?.find(
      (i) =>
        i.equipped === 'mainHand' &&
        i.id === this.selectedWeapon!.id &&
        (!this.selectedWeapon!.uid || i.uid === this.selectedWeapon!.uid),
    );
    if (!match) this.selectedWeapon = undefined;
  }
  refreshCharacter() {
    if (this.remote) {
      this.remote.character('view');
      return;
    }
    if (!this.sim) return;
    try {
      this.localSheet = this.sim.character('player:local', 'view');
      this.reconcileWeapon(this.localSheet);
      this.characterError = this.localSheet?.error ?? '';
      this.notify();
    } catch (e) {
      this.characterError = String(e);
      this.notify();
    }
  }
  requestCharacter(verb: Verb = 'view', item?: ItemStack, power = '', intentOverride?: CharacterIntent) {
    const id = item ? String(item.index) : power;
    const uid = item?.uid ?? item?.id ?? '';
    const intent =
      verb === 'view'
        ? undefined
        : {
            ...(this.targetId ? { targetId: this.targetId } : {}),
            ...(this.aimPoint
              ? { aim: { x: this.aimPoint.x, y: this.aimPoint.y, z: this.aimPoint.z } }
              : {}),
            yaw: this.playerYaw,
            ...intentOverride,
          };
    try {
      if (verb !== 'view') this.characterError = '';
      if (this.remote) {
        this.remote.character(verb, id, uid, intent);
      } else if (this.sim) {
        this.localSheet = this.sim.character('player:local', verb, id, uid, intent);
        if (this.localSheet.vitals) {
          this.setActorVitals(this.localSheet.actor, this.localSheet.vitals);
        }
        this.reconcileWeapon(this.localSheet);
        if (this.localSheet?.error) this.characterError = this.localSheet.error;
        this.notify();
      }
    } catch (e) {
      this.characterError = String(e);
      this.notify();
    }
  }
  handleChatMessage(msg: ChatMessage) {
    // A new Simulation starts its chat_ sequence at zero, while the session's
    // chat log survives simulation replacement. Keep retained UI ids unique so
    // React can reconcile the log and bubble refs correctly across restarts.
    const usedIds = new Set([
      ...this.chatMessages.map((message) => message.id),
      ...this.chatBubbles.map((bubble) => bubble.id),
    ]);
    let storedMessage = msg;
    if (usedIds.has(msg.id)) {
      let id: string;
      do {
        id = `${msg.id}_${++this.chatMessageSeq}`;
      } while (usedIds.has(id));
      storedMessage = { ...msg, id };
    }
    this.chatMessages = [...this.chatMessages.slice(-99), storedMessage];
    this.lastChatAt = Date.now();
    if (storedMessage.sender && storedMessage.channel === 'zone') {
      const now = Date.now();
      this.chatBubbles = [
        ...this.chatBubbles.filter((b) => b.expiresAt > now && b.sender !== storedMessage.sender),
        {
          id: storedMessage.id,
          sender: storedMessage.sender,
          text: storedMessage.text,
          expiresAt: now + 5000,
          x: storedMessage.x,
          y: storedMessage.y,
          z: storedMessage.z,
        },
      ];
    }
    this.notify();
  }
  sendChat(text: string) {
    const clean = text.trim();
    if (!clean) return;
    if (this.remote) {
      this.remote.sendChat(clean);
    } else if (this.sim && this.sim.isAuthoritative) {
      this.sim.submitChat(this.sim.context.localActorId ?? 'player:local', clean);
    }
  }
  beginRuntimePlacement(item: ItemStack, prefab: string, range = 8) {
    this.runtimePlacement = { item, prefab, range, yaw: 0 };
    this.notify();
  }
  cancelRuntimePlacement() {
    if (!this.runtimePlacement) return;
    this.runtimePlacement = undefined;
    this.notify();
  }
  commitRuntimePlacement(point: Point) {
    const rp = this.runtimePlacement;
    if (!rp) return;
    this.runtimePlacement = undefined;
    this.requestCharacter('use', rp.item, '', {
      aim: { x: point.x, y: point.y, z: point.z },
      yaw: rp.yaw,
    });
    this.notify();
  }
  selectWeapon(item: ItemStack | undefined) {
    if (!item) {
      if (this.selectedWeapon) {
        this.selectedWeapon = undefined;
        this.notify();
      }
      return;
    }
    this.selectedWeapon = { id: item.id, ...(item.uid ? { uid: item.uid } : {}) };
    this.notify();
  }
  triggerWeaponAction(kind: 'primary' | 'secondary') {
    if (!this.selectedWeapon) return false;
    const sheet = this.characterSheet;
    const weapon = sheet?.items?.find(
      (i) =>
        i.equipped === 'mainHand' &&
        i.id === this.selectedWeapon!.id &&
        (!this.selectedWeapon!.uid || i.uid === this.selectedWeapon!.uid),
    );
    if (!weapon) {
      this.selectedWeapon = undefined;
      this.notify();
      return false;
    }
    this.requestCharacter(kind === 'primary' ? 'use' : 'alternate', weapon);
    return true;
  }
  dispatchHotbarAction(actionId: string) {
    this.dispatchEvent(new CustomEvent('hotbarAction', { detail: actionId }));
    if (this.sim && this.sim.context.side !== 'client') {
      this.sim.emit(
        '__world__',
        'hotbar_action',
        this.sim.context.localActorId ?? 'player:local',
        actionId,
      );
    }
  }
  private localDoc: LocalPlayerDataDocument = loadCachedDocument();
  private localData = new PlayerDataStore();
  private persistUnsub?: () => void;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private flushLocalData(zoneId = this.zone.id) {
    if (this.mode !== 'runtime' || this.remote) return;
    this.localDoc = captureLocalDocument(this.localData, this.localDoc, zoneId);
    saveLocalDocument(this.localDoc);
  }
  private scheduleLocalSave() {
    if (this.mode !== 'runtime' || this.remote) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.flushLocalData(), 250);
  }
  private run(zone: Zone, spawn?: Point) {
    this.localSheet = undefined;
    this.characterError = '';
    this.selectedWeapon = undefined;
    this.targetId = '';
    this.dialogue = null;
    this.actorVitals.clear();
    this.deadActors.clear();
    this.deadPeerIds.clear();
    this.actorPlayerIds.clear();
    this.localDeathInfo = undefined;
    this.persistUnsub?.();
    this.persistUnsub = undefined;
    let store: PlayerDataStore | undefined;
    if (this.mode === 'runtime') {
      this.localDoc = loadCachedDocument();
      hydrateLocalDocument(this.localDoc, zone.id, this.localData);
      store = this.localData;
      this.persistUnsub = this.localData.onChanged(() => this.scheduleLocalSave());
    }
    const runtimeZone = zone === this.zone ? this.authoringRenderZone() : zone;
    const animResolver = createRuntimeAnimationResolver(
      () => this.sim?.scene,
      () => this.resources,
    );
    for (const desc of this.resources.listAll('animation-profile')) {
      void this.resources
        .read(desc)
        .then(async (blob) => {
          const parsed = parseAnimationProfilePayload(await blob.text(), desc.id);
          animResolver.preloadProfile(`${desc.id}@${desc.revision}`, parsed);
          animResolver.preloadProfile(desc.id, parsed);
        })
        .catch(() => undefined);
    }
    this.preloadUiActions();
    this.sim = new Simulation(instance(runtimeZone), this.bridge, this.bootstrap, this.log, spawn, {
      side: 'standalone',
      playerData: store,
      localActorId: 'player:local',
      stdlibModules: getStdlibModules(),
      resolveAnimationProfile: animResolver.resolveProfile,
      resolveClipDuration: animResolver.resolveClipDuration,
      projectWorld: (x, y, z) => this.projectWorld?.(x, y, z),
      onActorVitals: (evt) => this.handleVitalsEvent(evt),
      onFeedback: (evt) => this.handleFeedbackEvent(evt),
      onAudio: (evt) => this.handleAudioEvent(evt),
      onDialogueView: (_actor, view) => this.setDialogueView(view),
      onJournalView: (_actor, view) => this.setJournalView(view),
      onHudConfig: (cfg) => this.setHudConfig(cfg),
      onUiControl: (_target, msg) => this.uiRuntime.handleControl(msg),
      onLocalUiControl: (msg, handlers) => this.uiRuntime.handleLocalControl(msg, handlers),
      resolveUiActions: (docRef) => this.resolveUiActionsFromZone(docRef),
      checkUiProximity: (_actorId, entityId) => {
        if (!this.sim || !this.sim.scene.nodes.has(entityId)) return false;
        const pos = this.sim.scene.position(entityId);
        const p = this.sim.player;
        return (
          Math.hypot(pos.x - p.x, pos.z - p.z) <= interactionRadius &&
          clearSight(
            this.sim.scene,
            { x: p.x, y: p.y + 1.4, z: p.z },
            { x: pos.x, y: pos.y + 1, z: pos.z },
            0,
            entityId,
          )
        );
      },
      onChat: (msg) => this.handleChatMessage(msg),
      allowRestricted: (id, script) =>
        zone === this.zone &&
        this.mode === 'playtest' &&
        this.access.can('developer.execute') &&
        this.approvals.get(id) === script.source,
    });
    this.playerAppearance = playerRepresentationForZone(this.sim.zone);
    this.refreshCharacter();
    this.requestJournalSync();
  }
  private stop() {
    this.persistUnsub?.();
    this.persistUnsub = undefined;
    if (this.mode === 'runtime' && !this.remote && this.sim) {
      this.flushLocalData(this.sim.zone.id);
    }
    this.sim?.dispose();
    this.sim = undefined;
    this.playerAppearance = null;
    this.localSheet = undefined;
    this.characterError = '';
    this.selectedWeapon = undefined;
    this.dialogue = null;
    this.journal = [];
    this.journalOpen = false;
    this.hudConfig = {};
    this.actorVitals.clear();
    this.deadActors.clear();
    this.deadPeerIds.clear();
    this.actorPlayerIds.clear();
    this.localDeathInfo = undefined;
    for (const t of this.feedbackTimers) clearTimeout(t);
    this.feedbackTimers = [];
    this.feedback = [];
    clearTimeout(this.timer);
    this.timer = undefined;
    this.message = '';
    this.targetId = '';
    this.runtimePlacement = undefined;
    this.chatBubbles = [];
    inputArbiter.reset();
    this.uiRuntime.reset();
    this.resetUI();
  }
  realm?: RealmSession;
  gatewayContent?: GatewayContentSession;
  environmentKey = '';
  /** Exact descriptors hydrated for the active authored environment. */
  authoringDescriptors = new Map<string, Descriptor>();
  authoringHydration?: HydratedAuthoringResources;
  authoringError = '';
  private authoringHydratedKey = '';
  private authoringSyncQueued = false;
  private authoringChain: Promise<void> = Promise.resolve();
  private projectionCache?: {
    zone: Zone;
    entities: unknown;
    prefabs: unknown;
    assets: unknown;
    scripts: unknown;
    library: unknown;
    hydration?: HydratedAuthoringResources;
    key: string;
    projection: Zone;
    scene: SceneData;
  };
  private projectionError?: { key: string; error: Error };

  private clearAuthoringState(zone = this.zone) {
    this.resources.clearPreferredExact();
    if (zone) clearResourceLibraries(zone);
    this.authoringDescriptors.clear();
    this.authoringHydration = undefined;
    this.authoringHydratedKey = '';
    this.authoringError = '';
    this.projectionCache = undefined;
    this.projectionError = undefined;
  }

  private authoringProjectionKey() {
    const editing = this.prefabEdit?.pin;
    return `${this.zone.entities.length}:${Object.keys(this.zone.prefabs).length}:${Object.keys(this.zone.assets).length}:${Object.keys(this.zone.scripts).length}:${JSON.stringify(this.zone.resourceRefs ?? [])}:${editing ? JSON.stringify(editing) : ''}:${[...this.localRegionRecords.values()].map((item) => `${item.id}@${item.revision}`).join(',')}:${[...this.localRigCalibrationRecords.values()].map((item) => `${item.id}@${item.revision}`).join(',')}:${[...this.localAnimationProfileRecords.values()].map((item) => `${item.id}@${item.revision}`).join(',')}:${[...this.localRepresentationRecords.values()].map((item) => `${item.id}@${item.revision}`).join(',')}`;
  }

  private authoringProjection(): Zone {
    const zone = this.zone;
    const key = this.authoringProjectionKey();
    const cached = this.projectionCache;
    if (
      cached &&
      cached.zone === zone &&
      cached.entities === zone.entities &&
      cached.prefabs === zone.prefabs &&
      cached.assets === zone.assets &&
      cached.scripts === zone.scripts &&
      cached.library === zone.library &&
      cached.hydration === this.authoringHydration &&
      cached.key === key
    ) {
      return cached.projection;
    }
    try {
      const localRepresentation = (ref: Ref) => {
        const record = this.localRepresentationRecords.get(ref.id);
        if (!record || (ref.revision && ref.revision !== record.revision)) return undefined;
        return structuredClone(record.value);
      };
      const projection = projectAuthoringZone(
        zone,
        this.authoringHydration,
        this.prefabEdit?.pin,
        localRepresentation,
      );
      const scene = new SceneData(projection.entities);
      this.projectionCache = {
        zone,
        entities: zone.entities,
        prefabs: zone.prefabs,
        assets: zone.assets,
        scripts: zone.scripts,
        library: zone.library,
        hydration: this.authoringHydration,
        key,
        projection,
        scene,
      };
      this.projectionError = undefined;
      if (this.authoringError) this.authoringError = '';
      return projection;
    } catch (error) {
      const typed = error instanceof Error ? error : Error(String(error));
      this.projectionError = { key, error: typed };
      this.authoringError = typed.message;
      const fallback =
        cached?.zone === zone ? cached.projection : { ...zone, entities: zone.entities.slice() };
      const scene = new SceneData(fallback.entities);
      return fallback;
    }
  }

  /** Runtime-facing projection for Studio rendering (handles are never in `zone`). */
  authoringRenderZone(): Zone {
    return this.authoringProjection();
  }

  authoringRenderScene(): SceneData {
    this.authoringProjection();
    return this.projectionCache!.scene;
  }

  private findAuthoringDescriptor(id: string, revision?: string): Descriptor | undefined {
    const catalog = this.gatewayContent?.catalog;
    if (!catalog) return undefined;
    const candidates = catalog.resources.filter((entry) => entry.id === id);
    if (revision) return candidates.find((entry) => entry.revision === revision);
    return candidates[0];
  }

  /**
   * Resolve and pin one gateway resource before placing/attaching it. The
   * descriptor is read through the authenticated session; a missing pin is
   * recorded through normal undo/remote-authoring state.
   */
  async ensureAuthoringResource(
    input: Descriptor | Ref | string,
    revision?: string,
  ): Promise<Descriptor> {
    const connection = this.gatewayContent;
    if (!connection || connection.invalidated) throw Error('Connect Studio to a gateway first');
    let descriptor: Descriptor;
    let ref: Ref;
    if (typeof input === 'string') {
      const found = this.findAuthoringDescriptor(input, revision);
      if (found) {
        descriptor = found;
        ref = reference(found);
      } else {
        let rev = revision;
        if (!rev) {
          const detail = await connection.detail(input);
          rev = detail.publishedRevision;
          if (!rev) throw Error(`${input} has no published revision`);
        }
        const closure = await connection.resolveAuthoringRefs([
          reference({ id: input as ResourceId, revision: rev }),
        ]);
        const target = closure.descriptors.find((entry) => entry.id === input && entry.revision === rev);
        if (!target) throw Error(`Could not resolve ${input}@${rev}`);
        descriptor = target;
        ref = reference(target);
      }
    } else if ('kind' in input) {
      descriptor = input;
      ref = reference(input);
    } else {
      ref = reference(input);
      const found = this.findAuthoringDescriptor(ref.id, ref.revision);
      if (!found) {
        const closure = await connection.resolveAuthoringRefs([ref]);
        const target = closure.descriptors.find(
          (entry) => entry.id === ref.id && entry.revision === ref.revision,
        );
        if (!target) throw Error(`Could not resolve ${ref.id}@${ref.revision}`);
        descriptor = target;
      } else {
        descriptor = found;
      }
    }
    const normalized = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const existing = this.zone.resourceRefs ?? [];
    if (
      !existing.some((entry) => entry.id === normalized.id && entry.revision === normalized.revision)
    ) {
      const next = [...existing, normalized];
      const prior = existing.filter((r) => r.id === normalized.id);
      if (
        descriptor.kind === 'prefab' &&
        prior.length === 1 &&
        this.zone.entities.some((e) => e.prefab === normalized.id && !e.prefabRef)
      ) {
        const updated = this.zone.entities.map((e) =>
          e.prefab === normalized.id && !e.prefabRef ? { ...e, prefabRef: prior[0] } : e,
        );
        this.commitPrefabPins(updated, next);
      } else {
        this.change('resourceRefs', next, 'editor.entities');
      }
    }
    await this.syncAuthoringResources({ force: true });
    return descriptor;
  }

  private commitPrefabPins(updated: Entity[], nextRefs: Ref[]) {
    const zone = this.zone;
    const previous = zone.entities;
    const refs = zone.resourceRefs ?? [];
    const install = (entities: Entity[], roots: Ref[]) => {
      zone.resourceRefs = roots;
      zone.entities = entities;
      this.scene = new SceneData(entities);
      this.queueAuthoringSync(true);
    };
    this.history.commit({
      grant: 'editor.entities',
      apply: () => install(updated, nextRefs),
      revert: () => install(previous, refs),
    });
    this.emitEntityDiff(previous, updated, nextRefs !== refs ? nextRefs : undefined);
    this.notify();
  }

  private emitEntityDiff(previous: readonly Entity[], next: readonly Entity[], refs?: Ref[]) {
    if (!this.remoteAuthor || this.applyingRemote) return;
    const before = new Map(previous.map((entry) => [entry.id, entry]));
    const after = new Map(next.map((entry) => [entry.id, entry]));
    const upsert = next.filter((entry) => before.get(entry.id) !== entry);
    const remove = previous.filter((entry) => !after.has(entry.id)).map((entry) => entry.id);
    if (upsert.length || remove.length || refs) {
      this.emitRemoteDelta({
        kind: 'entities',
        ...(refs ? { refs } : {}),
        ...(upsert.length ? { upsert } : {}),
        ...(remove.length ? { remove } : {}),
      });
    }
  }

  private async runAuthoringSync(options: {
    force?: boolean;
    prune?: boolean;
    resyncPrefabs?: boolean;
  }): Promise<void> {
    if (this.mode !== 'editor' && !this.remoteAuthor) return;
    const connection = this.gatewayContent;
    if (!connection || connection.invalidated) {
      this.clearAuthoringState();
      return;
    }
    const packageKinds = new Set([
      'library',
      'rpg',
      'ai',
      'representation',
      'model-regions',
      'animation-profile',
    ]);
    const referenced = referencedAuthoringResourceIds(this.zone);
    const catalog = connection.catalog;
    const catalogById = new Map<string, Descriptor>();
    for (const entry of catalog?.resources ?? []) {
      if (!catalogById.has(entry.id)) catalogById.set(entry.id, entry);
    }
    const describeKind = (ref: Ref) =>
      this.authoringDescriptors.get(`${ref.id}@${ref.revision}`) ??
      catalogById.get(ref.id) ??
      this.findAuthoringDescriptor(ref.id);
    const canPin = this.access.can('editor.entities');
    let refs = [...(this.zone.resourceRefs ?? [])];
    if (options.prune && canPin) {
      refs = refs.filter((ref) => {
        if (referenced.has(ref.id)) return true;
        const descriptor = describeKind(ref);
        return !descriptor || packageKinds.has(descriptor.kind);
      });
    }
    const exactByRef = new Map<string, Descriptor>();
    for (const descriptor of catalog?.resources ?? []) {
      exactByRef.set(`${descriptor.id}@${descriptor.revision}`, descriptor);
    }
    for (const [key, descriptor] of this.authoringDescriptors) exactByRef.set(key, descriptor);
    const covered = new Set<string>();
    const cover = (ref: Ref, stack = new Set<string>()) => {
      const key = `${ref.id}@${ref.revision}`;
      if (stack.has(key)) return;
      const descriptor = exactByRef.get(key);
      if (!descriptor) return;
      stack.add(key);
      for (const dependency of descriptor.dependencies) {
        if (dependency.id.startsWith('engine:')) continue;
        covered.add(dependency.id);
        cover(dependency, stack);
      }
      stack.delete(key);
    };
    const libRoots: Ref[] = [];
    const extraLibRoots: Ref[] = [];
    for (const libId of this.zone.libraryRefs ?? []) {
      if (refs.some((ref) => ref.id === libId)) continue;
      const match = catalogById.get(libId) ?? catalogById.get(`${libId}.client`);
      if (match) {
        libRoots.push({
          id: match.id,
          revision: match.revision,
          ...(match.sha256 ? { sha256: match.sha256 } : {}),
        });
      }
      const hydratedLib = this.findAuthoringDescriptor(libId);
      if (hydratedLib && hydratedLib.id !== match?.id) {
        extraLibRoots.push({
          id: hydratedLib.id,
          revision: hydratedLib.revision,
          ...(hydratedLib.sha256 ? { sha256: hydratedLib.sha256 } : {}),
        });
      }
    }
    for (const ref of [...refs, ...libRoots, ...extraLibRoots]) cover(ref);
    const pinned = new Set<string>([
      ...refs.map((ref) => ref.id),
      ...libRoots.map((ref) => ref.id),
      ...extraLibRoots.map((ref) => ref.id),
    ]);
    if (canPin) {
      for (const id of referenced) {
        if (pinned.has(id) || covered.has(id)) continue;
        const preferred = catalogById.get(id);
        const descriptor = preferred ?? catalog?.resources.find((entry) => entry.id === id);
        if (!descriptor) continue;
        refs.push({
          id: descriptor.id,
          revision: descriptor.revision,
          ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
        });
        pinned.add(id);
      }
    }
    const previousRefs = this.zone.resourceRefs;
    const refsChanged = canPin && JSON.stringify(previousRefs ?? []) !== JSON.stringify(refs);
    if (refsChanged) {
      if (refs.length) this.zone.resourceRefs = refs;
      else delete this.zone.resourceRefs;
      this.emitRemoteDelta({ kind: 'resourceRefs', refs });
    }
    const unresolvedLibs = (this.zone.libraryRefs ?? []).filter(
      (libId) => !pinned.has(libId) && !libRoots.some((ref) => ref.id === `${libId}.client`),
    );
    const refKey = [
      ...[...refs, ...libRoots].map((ref) => `${ref.id}@${ref.revision}@${ref.sha256 ?? ''}`),
      ...unresolvedLibs.map((libId) => `lib:${libId}`),
    ]
      .sort()
      .join('|');
    const hydratedKey = `${refKey}#${catalog?.revision ?? ''}`;
    if (!options.force && !refsChanged && hydratedKey === this.authoringHydratedKey) {
      return;
    }
    if (!refs.length && !libRoots.length && !this.zone.libraryRefs?.length) {
      this.clearAuthoringState();
      this.authoringHydratedKey = hydratedKey;
      if (refsChanged) this.notify();
      return;
    }
    try {
      const hydrated = await hydrateAuthoringResources(
        this.zone,
        this.resources,
        connection,
        this.remoteAuthor?.space?.pocket ? this.remoteAuthor.zoneId : undefined,
      );
      if (this.gatewayContent !== connection) return;
      this.authoringDescriptors = hydrated.descriptors;
      this.authoringHydration = hydrated;
      this.authoringHydratedKey = hydratedKey;
      this.authoringError = '';
      this.projectionCache = undefined;
      this.projectionError = undefined;
      if (options.resyncPrefabs) {
        const previousEntities = this.zone.entities;
        const synced = syncAllPrefabInstances(this.zone);
        if (synced.changed) {
          this.zone.entities = synced.entities;
          this.scene = new SceneData(this.zone.entities);
          this.emitEntityDiff(previousEntities, this.zone.entities);
        }
        if (synced.diagnostics.length) this.toast(formatPrefabDiagnostics(synced.diagnostics));
      }
      if (refsChanged || options.force || options.resyncPrefabs) this.notify();
    } catch (error) {
      if (this.gatewayContent !== connection) return;
      this.resources.clearPreferredExact();
      clearResourceLibraries(this.zone);
      this.authoringDescriptors.clear();
      this.authoringHydration = undefined;
      this.authoringHydratedKey = '';
      this.projectionCache = undefined;
      this.projectionError = undefined;
      this.authoringError = (error as Error).message;
      throw error;
    }
  }

  /** Serialize authoring hydration/pin updates and coalesce background syncs. */
  syncAuthoringResources(
    options: { force?: boolean; prune?: boolean; resyncPrefabs?: boolean } = {},
  ): Promise<void> {
    const run = this.authoringChain.then(() => this.runAuthoringSync(options));
    this.authoringChain = run.catch(() => undefined);
    return run;
  }

  queueAuthoringSync(force = false) {
    if (this.authoringSyncQueued) return;
    this.authoringSyncQueued = true;
    queueMicrotask(() => {
      this.authoringSyncQueued = false;
      void this.syncAuthoringResources({ force }).catch(() => {
        this.notify();
      });
    });
  }

  async refreshAuthoringResources(): Promise<void> {
    await this.syncAuthoringResources({ force: true, prune: true });
  }

  async repinDirect(instance: Entity, next: Ref, field: 'meshRef' | 'materialRef') {
    this.access.edit('editor.entities');
    const zone = this.zone;
    if (!zone.entities.includes(instance) || instance[field]?.id !== next.id || !this.gatewayContent)
      throw Error('Unknown direct resource');
    const pin = reference(next);
    const refs = zone.resourceRefs ?? [];
    const updated = zone.entities.map((e) => (e === instance ? { ...e, [field]: pin } : e));
    const roots = refs.some((r) => r.id === next.id && r.revision === next.revision)
      ? refs
      : [...refs, pin];
    const candidate = { ...zone, entities: updated, resourceRefs: roots };
    const gateway = this.gatewayContent;
    const hydrated = await hydrateAuthoringResources(
      candidate,
      this.resources,
      gateway,
      this.remoteAuthor?.space?.pocket ? this.remoteAuthor.zoneId : undefined,
    );
    if (
      this.zone !== zone ||
      this.gatewayContent !== gateway ||
      !zone.entities.includes(instance) ||
      zone.resourceRefs !== refs
    )
      throw Error('Environment changed while resolving selection');
    projectAuthoringZone(candidate, hydrated);
    this.commitPrefabPins(updated, roots);
    await this.syncAuthoringResources({ force: true });
  }

  async repinPrefab(instance: Entity, next: Ref) {
    this.access.edit('editor.entities');
    const zone = this.zone;
    const gateway = this.gatewayContent;
    const id = instance.prefab;
    if (!gateway || !id || id !== next.id || !zone.entities.includes(instance))
      throw Error('Unknown prefab instance');
    const previous = zone.entities;
    const refs = zone.resourceRefs ?? [];
    const old = instance.prefabRef ?? refs.find((r) => r.id === id);
    const source = prefabSourceFor(zone, id, instance.prefabRef);
    if (!source || !old) throw Error('Unknown prefab source');
    const group = instanceGroups(zone, id, source.prefab.nodes[0].id, instance.prefabRef?.revision).find(
      (g) => g.nodes.includes(instance),
    );
    if (!group) throw Error('Unknown prefab group');
    const pin = reference(next);
    const updated = previous.map((e) =>
      e.prefab !== id
        ? e
        : {
            ...e,
            prefabRef: group.nodes.includes(e) ? pin : (e.prefabRef ?? old),
          },
    );
    const nextRefs = refs.some((r) => r.id === id && r.revision === pin.revision)
      ? refs
      : [...refs, pin];
    const candidate = { ...zone, resourceRefs: nextRefs, entities: updated };
    const hydrated = await hydrateAuthoringResources(
      candidate,
      this.resources,
      gateway,
      this.remoteAuthor?.space?.pocket ? this.remoteAuthor.zoneId : undefined,
    );
    if (
      this.zone !== zone ||
      this.gatewayContent !== gateway ||
      previous !== zone.entities ||
      refs !== zone.resourceRefs
    )
      throw Error('Environment changed while resolving prefab');
    if (!prefabSourceFor(candidate, id, pin)) throw Error('Missing exact prefab source');
    const synced = syncAllPrefabInstances(candidate);
    projectAuthoringZone({ ...candidate, entities: synced.entities }, hydrated);
    this.commitPrefabPins(synced.entities, nextRefs);
    await this.syncAuthoringResources();
  }

  /** Explicitly update one pinned resource root to a newer compatible revision. */
  async updateAuthoringResourceReference(id: string, next: Ref | Descriptor): Promise<Descriptor> {
    const connection = this.gatewayContent;
    if (!connection || connection.invalidated) throw Error('Connect Studio to a gateway first');
    const requested = reference(
      'kind' in next
        ? {
            id: next.id,
            revision: next.revision,
            ...(next.sha256 ? { sha256: next.sha256 } : {}),
          }
        : next,
    );
    const closure = await connection.resolveAuthoringRefs([requested]);
    const descriptor = closure.descriptors.find(
      (entry) => entry.id === requested.id && entry.revision === requested.revision,
    );
    if (!descriptor) throw Error(`Could not resolve ${requested.id}@${requested.revision}`);
    const normalized = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const existing = this.zone.resourceRefs ?? [];
    const replacing = existing.some((entry) => entry.id === normalized.id);
    if (!replacing) {
      throw Error(`${normalized.id} is not pinned in this environment; place/use it first`);
    }
    if (
      existing.filter((r) => r.id === id).length > 1 ||
      this.zone.entities.some((e) => e.prefabRef?.id === id)
    )
      throw Error('Choose an individual instance to update this exact reference');
    const nextRefs = [...existing.filter((entry) => entry.id !== normalized.id), normalized];
    this.change('resourceRefs', nextRefs, 'editor.entities');
    await this.syncAuthoringResources({ force: true, resyncPrefabs: true });
    return descriptor;
  }

  /** Detach a pinned package resource that is not referenced by authored fields. */
  async detachAuthoringResource(id: string): Promise<void> {
    const existing = this.zone.resourceRefs ?? [];
    if (!existing.some((entry) => entry.id === id)) return;
    if (this.zone.entities.some((e) => e.prefab === id)) throw Error('Detach linked instances first');
    const next = existing.filter((entry) => entry.id !== id);
    this.change('resourceRefs', next, 'editor.entities');
    await this.syncAuthoringResources({ force: true });
  }

  /** Attach (or reuse) the authenticated gateway resource session for this realm. */
  private installGatewayContent(
    gateway: Gateway,
    auth: {
      session: string;
      account: string;
      expiresAt?: number;
      roles: string[];
      effective: { permissions: Record<string, boolean> };
    },
    cache: DownloadCache | undefined,
  ): GatewayContentSession {
    const connection = new GatewayContentSession(
      gateway,
      auth,
      this.options.networkTimeouts?.().requestTimeoutMs,
      this.resources,
      () => this.resources.catalog('engine:content')?.revision,
      (reason) => {
        if (this.gatewayContent !== connection) return;
        this.gatewayContent = undefined;
        this.environmentKey = '';
        this.realm = undefined;
        this.clearAuthoringState();
        if (this.remote) {
          this.remote.dispose();
          this.remote = undefined;
          this.loading = false;
          this.stop();
          if (this.mode === 'runtime') this.run(this.zone);
        }
        this.toast(reason);
        this.notify();
      },
      cache,
    );
    this.gatewayContent = connection;
    if (this.mode === 'editor' && this.zone) this.queueAuthoringSync(true);
    return connection;
  }

  attachGatewayContent(
    realm: RealmSession,
    cache: DownloadCache | undefined = this.options.downloadCache,
  ): GatewayContentSession {
    const existing = this.gatewayContent;
    if (
      existing &&
      !existing.invalidated &&
      existing.gateway.url === realm.gateway.url &&
      existing.account === realm.account &&
      existing.token === realm.token
    ) {
      return existing;
    }
    existing?.dispose('Gateway session changed');
    this.clearAuthoringState();
    return this.installGatewayContent(
      realm.gateway,
      {
        session: realm.token,
        account: realm.account,
        expiresAt: realm.expiresAt,
        roles: realm.capabilities.roles,
        effective: realm.capabilities.effective,
      },
      cache,
    );
  }

  private attachGatewayToken(
    gateway: Gateway,
    token: string,
    cache: DownloadCache | undefined = this.options.downloadCache,
  ): GatewayContentSession {
    const existing = this.gatewayContent;
    if (
      existing &&
      !existing.invalidated &&
      existing.gateway.url === gateway.url &&
      existing.token === token
    ) {
      return existing;
    }
    existing?.dispose('Gateway session changed');
    this.clearAuthoringState();
    return this.installGatewayContent(
      gateway,
      {
        session: token,
        account: this.realm?.account ?? 'authenticated',
        expiresAt: this.realm?.expiresAt,
        roles: this.realm?.capabilities.roles ?? [],
        effective: this.realm?.capabilities.effective ?? { permissions: {} },
      },
      cache,
    );
  }

  async openGatewayEnvironment(environment: { worldId: string; revision: string }) {
    if (!this.gatewayContent) {
      if (!this.realm) throw Error('Gateway authentication is required for this environment');
      this.attachGatewayContent(this.realm);
    }
    return this.gatewayContent!.openEnvironment(environment.worldId, environment.revision);
  }

  async openGatewayAppearance(appearanceId: string) {
    if (!this.gatewayContent) {
      if (!this.realm) throw Error('Gateway authentication is required for this appearance');
      this.attachGatewayContent(this.realm);
    }
    return this.gatewayContent!.openAppearance(appearanceId);
  }

  activateGatewayEnvironment(environment: { worldId: string; revision: string }) {
    this.environmentKey = `${environment.worldId}@${environment.revision}`;
    this.gatewayContent?.closeEnvironmentsExcept([this.environmentKey]);
  }

  signOutGatewayContent(connection: GatewayContentSession | undefined = this.gatewayContent) {
    if (!connection) return;
    if (this.gatewayContent === connection) this.gatewayContent = undefined;
    this.clearAuthoringState();
    const sameRealm = this.realm?.token === connection.token;
    if (sameRealm) {
      this.realm = undefined;
      this.environmentKey = '';
    }
    if (sameRealm && this.remote) {
      this.remote.dispose();
      this.remote = undefined;
      this.loading = false;
      this.stop();
      if (this.mode === 'runtime') this.run(this.zone);
    }
    void connection.signOut();
    this.notify();
  }
  remote?: Multiplayer;
  private restoreLocal?: () => void;
  remoteAuthor?: RemoteAuthorSession;
  private applyingRemote = false;
  private sharedPersistQueue: Promise<void> = Promise.resolve();
  private queueSharedPersist(
    id: string,
    library: GameLibrary,
  ): Promise<{ affectedZones?: { id: string; state: string }[]; warning?: string } | undefined> {
    const persist = this.options.persistSharedLibrary;
    if (!persist) return Promise.resolve(undefined);
    const snapshot = structuredClone(library);
    const run = this.sharedPersistQueue.then(async () => {
      try {
        return (await persist(this, id, snapshot)) ?? undefined;
      } catch (err) {
        this.error(err);
        return undefined;
      }
    });
    this.sharedPersistQueue = run.then(() => undefined);
    return run;
  }
  /** Queue a shared-library write; returns persistence outcome when the callback provides one. */
  persistSharedLibraryResource(id: string, library: GameLibrary) {
    return this.queueSharedPersist(id, library);
  }
  /** Wait for queued shared-library writes, including source-edit undo/redo writes. */
  async flushSharedPersistence() {
    await this.sharedPersistQueue;
  }
  emitRemoteDelta(delta: AuthorDelta) {
    if (this.remoteAuthor && !this.applyingRemote) this.remoteAuthor.sendDelta(delta);
  }
  private syncRemoteGrants() {
    if (this.remoteAuthor) this.access.setOverride(this.remoteAuthor.effectiveGrants());
    else this.access.setOverride(undefined);
  }
  async openRemote(
    gateway: Gateway,
    token: string,
    route: Route,
    cache?: DownloadCache,
    realmName?: string,
  ) {
    if (this.remote) throw Error('Disconnect from gameplay before opening a remote world');
    this.access.require('editor.access');
    if (this.remoteAuthor) throw Error('Close the current remote zone first');
    if (this.dirty) throw Error('Save local changes before opening a remote zone');
    const { zone, history, saved, selected, shelf, scene, approvals, brush } = this;
    this.restoreLocal = () => {
      Object.assign(this, { zone, history, saved, selected, shelf, scene, approvals, brush });
      this.drafts.clear();
      this.placement = undefined;
    };
    this.approvals = new Map();
    this.brush = { ...brush };
    const author = (this.remoteAuthor = new RemoteAuthorSession(
      gateway,
      token,
      route,
      cache,
      realmName,
      {
        onLoaded: (zone) => {
          if (this.remoteAuthor !== author) return;
          this.applyingRemote = true;
          try {
            this.syncRemoteGrants();
            if (this.mode !== 'editor') {
              this.stop();
              this.access.change('editor');
            }
            this.replace(zone, true);
          } finally {
            this.applyingRemote = false;
          }
        },
        onDelta: (_delta, nextZone, nextScene) => {
          if (this.remoteAuthor !== author) return;
          this.applyingRemote = true;
          try {
            // A snapshot undo may not overwrite another editor's changes.
            this.history = new History(this.access);
            this.zone = nextZone;
            this.scene = nextScene;
            this.queueAuthoringSync(true);
            this.notify();
          } finally {
            this.applyingRemote = false;
          }
        },
        onUpdate: () => {
          if (this.remoteAuthor !== author) return;
          this.syncRemoteGrants();
          this.notify();
        },
        onConflict: (reason) => {
          this.toast(reason);
          void author.downloadWorld().catch(this.error);
        },
        onToast: (msg) => this.toast(msg),
        getZoneAndScene: () => ({ zone: this.zone, scene: this.scene }),
      },
    ));
    try {
      await author.connect();
      this.syncRemoteGrants();
      if (this.realm) {
        const connection = this.attachGatewayContent(this.realm, cache);
        void connection
          .refreshCatalog()
          .then(() => this.queueAuthoringSync(true))
          .catch(() => undefined);
      }
      this.notify();
    } catch (err) {
      if (this.remoteAuthor === author) this.closeRemote();
      throw err;
    }
  }
  closeRemote() {
    if (!this.remoteAuthor) return;
    this.remoteAuthor.dispose();
    this.remoteAuthor = undefined;
    this.syncRemoteGrants();
    this.restoreLocal?.();
    this.restoreLocal = undefined;
    this.notify();
  }
  connect(gateway: Gateway, route: Route, cache?: DownloadCache, token?: string) {
    if (this.mode !== 'runtime' || this.loading || this.remote || this.remoteAuthor)
      throw Error('Return to local runtime to connect');
    if (this.realm && this.realm.gateway.url === gateway.url && (!token || this.realm.token === token)) {
      this.attachGatewayContent(this.realm, cache ?? this.options.downloadCache);
    } else if (token) {
      this.attachGatewayToken(gateway, token, cache ?? this.options.downloadCache);
    }
    this.remote = new Multiplayer(this, gateway, cache, token, this.options.networkTimeouts?.());
    try {
      this.remote.connect(route);
    } catch (e) {
      this.leave();
      throw e;
    }
  }
  join(zone: Zone, spawn: Point, network: Network, interact: (id: string, action?: string) => void) {
    this.stop();
    this.actorVitals.clear();
    this.deadActors.clear();
    this.deadPeerIds.clear();
    this.actorPlayerIds.clear();
    this.localDeathInfo = undefined;
    this.dialogue = null;
    this.journal = [];
    this.targetId = '';
    return (this.sim = new Simulation(zone, this.bridge, this.bootstrap, this.log, spawn, {
      side: 'client',
      network,
      interact,
      stdlibModules: getStdlibModules(),
      projectWorld: (x, y, z) => this.projectWorld?.(x, y, z),
      onFeedback: (evt) => this.handleFeedbackEvent(evt),
      onAudio: (evt) => this.handleAudioEvent(evt),
      onHudConfig: (cfg) => this.setHudConfig(cfg),
      onLocalUiControl: (msg, handlers) => this.uiRuntime.handleLocalControl(msg, handlers),
      onChat: (msg) => this.handleChatMessage(msg),
    }));
  }
  leave(reason?: string, keepRealm = false) {
    const connection = this.gatewayContent;
    if (!keepRealm) {
      this.realm = undefined;
      this.gatewayContent = undefined;
      this.environmentKey = '';
      this.clearAuthoringState();
      connection?.dispose();
    } else {
      connection?.closeAllEnvironments();
      connection?.closeAllAppearances();
      this.environmentKey = '';
    }
    if (!this.remote) {
      this.notify();
      return;
    }
    this.remote.dispose();
    this.remote = undefined;
    this.loading = false;
    this.stop();
    this.run(this.zone);
    if (reason) this.toast(reason);
    else this.notify();
  }
  dispose() {
    const connection = this.gatewayContent;
    this.gatewayContent = undefined;
    this.environmentKey = '';
    this.clearAuthoringState();
    connection?.closeAllEnvironments();
    connection?.closeAllAppearances();
    connection?.dispose();
    this.realm = undefined;
    this.remote?.dispose();
    this.remote = undefined;
    this.remoteAuthor?.dispose();
    this.remoteAuthor = undefined;
    this.syncRemoteGrants();
    clearTimeout(this.timer);
    clearTimeout(this.persistTimer);
    for (const t of this.feedbackTimers) clearTimeout(t);
    this.feedbackTimers = [];
    this.stop();
  }
  modeTo(mode: Mode) {
    if (this.prefabEdit) {
      this.toast('Finish or cancel prefab source editing first.');
      return;
    }
    if (this.remote || this.loading || (this.mode === 'runtime' && this.realm)) return;
    this.finish();
    if (this.mode === 'editor' && !this.applyDrafts()) return;
    if (mode === 'runtime' && this.remoteAuthor) {
      if (this.dirty || ['saving', 'syncing'].includes(this.remoteAuthor.syncStatus)) {
        this.toast('Save the remote zone and wait for sync before exiting.');
        return;
      }
      this.closeRemote();
    }
    if (mode !== 'editor' && this.zone.rpg !== undefined) {
      try {
        validateBindings(parseCatalog(this.zone.rpg), this.zone);
      } catch (e) {
        this.error(e);
        return;
      }
    }
    if (mode !== 'editor') {
      try {
        const effective = effectiveZone(this.zone);
        const catalog = effective.rpg !== undefined ? parseCatalog(effective.rpg) : undefined;
        const agentConfigs: Record<string, AiAgentConfig> = {};
        for (const [group, records] of Object.entries(catalog ?? {})) {
          if (group === 'player' || !records || typeof records !== 'object') continue;
          for (const [id, definition] of Object.entries(
            records as Record<string, { ai?: AiAgentConfig }>,
          )) {
            if (definition?.ai) agentConfigs[`rpg.${group}.${id}`] = definition.ai;
          }
        }
        validateZoneAi(effective, { agentConfigs });
      } catch (e) {
        this.error(e);
        return;
      }
    }
    this.access.change(mode);
    if (mode !== 'editor') {
      this.dungeonSelection = undefined;
      this.dungeonDrawFrom = undefined;
    }
    this.stop();
    if (mode !== 'editor') this.run(this.zone);
    this.notify();
  }
  async transition(dest: Destination) {
    const prior = this.sim;
    if (!prior || this.loading || this.remote) return;
    this.loading = true;
    this.dispatchEvent(new Event('loading'));
    this.notify();
    try {
      const zone = dest.zone === this.zone.id ? this.zone : await this.store.load(dest.zone);
      const point = dest.point ?? zone.spawns[dest.spawn ?? 'start'];
      if (!point || !zone.terrain.inside(point.x, point.z))
        throw Error('Destination spawn missing or outside zone');
      if (this.sim !== prior) return;
      const fromZoneId = prior.zone.id;
      this.stop();
      if (this.mode === 'runtime') {
        this.localDoc = swapWorldScope(this.localData, this.localDoc, fromZoneId, zone.id);
        saveLocalDocument(this.localDoc);
      }
      try {
        this.run(zone, point);
      } catch (err) {
        this.run(this.zone);
        throw err;
      }
      this.dispatchEvent(new Event('loaded'));
    } catch (error) {
      this.error(error);
      this.dispatchEvent(new Event('loaderror'));
    } finally {
      this.loading = false;
      this.notify();
    }
  }
  private localDeclaredPolicy(
    previous:
      | {
          restrictions?: readonly ResourceRestriction[];
          restrictionProvenance?: readonly ResourceRestrictionProvenance[];
        }
      | undefined,
    requested: readonly ResourceRestriction[] | undefined,
  ): {
    restrictions?: readonly ResourceRestriction[];
    restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  } {
    if (requested === undefined) {
      return previous?.restrictions?.length
        ? {
            restrictions: previous.restrictions,
            ...(previous.restrictionProvenance?.length
              ? { restrictionProvenance: previous.restrictionProvenance }
              : {}),
          }
        : {};
    }
    const restrictions = [
      ...(parseResourceRestrictions(requested, 'local resource restrictions') ?? []),
    ];
    const locked = (previous?.restrictionProvenance ?? []).filter(
      (entry) => entry.authority !== 'creator',
    );
    const declarations: ResourceRestrictionProvenance[] = [
      ...locked,
      ...restrictions.map((restriction) => ({
        restriction,
        authority: 'creator' as const,
        source: 'local',
      })),
    ];
    const deduped = declarations.filter(
      (entry, index, list) =>
        list.findIndex(
          (other) =>
            other.restriction === entry.restriction &&
            other.authority === entry.authority &&
            other.source === entry.source,
        ) === index,
    );
    const declared = [
      ...(parseResourceRestrictions(
        [...new Set(deduped.map((entry) => entry.restriction))],
        'local resource restrictions',
      ) ?? []),
    ];
    if (!declared.length) return {};
    return {
      restrictions: declared,
      ...(deduped.length
        ? {
            restrictionProvenance: validateRestrictionProvenance(
              deduped,
              declared,
              'local restriction provenance',
            )!,
          }
        : {}),
    };
  }

  /** Persist a reusable local region set and return its mounted resource ID. */
  async upsertModelRegions(
    base: string,
    regions: ModelRegion[],
    existingId?: string,
    options: { restrictions?: readonly ResourceRestriction[] } = {},
  ): Promise<string> {
    this.access.edit('editor.entities');
    this.access.edit('editor.save');
    if (this.remoteAuthor) throw Error('Local model regions cannot be saved in a remote authoring session');
    const zone = this.zone;
    const model = this.resources.describe(base);
    if (model.kind !== 'model') throw Error('Model regions base must be a model resource');
    const value = validateModelRegionSet({ base: model.id, regions });
    const id = resourceId(existingId ?? 'project:model-regions/' + crypto.randomUUID());
    if (!/^project:model-regions\/[A-Za-z0-9_-]{1,128}$/.test(id)) throw Error('Invalid local model regions ID');
    if (existingId && !this.localRegionRecords.has(id)) {
      throw Error('Unknown local model regions resource ' + id);
    }
    const previous = this.localRegionRecords.get(id);
    const policy = this.localDeclaredPolicy(previous, options.restrictions);
    const digest = await localAppearanceDigest(
      value,
      policy.restrictions,
      policy.restrictionProvenance,
    );
    const record: LocalModelRegions = {
      id, revision: digest, sha256: digest,
      baseRef: reference(model),
      value,
      ...policy,
    };
    if (this.zone !== zone) throw Error('Zone changed while saving model regions');
    try {
      mountLocalModelRegions(this.resources, [record], true);
      await this.store.saveModelRegions?.(record);
    } catch (error) {
      if (previous) mountLocalModelRegions(this.resources, [previous], true);
      else removeLocalModelRegions(this.resources, id);
      throw error;
    }
    this.localRegionRecords.set(id, record);
    this.persistLocalResources(zone);
    this.notify();
    return id;
  }

  /** Persist a reusable local rig calibration resource and return its mounted resource ID. */
  async upsertRigCalibration(
    input: RigCalibration,
    title = 'Rig calibration',
    existingId?: string,
    options: { restrictions?: readonly ResourceRestriction[] } = {},
  ): Promise<string> {
    this.access.edit('editor.entities');
    this.access.edit('editor.save');
    if (this.remoteAuthor) {
      throw Error('Local rig calibrations cannot be saved in a remote authoring session');
    }
    const value = validateRigCalibration(input);
    const zone = this.zone;
    const id = resourceId(existingId ?? 'project:rig-calibrations/' + crypto.randomUUID());
    if (!/^project:rig-calibrations\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local rig calibration ID');
    }
    if (existingId && !this.localRigCalibrationRecords.has(id)) {
      throw Error('Unknown local rig calibration resource ' + id);
    }
    const previous = this.localRigCalibrationRecords.get(id);
    const policy = this.localDeclaredPolicy(previous, options.restrictions);
    const digest = await localAppearanceDigest(
      value,
      policy.restrictions,
      policy.restrictionProvenance,
    );
    const record: LocalRigCalibration = {
      id,
      revision: digest,
      sha256: digest,
      title,
      dependencies: [],
      value,
      ...policy,
    };
    if (this.zone !== zone) throw Error('Zone changed while saving rig calibration');
    try {
      mountLocalRigCalibrations(this.resources, [record], true);
    } catch (error) {
      if (previous) mountLocalRigCalibrations(this.resources, [previous], true);
      else removeLocalRigCalibration(this.resources, id);
      throw error;
    }
    this.localRigCalibrationRecords.set(id, record);
    this.persistLocalResources(zone);
    this.notify();
    return id;
  }

  /** Persist a reusable local animation profile and return its mounted resource ID. */
  async upsertAnimationProfile(
    input: AnimationProfile,
    title = 'Animation profile',
    existingId?: string,
    options: { restrictions?: readonly ResourceRestriction[] } = {},
  ): Promise<string> {
    this.access.edit('editor.entities');
    this.access.edit('editor.save');
    if (this.remoteAuthor) {
      throw Error('Local animation profiles cannot be saved in a remote authoring session');
    }
    const value = validateAnimationProfile(input);
    const dependencies = new Map<string, Ref>();
    for (const bank of animationProfileBankReferences(value)) {
      if (bank.startsWith('engine:')) continue;
      let descriptor: Descriptor;
      try {
        descriptor = this.resources.describe(bank);
      } catch {
        throw Error(`Animation profile bank "${bank}" is not a mounted resource`);
      }
      dependencies.set(descriptor.id, reference(descriptor));
    }
    const zone = this.zone;
    const id = resourceId(existingId ?? 'project:animation-profiles/' + crypto.randomUUID());
    if (!/^project:animation-profiles\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local animation profile ID');
    }
    if (existingId && !this.localAnimationProfileRecords.has(id)) {
      throw Error('Unknown local animation profile resource ' + id);
    }
    const previous = this.localAnimationProfileRecords.get(id);
    const policy = this.localDeclaredPolicy(previous, options.restrictions);
    const digest = await localAppearanceDigest(
      value,
      policy.restrictions,
      policy.restrictionProvenance,
    );
    const record: LocalAnimationProfile = {
      id,
      revision: digest,
      sha256: digest,
      title,
      dependencies: [...dependencies.values()],
      value,
      ...policy,
    };
    if (this.zone !== zone) throw Error('Zone changed while saving animation profile');
    try {
      mountLocalAnimationProfiles(this.resources, [record], true);
    } catch (error) {
      if (previous) mountLocalAnimationProfiles(this.resources, [previous], true);
      else removeLocalAnimationProfile(this.resources, id);
      throw error;
    }
    this.localAnimationProfileRecords.set(id, record);
    this.persistLocalResources(zone);
    this.notify();
    return id;
  }

  /** Persist a reusable local declarative UI resource and return its mounted resource ID. */
  async upsertUiResource(
    source: string,
    title = 'UI layout',
    existingId?: string,
    options: { restrictions?: readonly ResourceRestriction[] } = {},
  ): Promise<string> {
    this.access.edit('editor.entities');
    this.access.edit('editor.save');
    if (this.remoteAuthor) {
      throw Error('Local UI resources cannot be saved in a remote authoring session');
    }
    const zone = this.zone;
    const id = resourceId(existingId ?? 'project:ui/' + crypto.randomUUID());
    if (!/^project:ui\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local UI resource ID');
    }
    if (existingId && !this.localUiRecords.has(id)) {
      throw Error('Unknown local UI resource ' + id);
    }
    const parsed = extractUiDocumentDependencies(source, id);
    const dependencies = new Map<string, Ref>();
    for (const depId of [...parsed.textures, ...parsed.imports]) {
      if (depId.startsWith('engine:')) continue;
      let descriptor: Descriptor;
      try {
        descriptor = this.resources.describe(depId);
      } catch {
        throw Error(`UI dependency "${depId}" is not a mounted resource`);
      }
      dependencies.set(descriptor.id, reference(descriptor));
    }
    const previous = this.localUiRecords.get(id);
    const policy = this.localDeclaredPolicy(previous, options.restrictions);
    const blobSha = await sha256(new Blob([source], { type: 'text/yaml' }));
    const revisionDigest = policy.restrictions?.length
      ? await localAppearanceDigest(source, policy.restrictions, policy.restrictionProvenance)
      : blobSha;
    const record: LocalUiResource = {
      id,
      revision: revisionDigest,
      sha256: blobSha,
      title,
      dependencies: [...dependencies.values()],
      value: source,
      ...policy,
    };
    if (this.zone !== zone) throw Error('Zone changed while saving UI resource');
    try {
      mountLocalUiResources(this.resources, [record], true);
    } catch (error) {
      if (previous) mountLocalUiResources(this.resources, [previous], true);
      else removeLocalUiResource(this.resources, id);
      throw error;
    }
    this.localUiRecords.set(id, record);
    this.uiActionsCache.set(id, parsed.actions);
    this.uiActionsCache.set(`${id}@${record.revision}`, parsed.actions);
    this.persistLocalResources(zone);
    this.notify();
    return id;
  }

  /** Remove a local declarative UI resource from the active zone. */
  removeUiResource(id: string): void {
    this.access.edit('editor.entities');
    this.access.edit('editor.save');
    if (this.remoteAuthor) {
      throw Error('Local UI resources cannot be removed in a remote authoring session');
    }
    if (!this.localUiRecords.delete(id)) return;
    removeLocalUiResource(this.resources, id);
    this.persistLocalResources(this.zone);
    this.notify();
  }

  /** Persist a reusable local representation and return its mounted resource ID. */
  async upsertRepresentation(
    input: ModelRepresentation,
    title = 'Custom representation',
    existingId?: string,
    options: { restrictions?: readonly ResourceRestriction[] } = {},
  ): Promise<string> {
    this.access.edit('editor.entities');
    this.access.edit('editor.save');
    if (this.remoteAuthor) throw Error('Local representations cannot be saved in a remote authoring session');
    const normalized = validateModelRepresentation(input);
    if (!normalized?.base) throw Error('Representation base model is required');
    const dependencies = new Map<string, Ref>();
    const normalize = (locator: string | undefined, field: string): string | undefined => {
      if (!locator) return locator;
      if (locator.startsWith('engine:')) return locator;
      let descriptor: Descriptor;
      try {
        descriptor = this.resources.describe(locator);
      } catch {
        throw Error(`Representation ${field} "${locator}" is not a mounted resource`);
      }
      const ref = reference(descriptor);
      const previous = dependencies.get(descriptor.id);
      if (previous && previous.revision !== ref.revision) {
        throw Error(`Representation mixes revisions of ${descriptor.id}`);
      }
      dependencies.set(descriptor.id, ref);
      return descriptor.id;
    };
    const value = validateModelRepresentation({
      ...normalized,
      base: normalize(normalized.base, 'base')!,
      ...(normalized.regionSet ? { regionSet: normalize(normalized.regionSet, 'regionSet')! } : {}),
      ...(normalized.rigCalibration
        ? { rigCalibration: normalize(normalized.rigCalibration, 'rigCalibration')! }
        : {}),
      ...(normalized.animationProfile
        ? { animationProfile: normalize(normalized.animationProfile, 'animationProfile')! }
        : {}),
      ...(normalized.parts
        ? {
            parts: normalized.parts.map((part) => ({
              ...part,
              mesh: normalize(part.mesh, `part ${part.id ?? part.mesh}`)!,
            })),
          }
        : {}),
    });
    if (!value) throw Error('Representation cannot be null');
    const zone = this.zone;
    const id = resourceId(existingId ?? 'project:representations/' + crypto.randomUUID());
    if (!/^project:representations\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local representation ID');
    }
    if (existingId && !this.localRepresentationRecords.has(id)) {
      throw Error('Unknown local representation resource ' + id);
    }
    const previous = this.localRepresentationRecords.get(id);
    const policy = this.localDeclaredPolicy(previous, options.restrictions);
    const digest = await localAppearanceDigest(
      value,
      policy.restrictions,
      policy.restrictionProvenance,
    );
    const record: LocalRepresentation = {
      id,
      revision: digest,
      sha256: digest,
      title: title.slice(0, 512) || 'Representation',
      dependencies: [...dependencies.values()].sort((a, b) =>
        a.id === b.id ? a.revision.localeCompare(b.revision) : a.id.localeCompare(b.id),
      ),
      value,
      ...policy,
    };
    if (this.zone !== zone) throw Error('Zone changed while saving representation');
    try {
      mountLocalRepresentations(this.resources, [record], true);
    } catch (error) {
      if (previous) mountLocalRepresentations(this.resources, [previous], true);
      else removeLocalRepresentation(this.resources, id);
      throw error;
    }
    this.localRepresentationRecords.set(id, record);
    this.persistLocalResources(zone);
    this.notify();
    return id;
  }

  /**
   * Publish this local zone's region sets and reusable representations to the
   * connected gateway and replace local references with exact gateway pins.
   */
  async migrateLocalAppearances(visibility: ContentVisibility = 'private') {
    this.access.edit('editor.entities');
    if (this.remoteAuthor) throw Error('Gateway migration is only available from a local Studio zone');
    const gateway = this.gatewayContent;
    if (!gateway) throw Error('Connect Studio to a gateway first');
    if (!gateway.canAuthor() || !gateway.canPublish()) {
      throw Error('Gateway migration requires content authoring and publishing permission');
    }
    if (!this.localRegionRecords.size && !this.localRigCalibrationRecords.size && !this.localAnimationProfileRecords.size && !this.localRepresentationRecords.size) return;
    if (!gateway.namespace) await gateway.list({ limit: 1 });
    const slug = (value: string) =>
      value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'appearance';
    const publishedDependency = async (dep: Ref, label: string): Promise<Ref> => {
      if (dep.id.startsWith('engine:')) return reference(dep);
      const direct = (gateway.catalog?.resources ?? []).find(
        (entry) =>
          entry.id === dep.id &&
          entry.revision === dep.revision &&
          (!dep.sha256 || entry.sha256 === dep.sha256),
      );
      if (direct) return reference(direct);
      const detail = await gateway.detail(dep.id);
      const revision = detail.revisions.find((entry) => entry.revision === dep.revision) ??
        detail.revisions.find((entry) => entry.revision === detail.publishedRevision);
      if (!revision || revision.state !== 'published') {
        throw Error(`${label} dependency ${dep.id}@${dep.revision} is not published on the gateway`);
      }
      if (dep.sha256 && revision.sha256 !== dep.sha256) {
        throw Error(`${label} dependency ${dep.id}@${dep.revision} digest mismatch`);
      }
      return reference({
        id: revision.id,
        revision: revision.revision,
        ...(revision.sha256 ? { sha256: revision.sha256 } : {}),
      });
    };
    const publishedRef = (detail: ContentResourceDetail): Ref => {
      const revision = detail.revisions.find(
        (entry) => entry.revision === detail.publishedRevision,
      );
      if (!revision) throw Error(`Gateway did not return a published revision for ${detail.id}`);
      return reference({
        id: revision.id,
        revision: revision.revision,
        ...(revision.sha256 ? { sha256: revision.sha256 } : {}),
      });
    };
    const regionMap = new Map<string, Ref>();
    for (const record of this.localRegionRecords.values()) {
      const dependency = await publishedDependency(record.baseRef, 'Model regions base');
      const value = structuredClone(record.value);
      const id = resourceId(
        `${gateway.namespace}:model-regions/${slug(record.baseRef.id)}-${crypto.randomUUID().slice(0, 8)}`,
      );
      const uploaded = await gateway.uploadBlob(new Blob([JSON.stringify(value)]));
      const detail = await gateway.commit({
        id,
        kind: 'model-regions',
        audience: 'client',
        visibility,
        title: `Regions for ${record.baseRef.id}`,
        ...(record.restrictions?.length ? { restrictions: [...record.restrictions] } : {}),
        sha256: uploaded.sha256,
        dependencies: [dependency],
        publish: true,
      }, false);
      const ref = publishedRef(detail);
      regionMap.set(record.id, ref);
    }
    const rigCalibrationMap = new Map<string, Ref>();
    for (const record of this.localRigCalibrationRecords.values()) {
      const id = resourceId(
        `${gateway.namespace}:rig-calibrations/${slug(record.title)}-${crypto.randomUUID().slice(0, 8)}.json`,
      );
      const uploaded = await gateway.uploadBlob(new Blob([JSON.stringify(record.value)]));
      const detail = await gateway.commit({
        id,
        kind: 'rig-calibration',
        audience: 'client',
        visibility,
        title: record.title,
        ...(record.restrictions?.length ? { restrictions: [...record.restrictions] } : {}),
        sha256: uploaded.sha256,
        dependencies: [],
        publish: true,
      }, false);
      rigCalibrationMap.set(record.id, publishedRef(detail));
    }
    const animationProfileMap = new Map<string, Ref>();
    for (const record of this.localAnimationProfileRecords.values()) {
      const dependencies = new Map<string, Ref>();
      const clips = [];
      for (const clip of record.value.clips) {
        if (clip.bank && !clip.bank.startsWith('engine:')) {
          const dep = record.dependencies.find((entry) => entry.id === clip.bank);
          if (!dep) {
            throw Error(`Animation profile "${record.id}" is missing pinned dependency ${clip.bank}`);
          }
          const mapped = await publishedDependency(dep, 'Animation profile bank');
          dependencies.set(mapped.id, mapped);
          clips.push({ ...clip, bank: mapped.id });
        } else {
          clips.push(clip);
        }
      }
      const value = { ...structuredClone(record.value), clips };
      const id = resourceId(
        `${gateway.namespace}:animation-profiles/${slug(record.title)}-${crypto.randomUUID().slice(0, 8)}.json`,
      );
      const uploaded = await gateway.uploadBlob(new Blob([JSON.stringify(value)]));
      const detail = await gateway.commit({
        id,
        kind: 'animation-profile',
        audience: 'client',
        visibility,
        title: record.title,
        ...(record.restrictions?.length ? { restrictions: [...record.restrictions] } : {}),
        sha256: uploaded.sha256,
        dependencies: [...dependencies.values()],
        publish: true,
      }, false);
      animationProfileMap.set(record.id, publishedRef(detail));
    }
    const representationMap = new Map<string, Ref>();
    for (const record of this.localRepresentationRecords.values()) {
      const value = structuredClone(record.value);
      if (value.regionSet && regionMap.has(value.regionSet)) {
        value.regionSet = regionMap.get(value.regionSet)!.id;
      } else if (value.regionSet?.startsWith('project:model-regions/')) {
        throw Error(`Local region set ${value.regionSet} was not migrated`);
      }
      if (value.rigCalibration && rigCalibrationMap.has(value.rigCalibration)) {
        value.rigCalibration = rigCalibrationMap.get(value.rigCalibration)!.id;
      } else if (value.rigCalibration?.startsWith('project:rig-calibrations/')) {
        throw Error(`Local rig calibration ${value.rigCalibration} was not migrated`);
      }
      if (value.animationProfile && animationProfileMap.has(value.animationProfile)) {
        value.animationProfile = animationProfileMap.get(value.animationProfile)!.id;
      } else if (value.animationProfile?.startsWith('project:animation-profiles/')) {
        throw Error(`Local animation profile ${value.animationProfile} was not migrated`);
      }
      const dependencies = new Map<string, Ref>();
      for (const dep of record.dependencies) {
        if (dep.id.startsWith('project:model-regions/')) {
          const mapped = regionMap.get(dep.id);
          if (!mapped) throw Error(`Local region set ${dep.id} was not migrated`);
          dependencies.set(mapped.id, mapped);
        } else if (dep.id.startsWith('project:rig-calibrations/')) {
          const mapped = rigCalibrationMap.get(dep.id);
          if (!mapped) throw Error(`Local rig calibration ${dep.id} was not migrated`);
          dependencies.set(mapped.id, mapped);
        } else if (dep.id.startsWith('project:animation-profiles/')) {
          const mapped = animationProfileMap.get(dep.id);
          if (!mapped) throw Error(`Local animation profile ${dep.id} was not migrated`);
          dependencies.set(mapped.id, mapped);
        } else if (dep.id.startsWith('engine:')) {
          continue;
        } else if (dep.id.startsWith('project:representations/')) {
          throw Error('Representations cannot depend on other local representations');
        } else {
          const mapped = await publishedDependency(dep, 'Representation');
          dependencies.set(mapped.id, mapped);
        }
      }
      const id = resourceId(
        `${gateway.namespace}:representations/${slug(record.title)}-${crypto.randomUUID().slice(0, 8)}`,
      );
      const uploaded = await gateway.uploadBlob(new Blob([JSON.stringify(value)]));
      const detail = await gateway.commit({
        id,
        kind: 'representation',
        audience: 'client',
        visibility,
        title: record.title,
        ...(record.restrictions?.length ? { restrictions: [...record.restrictions] } : {}),
        sha256: uploaded.sha256,
        dependencies: [...dependencies.values()],
        publish: true,
      }, false);
      representationMap.set(record.id, publishedRef(detail));
    }
    await gateway.refreshCatalog().catch(() => undefined);
    const regionRefs = [...regionMap.values()];
    const rigCalibrationRefs = [...rigCalibrationMap.values()];
    const animationProfileRefs = [...animationProfileMap.values()];
    const representationRefs = [...representationMap.values()];
    const rewriteNodeCopy = (node: Entity): Entity => {
      const next = structuredClone(node);
      if (next.representationRef) {
        const mapped = representationMap.get(next.representationRef.id);
        if (mapped) {
          next.representationRef = mapped;
          delete next.representation;
        } else if (next.representationRef.id.startsWith('project:representations/')) {
          throw Error(`Local representation ${next.representationRef.id} was not migrated`);
        }
      }
      if (next.representation?.regionSet) {
        const mapped = regionMap.get(next.representation.regionSet);
        if (mapped) next.representation = { ...next.representation, regionSet: mapped.id };
        else if (next.representation.regionSet.startsWith('project:model-regions/')) {
          throw Error(`Local region set ${next.representation.regionSet} was not migrated`);
        }
      }
      if (next.representation?.rigCalibration) {
        const mapped = rigCalibrationMap.get(next.representation.rigCalibration);
        if (mapped) next.representation = { ...next.representation, rigCalibration: mapped.id };
        else if (next.representation.rigCalibration.startsWith('project:rig-calibrations/')) {
          throw Error(`Local rig calibration ${next.representation.rigCalibration} was not migrated`);
        }
      }
      if (next.representation?.animationProfile) {
        const mapped = animationProfileMap.get(next.representation.animationProfile);
        if (mapped) next.representation = { ...next.representation, animationProfile: mapped.id };
        else if (next.representation.animationProfile.startsWith('project:animation-profiles/')) {
          throw Error(`Local animation profile ${next.representation.animationProfile} was not migrated`);
        }
      }
      if (next.prefabOverrides) {
        next.prefabOverrides = next.prefabOverrides.map((override) => {
          if (override.remove || override.value === undefined) return override;
          const value = override.value;
          if (override.path[0] === 'representationRef') {
            if (typeof value === 'string' && representationMap.has(value)) {
              return { ...override, value: representationMap.get(value)! };
            }
            if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
              const mapped = representationMap.get(value.id);
              if (mapped) return { ...override, value: mapped };
            }
          } else if (override.path[0] === 'representation') {
            if (
              override.path.length === 2 &&
              override.path[1] === 'regionSet' &&
              typeof value === 'string' &&
              regionMap.has(value)
            ) {
              return { ...override, value: regionMap.get(value)!.id };
            }
            if (
              override.path.length === 2 &&
              override.path[1] === 'rigCalibration' &&
              typeof value === 'string' &&
              rigCalibrationMap.has(value)
            ) {
              return { ...override, value: rigCalibrationMap.get(value)!.id };
            }
            if (
              override.path.length === 2 &&
              override.path[1] === 'animationProfile' &&
              typeof value === 'string' &&
              animationProfileMap.has(value)
            ) {
              return { ...override, value: animationProfileMap.get(value)!.id };
            }
            if (override.path.length === 1 && value && typeof value === 'object' && !Array.isArray(value)) {
              const record = value as Record<string, unknown>;
              const patched: Record<string, unknown> = { ...record };
              let changed = false;
              if (typeof record.regionSet === 'string' && regionMap.has(record.regionSet)) {
                patched.regionSet = regionMap.get(record.regionSet)!.id;
                changed = true;
              }
              if (typeof record.rigCalibration === 'string' && rigCalibrationMap.has(record.rigCalibration)) {
                patched.rigCalibration = rigCalibrationMap.get(record.rigCalibration)!.id;
                changed = true;
              }
              if (typeof record.animationProfile === 'string' && animationProfileMap.has(record.animationProfile)) {
                patched.animationProfile = animationProfileMap.get(record.animationProfile)!.id;
                changed = true;
              }
              if (changed) return { ...override, value: patched };
            }
          }
          return override;
        });
      }
      return next;
    };
    const nextEntities = this.zone.entities.map(rewriteNodeCopy);
    const nextPrefabs = Object.fromEntries(
      Object.entries(this.zone.prefabs).map(([id, prefab]) => [
        id,
        { ...prefab, nodes: prefab.nodes.map(rewriteNodeCopy) },
      ]),
    );
    let nextRpg = this.zone.rpg;
    if (nextRpg) {
      const document: unknown = parseYaml(nextRpg, { maxAliasCount: 30 });
      const visit = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          for (const item of value) visit(item);
          return;
        }
        const record = value as Record<string, unknown>;
        if (record.representationRef && typeof record.representationRef === 'object' && 'id' in record.representationRef) {
          const id = record.representationRef.id;
          if (typeof id === 'string' && representationMap.has(id)) {
            record.representationRef = representationMap.get(id)!;
            delete record.representation;
          } else if (typeof id === 'string' && id.startsWith('project:representations/')) {
            throw Error(`Local representation ${id} was not migrated`);
          }
        }
        if (record.representation && typeof record.representation === 'object' && !Array.isArray(record.representation)) {
          const representation = record.representation as Record<string, unknown>;
          if (typeof representation.regionSet === 'string' && regionMap.has(representation.regionSet)) {
            representation.regionSet = regionMap.get(representation.regionSet)!.id;
          } else if (
            typeof representation.regionSet === 'string' &&
            representation.regionSet.startsWith('project:model-regions/')
          ) {
            throw Error(`Local region set ${representation.regionSet} was not migrated`);
          }
          if (typeof representation.rigCalibration === 'string' && rigCalibrationMap.has(representation.rigCalibration)) {
            representation.rigCalibration = rigCalibrationMap.get(representation.rigCalibration)!.id;
          } else if (
            typeof representation.rigCalibration === 'string' &&
            representation.rigCalibration.startsWith('project:rig-calibrations/')
          ) {
            throw Error(`Local rig calibration ${representation.rigCalibration} was not migrated`);
          }
          if (typeof representation.animationProfile === 'string' && animationProfileMap.has(representation.animationProfile)) {
            representation.animationProfile = animationProfileMap.get(representation.animationProfile)!.id;
          } else if (
            typeof representation.animationProfile === 'string' &&
            representation.animationProfile.startsWith('project:animation-profiles/')
          ) {
            throw Error(`Local animation profile ${representation.animationProfile} was not migrated`);
          }
        }
        for (const [key, child] of Object.entries(record)) {
          if (key !== 'representation') visit(child);
        }
      };
      visit(document);
      nextRpg = stringifyYaml(document);
    }
    const refKey = (ref: Ref) => `${ref.id}@${ref.revision}`;
    const refsByKey = new Map<string, Ref>();
    for (const ref of [...(this.zone.resourceRefs ?? []), ...regionRefs, ...rigCalibrationRefs, ...animationProfileRefs, ...representationRefs]) {
      refsByKey.set(refKey(ref), reference(ref));
    }
    const nextRefs = [...refsByKey.values()];
    const previous = {
      entities: this.zone.entities,
      prefabs: this.zone.prefabs,
      rpg: this.zone.rpg,
      resourceRefs: this.zone.resourceRefs,
      modelRegionResources: this.zone.modelRegionResources,
      rigCalibrationResources: this.zone.rigCalibrationResources,
      animationProfileResources: this.zone.animationProfileResources,
      representationResources: this.zone.representationResources,
      regions: new Map(this.localRegionRecords),
      rigCalibrations: new Map(this.localRigCalibrationRecords),
      animationProfiles: new Map(this.localAnimationProfileRecords),
      representations: new Map(this.localRepresentationRecords),
    };
    const applyMigration = () => {
      this.zone.entities = nextEntities;
      this.zone.prefabs = nextPrefabs;
      this.zone.rpg = nextRpg;
      this.zone.resourceRefs = nextRefs;
      delete this.zone.modelRegionResources;
      delete this.zone.rigCalibrationResources;
      delete this.zone.animationProfileResources;
      delete this.zone.representationResources;
      this.localRegionRecords.clear();
      this.localRigCalibrationRecords.clear();
      this.localAnimationProfileRecords.clear();
      this.localRepresentationRecords.clear();
      for (const id of representationMap.keys()) removeLocalRepresentation(this.resources, id);
      for (const id of animationProfileMap.keys()) removeLocalAnimationProfile(this.resources, id);
      for (const id of rigCalibrationMap.keys()) removeLocalRigCalibration(this.resources, id);
      for (const id of regionMap.keys()) removeLocalModelRegions(this.resources, id);
      this.scene = new SceneData(this.zone.entities);
    };
    const revertMigration = () => {
      this.zone.entities = previous.entities;
      this.zone.prefabs = previous.prefabs;
      this.zone.rpg = previous.rpg;
      this.zone.resourceRefs = previous.resourceRefs;
      this.zone.modelRegionResources = previous.modelRegionResources;
      this.zone.rigCalibrationResources = previous.rigCalibrationResources;
      this.zone.animationProfileResources = previous.animationProfileResources;
      this.zone.representationResources = previous.representationResources;
      this.localRegionRecords = new Map(previous.regions);
      this.localRigCalibrationRecords = new Map(previous.rigCalibrations);
      this.localAnimationProfileRecords = new Map(previous.animationProfiles);
      this.localRepresentationRecords = new Map(previous.representations);
      for (const record of this.localRegionRecords.values()) {
        try { mountLocalModelRegions(this.resources, [record], true); } catch { /* reported on load */ }
      }
      for (const record of this.localRigCalibrationRecords.values()) {
        try { mountLocalRigCalibrations(this.resources, [record], true); } catch { /* reported on load */ }
      }
      for (const record of this.localAnimationProfileRecords.values()) {
        try { mountLocalAnimationProfiles(this.resources, [record], true); } catch { /* reported on load */ }
      }
      for (const record of this.localRepresentationRecords.values()) {
        try { mountLocalRepresentations(this.resources, [record], true); } catch { /* reported on load */ }
      }
      this.scene = new SceneData(this.zone.entities);
    };
    this.history.commit({
      grant: 'editor.entities',
      apply: applyMigration,
      revert: revertMigration,
    });
    await this.syncAuthoringResources({ force: true, prune: true }).catch((error) => {
      this.toast('Migrated resources, but authoring sync failed: ' + (error as Error).message);
    });
    this.notify();
  }
  async save() {
    if (this.prefabEdit) {
      const committed =
        this.prefabEdit.owner === 'resource'
          ? await this.commitGatewayPrefabEdit(false)
          : this.commitPrefabEdit();
      if (!committed) return;
    }
    this.access.edit('editor.save');
    this.finish();
    if (!this.applyDrafts()) return;
    if (this.remoteAuthor) {
      await this.flushSharedPersistence();
      await this.syncAuthoringResources({ prune: true }).catch((error) => {
        this.toast('Save continues with unresolved references: ' + (error as Error).message);
      });
      this.remoteAuthor.save();
      return;
    }
    await this.flushSharedPersistence();
    await this.syncAuthoringResources({ prune: true }).catch((error) => {
      this.toast('Saved locally; gateway references unresolved: ' + (error as Error).message);
    });
    const h = this.history,
      rev = h.revision;
    this.persistLocalResources(this.zone);
    await this.store.save(this.zone);
    if (h === this.history) {
      this.saved = rev;
      this.toast('Saved ' + this.zone.name);
    }
  }
  replace(zone: Zone, saved = true) {
    this.access.edit('editor.access');
    if (!saved) this.access.edit('editor.terrain');
    const scene = new SceneData(zone.entities);
    this.loadLocalResources(zone);
    this.finish();
    this.drafts.clear();
    this.approvals.clear();
    if (!this.remoteAuthor) {
      this.localDoc = loadCachedDocument();
      hydrateLocalDocument(this.localDoc, zone.id, this.localData);
    }
    this.zone = zone;
    if (zone.dimension) this.shelf = 'Dimensions';
    else if (this.shelf === 'Dimensions') this.shelf = 'Zone';
    this.scene = scene;
    this.selected = '';
    this.dungeonSelection = undefined;
    this.dungeonDrawFrom = undefined;
    this.dungeonTool = 'select';
    this.placement = undefined;
    this.brush.layer = 'base';
    const firstBase = zone.library.surfaces.findIndex((s) => surfaceRole(s) === 'base');
    this.brush.material = firstBase >= 0 ? firstBase : 0;
    this.history = new History(this.access);
    this.saved = saved ? 0 : -1;
    this.clearAuthoringState(zone);
    if (this.gatewayContent && this.mode === 'editor') this.queueAuthoringSync(true);
    this.notify();
  }
  select(id: string) {
    this.access.edit('editor.access');
    this.selected = id;
    this.shelf = 'Scene';
    this.placement = undefined;
    this.notify();
  }
  change<
    K extends
      | 'camera'
      | 'environment'
      | 'generator'
      | 'terrain'
      | 'name'
      | 'spawns'
      | 'respawn'
      | 'transitions'
      | 'rpg'
      | 'ai'
      | 'libraryRefs'
      | 'resourceRefs'
      | 'dialogue'
      | 'narrative'
      | 'encounters'
      | 'factions'
      | 'scripts'
      | 'prefabs'
      | 'library'
      | 'assets',
  >(key: K, value: Zone[K], grant: Grant) {
    this.access.edit(grant);
    const expected: Grant =
      key === 'scripts' || key === 'rpg' || key === 'ai' || key === 'libraryRefs'
        ? 'editor.scripts'
        : ['terrain', 'camera', 'environment', 'generator', 'name', 'spawns', 'transitions'].includes(
              key,
            )
          ? 'editor.terrain'
          : 'editor.entities';
    this.access.edit(expected);
    const old = this.zone[key];
    const assign = (v: typeof old) => {
      Object.assign(this.zone, { [key]: v });
    };
    const emit = () => {
      if (!this.remoteAuthor || this.applyingRemote) return;
      const cur = this.zone[key];
      if (key === 'rpg') {
        this.emitRemoteDelta({ kind: 'field', field: 'rpg', value: sourceFor(this.zone) });
      } else if (key === 'ai') {
        this.emitRemoteDelta({ kind: 'field', field: 'ai', value: cur as Zone['ai'] });
      } else if (key === 'libraryRefs') {
        this.emitRemoteDelta({
          kind: 'field',
          field: 'libraryRefs',
          value: cur as string[] | undefined,
        });
      } else if (key === 'resourceRefs') {
        this.emitRemoteDelta({
          kind: 'resourceRefs',
          refs: (cur as Zone['resourceRefs']) ?? [],
        });
      } else if (key === 'name' || key === 'camera' || key === 'environment' || key === 'generator') {
        this.emitRemoteDelta({ kind: 'field', field: key, value: cur as Zone['name'] });
      } else if (key === 'respawn') {
        this.emitRemoteDelta({ kind: 'field', field: 'respawn', value: cur as Zone['respawn'] });
      } else if (key === 'transitions') {
        this.emitRemoteDelta({ kind: 'transitions', transitions: cur as Zone['transitions'] });
      } else if (key === 'terrain') {
        void this.remoteAuthor.sendTerrainReplace(this.zone).catch(this.error);
      } else if (key === 'library') {
        void this.remoteAuthor.sendLibrary(this.zone).catch(this.error);
      } else if (key === 'prefabs' || key === 'scripts' || key === 'assets') {
        const beforeObj = old as Record<string, unknown>;
        const afterObj = cur as Record<string, unknown>;
        const upsert: Record<string, unknown> = {};
        const remove: string[] = [];
        for (const k of Object.keys(beforeObj)) if (!Object.hasOwn(afterObj, k)) remove.push(k);
        for (const [k, val] of Object.entries(afterObj)) if (beforeObj[k] !== val) upsert[k] = val;
        if (Object.keys(upsert).length || remove.length) {
          this.emitRemoteDelta({
            kind: key,
            ...(Object.keys(upsert).length ? { upsert } : {}),
            ...(remove.length ? { remove } : {}),
          } as AuthorDelta);
        }
      }
    };
    this.history.commit({ grant, apply: () => assign(value), revert: () => assign(old) });
    emit();
    this.queueAuthoringSync();
    this.notify();
  }
  async mountPack(file: Blob) {
    this.access.edit('editor.entities');
    const { openPack } = await import('../resources/zip');
    const pack = await openPack(file);
    this.access.edit('editor.entities');
    const entries = this.resources.mount(pack);
    this.toast(pack.catalog.id + ' · ' + entries.length + ' resources available');
  }
  async install(d: Descriptor) {
    this.access.edit('editor.entities');
    const zone = this.zone,
      rev = this.history.revision;
    const grant = this.resources.plan(d).some((entry) => entry.kind === 'script')
      ? 'editor.scripts'
      : 'editor.entities';
    this.access.edit(grant);
    const previous = content(zone);
    const next = await importContent(zone, this.resources, d);
    this.access.edit('editor.entities');
    if (this.zone !== zone || this.history.revision !== rev) throw Error('Zone changed during import');
    this.history.commit({
      grant,
      apply: () => Object.assign(zone, next),
      revert: () => Object.assign(zone, previous),
    });
    this.notify();
  }
  private author(request: Operation) {
    const previous = this.zone.entities;
    let result = authorEntities(this.zone, { role: 'developer', access: this.access }, request);
    if (request.op === 'edit' && request.changes && !Object.hasOwn(request.changes, 'prefabOverrides')) {
      const old = previous.find((e) => e.id === request.id);
      const updated = result.nodes.find((e) => e.id === request.id);
      if (old && updated && updated.prefab && updated.template) {
        const recorded = recordEntityOverrides(this.zone, old, updated);
        if (recorded !== updated) {
          const nodes = result.nodes.map((e) => (e.id === updated.id ? recorded : e));
          result = { ...result, nodes, scene: new SceneData(nodes) };
        }
      }
    }
    const previousSpawns = this.zone.spawns,
      previousTransitions = this.zone.transitions;
    const synced = {
      entities: result.nodes,
      spawns: previousSpawns,
      transitions: previousTransitions,
    };
    syncLandmarks(synced, result.scene, previous);
    const nextSpawns = synced.spawns,
      nextTransitions = synced.transitions;
    const assign = (
      nodes: Entity[],
      spawns: Zone['spawns'],
      transitions: Zone['transitions'],
      scene = new SceneData(nodes),
    ) => {
      this.zone.entities = nodes;
      this.zone.spawns = spawns;
      this.zone.transitions = transitions;
      this.scene = scene;
    };
    assign(result.nodes, nextSpawns, nextTransitions, result.scene);
    if (this.remoteAuthor && !this.applyingRemote) {
      const prevMap = new Map(previous.map((e) => [e.id, e]));
      const nextMap = new Map(result.nodes.map((e) => [e.id, e]));
      const upsert: Entity[] = [];
      const remove: string[] = [];
      for (const e of result.nodes) if (prevMap.get(e.id) !== e) upsert.push(e);
      for (const e of previous) if (!nextMap.has(e.id)) remove.push(e.id);
      if (upsert.length || remove.length) {
        this.emitRemoteDelta({
          kind: 'entities',
          ...(upsert.length ? { upsert } : {}),
          ...(remove.length ? { remove } : {}),
        });
      }
    }
    this.history.commit(
      {
        grant: 'editor.entities',
        apply: () => assign(result.nodes, nextSpawns, nextTransitions),
        revert: () => assign(previous, previousSpawns, previousTransitions),
      },
      true,
    );
    this.selected = result.selected;
    this.queueAuthoringSync();
    this.notify();
  }
  edit(changes: Partial<Entity>) {
    if ('mesh' in changes && changes.mesh !== this.current?.mesh && !changes.meshRef)
      changes = { ...changes, meshRef: undefined };
    if (
      'solid' in changes &&
      changes.solid?.material !== this.current?.solid?.material &&
      !changes.materialRef
    )
      changes = { ...changes, materialRef: undefined };
    if (this.current) this.author({ op: 'edit', id: this.selected, changes });
  }
  editId(id: string, changes: Partial<Entity>) {
    if (this.scene.nodes.has(id)) this.author({ op: 'edit', id, changes });
  }
  add(nodes: Entity[]) {
    this.author({ op: 'add', nodes });
  }
  remove() {
    if (this.current) this.author({ op: 'remove', id: this.selected });
  }
  prefab(name: string): Prefab {
    const nodes = structuredClone(this.scene.branch(this.selected));
    nodes[0] = this.scene.reparent(this.selected);
    return { name, nodes };
  }
  duplicatePrefabSource(prefabId: string): string {
    if (this.prefabEdit) throw Error('Finish or cancel prefab source editing first');
    this.access.edit('editor.entities');
    const source = prefabSourceFor(this.zone, prefabId);
    if (!source) throw Error('Unknown prefab source ' + prefabId);
    const copy = clonePrefabSource(source.prefab);
    copy.name = source.prefab.name + ' Copy';
    const id = uid();
    this.change('prefabs', { ...this.zone.prefabs, [id]: copy }, 'editor.entities');
    return id;
  }
  deletePrefabSource(prefabId: string) {
    if (this.prefabEdit) throw Error('Finish or cancel prefab source editing first');
    if (!Object.hasOwn(this.zone.prefabs, prefabId)) return;
    this.access.edit('editor.entities');
    const previousEntities = this.zone.entities;
    const previousPrefabs = this.zone.prefabs;
    const detached = detachPrefabSource(this.zone, prefabId);
    const nextPrefabs = { ...previousPrefabs };
    delete nextPrefabs[prefabId];
    const apply = () => {
      this.zone.prefabs = nextPrefabs;
      this.zone.entities = detached.entities;
      this.scene = new SceneData(this.zone.entities);
      if (detached.diagnostics.length) this.toast(formatPrefabDiagnostics(detached.diagnostics));
      if (this.remoteAuthor && !this.applyingRemote)
        this.emitRemoteDelta({ kind: 'prefabs', remove: [prefabId] });
    };
    const revert = () => {
      this.zone.prefabs = previousPrefabs;
      this.zone.entities = previousEntities;
      this.scene = new SceneData(this.zone.entities);
      if (this.remoteAuthor && !this.applyingRemote && previousPrefabs[prefabId])
        this.emitRemoteDelta({
          kind: 'prefabs',
          upsert: { [prefabId]: previousPrefabs[prefabId] },
        });
    };
    this.history.commit({ grant: 'editor.entities', apply, revert });
    this.notify();
  }
  prefabEditChanged() {
    if (!this.prefabEdit) return false;
    return JSON.stringify(this.zone.entities) !== JSON.stringify(this.prefabEdit.originalPrefab.nodes);
  }
  openPrefabEdit(prefabId: string, pin?: Ref) {
    if (this.prefabEdit) throw Error('Finish or cancel the current prefab source edit first');
    this.access.edit('editor.entities');
    this.finish();
    const source = prefabSourceFor(this.zone, prefabId, pin);
    if (!source) throw Error('Unknown prefab source ' + prefabId);
    const libs = librariesFor(this.zone);
    const sandbox: Zone = {
      ...this.zone,
      entities: structuredClone(source.prefab.nodes),
      prefabs: { ...this.zone.prefabs, [prefabId]: source.prefab },
      spawns: {},
      transitions: {},
    };
    if (libs) rememberLibraries(sandbox, libs);
    const scene = new SceneData(sandbox.entities);
    this.prefabEdit = {
      prefabId,
      pin,
      owner: source.owner,
      libraryId: source.libraryId,
      libraryIndex: source.libraryIndex,
      originalPrefab: structuredClone(source.prefab),
      originalZone: this.zone,
      originalScene: this.scene,
      originalHistory: this.history,
      originalSaved: this.saved,
      originalSelected: this.selected,
      originalShelf: this.shelf,
      originalPlacement: this.placement,
    };
    this.zone = sandbox;
    this.scene = scene;
    this.history = new History(this.access, this.options.undoLimit);
    this.saved = 0;
    const root = sandbox.entities.find((e) => !e.parent) ?? sandbox.entities[0];
    this.selected = root?.id ?? '';
    this.shelf = 'Scene';
    this.placement = undefined;
    this.notify();
  }
  cancelPrefabEdit() {
    const ctx = this.prefabEdit;
    if (!ctx) return;
    this.prefabEdit = undefined;
    this.zone = ctx.originalZone;
    this.scene = ctx.originalScene;
    this.history = ctx.originalHistory;
    this.saved = ctx.originalSaved;
    this.selected = ctx.originalSelected;
    this.shelf = ctx.originalShelf;
    this.placement = ctx.originalPlacement;
    this.notify();
  }
  commitPrefabEdit() {
    const ctx = this.prefabEdit;
    if (!ctx) return false;
    if (ctx.owner === 'resource') {
      throw Error('Gateway prefab sources are saved with commitGatewayPrefabEdit');
    }
    const nodes = structuredClone(this.zone.entities);
    const nextPrefab: Prefab = { ...structuredClone(ctx.originalPrefab), nodes };
    validatePrefab(nextPrefab);
    const oldNodes = ctx.originalPrefab.nodes;
    const changed = JSON.stringify(oldNodes) !== JSON.stringify(nodes);
    if (changed) {
      const scriptsChanged =
        JSON.stringify(oldNodes.map((n) => [n.ai, n.scripts, n.wires])) !==
        JSON.stringify(nodes.map((n) => [n.ai, n.scripts, n.wires]));
      if (ctx.owner === 'library' || scriptsChanged) this.access.edit('editor.scripts');
      else this.access.edit('editor.entities');
    }
    const originalPrefab = structuredClone(ctx.originalPrefab);
    this.prefabEdit = undefined;
    this.zone = ctx.originalZone;
    this.scene = ctx.originalScene;
    this.history = ctx.originalHistory;
    this.saved = ctx.originalSaved;
    this.selected = ctx.originalSelected;
    this.shelf = ctx.originalShelf;
    this.placement = ctx.originalPlacement;
    if (!changed) {
      this.notify();
      return true;
    }

    const z = ctx.originalZone;
    const prevEntities = ctx.originalZone.entities;
    const prevPrefabs = ctx.originalZone.prefabs;
    const prevLibs = librariesFor(ctx.originalZone);
    const prevLibsCopy = prevLibs ? prevLibs.slice() : undefined;
    // Resolve instances once so redo replays exactly the committed sync result,
    // including stable identities for source nodes added by the edit.
    const synced = syncPrefabInstances(z, ctx.prefabId, nextPrefab);
    const nextEntities = synced.entities;
    const diagnostics = synced.diagnostics;
    const persist = (lib: GameLibrary) => {
      const id = ctx.libraryId ?? lib.id;
      if (!id) return;
      this.queueSharedPersist(id, lib);
    };
    const emit = (prefab: Prefab) => {
      // Shared sources are saved through the library resource/revision endpoint. Sending a
      // zone prefab delta would create an unintended local shadow copy.
      if (!this.remoteAuthor || this.applyingRemote || ctx.owner !== 'local') return;
      this.emitRemoteDelta({
        kind: 'prefabs',
        upsert: { [ctx.prefabId]: structuredClone(prefab) },
      });
    };
    const apply = () => {
      if (ctx.owner === 'local') {
        z.prefabs = { ...prevPrefabs, [ctx.prefabId]: nextPrefab };
      } else {
        const libs = librariesFor(z) ?? prevLibsCopy ?? [];
        const index =
          ctx.libraryIndex ?? libs.findIndex((lib) => lib.id === (ctx.libraryId ?? undefined));
        if (index < 0 || !libs[index]) throw Error('Shared library unavailable for prefab source');
        const oldLib = libs[index];
        const nextLib: GameLibrary = {
          ...oldLib,
          prefabs: { ...(oldLib.prefabs ?? {}), [ctx.prefabId]: nextPrefab },
        };
        const nextLibs = libs.slice();
        nextLibs[index] = nextLib;
        rememberLibraries(z, nextLibs);
        persist(nextLib);
      }
      z.entities = nextEntities;
      if (this.zone === z) this.scene = new SceneData(z.entities);
      if (diagnostics.length) this.toast(formatPrefabDiagnostics(diagnostics));
      emit(nextPrefab);
    };
    const revert = () => {
      z.entities = prevEntities;
      if (ctx.owner === 'local') {
        z.prefabs = prevPrefabs;
      } else if (prevLibsCopy) {
        const index =
          ctx.libraryIndex ?? prevLibsCopy.findIndex((lib) => lib.id === (ctx.libraryId ?? undefined));
        rememberLibraries(z, prevLibsCopy);
        if (index >= 0 && prevLibsCopy[index]) persist(prevLibsCopy[index]);
      }
      if (this.zone === z) this.scene = new SceneData(z.entities);
      emit(originalPrefab);
    };
    this.history.commit({
      grant: ctx.owner === 'library' ? 'editor.scripts' : 'editor.entities',
      apply,
      revert,
    });
    this.notify();
    return true;
  }

  /**
   * Save an edited gateway-hosted prefab source as a new draft or published
   * revision. Environments remain pinned to their existing revision until the
   * creator explicitly updates a reference.
   */
  async commitGatewayPrefabEdit(publish = false): Promise<boolean> {
    const ctx = this.prefabEdit;
    if (!ctx) return false;
    if (ctx.owner !== 'resource') return this.commitPrefabEdit();
    const gateway = this.gatewayContent;
    if (!gateway || gateway.invalidated) throw Error('Connect Studio to a gateway first');
    if (!gateway.canAuthor()) throw Error('This account lacks content authoring permission');
    if (publish && !gateway.canPublish())
      throw Error('This account lacks content publishing permission');
    const nodes = structuredClone(this.zone.entities);
    const nextPrefab: Prefab = { ...structuredClone(ctx.originalPrefab), nodes };
    validatePrefab(nextPrefab);
    const changed = JSON.stringify(ctx.originalPrefab.nodes) !== JSON.stringify(nodes);
    if (!changed) {
      this.cancelPrefabEdit();
      return true;
    }
    const scriptsChanged =
      JSON.stringify(ctx.originalPrefab.nodes.map((n) => [n.ai, n.scripts, n.wires])) !==
      JSON.stringify(nodes.map((n) => [n.ai, n.scripts, n.wires]));
    this.access.edit(scriptsChanged ? 'editor.scripts' : 'editor.entities');
    const bytes = new TextEncoder().encode(serializePrefab(nextPrefab)) as Uint8Array<ArrayBuffer>;
    const required = payloadRequiredReferences('prefab', ctx.prefabId, bytes);
    const detail = await gateway.detail(ctx.prefabId);
    const pinned = ctx.pin ?? this.zone.resourceRefs?.find((entry) => entry.id === ctx.prefabId);
    const currentDescriptor = this.authoringDescriptors.get(
      `${ctx.prefabId}@${pinned?.revision ?? detail.publishedRevision}`,
    );
    const publishedRevision = detail.revisions.find(
      (entry) => entry.revision === (pinned?.revision ?? detail.publishedRevision),
    );
    const previousDependencies =
      currentDescriptor?.dependencies ?? publishedRevision?.dependencies ?? [];
    const dependencies: Ref[] = [];
    for (const requirement of required) {
      const existing = previousDependencies.find((dep) => dep.id === requirement.id);
      if (existing) {
        dependencies.push(existing);
        continue;
      }
      const candidate =
        [...this.authoringDescriptors.values()].find(
          (entry) => entry.id === requirement.id && entry.kind === requirement.kind,
        ) ??
        gateway.catalog?.resources.find(
          (entry) => entry.id === requirement.id && entry.kind === requirement.kind,
        );
      if (candidate) {
        dependencies.push(
          reference({
            id: candidate.id,
            revision: candidate.revision,
            ...(candidate.sha256 ? { sha256: candidate.sha256 } : {}),
          }),
        );
        continue;
      }
      const depDetail = await gateway.detail(requirement.id);
      const depRevision = depDetail.revisions.find(
        (entry) => entry.revision === depDetail.publishedRevision && entry.kind === requirement.kind,
      );
      if (!depRevision) {
        throw Error(
          `Prefab ${ctx.prefabId} references ${requirement.kind} ${requirement.id}, which is not published or authorized`,
        );
      }
      dependencies.push(
        reference({
          id: depRevision.id,
          revision: depRevision.revision,
          ...(depRevision.sha256 ? { sha256: depRevision.sha256 } : {}),
        }),
      );
    }
    const uploaded = await gateway.uploadBlob(new Blob([bytes]));
    await gateway.commit(
      {
        id: ctx.prefabId,
        kind: 'prefab',
        audience: detail.audience,
        visibility: detail.visibility,
        ...(detail.title ? { title: detail.title } : {}),
        ...(detail.description ? { description: detail.description } : {}),
        sha256: uploaded.sha256,
        dependencies,
        publish: false,
      },
      false,
    );
    let revision = '';
    if (publish) {
      const published = await gateway.publish(ctx.prefabId, undefined, false);
      revision = published.publishedRevision ?? '';
    } else {
      const draft = await gateway.detail(ctx.prefabId);
      revision = draft.draftRevision ?? '';
    }
    await gateway.refreshCatalog().catch(() => undefined);
    this.prefabEdit = undefined;
    this.zone = ctx.originalZone;
    this.scene = ctx.originalScene;
    this.history = ctx.originalHistory;
    this.saved = ctx.originalSaved;
    this.selected = ctx.originalSelected;
    this.shelf = ctx.originalShelf;
    this.placement = ctx.originalPlacement;
    await this.syncAuthoringResources({ force: true });
    this.toast(
      `${publish ? 'Published' : 'Saved draft'} ${ctx.prefabId} r${revision || '?'}; this environment remains pinned until you update its reference.`,
    );
    this.notify();
    return true;
  }

  private resolveOverrideEntity(entity: Entity, overrides: Entity['prefabOverrides']): Entity {
    if (!entity.prefab || !entity.template) throw Error('Entity is not a prefab instance');
    const source = prefabSourceFor(this.zone, entity.prefab, entity.prefabRef);
    if (!source) throw Error('Unknown prefab source ' + entity.prefab);
    const base = source.prefab.nodes.find((n) => n.id === entity.template);
    if (!base) throw Error('Unknown prefab template ' + entity.template);
    return resolvePrefabNode(
      base,
      { ...entity, prefabOverrides: overrides },
      source.prefab,
      mappedParentFor(this.zone, entity, source.prefab),
    );
  }
  /** Explicitly create/update an authored override (even when equal to the inherited value). */
  setOverride(path: string[], value: unknown, remove = false) {
    const entity = this.current;
    if (!entity) throw Error('No entity selected');
    const entry = remove ? { path, remove: true } : { path, value: cloneValue(value) };
    const overrides = setOverrideEntry(entity.prefabOverrides ?? [], path, entry);
    validatePrefabEntity(this.zone, { ...entity, prefabOverrides: overrides }, entity.id);
    const resolved = this.resolveOverrideEntity(entity, overrides);
    const patch = entityPatch(entity, resolved, true);
    if (patch) this.editId(entity.id, patch);
  }
  /** Remove explicit overrides for a property path and restore inherited values. */
  resetOverride(path: string[]) {
    const entity = this.current;
    if (!entity) throw Error('No entity selected');
    const overrides = clearOverridePath(entity.prefabOverrides ?? [], path);
    validatePrefabEntity(this.zone, { ...entity, prefabOverrides: overrides }, entity.id);
    const resolved = this.resolveOverrideEntity(entity, overrides);
    const patch = entityPatch(entity, resolved, true);
    if (patch) this.editId(entity.id, patch);
  }
  at(p: Point) {
    const x = this.snap ? Math.round(p.x) : p.x,
      z = this.snap ? Math.round(p.z) : p.z;
    return { x, z, y: p.y, yaw: this.rotation, scale: this.scale };
  }
  place(p: Point) {
    if (!this.placement) return;
    if (this.prefabEdit) {
      this.toast('Finish or cancel prefab source editing first.');
      return;
    }
    if (this.placement.ref)
      this.author({ op: 'place', prefab: this.placement.ref, pin: this.placement.pin, at: this.at(p) });
    else this.add(instantiate(this.placement.prefab, this.at(p)));
  }
  materializeTerrainPalette(paletteId: string) {
    const next = materializePaletteMaterial(this.zone, paletteId);
    if (next !== this.zone.library) this.change('library', next, 'editor.entities');
  }

  materializeTerrainSurface(surfaceId: string): number {
    const next = materializeSurface(this.zone, surfaceId);
    if (next !== this.zone.library) this.change('library', next, 'editor.entities');
    return this.zone.library.surfaces.findIndex((surface) => surface.id === surfaceId);
  }

  paint(p: Point) {
    if (this.zone.terrain.grid.empty || this.remoteAuthor?.space?.allowTerrain === false) return;
    this.access.edit('editor.terrain');
    if (this.brush.paletteId) {
      this.materializeTerrainPalette(this.brush.paletteId);
    } else if (this.brush.material >= this.zone.library.surfaces.length) {
      const shared = effectiveZone(this.zone).library.surfaces[this.brush.material];
      if (shared) this.brush.material = this.materializeTerrainSurface(shared.id);
    }
    this.stroke ??= new Stroke(
      this.zone.terrain,
      { ...this.brush },
      this.zone.library.surfaces,
      this.zone.library.palette,
    );
    this.stroke.move(p);
  }
  finish() {
    if (this.stroke?.hasChanges) {
      const stroke = this.stroke;
      this.history.commit(stroke, true);
      if (this.remoteAuthor && !this.applyingRemote) {
        this.emitRemoteDelta({ kind: 'terrainStroke', patch: extractStrokePatch(stroke, false) });
      }
    }
    if (this.stroke) {
      this.stroke = undefined;
      this.notify();
    }
  }
  step(redo = false) {
    this.finish();
    const rpg = this.zone.rpg;
    const prior = this.zone.entities;
    const priorRefs = this.zone.resourceRefs;
    this.history.step(redo);
    const changedRefs =
      this.zone.resourceRefs !== priorRefs ? (this.zone.resourceRefs ?? []) : undefined;
    if (this.zone.entities !== prior) this.emitEntityDiff(prior, this.zone.entities, changedRefs);
    else if (changedRefs) this.emitRemoteDelta({ kind: 'resourceRefs', refs: changedRefs });
    if (this.zone.rpg !== rpg)
      this.emitRemoteDelta({ kind: 'field', field: 'rpg', value: sourceFor(this.zone) });
    this.queueAuthoringSync();
    if (
      this.placement &&
      !this.placement.ref &&
      this.placement.prefab.nodes.some(
        (node) => node.mesh && !Object.hasOwn(this.zone.assets, node.mesh),
      )
    )
      this.placement = undefined;
    if (this.placement?.ref && !Object.hasOwn(this.zone.prefabs, this.placement.ref))
      this.placement = undefined;
    this.notify();
  }
  diagnostics() {
    this.access.require('developer.debug');
    return this.stats;
  }
}
