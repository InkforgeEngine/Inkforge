import { Terrain, defaults, type Point, type Grid, HOLE } from './terrain';
import { settings, generate, type Settings } from './generator';
import { type Entity, type Prefab, type Script, SceneData, uid } from './scene';
import type { Library } from './materials';
export type Asset = { kind: string; source: string };
export type Destination = { zone: string; spawn?: string; point?: Point };
export type Environment = {
  sky: string;
  fog: string;
  distance: number;
  ambient: number;
  sun: number;
  water: number;
  waterColor: string;
};
export interface Zone {
  imports?: Record<string, import('../resources/catalog').Ref>;
  id: string;
  name: string;
  terrain: Terrain;
  generator: Settings;
  environment: Environment;
  spawns: Record<string, Point>;
  /** The editor marker is local to this map. Destination.point is in the arrival map. */
  transitions: Record<string, Destination & { marker?: Point }>;
  metadata: Record<string, string>;
  entities: Entity[];
  prefabs: Record<string, Prefab>;
  scripts: Record<string, Script>;
  assets: Record<string, Asset>;
  camera?: { distance: number; pitch: number; yaw: number; min: number; max: number };
  library: Library;
}
export function makeZone(
  name: string,
  library: Library,
  grid: Grid = defaults,
  g: Settings = settings,
  terrain = generate({ ...grid }, g),
): Zone {
  const x = terrain.width / 2,
    z = terrain.depth / 2;
  return {
    id: uid(),
    name,
    terrain,
    generator: { ...g },
    environment: {
      sky: '#85c9ea',
      fog: '#c9e1ec',
      distance: 145,
      ambient: 1.8,
      sun: 2.1,
      water: g.water,
      waterColor: '#279fa9',
    },
    spawns: { start: { x, z, y: terrain.sample(x, z)!.y } },
    transitions: {},
    metadata: {},
    entities: [],
    prefabs: {},
    scripts: {},
    assets: {},
    library: structuredClone(library),
  };
}
export function instance(zone: Zone) {
  const { terrain, ...rest } = zone;
  return { ...structuredClone(rest), terrain: terrain.clone() };
}
type Packed = Partial<Entity> & Pick<Entity, 'id'>;
function compact(e: Entity, prefabs: Zone['prefabs']): Packed {
  const base = e.prefab ? prefabs[e.prefab]?.nodes.find((n) => n.id === e.template) : undefined;
  if (!base) return e;
  // Null explicitly removes an inherited optional component.
  const delta: Record<string, unknown> = { id: e.id, prefab: e.prefab, template: e.template };
  for (const k of new Set([...Object.keys(e), ...Object.keys(base)]) as Set<keyof Entity>) {
    if (JSON.stringify(e[k]) !== JSON.stringify(base[k])) delta[k] = e[k] ?? null;
  }
  return delta as Packed;
}
export function encode(zone: Zone) {
  const { terrain, entities, ...data } = zone;
  const json = JSON.stringify({
    version: 1,
    grid: terrain.grid,
    ...data,
    entities: entities.map((e) => compact(e, data.prefabs)),
  });
  const header = new TextEncoder().encode(json);
  const prefix = new DataView(new ArrayBuffer(8));
  prefix.setUint32(0, 0x494e4b46);
  prefix.setUint32(4, header.length, true);
  return new Blob(
    [
      prefix,
      header,
      terrain.heights as Float32Array<ArrayBuffer>,
      terrain.materials as Uint16Array<ArrayBuffer>,
    ],
    { type: 'application/octet-stream' },
  );
}
export async function decode(blob: Blob): Promise<Zone> {
  const prefix = new DataView(await blob.slice(0, 8).arrayBuffer());
  if (prefix.getUint32(0) !== 0x494e4b46) throw Error('Not an Inkforge zone');
  const offset = 8 + prefix.getUint32(4, true);
  if (offset > blob.size) throw Error('Incomplete header');
  const { version, grid, entities, ...data } = JSON.parse(await blob.slice(8, offset).text());
  if (version !== 1) throw Error('Unsupported zone version');
  const terrain = new Terrain(grid);
  const split = offset + terrain.heights.byteLength;
  if (split + terrain.materials.byteLength !== blob.size) throw Error('Incorrect terrain length');
  terrain.heights.set(new Float32Array(await blob.slice(offset, split).arrayBuffer()));
  terrain.materials.set(new Uint16Array(await blob.slice(split).arrayBuffer()));
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(data.id) ||
    !data.id ||
    !data.spawns?.start ||
    !terrain.inside(data.spawns.start.x, data.spawns.start.z) ||
    !data.environment ||
    !Number.isFinite(data.environment.distance) ||
    data.environment.distance <= 0 ||
    !data.library?.surfaces?.length ||
    !terrain.heights.every(Number.isFinite) ||
    !terrain.materials.every((id) => id === HOLE || id < data.library.surfaces.length)
  )
    throw Error('Invalid zone resources');
  const expanded = entities.map((e: Packed) => {
    if (!e.prefab) return e;
    const base = data.prefabs[e.prefab]?.nodes.find((n: Entity) => n.id === e.template);
    if (!base) throw Error('Missing prefab template');
    const node = { ...structuredClone(base), ...e };
    for (const k in node) if (node[k] === null) delete node[k];
    return node;
  });
  new SceneData(expanded);
  return { ...data, terrain, entities: expanded };
}
