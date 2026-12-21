import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createLuaBridge } from 'webluabridge';
import { Simulation } from '../../../src/engine/simulation';
import { Sectors } from '../../../src/engine/scene';
import { advance } from '../../../src/engine/movement';
import { createClock } from '../../../src/scripting/clock';
import type { EngineBridge, EngineGlobals, EngineEvents } from '../../../src/scripting/runtime';
import { ENGINE_INFO } from '../../../src/config';
import { Network } from '@inkforge/shared/network';
import { can } from '@inkforge/shared/permissions';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
  type Logger,
  type ServerSettings,
} from '@inkforge/shared/settings';
import {
  Op,
  Writer,
  Reader,
  player,
  step,
  readMove,
  check,
  interactionRadius,
  type Avatar,
  type Input,
  type WorldStatus,
} from '@inkforge/shared/protocol';
import { nodePacket } from '@inkforge/shared/entity';
import type { Grant, State, ZoneConfig } from '@inkforge/shared/deployment';
import type { Collection } from '../../../src/resources/catalog';
import { prepare, type Content } from './content';

export type WorldLoadOptions = {
  runtimeDir: string;
  worldsDir?: string;
  assetsDir?: string;
  sharedAssets?: readonly Collection[];
  database: string;
  settings?: ServerSettings['server'];
  logger?: Logger;
  maintenanceZones?: Set<string>;
};

type Packet = Uint8Array<ArrayBuffer>;
export class Participant {
  ready = false;
  triggers = new Set<string>();
  inputs: Input[] = [];
  seen = new Set<number>();
  seq = 0;
  avatar: Avatar;
  constructor(
    readonly grant: Grant,
    readonly world: World,
    id: number,
    readonly send: (data: Packet) => void,
    readonly travel: (state: State) => void,
    readonly sendControl: (data: string) => void = () => {},
  ) {
    const { state } = grant,
      z = world.content.zone;
    let p = state.point ?? z.spawns[state.spawn ?? 'start'];
    if (!p || !z.terrain.sample(p.x, p.z)) p = z.spawns.start;
    this.avatar = {
      id,
      x: p.x,
      z: p.z,
      y: Math.max(z.environment.water - 0.65, z.terrain.sample(p.x, p.z)!.y),
      yaw: state.yaw ?? 0,
      moving: false,
      ack: 0,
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

export class World {
  private peers = new Map<string, Participant>();
  private spatial = new Sectors(64);
  private byId = new Map<number, Participant>();
  private index = new Map<string, number>();
  private serial = 0;
  private latest = new Map<number, Packet>();
  private authored = 0;
  private net!: Network;
  private sim!: Simulation;
  private bridge!: EngineBridge;
  private db!: Database;
  private dirty = new Set<number>();
  private settings: ServerSettings['server'];
  private log: Logger;
  private maintenanceZones: Set<string>;
  private runtimeDir!: string;
  private config!: ZoneConfig;
  content: Content;

  private constructor(
    content: Content,
    options: WorldLoadOptions,
  ) {
    this.content = content;
    this.settings = options.settings ?? DEFAULT_SERVER_SETTINGS.server;
    this.log = options.logger ?? createLogger('info');
    this.maintenanceZones = options.maintenanceZones ?? new Set();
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
      CREATE TABLE IF NOT EXISTS approved_scripts(
        zone TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        script TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        PRIMARY KEY(zone, sha256)
      );`);
    const extraApprovals = db
      .query<{ sha256: string }, [string]>('SELECT sha256 FROM approved_scripts WHERE zone=?')
      .all(config.id)
      .map((r) => r.sha256);
    const content = await prepare(config, {
      worldsDir: options.worldsDir,
      assetsDir: options.assetsDir,
      sharedAssets: options.sharedAssets,
      extraApprovals,
    });
    const world = new World(content, options);
    world.db = db;
    world.runtimeDir = options.runtimeDir;
    world.config = config;
    await world.mountSimulation();
    return world;
  }

  approvedHashes(): Set<string> {
    const out = new Set<string>(this.config.approve ?? []);
    const rows = this.db
      .query<{ sha256: string }, [string]>('SELECT sha256 FROM approved_scripts WHERE zone=?')
      .all(this.config.id);
    for (const r of rows) out.add(r.sha256);
    return out;
  }

  approveScript(script: string, sha256: string, actor: string) {
    this.db.run(
      'INSERT OR REPLACE INTO approved_scripts VALUES (?,?,?,?,?)',
      [this.config.id, sha256, script, actor, Date.now()],
    );
  }

  /** Reload the world's runtime simulation with newly validated content while preserving surviving entity state. */
  async reload(newContent: Content) {
    const oldSim = this.sim;
    const oldBridge = this.bridge;
    this.content = newContent;
    this.latest.clear();
    this.dirty.clear();
    this.spatial = new Sectors(64);
    this.graph = undefined;
    await this.mountSimulation();
    oldSim?.dispose();
    oldBridge?.close();
  }

  private async mountSimulation() {
    const { zone, approved } = this.content;
    const wasmPath = join(this.runtimeDir, 'glue.wasm');
    const sceneLuaPath = join(this.runtimeDir, 'scene.lua');
    if (!existsSync(wasmPath)) throw Error(`Missing runtime dependency: ${wasmPath}`);
    if (!existsSync(sceneLuaPath)) throw Error(`Missing runtime dependency: ${sceneLuaPath}`);
    const clock = createClock();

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
      (id, slot, k, v) =>
        store.run(zone.id, id, resolveScriptKey(id, slot), k, JSON.stringify(v)),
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
    );
    this.index = new Map(this.net.ids);
    this.serial = this.index.size;
    this.authored = this.serial;
    const bridge = (this.bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
      { EngineInfo: ENGINE_INFO },
      {
        wasmUri: wasmPath,
        functionTimeout: this.settings.luaTimeoutMs,
        enableProxy: false,
      },
    ));
    bridge.setGlobal('Clock', {
      now: clock.getClockTime,
      after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
      every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
      cancel: clock.cancelTimer,
    });
    this.sim = new Simulation(
      zone,
      bridge,
      await Bun.file(sceneLuaPath).text(),
      (s) => this.log.info(zone.id, s),
      undefined,
      {
        side: 'server',
        network: this.net,
        clock,
        approveProject: (id) => approved.has(id),
        playerInfo: (account) => this.peers.get(account)?.state.point,
        can: (account, key) => this.peers.get(account)?.can(key) ?? false,
        hasRole: (account, role) => this.peers.get(account)?.grant.access.roles.includes(role) ?? false,
        teleport: (account, x, z) => {
          const p = this.peers.get(account),
            ground = zone.terrain.sample(x, z);
          if (!p || !ground) return;
          Object.assign(p.avatar, {
            x,
            z,
            y: Math.max(ground.y, zone.environment.water - 0.65),
            ack: p.seq,
          });
          p.inputs.length = 0;
          this.dirty.add(p.avatar.id);
        },
        travel: (account, key) => {
          const p = this.peers.get(account);
          if (p) this.transition(p, key);
        },
      },
    );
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

  private broadcast = (data: Packet, target?: string) => {
    if (target !== undefined) {
      this.peers.get(target)?.send(data);
      return;
    }
    for (const p of this.peers.values()) p.send(data);
  };
  private changes() {
    const scene = this.sim.scene;
    if (this.graph !== scene) {
      this.graph = scene;
      for (const [id, n] of this.index)
        if (!scene.nodes.has(id)) {
          this.index.delete(id);
          const packet = new Writer(Op.Destroy).u32(n).finish();
          if (n <= this.authored) this.latest.set(n, packet);
          else this.latest.delete(n);
          this.broadcast(packet);
        }
    }
    for (const id of scene.changed) {
      const e = scene.nodes.get(id)!;
      let n = this.index.get(id);
      const created = !n;
      if (!n) {
        n = ++this.serial;
        this.index.set(id, n);
        this.net.bind(id, n);
      }
      const update = nodePacket(n, e, created);
      this.latest.set(n, n > this.authored && !created ? nodePacket(n, e, true) : update);
      this.broadcast(update);
    }
    scene.changed.clear();
  }
  private graph?: Simulation['scene'];
  private nearby(p: Participant, id: string) {
    if (!this.sim.scene.enabled.has(id)) return false;
    const q = this.sim.scene.position(id);
    return Math.hypot(p.avatar.x - q.x, p.avatar.z - q.z, p.avatar.y - q.y) <= interactionRadius;
  }
  attach(p: Participant) {
    check(!p.ready && !this.peers.has(p.grant.account));
    this.peers.set(p.grant.account, p);
    this.byId.set(p.avatar.id, p);
    p.ready = true;
    for (const packet of this.latest.values()) p.send(packet);
    this.net.snapshot(p.send);
    p.send(new Writer(Op.Sync).finish());
    this.dirty.add(p.avatar.id);
  }
  detach(p: Participant) {
    if (!p.ready) return;
    p.ready = false;
    this.departed = true;
    this.peers.delete(p.grant.account);
    this.byId.delete(p.avatar.id);
    this.spatial.remove(String(p.avatar.id));
    for (const id of p.triggers) this.sim.emit(id, 'exited', p.grant.account);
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
  receive(p: Participant, r: Reader) {
    if (!p.ready) {
      check(r.op === Op.Ready);
      r.end();
      this.attach(p);
      return;
    }
    switch (r.op) {
      case Op.Move: {
        const input = readMove(r);
        check(input.seq === p.seq + 1 && p.inputs.length < 20);
        p.seq = input.seq;
        p.inputs.push(input);
        break;
      }
      case Op.Use: {
        const id = this.net.keys.get(r.u32());
        r.end();
        if (id && p.can('server.interact') && this.nearby(p, id))
          this.sim.emit(id, 'interacted', p.grant.account);
        break;
      }
      case Op.Travel: {
        const key = r.str(64);
        r.end();
        check(p.can('server.travel') && this.content.publicExits.includes(key));
        this.transition(p, key);
        break;
      }
      default:
        if (r.op === Op.Call && !p.can('server.interact')) return;
        if (r.op === Op.Channel && !p.can('server.channels')) return;
        this.net.receive(r, p.grant.account, (id) => this.nearby(p, id));
    }
  }
  tick() {
    const sim = this.sim;
    for (const p of this.peers.values()) {
      const a = p.avatar,
        input = p.inputs.shift();
      const old = a.moving;
      a.moving = false;
      if (input) {
        const q = p.can('server.move')
          ? advance(sim.zone, sim.scene, a, input.x * sim.speed * step, input.z * sim.speed * step)
          : a;
        a.ack = input.seq;
        if (q.x !== a.x || q.z !== a.z) {
          a.yaw = Math.atan2(a.x - q.x, a.z - q.z);
          a.moving = true;
          Object.assign(a, q);
        }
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
      p.seen = visible;
    }
    this.departed = false;
    this.dirty.clear();
  }
  private departed = false;
  close() {
    this.sim.dispose();
    this.bridge.close();
    this.db.close();
  }
}
