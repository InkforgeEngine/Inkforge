import { validateDungeon, type Dungeon } from './dungeon';
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { key, type Point } from './terrain';
import type { AffordanceValues, AiAgentConfig, NpcTraitBiases, NpcTraits } from './ai/types';
import type { ModelRepresentation } from './representation';
import type { Ref } from '../resources/catalog';

export type { AffordanceValues, AiAgentConfig, NpcTraitBiases, NpcTraits };

export type Value = number | string | boolean;
export type Properties = Record<string, Value>;
export type ScriptKind = 'behaviour' | 'init' | 'main' | 'module';
export type ScriptAudience = 'client' | 'server' | 'shared';
export type Script = {
  source: string;
  defaults: Properties;
  propertyDescriptions?: Record<string, string>;
  kind?: ScriptKind;
  profile?: 'project' | 'restricted';
  audience?: ScriptAudience;
};
export type Attachment = { script: string; props: Properties };
export type InteractionAction = { id: string; label: string };
export type Wire = { signal: string; target: string; method: string };
export type PrefabOverride = {
  /** Property path relative to the prefab source node. Arrays and objects may be leaf values. */
  path: string[];
  value?: unknown;
  /** Explicitly remove an inherited property until reset. */
  remove?: boolean;
};
export type Transfer = {
  key: string;
  zone: string;
  spawn?: string;
  point?: Point;
  menuTravel?: boolean;
  requiresDiscovery?: string;
};
export type Transform = Point & { pitch: number; yaw: number; roll: number; scale: number };
export interface Spawner {
  kind: 'npc' | 'loot';
  source: string;
  maxAlive: number;
  radius: number;
  respawnSeconds: number;
}
export interface Entity {
  id: string;
  name: string;
  parent?: string;
  enabled: boolean;
  transform: Transform;
  mesh?: string;
  /** Direct catalog selections. A prefab's inherited fields use its own closure. */
  meshRef?: Ref;
  materialRef?: Ref;
  clip?: string;
  /** Optional modular model representation; null explicitly clears an inherited default. */
  representation?: ModelRepresentation | null;
  /** Exact reusable definition. Runtime projections materialize it in representation. */
  representationRef?: Ref;
  active?: boolean;
  /** Projected interaction target, even if only a private behaviour is attached. */
  interactive?: boolean;
  interactions?: InteractionAction[];
  dungeon?: Dungeon;
  solid?: { width: number; height: number; depth: number; color: string; hidden?: boolean; material?: string };
  collider?: number;
  trigger?: number;
  light?: string;
  /** Local-space point-light offset. Missing components use the renderer defaults. */
  lightOffsetX?: number;
  lightOffsetY?: number;
  lightOffsetZ?: number;
  spawn?: string;
  transfer?: Transfer;
  respawnPool?: string;
  spawner?: Spawner;
  tags?: string[];
  affordances?: AffordanceValues;
  affordanceProfile?: string | null;
  npc?: string;
  /** Runtime or authored faction name. Hostility is data, not a built-in allegiance table. */
  faction?: string;
  ai?: AiAgentConfig;
  scripts: Attachment[];
  wires: Wire[];
  prefab?: string;
  /** Authored exact gateway source, independent of transient render handles. */
  prefabRef?: Ref;
  template?: string;
  /** Explicit authored instance overrides; runtime state never writes this list. */
  prefabOverrides?: PrefabOverride[];
  build?: { space: string; creator: string };
}
export type Prefab = { name: string; nodes: Entity[] };
/** One spawn slot owns one root, including script-driven actors without an archetype. */
export function isSpawnerPrefab(prefab: Prefab): boolean {
  return prefab.nodes.filter(node => !node.parent).length === 1 &&
    !prefab.nodes.some(node => node.spawner || (node.parent && node.npc));
}

export const uid = () => crypto.randomUUID() as string;
export const origin = (): Transform => ({ x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 });
const transformKeys = Object.keys(origin()) as (keyof Transform)[];
export function entity(name: string, at: Partial<Transform> = {}, mesh?: string): Entity {
  return {
    id: uid(),
    name,
    enabled: true,
    mesh,
    transform: { ...origin(), ...at },
    scripts: [],
    wires: [],
  };
}
export function matrix(t: Transform) {
  const rad = Math.PI / 180;
  return new Matrix4().compose(
    new Vector3(t.x, t.y, t.z),
    new Quaternion().setFromEuler(new Euler(t.pitch * rad, t.yaw * rad, t.roll * rad)),
    new Vector3().setScalar(t.scale),
  );
}
export function transform(m: Matrix4): Transform {
  const p = new Vector3(),
    q = new Quaternion(),
    s = new Vector3();
  m.decompose(p, q, s);
  const r = new Euler().setFromQuaternion(q),
    deg = 180 / Math.PI;
  return { x: p.x, y: p.y, z: p.z, pitch: r.x * deg, yaw: r.y * deg, roll: r.z * deg, scale: s.x };
}

export class Sectors {
  private cells = new Map<string, Set<string>>();
  private locations = new Map<string, Point>();
  constructor(readonly size = 16) {}
  private bin(n: number) {
    return Math.floor(n / this.size);
  }
  private bucket(p: Point) {
    return key(this.bin(p.x), this.bin(p.z));
  }
  remove(id: string) {
    const old = this.locations.get(id);
    if (!old) return;
    const k = this.bucket(old),
      cell = this.cells.get(k)!;
    cell.delete(id);
    if (!cell.size) this.cells.delete(k);
    this.locations.delete(id);
  }
  put(id: string, p: Point) {
    this.remove(id);
    const k = this.bucket(p);
    if (!this.cells.has(k)) this.cells.set(k, new Set());
    this.cells.get(k)!.add(id);
    this.locations.set(id, p);
  }
  bounds(x: number, z: number, right: number, bottom: number) {
    const out: string[] = [];
    for (let i = this.bin(x); i <= this.bin(right); i++)
      for (let j = this.bin(z); j <= this.bin(bottom); j++) {
        const cell = this.cells.get(key(i, j));
        if (cell)
          for (const id of cell) {
            const p = this.locations.get(id)!;
            if (p.x >= x && p.x <= right && p.z >= z && p.z <= bottom) out.push(id);
          }
      }
    return out;
  }
  near(x: number, z: number, r: number) {
    if (!Number.isFinite(x + z + r) || r < 0 || r > 10000) return [];
    return this.bounds(x - r, z - r, x + r, z + r).filter((id) => {
      const p = this.locations.get(id)!;
      return Math.hypot(x - p.x, z - p.z) <= r;
    });
  }
}
export class SceneData {
  nodes = new Map<string, Entity>();
  readonly spawners = new Set<string>();
  children = new Map<string, Set<string>>();
  world = new Map<string, Matrix4>();
  spatial = new Sectors();
  enabled = new Set<string>();
  changed = new Set<string>();
  solidRevision = 0;
  maxRadius = 0;
  constructor(nodes: Entity[]) {
    for (const e of nodes) {
      if (!e.id || this.nodes.has(e.id)) throw Error('Duplicate or missing entity ID');
      if (
        !(e.transform.scale > 0) ||
        Object.keys(e.transform).length !== transformKeys.length ||
        !transformKeys.every((key) => Number.isFinite(e.transform[key]))
      )
        throw Error('Invalid transform');
      if (e.respawnPool !== undefined && (!e.spawn || typeof e.respawnPool !== 'string' || !e.respawnPool.trim()))
        throw Error('A respawn pool requires a named spawn point and pool name');
      const sp = e.spawner;
      if (sp !== undefined && (!sp || !['npc', 'loot'].includes(sp.kind) || typeof sp.source !== 'string' ||
        !Number.isInteger(sp.maxAlive) || sp.maxAlive < 1 || sp.maxAlive > 256 ||
        !Number.isFinite(sp.radius) || sp.radius < 0 || !Number.isFinite(sp.respawnSeconds) || sp.respawnSeconds < 0))
        throw Error('Invalid spawner settings');
      this.nodes.set(e.id, e);
      const parent = e.parent ?? '';
      if (!this.children.has(parent)) this.children.set(parent, new Set());
      this.children.get(parent)!.add(e.id);
    }
    for (const root of this.children.get('') ?? []) this.refresh(root);
    if (this.world.size !== nodes.length) throw Error('Missing parent or hierarchy cycle');
  }
  refresh(id: string) {
    const e = this.nodes.get(id)!;
    if (e.dungeon) {
      validateDungeon(e.dungeon);
      this.solidRevision++;
    }
    if (e.solid) {
      const { width, height, depth, color } = e.solid;
      if (
        ![width, height, depth].every((n) => Number.isFinite(n) && n >= 0.02 && n <= 1024) ||
        !/^#[0-9a-f]{6}$/i.test(color)
      )
        throw Error('Invalid structural solid');
      this.solidRevision++;
    }
    if (e.spawner) this.spawners.add(id);
    else this.spawners.delete(id);
    const m = matrix(e.transform);
    if (e.parent) m.premultiply(this.world.get(e.parent)!);
    this.world.set(id, m);
    if (e.enabled && (!e.parent || this.enabled.has(e.parent))) {
      this.enabled.add(id);
      this.spatial.put(id, this.position(id));
      this.maxRadius = Math.max(
        this.maxRadius,
        (e.collider ?? 0) * m.getMaxScaleOnAxis(),
        (e.trigger ?? 0) * m.getMaxScaleOnAxis(),
      );
    } else {
      this.enabled.delete(id);
      this.spatial.remove(id);
    }
    this.changed.add(id);
    for (const child of this.children.get(id) ?? []) this.refresh(child);
  }
  position(id: string) {
    const m = this.world.get(id)!.elements;
    return { x: m[12], y: m[13], z: m[14] };
  }
  child(id: string, name: string) {
    return [...(this.children.get(id) ?? [])].find((k) => this.nodes.get(k)?.name === name);
  }
  branch(id: string): Entity[] {
    const result = [this.nodes.get(id)!];
    for (const child of this.children.get(id) ?? []) result.push(...this.branch(child));
    return result;
  }
  reparent(id: string, parent?: string) {
    const e = this.nodes.get(id)!;
    if (parent && (!this.nodes.has(parent) || this.branch(id).some((n) => n.id === parent)))
      throw Error('Invalid parent');
    const m = this.world.get(id)!.clone();
    if (parent) m.premultiply(this.world.get(parent)!.clone().invert());
    return { ...e, parent, transform: transform(m) };
  }
}
export function instantiate(prefab: Prefab, at: Partial<Transform>, ref?: string, pin?: Entity['prefabRef']) {
  const nodes = structuredClone(prefab.nodes),
    ids = new Map(nodes.map((e) => [e.id, uid()]));
  for (const [i, e] of nodes.entries()) {
    if (i === 0) {
      e.parent = undefined;
      Object.assign(e.transform, at);
    } else e.parent = ids.get(e.parent!);
    if (ref) {
      e.template = e.id;
      e.prefab = ref;
      if (pin) e.prefabRef = { ...pin };
      e.prefabOverrides = [];
    }
    delete e.build;
    e.id = ids.get(e.id)!;
    for (const w of e.wires) w.target = ids.get(w.target) ?? w.target;
    for (const a of e.scripts)
      for (const [k, v] of Object.entries(a.props))
        if (typeof v === 'string' && ids.has(v)) a.props[k] = ids.get(v)!;
  }
  return nodes;
}
