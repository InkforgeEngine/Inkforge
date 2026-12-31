import { uid, type Spawner, type SceneData } from './scene';
import type { Zone } from './world';
import type { Point } from './terrain';
import { support } from './surfaces';

export type SpawnerConfig = Spawner;
export type SpawnerKind = Spawner['kind'];

export type SpawnerHost = {
  zone(): Zone;
  scene(): SceneData;
  isDeadActor(actorId: string): boolean;
  hasNpcSource(source: string): boolean;
  hasLootTable(source: string): boolean;
  commitWave(): void;
  spawnNpc(source: string, point: Point, spawnerId: string): string | undefined;
  spawnLoot(
    source: string,
    point: Point,
    spawnerId: string,
    lootId: string,
    containerId: string,
  ): string | undefined;
  remove(ids: string[]): void;
  releaseLoot(containerId: string): void;
  lootCount(containerId: string): number;
  collect(
    actorId: string,
    containerId: string,
  ): { ok: boolean; taken?: number; remaining?: number; error?: string };
  warn(message: string): void;
};

type Owned = {
  id: string;
  kind: SpawnerKind;
  containerId?: string;
};

type SpawnerState = {
  id: string;
  cfg: SpawnerConfig;
  key: string;
  owned: Map<string, Owned>;
  seq: number;
  initialized: boolean;
  inert: boolean;
  depleted: boolean;
  respawnAt?: number;
};

/** Normalize an authored Entity.spawner value; returns undefined for unsupported configs. */
export function normalizeSpawnerConfig(raw: unknown): SpawnerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const kind = rec.kind;
  if (kind !== 'npc' && kind !== 'loot') return undefined;
  const source = typeof rec.source === 'string' ? rec.source.trim() : '';
  if (!source || source.length > 256) return undefined;
  const maxAliveRaw = Number(rec.maxAlive);
  const radiusRaw = Number(rec.radius);
  const respawnRaw = Number(rec.respawnSeconds);
  const maxAlive = Number.isFinite(maxAliveRaw)
    ? Math.min(256, Math.max(1, Math.floor(maxAliveRaw)))
    : 1;
  const radius = Number.isFinite(radiusRaw) ? Math.max(0, radiusRaw) : 4;
  const respawnSeconds = Number.isFinite(respawnRaw) ? Math.max(0, respawnRaw) : 0;
  return { kind, source, maxAlive, radius, respawnSeconds };
}

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

function pseudoRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Authoritative runtime for Entity.spawner configs. Owns lifecycle, respawn
 * timing, depletion, and loot cache containers; all world changes route
 * through the host Simulation so existing scene replication and AI sync apply.
 */
export class SpawnerRuntime {
  private readonly states = new Map<string, SpawnerState>();
  private readonly lootIndex = new Map<string, { state: SpawnerState; owned: Owned }>();
  private readonly warned = new Set<string>();
  private time = 0;
  private disposed = false;

  constructor(private readonly host: SpawnerHost) {}

  start(): void {
    if (this.disposed) return;
    this.reconcile();
  }

  dispose(): void {
    this.disposed = true;
    this.states.clear();
    this.lootIndex.clear();
    this.warned.clear();
  }

  /** Advance timer and reconcile spawner ownership with the live scene. */
  tick(dt: number): void {
    if (this.disposed) return;
    this.time += Math.max(0, Number.isFinite(dt) ? dt : 0);
    this.reconcile();
  }

  isLootEntity(entityId: string): boolean {
    return this.lootIndex.has(entityId) && this.host.scene().nodes.has(entityId);
  }

  collect(
    actorId: string,
    entityId: string,
  ): { ok: boolean; taken?: number; remaining?: number; error?: string } {
    if (this.disposed) return { ok: false, error: 'unavailable' };
    const entry = this.lootIndex.get(entityId);
    if (!entry) return { ok: false, error: 'not loot' };
    if (!this.host.scene().nodes.has(entityId)) {
      this.forgetOwned(entry.state, entityId);
      return { ok: false, error: 'depleted' };
    }
    const result = this.host.collect(actorId, entry.owned.containerId!);
    if (!result.ok) return result;
    if ((result.remaining ?? 1) <= 0) {
      this.host.remove([entityId]);
      this.forgetOwned(entry.state, entityId);
      if (entry.state.cfg.respawnSeconds <= 0) entry.state.depleted = true;
      else if (entry.state.respawnAt === undefined) {
        entry.state.respawnAt = this.time + entry.state.cfg.respawnSeconds;
      }
    }
    return result;
  }

  /** Introspection for tests/debug tooling. */
  snapshot(spawnerId?: string) {
    const describe = (s: SpawnerState) => ({
      id: s.id,
      ...s.cfg,
      alive: this.aliveCount(s),
      owned: [...s.owned.keys()],
      inert: s.inert,
      depleted: s.depleted,
      respawnAt: s.respawnAt,
    });
    if (spawnerId) {
      const s = this.states.get(spawnerId);
      return s ? describe(s) : undefined;
    }
    return [...this.states.values()].map(describe);
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.host.warn(`[Spawner] ${message}`);
  }

  private reconcile(): void {
    const scene = this.host.scene();
    if (!scene.spawners.size && !this.states.size) return;
    const discovered = new Map<string, SpawnerConfig>();
    for (const id of scene.spawners) {
      if (!scene.enabled.has(id)) continue;
      const raw = scene.nodes.get(id)?.spawner;
      if (raw === undefined) continue;
      const cfg = normalizeSpawnerConfig(raw);
      if (!cfg) {
        this.warnOnce(`invalid:${id}`, `${id} has an invalid spawner config`);
        continue;
      }
      discovered.set(id, cfg);
    }
    for (const [id, state] of [...this.states]) {
      const cfg = discovered.get(id);
      if (!cfg || JSON.stringify(cfg) !== state.key) {
        this.cleanupState(state);
        this.states.delete(id);
      }
    }
    for (const [id, cfg] of discovered) {
      if (this.states.has(id)) continue;
      const state: SpawnerState = {
        id,
        cfg,
        key: JSON.stringify(cfg),
        owned: new Map(),
        seq: 0,
        initialized: false,
        inert: false,
        depleted: false,
      };
      this.states.set(id, state);
      this.initializeState(state);
    }
    for (const state of this.states.values()) this.updateState(state);
  }

  private initializeState(state: SpawnerState): void {
    if (state.initialized) return;
    state.initialized = true;
    if (state.cfg.kind === 'npc' && !this.host.hasNpcSource(state.cfg.source)) {
      state.inert = true;
      this.warnOnce(
        `source:${state.id}:${state.cfg.source}`,
        `${state.id}: unknown NPC source "${state.cfg.source}"`,
      );
      return;
    }
    if (state.cfg.kind === 'loot' && !this.host.hasLootTable(state.cfg.source)) {
      state.inert = true;
      this.warnOnce(
        `source:${state.id}:${state.cfg.source}`,
        `${state.id}: unknown loot table "${state.cfg.source}"`,
      );
      return;
    }
    this.spawnFill(state, state.cfg.maxAlive);
    if (state.cfg.respawnSeconds <= 0 && this.aliveCount(state) < state.cfg.maxAlive) {
      state.depleted = true;
    }
  }

  private updateState(state: SpawnerState): void {
    if (state.inert) return;
    const scene = this.host.scene();
    // Prune missing/emptied owned entries first.
    for (const [id, owned] of [...state.owned]) {
      if (!scene.nodes.has(id)) {
        this.forgetOwned(state, id, true);
        continue;
      }
      if (owned.kind === 'loot' && this.host.lootCount(owned.containerId!) <= 0) {
        this.host.remove([id]);
        this.forgetOwned(state, id, true);
      }
    }
    const alive = this.aliveCount(state);
    if (alive >= state.cfg.maxAlive) {
      state.respawnAt = undefined;
      return;
    }
    if (state.cfg.respawnSeconds <= 0) {
      state.depleted = true;
      return;
    }
    if (state.respawnAt === undefined) {
      state.respawnAt = this.time + state.cfg.respawnSeconds;
      return;
    }
    if (this.time < state.respawnAt) return;
    // Refill: remove dead owned NPC bodies and missing entries, then fill slots.
    for (const [id, owned] of [...state.owned]) {
      if (owned.kind !== 'npc') continue;
      if (!scene.nodes.has(id) || this.host.isDeadActor('npc:' + id)) {
        if (scene.nodes.has(id)) this.host.remove([id]);
        this.forgetOwned(state, id);
      }
    }
    const missing = Math.max(0, state.cfg.maxAlive - this.aliveCount(state));
    if (missing > 0) this.spawnFill(state, missing);
    state.respawnAt =
      this.aliveCount(state) < state.cfg.maxAlive ? this.time + state.cfg.respawnSeconds : undefined;
  }

  private aliveCount(state: SpawnerState): number {
    const scene = this.host.scene();
    let alive = 0;
    for (const [id, owned] of state.owned) {
      if (!scene.nodes.has(id)) continue;
      if (owned.kind === 'npc') {
        if (!this.host.isDeadActor('npc:' + id)) alive++;
      } else {
        // Empty caches are pruned before counting.
        alive++;
      }
    }
    return alive;
  }

  private spawnFill(state: SpawnerState, slots: number): void {
    if (state.cfg.kind === 'npc' && !this.host.hasNpcSource(state.cfg.source)) {
      state.inert = true;
      return;
    }
    if (state.cfg.kind === 'loot' && !this.host.hasLootTable(state.cfg.source)) {
      state.inert = true;
      return;
    }
    for (let i = 0; i < slots && state.owned.size < state.cfg.maxAlive; i++) {
      const point = this.rollPoint(state);
      state.seq++;
      if (state.cfg.kind === 'npc') {
        const id = this.host.spawnNpc(state.cfg.source, point, state.id);
        if (id) state.owned.set(id, { id, kind: 'npc' });
      } else {
        const lootId = `spawner_loot_${uid()}`;
        const containerId = `spawner_loot:${lootId}`;
        const id = this.host.spawnLoot(state.cfg.source, point, state.id, lootId, containerId);
        if (id) {
          const owned: Owned = { id, kind: 'loot', containerId };
          state.owned.set(id, owned);
          this.lootIndex.set(id, { state, owned });
        }
      }
    }
    this.host.commitWave();
  }

  private rollPoint(state: SpawnerState): Point {
    const scene = this.host.scene();
    const anchor = scene.position(state.id);
    const rand = pseudoRandom(hashString(`${state.id}:${state.seq + 1}`));
    const angle = rand() * Math.PI * 2;
    const distance = Math.sqrt(rand()) * state.cfg.radius;
    const x = anchor.x + Math.cos(angle) * distance;
    const z = anchor.z + Math.sin(angle) * distance;
    const supported = support(this.host.zone(), scene, { x, y: anchor.y, z });
    return supported === undefined ? anchor : { x, y: supported, z };
  }

  private forgetOwned(state: SpawnerState, id: string, removeLootIndex = true): void {
    const owned = state.owned.get(id);
    state.owned.delete(id);
    if (owned?.containerId) this.host.releaseLoot(owned.containerId);
    if (owned?.kind === 'loot' && removeLootIndex) this.lootIndex.delete(id);
  }

  private cleanupState(state: SpawnerState): void {
    const ids: string[] = [];
    for (const [id, owned] of state.owned) {
      if (this.host.scene().nodes.has(id)) ids.push(id);
      if (owned.containerId) this.host.releaseLoot(owned.containerId);
      if (owned.kind === 'loot') this.lootIndex.delete(id);
    }
    state.owned.clear();
    state.respawnAt = undefined;
    if (ids.length) this.host.remove(ids);
  }
}
