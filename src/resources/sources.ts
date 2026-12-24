import {
  matches,
  namespaceOf,
  publisherId,
  reference,
  resourceId,
  resourceKinds,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type Descriptor,
  type Kind,
  type PublisherId,
  type Ref,
  type ResourceId,
} from './catalog';
import { verifyDescriptorCapabilities } from './capabilities';
import { openAssetPack } from './directory';
import type { EngineContentRuntime } from './engineContent';

export type SourceKind = 'local' | 'pack' | 'engine' | 'http' | 'collection';

/** Operator-configured authority for a content source. */
export interface SourceTrust {
  /** Publisher identity proven by this trusted source configuration. */
  readonly publisher: PublisherId;
  /** Namespaces (the part before `:`) this source may publish. */
  readonly namespaces: readonly string[];
  /** Optional restriction to exact collection identities. */
  readonly collections?: readonly ResourceId[];
  readonly allowedKinds?: readonly Kind[];
  readonly allowServerResources?: boolean;
  readonly allowExecution?: boolean;
}

export interface SourceCollectionEntry {
  readonly ref: Ref;
}

/** Thin provider boundary over local packs, engine content and hosted publishers. */
export interface ContentSource {
  readonly id: string;
  readonly kind: SourceKind;
  readonly publisher: PublisherId;
  readonly trust: SourceTrust;
  /** Local unpublished/editable snapshots may omit immutable size/digest fields. */
  readonly editable?: boolean;
  /** Metadata discovery only: never read resource payloads. */
  discover(signal?: AbortSignal): Promise<readonly SourceCollectionEntry[]>;
  /** Fetch and validate a collection catalog; never read resource payloads. */
  catalog(identity: Ref, signal?: AbortSignal): Promise<Catalog>;
  /** Read one declared resource payload. The caller verifies size/digest and authorizes use. */
  read(descriptor: Descriptor, signal?: AbortSignal): Promise<Blob>;
  /** Drop cached publisher index/catalog discovery metadata. */
  clearCache?(): void;
}

const namespacePattern = /^[a-z][a-z0-9.-]{0,63}$/;

export function validateSourceTrust(raw: SourceTrust): SourceTrust {
  if (!raw || typeof raw !== 'object') throw Error('Invalid source trust configuration');
  const publisher = publisherId(raw.publisher);
  if (!Array.isArray(raw.namespaces) || !raw.namespaces.length || raw.namespaces.length > 64) {
    throw Error('Source trust requires between 1 and 64 namespace authorities');
  }
  const namespaces: string[] = [];
  for (const rawNamespace of raw.namespaces) {
    if (typeof rawNamespace !== 'string' || !namespacePattern.test(rawNamespace)) {
      throw Error(`Invalid namespace authority: ${String(rawNamespace)}`);
    }
    if (namespaces.includes(rawNamespace)) {
      throw Error(`Duplicate namespace authority: ${rawNamespace}`);
    }
    if (rawNamespace === 'engine' && publisher !== 'inkforge') {
      throw Error('The engine namespace is reserved for the trusted Inkforge engine publisher');
    }
    namespaces.push(rawNamespace);
  }
  let collections: readonly ResourceId[] | undefined;
  if (raw.collections !== undefined) {
    if (!Array.isArray(raw.collections) || raw.collections.length > 1024) {
      throw Error('Invalid trusted collection list');
    }
    collections = Object.freeze(raw.collections.map((entry) => resourceId(entry)));
    if (new Set(collections).size !== collections.length) {
      throw Error('Duplicate trusted collection identity');
    }
  }
  let allowedKinds: readonly Kind[] | undefined;
  if (raw.allowedKinds !== undefined) {
    if (
      !Array.isArray(raw.allowedKinds) ||
      raw.allowedKinds.length === 0 ||
      raw.allowedKinds.some((kind) => !resourceKinds.includes(kind))
    ) {
      throw Error('Invalid trusted resource kind list');
    }
    allowedKinds = Object.freeze([...raw.allowedKinds]);
  }
  if (raw.allowServerResources !== undefined && typeof raw.allowServerResources !== 'boolean') {
    throw Error('Invalid allowServerResources trust setting');
  }
  if (raw.allowExecution !== undefined && typeof raw.allowExecution !== 'boolean') {
    throw Error('Invalid allowExecution trust setting');
  }
  return Object.freeze({
    publisher,
    namespaces: Object.freeze(namespaces),
    ...(collections ? { collections } : {}),
    ...(allowedKinds ? { allowedKinds } : {}),
    allowServerResources: raw.allowServerResources ?? false,
    allowExecution: raw.allowExecution ?? false,
  });
}

/**
 * Enforce operator-configured namespace/publisher authority. A catalog's
 * self-declared publisher field is a claim that must match the trusted source;
 * it is never accepted as proof on its own.
 */
export function assertCatalogAuthority(
  trust: SourceTrust,
  catalog: Catalog,
  options: { requirePublisherDeclaration?: boolean; editable?: boolean } = {},
): void {
  const validated = validateCatalog(catalog, options.editable === true);
  if (validated.publisher !== undefined && validated.publisher !== trust.publisher) {
    throw Error(
      `Publisher mismatch for ${validated.id}: catalog claims "${validated.publisher}", ` +
        `trusted source is "${trust.publisher}"`,
    );
  }
  if (options.requirePublisherDeclaration && validated.publisher === undefined) {
    throw Error(`Catalog ${validated.id} must declare publisher "${trust.publisher}"`);
  }
  const namespaces = new Set(trust.namespaces);
  const collectionNamespace = namespaceOf(validated.id);
  if (!namespaces.has(collectionNamespace)) {
    throw Error(
      `Publisher "${trust.publisher}" is not authorized for collection namespace ` +
        `"${collectionNamespace}" (${validated.id})`,
    );
  }
  if (trust.collections && !trust.collections.includes(validated.id)) {
    throw Error(`Collection ${validated.id} is not in the trusted source's collection allowlist`);
  }
  for (const descriptor of validated.resources) {
    const namespace = namespaceOf(descriptor.id);
    if (!namespaces.has(namespace)) {
      throw Error(
        `Publisher "${trust.publisher}" is not authorized for resource namespace ` +
          `"${namespace}" (${descriptor.id})`,
      );
    }
    if (descriptor.audience === 'server' && !trust.allowServerResources) {
      throw Error(
        `Trusted source "${trust.publisher}" is not authorized to publish server resource ` +
          `${descriptor.id}`,
      );
    }
    if (trust.allowedKinds && !trust.allowedKinds.includes(descriptor.kind)) {
      throw Error(`Resource ${descriptor.id} has kind "${descriptor.kind}" outside source trust`);
    }
  }
}

export function validateTrustedSources(sources: readonly ContentSource[]): void {
  const ids = new Set<string>();
  const namespaceOwners = new Map<string, PublisherId>();
  for (const source of sources) {
    if (typeof source.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(source.id)) {
      throw Error(`Invalid content source ID: ${String(source.id)}`);
    }
    if (ids.has(source.id)) throw Error(`Duplicate content source ID "${source.id}"`);
    ids.add(source.id);
    const trust = validateSourceTrust(source.trust);
    if (trust.publisher !== source.publisher) {
      throw Error(`Content source "${source.id}" publisher does not match its trust configuration`);
    }
    for (const namespace of trust.namespaces) {
      const existing = namespaceOwners.get(namespace);
      if (existing && existing !== trust.publisher) {
        throw Error(
          `Conflicting namespace authority for "${namespace}": ` +
            `"${existing}" and "${trust.publisher}" cannot both be trusted`,
        );
      }
      namespaceOwners.set(namespace, trust.publisher);
    }
  }
}

export interface CollectionSourceConfig {
  id: string;
  kind?: SourceKind;
  collection: Collection;
  trust: SourceTrust;
  /** Skip recomputing capability metadata on reads when an index is already trusted. */
  trustDeclaredCapabilities?: boolean;
  /** Permit local unpublished collections whose descriptors omit immutable size/digest fields. */
  allowEditable?: boolean;
}

function sourceId(id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
    throw Error(`Invalid content source ID: ${String(id)}`);
  }
  return id;
}

/** Wrap an existing Collection as a trusted local/engine source. */
export function collectionSource(config: CollectionSourceConfig): ContentSource {
  const id = sourceId(config.id);
  const trust = validateSourceTrust(config.trust);
  const editable = config.allowEditable === true;
  if (config.allowEditable !== undefined && typeof config.allowEditable !== 'boolean') {
    throw Error('Invalid allowEditable source setting');
  }
  if (
    config.trustDeclaredCapabilities !== undefined &&
    typeof config.trustDeclaredCapabilities !== 'boolean'
  ) {
    throw Error('Invalid trustDeclaredCapabilities source setting');
  }
  const catalogSnapshot = validateCatalog(config.collection.catalog, editable);
  assertCatalogAuthority(trust, catalogSnapshot, { editable });
  let verified = new Set<string>();
  const ref = reference(catalogSnapshot);
  return {
    id,
    kind: config.kind ?? 'collection',
    publisher: trust.publisher,
    trust,
    ...(editable ? { editable: true } : {}),
    async discover() {
      return [{ ref }];
    },
    async catalog(identity) {
      if (!matches(identity, ref)) throw Error(`Unknown collection ${identity.id}@${identity.revision}`);
      return catalogSnapshot;
    },
    async read(descriptor) {
      const actual = catalogSnapshot.resources.find((entry) => entry.id === descriptor.id);
      if (!actual || !matches(descriptor, actual)) {
        throw Error(`Unknown resource ${descriptor.id}@${descriptor.revision}`);
      }
      const data = await config.collection.read(actual);
      if (actual.size !== undefined && data.size !== actual.size) {
        throw Error(`Size mismatch ${actual.id}`);
      }
      const digest = await sha256(data);
      if (actual.sha256 && digest !== actual.sha256) throw Error(`Hash mismatch ${actual.id}`);
      if (!config.trustDeclaredCapabilities) {
        const key = `${actual.id}@${actual.sha256 ?? `${actual.revision}:${digest}`}`;
        if (!verified.has(key)) {
          await verifyDescriptorCapabilities(actual, data);
          verified.add(key);
        }
      }
      return data;
    },
    clearCache() {
      verified = new Set();
    },
  };
}

export interface LocalSourceConfig {
  id: string;
  path: string;
  trust: SourceTrust;
  trustDeclaredCapabilities?: boolean;
}

/** Open a local directory or portable ZIP pack lazily and expose it as a trusted source. */
export function localPackSource(config: LocalSourceConfig): ContentSource {
  const id = sourceId(config.id);
  const trust = validateSourceTrust(config.trust);
  let opening: Promise<ContentSource> | undefined;
  const open = async (): Promise<ContentSource> => {
    if (!opening) {
      opening = (async () => {
        const collection = await openAssetPack(config.path, {
          allowServer: trust.allowServerResources === true,
        });
        return collectionSource({
          id,
          kind: 'local',
          collection,
          trust,
          trustDeclaredCapabilities: config.trustDeclaredCapabilities,
        });
      })().catch((error) => {
        opening = undefined;
        throw error;
      });
    }
    return opening;
  };
  return {
    id,
    kind: 'local',
    publisher: trust.publisher,
    trust,
    async discover(signal) {
      if (signal?.aborted) throw signal.reason ?? Error('Aborted');
      return (await open()).discover(signal);
    },
    async catalog(identity, signal) {
      if (signal?.aborted) throw signal.reason ?? Error('Aborted');
      return (await open()).catalog(identity, signal);
    },
    async read(descriptor, signal) {
      if (signal?.aborted) throw signal.reason ?? Error('Aborted');
      return (await open()).read(descriptor, signal);
    },
    clearCache() {
      opening = undefined;
    },
  };
}

/** Wrap the globally bundled engine content runtime as a normal trusted provider. */
export function engineSource(
  runtime: EngineContentRuntime,
  options: { id?: string; trustDeclaredCapabilities?: boolean } = {},
): ContentSource {
  return collectionSource({
    id: options.id ?? 'engine',
    kind: 'engine',
    collection: runtime.collection,
    trust: {
      publisher: 'inkforge',
      namespaces: ['engine'],
      allowServerResources: true,
      allowExecution: false,
    },
    trustDeclaredCapabilities: options.trustDeclaredCapabilities ?? true,
  });
}

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_DEFAULT_RESOURCE_BYTES = 32 * 1024 * 1024;
const MAX_RESOURCE_BYTES_LIMIT = 256 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 120_000;

export interface HttpSourceConfig {
  id: string;
  baseUrl: string;
  trust: SourceTrust;
  /** Relative index path under baseUrl. Defaults to `index.json`. */
  indexFile?: string;
  /** Optional injected fetch implementation, used by tests/hosts. */
  fetcher?: Fetcher;
  timeoutMs?: number;
  maxResourceBytes?: number;
  /** Redirects are denied by default; same-origin/base-path redirects may be enabled. */
  allowSameOriginRedirects?: boolean;
  /** Bound on parsed catalog metadata cached by this source (default 64). */
  maxCachedCatalogs?: number;
}

interface PublisherIndexEntry {
  readonly ref: Ref;
  readonly catalog: string;
  readonly catalogSha256: string;
  readonly catalogUrl: URL;
}

interface PublisherIndex {
  readonly publisher: PublisherId;
  readonly entries: readonly PublisherIndexEntry[];
}

function parseHttpBase(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error('Invalid HTTP content source base URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Error('HTTP content sources require an http(s) URL');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw Error('HTTP content source URL cannot include credentials, query or fragment');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function decodeSafeSegment(raw: string, label: string): string {
  if (!raw.length || raw.length > 200) throw Error(`Invalid ${label} path segment`);
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw Error(`Malformed percent-encoding in ${label}`);
  }
  if (
    !decoded ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.includes('?') ||
    decoded.includes('#')
  ) {
    throw Error(`Invalid ${label} path`);
  }
  return decoded;
}

function resolveUnderBase(base: URL, relativePath: string, label: string): URL {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.length > 512 ||
    relativePath.includes('\\') ||
    relativePath.includes('\0') ||
    relativePath.includes('?') ||
    relativePath.includes('#') ||
    relativePath.startsWith('/') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relativePath)
  ) {
    throw Error(`Invalid ${label} path: ${String(relativePath)}`);
  }
  const parts = relativePath.split('/');
  if (parts.some((part) => !part)) throw Error(`Invalid ${label} path: ${relativePath}`);
  parts.forEach((part) => decodeSafeSegment(part, label));
  const resolved = new URL(relativePath, base);
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
    throw Error(`${label} path escapes the configured publisher base URL`);
  }
  return resolved;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup(): void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason ?? Error('Request aborted'));
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason ?? Error('Request aborted'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(Error(`Request timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

function abortError(signal: AbortSignal, label: string): Error {
  const reason = signal.reason;
  return reason instanceof Error ? reason : Error(`${label} aborted`);
}

function throwIfAborted(signal: AbortSignal | undefined, label: string): void {
  if (signal?.aborted) throw abortError(signal, label);
}

/** Honor one caller's cancellation without cancelling a shared underlying metadata fetch. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, label: string): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal, label));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError(signal, label));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function readBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Blob> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw Error(`${label} exceeds ${maxBytes} byte limit`);
    }
  }
  if (!response.body) {
    const blob = await response.blob();
    if (blob.size > maxBytes) throw Error(`${label} exceeds ${maxBytes} byte limit`);
    return blob;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw Error(`${label} exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value.slice());
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks);
}

async function fetchBounded(
  base: URL,
  url: URL,
  options: {
    fetcher: Fetcher;
    signal?: AbortSignal;
    timeoutMs: number;
    maxBytes: number;
    label: string;
    allowSameOriginRedirects: boolean;
  },
): Promise<Blob> {
  let current = url;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const combined = combineSignal(options.signal, options.timeoutMs);
    try {
      const response = await options.fetcher(current, {
        method: 'GET',
        redirect: options.allowSameOriginRedirects ? 'manual' : 'error',
        signal: combined.signal,
        headers: { Accept: 'application/json, application/octet-stream, */*' },
        cache: 'no-store',
      });
      if (response.status >= 300 && response.status < 400) {
        if (!options.allowSameOriginRedirects) {
          await response.body?.cancel().catch(() => undefined);
          throw Error(`${options.label} redirect is not allowed`);
        }
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) throw Error(`${options.label} redirect lacks a location`);
        if (redirect >= MAX_REDIRECTS) throw Error(`${options.label} redirect limit exceeded`);
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw Error(`${options.label} redirect location is invalid`);
        }
        if (
          next.origin !== base.origin ||
          !next.pathname.startsWith(base.pathname) ||
          next.username ||
          next.password ||
          next.search ||
          next.hash
        ) {
          throw Error(`${options.label} redirect escapes the trusted source origin/base`);
        }
        current = next;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw Error(`${options.label} unavailable (${response.status})`);
      }
      return await readBounded(response, options.maxBytes, options.label);
    } catch (error) {
      if (error instanceof Error && /redirect|unavailable|exceeds|timed out|aborted/i.test(error.message)) {
        throw error;
      }
      throw Error(`${options.label} failed: ${(error as Error).message}`);
    } finally {
      combined.cleanup();
    }
  }
  throw Error(`${options.label} redirect limit exceeded`);
}

function parsePublisherIndex(raw: unknown, trust: SourceTrust, base: URL): PublisherIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid publisher index');
  const doc = raw as Record<string, unknown>;
  if (doc.schema !== 1) throw Error('Unsupported publisher index schema');
  const declaredPublisher =
    typeof doc.publisher === 'string' ? publisherId(doc.publisher) : undefined;
  if (!declaredPublisher || declaredPublisher !== trust.publisher) {
    throw Error(
      `Publisher index claims "${String(doc.publisher)}", trusted source is "${trust.publisher}"`,
    );
  }
  if (!Array.isArray(doc.collections) || doc.collections.length > 1024) {
    throw Error('Invalid publisher index collections');
  }
  const entries: PublisherIndexEntry[] = [];
  const seen = new Set<string>();
  for (const rawEntry of doc.collections) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw Error('Invalid publisher index collection entry');
    }
    const entry = rawEntry as Record<string, unknown>;
    const ref = reference({
      id: resourceId(String(entry.id ?? '')),
      revision: String(entry.revision ?? ''),
    });
    const namespace = namespaceOf(ref.id);
    if (!trust.namespaces.includes(namespace)) {
      throw Error(
        `Publisher "${trust.publisher}" index lists unauthorized namespace "${namespace}"`,
      );
    }
    if (trust.collections && !trust.collections.includes(ref.id)) {
      throw Error(`Collection ${ref.id} is outside the trusted collection allowlist`);
    }
    if (typeof entry.catalog !== 'string') {
      throw Error(`Publisher index entry ${ref.id} lacks a catalog path`);
    }
    if (typeof entry.catalogSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.catalogSha256)) {
      throw Error(`Invalid or missing catalog digest for ${ref.id}`);
    }
    const catalogSha256 = entry.catalogSha256;
    const catalogUrl = resolveUnderBase(base, entry.catalog, `catalog for ${ref.id}`);
    const key = `${ref.id}@${ref.revision}`;
    if (seen.has(key)) throw Error(`Duplicate publisher index collection ${key}`);
    seen.add(key);
    entries.push({ ref, catalog: entry.catalog, catalogSha256, catalogUrl });
  }
  return { publisher: declaredPublisher, entries };
}

/**
 * Independently hosted static HTTP publisher.
 *
 * Minimal layout under `baseUrl`:
 *   index.json
 *     { schema: 1, publisher, collections: [{ id, revision, catalog, catalogSha256? }] }
 *   <catalog path> -> published Catalog JSON (matching index id/revision)
 *   resources/<sha256> -> exact digest-addressed resource bytes
 */
export function httpPublisherSource(config: HttpSourceConfig): ContentSource {
  const id = sourceId(config.id);
  const trust = validateSourceTrust(config.trust);
  const base = parseHttpBase(config.baseUrl);
  const fetcher = config.fetcher ?? fetch;
  const indexUrl = resolveUnderBase(base, config.indexFile ?? 'index.json', 'publisher index');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS) {
    throw Error(`Invalid HTTP source timeout (100-${MAX_TIMEOUT_MS} ms)`);
  }
  const maxResourceBytes = config.maxResourceBytes ?? MAX_DEFAULT_RESOURCE_BYTES;
  if (
    !Number.isSafeInteger(maxResourceBytes) ||
    maxResourceBytes < 0 ||
    maxResourceBytes > MAX_RESOURCE_BYTES_LIMIT
  ) {
    throw Error(`Invalid HTTP source maxResourceBytes (0-${MAX_RESOURCE_BYTES_LIMIT})`);
  }
  const allowSameOriginRedirects = config.allowSameOriginRedirects ?? false;
  if (typeof allowSameOriginRedirects !== 'boolean') {
    throw Error('Invalid allowSameOriginRedirects setting');
  }
  const maxCachedCatalogs = config.maxCachedCatalogs ?? 64;
  if (
    !Number.isSafeInteger(maxCachedCatalogs) ||
    maxCachedCatalogs < 1 ||
    maxCachedCatalogs > 1024
  ) {
    throw Error('Invalid HTTP source maxCachedCatalogs (1-1024)');
  }
  let indexPromise: Promise<PublisherIndex> | undefined;
  let catalogCache = new Map<string, Promise<Catalog>>();
  let verified = new Set<string>();

  const getIndex = (): Promise<PublisherIndex> => {
    if (!indexPromise) {
      indexPromise = (async () => {
        const blob = await fetchBounded(base, indexUrl, {
          fetcher,
          timeoutMs,
          maxBytes: MAX_INDEX_BYTES,
          label: `Publisher index for ${id}`,
          allowSameOriginRedirects,
        });
        let raw: unknown;
        try {
          raw = JSON.parse(await blob.text());
        } catch {
          throw Error(`Malformed publisher index JSON for ${id}`);
        }
        return parsePublisherIndex(raw, trust, base);
      })().catch((error) => {
        indexPromise = undefined;
        throw error;
      });
    }
    return indexPromise;
  };

  const readDescriptor = async (descriptor: Descriptor, signal?: AbortSignal): Promise<Blob> => {
    throwIfAborted(signal, `Resource ${descriptor.id}`);
    const ref = reference(descriptor);
    if (!ref.sha256) throw Error(`Resource ${ref.id} lacks a digest`);
    const url = resolveUnderBase(base, `resources/${ref.sha256}`, 'resource');
    const blob = await fetchBounded(base, url, {
      fetcher,
      signal,
      timeoutMs,
      maxBytes: maxResourceBytes,
      label: `Resource ${ref.id}`,
      allowSameOriginRedirects,
    });
    throwIfAborted(signal, `Resource ${ref.id}`);
    if (descriptor.size !== undefined && blob.size !== descriptor.size) {
      throw Error(`Size mismatch ${ref.id}`);
    }
    if ((await sha256(blob)) !== ref.sha256) throw Error(`Hash mismatch ${ref.id}`);
    const verifiedKey = `${descriptor.id}@${ref.sha256}`;
    if (!verified.has(verifiedKey)) {
      await verifyDescriptorCapabilities(descriptor, blob);
      verified.add(verifiedKey);
    }
    return blob;
  };

  return {
    id,
    kind: 'http',
    publisher: trust.publisher,
    trust,
    async discover(signal) {
      throwIfAborted(signal, `Source ${id} discovery`);
      const index = await withAbort(getIndex(), signal, `Source ${id} discovery`);
      throwIfAborted(signal, `Source ${id} discovery`);
      return index.entries.map((entry) => ({ ref: entry.ref }));
    },
    async catalog(identity, signal) {
      throwIfAborted(signal, `Catalog ${identity.id}`);
      const ref = reference(identity);
      const key = `${ref.id}@${ref.revision}`;
      const cached = catalogCache.get(key);
      if (cached) {
        catalogCache.delete(key);
        catalogCache.set(key, cached);
        return withAbort(cached, signal, `Catalog ${ref.id}`);
      }
      const loading = (async () => {
        const index = await getIndex();
        const entry = index.entries.find(
          (item) => item.ref.id === ref.id && item.ref.revision === ref.revision,
        );
        if (!entry) {
          throw Error(`Source "${id}" does not publish ${ref.id}@${ref.revision}`);
        }
        const blob = await fetchBounded(base, entry.catalogUrl, {
          fetcher,
          timeoutMs,
          maxBytes: MAX_CATALOG_BYTES,
          label: `Catalog for ${ref.id}`,
          allowSameOriginRedirects,
        });
        if ((await sha256(blob)) !== entry.catalogSha256) {
          throw Error(`Catalog digest mismatch for ${ref.id}`);
        }
        let raw: unknown;
        try {
          raw = JSON.parse(await blob.text());
        } catch {
          throw Error(`Malformed catalog JSON for ${ref.id}`);
        }
        const catalog = validateCatalog(raw as Catalog);
        if (!matches(ref, catalog)) {
          throw Error(`Catalog ${ref.id} returned unexpected revision ${catalog.revision}`);
        }
        assertCatalogAuthority(trust, catalog, { requirePublisherDeclaration: true });
        return catalog;
      })().catch((error) => {
        catalogCache.delete(key);
        throw error;
      });
      catalogCache.set(key, loading);
      while (catalogCache.size > maxCachedCatalogs) {
        const oldest = catalogCache.keys().next().value as string | undefined;
        if (!oldest || oldest === key) break;
        catalogCache.delete(oldest);
      }
      return withAbort(loading, signal, `Catalog ${ref.id}`);
    },
    read: readDescriptor,
    clearCache() {
      indexPromise = undefined;
      catalogCache = new Map();
      verified = new Set();
    },
  };
}

export type ContentSourceConfig =
  | {
      readonly id: string;
      readonly kind: 'local';
      readonly path: string;
      readonly trust: SourceTrust;
      readonly trustDeclaredCapabilities?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'http';
      readonly baseUrl: string;
      readonly trust: SourceTrust;
      readonly indexFile?: string;
      readonly timeoutMs?: number;
      readonly maxResourceBytes?: number;
      readonly allowSameOriginRedirects?: boolean;
      readonly maxCachedCatalogs?: number;
    }
  | {
      readonly id: string;
      readonly kind: 'engine';
      readonly trust?: SourceTrust;
      readonly trustDeclaredCapabilities?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'collection';
      readonly collection: Collection;
      readonly trust: SourceTrust;
      readonly trustDeclaredCapabilities?: boolean;
    };

export interface CreateContentSourceOptions {
  readonly engineContent?: EngineContentRuntime;
}

/** Instantiate a trusted source from operator/application configuration. */
export function createContentSource(
  config: ContentSourceConfig,
  options: CreateContentSourceOptions = {},
): ContentSource {
  if (!config || typeof config !== 'object') throw Error('Invalid content source configuration');
  const id = sourceId(config.id);
  switch (config.kind) {
    case 'local':
      if (typeof config.path !== 'string' || !config.path) throw Error('Local source requires a path');
      return localPackSource({
        id,
        path: config.path,
        trust: config.trust,
        trustDeclaredCapabilities: config.trustDeclaredCapabilities,
      });
    case 'http':
      if (typeof config.baseUrl !== 'string' || !config.baseUrl) {
        throw Error('HTTP source requires a baseUrl');
      }
      return httpPublisherSource({
        id,
        baseUrl: config.baseUrl,
        trust: config.trust,
        indexFile: config.indexFile,
        timeoutMs: config.timeoutMs,
        maxResourceBytes: config.maxResourceBytes,
        allowSameOriginRedirects: config.allowSameOriginRedirects,
        maxCachedCatalogs: config.maxCachedCatalogs,
      });
    case 'engine': {
      if (!options.engineContent) throw Error('Engine content source requires an engine content runtime');
      return collectionSource({
        id,
        kind: 'engine',
        collection: options.engineContent.collection,
        trust:
          config.trust ??
          validateSourceTrust({
            publisher: 'inkforge',
            namespaces: ['engine'],
            allowServerResources: true,
            allowExecution: false,
          }),
        trustDeclaredCapabilities: config.trustDeclaredCapabilities ?? true,
      });
    }
    case 'collection':
      if (!config.collection) throw Error('Collection source requires a collection');
      return collectionSource({
        id,
        kind: 'collection',
        collection: config.collection,
        trust: config.trust,
        trustDeclaredCapabilities: config.trustDeclaredCapabilities,
      });
    default:
      throw Error(`Unknown content source kind: ${String((config as { kind?: unknown }).kind)}`);
  }
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}

function parseRawTrust(raw: unknown): SourceTrust {
  const value = plainRecord(raw, 'source trust');
  if (!Array.isArray(value.namespaces) || value.namespaces.some((entry) => typeof entry !== 'string')) {
    throw Error('Invalid source trust namespaces');
  }
  if (
    value.collections !== undefined &&
    (!Array.isArray(value.collections) || value.collections.some((entry) => typeof entry !== 'string'))
  ) {
    throw Error('Invalid source trust collections');
  }
  if (
    value.allowedKinds !== undefined &&
    (!Array.isArray(value.allowedKinds) || value.allowedKinds.some((entry) => typeof entry !== 'string'))
  ) {
    throw Error('Invalid source trust allowedKinds');
  }
  return validateSourceTrust({
    publisher: String(value.publisher ?? ''),
    namespaces: value.namespaces as string[],
    ...(value.collections ? { collections: value.collections as ResourceId[] } : {}),
    ...(value.allowedKinds ? { allowedKinds: value.allowedKinds as Kind[] } : {}),
    ...(value.allowServerResources !== undefined
      ? { allowServerResources: value.allowServerResources as boolean }
      : {}),
    ...(value.allowExecution !== undefined
      ? { allowExecution: value.allowExecution as boolean }
      : {}),
  });
}

/** Parse a bounded operator source list (JSON/YAML object) into validated configurations. */
export function parseContentSourceConfigs(raw: unknown): ContentSourceConfig[] {
  if (!Array.isArray(raw) || raw.length > 64) throw Error('Invalid content source list');
  const configs: ContentSourceConfig[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const value = plainRecord(item, 'content source configuration');
    const id = sourceId(value.id as string);
    if (ids.has(id)) throw Error(`Duplicate content source ID "${id}"`);
    ids.add(id);
    const kind = value.kind;
    if (kind === 'engine') {
      configs.push({
        id,
        kind: 'engine',
        ...(value.trust !== undefined ? { trust: parseRawTrust(value.trust) } : {}),
        ...(typeof value.trustDeclaredCapabilities === 'boolean'
          ? { trustDeclaredCapabilities: value.trustDeclaredCapabilities }
          : {}),
      });
      continue;
    }
    const trust = parseRawTrust(value.trust);
    if (kind === 'local') {
      if (typeof value.path !== 'string' || !value.path) throw Error(`Local source "${id}" lacks path`);
      configs.push({
        id,
        kind: 'local',
        path: value.path,
        trust,
        ...(typeof value.trustDeclaredCapabilities === 'boolean'
          ? { trustDeclaredCapabilities: value.trustDeclaredCapabilities }
          : {}),
      });
      continue;
    }
    if (kind === 'http') {
      if (typeof value.baseUrl !== 'string' || !value.baseUrl) {
        throw Error(`HTTP source "${id}" lacks baseUrl`);
      }
      configs.push({
        id,
        kind: 'http',
        baseUrl: value.baseUrl,
        trust,
        ...(typeof value.indexFile === 'string' ? { indexFile: value.indexFile } : {}),
        ...(typeof value.timeoutMs === 'number' ? { timeoutMs: value.timeoutMs } : {}),
        ...(typeof value.maxResourceBytes === 'number'
          ? { maxResourceBytes: value.maxResourceBytes }
          : {}),
        ...(typeof value.allowSameOriginRedirects === 'boolean'
          ? { allowSameOriginRedirects: value.allowSameOriginRedirects }
          : {}),
        ...(typeof value.maxCachedCatalogs === 'number'
          ? { maxCachedCatalogs: value.maxCachedCatalogs }
          : {}),
      });
      continue;
    }
    throw Error(`Unknown content source kind for "${id}": ${String(kind)}`);
  }
  return configs;
}
