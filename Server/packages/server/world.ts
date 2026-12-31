import { support, settle, clearSight } from '../../../src/engine/surfaces';
import { parseCatalog, sourceFor, verbs, type Verb } from '../../../src/engine/gameplay/catalog';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { restorePocket, pocketRows } from '../shared/pocketState';
import { Database } from 'bun:sqlite';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Simulation, type DeployableRecord } from '../../../src/engine/simulation';
import type { Destination } from '../../../src/engine/world';
import { Sectors, type Entity } from '../../../src/engine/scene';
import { advance } from '../../../src/engine/movement';
import { PlayerDataStore } from '../../../src/engine/gameplay/playerData';
import { GameKeyStore, type GameKeyState } from '../../../src/engine/gameplay/gameKeys';
import type { SavedNpcState } from '../../../src/engine/ai/types';
import { createClock } from '../../../src/scripting/clock';
import type { EngineBridge, EngineGlobals, EngineEvents } from '../../../src/scripting/runtime';
import { ENGINE_INFO } from '../../../src/config';
import { channel as encodeChannel, Network, UI_CHANNEL } from '@inkforge/shared/network';
import { extractUiDocumentDependencies } from '../../../src/ui/declarative/compiler';
import type { UiActionContract, UiActionRequest } from '../../../src/ui/declarative/contracts';
import { can, type Access } from '@inkforge/shared/permissions';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
  type Logger,
  type ServerSettings,
} from '@inkforge/shared/settings';
import {
  Op,
  intentTimeoutTicks,
  Writer,
  Reader,
  player,
  step,
  readMove,
  readCharacter,
  check,
  interactionRadius,
  type Avatar,
  type Input,
  type WorldStatus,
} from '@inkforge/shared/protocol';
import { animPacket, nodePacket } from '@inkforge/shared/entity';
import type { AnimationStateSnapshot } from '../../../src/engine/animation/controller';
import type { Grant, State, ZoneConfig } from '@inkforge/shared/deployment';
import { AI_DIAG_CHANNEL } from '../../../src/engine/ai/diagnosticsContract';
import type { Collection, Ref } from '../../../src/resources/catalog';
import type { EngineContentRuntime } from '../../../src/resources/engineContent';
import {
  logicalAppearanceFromRuntime,
  type RuntimeBindings,
} from '../../../src/resources/environmentHydration';
import {
  resolveEntityRepresentation,
  validateModelRepresentation,
  type ModelRepresentation,
} from '../../../src/engine/representation';
import type { EnvironmentManifest } from '@inkforge/shared/content';
import type { GatewayNodeClient } from './gatewayContent';
import { prepare, type Content } from './content';

/**
 * World construction compiles the shared Lua stdlib + scene bootstrap in one
 * VM call. That bounded startup work must not fail under CPU contention using
 * the short per-gameplay-call `luaTimeoutMs`; the configured timeout is
 * restored immediately after the Simulation constructor returns.
 *
 * WebLuaBridge currently exposes no public dynamic execution-timeout setter
 * (only the constructor option), so this uses its runtime `lua.global`
 * timeout handle and fails explicitly if that shape changes. Proposed
 * upstream improvement: a public `setFunctionTimeout(ms)` or scoped
 * `withExecutionBudget(ms, fn)` API on LuaBridge.
 */
const LUA_BOOTSTRAP_TIMEOUT_MS = 2000;
type TimeoutControllableBridge = {
  lua?: { global?: { setTimeout?(timeout: number): void } };
};
function setLuaExecutionTimeout(bridge: EngineBridge, timeout: number) {
  const lua = (bridge as unknown as TimeoutControllableBridge).lua;
  if (typeof lua?.global?.setTimeout !== 'function') {
    throw Error('Lua bridge does not expose execution timeout control');
  }
  lua.global.setTimeout(timeout);
}

export type EntityAppearanceRegistration = {
  worldId: string;
  worldRevision: string;
  representation: ModelRepresentation;
  dependencies: Ref[];
};

export type WorldLoadOptions = {
  runtimeDir: string;
  worldsDir?: string;
  assetsDir?: string;
  sharedAssets?: readonly Collection[];
  database: string;
  settings?: ServerSettings['server'];
  logger?: Logger;
  maintenanceZones?: Set<string>;
  onAiDiagnosticRequest?: (participant: Participant, event: string, data: Record<string, unknown>) => void;
  onWorldUnloaded?: (zoneId: string, world: World) => void;
  engineContent?: EngineContentRuntime;
  document?: Uint8Array<ArrayBuffer>;
  manifest?: EnvironmentManifest;
  nodeContent?: GatewayNodeClient;
  appearanceRegistrar?: (input: EntityAppearanceRegistration) => Promise<{ appearanceId: string }>;
};

type Packet = Uint8Array<ArrayBuffer>;
export class Participant {
  ready = false;
  triggers = new Set<string>();
  inputs: Input[] = [];
  directionIntent?: { x: number; z: number; expiresAt: number };
  seen = new Set<number>();
  authorized = new Set<number>();
  retryInterest = false;
  reportInterest?: (targets: string[]) => Promise<unknown>;
  sendAppearance(target: Participant) {
    this.sendControl(JSON.stringify({
      op: 'playerAppearance', playerId: target.avatar.id, appearance: target.appearanceId,
    }));
  }
  seq = 0;
  avatar: Avatar;
  appearanceId: string | null;
  constructor(
    readonly grant: Grant,
    readonly world: World,
    id: number,
    readonly send: (data: Packet) => void,
    readonly travel: (state: State) => void,
    readonly sendControl: (data: string) => void = () => {},
    readonly canSendDiagnostics: () => boolean = () => true,
  ) {
    this.appearanceId = grant.appearanceId ?? null;
    const { state } = grant,
      z = world.content.zone;
    let p = state.point ?? z.spawns[state.spawn ?? 'start'];
    if (!p || support(z, world.sim.scene, p) === undefined) p = z.spawns.start;
    this.avatar = {
      id,
      x: p.x,
      z: p.z,
      y: support(z, world.sim.scene, p) ?? p.y,
      yaw: state.yaw ?? 0,
      moving: false,
      ack: 0,
      epoch: 0,
      tick: 0,
    };
  }
  get state(): State {
    const { x, y, z, yaw } = this.avatar;
    return { zone: this.world.content.zone.id, point: { x, y, z }, yaw };
  }
  can(key: string) {
    return can(this.grant.access, key);
  }
  get capabilities() {
    const { roles, effective } = this.grant.access;
    return { roles, effective };
  }
}

function loadStdlibFromRuntime(runtimeDir: string): {
  bootstrap: string;
  stdlibModules: Record<string, string>;
} {
  const luaRoot = join(runtimeDir, 'lua');
  const sceneLuaPath = existsSync(join(luaRoot, 'engine', 'scene.lua'))
    ? join(luaRoot, 'engine', 'scene.lua')
    : join(runtimeDir, 'scene.lua');
  if (!existsSync(sceneLuaPath)) throw Error(`Missing runtime dependency: ${sceneLuaPath}`);
  const bootstrap = readFileSync(sceneLuaPath, 'utf8');
  const stdlibModules: Record<string, string> = {};
  if (existsSync(luaRoot)) {
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.lua')) {
          const rel = relative(luaRoot, full).replaceAll('\\', '/');
          if (rel === 'engine/scene.lua') continue;
          stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
        }
      }
    };
    walk(luaRoot);
  }
  return { bootstrap, stdlibModules };
}

export class World {
  private peers = new Map<string, Participant>();
  private spatial = new Sectors(64);
  private byId = new Map<number, Participant>();
  private index = new Map<string, number>();
  private serial = 0;
  private latest = new Map<number, Packet>();
  private dirtyAnims = new Map<string, AnimationStateSnapshot>();
  private authored = 0;
  private net!: Network;
  sim!: Simulation;
  private bridge!: EngineBridge;
  private db!: Database;
  private playerData!: PlayerDataStore;
  private gameKeys!: GameKeyStore;
  private dirty = new Set<number>();
  private settings: ServerSettings['server'];
  private log: Logger;
  private maintenanceZones: Set<string>;
  private onAiDiagnosticRequest?: (participant: Participant, event: string, data: Record<string, unknown>) => void;
  private onWorldUnloaded?: (zoneId: string, world: World) => void;
  private runtimeDir!: string;
  private config!: ZoneConfig;
  content: Content;
  private appearanceRegistrar?: (input: EntityAppearanceRegistration) => Promise<{ appearanceId: string }>;
  private visualTokens = new Map<string, string>();
  private visualRegistrations = new Map<string, Promise<void>>();
  private visualFailures = new Map<string, number>();
  private visualGeneration = 0;
  private tickNumber = 0;

  private constructor(content: Content, options: WorldLoadOptions) {
    this.content = content;
    this.appearanceRegistrar = options.appearanceRegistrar;
    this.settings = options.settings ?? DEFAULT_SERVER_SETTINGS.server;
    this.log = options.logger ?? createLogger('info');
    this.maintenanceZones = options.maintenanceZones ?? new Set();
    this.onAiDiagnosticRequest = options.onAiDiagnosticRequest;
    this.onWorldUnloaded = options.onWorldUnloaded;
  }

  get playerCount() {
    return this.peers.size;
  }

  static async load(config: ZoneConfig, options: WorldLoadOptions) {
    if (options.database !== ':memory:') mkdirSync(dirname(options.database), { recursive: true });
    const db = new Database(options.database, { create: true });
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS properties(
        zone TEXT NOT NULL,
        entity TEXT NOT NULL,
        script TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY(zone, entity, script, name)
      );
      CREATE TABLE IF NOT EXISTS world_player_data(
        zone TEXT NOT NULL,
        actor_key TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        section TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(zone, actor_key, section)
      );
      CREATE TABLE IF NOT EXISTS game_keys(
        zone TEXT NOT NULL,
        name TEXT NOT NULL,
        id TEXT NOT NULL,
        state TEXT NOT NULL,
        value TEXT,
        description TEXT NOT NULL,
        PRIMARY KEY(zone, name)
      );
      CREATE TABLE IF NOT EXISTS npc_state(
        zone TEXT NOT NULL,
        entity TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(zone, entity)
      );
      CREATE TABLE IF NOT EXISTS deployables(
        zone TEXT NOT NULL,
        id TEXT NOT NULL,
        prefab TEXT NOT NULL,
        owner TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        z REAL NOT NULL,
        yaw REAL NOT NULL,
        ttl INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY(zone, id)
      );`);
    try {
      const content = await prepare(config, {
        worldsDir: options.worldsDir,
        assetsDir: options.assetsDir,
        sharedAssets: options.sharedAssets,
        engineContent: options.engineContent,
        ...(options.document ? { document: options.document } : {}),
        ...(options.manifest ? { manifest: options.manifest } : {}),
        ...(options.nodeContent ? { nodeContent: options.nodeContent } : {}),
      });
      const world = new World(content, options);
      if (config.space?.pocket && options.nodeContent) {
        const snapshot = await options.nodeContent.checkoutPocket(config.id);
        restorePocket(db, config.id, snapshot);
        world.savePocket = () =>
          options.nodeContent!.checkpointPocket(config.id, snapshot.epoch, pocketRows(db, config.id));
      }
      world.db = db;
      world.runtimeDir = options.runtimeDir;
      world.config = config;
      await world.mountSimulation();
      return world;
    } catch (e) {
      db.close();
      throw e;
    }
  }

  get scriptDigests(): ReadonlyMap<string, string> {
    return this.content.scriptDigests;
  }

  /** Reload the world's runtime simulation with newly validated content while preserving surviving entity state. */
  async reload(newContent: Content) {
    this.onWorldUnloaded?.(this.content.zone.id, this);
    this.saveNpcState();
    const oldSim = this.sim;
    const oldBridge = this.bridge;
    const preservedRealm = new Map<string, Record<string, unknown>>();
    for (const account of this.peers.keys()) {
      preservedRealm.set(account, this.playerData.exportActor(account, 'realm'));
    }
    // Pause ticking while the new simulation mounts: mountSimulation awaits the Lua bridge, and a tick
    // in that window would diff the new entity index against the old scene and emit stale Destroy packets.
    const previousRevisions = oldSim?.animations.exportRevisions();
    const previouslyActiveIds = oldSim?.getActiveAnimations().map((s) => s.entityId) ?? [];
    this.reloading = true;
    try {
      this.content = newContent;
      this.latest.clear();
      this.dirty.clear();
      this.dirtyAnims.clear();
      this.spatial = new Sectors(64);
      this.graph = undefined;
      this.visualGeneration++;
      this.visualTokens.clear();
      this.visualRegistrations.clear();
      this.visualFailures.clear();
      await this.mountSimulation();
      if (previousRevisions) this.sim.animations.seedRevisions(previousRevisions);
      for (const id of previouslyActiveIds) {
        if (this.sim.getAnimationState(id)) continue;
        const n = this.index.get(id);
        if (!n) continue;
        this.broadcast(
          animPacket({
            index: n,
            revision: this.sim.animations.getRevision(id) + 1,
            active: false,
            playing: false,
            loop: false,
            hold: false,
          }),
        );
      }
    } finally {
      this.reloading = false;
    }
    // Dispose old simulation BEFORE notifying players on newSim so old close packets
    // cannot collide with newSim's freshly opened instances at generation 1.
    oldSim?.dispose();
    oldBridge?.close();
    for (const [account, data] of preservedRealm) {
      this.playerData.hydrateActor(account, data, 'realm');
      this.sim.playerJoined(account);
    }
  }

  private saveNpcState() {
    if (!this.sim || !this.db) return;
    const zoneId = this.content.zone.id;
    const state = this.sim.exportNpcState();
    const upsert = this.db.prepare(
      'INSERT OR REPLACE INTO npc_state(zone, entity, state, updated_at) VALUES (?,?,?,?)',
    );
    try {
      const now = Date.now();
      for (const [entityId, entry] of Object.entries(state)) {
        upsert.run(zoneId, entityId, JSON.stringify(entry), now);
      }
    } finally {
      upsert.finalize();
    }
  }

  private loadNpcState(zoneId: string, aiEntityIds: Set<string>): Record<string, SavedNpcState> {
    const rows = this.db
      .query<{ entity: string; state: string }, [string]>(
        'SELECT entity, state FROM npc_state WHERE zone=?',
      )
      .all(zoneId);
    const prune = this.db.prepare('DELETE FROM npc_state WHERE zone=? AND entity=?');
    const out: Record<string, SavedNpcState> = {};
    for (const row of rows) {
      if (!aiEntityIds.has(row.entity)) {
        prune.run(zoneId, row.entity);
        continue;
      }
      try {
        out[row.entity] = JSON.parse(row.state) as SavedNpcState;
      } catch {
        prune.run(zoneId, row.entity);
      }
    }
    return out;
  }

  exportRealmPlayerData(account: string): Record<string, unknown> {
    return this.playerData.exportActor(account, 'realm');
  }

  private async mountSimulation() {
    const { zone } = this.content;
    const wasmPath = join(this.runtimeDir, 'glue.wasm');
    if (!existsSync(wasmPath)) throw Error(`Missing runtime dependency: ${wasmPath}`);
    const { bootstrap, stdlibModules } = loadStdlibFromRuntime(this.runtimeDir);
    const clock = createClock();

    // Persistent world-scoped PlayerData (realm scope is hydrated/flushed via Gateway lease).
    const pdSave = this.db.prepare(
      'INSERT OR REPLACE INTO world_player_data(zone, actor_key, actor_id, section, value, updated_at) VALUES (?,?,?,?,?,?)',
    );
    const pdDelAll = this.db.prepare('DELETE FROM world_player_data WHERE zone=? AND actor_key=?');
    const pdDelSec = this.db.prepare(
      'DELETE FROM world_player_data WHERE zone=? AND actor_key=? AND section=?',
    );
    this.playerData = new PlayerDataStore({
      loadAll: () =>
        this.db
          .query<{ actor_key: string; actor_id: string; section: string; value: string }, [string]>(
            'SELECT actor_key, actor_id, section, value FROM world_player_data WHERE zone=?',
          )
          .all(zone.id)
          .map((r) => ({
            actorKey: r.actor_key,
            actorId: r.actor_id,
            section: r.section,
            valueJson: r.value,
          })),
      save: (actorKey, actorId, section, valueJson) => {
        pdSave.run(zone.id, actorKey, actorId, section, valueJson, Date.now());
      },
      remove: (actorKey, section) => {
        if (section === undefined) pdDelAll.run(zone.id, actorKey);
        else pdDelSec.run(zone.id, actorKey, section);
      },
    });

    // Persistent world GameKeys.
    const gkSave = this.db.prepare(
      'INSERT OR REPLACE INTO game_keys(zone, name, id, state, value, description) VALUES (?,?,?,?,?,?)',
    );
    this.gameKeys = new GameKeyStore({
      loadAll: () =>
        this.db
          .query<
            { name: string; id: string; state: GameKeyState; value: string | null; description: string },
            [string]
          >('SELECT name, id, state, value, description FROM game_keys WHERE zone=?')
          .all(zone.id)
          .map((r) => ({
            name: r.name,
            id: r.id,
            state: r.state,
            valueJson: r.value,
            description: r.description,
          })),
      save: (entry) => {
        gkSave.run(zone.id, entry.name, entry.id, entry.state, entry.valueJson, entry.description);
      },
    });

    let npcCatalog: ReturnType<typeof parseCatalog> | undefined;
    try {
      npcCatalog = parseCatalog(sourceFor(zone));
    } catch {
      npcCatalog = undefined;
    }
    const depSave = this.db.prepare(
      'INSERT OR REPLACE INTO deployables(zone, id, prefab, owner, x, y, z, yaw, ttl, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    const depDel = this.db.prepare('DELETE FROM deployables WHERE zone=? AND id=?');
    const nowMs = Date.now();
    const initialDeployables: DeployableRecord[] = [];
    for (const row of this.db
      .query<
        {
          id: string;
          prefab: string;
          owner: string;
          x: number;
          y: number;
          z: number;
          yaw: number;
          ttl: number;
          expires_at: number;
        },
        [string]
      >('SELECT id, prefab, owner, x, y, z, yaw, ttl, expires_at FROM deployables WHERE zone=?')
      .all(zone.id)) {
      if (row.ttl > 0 && row.expires_at > 0 && row.expires_at <= nowMs) {
        depDel.run(zone.id, row.id);
        continue;
      }
      initialDeployables.push({
        id: row.id,
        prefab: row.prefab,
        owner: row.owner,
        x: row.x,
        y: row.y,
        z: row.z,
        yaw: row.yaw,
        ttlSeconds: row.ttl,
        expiresAt: row.expires_at,
      });
    }

    const aiIds = new Set(
      zone.entities
        .filter((e) => e.ai?.enabled || (e.npc && npcCatalog?.npcs[e.npc]?.ai?.enabled))
        .map((e) => e.id),
    );
    const initialNpcState = this.loadNpcState(zone.id, aiIds);

    // Map each (entityId, slot) -> script name so persistence is independent of authored file digest or slot ordering.
    const scriptFor = new Map<string, string[]>();
    for (const e of zone.entities) {
      scriptFor.set(
        e.id,
        e.scripts.map((a) => a.script),
      );
    }
    const resolveScriptKey = (entityId: string, slot: number) =>
      scriptFor.get(entityId)?.[slot] ?? `slot:${slot}`;

    // Prune orphaned properties for deleted entities or detached scripts on activation.
    const existingRows = this.db
      .query<{ entity: string; script: string }, [string]>(
        'SELECT DISTINCT entity, script FROM properties WHERE zone=?',
      )
      .all(zone.id);
    const prune = this.db.prepare('DELETE FROM properties WHERE zone=? AND entity=? AND script=?');
    for (const row of existingRows) {
      const attached = scriptFor.get(row.entity);
      if (!attached || !attached.includes(row.script)) {
        prune.run(zone.id, row.entity, row.script);
      }
    }

    const store = this.db.prepare('INSERT OR REPLACE INTO properties VALUES (?,?,?,?,?)');
    const load = this.db.prepare<{ value: string }, [string, string, string, string]>(
      'SELECT value FROM properties WHERE zone=? AND entity=? AND script=? AND name=?',
    );
    const dropProp = this.db.prepare(
      'DELETE FROM properties WHERE zone=? AND entity=? AND script=? AND name=?',
    );
    this.net = new Network(
      'server',
      zone.entities,
      this.broadcast,
      this.config.channels,
      (id, slot, k, v) => store.run(zone.id, id, resolveScriptKey(id, slot), k, JSON.stringify(v)),
      (id, slot, k) => {
        const scriptKey = resolveScriptKey(id, slot);
        const row = load.get(zone.id, id, scriptKey, k);
        if (!row) return undefined;
        try {
          return JSON.parse(row.value);
        } catch {
          dropProp.run(zone.id, id, scriptKey, k);
          return undefined;
        }
      },
      (name, event, sender, data) => {
        const rec = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
        if (name === 'ink:dialogue' && event === 'choose' && typeof rec.choiceId === 'string') {
          this.sim.dialogueChoose(sender, rec.choiceId);
          return true;
        }
        if (name === 'ink:dialogue' && event === 'close') {
          this.sim.dialogueClose(sender);
          return true;
        }
        if (name === 'ink:journal' && event === 'sync') {
          this.sim.journalSync(sender);
          return true;
        }
        if (name === AI_DIAG_CHANNEL) {
          const participant = this.peers.get(sender);
          if (participant) this.onAiDiagnosticRequest?.(participant, event, rec);
          return true;
        }
        if (name === UI_CHANNEL) {
          if (event === 'action') {
            this.sim.handleUiAction(sender, rec as unknown as UiActionRequest);
          } else if (
            event === 'close' &&
            typeof rec.instanceId === 'string' &&
            Number.isInteger(rec.generation)
          ) {
            this.sim.handleUiClientClose(sender, rec.instanceId, rec.generation as number);
          }
          return true;
        }
        return false;
      },
    );
    this.index = new Map(this.net.ids);
    this.serial = this.index.size;
    this.authored = this.serial;
    const bootstrapTimeout = Math.max(this.settings.luaTimeoutMs, LUA_BOOTSTRAP_TIMEOUT_MS);
    const bridge = (this.bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
      { EngineInfo: ENGINE_INFO },
      {
        wasmUri: wasmPath,
        functionTimeout: bootstrapTimeout,
        enableProxy: false,
        bindings: [jsonBindings],
      },
    ));
    bridge.setGlobal('Clock', {
      now: clock.getClockTime,
      after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
      every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
      onTick: (f: (dt: number) => void) => clock.onTick(f),
      cancel: clock.cancelTimer,
    });
    this.sim = new Simulation(zone, bridge, bootstrap, (s) => this.log.info(zone.id, s), undefined, {
      side: 'server',
      network: this.net,
      clock,
      playerData: this.playerData,
      gameKeys: this.gameKeys,
      stdlibModules,
      initialNpcState,
      onNpcSpeak: (evt) => {
        this.broadcast(encodeChannel('ink:npc', 'speak', evt));
      },
      onActorVitals: (event) => {
        const playerId = this.peers.get(event.actorId)?.avatar.id;
        const msg = JSON.stringify({
          op: 'vitals',
          event: playerId !== undefined ? { ...event, playerId } : event,
        });
        for (const p of this.peers.values()) p.sendControl(msg);
      },
      onFeedback: (event) => {
        const msg = JSON.stringify({ op: 'feedback', event });
        if (event.actorId) {
          this.peers.get(event.actorId)?.sendControl(msg);
        } else {
          for (const p of this.peers.values()) p.sendControl(msg);
        }
      },
      onAudio: (event) => {
        const msg = JSON.stringify({ op: 'audio', event });
        for (const p of this.peers.values()) p.sendControl(msg);
      },
      onDialogueView: (actorId, view) => {
        this.peers.get(actorId)?.sendControl(JSON.stringify({ op: 'dialogue', view }));
      },
      onJournalView: (actorId, view) => {
        this.peers.get(actorId)?.sendControl(JSON.stringify({ op: 'journal', view }));
      },
      onHudConfig: (config) => {
        const msg = JSON.stringify({ op: 'hud', config });
        for (const p of this.peers.values()) p.sendControl(msg);
      },
      onUiControl: (target, message) => {
        const msg = JSON.stringify({ op: 'ui', message });
        if (target === 'all') {
          for (const p of this.peers.values()) p.sendControl(msg);
        } else {
          this.peers.get(target)?.sendControl(msg);
        }
      },
      checkUiProximity: (actorId, entityId) => {
        const peer = this.peers.get(actorId);
        return Boolean(peer && this.nearby(peer, entityId));
      },
      resolveUiActions: (docRef) => {
        const indexed = this.content.uiActions?.get(docRef);
        if (indexed) return indexed;
        const local = zone.uiResources?.find((entry) => entry.id === docRef);
        if (!local) return undefined;
        try {
          return extractUiDocumentDependencies(local.value, local.id).actions as Readonly<
            Record<string, UiActionContract>
          >;
        } catch {
          return undefined;
        }
      },
      onAnimationChanged: (entityId, snapshot) => {
        // Coalesce multiple transitions for the same entity within a single tick.
        this.dirtyAnims.set(entityId, snapshot);
      },
      resolveAnimationProfile: (entityId) => {
        const node = this.sim?.scene.nodes.get(entityId);
        if (!node) return undefined;
        const ref = resolveEntityRepresentation(node)?.animationProfile;
        if (!ref) return undefined;
        return this.content.animationProfiles?.get(ref);
      },
      resolveClipDuration: (entityId, spec) => {
        const node = this.sim?.scene.nodes.get(entityId);
        if (!node) return undefined;
        const rep = resolveEntityRepresentation(node);
        const locator = spec.bank ?? rep?.base ?? node.mesh;
        if (!locator) return undefined;
        return this.content.modelClipDurations?.get(locator)?.[spec.clip];
      },
      initialDeployables,
      onDeployableChanged: (rec, id) => {
        if (!rec) depDel.run(zone.id, id);
        else depSave.run(zone.id, rec.id, rec.prefab, rec.owner, rec.x, rec.y, rec.z, rec.yaw, rec.ttlSeconds, rec.expiresAt);
      },
      onChat: (message, recipient) => {
        const msg = JSON.stringify({ op: 'chat', message });
        if (recipient) {
          this.peers.get(recipient)?.sendControl(msg);
        } else {
          for (const p of this.peers.values()) p.sendControl(msg);
        }
      },
      playerInfo: (account) => this.peers.get(account)?.state.point,
      getPlayers: () =>
        [...this.peers.values()].map((p) => ({
          actorId: p.grant.account,
          position: { x: p.avatar.x, y: p.avatar.y, z: p.avatar.z },
          yaw: p.avatar.yaw,
        })),
      can: (account, key) => this.peers.get(account)?.can(key) ?? false,
      hasRole: (account, role) => this.peers.get(account)?.grant.access.roles.includes(role) ?? false,
      teleport: (account, x, z) => {
        const p = this.peers.get(account),
          ground = p && support(zone, this.sim.scene, { x, z, y: p.avatar.y });
        if (!p || ground === undefined) return;
        Object.assign(p.avatar, { x, z, y: ground });
        this.invalidateMovement(p);
      },
      travel: (account, key) => {
        const p = this.peers.get(account);
        if (p) this.transition(p, key);
      },
    });
    setLuaExecutionTimeout(bridge, this.settings.luaTimeoutMs);
    this.changes();
  }

  announce(message: string, state?: WorldStatus, remainingSeconds?: number) {
    const payload = JSON.stringify({
      op: 'notice',
      kind: 'maintenance',
      message,
      ...(state ? { state } : {}),
      ...(remainingSeconds !== undefined ? { remainingSeconds } : {}),
    });
    for (const p of this.peers.values()) p.sendControl(payload);
  }

  applySettings(patch: Partial<ServerSettings['server']>) {
    this.settings = { ...this.settings, ...patch };
  }

  playerSnapshots(nodeId: string, connectedAtMap: Map<string, number>) {
    const now = Date.now();
    const out = [];
    for (const p of this.peers.values()) {
      const since = connectedAtMap.get(p.grant.account) ?? now;
      out.push({
        account: p.grant.account,
        node: nodeId,
        zone: this.content.zone.id,
        zoneName: this.content.zone.name,
        ready: p.ready,
        position: { x: p.avatar.x, y: p.avatar.y, z: p.avatar.z },
        yaw: p.avatar.yaw,
        vitals: this.sim.getVitalsSnapshot(p.grant.account),
        sessionDurationMs: Math.max(0, now - since),
        roles: p.grant.access.roles,
        protected: p.can('admin.protected'),
      });
    }
    return out;
  }

  hasPlayer(account: string) {
    return this.peers.has(account);
  }

  killPlayer(account: string, actor: string, reason?: string): boolean {
    if (!this.peers.has(account)) return false;
    return this.sim.killActor(account, actor, reason);
  }

  sendAdminMessage(account: string | undefined, text: string, sender: string, channel: 'system' | 'whisper' = 'system') {
    if (account && !this.peers.has(account)) return false;
    return this.sim.sendSystemChat(account, text, sender, channel);
  }

  teleportPlayerLocal(account: string, destination: State): boolean {
    const p = this.peers.get(account);
    if (!p) return false;
    const z = this.content.zone;
    let target = destination.point ?? z.spawns[destination.spawn ?? 'start'] ?? z.spawns.start;
    if (!target) return false;
    const grounded = support(z, this.sim.scene, target);
    p.avatar.x = target.x;
    p.avatar.z = target.z;
    p.avatar.y = grounded ?? target.y;
    if (Number.isFinite(destination.yaw)) p.avatar.yaw = destination.yaw!;
    this.invalidateMovement(p);
    this.spatial.put(String(p.avatar.id), { ...p.avatar });
    p.send(player(p.avatar));
    return true;
  }

  execAdminCommand(actor: string, command: string, access?: Access) {
    return this.sim.execAdminCommand(
      actor,
      command,
      access ? (permission) => can(access, permission) : undefined,
    );
  }

  private broadcast = (data: Packet, target?: string) => {
    if (target !== undefined) {
      this.peers.get(target)?.send(data);
      return;
    }
    for (const p of this.peers.values()) p.send(data);
  };
  private nodeVisual(entity: Entity): ModelRepresentation | null | undefined {
    if (entity.representation === null) return null;
    if (entity.representation !== undefined) {
      try {
        return validateModelRepresentation(entity.representation, 'node representation');
      } catch (error) {
        this.log.warn('Invalid entity representation', entity.id, (error as Error).message);
        return null;
      }
    }
    if (
      entity.mesh &&
      /^[a-z][a-z0-9.-]*:/i.test(entity.mesh) &&
      !entity.mesh.startsWith('engine:')
    ) {
      return validateModelRepresentation({ base: entity.mesh }, 'node mesh');
    }
    return undefined;
  }

  private ensureVisual(key: string, representation: ModelRepresentation) {
    if (this.visualTokens.has(key) || this.visualRegistrations.has(key)) return;
    if ((this.visualFailures.get(key) ?? 0) > Date.now()) return;
    const registrar = this.appearanceRegistrar;
    const worldRevision = this.content.environmentRevision;
    if (!registrar || !worldRevision) {
      // Local/offline tests have no gateway delivery surface. Keep an opaque
      // reference in packets; online play always uses the gateway registrar.
      this.visualTokens.set(key, `local-${crypto.randomUUID().replaceAll('-', '')}`);
      return;
    }
    let logical;
    try {
        logical = logicalAppearanceFromRuntime(this.content.runtimeBindings, representation);
    } catch (error) {
      this.visualFailures.set(key, Date.now() + 1000);
      this.log.warn('Entity appearance conversion failed', (error as Error).message);
      this.retryVisualNodes(key, true);
      return;
    }
    const generation = this.visualGeneration;
    const pending = Promise.resolve()
      .then(() =>
        registrar({
          worldId: this.content.zone.id,
          worldRevision,
          representation: logical.representation,
          dependencies: logical.dependencies,
        }),
      )
      .then((result) => {
        if (generation !== this.visualGeneration) return;
        if (typeof result?.appearanceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(result.appearanceId)) {
          throw Error('Gateway returned an invalid entity appearance token');
        }
        this.visualTokens.set(key, result.appearanceId);
        this.visualFailures.delete(key);
      })
      .catch((error) => {
        if (generation !== this.visualGeneration) return;
        this.visualFailures.set(key, Date.now() + 1000);
        this.log.warn('Entity appearance registration failed', (error as Error).message);
      })
      .finally(() => {
        if (generation !== this.visualGeneration) return;
        this.visualRegistrations.delete(key);
        this.retryVisualNodes(key, !this.visualTokens.has(key));
      });
    this.visualRegistrations.set(key, pending);
  }

  private retryVisualNodes(key: string, failed = false) {
    const retry = () => {
      const scene = this.sim?.scene;
      if (!scene) return;
      for (const [id, node] of scene.nodes) {
        const representation = this.nodeVisual(node);
        if (representation && JSON.stringify(representation) === key) scene.changed.add(id);
      }
    };
    if (!failed) {
      retry();
      return;
    }
    const timer = setTimeout(retry, 1000);
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  private changes() {
    const scene = this.sim.scene;
    if (this.graph !== scene) {
      this.graph = scene;
      for (const [id, n] of this.index)
        if (!scene.nodes.has(id)) {
          this.index.delete(id);
          this.dirtyAnims.delete(id);
          const packet = new Writer(Op.Destroy).u32(n).finish();
          if (n <= this.authored) this.latest.set(n, packet);
          else this.latest.delete(n);
          this.broadcast(packet);
        }
    }
    for (const id of scene.changed) {
      const e = scene.nodes.get(id);
      if (!e) continue;
      const visual = this.nodeVisual(e);
      let appearanceId: string | null | undefined;
      let appearanceReset = false;
      if (visual === undefined) {
        appearanceReset = true;
      } else if (visual === null) {
        appearanceId = null;
      } else {
        const key = JSON.stringify(visual);
        const known = this.visualTokens.get(key);
        if (!known) {
          this.ensureVisual(key, visual);
          continue;
        }
        appearanceId = known;
      }
      let n = this.index.get(id);
      const created = !n;
      if (!n) {
        n = ++this.serial;
        this.index.set(id, n);
        this.net.bind(id, n);
      }
      const update = nodePacket(n, e, created, appearanceId, appearanceReset, this.tickNumber);
      this.latest.set(
        n,
        n > this.authored && !created
          ? nodePacket(n, e, true, appearanceId, appearanceReset, this.tickNumber)
          : update,
      );
      this.broadcast(update);
      if (created) {
        const activeAnim = this.sim.getAnimationState(id);
        if (activeAnim && !this.dirtyAnims.has(id)) {
          this.dirtyAnims.set(id, activeAnim);
        }
      }
    }
    scene.changed.clear();
    if (this.dirtyAnims.size) {
      for (const [id, snap] of this.dirtyAnims) {
        const n = this.index.get(id);
        if (!n) continue;
        this.broadcast(
          animPacket({
            index: n,
            revision: snap.revision,
            active: snap.active,
            playing: snap.playing,
            loop: snap.loop,
            hold: snap.hold,
            ...(snap.active && snap.stateId ? { clip: snap.stateId } : {}),
            ...(snap.active ? { speed: snap.speed, fade: snap.fadeIn } : {}),
            ...(snap.active && !snap.hold && !snap.phaseOmitted ? { phase: snap.phase } : {}),
            ...(snap.active && snap.duration !== undefined ? { duration: snap.duration } : {}),
          }),
        );
      }
      this.dirtyAnims.clear();
    }
  }
  private graph?: Simulation['scene'];
  private nearby(p: Participant, id: string) {
    if (!this.sim.scene.enabled.has(id)) return false;
    const q = this.sim.scene.position(id);
    return (
      Math.hypot(p.avatar.x - q.x, p.avatar.z - q.z, p.avatar.y - q.y) <= interactionRadius &&
      clearSight(this.sim.scene, p.avatar, q, 1, id)
    );
  }
  updateAppearance(p: Participant, appearance: string | null) {
    p.appearanceId = appearance;
    p.sendAppearance(p);
    for (const peer of this.peers.values()) {
      if (peer.authorized.has(p.avatar.id)) peer.sendAppearance(p);
    }
  }
  attach(p: Participant) {
    check(!p.ready && !this.peers.has(p.grant.account));
    this.peers.set(p.grant.account, p);
    this.byId.set(p.avatar.id, p);
    this.playerData.hydrateActor(p.grant.account, p.grant.playerData, 'realm');
    const prevTravel = this.playerData.get(p.grant.account, 'travel', 'realm');
    const travelMap =
      prevTravel && typeof prevTravel === 'object' && !Array.isArray(prevTravel)
        ? { ...(prevTravel as Record<string, unknown>) }
        : {};
    travelMap['discovered.' + this.content.zone.id] = true;
    this.playerData.set(p.grant.account, 'travel', travelMap, 'realm');
    p.ready = true;
    for (const packet of this.latest.values()) p.send(packet);
    this.net.snapshot(p.send);
    for (const snap of this.sim.getActiveAnimations()) {
      const n = this.index.get(snap.entityId);
      if (!n) continue;
      p.send(
        animPacket({
          index: n,
          revision: snap.revision,
          active: snap.active,
          playing: snap.playing,
          loop: snap.loop,
          hold: snap.hold,
          ...(snap.active && snap.stateId ? { clip: snap.stateId } : {}),
          ...(snap.active ? { speed: snap.speed, fade: snap.fadeIn } : {}),
          ...(snap.active && !snap.hold && !snap.phaseOmitted ? { phase: snap.phase } : {}),
          ...(snap.active && snap.duration !== undefined ? { duration: snap.duration } : {}),
        }),
      );
    }
    this.dirty.add(p.avatar.id);
    this.sim.playerJoined(p.grant.account);
    // Sync dead state of already-present peers so late-joiners see them downed instead of upright.
    for (const other of this.peers.values()) {
      if (!this.sim.isActorDead(other.grant.account)) continue;
      const snap = this.sim.getVitalsSnapshot(other.grant.account);
      const pool = this.sim.getHealthPoolId(other.grant.account) ?? Object.keys(snap)[0];
      if (!pool) continue;
      const values = snap[pool] ?? { current: 0, max: 0 };
      p.sendControl(
        JSON.stringify({
          op: 'vitals',
          event: {
            entityId: '',
            actorId: other.grant.account,
            playerId: other.avatar.id,
            poolId: pool,
            current: values.current,
            max: values.max,
            kind: 'death',
            sourceId: '',
            amount: 0,
            ...(this.sim.isHealthPool(pool) ? { isHealth: true } : {}),
          },
        }),
      );
    }
    const hudCfg = this.sim.getHudConfig();
    if (Object.keys(hudCfg).length > 0) {
      p.sendControl(JSON.stringify({ op: 'hud', config: hudCfg }));
    }
    const uiSnapshot = this.sim.getUiSnapshot(p.grant.account, Date.now());
    if (uiSnapshot.length > 0) {
      p.sendControl(
        JSON.stringify({
          op: 'ui',
          message: { op: 'snapshot', serverNowMs: Date.now(), instances: uiSnapshot },
        }),
      );
    }
    p.send(new Writer(Op.Sync).finish());
  }
  private isMenuTravelEligible(key: string, dest: Destination): boolean {
    return (
      dest.menuTravel === true ||
      (dest.menuTravel === undefined && this.content.publicExits.includes(key))
    );
  }
  private hasDiscovery(account: string, discoveryKey: string, snapshot?: Record<string, unknown>): boolean {
    const liveTravel = this.playerData.get(account, 'travel', 'realm');
    const travel =
      liveTravel !== undefined
        ? liveTravel
        : snapshot && typeof snapshot === 'object'
          ? snapshot.travel
          : undefined;
    if (
      travel &&
      typeof travel === 'object' &&
      !Array.isArray(travel) &&
      (travel as Record<string, unknown>)[discoveryKey] === true
    ) {
      return true;
    }
    const keyRec = this.gameKeys.get(discoveryKey);
    return Boolean(keyRec && keyRec.state !== 'consumed' && keyRec.value);
  }
  canMenuTravel(p: Participant, key: string): boolean {
    if (!p.can('server.travel')) return false;
    const routes = this.content.zone.transitions;
    if (!Object.hasOwn(routes, key)) return false;
    const dest = routes[key];
    if (!this.isMenuTravelEligible(key, dest)) return false;
    if (
      dest.requiresDiscovery &&
      !this.hasDiscovery(p.grant.account, dest.requiresDiscovery, p.grant.playerData)
    ) {
      return false;
    }
    return true;
  }
  availableMenuExits(p: Participant): string[] {
    if (!p.can('server.travel')) return [];
    const routes = this.content.zone.transitions;
    return Object.keys(routes).filter((key) => this.canMenuTravel(p, key));
  }
  detach(p: Participant): Record<string, unknown> | undefined {
    if (!p.ready) return undefined;
    p.ready = false;
    this.departed = true;
    for (const id of p.triggers) this.sim.emit(id, 'exited', p.grant.account);
    this.sim.playerLeft(p.grant.account);
    const realmSnapshot = this.playerData.exportActor(p.grant.account, 'realm');
    this.playerData.evictActor(p.grant.account, 'realm');
    this.peers.delete(p.grant.account);
    this.byId.delete(p.avatar.id);
    this.spatial.remove(String(p.avatar.id));
    return realmSnapshot;
  }
  private transition(p: Participant, key: string) {
    if (!p.can('server.travel')) return;
    const routes = this.content.zone.transitions;
    check(Object.hasOwn(routes, key));
    const dest = routes[key];
    if (this.maintenanceZones.has(dest.zone)) {
      p.sendControl(
        JSON.stringify({
          op: 'notice',
          kind: 'maintenance',
          state: 'maintenance',
          message: `Cannot travel to ${dest.zone}: world is currently in maintenance.`,
        }),
      );
      return;
    }
    p.travel(dest);
  }
  private stopMovement(p: Participant) {
    p.inputs.length = 0;
    p.directionIntent = undefined;
    p.avatar.ack = p.seq;
    p.avatar.moving = false;
    p.avatar.tick = this.tickNumber;
    this.dirty.add(p.avatar.id);
  }
  invalidateMovement(p: Participant) {
    p.avatar.epoch++;
    this.stopMovement(p);
  }
  receive(p: Participant, r: Reader, transferring = false) {
    if (transferring && r.op !== Op.Move) return;
    if (!p.ready) {
      check(r.op === Op.Ready);
      r.end();
      this.attach(p);
      return;
    }
    switch (r.op) {
      case Op.Move: {
        const input = readMove(r);
        check(input.seq === p.seq + 1);
        p.seq = input.seq;
        const kind = input.kind ?? 'step';
        if (transferring || input.epoch !== p.avatar.epoch || this.sim.isActorDead(p.grant.account)) {
          // Stale epochs and dead actors consume sequence numbers without moving.
          p.directionIntent = undefined;
          p.avatar.ack = input.seq;
          p.avatar.tick = this.tickNumber;
          this.dirty.add(p.avatar.id);
        } else if (kind === 'stop') {
          // Stop has no simulation work; acknowledge immediately so a following
          // direction or click in this batch can take effect on the next tick.
          this.stopMovement(p);
        } else if (kind === 'direction') {
          const last = p.inputs[p.inputs.length - 1];
          if (last?.kind === 'direction') {
            p.inputs[p.inputs.length - 1] = input;
          } else {
            check(p.inputs.length < 20);
            p.inputs.push(input);
          }
        } else {
          p.directionIntent = undefined;
          check(p.inputs.length < 20);
          p.inputs.push(input);
        }
        break;
      }
      case Op.Ping: {
        const nonce = r.u32();
        r.end();
        p.send(new Writer(Op.Pong).u32(nonce).u32(this.tickNumber).finish());
        break;
      }
      case Op.Character: {
        const { verb, id, uid, intent } = readCharacter(r);
        check(verbs.includes(verb as Verb));
        const allowed = verb === 'view' || (p.can('server.interact') && !this.sim.isActorDead(p.grant.account));
        const sheet = this.sim.character(
          p.grant.account,
          allowed ? (verb as Verb) : 'view',
          id,
          uid,
          intent,
        );
        if (!allowed) sheet.error = 'Missing server.interact permission';
        p.sendControl(JSON.stringify({ op: 'character', sheet }));
        break;
      }
      case Op.Use: {
        const id = this.net.keys.get(r.u32());
        const action = r.str(64);
        r.end();
        if (id && !this.sim.isActorDead(p.grant.account) && p.can('server.interact') && this.nearby(p, id)) {
          const door = this.sim.scene.nodes.get(id)?.transfer;
          if (door && (!action || action === 'travel')) this.transition(p, door.key);
          else if (this.sim.spawnerRuntime?.isLootEntity(id)) {
            const collected = this.sim.performActorInteraction(
              undefined, p.grant.account, id, action || undefined, { actorPos: p.avatar },
            );
            if (collected === true) {
              const sheet = this.sim.character(p.grant.account, 'view');
              p.sendControl(JSON.stringify({ op: 'character', sheet }));
            }
          } else if (action) this.sim.emit(id, 'interacted', p.grant.account, action);
          else this.sim.emit(id, 'interacted', p.grant.account);
        }
        break;
      }
      case Op.Chat: {
        const text = r.str(512);
        r.end();
        this.sim.submitChat(p.grant.account, text);
        break;
      }
      case Op.Travel: {
        const key = r.str(64);
        r.end();
        if (/^pd_[a-f0-9-]{36}$/.test(key) && p.can('server.travel')) {
          p.travel({ zone: key });
          break;
        }
        check(this.canMenuTravel(p, key));
        this.transition(p, key);
        break;
      }
      default:
        if (r.op === Op.Call && !p.can('server.interact')) return;
        this.net.receive(
          r,
          p.grant.account,
          (id) => this.nearby(p, id),
          (name) => {
            if (name === UI_CHANNEL || name === 'ink:dialogue' || name === 'ink:journal') {
              return p.can('server.interact') || p.can('server.channels');
            }
            return p.can('server.channels');
          },
        );
    }
  }
  private applyMovement(p: Participant, x: number, z: number) {
    if (!p.can('server.move')) return;
    const a = p.avatar;
    const q = advance(
      this.sim.zone,
      this.sim.scene,
      a,
      x * this.sim.speed * step,
      z * this.sim.speed * step,
    );
    if (q.x !== a.x || q.z !== a.z) {
      a.yaw = Math.atan2(a.x - q.x, a.z - q.z);
      a.moving = true;
      Object.assign(a, q);
      this.dirty.add(a.id);
    }
  }
  private reloading = false;
  tick() {
    if (this.reloading) return;
    this.tickNumber++;
    const sim = this.sim;
    for (const p of this.peers.values()) {
      const a = p.avatar,
        input = p.inputs.shift();
      const old = a.moving;
      const dead = sim.isActorDead(p.grant.account);
      a.moving = false;
      if (dead) {
        p.directionIntent = undefined;
        if (input) a.ack = Math.max(a.ack, input.seq);
        a.tick = this.tickNumber;
        if (input || old !== a.moving) this.dirty.add(a.id);
        continue;
      }
      if (input) {
        a.ack = Math.max(a.ack, input.seq);
        const kind = input.kind ?? 'step';
        if (kind === 'direction') {
          p.directionIntent = {
            x: input.x,
            z: input.z,
            expiresAt: this.tickNumber + intentTimeoutTicks,
          };
        } else {
          p.directionIntent = undefined;
          this.applyMovement(p, input.x, input.z);
        }
      }
      if (!p.can('server.move')) p.directionIntent = undefined;
      if (p.directionIntent && p.directionIntent.expiresAt <= this.tickNumber)
        p.directionIntent = undefined;
      if (p.directionIntent) this.applyMovement(p, p.directionIntent.x, p.directionIntent.z);
      a.tick = this.tickNumber;
      const grounded = settle(sim.zone, sim.scene, a, step);
      if (grounded !== a) {
        Object.assign(a, grounded);
        this.dirty.add(a.id);
      }
      if (input || old !== a.moving) this.dirty.add(a.id);
      p.triggers = sim.checkTriggers(p.grant.account, a, p.triggers);
    }
    sim.update(step);
    this.changes();
    if (!this.dirty.size && !this.departed) return;
    const packets = new Map<number, Packet>();
    for (const id of this.dirty) {
      const p = this.byId.get(id);
      if (p) this.spatial.put(String(id), { ...p.avatar });
    }
    for (const p of this.peers.values()) {
      const visible = new Set<number>();
      for (const key of this.spatial.near(p.avatar.x, p.avatar.z, this.settings.visibilityRadius)) {
        const id = Number(key);
        visible.add(id);
        if (!this.dirty.has(id) && p.seen.has(id)) continue;
        if (!packets.has(id)) packets.set(id, player(this.byId.get(id)!.avatar));
        p.send(packets.get(id)!);
      }
      for (const id of p.seen) if (!visible.has(id)) p.send(new Writer(Op.Leave).u32(id).finish());
      const changed = p.retryInterest || visible.size !== p.seen.size || [...visible].some(id => !p.seen.has(id));
      if (changed) {
        p.retryInterest = false;
        p.seen = visible;
        for (const id of p.authorized) if (!visible.has(id)) p.authorized.delete(id);
        const targets = [...visible].filter(id => id !== p.avatar.id).map(id => this.byId.get(id)!);
        // Publish tokens only after the gateway has installed this visibility snapshot.
        void p.reportInterest?.(targets.map(target => target.grant.lease)).then(() => {
          if (p.seen !== visible || this.byId.get(p.avatar.id) !== p) return;
          for (const target of targets) {
            const id = target.avatar.id;
            if (this.byId.get(id) !== target || p.authorized.has(id)) continue;
            p.authorized.add(id);
            p.sendAppearance(target);
          }
        }).catch(() => {
          if (p.seen === visible && this.byId.get(p.avatar.id) === p) {
            p.retryInterest = true;
            this.dirty.add(p.avatar.id);
          }
        });
      }
    }
    this.departed = false;
    this.dirty.clear();
  }
  private savePocket?: () => Promise<void>;
  private saving?: Promise<void>;
  finalize(): Promise<void> {
    if (!this.config.space?.pocket) return Promise.resolve();
    this.saveNpcState();
    return this.checkpoint(true);
  }
  checkpoint(final = false): Promise<void> {
    if (!this.savePocket) return Promise.resolve();
    if (this.saving) return final ? this.saving.catch(() => {}).then(() => this.checkpoint(true)) : this.saving;
    this.saving = this.savePocket().finally(() => { this.saving = undefined; });
    return this.saving;
  }
  private departed = false;
  close() {
    this.onWorldUnloaded?.(this.content.zone.id, this);
    this.saveNpcState();
    this.sim.dispose();
    this.bridge.close();
    this.db.close(true);
  }
}
