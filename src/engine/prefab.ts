import type { Entity, Prefab, PrefabOverride } from './scene';
import { SceneData, transform as decomposeTransform, uid } from './scene';
import {
  librariesFor,
  resourceLibrariesFor,
  type GameLibrary,
} from './gameplay/library';
import { reference, type Ref } from '../resources/catalog';
import type { Zone } from './world';

export type PrefabSource = {
  id: string;
  prefab: Prefab;
  owner: 'local' | 'library' | 'resource';
  libraryId?: string;
  libraryIndex?: number;
  library?: GameLibrary;
};

const META_KEYS = new Set([
  'id',
  'prefab',
  'prefabRef',
  'template',
  'prefabOverrides',
]);
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_OVERRIDES = 256;
const MAX_PATH = 12;

export function cloneValue<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

export function samePath(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function pathPrefix(prefix: readonly string[], path: readonly string[]) {
  return prefix.length <= path.length && prefix.every((v, i) => v === path[i]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const exactPrefabs = new WeakMap<GameLibrary, Map<string, Prefab>>();

export function validatePrefabPin(entity: Entity, refs: readonly Ref[] = []) {
  for (const key of ['meshRef', 'materialRef'] as const) {
    if (entity[key] === undefined) continue;
    const pin = reference(entity[key]);
    if (
      (key === 'meshRef' ? entity.mesh : entity.solid?.material) !== pin.id ||
      !refs.some(
        (r) =>
          r.id === pin.id &&
          r.revision === pin.revision &&
          (!pin.sha256 || !r.sha256 || r.sha256 === pin.sha256),
      )
    )
      throw Error('Invalid direct resource pin for ' + entity.id);
    entity[key] = pin;
  }
  if (entity.prefabRef !== undefined) {
    const ref = reference(entity.prefabRef);
    if (entity.prefab !== ref.id || !entity.template ||
        !refs.some(r => r.id === ref.id && r.revision === ref.revision &&
          (!ref.sha256 || !r.sha256 || ref.sha256 === r.sha256)))
      throw Error('Invalid exact prefab reference for ' + entity.id);
    entity.prefabRef = ref;
  } else if (entity.prefab && new Set(refs.filter(r => r.id === entity.prefab).map(r => r.revision)).size > 1) {
    throw Error('Ambiguous prefab revision for ' + entity.prefab);
  }
}

export function prefabSourceFor(zone: Zone, prefabId: string, pin?: Ref): PrefabSource | undefined {
  if (pin) {
    if (pin.id !== prefabId) return undefined;
    for (const library of resourceLibrariesFor(zone) ?? []) {
      const prefab = exactPrefabs.get(library)?.get(pin.id + '@' + pin.revision);
      if (prefab) return { id: prefabId, prefab, owner: 'resource', library, libraryId: library.id };
    }
    return undefined;
  }
  if (typeof prefabId !== 'string' || !prefabId) return undefined;
  if (Object.hasOwn(zone.prefabs, prefabId)) {
    const prefab = zone.prefabs[prefabId];
    if (prefab) return { id: prefabId, prefab, owner: 'local' };
  }
  const libs = librariesFor(zone);
  if (libs) {
    for (let i = libs.length - 1; i >= 0; i--) {
      const prefab = libs[i].prefabs?.[prefabId];
      if (prefab) {
        return {
          id: prefabId,
          prefab,
          owner: 'library',
          libraryId: libs[i].id,
          libraryIndex: i,
          library: libs[i],
        };
      }
    }
  }
  const resourceLibs = resourceLibrariesFor(zone) ?? [];
  for (let i = resourceLibs.length - 1; i >= 0; i--) {
    const lib = resourceLibs[i]!;
    const prefab = lib.prefabs?.[prefabId];
    if (prefab) {
      return {
        id: prefabId,
        prefab,
        owner: 'resource',
        libraryId: lib.id,
        library: lib,
      };
    }
  }
  return undefined;
}

export function isPrefabRoot(entity: Entity, prefab: Prefab) {
  return entity.template === prefab.nodes[0]?.id;
}

export function validateOverrideValue(value: unknown, label: string, depth = 0): void {
  if (depth > 8) throw Error('Invalid ' + label);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw Error('Invalid ' + label);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 4096) throw Error('Invalid ' + label);
    for (const item of value) validateOverrideValue(item, label, depth + 1);
    return;
  }
  if (!isPlainObject(value)) throw Error('Invalid ' + label);
  const keys = Object.keys(value);
  if (keys.length > 512) throw Error('Invalid ' + label);
  for (const key of keys) {
    if (BAD_KEYS.has(key) || key.includes('\0')) throw Error('Invalid ' + label);
    validateOverrideValue(value[key], label, depth + 1);
  }
}

export function validateOverridePath(path: readonly string[]): void {
  if (!Array.isArray(path) || path.length === 0 || path.length > MAX_PATH)
    throw Error('Invalid prefab override path');
  for (const part of path) {
    if (
      typeof part !== 'string' ||
      !part ||
      part.length > 128 ||
      part.includes('\0') ||
      BAD_KEYS.has(part)
    )
      throw Error('Invalid prefab override path');
    if (META_KEYS.has(part)) throw Error('Invalid prefab override path');
  }
}

/** Structural validation only; source/resolution validation happens when a zone is applied. */
export function validatePrefabOverrides(entity: Pick<Entity, 'prefabOverrides'>, label = 'entity') {
  const overrides = entity.prefabOverrides;
  if (overrides === undefined) return;
  if (!Array.isArray(overrides) || overrides.length > MAX_OVERRIDES)
    throw Error('Invalid prefab overrides for ' + label);
  for (const entry of overrides) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw Error('Invalid prefab override for ' + label);
    validateOverridePath(entry.path);
    if (entry.remove !== undefined && typeof entry.remove !== 'boolean')
      throw Error('Invalid prefab override for ' + label);
    if (entry.remove) {
      if (entry.value !== undefined) throw Error('Invalid prefab override for ' + label);
    } else {
      if (entry.value === undefined) throw Error('Invalid prefab override for ' + label);
      validateOverrideValue(entry.value, 'prefab override for ' + label);
    }
  }
}

/** Validate an authored instance against its effective source. */
export function validatePrefabEntity(zone: Zone, entity: Entity, label = 'entity') {
  validatePrefabOverrides(entity, label);
  if (!entity.prefab) {
    if (entity.template !== undefined) throw Error('Prefab template without source for ' + label);
    return;
  }
  if (typeof entity.prefab !== 'string' || !entity.prefab)
    throw Error('Invalid prefab source for ' + label);
  const source = prefabSourceFor(zone, entity.prefab, entity.prefabRef);
  if (!source) throw Error('Unknown prefab source ' + entity.prefab);
  if (typeof entity.template !== 'string' || !source.prefab.nodes.some((n) => n.id === entity.template))
    throw Error('Unknown prefab template ' + entity.template);
  const root = entity.template === source.prefab.nodes[0].id;
  for (const entry of entity.prefabOverrides ?? []) {
    validateOverridePath(entry.path);
    if (root && (entry.path[0] === 'transform' || entry.path[0] === 'parent'))
      throw Error('Placement cannot be an authored prefab override');
  }
}

export function overrideKey(path: readonly string[]) {
  return path.map((part) => part.length + ':' + part).join('/');
}

function cloneOverride(o: PrefabOverride): PrefabOverride {
  return o.remove
    ? { path: [...o.path], remove: true }
    : { path: [...o.path], value: cloneValue(o.value) };
}

export function setOverrideEntry(
  overrides: readonly PrefabOverride[],
  path: readonly string[],
  entry: PrefabOverride | undefined,
): PrefabOverride[] {
  const next: PrefabOverride[] = overrides
    .filter((o) => !samePath(o.path, path))
    .map(cloneOverride);
  if (entry) next.push(cloneOverride({ ...entry, path: [...path] }));
  return next;
}

export function clearOverridePath(
  overrides: readonly PrefabOverride[],
  path: readonly string[],
): PrefabOverride[] {
  return overrides
    .filter((o) => !samePath(o.path, path) && !pathPrefix(o.path, path) && !pathPrefix(path, o.path))
    .map(cloneOverride);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => sameValue(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a).filter((k) => a[k] !== undefined);
    const bk = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
  }
  return false;
}

function collectDiff(
  before: unknown,
  after: unknown,
  path: string[],
  out: PrefabOverride[],
) {
  if (sameValue(before, after)) return;
  if (isPlainObject(after) && (isPlainObject(before) || before === undefined)) {
    const beforeObject = isPlainObject(before) ? before : {};
    const keys = new Set([
      ...Object.keys(beforeObject).filter((k) => beforeObject[k] !== undefined),
      ...Object.keys(after).filter((k) => after[k] !== undefined),
    ]);
    if (keys.size === 0) {
      out.push({ path: [...path], value: cloneValue(after) });
      return;
    }
    for (const key of keys) {
      if (BAD_KEYS.has(key)) continue;
      collectDiff(beforeObject[key], after[key], [...path, key], out);
    }
    return;
  }
  if (after === undefined) out.push({ path: [...path], remove: true });
  else out.push({ path: [...path], value: cloneValue(after) });
}

/** Compute changed leaf overrides between two resolved entities. */
export function diffEntityOverrides(
  previous: Entity,
  next: Entity,
  root: boolean,
): PrefabOverride[] {
  const out: PrefabOverride[] = [];
  const ignored = new Set([...META_KEYS, 'build']);
  if (root) {
    ignored.add('transform');
    ignored.add('parent');
  }
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    if (ignored.has(key) || key === 'transform' && root || key === 'parent' && root) continue;
    collectDiff(
      (previous as unknown as Record<string, unknown>)[key],
      (next as unknown as Record<string, unknown>)[key],
      [key],
      out,
    );
  }
  return out;
}

/**
 * Update a prefab instance's explicit override list from an ordinary authored edit.
 * Runtime mutations never call this function.
 */
export function recordEntityOverrides(zone: Zone, previous: Entity, next: Entity): Entity {
  if (!next.prefab || !next.template) return next;
  const source = prefabSourceFor(zone, next.prefab, next.prefabRef);
  if (!source && next.prefabRef) throw Error('Prefab source is unavailable. Retry after loading.');
  if (!source) return next;
  const root = isPrefabRoot(next, source.prefab);
  let overrides = cloneValue(next.prefabOverrides ?? previous.prefabOverrides ?? []);
  const changes = diffEntityOverrides(previous, next, root);
  for (const change of changes) overrides = setOverrideEntry(overrides, change.path, change);
  validatePrefabOverrides({ prefabOverrides: overrides }, next.id);
  return { ...next, prefabOverrides: overrides };
}

function setAtPath(target: Record<string, unknown>, path: readonly string[], entry: PrefabOverride) {
  let obj: Record<string, unknown> = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    const cur = obj[key];
    if (!isPlainObject(cur)) obj[key] = {};
    obj = obj[key] as Record<string, unknown>;
  }
  const last = path[path.length - 1];
  if (entry.remove) delete obj[last];
  else obj[last] = cloneValue(entry.value);
}

export function applyOverrides(node: Entity, overrides: readonly PrefabOverride[]): Entity {
  const out = cloneValue(node);
  const record = out as unknown as Record<string, unknown>;
  for (const entry of overrides) {
    validateOverridePath(entry.path);
    setAtPath(record, entry.path, entry);
  }
  return out;
}

export function mappedParentFor(zone: Zone, entity: Entity, prefab: Prefab): string | undefined {
  if (!entity.template || entity.template === prefab.nodes[0]?.id) return entity.parent;
  const sourceNode = prefab.nodes.find((n) => n.id === entity.template);
  const parentTemplate = sourceNode?.parent;
  if (!parentTemplate) return undefined;
  const samePrefab = zone.entities.filter((e) => e.prefab === entity.prefab && e.prefabRef?.revision === entity.prefabRef?.revision);
  const rootOf = (node: Entity) => {
    let cur = node;
    const seen = new Set<string>();
    while (cur.parent && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = samePrefab.find((e) => e.id === cur.parent);
      if (!parent) break;
      if (rootTemplateOf(prefab) && cur.template === rootTemplateOf(prefab)) break;
      cur = parent;
    }
    return cur.id;
  };
  const root = rootOf(entity);
  const match = samePrefab.find(
    (e) => e.template === parentTemplate && rootOf(e) === root,
  );
  return match?.id;
}

function rootTemplateOf(prefab: Prefab) {
  return prefab.nodes[0]?.id;
}

export function overrideAt(
  entity: Pick<Entity, 'prefabOverrides'>,
  path: readonly string[],
): PrefabOverride | undefined {
  return entity.prefabOverrides?.find((o) => samePath(o.path, path));
}

export function entityPatch(
  previous: Entity,
  next: Entity,
  forceOverrides = false,
): Partial<Entity> | undefined {
  const patch: Partial<Entity> = {};
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    if (key === 'id' || key === 'prefab' || key === 'prefabRef' || key === 'template') continue;
    if (key === 'prefabOverrides' && !forceOverrides) continue;
    const before = (previous as unknown as Record<string, unknown>)[key];
    const after = (next as unknown as Record<string, unknown>)[key];
    if (!sameValue(before, after)) {
      (patch as Record<string, unknown>)[key] = after === undefined ? undefined : cloneValue(after);
    }
  }
  if (forceOverrides)
    patch.prefabOverrides = next.prefabOverrides ? cloneValue(next.prefabOverrides) : [];
  return Object.keys(patch).length ? patch : undefined;
}

export function resolvePrefabNode(
  sourceNode: Entity,
  instance: Pick<Entity, 'id' | 'prefab' | 'prefabRef' | 'template' | 'prefabOverrides' | 'transform' | 'parent'>,
  prefab: Prefab,
  mappedParent: string | undefined,
): Entity {
  const root = instance.template === prefab.nodes[0]?.id;
  const base = cloneValue(sourceNode);
  if (!root) base.parent = mappedParent;
  else {
    base.transform = cloneValue(instance.transform);
    base.parent = instance.parent;
  }
  const resolved = applyOverrides(base, instance.prefabOverrides ?? []);
  if (root) {
    // Placement is instance-owned, never inherited from source.
    resolved.transform = cloneValue(instance.transform);
    resolved.parent = instance.parent;
  }
  resolved.id = instance.id;
  resolved.prefab = instance.prefab;
  if (instance.prefabRef) resolved.prefabRef = instance.prefabRef;
  resolved.template = instance.template;
  if (instance.prefabOverrides !== undefined)
    resolved.prefabOverrides = cloneValue(instance.prefabOverrides);
  return resolved;
}

export function instanceGroups(zone: Zone, prefabId: string, rootTemplate: string | undefined, revision?: string) {
  const members = zone.entities.filter((e) => e.prefab === prefabId && e.template && e.prefabRef?.revision === revision);
  if (!members.length) return [];
  const byId = new Map(members.map((e) => [e.id, e]));
  const assigned = new Map<string, Entity[]>();
  for (const entity of members) {
    let cur = entity;
    const seen = new Set<string>([cur.id]);
    while (cur.parent && byId.has(cur.parent) && !seen.has(cur.parent)) {
      const parent = byId.get(cur.parent)!;
      if (rootTemplate && cur.template === rootTemplate) break;
      cur = parent;
      seen.add(cur.id);
    }
    const key = cur.id;
    let group = assigned.get(key);
    if (!group) {
      group = [];
      assigned.set(key, group);
    }
    group.push(entity);
  }
  return [...assigned.entries()].map(([key, nodes]) => ({ key, nodes }));
}

function actualRoot(group: Entity[]): Entity | undefined {
  const ids = new Set(group.map((e) => e.id));
  return group.find((e) => !e.parent || !ids.has(e.parent)) ?? group[0];
}

export type PrefabSyncDiagnostic = {
  kind: 'detached' | 'removed';
  reason:
    | 'overrides-preserved'
    | 'children-preserved'
    | 'source-node-removed'
    | 'source-deleted'
    | 'source-missing';
  prefabId: string;
  entityId: string;
  template: string;
  name: string;
};

export interface PrefabSyncResult {
  entities: Entity[];
  changed: boolean;
  diagnostics: PrefabSyncDiagnostic[];
}

export function formatPrefabDiagnostics(diagnostics: readonly PrefabSyncDiagnostic[]): string {
  if (!diagnostics.length) return '';
  const detached = diagnostics.filter((d) => d.kind === 'detached');
  const removed = diagnostics.filter((d) => d.kind === 'removed');
  const parts: string[] = [];
  if (detached.length) {
    const reasons = new Set(detached.map((d) => d.reason));
    const detail = reasons.has('source-deleted') || reasons.has('source-missing')
      ? 'source unavailable'
      : reasons.has('children-preserved') && !reasons.has('overrides-preserved')
        ? 'instance children preserved; source node removed'
        : reasons.has('children-preserved')
          ? 'explicit overrides and instance children preserved; source node removed'
          : 'explicit overrides preserved; source node removed';
    parts.push(`${detached.length} detached (${detail})`);
  }
  if (removed.length) parts.push(`${removed.length} removed (source node no longer present)`);
  return 'Prefab update: ' + parts.join(' · ');
}

/**
 * Propagate a source prefab definition to all of its instances, preserving placement
 * and explicit instance overrides. Added/removed nodes and hierarchy changes are applied
 * deterministically; removed nodes carrying authored overrides are detached as standalone
 * entities rather than silently discarding those overrides.
 */
export function syncPrefabInstances(
  zone: Zone,
  prefabId: string,
  prefab: Prefab,
  revision?: string,
): PrefabSyncResult {
  const rootTemplate = prefab.nodes[0]?.id;
  const groups = instanceGroups(zone, prefabId, rootTemplate, revision);
  if (!groups.length) return { entities: zone.entities, changed: false, diagnostics: [] };
  const sourceByTemplate = new Map(prefab.nodes.map((n) => [n.id, n]));
  const original = zone.entities;
  const replace = new Map<string, Entity>();
  const inserted: Entity[] = [];
  const removed = new Set<string>();
  const diagnostics: PrefabSyncDiagnostic[] = [];
  let changed = false;

  for (const group of groups) {
    const oldRoot = actualRoot(group.nodes);
    if (!oldRoot) continue;
    const placement = { transform: cloneValue(oldRoot.transform), parent: oldRoot.parent };
    const oldByTemplate = new Map(group.nodes.map((e) => [e.template!, e]));
    const ids = new Map<string, string>();
    for (const src of prefab.nodes) {
      const old = oldByTemplate.get(src.id);
      ids.set(src.id, old?.id ?? uid());
    }
    const rootSrc = prefab.nodes[0];
    if (rootSrc) {
      const oldRootForRoot = oldByTemplate.get(rootSrc.id) ?? oldRoot;
      ids.set(rootSrc.id, oldRootForRoot.id);
    }

    const built: Entity[] = [];
    for (const src of prefab.nodes) {
      const old = oldByTemplate.get(src.id);
      const isRoot = src.id === rootSrc?.id;
      const instanceOld = old ?? (isRoot ? oldRoot : undefined);
      const mappedParent = src.parent ? ids.get(src.parent) : placement.parent;
      const base = cloneValue(src);
      if (!isRoot) base.parent = mappedParent;
      else {
        base.parent = placement.parent;
        base.transform = cloneValue(placement.transform);
      }
      const overrides = instanceOld?.prefabOverrides
        ? cloneValue(instanceOld.prefabOverrides)
        : [];
      const resolved = applyOverrides(base, overrides);
      if (isRoot) {
        resolved.transform = cloneValue(placement.transform);
        resolved.parent = placement.parent;
      }
      resolved.id = ids.get(src.id)!;
      resolved.prefab = prefabId;
      if (oldRoot.prefabRef) resolved.prefabRef = oldRoot.prefabRef;
      resolved.template = src.id;
      resolved.prefabOverrides = overrides;
      built.push(resolved);
      if (instanceOld) replace.set(instanceOld.id, resolved);
      else inserted.push(resolved);
      if (
        !old ||
        JSON.stringify(old) !== JSON.stringify(resolved)
      )
        changed = true;
    }

    const builtIds = new Set(built.map((e) => e.id));
    const groupIds = new Set(group.nodes.map((e) => e.id));
    const externalChildParents = new Set(
      original
        .filter((e) => e.parent && !groupIds.has(e.id))
        .map((e) => e.parent!),
    );
    const removedCandidates = group.nodes.filter(
      (old) =>
        !(old.template && sourceByTemplate.has(old.template)) && !builtIds.has(old.id),
    );
    const preserve = new Set<string>();
    for (const old of removedCandidates) {
      if ((old.prefabOverrides?.length ?? 0) > 0 || externalChildParents.has(old.id)) {
        preserve.add(old.id);
      }
    }
    // Keep removed ancestors of detached nodes so local transforms retain their world placement.
    for (const id of [...preserve]) {
      let current = group.nodes.find((e) => e.id === id);
      while (current?.parent) {
        const parent = group.nodes.find((e) => e.id === current!.parent);
        if (!parent || (parent.template && sourceByTemplate.has(parent.template))) break;
        if (preserve.has(parent.id)) break;
        preserve.add(parent.id);
        current = parent;
      }
    }
    const willRemove = new Set(
      removedCandidates.filter((old) => !preserve.has(old.id)).map((old) => old.id),
    );
    const detached: Entity[] = [];
    for (const old of group.nodes) {
      if (old.template && sourceByTemplate.has(old.template)) continue;
      if (builtIds.has(old.id)) continue;
      const preserved = preserve.has(old.id);
      if (!preserved) {
        removed.add(old.id);
        diagnostics.push({
          kind: 'removed',
          reason: 'source-node-removed',
          prefabId,
          entityId: old.id,
          template: old.template!,
          name: old.name,
        });
        changed = true;
        continue;
      }
      const detachedNode = cloneValue(old);
      delete detachedNode.prefab;
      delete detachedNode.prefabRef;
      delete detachedNode.template;
      delete detachedNode.prefabOverrides;
      // Attach to the nearest surviving ancestor or the instance placement parent.
      let parent = old.parent;
      while (parent && (willRemove.has(parent) || !original.some((e) => e.id === parent))) {
        const oldParent = group.nodes.find((e) => e.id === parent);
        parent = oldParent?.parent;
      }
      if (!parent || willRemove.has(parent) || removed.has(parent)) parent = placement.parent;
      detachedNode.parent = parent;
      replace.set(old.id, detachedNode);
      detached.push(detachedNode);
      diagnostics.push({
        kind: 'detached',
        reason:
          (old.prefabOverrides?.length ?? 0) > 0 ? 'overrides-preserved' : 'children-preserved',
        prefabId,
        entityId: old.id,
        template: old.template!,
        name: old.name,
      });
      changed = true;
    }
    // Detached nodes are replacements for current IDs, not removals.
    for (const node of detached) removed.delete(node.id);
    for (const node of built) if (node.parent && (removed.has(node.parent) || willRemove.has(node.parent))) node.parent = placement.parent;
  }

  if (!changed) return { entities: original, changed: false, diagnostics: [] };
  const next: Entity[] = [];
  const emitted = new Set<string>();
  for (const entity of original) {
    if (removed.has(entity.id)) continue;
    const replacement = replace.get(entity.id);
    if (replacement) {
      next.push(replacement);
      emitted.add(replacement.id);
    } else {
      next.push(entity);
      emitted.add(entity.id);
    }
  }
  for (const entity of inserted) {
    if (!emitted.has(entity.id)) next.push(entity);
  }
  // Replacements can share an old node ID; handle swapped IDs safely by dropping duplicates.
  const unique = new Map<string, Entity>();
  for (const entity of next) unique.set(entity.id, entity);
  return { entities: [...unique.values()], changed: true, diagnostics };
}

/** Detach any entity whose prefab source no longer resolves. */
export function detachMissingPrefabInstances(zone: Zone): PrefabSyncResult {
  let changed = false;
  const diagnostics: PrefabSyncDiagnostic[] = [];
  const entities = zone.entities.map((entity) => {
    if (!entity.prefab) return entity;
    const source = prefabSourceFor(zone, entity.prefab, entity.prefabRef);
    if (source || entity.prefabRef) return entity;
    changed = true;
    diagnostics.push({
      kind: 'detached',
      reason: 'source-missing',
      prefabId: entity.prefab,
      entityId: entity.id,
      template: entity.template ?? '',
      name: entity.name,
    });
    const next = cloneValue(entity);
    delete next.prefab;
    delete next.prefabRef;
    delete next.template;
    delete next.prefabOverrides;
    return next;
  });
  return changed
    ? { entities, changed: true, diagnostics }
    : { entities: zone.entities, changed: false, diagnostics: [] };
}

export function detachPrefabSource(zone: Zone, prefabId: string): PrefabSyncResult {
  let changed = false;
  const diagnostics: PrefabSyncDiagnostic[] = [];
  const entities = zone.entities.map((entity) => {
    if (entity.prefab !== prefabId) return entity;
    changed = true;
    diagnostics.push({
      kind: 'detached',
      reason: 'source-deleted',
      prefabId,
      entityId: entity.id,
      template: entity.template ?? '',
      name: entity.name,
    });
    const next = cloneValue(entity);
    delete next.prefab;
    delete next.prefabRef;
    delete next.template;
    delete next.prefabOverrides;
    return next;
  });
  return changed
    ? { entities, changed: true, diagnostics }
    : { entities: zone.entities, changed: false, diagnostics: [] };
}

/** Re-resolve every prefab instance in a zone against its current effective source. */
export function syncAllPrefabInstances(zone: Zone): PrefabSyncResult {
  let entities = zone.entities;
  let changed = false;
  const diagnostics: PrefabSyncDiagnostic[] = [];
  const sources = new Map<string, Entity>();
  for (const e of entities) if (e.prefab) sources.set(JSON.stringify([e.prefab, e.prefabRef?.revision]), e);
  const working = { ...zone, entities };
  for (const entity of sources.values()) {
    const id = entity.prefab!;
    const source = prefabSourceFor(working, id, entity.prefabRef);
    if (!source) continue;
    const result = syncPrefabInstances(working, id, source.prefab, entity.prefabRef?.revision);
    if (result.changed) {
      working.entities = result.entities;
      changed = true;
      diagnostics.push(...result.diagnostics);
    }
  }
  const detached = detachMissingPrefabInstances(working);
  if (detached.changed) {
    working.entities = detached.entities;
    changed = true;
    diagnostics.push(...detached.diagnostics);
  }
  return { entities: working.entities, changed, diagnostics };
}

export function duplicateEntityBranch(zone: Zone, rootId: string, offsetX = 1): Entity[] {
  const graph = new SceneData(zone.entities);
  if (!graph.nodes.has(rootId)) throw Error('Unknown entity');
  const branch = graph.branch(rootId);
  const nodes = cloneValue(branch);
  const ids = new Map(nodes.map((node) => [node.id, uid()]));
  const placement = graph.world.get(rootId)!.clone();
  placement.elements[12] += offsetX;
  const parent = branch[0].parent;
  if (parent) placement.premultiply(graph.world.get(parent)!.clone().invert());
  for (const [index, node] of nodes.entries()) {
    node.id = ids.get(node.id)!;
    delete node.build;
    if (index === 0) {
      node.transform = decomposeTransform(placement);
    } else if (node.parent) {
      node.parent = ids.get(node.parent) ?? node.parent;
    }
    node.wires = node.wires.map((wire) => ({
      ...wire,
      target: ids.get(wire.target) ?? wire.target,
    }));
    for (const attachment of node.scripts) {
      for (const [key, value] of Object.entries(attachment.props)) {
        if (typeof value === 'string' && ids.has(value)) attachment.props[key] = ids.get(value)!;
      }
    }
  }
  return nodes;
}

export function duplicatePrefabSource(prefab: Prefab): Prefab {
  const copy = cloneValue(prefab);
  const ids = new Map(copy.nodes.map((node) => [node.id, uid()]));
  for (const node of copy.nodes) {
    const old = node.id;
    node.id = ids.get(old)!;
    delete node.build;
    if (node.parent) node.parent = ids.get(node.parent) ?? node.parent;
    node.wires = node.wires.map((wire) => ({
      ...wire,
      target: ids.get(wire.target) ?? wire.target,
    }));
    for (const attachment of node.scripts) {
      for (const [key, value] of Object.entries(attachment.props)) {
        if (typeof value === 'string' && ids.has(value)) attachment.props[key] = ids.get(value)!;
      }
    }
  }
  return copy;
}
