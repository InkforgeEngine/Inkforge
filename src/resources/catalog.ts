import type { DownloadCache } from './cache';

/** Only identifiers and metadata cross this boundary. Providers own all storage locators. */
export type ResourceId = `${string}:${string}`;
/** Canonical creator-facing virtual path for engine-bundled content. */
export type ContentPath = `engine://${string}`;
export type Kind =
  | 'model'
  | 'texture'
  | 'material'
  | 'script'
  | 'prefab'
  | 'zone'
  | 'library'
  | 'binary'
  | 'content'
  | 'representation'
  | 'model-regions'
  | 'rig-calibration'
  | 'animation-profile'
  | 'ui'
  | 'ai'
  | 'rpg';
export type Audience = 'client' | 'server';
export type PublisherId = string;
export type CollectionVisibility = 'public' | 'restricted' | 'private';
export type ResourceFormat = 'gltf' | 'glb' | 'yam' | 'image' | 'binary' | 'text' | 'unknown';

/** Named distribution restrictions. Currently only portable/raw export is restricted. */
export const resourceRestrictions = ['export'] as const;
export type ResourceRestriction = (typeof resourceRestrictions)[number];
export type ResourceRestrictionAuthority = 'operator' | 'pack' | 'source' | 'creator';
export interface ResourceRestrictionProvenance {
  readonly restriction: ResourceRestriction;
  readonly authority: ResourceRestrictionAuthority;
  readonly source?: string;
}
export type ExportPolicyBlockerReason =
  | 'restriction'
  | 'missing-dependency'
  | 'invalid-dependency'
  | 'cyclic-dependency';
export interface ExportPolicyBlocker {
  readonly restriction: ResourceRestriction;
  /** Where the restriction originated. Unknown only for fail-closed dependency errors. */
  readonly authority: ResourceRestrictionAuthority | 'unknown';
  /** True when the restriction comes from a dependency rather than the root itself. */
  readonly inherited: boolean;
  /** Resource where the restriction is declared, or the unresolved dependency. */
  readonly resource: Ref;
  /** Exact dependency path from the requested root to the blocking resource. */
  readonly path: readonly Ref[];
  readonly reason: ExportPolicyBlockerReason;
  readonly source?: string;
  readonly message?: string;
}
export interface ExportPolicy {
  readonly allowed: boolean;
  readonly restrictions: readonly ResourceRestriction[];
  readonly blockers: readonly ExportPolicyBlocker[];
}

export interface CollectionAccess {
  readonly visibility: CollectionVisibility;
  readonly accounts?: readonly string[];
  readonly realms?: readonly string[];
  readonly deployments?: readonly string[];
}

export interface ResourceModelCapabilities {
  readonly renderable: boolean;
  readonly animationOnly: boolean;
  readonly skinned: boolean;
  readonly static: boolean;
  readonly clipCount: number;
  readonly jointCount: number;
}

export interface ResourceClipMetadata {
  readonly name: string | null;
  readonly duration: number | null;
  readonly channels: number;
}

export interface ResourceBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface ResourceGltfCounts {
  readonly buffers: number;
  readonly bufferViews: number;
  readonly accessors: number;
  readonly images: number;
  readonly textures: number;
  readonly materials: number;
  readonly meshes: number;
  readonly nodes: number;
  readonly skins: number;
  readonly animations: number;
}

/** Headless, renderer-independent glTF/GLB metadata. */
export interface ResourceGltfMetadata {
  readonly version: 2;
  readonly generator?: string;
  readonly extensionsUsed?: readonly string[];
  readonly capabilities: ResourceModelCapabilities;
  readonly counts: ResourceGltfCounts;
  readonly clips: readonly ResourceClipMetadata[];
  /** Joint names in skin order. */
  readonly skeletons: readonly (readonly string[])[];
  /** Node parent names parallel to `skeletons`, when supplied by the inspector. */
  readonly skeletonParents?: readonly (readonly (string | null)[])[];
  /**
   * Conservative union of glTF POSITION accessor min/max bounds in mesh-local
   * space. Animation deformation is refined by the animation runtime/C4.
   */
  readonly bounds?: ResourceBounds;
  readonly embedded: Readonly<{ buffers: number; images: number }>;
}

/** Format-neutral, headless capability metadata used by any content publisher. */
export interface ResourceCapabilities {
  readonly format: ResourceFormat;
  readonly mediaType: string;
  readonly gltf?: ResourceGltfMetadata;
}

export type Ref = Readonly<{ id: ResourceId; revision: string; sha256?: string }>;
export type Descriptor = Ref &
  Readonly<{
    kind: Kind;
    audience: Audience;
    size?: number;
    dependencies: readonly Ref[];
    capabilities?: ResourceCapabilities;
    /**
     * Declared distribution restrictions for this revision. Effective policy
     * additionally inherits restrictions from the exact dependency closure and
     * applicable current platform restrictions.
     */
    restrictions?: readonly ResourceRestriction[];
    /** Authority/source of each declared restriction. Absence means source-locked. */
    restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }>;

export interface Catalog {
  readonly format: 1;
  readonly id: ResourceId;
  readonly revision: string;
  readonly requires: readonly Ref[];
  readonly resources: readonly Descriptor[];
  /** Publisher claim. Trusted source/operator configuration proves authority. */
  readonly publisher?: PublisherId;
  readonly title?: string;
  readonly description?: string;
  /** Defaults to public when omitted. */
  readonly access?: CollectionAccess;
}

export interface Collection {
  readonly catalog: Catalog;
  readonly retention?: 'transient';
  read(ref: Ref): Promise<Blob>;
}

const kinds: Kind[] = [
  'model',
  'texture',
  'material',
  'script',
  'prefab',
  'zone',
  'library',
  'binary',
  'content',
  'representation',
  'model-regions',
  'rig-calibration',
  'animation-profile',
  'ui',
  'ai',
  'rpg',
];
export const resourceKinds: readonly Kind[] = kinds;
export const resourceFormats: readonly ResourceFormat[] = [
  'gltf',
  'glb',
  'yam',
  'image',
  'binary',
  'text',
  'unknown',
];
const visibilityValues: readonly CollectionVisibility[] = ['public', 'restricted', 'private'];
const restrictionAuthorityValues: readonly ResourceRestrictionAuthority[] = [
  'operator',
  'pack',
  'source',
  'creator',
];

/** Validate a canonical restriction list. */
export function parseResourceRestrictions(
  raw: unknown,
  label = 'resource restrictions',
): readonly ResourceRestriction[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 8) throw Error(`Invalid ${label}`);
  const out: ResourceRestriction[] = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !resourceRestrictions.includes(item as ResourceRestriction) ||
      out.includes(item as ResourceRestriction)
    ) {
      throw Error(`Invalid ${label}`);
    }
    out.push(item as ResourceRestriction);
  }
  return Object.freeze(out);
}

/**
 * Normalize author-facing restriction declarations. `no-export`/`noExport`
 * true is shorthand for `restrictions: ['export']`.
 */
/** Combine additive restriction lists; ordering is canonical. */
export function mergeResourceRestrictions(
  ...lists: readonly (readonly ResourceRestriction[] | undefined)[]
): readonly ResourceRestriction[] | undefined {
  const set = new Set<ResourceRestriction>();
  for (const list of lists) for (const item of list ?? []) set.add(item);
  if (!set.size) return undefined;
  return Object.freeze(
    resourceRestrictions.filter((restriction) => set.has(restriction)),
  );
}

export function normalizeResourceRestrictions(
  raw: unknown,
  noExport: unknown,
  label = 'resource restrictions',
): readonly ResourceRestriction[] | undefined {
  if (noExport !== undefined && typeof noExport !== 'boolean') {
    throw Error(`Invalid ${label} no-export flag`);
  }
  const explicit = parseResourceRestrictions(raw, label);
  if (noExport === false && explicit === undefined) return undefined;
  const merged = new Set<ResourceRestriction>(explicit ?? []);
  if (noExport === true) merged.add('export');
  if (!merged.size) return explicit === undefined ? undefined : Object.freeze([]);
  return Object.freeze([...merged]);
}

export function validateRestrictionProvenance(
  raw: unknown,
  restrictions: readonly ResourceRestriction[] | undefined,
  label = 'restriction provenance',
): readonly ResourceRestrictionProvenance[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) throw Error(`Invalid ${label}`);
  if (!raw.length) return Object.freeze([]);
  if (!restrictions?.length) throw Error(`Invalid ${label} without restrictions`);
  const seen = new Set<string>();
  const out: ResourceRestrictionProvenance[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw Error(`Invalid ${label}`);
    }
    const value = entry as Record<string, unknown>;
    const restriction = value.restriction as ResourceRestriction;
    const authority = value.authority as ResourceRestrictionAuthority;
    if (
      typeof restriction !== 'string' ||
      !restrictions.includes(restriction) ||
      typeof authority !== 'string' ||
      !restrictionAuthorityValues.includes(authority)
    ) {
      throw Error(`Invalid ${label}`);
    }
    if (
      value.source !== undefined &&
      (typeof value.source !== 'string' || !value.source || value.source.length > 256)
    ) {
      throw Error(`Invalid ${label} source`);
    }
    const source = value.source as string | undefined;
    const key = `${restriction}\u0000${authority}\u0000${source ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(
      Object.freeze({
        restriction,
        authority,
        ...(source ? { source } : {}),
      }),
    );
  }
  return Object.freeze(out);
}

/** Host policy for collections mounted alongside bundled and editable project IDs. */
export function checkExternalNamespaces(catalog: Catalog) {
  if ([catalog, ...catalog.resources].some(({ id }) => /^(engine|project):/.test(id)))
    throw Error('Reserved namespace in ' + catalog.id);
}
export type Draft = Omit<Descriptor, 'size' | 'sha256'> & { data: Blob };

export function resourceId(value: string): ResourceId {
  if (
    typeof value !== 'string' ||
    value.length > 200 ||
    !/^([a-z][a-z0-9.-]*):[a-zA-Z0-9_-][a-zA-Z0-9._-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)*$/.test(value)
  )
    throw Error('Invalid namespaced resource ID: ' + value);
  return value as ResourceId;
}

export function namespaceOf(value: string): string {
  const id = resourceId(value);
  return id.slice(0, id.indexOf(':'));
}

export function publisherId(value: string): PublisherId {
  if (
    typeof value !== 'string' ||
    value.length < 2 ||
    value.length > 120 ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(value)
  ) {
    throw Error('Invalid publisher identity: ' + String(value));
  }
  return value;
}

/**
 * Resolve an internal resource ID or its canonical engine virtual path.
 * `engine://models/example.gltf` and `engine:models/example.gltf` identify the
 * same resource; catalogs always store the internal ID.
 */
export function resolveResourceId(value: string): ResourceId {
  if (typeof value !== 'string') throw Error('Invalid resource locator');
  if (value.startsWith('engine://')) {
    const path = value.slice('engine://'.length);
    if (!path) throw Error('Invalid engine content path: ' + value);
    return resourceId('engine:' + path);
  }
  if (value.includes('://')) throw Error('Unsupported resource path: ' + value);
  return resourceId(value);
}
/** Convert an engine resource ID (or virtual path) to its canonical virtual path. */
export function contentPath(value: string): ContentPath {
  const id = resolveResourceId(value);
  if (!id.startsWith('engine:')) throw Error('Not an engine content resource: ' + value);
  return ('engine://' + relativeContentPath(id)) as ContentPath;
}
/** Relative content path used by engine-bundled content providers. */
export function relativeContentPath(value: string): string {
  const id = resolveResourceId(value);
  if (!id.startsWith('engine:')) throw Error('Not an engine content resource: ' + value);
  const path = id.slice('engine:'.length);
  if (!path) throw Error('Invalid engine content path: ' + value);
  return path;
}
/** Internal catalog ID for a relative path inside engine content. */
export function contentResourceId(relativePath: string): ResourceId {
  if (typeof relativePath !== 'string' || !relativePath) throw Error('Invalid engine content path');
  return resourceId('engine:' + relativePath);
}
export async function sha256(blob: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
}
export function reference(r: Ref): Ref {
  const id = resolveResourceId(r.id);
  if (typeof r.revision !== 'string' || !/^[-a-zA-Z0-9_.]{1,80}$/.test(r.revision))
    throw Error('Invalid revision ' + id);
  if (r.sha256 !== undefined && (typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sha256)))
    throw Error('Invalid digest ' + id);
  return Object.freeze({ id, revision: r.revision, ...(r.sha256 ? { sha256: r.sha256 } : {}) });
}
function references(refs: readonly Ref[]) {
  if (!Array.isArray(refs) || refs.length > 512) throw Error('Invalid dependency list');
  const list = refs.map(reference);
  if (new Set(list.map((r) => r.id)).size !== list.length) throw Error('Duplicate dependency');
  return Object.freeze(list);
}

function stringList(value: unknown, label: string, max = 512): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max) throw Error(`Invalid ${label}`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      !item ||
      item.length > 128 ||
      !/^[A-Za-z0-9@._-]+$/.test(item)
    ) {
      throw Error(`Invalid ${label}`);
    }
    if (seen.has(item)) throw Error(`Duplicate entry in ${label}`);
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

export function validateCollectionAccess(raw: unknown, label = 'collection access'): CollectionAccess {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw Error(`Invalid ${label}`);
  const value = raw as Record<string, unknown>;
  if (!visibilityValues.includes(value.visibility as CollectionVisibility)) {
    throw Error(`Invalid ${label} visibility`);
  }
  const accounts = stringList(value.accounts, `${label}.accounts`);
  const realms = stringList(value.realms, `${label}.realms`);
  const deployments = stringList(value.deployments, `${label}.deployments`);
  return Object.freeze({
    visibility: value.visibility as CollectionVisibility,
    ...(accounts ? { accounts } : {}),
    ...(realms ? { realms } : {}),
    ...(deployments ? { deployments } : {}),
  });
}

export function deriveModelCapabilities(
  counts: ResourceGltfCounts,
  clipCount: number,
  skeletons: readonly (readonly string[])[],
): ResourceModelCapabilities {
  // A textured multi-mesh asset is a renderable model. A single untextured
  // mesh accompanying animation tracks is the conventional animation-bank
  // layout (the mannequin/skeleton carrier is not a placeable character).
  const animationOnly =
    counts.animations > 0 &&
    (counts.meshes === 0 ||
      (counts.meshes <= 1 && counts.images === 0 && counts.textures === 0));
  const renderable = counts.meshes > 0 && !animationOnly;
  return Object.freeze({
    renderable,
    animationOnly,
    skinned: renderable && counts.skins > 0,
    static: renderable && counts.skins === 0,
    clipCount,
    jointCount: skeletons[0]?.length ?? 0,
  });
}

function count(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw Error(`Invalid ${label}`);
  }
  return value;
}

function triple(value: unknown, label: string): [number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))
  ) {
    throw Error(`Invalid ${label}`);
  }
  return [value[0], value[1], value[2]];
}

function normalizeGltfCapabilities(raw: unknown, label: string): ResourceGltfMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(`Invalid ${label}`);
  const metadata = raw as Record<string, unknown>;
  if (metadata.version !== 2) throw Error(`Invalid glTF metadata version in ${label}`);
  const countsRaw = metadata.counts;
  if (!countsRaw || typeof countsRaw !== 'object' || Array.isArray(countsRaw)) {
    throw Error(`Invalid metadata counts in ${label}`);
  }
  const c = countsRaw as Record<string, unknown>;
  const counts: ResourceGltfCounts = Object.freeze({
    buffers: count(c.buffers, `metadata count buffers in ${label}`),
    bufferViews: count(c.bufferViews, `metadata count bufferViews in ${label}`),
    accessors: count(c.accessors, `metadata count accessors in ${label}`),
    images: count(c.images, `metadata count images in ${label}`),
    textures: count(c.textures, `metadata count textures in ${label}`),
    materials: count(c.materials, `metadata count materials in ${label}`),
    meshes: count(c.meshes, `metadata count meshes in ${label}`),
    nodes: count(c.nodes, `metadata count nodes in ${label}`),
    skins: count(c.skins, `metadata count skins in ${label}`),
    animations: count(c.animations, `metadata count animations in ${label}`),
  });
  if (!Array.isArray(metadata.clips) || metadata.clips.length > 4096) {
    throw Error(`Invalid animation clip metadata in ${label}`);
  }
  const clips: ResourceClipMetadata[] = metadata.clips.map((rawClip, index) => {
    if (!rawClip || typeof rawClip !== 'object' || Array.isArray(rawClip)) {
      throw Error(`Invalid clip metadata[${index}] in ${label}`);
    }
    const clip = rawClip as Record<string, unknown>;
    const duration = clip.duration;
    if (duration !== null && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)) {
      throw Error(`Invalid clip duration for ${label}`);
    }
    if (clip.name !== null && (typeof clip.name !== 'string' || clip.name.length > 512)) {
      throw Error(`Invalid clip name for ${label}`);
    }
    return Object.freeze({
      name: clip.name as string | null,
      duration: duration as number | null,
      channels: count(clip.channels, `clip channels in ${label}`),
    });
  });
  if (!Array.isArray(metadata.skeletons) || metadata.skeletons.length > 256) {
    throw Error(`Invalid skeleton metadata in ${label}`);
  }
  const skeletons = metadata.skeletons.map((joints, index) => {
    if (!Array.isArray(joints) || joints.length > 4096) {
      throw Error(`Invalid skeleton[${index}] metadata in ${label}`);
    }
    return Object.freeze(
      joints.map((joint) => {
        if (typeof joint !== 'string' || !joint || joint.length > 256) {
          throw Error(`Invalid skeleton joint name in ${label}`);
        }
        return joint;
      }),
    );
  });

  let skeletonParents: readonly (readonly (string | null)[])[] | undefined;
  if (metadata.skeletonParents !== undefined) {
    if (!Array.isArray(metadata.skeletonParents) || metadata.skeletonParents.length !== skeletons.length) {
      throw Error(`Invalid skeleton parent metadata in ${label}`);
    }
    skeletonParents = metadata.skeletonParents.map((parents, index) => {
      const joints = skeletons[index]!;
      if (!Array.isArray(parents) || parents.length !== joints.length || parents.length > 4096) {
        throw Error(`Invalid skeleton[${index}] parent metadata in ${label}`);
      }
      return Object.freeze(
        parents.map((parent) => {
          if (parent === null) return null;
          if (typeof parent !== 'string' || !parent || parent.length > 256) {
            throw Error(`Invalid skeleton[${index}] parent name in ${label}`);
          }
          // The parent may be a non-joint scene node above the skeleton root.
          return parent;
        }),
      );
    });
  }

  let bounds: ResourceBounds | undefined;
  if (metadata.bounds !== undefined) {
    if (!metadata.bounds || typeof metadata.bounds !== 'object' || Array.isArray(metadata.bounds)) {
      throw Error(`Invalid bounds metadata in ${label}`);
    }
    const rawBounds = metadata.bounds as Record<string, unknown>;
    const min = triple(rawBounds.min, `bounds.min in ${label}`);
    const max = triple(rawBounds.max, `bounds.max in ${label}`);
    if (min.some((value, index) => value > max[index]!)) {
      throw Error(`Invalid bounds range in ${label}`);
    }
    bounds = Object.freeze({
      min: Object.freeze(min) as readonly [number, number, number],
      max: Object.freeze(max) as readonly [number, number, number],
    });
  }

  if (!metadata.embedded || typeof metadata.embedded !== 'object' || Array.isArray(metadata.embedded)) {
    throw Error(`Invalid embedded metadata in ${label}`);
  }
  const embeddedRaw = metadata.embedded as Record<string, unknown>;
  const embedded = Object.freeze({
    buffers: count(embeddedRaw.buffers, `embedded buffers in ${label}`),
    images: count(embeddedRaw.images, `embedded images in ${label}`),
  });
  if (metadata.generator !== undefined && (typeof metadata.generator !== 'string' || metadata.generator.length > 512)) {
    throw Error(`Invalid glTF generator metadata in ${label}`);
  }
  const extensionsUsed = stringList(metadata.extensionsUsed, `metadata extensionsUsed in ${label}`, 512);

  const derived = deriveModelCapabilities(counts, clips.length, skeletons);
  if (!metadata.capabilities || typeof metadata.capabilities !== 'object' || Array.isArray(metadata.capabilities)) {
    throw Error(`Invalid model capabilities in ${label}`);
  }
  const caps = metadata.capabilities as Record<string, unknown>;
  if (
    typeof caps.renderable !== 'boolean' ||
    typeof caps.animationOnly !== 'boolean' ||
    typeof caps.skinned !== 'boolean' ||
    typeof caps.static !== 'boolean' ||
    caps.clipCount !== derived.clipCount ||
    caps.jointCount !== derived.jointCount ||
    caps.renderable !== derived.renderable ||
    caps.animationOnly !== derived.animationOnly ||
    caps.skinned !== derived.skinned ||
    caps.static !== derived.static
  ) {
    throw Error(`Invalid model capabilities in ${label}`);
  }
  return Object.freeze({
    version: 2,
    ...(metadata.generator !== undefined ? { generator: metadata.generator as string } : {}),
    ...(extensionsUsed ? { extensionsUsed } : {}),
    capabilities: derived,
    counts,
    clips: Object.freeze(clips),
    skeletons: Object.freeze(skeletons),
    ...(skeletonParents ? { skeletonParents } : {}),
    ...(bounds ? { bounds } : {}),
    embedded,
  });
}

export function validateResourceCapabilities(
  raw: unknown,
  label = 'resource capabilities',
): ResourceCapabilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(`Invalid ${label}`);
  const value = raw as Record<string, unknown>;
  if (!resourceFormats.includes(value.format as ResourceFormat)) {
    throw Error(`Invalid ${label} format`);
  }
  if (typeof value.mediaType !== 'string' || !value.mediaType || value.mediaType.length > 128) {
    throw Error(`Invalid ${label} mediaType`);
  }
  const format = value.format as ResourceFormat;
  const hasGltf = value.gltf !== undefined;
  if ((format === 'gltf' || format === 'glb') !== hasGltf) {
    throw Error(`Invalid ${label} glTF metadata mismatch`);
  }
  return Object.freeze({
    format,
    mediaType: value.mediaType,
    ...(hasGltf ? { gltf: normalizeGltfCapabilities(value.gltf, label) } : {}),
  });
}

/** Rebuild from allowed fields. Do not forward filenames or transport metadata. */
export function validateCatalog(input: Catalog, editable = false): Catalog {
  if (!input || typeof input !== 'object') throw Error('Invalid catalog');
  if (input.format !== 1 || !Array.isArray(input.resources) || input.resources.length > 4096)
    throw Error('Invalid catalog format');
  const { id, revision } = reference(input);
  const requires = references(input.requires);
  if (requires.some((ref) => ref.id === id || ref.sha256)) throw Error('Invalid collection dependency');
  const resources = input.resources.map((d: Descriptor) => {
    if (!d || typeof d !== 'object') throw Error('Invalid descriptor');
    const ref = reference(d);
    if (!kinds.includes(d.kind) || !['client', 'server'].includes(d.audience))
      throw Error('Invalid descriptor ' + ref.id);
    if (!editable && (!ref.sha256 || d.size === undefined))
      throw Error('Published resource needs digest and size ' + ref.id);
    if (d.size !== undefined && (!Number.isSafeInteger(d.size) || d.size < 0))
      throw Error('Invalid byte length ' + ref.id);
    const capabilities =
      d.capabilities === undefined
        ? undefined
        : validateResourceCapabilities(d.capabilities, `capabilities for ${ref.id}`);
    if (capabilities) {
      if (capabilities.format === 'gltf' || capabilities.format === 'glb') {
        if (d.kind !== 'model') {
          throw Error(`Model capabilities require kind "model" for ${ref.id}`);
        }
      } else if (d.kind === 'model') {
        if (capabilities.format !== 'yam') {
          throw Error(`Model capabilities must be glTF/GLB or Yam for ${ref.id}`);
        }
      } else if (d.kind !== 'texture' && d.kind !== 'binary' && d.kind !== 'content') {
        throw Error(`Capabilities are not supported for ${d.kind} resource ${ref.id}`);
      }
    }
    const input = d as Descriptor & { noExport?: unknown; 'no-export'?: unknown };
    const restrictions = normalizeResourceRestrictions(
      input.restrictions,
      input.noExport ?? input['no-export'],
      `restrictions for ${ref.id}`,
    );
    const restrictionProvenance = validateRestrictionProvenance(
      input.restrictionProvenance,
      restrictions,
      `restriction provenance for ${ref.id}`,
    );
    return Object.freeze({
      ...ref,
      kind: d.kind,
      audience: d.audience,
      size: d.size,
      dependencies: references(d.dependencies),
      ...(capabilities ? { capabilities } : {}),
      ...(restrictions?.length ? { restrictions } : {}),
      ...(restrictionProvenance?.length ? { restrictionProvenance } : {}),
    });
  });
  if (new Set(resources.map((d) => `${d.id}@${d.revision}`)).size !== resources.length)
    throw Error('Duplicate resource revision');

  const publisher =
    input.publisher === undefined ? undefined : publisherId(input.publisher);
  for (const key of ['title', 'description'] as const) {
    const value = input[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > 512)) {
      throw Error(`Invalid catalog ${key}`);
    }
  }
  const access =
    input.access === undefined ? undefined : validateCollectionAccess(input.access);
  return Object.freeze({
    format: 1,
    id,
    revision,
    requires,
    resources: Object.freeze(resources),
    ...(publisher ? { publisher } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(access ? { access } : {}),
  });
}
export function matches(ref: Ref, actual: Ref) {
  return (
    ref.id === actual.id &&
    ref.revision === actual.revision &&
    (!ref.sha256 || ref.sha256 === actual.sha256)
  );
}
export function collection(
  catalog: Catalog,
  load: (d: Descriptor) => Promise<Blob>,
  retention?: Collection['retention'],
): Collection {
  const index = new Map(catalog.resources.map((d) => [`${d.id}@${d.revision}`, d]));
  return {
    catalog,
    retention,
    async read(ref) {
      const d = index.get(`${ref.id}@${ref.revision}`);
      if (!d || !matches(ref, d)) throw Error('Unknown resource revision ' + ref.id);
      return load(d);
    },
  };
}
/** Project at the distribution boundary before exposing either descriptors or bytes. */
export function forClients(source: Collection): Collection {
  const catalog = validateCatalog(source.catalog);
  const blocked = new Set(catalog.resources.filter((d) => d.audience === 'server').map((d) => d.id));
  const resources = catalog.resources.filter((d) => d.audience === 'client');
  if (resources.some((d) => d.dependencies.some((ref) => blocked.has(ref.id))))
    throw Error('Client resource depends on private resource');
  return collection(validateCatalog({ ...catalog, resources }), (ref) => source.read(ref));
}
/**
 * Stable canonical catalog metadata used to detect two sources claiming the
 * same collection identity/revision with differing contents.
 */
export function catalogMetadataKey(catalog: Catalog): string {
  const canonical = {
    format: 1,
    id: catalog.id,
    revision: catalog.revision,
    publisher: catalog.publisher ?? null,
    title: catalog.title ?? null,
    description: catalog.description ?? null,
    access: catalog.access ?? null,
    requires: catalog.requires,
    resources: catalog.resources,
  };
  return JSON.stringify(canonical);
}
export interface Transport {
  catalog(identity: Ref): Promise<Catalog>;
  download(resource: Ref): Promise<Blob>;
}
export async function discover(
  transport: Transport,
  identity: Ref,
  cache?: DownloadCache,
): Promise<Collection> {
  const catalog = validateCatalog(await transport.catalog(identity));
  if (!matches(identity, catalog)) throw Error('Unexpected collection revision');
  return collection(
    catalog,
    (d) => {
      const download = () => transport.download(reference(d));
      return cache && d.audience === 'client' ? cache.fetch(d, download) : download();
    },
    'transient',
  );
}
