import {
  parseResourceRestrictions,
  type Descriptor,
  type ExportPolicy,
  type ExportPolicyBlocker,
  type Ref,
  type ResourceRestriction,
  type ResourceRestrictionAuthority,
  type ResourceRestrictionProvenance,
} from './catalog';

export type ExportPolicyResolve<T = Descriptor | undefined> = (
  ref: Ref,
) => T | Promise<T>;

export interface ExportPolicyOptions {
  /** Dependency prefixes that are external references rather than packaged payloads. */
  readonly externalPrefixes?: readonly string[];
  /** Dynamic declarations such as current operator policy. */
  readonly extraDeclarations?: (descriptor: Descriptor) => readonly ResourceRestrictionProvenance[];
  readonly maxBlockers?: number;
}

export class ResourceExportBlockedError extends Error {
  readonly code = 'export_restricted';
  readonly policy: ExportPolicy;
  readonly root: Ref;
  constructor(root: Ref, policy: ExportPolicy) {
    super(formatExportRejection(root, policy));
    this.name = 'ResourceExportBlockedError';
    this.root = root;
    this.policy = policy;
  }
}

export function descriptorRef(descriptor: Descriptor): Ref {
  return {
    id: descriptor.id,
    revision: descriptor.revision,
    ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
  };
}

function refKey(ref: Ref) {
  return `${ref.id}@${ref.revision}${ref.sha256 ? '@' + ref.sha256 : ''}`;
}

function sameExactRef(ref: Ref, descriptor: Descriptor): boolean {
  return (
    ref.id === descriptor.id &&
    ref.revision === descriptor.revision &&
    (!ref.sha256 || ref.sha256 === descriptor.sha256)
  );
}

export function declarationsFor(
  descriptor: Descriptor,
  extra: readonly ResourceRestrictionProvenance[] = [],
): ResourceRestrictionProvenance[] {
  const restrictions = descriptor.restrictions ?? [];
  const out: ResourceRestrictionProvenance[] = [];
  const seen = new Set<string>();
  const add = (entry: ResourceRestrictionProvenance) => {
    const key = `${entry.restriction}\u0000${entry.authority}\u0000${entry.source ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  for (const restriction of restrictions) {
    const provenance = (descriptor.restrictionProvenance ?? []).filter(
      (entry) => entry.restriction === restriction,
    );
    if (provenance.length) {
      for (const entry of provenance) add(entry);
    } else {
      // Legacy/raw manifests with a restriction but no provenance are treated as
      // source-locked; we never silently treat them as creator-editable.
      add({ restriction, authority: 'source' });
    }
  }
  for (const entry of extra) {
    if (restrictions.includes(entry.restriction) || entry.restriction === 'export') add(entry);
  }
  return out;
}

function isExternal(ref: Ref, prefixes: readonly string[] | undefined) {
  return Boolean(prefixes?.some((prefix) => ref.id.startsWith(prefix)));
}

function formatPath(path: readonly Ref[]) {
  return path.map((entry) => `${entry.id}@${entry.revision}`).join(' -> ');
}

export function formatExportBlocker(blocker: ExportPolicyBlocker): string {
  const origin =
    blocker.authority === 'unknown'
      ? 'unresolved dependency'
      : `${blocker.authority} restriction${blocker.source ? ` (${blocker.source})` : ''}`;
  if (blocker.reason === 'restriction') {
    return (
      `${blocker.restriction} prohibited by ${origin} on ` +
      `${blocker.resource.id}@${blocker.resource.revision}; path: ${formatPath(blocker.path)}`
    );
  }
  return (
    `${blocker.restriction} could not be verified because ${blocker.reason.replaceAll('-', ' ')} ` +
    `${blocker.resource.id}@${blocker.resource.revision}` +
    `${blocker.message ? ` (${blocker.message})` : ''}; path: ${formatPath(blocker.path)}`
  );
}

export function formatExportRejection(root: Ref, policy: ExportPolicy): string {
  const details = policy.blockers.map(formatExportBlocker).join('; ');
  return (
    `Resource ${root.id}@${root.revision} cannot be exported` +
    `${details ? ': ' + details : ' because its export policy is restricted'}`
  );
}

export function assertExportAllowed(root: Ref, policy: ExportPolicy): void {
  if (!policy.allowed) throw new ResourceExportBlockedError(root, policy);
}

/** Evaluate export policy over the exact dependency closure. */
export function evaluateExportPolicySync(
  root: Descriptor,
  resolve: (ref: Ref) => Descriptor | undefined,
  options: ExportPolicyOptions = {},
): ExportPolicy {
  const rootRef = descriptorRef(root);
  const restrictionSet = new Set<ResourceRestriction>();
  const blockers: ExportPolicyBlocker[] = [];
  const blockerKeys = new Set<string>();
  const visited = new Set<string>();
  const stack = new Set<string>();
  const maxBlockers = options.maxBlockers ?? 64;

  const addBlocker = (blocker: ExportPolicyBlocker) => {
    const key = [
      blocker.restriction,
      blocker.authority,
      blocker.inherited ? '1' : '0',
      blocker.resource.id,
      blocker.resource.revision,
      blocker.path.map(refKey).join('>'),
      blocker.reason,
      blocker.source ?? '',
      blocker.message ?? '',
    ].join('|');
    if (blockerKeys.has(key) || blockers.length >= maxBlockers) return;
    blockerKeys.add(key);
    blockers.push(blocker);
  };

  const addRestrictions = (
    descriptor: Descriptor,
    path: readonly Ref[],
    inherited: boolean,
  ) => {
    const entries = declarationsFor(descriptor, options.extraDeclarations?.(descriptor) ?? []);
    for (const entry of entries) {
      restrictionSet.add(entry.restriction);
      addBlocker({
        restriction: entry.restriction,
        authority: entry.authority,
        inherited,
        resource: descriptorRef(descriptor),
        path,
        reason: 'restriction',
        ...(entry.source ? { source: entry.source } : {}),
      });
    }
    return entries.length > 0;
  };

  const visit = (descriptor: Descriptor, path: readonly Ref[], isRoot: boolean) => {
    const key = refKey(descriptorRef(descriptor));
    if (stack.has(key)) {
      addBlocker({
        restriction: 'export',
        authority: 'unknown',
        inherited: true,
        resource: descriptorRef(descriptor),
        path,
        reason: 'cyclic-dependency',
      });
      return;
    }
    if (!isRoot && visited.has(key)) return;
    visited.add(key);
    stack.add(key);
    const restrictedHere = addRestrictions(descriptor, path, !isRoot);
    // A restricted dependency blocks its subtree; still inspect the root's own
    // dependencies so a creator can see mandatory/inherited blockers even when
    // they have also declared a restriction on the root itself.
    if (isRoot || !restrictedHere) {
      for (const dependency of descriptor.dependencies) {
        const childKey = refKey(dependency);
        if (stack.has(childKey)) {
          addBlocker({
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: dependency,
            path: [...path, dependency],
            reason: 'cyclic-dependency',
          });
          continue;
        }
        let resolved: Descriptor | undefined;
        let failure: string | undefined;
        try {
          resolved = resolve(dependency);
        } catch (error) {
          failure = (error as Error).message;
        }
        if (resolved === undefined && failure === undefined && isExternal(dependency, options.externalPrefixes)) {
          continue;
        }
        if (!resolved) {
          restrictionSet.add('export');
          addBlocker({
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: dependency,
            path: [...path, dependency],
            reason: failure ? 'invalid-dependency' : 'missing-dependency',
            ...(failure ? { message: failure } : {}),
          });
          continue;
        }
        if (!sameExactRef(dependency, resolved)) {
          restrictionSet.add('export');
          addBlocker({
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: dependency,
            path: [...path, dependency],
            reason: 'invalid-dependency',
            message: 'Resolved revision does not match the exact pinned dependency',
          });
          continue;
        }
        visit(resolved, [...path, dependency], false);
      }
    }
    stack.delete(key);
  };

  visit(root, [rootRef], true);
  // Preserve the declaration order of restrictions for stable UI/tests.
  const restrictions = (['export'] as ResourceRestriction[]).filter((entry) =>
    restrictionSet.has(entry),
  );
  return Object.freeze({
    allowed: blockers.length === 0 && restrictions.length === 0,
    restrictions: Object.freeze(restrictions),
    blockers: Object.freeze(blockers),
  });
}

/** Async counterpart used by data sources that fetch descriptors on demand. */
export async function evaluateExportPolicy(
  root: Descriptor,
  resolve: ExportPolicyResolve,
  options: ExportPolicyOptions = {},
): Promise<ExportPolicy> {
  const rootRef = descriptorRef(root);
  const restrictionSet = new Set<ResourceRestriction>();
  const blockers: ExportPolicyBlocker[] = [];
  const blockerKeys = new Set<string>();
  const visited = new Set<string>();
  const stack = new Set<string>();
  const maxBlockers = options.maxBlockers ?? 64;

  const addBlocker = (blocker: ExportPolicyBlocker) => {
    const key = [
      blocker.restriction,
      blocker.authority,
      blocker.inherited ? '1' : '0',
      blocker.resource.id,
      blocker.resource.revision,
      blocker.path.map(refKey).join('>'),
      blocker.reason,
      blocker.source ?? '',
      blocker.message ?? '',
    ].join('|');
    if (blockerKeys.has(key) || blockers.length >= maxBlockers) return;
    blockerKeys.add(key);
    blockers.push(blocker);
  };

  const addRestrictions = (
    descriptor: Descriptor,
    path: readonly Ref[],
    inherited: boolean,
  ) => {
    const entries = declarationsFor(descriptor, options.extraDeclarations?.(descriptor) ?? []);
    for (const entry of entries) {
      restrictionSet.add(entry.restriction);
      addBlocker({
        restriction: entry.restriction,
        authority: entry.authority,
        inherited,
        resource: descriptorRef(descriptor),
        path,
        reason: 'restriction',
        ...(entry.source ? { source: entry.source } : {}),
      });
    }
    return entries.length > 0;
  };

  const visit = async (descriptor: Descriptor, path: readonly Ref[], isRoot: boolean) => {
    const key = refKey(descriptorRef(descriptor));
    if (stack.has(key)) {
      addBlocker({
        restriction: 'export',
        authority: 'unknown',
        inherited: true,
        resource: descriptorRef(descriptor),
        path,
        reason: 'cyclic-dependency',
      });
      return;
    }
    if (!isRoot && visited.has(key)) return;
    visited.add(key);
    stack.add(key);
    const restrictedHere = addRestrictions(descriptor, path, !isRoot);
    if (isRoot || !restrictedHere) {
      for (const dependency of descriptor.dependencies) {
        const childKey = refKey(dependency);
        if (stack.has(childKey)) {
          addBlocker({
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: dependency,
            path: [...path, dependency],
            reason: 'cyclic-dependency',
          });
          continue;
        }
        let resolved: Descriptor | undefined;
        let failure: string | undefined;
        try {
          resolved = await resolve(dependency);
        } catch (error) {
          failure = (error as Error).message;
        }
        if (resolved === undefined && failure === undefined && isExternal(dependency, options.externalPrefixes)) {
          continue;
        }
        if (!resolved) {
          restrictionSet.add('export');
          addBlocker({
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: dependency,
            path: [...path, dependency],
            reason: failure ? 'invalid-dependency' : 'missing-dependency',
            ...(failure ? { message: failure } : {}),
          });
          continue;
        }
        if (!sameExactRef(dependency, resolved)) {
          restrictionSet.add('export');
          addBlocker({
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: dependency,
            path: [...path, dependency],
            reason: 'invalid-dependency',
            message: 'Resolved revision does not match the exact pinned dependency',
          });
          continue;
        }
        await visit(resolved, [...path, dependency], false);
      }
    }
    stack.delete(key);
  };

  await visit(root, [rootRef], true);
  const restrictions = (['export'] as ResourceRestriction[]).filter((entry) =>
    restrictionSet.has(entry),
  );
  return Object.freeze({
    allowed: blockers.length === 0 && restrictions.length === 0,
    restrictions: Object.freeze(restrictions),
    blockers: Object.freeze(blockers),
  });
}

/** Normalize a declared policy list and provenance for storage. */
export function normalizeDeclaredPolicy(
  restrictionsInput: unknown,
  provenanceInput: readonly ResourceRestrictionProvenance[],
  label = 'resource restrictions',
): {
  restrictions: ResourceRestriction[];
  restrictionProvenance: ResourceRestrictionProvenance[];
} {
  const rawList = Array.isArray(restrictionsInput)
    ? [...new Set(restrictionsInput)]
    : restrictionsInput;
  const restrictions = [...(parseResourceRestrictions(rawList ?? [], label) ?? [])];
  if (!restrictions.length) return { restrictions: [], restrictionProvenance: [] };
  const byRestriction = new Map<ResourceRestriction, ResourceRestrictionProvenance[]>();
  for (const entry of provenanceInput) {
    if (!restrictions.includes(entry.restriction)) continue;
    const list = byRestriction.get(entry.restriction) ?? [];
    if (!list.some((item) => item.authority === entry.authority && item.source === entry.source)) {
      list.push(entry);
    }
    byRestriction.set(entry.restriction, list);
  }
  for (const restriction of restrictions) {
    const list = byRestriction.get(restriction);
    if (!list?.length) {
      byRestriction.set(restriction, [{ restriction, authority: 'source' }]);
    }
  }
  return {
    restrictions,
    restrictionProvenance: [...byRestriction.values()].flat(),
  };
}

export interface EmbeddedLocalResource {
  readonly id: Ref['id'];
  readonly revision: string;
  readonly sha256: string;
  readonly kind: 'model-regions' | 'rig-calibration' | 'animation-profile' | 'representation' | 'ui';
  readonly dependencies: readonly Ref[];
  readonly restrictions?: readonly ResourceRestriction[];
  readonly restrictionProvenance?: readonly ResourceRestrictionProvenance[];
}

export function embeddedLocalDescriptor(record: EmbeddedLocalResource): Descriptor {
  return {
    id: record.id,
    revision: record.revision,
    sha256: record.sha256,
    kind: record.kind,
    audience: 'client',
    size: undefined,
    dependencies: record.dependencies,
    ...(record.restrictions?.length ? { restrictions: record.restrictions } : {}),
    ...(record.restrictionProvenance?.length
      ? { restrictionProvenance: record.restrictionProvenance }
      : {}),
  };
}

/**
 * Evaluate export policy for a world/zone document that embeds local resource
 * bodies. `resolve` supplies mounted dependency descriptors (engine/pack).
 */
export function evaluateEmbeddedExportPolicy(
  resources: readonly EmbeddedLocalResource[],
  resolve: (ref: Ref) => Descriptor | undefined,
): ExportPolicy {
  const local = new Map<string, Descriptor>();
  for (const record of resources) {
    const descriptor = embeddedLocalDescriptor(record);
    local.set(`${descriptor.id}@${descriptor.revision}`, descriptor);
  }
  const restrictions = new Set<ResourceRestriction>();
  const blockers: ExportPolicyBlocker[] = [];
  for (const descriptor of local.values()) {
    const policy = evaluateExportPolicySync(
      descriptor,
      (ref) => local.get(`${ref.id}@${ref.revision}`) ?? resolve(ref),
      { externalPrefixes: ['engine:'] },
    );
    for (const restriction of policy.restrictions) restrictions.add(restriction);
    for (const blocker of policy.blockers) {
      const key = [
        blocker.restriction,
        blocker.authority,
        blocker.inherited ? '1' : '0',
        blocker.resource.id,
        blocker.resource.revision,
        blocker.path.map((entry) => `${entry.id}@${entry.revision}`).join('>'),
        blocker.reason,
        blocker.source ?? '',
      ].join('|');
      if (!blockers.some((existing) => [
        existing.restriction,
        existing.authority,
        existing.inherited ? '1' : '0',
        existing.resource.id,
        existing.resource.revision,
        existing.path.map((entry) => `${entry.id}@${entry.revision}`).join('>'),
        existing.reason,
        existing.source ?? '',
      ].join('|') === key)) {
        blockers.push(blocker);
      }
    }
  }
  const ordered = (['export'] as ResourceRestriction[]).filter((entry) => restrictions.has(entry));
  return Object.freeze({
    allowed: blockers.length === 0 && ordered.length === 0,
    restrictions: Object.freeze(ordered),
    blockers: Object.freeze(blockers),
  });
}

export interface ZonePolicySource {
  readonly imports?: Readonly<Record<string, Ref | undefined>>;
  readonly modelRegionResources?: readonly {
    readonly id: Ref['id'];
    readonly revision: string;
    readonly sha256: string;
    readonly baseRef: Ref;
    readonly restrictions?: readonly ResourceRestriction[];
    readonly restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }[];
  readonly rigCalibrationResources?: readonly {
    readonly id: Ref['id'];
    readonly revision: string;
    readonly sha256: string;
    readonly dependencies: readonly Ref[];
    readonly restrictions?: readonly ResourceRestriction[];
    readonly restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }[];
  readonly animationProfileResources?: readonly {
    readonly id: Ref['id'];
    readonly revision: string;
    readonly sha256: string;
    readonly dependencies: readonly Ref[];
    readonly restrictions?: readonly ResourceRestriction[];
    readonly restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }[];
  readonly representationResources?: readonly {
    readonly id: Ref['id'];
    readonly revision: string;
    readonly sha256: string;
    readonly dependencies: readonly Ref[];
    readonly restrictions?: readonly ResourceRestriction[];
    readonly restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }[];
  readonly uiResources?: readonly {
    readonly id: Ref['id'];
    readonly revision: string;
    readonly sha256: string;
    readonly dependencies: readonly Ref[];
    readonly restrictions?: readonly ResourceRestriction[];
    readonly restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }[];
  readonly assets?: Readonly<Record<string, unknown>>;
  readonly prefabs?: Readonly<Record<string, unknown>>;
  readonly scripts?: Readonly<Record<string, unknown>>;
  readonly library?: {
    readonly images?: Readonly<Record<string, unknown>>;
    readonly surfaces?: readonly { readonly id: string }[];
  };
}

function mergePolicies(policies: readonly ExportPolicy[]): ExportPolicy {
  const restrictions = new Set<ResourceRestriction>();
  const blockers: ExportPolicyBlocker[] = [];
  for (const policy of policies) {
    for (const restriction of policy.restrictions) restrictions.add(restriction);
    for (const blocker of policy.blockers) {
      const key = JSON.stringify([
        blocker.restriction,
        blocker.authority,
        blocker.inherited,
        blocker.resource.id,
        blocker.resource.revision,
        blocker.path.map((entry) => `${entry.id}@${entry.revision}`),
        blocker.reason,
        blocker.source ?? '',
        blocker.message ?? '',
      ]);
      if (!blockers.some((existing) => JSON.stringify([
        existing.restriction,
        existing.authority,
        existing.inherited,
        existing.resource.id,
        existing.resource.revision,
        existing.path.map((entry) => `${entry.id}@${entry.revision}`),
        existing.reason,
        existing.source ?? '',
        existing.message ?? '',
      ]) === key)) {
        blockers.push(blocker);
      }
    }
  }
  const ordered = (['export'] as ResourceRestriction[]).filter((entry) => restrictions.has(entry));
  return Object.freeze({
    allowed: blockers.length === 0 && ordered.length === 0,
    restrictions: Object.freeze(ordered),
    blockers: Object.freeze(blockers),
  });
}

/**
 * Evaluate export policy for a zone document that embeds local resource
 * snapshots or materialized pack-import bodies. Reference-only imports (such
 * as glTF models present only in `imports`) are allowed.
 */
export function evaluateZoneExportPolicy(
  zone: ZonePolicySource,
  resolve: (ref: Ref) => Descriptor | undefined,
): ExportPolicy {
  const embedded: EmbeddedLocalResource[] = [
    ...(zone.modelRegionResources ?? []).map((record) => ({
      id: record.id,
      revision: record.revision,
      sha256: record.sha256,
      kind: 'model-regions' as const,
      dependencies: [record.baseRef],
      ...(record.restrictions?.length ? { restrictions: record.restrictions } : {}),
      ...(record.restrictionProvenance?.length
        ? { restrictionProvenance: record.restrictionProvenance }
        : {}),
    })),
    ...(zone.rigCalibrationResources ?? []).map((record) => ({
      id: record.id,
      revision: record.revision,
      sha256: record.sha256,
      kind: 'rig-calibration' as const,
      dependencies: record.dependencies,
      ...(record.restrictions?.length ? { restrictions: record.restrictions } : {}),
      ...(record.restrictionProvenance?.length
        ? { restrictionProvenance: record.restrictionProvenance }
        : {}),
    })),
    ...(zone.animationProfileResources ?? []).map((record) => ({
      id: record.id,
      revision: record.revision,
      sha256: record.sha256,
      kind: 'animation-profile' as const,
      dependencies: record.dependencies,
      ...(record.restrictions?.length ? { restrictions: record.restrictions } : {}),
      ...(record.restrictionProvenance?.length
        ? { restrictionProvenance: record.restrictionProvenance }
        : {}),
    })),
    ...(zone.representationResources ?? []).map((record) => ({
      id: record.id,
      revision: record.revision,
      sha256: record.sha256,
      kind: 'representation' as const,
      dependencies: record.dependencies,
      ...(record.restrictions?.length ? { restrictions: record.restrictions } : {}),
      ...(record.restrictionProvenance?.length
        ? { restrictionProvenance: record.restrictionProvenance }
        : {}),
    })),
    ...(zone.uiResources ?? []).map((record) => ({
      id: record.id,
      revision: record.revision,
      sha256: record.sha256,
      kind: 'ui' as const,
      dependencies: record.dependencies,
      ...(record.restrictions?.length ? { restrictions: record.restrictions } : {}),
      ...(record.restrictionProvenance?.length
        ? { restrictionProvenance: record.restrictionProvenance }
        : {}),
    })),
  ];
  const policies: ExportPolicy[] = [evaluateEmbeddedExportPolicy(embedded, resolve)];
  const bodyPresent = (id: string) =>
    Boolean(
      zone.assets?.[id] ||
        zone.prefabs?.[id] ||
        zone.scripts?.[id] ||
        zone.library?.images?.[id] ||
        zone.library?.surfaces?.some((surface) => surface.id === id),
    );
  for (const [id, rawRef] of Object.entries(zone.imports ?? {})) {
    if (!rawRef || !bodyPresent(id)) continue;
    let ref: Ref;
    try {
      ref = {
        id: rawRef.id,
        revision: rawRef.revision,
        ...(rawRef.sha256 ? { sha256: rawRef.sha256 } : {}),
      };
    } catch {
      continue;
    }
    let descriptor: Descriptor | undefined;
    let failure: string | undefined;
    try {
      descriptor = resolve(ref);
    } catch (error) {
      failure = (error as Error).message;
    }
    if (!descriptor) {
      policies.push({
        allowed: false,
        restrictions: ['export'],
        blockers: [
          {
            restriction: 'export',
            authority: 'unknown',
            inherited: true,
            resource: ref,
            path: [ref],
            reason: failure ? 'invalid-dependency' : 'missing-dependency',
            ...(failure ? { message: failure } : {}),
          },
        ],
      });
      continue;
    }
    policies.push(
      evaluateExportPolicySync(descriptor, resolve, { externalPrefixes: ['engine:'] }),
    );
  }
  return mergePolicies(policies);
}

export type { ResourceRestrictionAuthority };
