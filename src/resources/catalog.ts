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
  | 'content';
export type Audience = 'client' | 'server';
export type Ref = Readonly<{ id: ResourceId; revision: string; sha256?: string }>;
export type Descriptor = Ref &
  Readonly<{
    kind: Kind;
    audience: Audience;
    size?: number;
    dependencies: readonly Ref[];
  }>;
export interface Catalog {
  readonly format: 1;
  readonly id: ResourceId;
  readonly revision: string;
  readonly requires: readonly Ref[];
  readonly resources: readonly Descriptor[];
}
export interface Collection {
  readonly catalog: Catalog;
  readonly retention?: 'transient';
  read(ref: Ref): Promise<Blob>;
}
/** Host policy for collections mounted alongside bundled and editable project IDs. */
export function checkExternalNamespaces(catalog: Catalog) {
  if ([catalog, ...catalog.resources].some(({ id }) => /^(engine|project):/.test(id)))
    throw Error('Reserved namespace in ' + catalog.id);
}
export type Draft = Omit<Descriptor, 'size' | 'sha256'> & { data: Blob };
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
];
export function resourceId(value: string): ResourceId {
  if (
    typeof value !== 'string' ||
    value.length > 200 ||
    !/^([a-z][a-z0-9.-]*):[a-zA-Z0-9_-][a-zA-Z0-9._-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)*$/.test(value)
  )
    throw Error('Invalid namespaced resource ID: ' + value);
  return value as ResourceId;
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
/** Rebuild from allowed fields. Do not forward filenames or transport metadata. */
export function validateCatalog(input: Catalog, editable = false): Catalog {
  if (input.format !== 1 || !Array.isArray(input.resources) || input.resources.length > 4096)
    throw Error('Invalid catalog format');
  const { id, revision } = reference(input);
  const requires = references(input.requires);
  if (requires.some((ref) => ref.id === id || ref.sha256)) throw Error('Invalid collection dependency');
  const resources = input.resources.map((d: Descriptor) => {
    const ref = reference(d);
    if (!kinds.includes(d.kind) || !['client', 'server'].includes(d.audience))
      throw Error('Invalid descriptor ' + ref.id);
    if (!editable && (!ref.sha256 || d.size === undefined))
      throw Error('Published resource needs digest and size ' + ref.id);
    if (d.size !== undefined && (!Number.isSafeInteger(d.size) || d.size < 0))
      throw Error('Invalid byte length ' + ref.id);
    return Object.freeze({
      ...ref,
      kind: d.kind,
      audience: d.audience,
      size: d.size,
      dependencies: references(d.dependencies),
    });
  });
  if (new Set(resources.map((d) => d.id)).size !== resources.length)
    throw Error('Duplicate resource ID');
  return Object.freeze({ format: 1, id, revision, requires, resources: Object.freeze(resources) });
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
  const index = new Map(catalog.resources.map((d) => [d.id, d]));
  return {
    catalog,
    retention,
    async read(ref) {
      const d = index.get(ref.id);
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
export interface Transport {
  catalog(identity: Ref): Promise<Catalog>;
  download(resource: Ref): Promise<Blob>;
}
export async function discover(
  transport: Transport,
  identity: Ref,
  cache?: import('./cache').DownloadCache,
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
