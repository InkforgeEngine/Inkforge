import { parse, stringify } from 'yaml';
import { reference, type Descriptor, type Ref } from './catalog';
import type { Resources } from './resolver';
import { parseRepresentationPayload } from './authoringSchemas';
import type {
  ModelRepresentation,
  RepresentationOffset,
  RepresentationRotation,
} from '../engine/representation';
import type { Entity, Prefab } from '../engine/scene';

export const runtimeRefKey = (ref: Ref) => `${ref.id}@${ref.revision}`;

export type RuntimeBindings = {
  /** Exact resource reference -> deterministic internal runtime handle. */
  handlesByRef: Map<string, string>;
  refsByHandle: Map<string, Ref>;
  descriptorsByRef: Map<string, Descriptor>;
  refsById: Map<string, Ref[]>;
  /** Server root identity -> derived client projection handle. */
  projectionBySourceId: Map<string, string[]>;
};

/**
 * Bind every exact environment resource to a deterministic runtime handle.
 * Engine-bundled resources keep their stable engine locator.
 */
export async function bindRuntimeDescriptors(
  resources: Resources,
  descriptors: readonly Descriptor[],
  projections: readonly { source: Ref; target: Ref }[] = [],
): Promise<RuntimeBindings> {
  const bindings: RuntimeBindings = {
    handlesByRef: new Map(),
    refsByHandle: new Map(),
    descriptorsByRef: new Map(),
    refsById: new Map(),
    projectionBySourceId: new Map(),
  };
  for (const descriptor of descriptors) {
    if (descriptor.audience !== resources.audience && resources.audience === 'client') {
      throw Error(`Client environment cannot contain server resource ${descriptor.id}`);
    }
    const ref = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const key = runtimeRefKey(ref);
    const existing = bindings.descriptorsByRef.get(key);
    if (existing) {
      if (existing.sha256 !== descriptor.sha256 || existing.kind !== descriptor.kind) {
        throw Error(`Conflicting environment descriptor for ${key}`);
      }
      continue;
    }
    bindings.descriptorsByRef.set(key, descriptor);
    const refs = bindings.refsById.get(descriptor.id) ?? [];
    refs.push(ref);
    bindings.refsById.set(descriptor.id, refs);
    if (descriptor.id.startsWith('engine:')) continue;
    const handle = await resources.bindRuntime(ref);
    bindings.handlesByRef.set(key, handle);
    bindings.refsByHandle.set(handle, ref);
  }
  for (const projection of projections) {
    const source = reference(projection.source);
    const target = reference(projection.target);
    const handle = bindings.handlesByRef.get(runtimeRefKey(target));
    if (!handle) continue;
    const list = bindings.projectionBySourceId.get(source.id) ?? [];
    if (!list.includes(handle)) list.push(handle);
    bindings.projectionBySourceId.set(source.id, list);
  }
  return bindings;
}

export function runtimeHandleForRef(bindings: RuntimeBindings, ref: Ref): string | undefined {
  if (ref.id.startsWith('engine:')) return ref.id;
  return bindings.handlesByRef.get(runtimeRefKey(ref));
}

export function runtimeRefsForId(bindings: RuntimeBindings, id: string): readonly Ref[] {
  return bindings.refsById.get(id) ?? [];
}

/**
 * Resolve a resource locator used inside a hydrated definition to its exact
 * runtime handle. Exact dependency pins always take precedence; a bare locator
 * is only accepted when the environment's closure contains one revision.
 */
export function resolveRuntimeHandle(
  bindings: RuntimeBindings,
  id: string,
  exactDependencies?: readonly Ref[],
  localIds?: ReadonlySet<string>,
): string | undefined {
  if (!id || localIds?.has(id)) return undefined;
  if (id.startsWith('engine:') || id.startsWith('engine://')) return id;
  if (!/^[a-z][a-z0-9.-]*:/i.test(id)) return undefined;
  const pinned = exactDependencies?.find((dependency) => dependency.id === id);
  if (pinned) {
    if (pinned.id.startsWith('engine:')) return id;
    const handle = bindings.handlesByRef.get(runtimeRefKey(pinned));
    if (!handle) {
      throw Error(`Pinned dependency ${pinned.id}@${pinned.revision} is not in the environment`);
    }
    return handle;
  }
  const refs = bindings.refsById.get(id) ?? [];
  if (refs.length === 1) {
    return bindings.handlesByRef.get(runtimeRefKey(refs[0]!)) ?? id;
  }
  if (refs.length > 1) {
    throw Error(
      `Ambiguous resource revision for ${id} (${refs.map((ref) => ref.revision).join(', ')}); declare an exact dependency`,
    );
  }
  return undefined;
}

export function rewriteRepresentation(
  representation: ModelRepresentation | null | undefined,
  rewrite: (id: string, field: string) => string,
): ModelRepresentation | null | undefined {
  if (representation === undefined || representation === null) return representation;
  const next: ModelRepresentation = {
    ...representation,
    ...(representation.offset
      ? { offset: { ...(representation.offset as RepresentationOffset) } }
      : {}),
    ...(representation.rotation
      ? { rotation: { ...(representation.rotation as RepresentationRotation) } }
      : {}),
  };
  if (next.base !== undefined) next.base = rewrite(next.base, 'base');
  if (next.regionSet !== undefined) next.regionSet = rewrite(next.regionSet, 'regionSet');
  if (next.rigCalibration !== undefined) {
    next.rigCalibration = rewrite(next.rigCalibration, 'rigCalibration');
  }
  if (next.animationProfile !== undefined) {
    next.animationProfile = rewrite(next.animationProfile, 'animationProfile');
  }
  if (representation.parts) {
    next.parts = representation.parts.map((part) => ({
      ...part,
      mesh: rewrite(part.mesh, `part:${part.id ?? part.mesh}`),
    }));
  }
  return next;
}

export type ResolveRepresentation = (ref: Ref) => ModelRepresentation;

/** Only use bytes and dependency pins in the mounted closure, never the preferred revision. */
export async function readRepresentations(
  descriptors: ReadonlyMap<string, Descriptor>,
  read: (descriptor: Descriptor) => Promise<Blob>,
): Promise<Map<string, ModelRepresentation>> {
  const values = new Map<string, ModelRepresentation>();
  for (const [key, descriptor] of descriptors) {
    if (descriptor.kind !== 'representation' || descriptor.audience !== 'client') continue;
    values.set(key, parseRepresentationPayload(await (await read(descriptor)).text(), key));
  }
  return values;
}

export function representationResolver(
  descriptors: ReadonlyMap<string, Descriptor>,
  values: ReadonlyMap<string, ModelRepresentation> | undefined,
  runtimeKey: (descriptor: Descriptor) => string,
): ResolveRepresentation {
  return (input) => {
    const ref = reference(input);
    const key = runtimeRefKey(ref);
    const descriptor = descriptors.get(key);
    const value = values?.get(key);
    if (!value || descriptor?.kind !== 'representation' || descriptor.audience !== 'client' ||
        (ref.sha256 && descriptor.sha256 !== ref.sha256)) {
      throw Error(`Missing exact client representation ${key}`);
    }
    return rewriteRepresentation(value, (id, field) => {
      if (id.startsWith('engine:')) return id;
      const pin = descriptor.dependencies.find((dep) => dep.id === id);
      const target = pin && descriptors.get(runtimeRefKey(pin));
      const expectedKind =
        field === 'regionSet'
          ? 'model-regions'
          : field === 'rigCalibration'
            ? 'rig-calibration'
            : field === 'animationProfile'
              ? 'animation-profile'
              : 'model';
      if (!target || target.kind !== expectedKind ||
          target.audience !== 'client' || (pin.sha256 && target.sha256 !== pin.sha256)) {
        throw Error(`${key}: missing exact client dependency ${id} (${field})`);
      }
      return runtimeKey(target);
    })!;
  };
}

export async function runtimeRepresentationResolver(
  bindings: RuntimeBindings,
  resources: Resources,
): Promise<ResolveRepresentation> {
  const values = await readRepresentations(bindings.descriptorsByRef, (d) => resources.read(d));
  return representationResolver(bindings.descriptorsByRef, values, (d) => bindings.handlesByRef.get(runtimeRefKey(d))!);
}

/** Resolve after prefab synchronization, when all leaf overrides have been applied. */
export function materializeRepresentation(node: Entity, resolve: ResolveRepresentation): void {
  if (node.representationRef === undefined) return;
  if (node.prefabOverrides?.some((entry) => entry.path[0] === 'representation' && !entry.remove)) {
    delete node.representationRef;
    return;
  }
  const resolved = resolve(node.representationRef);
  // Prefab synchronization may copy both the exact reference and the already
  // materialized runtime representation onto an instance.
  if (node.representation === undefined) node.representation = resolved;
}

export type LogicalAppearance = {
  representation: ModelRepresentation;
  dependencies: Ref[];
};

/**
 * Convert a hydrated runtime representation (runtime handles) back to logical
 * resource IDs plus exact dependency pins for gateway appearance snapshots.
 */
export function logicalAppearanceFromRuntime(
  bindings: RuntimeBindings | undefined,
  representation: ModelRepresentation,
): LogicalAppearance {
  if (representation.base === undefined) throw Error('Representation base model is required');
  const dependencies = new Map<string, Ref>();
  const map = (locator: string | undefined, field: string): string | undefined => {
    if (locator === undefined) return undefined;
    if (locator.startsWith('engine:')) return locator;
    if (bindings) {
      const exact = bindings.refsByHandle.get(locator);
      if (exact) {
        dependencies.set(exact.id, exact);
        return exact.id;
      }
      const direct = bindings.refsById.get(locator);
      if (direct?.length === 1) {
        dependencies.set(direct[0]!.id, direct[0]!);
        return direct[0]!.id;
      }
      if (locator.startsWith('runtime:')) {
        throw Error(`Unknown runtime handle ${locator} for representation ${field}`);
      }
    } else if (locator.startsWith('runtime:')) {
      throw Error(`Runtime handle ${locator} cannot be resolved without bindings`);
    }
    // A bare namespace locator can only be pinned unambiguously.
    if (/^[a-z][a-z0-9.-]*:/i.test(locator)) {
      return locator;
    }
    throw Error(`Invalid representation ${field} "${locator}"`);
  };
  const logical: ModelRepresentation = {
    ...representation,
    base: map(representation.base, 'base')!,
    ...(representation.regionSet !== undefined
      ? { regionSet: map(representation.regionSet, 'regionSet')! }
      : {}),
    ...(representation.rigCalibration !== undefined
      ? { rigCalibration: map(representation.rigCalibration, 'rigCalibration')! }
      : {}),
    ...(representation.animationProfile !== undefined
      ? { animationProfile: map(representation.animationProfile, 'animationProfile')! }
      : {}),
    ...(representation.parts
      ? {
          parts: representation.parts.map((part) => ({
            ...part,
            mesh: map(part.mesh, `part ${part.id ?? part.mesh}`)!,
          })),
        }
      : {}),
  };
  return {
    representation: logical,
    dependencies: [...dependencies.values()].sort((a, b) =>
      a.id === b.id ? a.revision.localeCompare(b.revision) : a.id.localeCompare(b.id),
    ),
  };
}

/** Rewrite representation locators within a gameplay document using its resource pins. */
export function rewriteRpgRepresentations(
  source: string,
  rewrite: (id: string, field: string) => string,
  resolve: ResolveRepresentation,
): string {
  if (!source.trim()) return source;
  const document: unknown = parse(source, { maxAliasCount: 30 });
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.representation && typeof record.representation === 'object' && !Array.isArray(record.representation)) {
      record.representation = rewriteRepresentation(record.representation as ModelRepresentation, rewrite);
    } else if (record.representationRef !== undefined) {
      record.representation = resolve(record.representationRef as Ref);
    }
    for (const [key, child] of Object.entries(record)) {
      if (key !== 'representation') visit(child);
    }
  };
  visit(document);
  return stringify(document);
}

export function rewriteOverrideValue(
  path: readonly string[],
  raw: unknown,
  dependencies: readonly Ref[] | undefined,
  rewrite: (id: string, field: string, dependencies?: readonly Ref[]) => string,
): unknown {
  const value = structuredClone(raw);
  if (!path.length) return value;
  if (path.length === 1 && path[0] === 'mesh' && typeof value === 'string') {
    return rewrite(value, 'mesh', dependencies);
  }
  if (path[0] === 'solid' && value && typeof value === 'object' && !Array.isArray(value)) {
    if (path.length === 1) {
      const solid = value as Record<string, unknown>;
      return typeof solid.material === 'string'
        ? { ...solid, material: rewrite(solid.material, 'material', dependencies) }
        : value;
    }
    if (path.length === 2 && path[1] === 'material' && typeof value === 'string') {
      return rewrite(value, 'material', dependencies);
    }
  }
  if (path.length === 1 && path[0] === 'scripts' && Array.isArray(value)) {
    return value.map((entry) =>
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? {
            ...(entry as Record<string, unknown>),
            ...(typeof (entry as { script?: unknown }).script === 'string'
              ? {
                  script: rewrite(
                    (entry as { script: string }).script,
                    'script',
                    dependencies,
                  ),
                }
              : {}),
          }
        : entry,
    );
  }
  if (path[0] === 'representation') {
    if (path.length === 1 && value && typeof value === 'object' && !Array.isArray(value)) {
      return rewriteRepresentation(
        value as ModelRepresentation,
        (id, field) => rewrite(id, field, dependencies),
      );
    }
    if (
      path.length === 2 &&
      (path[1] === 'base' ||
        path[1] === 'regionSet' ||
        path[1] === 'rigCalibration' ||
        path[1] === 'animationProfile') &&
      typeof value === 'string'
    ) {
      return rewrite(value, path[1], dependencies);
    }
    if (path[1] === 'parts') {
      // Prefab diffs store an edited array as one override.
      if (path.length === 2 && Array.isArray(value)) {
        for (const part of value) {
          if (typeof part?.mesh === 'string') part.mesh = rewrite(part.mesh, 'part', dependencies);
        }
        return value;
      }
      if (path.length === 3 && value && typeof value === 'object' && !Array.isArray(value)) {
        const part = value as Record<string, unknown>;
        return typeof part.mesh === 'string'
          ? { ...part, mesh: rewrite(part.mesh, 'part', dependencies) }
          : value;
      }
      if (path.length === 4 && path[3] === 'mesh' && typeof value === 'string') {
        return rewrite(value, 'part', dependencies);
      }
    }
  }
  return value;
}

export function rewriteNodeReferences(
  node: Entity,
  descriptor: Pick<Descriptor, 'dependencies'> | undefined,
  rewrite: (id: string, field: string, dependencies?: readonly Ref[]) => string,
): Entity {
  const next = structuredClone(node);
  const dependencies = [next.meshRef, next.materialRef, ...(descriptor?.dependencies ?? [])].filter(
    (ref): ref is Ref => !!ref,
  );
  delete next.meshRef;
  delete next.materialRef;
  if (next.mesh !== undefined) next.mesh = rewrite(next.mesh, 'mesh', dependencies);
  if (next.representation !== undefined) {
    next.representation = rewriteRepresentation(
      next.representation,
      (id, field) => rewrite(id, field, dependencies),
    ) as ModelRepresentation | null | undefined;
  }
  if (next.representation === null) next.representation = null;
  if (next.solid?.material) {
    next.solid = { ...next.solid, material: rewrite(next.solid.material, 'material', dependencies) };
  }
  for (const attachment of next.scripts) {
    attachment.script = rewrite(attachment.script, 'script', dependencies);
  }
  if (next.prefabOverrides?.length) {
    next.prefabOverrides = next.prefabOverrides.map((entry) => {
      if (entry.remove || entry.value === undefined) return { ...entry, path: [...entry.path] };
      return {
        path: [...entry.path],
        value: rewriteOverrideValue(entry.path, entry.value, dependencies, rewrite),
      };
    });
  }
  return next;
}

export function rewritePrefabReferences(
  prefab: Prefab,
  descriptor: Pick<Descriptor, 'dependencies'> | undefined,
  rewrite: (id: string, field: string, dependencies?: readonly Ref[]) => string,
): Prefab {
  return {
    ...prefab,
    nodes: prefab.nodes.map((node) => rewriteNodeReferences(node, descriptor, rewrite)),
  };
}

