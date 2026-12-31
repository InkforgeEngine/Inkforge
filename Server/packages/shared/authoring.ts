import { validatePocket } from './pocket';
import {
  mergeAiDefinitions,
  parseAiDefinitions,
  validateAiEntityFields,
  validateAiReferences,
} from '../../../src/engine/ai/definitions';
import { librariesFor } from '../../../src/engine/gameplay/library';
import { parseCatalog, validateBindings } from '../../../src/engine/gameplay/catalog';
import type { Settings } from '../../../src/engine/generator';
import { surfaceRole, type Library } from '../../../src/engine/materials';
import { SceneData, type Entity, type Prefab, type Script } from '../../../src/engine/scene';
import {
  Terrain,
  type Grid,
  type Stroke,
  type TerrainLayer,
  terrainLayers,
} from '../../../src/engine/terrain';
import { validateRespawn, syncLandmarks, type Asset, type Environment, type Zone } from '../../../src/engine/world';
import {
  detachPrefabSource,
  prefabSourceFor,
  syncPrefabInstances,
  validatePrefabEntity,
  validatePrefabOverrides,
} from '../../../src/engine/prefab';
import { validatePrefab } from '../../../src/resources/project';
import { validatePrefabPin } from '../../../src/engine/prefab';
import { reference, sha256, type Ref } from '../../../src/resources/catalog';
import { check, type WorldStatus } from './protocol';
import type { WorldPermissionSet, WorldSpaceConfig } from './permissions';

export type WorldMaintenance = {
  state: WorldStatus;
  revision: number;
  authoredHash?: string;
  endsAt?: number;
  reason?: string;
  actor?: string;
  updatedAt: number;
};

export type WorldSummary = {
  id: string;
  name: string;
  node: string;
  state: WorldStatus;
  revision: number;
  authoredHash?: string;
  endsAt?: number;
  reason?: string;
  players: number;
  editors: number;
  dirty: boolean;
  permissions: WorldPermissionSet;
  space?: Pick<
    WorldSpaceConfig,
    'owner' | 'collaborators' | 'allowTerrain' | 'allowScripts' | 'limits' | 'bounds'
  >;
};

export type MaintenanceRequest =
  | { op: 'schedule'; delaySeconds: number; reason?: string }
  | { op: 'cancel' }
  | { op: 'enter'; reason?: string }
  | { op: 'restart' }
  | { op: 'online' };

export type TerrainCellPatch = {
  heights: [number, number][];
  layers: Partial<Record<TerrainLayer, [number, number][]>>;
};

export type AuthorDelta =
  | {
      kind: 'entities';
      /** Atomic revision changes include the roots required by the new instance set. */
      refs?: Ref[];
      /** Entities added or updated (full Entity objects). */
      upsert?: Entity[];
      /** Entity IDs removed. */
      remove?: string[];
    }
  | {
      kind: 'terrainStroke';
      patch: TerrainCellPatch;
    }
  | {
      kind: 'terrainReplace';
      grid: Grid;
      /** SHA-256 of raw concatenated binary terrain buffers uploaded via /author/resource. */
      blobHash: string;
      generator?: Settings;
      environment?: Environment;
    }
  | {
      kind: 'field';
      field: 'rpg' | 'ai' | 'name' | 'environment' | 'generator' | 'camera' | 'libraryRefs' | 'respawn';
      value:
        | Zone['name']
        | Zone['environment']
        | Zone['generator']
        | Zone['respawn']
        | Zone['camera']
        | Zone['libraryRefs']
        | Zone['ai'];
    }
  | {
      /** Exact reusable resource roots pinned by this environment. */
      kind: 'resourceRefs';
      refs: Ref[];
    }
  | {
      kind: 'prefabs';
      upsert?: Record<string, Prefab>;
      remove?: string[];
    }
  | {
      kind: 'scripts';
      upsert?: Record<string, Script>;
      remove?: string[];
    }
  | {
      kind: 'assets';
      upsert?: Record<string, Asset>;
      remove?: string[];
    }
  | {
      kind: 'library';
      surfaces: Library['surfaces'];
      /** Map of image key -> sha256 blob hash (resolved from content-addressed store). */
      imageHashes: Record<string, string>;
      palette?: Library['palette'];
      imports?: Record<string, Ref>;
    }
  | {
      kind: 'transitions';
      transitions: Zone['transitions'];
    };

export type AuthorClientMessage =
  | { op: 'apply'; clientSeq: number; baseRevision: number; delta: AuthorDelta }
  | { op: 'save' }
  | { op: 'discard' | 'revert'; baseRevision: number }
  | { op: 'ping' };

export type AuthorEditorInfo = {
  account: string;
  since: number;
};

export type AuthorServerMessage =
  | {
      op: 'welcome';
      zone: string;
      account: string;
      access: string;
      state: WorldStatus;
      revision: number;
      savedRevision: number;
      authoredHash: string;
      dirty: boolean;
      endsAt?: number;
      reason?: string;
      permissions: WorldPermissionSet;
      space?: WorldSpaceConfig;
      editors: AuthorEditorInfo[];
    }
  | {
      op: 'delta';
      revision: number;
      actor: string;
      clientSeq?: number;
      dirty: boolean;
      delta: AuthorDelta;
    }
  | {
      op: 'conflict';
      clientSeq?: number;
      serverRevision: number;
      reason: string;
    }
  | {
      op: 'error';
      clientSeq?: number;
      message: string;
    }
  | {
      op: 'saved';
      revision: number;
      authoredHash: string;
      dirty: boolean;
      actor: string;
    }
  | {
      op: 'lifecycle';
      state: WorldStatus;
      revision: number;
      endsAt?: number;
      reason?: string;
    }
  | {
      op: 'access';
      permissions: WorldPermissionSet;
    }
  | {
      op: 'editors';
      editors: AuthorEditorInfo[];
    }
  | {
      op: 'reverted';
      revision: number;
      savedRevision: number;
      authoredHash: string;
      dirty: boolean;
      actor: string;
    }
  | {
      op: 'discarded';
      revision: number;
      savedRevision: number;
      authoredHash: string;
      dirty: false;
      actor: string;
    };

export function extractStrokePatch(stroke: Stroke, revert = false): TerrainCellPatch {
  const idx = revert ? 0 : 1;
  const heights: [number, number][] = [];
  for (const [k, pair] of stroke.changes) heights.push([k, pair[idx]]);
  const layers: Partial<Record<TerrainLayer, [number, number][]>> = {};
  for (const [layer, map] of stroke.layerChanges) {
    if (!map.size) continue;
    const entries: [number, number][] = [];
    for (const [k, pair] of map) entries.push([k, pair[idx]]);
    layers[layer] = entries;
  }
  return { heights, layers };
}

export function applyTerrainPatch(terrain: Terrain, patch: TerrainCellPatch) {
  for (const [index, value] of patch.heights) {
    check(
      Number.isInteger(index) && index >= 0 && index < terrain.heights.length && Number.isFinite(value),
      'Invalid terrain height edit',
    );
    terrain.write(false, index, value);
  }
  for (const layer of terrainLayers) {
    const entries = patch.layers[layer];
    if (!entries) continue;
    const buf = terrain.layerBuffer(layer);
    for (const [index, raw] of entries) {
      check(
        Number.isInteger(index) &&
          index >= 0 &&
          index < buf.length &&
          Number.isInteger(raw) &&
          raw >= 0 &&
          raw <= 65535,
        'Invalid terrain layer edit',
      );
      terrain.writeLayerRaw(layer, index, raw);
    }
  }
}

export function packTerrainBuffers(terrain: Terrain): Uint8Array<ArrayBuffer> {
  const total =
    terrain.heights.byteLength +
    terrain.materials.byteLength +
    terrain.resources.byteLength +
    terrain.covers.byteLength +
    terrain.effects.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const view of [
    terrain.heights,
    terrain.materials,
    terrain.resources,
    terrain.covers,
    terrain.effects,
  ]) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    out.set(bytes, off);
    off += bytes.byteLength;
  }
  return out;
}

export function unpackTerrainBuffers(grid: Grid, bytes: Uint8Array): Terrain {
  const terrain = new Terrain(grid);
  const hEnd = terrain.heights.byteLength;
  const mEnd = hEnd + terrain.materials.byteLength;
  const rEnd = mEnd + terrain.resources.byteLength;
  const cEnd = rEnd + terrain.covers.byteLength;
  const eEnd = cEnd + terrain.effects.byteLength;
  check(bytes.byteLength === eEnd, 'Terrain blob length mismatch');
  const slice = (start: number, end: number) => bytes.slice(start, end).buffer;
  terrain.heights.set(new Float32Array(slice(0, hEnd)));
  terrain.materials.set(new Uint16Array(slice(hEnd, mEnd)));
  terrain.resources.set(new Uint16Array(slice(mEnd, rEnd)));
  terrain.covers.set(new Uint16Array(slice(rEnd, cEnd)));
  terrain.effects.set(new Uint16Array(slice(cEnd, eEnd)));
  return terrain;
}

function setsOverlap<T>(a: Iterable<T>, b: Set<T>): boolean {
  for (const v of a) if (b.has(v)) return true;
  return false;
}

function deltaEntityKeys(d: Extract<AuthorDelta, { kind: 'entities' }>): Set<string> {
  const out = new Set<string>();
  for (const id of d.remove ?? []) out.add(id);
  for (const e of d.upsert ?? []) out.add(e.id);
  return out;
}

/** Deterministic conflict check between two deltas against the same base revision. */
export function deltasConflict(a: AuthorDelta, b: AuthorDelta): boolean {
  if (a.kind === 'terrainReplace' || b.kind === 'terrainReplace') {
    return (
      a.kind === 'terrainReplace' ||
      a.kind === 'terrainStroke' ||
      b.kind === 'terrainReplace' ||
      b.kind === 'terrainStroke'
    );
  }
  const changesRefs = (d: AuthorDelta) => d.kind === 'resourceRefs' ||
    (d.kind === 'entities' && d.refs !== undefined);
  if (changesRefs(a) && changesRefs(b)) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'terrainStroke': {
      const bb = b as typeof a;
      if (a.patch.heights.length && bb.patch.heights.length) {
        const set = new Set(a.patch.heights.map(([i]) => i));
        if (bb.patch.heights.some(([i]) => set.has(i))) return true;
      }
      for (const layer of terrainLayers) {
        const la = a.patch.layers[layer];
        const lb = bb.patch.layers[layer];
        if (!la?.length || !lb?.length) continue;
        const set = new Set(la.map(([i]) => i));
        if (lb.some(([i]) => set.has(i))) return true;
      }
      return false;
    }
    case 'entities': {
      const bb = b as typeof a;
      if (setsOverlap(deltaEntityKeys(a), deltaEntityKeys(bb))) return true;
      const spawnsA = new Set((a.upsert ?? []).filter((e) => e.spawn).map((e) => e.spawn!.trim()));
      const spawnsB = (bb.upsert ?? []).filter((e) => e.spawn).map((e) => e.spawn!.trim());
      if (spawnsB.some((s) => spawnsA.has(s))) return true;
      const transfersA = new Set(
        (a.upsert ?? []).filter((e) => e.transfer).map((e) => e.transfer!.key.trim()),
      );
      const transfersB = (bb.upsert ?? []).filter((e) => e.transfer).map((e) => e.transfer!.key.trim());
      return transfersB.some((t) => transfersA.has(t));
    }
    case 'field':
      return a.field === (b as typeof a).field;
    case 'prefabs':
    case 'scripts':
    case 'assets': {
      const bb = b as typeof a;
      const ka = new Set([...Object.keys(a.upsert ?? {}), ...(a.remove ?? [])]);
      const kb = [...Object.keys(bb.upsert ?? {}), ...(bb.remove ?? [])];
      return kb.some((k) => ka.has(k));
    }
    case 'library':
    case 'transitions':
    case 'resourceRefs':
      return true;
  }
}

export type ApplyDeltaOptions = {
  permissions: WorldPermissionSet;
  account: string;
  space?: WorldSpaceConfig;
  resolveBlob?: (hash: string) => Promise<Uint8Array<ArrayBuffer> | undefined>;
};

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return String(typeof value === 'string' ? JSON.stringify(value) : value);
  }
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, item]) => item !== undefined,
  );
  entries.sort(([a], [b]) => a.localeCompare(b));
  return '{' + entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',') + '}';
}

function aiConfigurationChanged(previous: unknown, next: unknown): boolean {
  return stableJson(previous) !== stableJson(next);
}

function enforceSpaceLimits(zone: Zone, scene: SceneData, space: WorldSpaceConfig) {
  const { limits, bounds } = space;
  let scripts = 0;
  for (const e of scene.nodes.values()) {
    scripts += e.scripts.length;
    const p = scene.position(e.id);
    const scale = scene.world.get(e.id)!.getMaxScaleOnAxis();
    check(scale > 0 && scale <= limits.scale, `Entity "${e.name}" exceeds space scale limit`);
    if (bounds && e.spawn === undefined) {
      const radius = Math.max(e.collider ?? 0, e.trigger ?? 0) * scale;
      for (const k of ['x', 'y', 'z'] as const) {
        check(
          p[k] - radius >= bounds.min[k] && p[k] + radius <= bounds.max[k],
          `Entity "${e.name}" is outside space bounds`,
        );
      }
    }
    if (e.mesh && space.prefabs && !zone.assets[e.mesh]) {
      throw Error(`Unknown mesh "${e.mesh}"`);
    }
  }
  check(scene.nodes.size <= limits.entities, `Space entity quota exceeded (${limits.entities})`);
  check(scripts <= limits.scripts, `Space script quota exceeded (${limits.scripts})`);
}

function validateAuthoringAiReferences(zone: Zone, patch: Partial<Zone> = {}) {
  const attached = librariesFor(zone);
  // Cross-library references are resolved when the effective content scope is assembled.
  if (zone.libraryRefs?.length && !attached?.length) return;
  const localAi = 'ai' in patch ? patch.ai : zone.ai;
  let defs = localAi === undefined ? undefined : parseAiDefinitions(localAi, 'zone.ai');
  for (const lib of attached ?? []) defs = mergeAiDefinitions(defs, lib.ai);
  const entities = patch.entities ?? zone.entities;
  const prefabs = patch.prefabs ?? zone.prefabs;
  validateAiReferences(defs, {
    entities: entities.map((entity) => ({
      label: entity.id || entity.name,
      ai: entity.ai,
      affordances: entity.affordances,
      affordanceProfile: entity.affordanceProfile,
    })),
    prefabs: Object.fromEntries(
      Object.entries(prefabs).map(([id, prefab]) => [
        id,
        {
          nodes: prefab.nodes.map((node) => ({
            label: node.id || node.name,
            ai: node.ai,
            affordances: node.affordances,
            affordanceProfile: node.affordanceProfile,
          })),
        },
      ]),
    ),
  });
}

function validateLandmarks(zone: Zone, scene: SceneData, prevEntities: Entity[]) {
  const spawns = new Set<string>();
  const transfers = new Set<string>();
  for (const e of scene.nodes.values()) {
    if (e.spawn !== undefined) {
      const key = e.spawn.trim();
      check(key.length > 0, 'Spawn name cannot be empty');
      check(!spawns.has(key), 'Duplicate spawn name: ' + key);
      spawns.add(key);
      const p = scene.position(e.id);
      check(zone.terrain.inside(p.x, p.z), 'Spawn must stay inside terrain bounds');
    }
    if (e.transfer !== undefined) {
      const key = e.transfer.key.trim();
      check(key.length > 0, 'Transfer key cannot be empty');
      check(!transfers.has(key), 'Duplicate transfer key: ' + key);
      transfers.add(key);
    }
  }
  if (prevEntities.some((e) => e.spawn === 'start') && !spawns.has('start')) {
    throw Error("Cannot remove the 'start' spawn");
  }
}

export async function applyAuthorDelta(
  zone: Zone,
  scene: SceneData,
  delta: AuthorDelta,
  options: ApplyDeltaOptions,
): Promise<{ zone: Zone; scene: SceneData }> {
  const { permissions: perms, space, resolveBlob } = options;
  if (space?.pocket) {
    check(
      delta.kind === 'entities' ||
        delta.kind === 'resourceRefs' ||
        delta.kind === 'terrainStroke' ||
        (delta.kind === 'field' && ['camera', 'environment'].includes(delta.field)),
      'Operation disabled by pocket policy',
    );
    if (delta.kind === 'entities' && !space.pocket.allowGeometry)
      for (const e of delta.upsert ?? []) check(!e.dungeon, 'Geometry disabled');
  }
  const unrestricted = perms['scripts.server'];

  switch (delta.kind) {
    case 'entities': {
      check(perms.edit, 'Missing world edit permission');
      if (delta.refs !== undefined) {
        // Apply the ordinary resource permission and validation path, including pocket policy.
        const changed = await applyAuthorDelta(zone, scene, { kind: 'resourceRefs', refs: delta.refs }, options);
        zone = changed.zone;
      }
      const prevEntities = zone.entities;
      const removeSet = new Set(delta.remove ?? []);
      const upsertMap = new Map((delta.upsert ?? []).map((e) => [e.id, structuredClone(e)]));
      for (const e of upsertMap.values()) {
        validateAiEntityFields(e, `entities.${e.id}`);
        validatePrefabPin(e, zone.resourceRefs);
        validatePrefabOverrides(e, `entities.${e.id}`);
        if (e.prefab !== undefined || e.template !== undefined) {
          const source = e.prefab ? prefabSourceFor(zone, e.prefab, e.prefabRef) : undefined;
          const pinnedResourcePrefab = e.prefab
            ? zone.resourceRefs?.some((ref) => ref.id === e.prefab)
            : false;
          if (source) {
            validatePrefabEntity(zone, e, `entities.${e.id}`);
          } else if (zone.libraryRefs?.length || pinnedResourcePrefab) {
            // The authoring room can carry instances of shared-library prefabs before the
            // library bundle is hydrated; structural validation plus prepare-time resolution
            // reject bad references once the effective content is assembled.
            check(
              typeof e.prefab === 'string' && !!e.prefab && typeof e.template === 'string' && !!e.template,
              `Invalid prefab reference for entities.${e.id}`,
            );
          } else {
            throw Error(`Unknown prefab source ${e.prefab}`);
          }
        }
      }
      const previousEntities = new Map(prevEntities.map((e) => [e.id, e]));
      const protectedOverrideChanged = (prev: Entity | undefined, next: Entity | undefined) => {
        const filter = (e: Entity | undefined) =>
          (e?.prefabOverrides ?? []).filter((o) => o.path[0] === 'ai' || o.path[0] === 'spawner');
        return stableJson(filter(prev)) !== stableJson(filter(next));
      };
      const previousById = previousEntities;
      if (
        [...upsertMap.values()].some(
          (e) =>
            aiConfigurationChanged(previousById.get(e.id)?.ai, e.ai) ||
            stableJson(previousById.get(e.id)?.spawner ?? null) !== stableJson(e.spawner ?? null) ||
            protectedOverrideChanged(previousById.get(e.id), e),
        )
      ) {
        check(
          perms.scripts && unrestricted && !space,
          'Requires script and server script editing on a world',
        );
      }

      if (space && !unrestricted) {
        // Space editors can only reference approved scripts or restricted scripts.
        for (const e of upsertMap.values()) {
          for (const a of e.scripts) {
            const sc = zone.scripts[a.script];
            check(sc, 'Unknown script: ' + a.script);
            check(
              sc.audience !== 'server' && sc.profile === 'restricted',
              'Space authors may only attach restricted client scripts',
            );
          }
        }
      }

      // Apply removals and upserts in deterministic order, preserving unaffected entities.
      const next: Entity[] = [];
      for (const e of prevEntities) {
        if (removeSet.has(e.id)) continue;
        const replacement = upsertMap.get(e.id);
        if (replacement) {
          upsertMap.delete(e.id);
          next.push(replacement);
        } else {
          // Prune wires pointing to removed entities.
          const wires = e.wires.filter((w) => !removeSet.has(w.target));
          next.push(wires.length === e.wires.length ? e : { ...e, wires });
        }
      }
      for (const added of upsertMap.values()) next.push(added);
      if (delta.refs !== undefined) for (const entity of next) validatePrefabPin(entity, zone.resourceRefs);

      // Validate through developer author mode for structure + SceneData integrity.
      if (space?.pocket) check(next.length <= space.limits.entities, 'Pocket entity quota exceeded');
      const nextScene = new SceneData(next);
      validateLandmarks(zone, nextScene, prevEntities);
      if (space) {
        enforceSpaceLimits(zone, nextScene, space);
        if (space.pocket) validatePocket({ ...zone, entities: next }, space, nextScene);
      }

      const synced = { entities: next, spawns: zone.spawns, transitions: zone.transitions };
      syncLandmarks(synced, nextScene, prevEntities);
      validateAuthoringAiReferences(zone, { entities: next });
      return {
        zone: { ...zone, entities: next, spawns: synced.spawns, transitions: synced.transitions },
        scene: nextScene,
      };
    }

    case 'terrainStroke': {
      check(perms.edit, 'Missing world edit permission');
      check(!space || space.allowTerrain !== false, 'Terrain editing is disabled for this space');
      const terrain = zone.terrain.clone();
      applyTerrainPatch(terrain, delta.patch);
      if (space?.pocket) {
        check(
          !terrain.grid.empty &&
            terrain.materials.every((i) => i < zone.library.surfaces.length || i === 65535) &&
            [terrain.covers, terrain.resources, terrain.effects].every((b) =>
              b.every((i) => i <= zone.library.surfaces.length),
            ),
          'Invalid material',
        );
        validatePocket({ ...zone, terrain }, space, scene);
      }
      return { zone: { ...zone, terrain }, scene };
    }

    case 'terrainReplace': {
      check(perms.edit, 'Missing world edit permission');
      check(!space || space.allowTerrain !== false, 'Terrain editing is disabled for this space');
      check(resolveBlob, 'Blob resolver required for terrainReplace');
      const raw = await resolveBlob(delta.blobHash);
      check(raw, 'Missing terrain blob ' + delta.blobHash);
      check((await sha256(new Blob([raw]))) === delta.blobHash, 'Terrain blob hash mismatch');
      const terrain = unpackTerrainBuffers(delta.grid, raw);
      check(terrain.heights.every(Number.isFinite), 'Invalid terrain heights');
      const nextZone: Zone = {
        ...zone,
        terrain,
        ...(delta.generator ? { generator: delta.generator } : {}),
        ...(delta.environment ? { environment: delta.environment } : {}),
      };
      check(
        !nextZone.spawns.start || terrain.inside(nextZone.spawns.start.x, nextZone.spawns.start.z),
        'Start spawn must remain inside terrain bounds',
      );
      return { zone: nextZone, scene };
    }

    case 'field': {
      check(perms.edit, 'Missing world edit permission');
      if (space?.pocket) validatePocket({ ...zone, [delta.field]: delta.value }, space, scene);
      if (delta.field === 'rpg') {
        check(
          perms.scripts && unrestricted && !space,
          'Requires script and server script editing on a world',
        );
        check(typeof delta.value === 'string');
        validateBindings(parseCatalog(delta.value as string), zone);
        return { zone: { ...zone, rpg: delta.value as string }, scene };
      }
      if (delta.field === 'ai') {
        check(
          perms.scripts && unrestricted && !space,
          'Requires script and server script editing on a world',
        );
        const nextAi = delta.value as Zone['ai'];
        if (nextAi !== undefined) parseAiDefinitions(nextAi, 'ai');
        validateAuthoringAiReferences(zone, { ai: nextAi });
        return { zone: { ...zone, ai: nextAi === undefined ? undefined : structuredClone(nextAi) }, scene };
      }
      if (delta.field === 'name') {
        check(
          typeof delta.value === 'string' && delta.value.trim().length > 0 && delta.value.length <= 128,
        );
        return { zone: { ...zone, name: delta.value.trim() }, scene };
      }
      if (delta.field === 'environment') {
        const env = delta.value as Environment;
        check(env && Number.isFinite(env.distance) && env.distance > 0, 'Invalid environment');
        return { zone: { ...zone, environment: structuredClone(env) }, scene };
      }
      if (delta.field === 'respawn') {
        validateRespawn(delta.value);
        return { zone: { ...zone, respawn: structuredClone(delta.value) }, scene };
      }
      if (delta.field === 'generator') {
        return { zone: { ...zone, generator: structuredClone(delta.value as Settings) }, scene };
      }
      if (delta.field === 'libraryRefs') {
        check(
          Array.isArray(delta.value) &&
            delta.value.length <= 64 &&
            delta.value.every((r) => typeof r === 'string' && r.length > 0 && r.length <= 256),
          'Invalid libraryRefs',
        );
        return { zone: { ...zone, libraryRefs: [...new Set(delta.value as string[])] }, scene };
      }
      return { zone: { ...zone, camera: structuredClone(delta.value as Zone['camera']) }, scene };
    }

    case 'prefabs': {
      check(perms.edit, 'Missing world edit permission');
      const next = { ...zone.prefabs };
      let runtimeChanged = false;
      for (const k of delta.remove ?? []) delete next[k];
      for (const [k, p] of Object.entries(delta.upsert ?? {})) {
        check(p && typeof p.name === 'string' && Array.isArray(p.nodes) && p.nodes.length > 0);
        validatePrefab(p);
        const previousNodes = new Map((zone.prefabs[k]?.nodes ?? []).map((node) => [node.id, node]));
        const nextIds = new Set(p.nodes.map((node) => node.id));
        if (
          [...previousNodes.values()].some(
            (node) => (node.ai !== undefined || node.spawner !== undefined) && !nextIds.has(node.id),
          ) ||
          p.nodes.some((node) =>
            aiConfigurationChanged(previousNodes.get(node.id)?.ai, node.ai) ||
            stableJson(previousNodes.get(node.id)?.spawner ?? null) !== stableJson(node.spawner ?? null),
          )
        ) {
          runtimeChanged = true;
        }
        next[k] = structuredClone(p);
      }
      if (runtimeChanged) {
        check(
          perms.scripts && unrestricted && !space,
          'Requires script and server script editing on a world',
        );
      }
      let working: Zone = { ...zone, prefabs: next };
      for (const k of delta.remove ?? []) {
        const detached = detachPrefabSource(working, k);
        if (detached.changed) working = { ...working, entities: detached.entities };
      }
      for (const [k, p] of Object.entries(delta.upsert ?? {})) {
        const synced = syncPrefabInstances(working, k, next[k] ?? p);
        if (synced.changed) working = { ...working, entities: synced.entities };
      }
      const nextScene = new SceneData(working.entities);
      working.entities.forEach((e, index) => {
        validateAiEntityFields(e, `entities.${index}`);
        validatePrefabPin(e, zone.resourceRefs);
        validatePrefabOverrides(e, `entities.${e.id}`);
      });
      validateAuthoringAiReferences(zone, { prefabs: working.prefabs, entities: working.entities });
      return { zone: working, scene: nextScene };
    }

    case 'resourceRefs': {
      check(perms.edit, 'Missing world edit permission');
      check(Array.isArray(delta.refs) && delta.refs.length <= 512, 'Invalid resourceRefs');
      const refs: Ref[] = [];
      const seen = new Set<string>();
      for (const raw of delta.refs) {
        const ref = reference(raw);
        const key = `${ref.id}@${ref.revision}`;
        if (seen.has(key)) continue;
        seen.add(key);
        refs.push(ref);
      }
      return {
        zone: { ...zone, ...(refs.length ? { resourceRefs: refs } : { resourceRefs: undefined }) },
        scene,
      };
    }

    case 'scripts': {
      check(perms.scripts, 'Missing script editing permission');
      check(!space || space.allowScripts !== false, 'Script editing is disabled for this space');
      const next = { ...zone.scripts };
      for (const k of delta.remove ?? []) {
        const existing = next[k];
        if ((existing?.audience === 'server' || existing?.audience === 'shared') && !unrestricted) {
          throw Error('Requires world.scripts.server to remove server/shared script ' + k);
        }
        delete next[k];
      }
      for (const [k, raw] of Object.entries(delta.upsert ?? {})) {
        check(typeof raw.source === 'string' && raw.defaults && typeof raw.defaults === 'object');
        if (raw.propertyDescriptions !== undefined) {
          check(
            raw.propertyDescriptions &&
              typeof raw.propertyDescriptions === 'object' &&
              !Array.isArray(raw.propertyDescriptions),
            'Invalid script propertyDescriptions',
          );
          for (const desc of Object.values(raw.propertyDescriptions)) {
            check(typeof desc === 'string', 'Invalid script property description');
          }
        }
        if (raw.kind !== undefined) {
          check(['behaviour', 'init', 'main', 'module'].includes(raw.kind), 'Invalid script kind');
        }
        if (raw.audience !== undefined) {
          check(['client', 'server', 'shared'].includes(raw.audience), 'Invalid script audience');
        }
        const script: Script = structuredClone(raw);
        const touchesServer = (s?: Script) => s?.audience === 'server' || s?.audience === 'shared';
        if (touchesServer(script) || touchesServer(next[k])) {
          check(unrestricted, 'Requires world.scripts.server for server/shared scripts');
        }
        if (space && !unrestricted) {
          // Force restricted client profile for player-owned space scripts.
          script.audience = 'client';
          script.profile = 'restricted';
        }
        next[k] = script;
      }
      return { zone: { ...zone, scripts: next }, scene };
    }

    case 'assets': {
      check(perms.resources, 'Missing resource management permission');
      const next = { ...zone.assets };
      for (const k of delta.remove ?? []) delete next[k];
      for (const [k, a] of Object.entries(delta.upsert ?? {})) {
        check(a && typeof a.kind === 'string' && typeof a.source === 'string');
        next[k] = structuredClone(a);
      }
      return { zone: { ...zone, assets: next }, scene };
    }

    case 'library': {
      check(perms.resources, 'Missing resource management permission');
      check(Array.isArray(delta.surfaces) && delta.surfaces.length > 0 && delta.surfaces.length < 65535);
      for (const s of delta.surfaces) surfaceRole(s);
      const images: Record<string, string> = {};
      for (const [key, hash] of Object.entries(delta.imageHashes)) {
        if (resolveBlob) {
          const raw = await resolveBlob(hash);
          check(raw, 'Missing image blob ' + hash);
          check((await sha256(new Blob([raw]))) === hash, 'Image blob hash mismatch');
          const text = new TextDecoder().decode(raw);
          images[key] = text;
        } else {
          check(Object.hasOwn(zone.library.images, key), 'Missing local image ' + key);
          images[key] = zone.library.images[key];
        }
      }
      return {
        zone: {
          ...zone,
          library: {
            surfaces: structuredClone(delta.surfaces),
            images,
            ...(delta.palette !== undefined
              ? { palette: structuredClone(delta.palette) }
              : zone.library.palette !== undefined
                ? { palette: structuredClone(zone.library.palette) }
                : {}),
          },
          ...(delta.imports ? { imports: structuredClone(delta.imports) } : {}),
        },
        scene,
      };
    }

    case 'transitions': {
      check(perms.edit, 'Missing world edit permission');
      check(delta.transitions && typeof delta.transitions === 'object');
      return { zone: { ...zone, transitions: structuredClone(delta.transitions) }, scene };
    }
  }
}

export function extractLibraryImageKeys(library: Library): string[] {
  return Object.keys(library.images);
}
