import { generateDungeon } from './dungeon';
import { parseCatalog } from './gameplay/catalog';
import {
  librariesFor,
  rememberLibraries,
  rememberResourceLibraries,
  resourceLibrariesFor,
} from './gameplay/library';
import { Terrain, defaults, type Point, type Grid, HOLE } from './terrain';
import { settings, generate, type Settings } from './generator';
import { entity, type Entity, type Prefab, type Script, SceneData, uid } from './scene';
import type { Library } from './materials';
import { parseAiDefinitions, validateAiEntityFields, type AiDefinitions } from './ai/definitions';
import type { ConversationDef, EncounterDef, NarrativeDef } from './gameplay/library';
import { validatePrefabPin, diffEntityOverrides, validatePrefabOverrides } from './prefab';
import { validateModelRepresentation, validateModelRegionSet, type ModelRepresentation, type ModelRegionSet } from './representation';
import { validateRigCalibration, type RigCalibration } from './animation/calibration';
import { validateAnimationProfile, type AnimationProfile } from './animation/profile';
import {
  parseResourceRestrictions,
  reference,
  sha256,
  validateRestrictionProvenance,
  type Ref,
  type ResourceId,
  type ResourceRestriction,
  type ResourceRestrictionProvenance,
} from '../resources/catalog';
export type Asset = {
  kind: string;
  source: string;
  /** In-memory hydrated Yam model data; never part of persisted authored documents. */
  runtime?: unknown;
};
export type Destination = {
  zone: string;
  spawn?: string;
  point?: Point;
  menuTravel?: boolean;
  requiresDiscovery?: string;
};
export type Environment = {
  sky: string;
  fog: string;
  distance: number;
  ambient: number;
  sun: number;
  water: number;
  waterColor: string;
  lantern?: number;
};
export type Preset = 'interior' | 'exterior' | 'dungeon';
export function makeDimension(name: string, library: Library, preset: Preset, extent = 64) {
  const grid = { ...defaults, width: extent, depth: extent, empty: preset !== 'exterior' };
  const z = makeZone(name, library, grid, settings, grid.empty ? new Terrain(grid) : undefined);
  z.dimension = preset;
  // Kit roots use a floor-level pivot. Child solids retain their local orientation during placement.
  function kit(key: string, name: string, pieces: Entity[]) {
    const root = entity(name);
    for (const piece of pieces) piece.parent = root.id;
    z.prefabs['structure_' + key] = { name: 'Structure/' + name, nodes: [root, ...pieces] };
  }
  function slab(
    name: string,
    width: number,
    height: number,
    depth: number,
    y: number,
    z = 0,
    pitch = 0,
  ) {
    return { ...entity(name, { y, z, pitch }), solid: { width, height, depth, color: '#84786e' } };
  }
  kit('floor', 'Floor 4 m', [slab('Floor', 4, 0.25, 4, 0)]);
  kit('wall', 'Wall 4 m', [slab('Wall', 4, 4, 0.25, 4)]);
  kit('ramp', 'Ramp 4 m rise', [
    slab('Ramp', 3, 0.25, Math.sqrt(80), 2, 4, (-Math.atan(0.5) * 180) / Math.PI),
  ]);
  kit(
    'stairs',
    'Stairs 4 m rise',
    Array.from({ length: 16 }, (_, i) =>
      slab('Step ' + (i + 1), 3, 0.25, 0.5, (i + 1) * 0.25, i * 0.5 + 0.25),
    ),
  );
  if (grid.empty) {
    Object.assign(z.environment, { sky: '#1a1920', fog: '#292635', ambient: 2.4, sun: 1.1 });
    z.camera = { distance: 5, pitch: 16, yaw: 0, min: 1, max: 24 };
    if (preset === 'dungeon') {
      Object.assign(z.environment, {
        sky: '#080b11',
        fog: '#080d15',
        distance: 18,
        ambient: 0.18,
        sun: 0,
        lantern: 13,
      });
      const cave = entity('Passages');
      cave.dungeon = generateDungeon(extent);
      z.entities.push(cave);
      return z;
    }
    const floor = entity('Foundation', z.spawns.start);
    floor.solid = { width: extent, depth: extent, height: 0.25, color: '#857869' };
    z.entities.push(floor);
  }
  return z;
}
/** Portable local project resource snapshot, carried by zone saves and exports. */
export interface LocalModelRegions {
  id: ResourceId;
  revision: string;
  sha256: string;
  baseRef: Ref;
  /** Legacy metadata; mounting no longer requires a pinned catalog revision. */
  baseCatalog?: Ref;
  value: ModelRegionSet;
  restrictions?: readonly ResourceRestriction[];
  restrictionProvenance?: readonly ResourceRestrictionProvenance[];
}

export interface LocalRepresentation {
  id: ResourceId;
  revision: string;
  sha256: string;
  title: string;
  dependencies: Ref[];
  value: ModelRepresentation;
  restrictions?: readonly ResourceRestriction[];
  restrictionProvenance?: readonly ResourceRestrictionProvenance[];
}

export interface LocalRigCalibration {
  id: ResourceId;
  revision: string;
  sha256: string;
  title: string;
  dependencies: Ref[];
  value: RigCalibration;
  restrictions?: readonly ResourceRestriction[];
  restrictionProvenance?: readonly ResourceRestrictionProvenance[];
}

export interface LocalAnimationProfile {
  id: ResourceId;
  revision: string;
  sha256: string;
  title: string;
  dependencies: Ref[];
  value: AnimationProfile;
  restrictions?: readonly ResourceRestriction[];
  restrictionProvenance?: readonly ResourceRestrictionProvenance[];
}

export interface LocalUiResource {
  id: ResourceId;
  revision: string;
  sha256: string;
  title: string;
  dependencies: Ref[];
  value: string;
  restrictions?: readonly ResourceRestriction[];
  restrictionProvenance?: readonly ResourceRestrictionProvenance[];
}

/**
 * Revision digest for an embedded local resource. Unrestricted records keep
 * the historical value-only digest so existing saved zones reopen unchanged.
 */
export async function localAppearanceDigest(
  value: unknown,
  restrictions?: readonly ResourceRestriction[],
  restrictionProvenance?: readonly ResourceRestrictionProvenance[],
): Promise<string> {
  const payload = restrictions?.length
    ? {
        value,
        restrictions,
        ...(restrictionProvenance?.length ? { restrictionProvenance } : {}),
      }
    : value;
  return sha256(new Blob([JSON.stringify(payload)]));
}

async function validateLocalResources(data: Zone) {
  const seen = new Set<string>();
  for (const [kind, records] of [
    ['model-regions', data.modelRegionResources],
    ['rig-calibrations', data.rigCalibrationResources],
    ['animation-profiles', data.animationProfileResources],
    ['representations', data.representationResources],
    ['ui', data.uiResources],
  ] as const) {
    if (records === undefined) continue;
    if (!Array.isArray(records) || records.length > 4096) throw Error('Invalid local resources');
    for (const record of records) {
      const ref = reference(record);
      if (!ref.id.startsWith(`project:${kind}/`) || seen.has(ref.id) || !ref.sha256 ||
          (kind !== 'ui' && ref.revision !== ref.sha256)) throw Error('Invalid local resource ' + ref.id);
      seen.add(ref.id);
      if ('baseRef' in record && kind === 'model-regions') {
        record.baseRef = reference(record.baseRef);
        if (record.baseCatalog) record.baseCatalog = reference(record.baseCatalog);
        record.value = validateModelRegionSet(record.value);
        if (!record.baseRef.sha256 || record.baseRef.id !== record.value.base)
          throw Error('Invalid local model regions base');
      } else if ('dependencies' in record && kind === 'rig-calibrations') {
        const value = validateRigCalibration(record.value);
        if (!Array.isArray(record.dependencies) || record.dependencies.length > 512 ||
            typeof record.title !== 'string' || record.title.length > 512)
          throw Error('Invalid local rig calibration');
        record.dependencies = record.dependencies.map(reference);
        if (record.dependencies.some((dep: Ref) => !dep.sha256)) throw Error('Missing local dependency digest');
        record.value = value;
      } else if ('dependencies' in record && kind === 'animation-profiles') {
        const value = validateAnimationProfile(record.value);
        if (!Array.isArray(record.dependencies) || record.dependencies.length > 512 ||
            typeof record.title !== 'string' || record.title.length > 512)
          throw Error('Invalid local animation profile');
        record.dependencies = record.dependencies.map(reference);
        if (record.dependencies.some((dep: Ref) => !dep.sha256)) throw Error('Missing local dependency digest');
        record.value = value;
      } else if ('dependencies' in record && kind === 'representations') {
        const value = validateModelRepresentation(record.value);
        if (!value || !Array.isArray(record.dependencies) || record.dependencies.length > 512 ||
            typeof record.title !== 'string' || record.title.length > 512)
          throw Error('Invalid local representation');
        record.dependencies = record.dependencies.map(reference);
        if (record.dependencies.some((dep: Ref) => !dep.sha256)) throw Error('Missing local dependency digest');
        record.value = value;
      } else if ('dependencies' in record && kind === 'ui') {
        if (typeof record.value !== 'string' || !record.value.trim() ||
            !Array.isArray(record.dependencies) || record.dependencies.length > 512 ||
            typeof record.title !== 'string' || record.title.length > 512)
          throw Error('Invalid local UI resource');
        record.dependencies = record.dependencies.map(reference);
        if (record.dependencies.some((dep: Ref) => !dep.sha256)) throw Error('Missing local dependency digest');
      } else throw Error('Invalid local resource kind');
      const restrictions = parseResourceRestrictions(
        record.restrictions,
        `restrictions for ${ref.id}`,
      );
      if (restrictions?.length) record.restrictions = restrictions;
      else delete record.restrictions;
      const provenance = validateRestrictionProvenance(
        record.restrictionProvenance,
        restrictions,
        `restriction provenance for ${ref.id}`,
      );
      if (provenance?.length) record.restrictionProvenance = provenance;
      else delete record.restrictionProvenance;
      if (kind === 'ui') {
        const expectedRevision = restrictions?.length
          ? await localAppearanceDigest(record.value, restrictions, provenance)
          : await sha256(new Blob([String(record.value)], { type: 'text/yaml' }));
        const expectedBlobSha = await sha256(new Blob([String(record.value)], { type: 'text/yaml' }));
        if (expectedRevision !== ref.revision || expectedBlobSha !== ref.sha256)
          throw Error('Hash mismatch ' + ref.id);
      } else if (await localAppearanceDigest(record.value, restrictions, provenance) !== ref.sha256) {
        throw Error('Hash mismatch ' + ref.id);
      }
    }
  }
}

export function validateRespawn(value: unknown): asserts value is Zone['respawn'] {
  if (value === undefined) return;
  const policy = value as Zone['respawn'];
  if (!policy || typeof policy.pool !== 'string' || !policy.pool.trim() ||
      (policy.mode !== 'nearest' && policy.mode !== 'random')) throw Error('Invalid zone respawn settings');
}

export interface Zone {
  dimension?: Preset;
  /** Project YAML for items, powers, classes, NPCs and shared effects. */
  rpg?: string;
  /** Resource ids such as `project:vale`. Bodies are merged at simulation start, never copied back on save. */
  libraryRefs?: string[];
  /** Exact shared resource references hydrated at load time, never copied into the authored document. */
  resourceRefs?: Ref[];
  modelRegionResources?: LocalModelRegions[];
  rigCalibrationResources?: LocalRigCalibration[];
  animationProfileResources?: LocalAnimationProfile[];
  representationResources?: LocalRepresentation[];
  uiResources?: LocalUiResource[];
  imports?: Record<string, Ref>;
  id: string;
  name: string;
  terrain: Terrain;
  generator: Settings;
  environment: Environment;
  spawns: Record<string, Point>;
  respawn?: { pool: string; mode: 'nearest' | 'random' };
  /** The editor marker is local to this map. Destination.point is in the arrival map. */
  transitions: Record<string, Destination & { marker?: Point }>;
  metadata: Record<string, string>;
  entities: Entity[];
  prefabs: Record<string, Prefab>;
  scripts: Record<string, Script>;
  assets: Record<string, Asset>;
  /** Runtime merge of library dialogue. Not authored into the zone file by the simulation. */
  dialogue?: { conversations: Record<string, ConversationDef> };
  narrative?: { entries: Record<string, NarrativeDef> };
  encounters?: Record<string, EncounterDef>;
  /** Runtime faction table. Empty means nothing is hostile. */
  factions?: Record<string, string[]>;
  ai?: AiDefinitions;
  camera?: { distance: number; pitch: number; yaw: number; min: number; max: number };
  library: Library;
}
export function syncLandmarks(
  zone: Pick<Zone, 'entities' | 'spawns' | 'transitions'>,
  scene?: SceneData,
  previousEntities?: Entity[],
) {
  const graph = scene ?? new SceneData(zone.entities);
  if (
    zone.entities.some((e) => e.spawn !== undefined) ||
    previousEntities?.some((e) => e.spawn !== undefined)
  ) {
    const spawns: Record<string, Point> = {};
    for (const e of zone.entities) {
      if (e.spawn !== undefined) spawns[e.spawn.trim()] = graph.position(e.id);
    }
    zone.spawns = spawns;
  }
  const transitions = { ...zone.transitions };
  if (previousEntities) {
    for (const e of previousEntities) {
      if (e.transfer?.key) delete transitions[e.transfer.key];
    }
  }
  for (const e of zone.entities) {
    if (e.transfer) {
      const t = e.transfer;
      transitions[t.key.trim()] = {
        zone: t.zone,
        ...(t.spawn ? { spawn: t.spawn } : {}),
        ...(t.point ? { point: t.point } : {}),
        ...(t.menuTravel !== undefined ? { menuTravel: t.menuTravel } : {}),
        ...(t.requiresDiscovery ? { requiresDiscovery: t.requiresDiscovery } : {}),
        marker: graph.position(e.id),
      };
    }
  }
  zone.transitions = transitions;
}
export function makeZone(
  name: string,
  library: Library,
  grid: Grid = defaults,
  g: Settings = settings,
  terrain = generate({ ...grid }, g, library.surfaces),
): Zone {
  const x = terrain.width / 2,
    z = terrain.depth / 2,
    y = terrain.sample(x, z)?.y ?? 0;
  const start = entity('start', { x, y, z });
  start.spawn = 'start';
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
    spawns: { start: { x, z, y } },
    transitions: {},
    metadata: {},
    entities: [start],
    prefabs: {},
    scripts: {},
    assets: {},
    library: structuredClone(library),
  };
}
export function instance(zone: Zone): Zone {
  const { terrain, ...rest } = zone;
  const copy: Zone = { ...structuredClone(rest), terrain: terrain.clone() };
  const libs = librariesFor(zone);
  if (libs?.length) rememberLibraries(copy, libs);
  const resources = resourceLibrariesFor(zone);
  if (resources?.length) rememberResourceLibraries(copy, resources);
  return copy;
}
// Fork an author document without sharing its save slot or world-scoped player data.
// Entity ids stay stable so wires, prefab overrides and script references still resolve.
export function forkZone(source: Zone, name = source.name): Zone {
  const copy = instance(source);
  copy.id = uid();
  copy.name = name;
  for (const node of copy.entities) {
    if (node.transfer?.zone === source.id) node.transfer.zone = copy.id;
  }
  for (const target of Object.values(copy.transitions)) {
    if (target.zone === source.id) target.zone = copy.id;
  }
  return copy;
}

type Packed = Partial<Entity> & Pick<Entity, 'id'>;
export function encode(zone: Zone) {
  syncLandmarks(zone);
  const { terrain, entities, ...data } = zone;
  const json = JSON.stringify({
    version: 1,
    prefabFormat: 2,
    grid: terrain.grid,
    ...data,
    // Persist the resolved entity plus explicit metadata. Inheritance is never inferred
    // from a comparison against the current prefab source.
    entities,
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
      terrain.resources as Uint16Array<ArrayBuffer>,
      terrain.covers as Uint16Array<ArrayBuffer>,
      terrain.effects as Uint16Array<ArrayBuffer>,
    ],
    { type: 'application/octet-stream' },
  );
}
export async function decode(blob: Blob): Promise<Zone> {
  const prefix = new DataView(await blob.slice(0, 8).arrayBuffer());
  if (prefix.getUint32(0) !== 0x494e4b46) throw Error('Not an Inkforge zone');
  const offset = 8 + prefix.getUint32(4, true);
  if (offset > blob.size) throw Error('Incomplete header');
  const { version, prefabFormat, grid, entities, ...data } = JSON.parse(
    await blob.slice(8, offset).text(),
  );
  if (version !== 1) throw Error('Unsupported zone version ' + version);
  const terrain = new Terrain(grid);
  const hEnd = offset + terrain.heights.byteLength;
  const mEnd = hEnd + terrain.materials.byteLength;
  const rEnd = mEnd + terrain.resources.byteLength;
  const cEnd = rEnd + terrain.covers.byteLength;
  const eEnd = cEnd + terrain.effects.byteLength;
  if (eEnd !== blob.size) throw Error('Incorrect terrain length');
  terrain.heights.set(new Float32Array(await blob.slice(offset, hEnd).arrayBuffer()));
  terrain.materials.set(new Uint16Array(await blob.slice(hEnd, mEnd).arrayBuffer()));
  terrain.resources.set(new Uint16Array(await blob.slice(mEnd, rEnd).arrayBuffer()));
  terrain.covers.set(new Uint16Array(await blob.slice(rEnd, cEnd).arrayBuffer()));
  terrain.effects.set(new Uint16Array(await blob.slice(cEnd, eEnd).arrayBuffer()));
  const count = data.library?.surfaces?.length ?? 0;
  const validOverlay = (buf: Uint16Array) => buf.every((v) => v === 0 || v - 1 < count);
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(data.id) ||
    !data.id ||
    !data.spawns?.start ||
    !terrain.inside(data.spawns.start.x, data.spawns.start.z) ||
    !data.environment ||
    !Number.isFinite(data.environment.distance) ||
    data.environment.distance <= 0 ||
    !count ||
    !terrain.heights.every(Number.isFinite) ||
    !terrain.materials.every((id) => id === HOLE || id < count) ||
    !validOverlay(terrain.resources) ||
    !validOverlay(terrain.covers) ||
    !validOverlay(terrain.effects)
  )
    throw Error('Invalid zone resources');
  const expanded = entities.map((e: Packed) => {
    if (!e.prefab) return e;
    const prefab = data.prefabs?.[e.prefab] as Prefab | undefined;
    const base = prefab?.nodes.find((n: Entity) => n.id === e.template);
    if (!base) return e;
    if (prefabFormat === 2 || Object.hasOwn(e, 'prefabOverrides')) return e;
    // Legacy compact delta: reconstruct and translate its explicit stored differences
    // into the new explicit override list once.
    const node = { ...structuredClone(base), ...e } as Record<string, unknown>;
    for (const k in node) if (node[k] === null) delete node[k];
    const root = e.template === prefab!.nodes[0]?.id;
    node.prefabOverrides = diffEntityOverrides(base, node as unknown as Entity, root);
    return node as unknown as Entity;
  });
  if (data.resourceRefs !== undefined) {
    if (!Array.isArray(data.resourceRefs) || data.resourceRefs.length > 512) {
      throw Error('Invalid zone resource references');
    }
    data.resourceRefs = data.resourceRefs.map((ref: Ref) => reference(ref));
  }
  validateRespawn(data.respawn);
  await validateLocalResources(data);
  if (data.ai !== undefined) parseAiDefinitions(data.ai, 'zone.ai');
  expanded.forEach((entity: Entity, index: number) => {
    validateAiEntityFields(entity, `zone.entities[${index}]`);
    // Projected client documents carry their root list in the signed-in manifest.
    validatePrefabPin(
      entity,
      data.resourceRefs ??
        [entity.prefabRef, entity.meshRef, entity.materialRef].filter((r): r is Ref => !!r),
    );
    validatePrefabOverrides(entity, `zone.entities[${index}]`);
    if (entity.representationRef !== undefined) entity.representationRef = reference(entity.representationRef);
    if (entity.representation !== undefined) {
      validateModelRepresentation(entity.representation, `zone.entities[${index}].representation`);
    }
  });
  for (const [id, prefab] of Object.entries(data.prefabs ?? {})) {
    (prefab as Prefab).nodes.forEach((node, index) => {
      validateAiEntityFields(node, `zone.prefabs.${id}.nodes[${index}]`);
      if (node.representationRef !== undefined) node.representationRef = reference(node.representationRef);
      if (node.representation !== undefined) {
        validateModelRepresentation(
          node.representation,
          `zone.prefabs.${id}.nodes[${index}].representation`,
        );
      }
      if (node.prefabRef || node.prefab || node.template || node.prefabOverrides !== undefined)
        throw Error('Prefab nodes cannot be prefab instances');
    });
  }
  new SceneData(expanded);
  return { ...data, terrain, entities: expanded };
}
