import { reference, type Descriptor, type Ref } from './catalog';
import type { Resources } from './resolver';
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
    bindings.handlesByRef.set(key, await resources.bindRuntime(ref));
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
  if (representation.parts) {
    next.parts = representation.parts.map((part) => ({
      ...part,
      mesh: rewrite(part.mesh, `part:${part.id ?? part.mesh}`),
    }));
  }
  return next;
}

function rewriteOverrideValue(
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
  if (path[0] === 'representation'){
    if (path.length === 1 && value && typeof value === 'object' && !Array.isArray(value)) {
      return rewriteRepresentation(
        value as ModelRepresentation,
        (id, field) => rewrite(id, field, dependencies),
      );
    }
    if (path.length === 2 && path[1] === 'base' && typeof value === 'string') {
      return rewrite(value, 'base', dependencies);
    }
    if (path[1] === 'parts') {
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

