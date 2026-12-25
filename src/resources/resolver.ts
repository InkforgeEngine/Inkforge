import {
  collection,
  matches,
  resolveResourceId,
  sha256,
  validateCatalog,
  type Audience,
  type Catalog,
  type Collection,
  type Descriptor,
  type Kind,
  type Ref,
  type ResourceCapabilities,
  type ResourceId,
} from './catalog';
import { capabilitiesForBlob, capabilitiesEqual } from './capabilities';
type Entry = { descriptor: Descriptor; source: Collection };
export type Resolved = { descriptor: Descriptor; data: Blob };
export type Decoder<T> = (resource: Resolved) => Promise<T>;
const refKey = (ref: Ref) => `${ref.id}@${ref.revision}`;

/**
 * Optional memory cache shared by multiple scoped resolvers. Keys are verified
 * content digests, so consumers resolving different collection revisions but
 * identical bytes share the same cached value. Bytes are bounded by maxBytes;
 * in-flight loads are coalesced and failures are never retained.
 */
export class ResourceSharedCache {
  private inflight = new Map<string, Promise<Blob>>();
  private values = new Map<string, { data: Blob; size: number }>();
  private used = 0;
  constructor(readonly maxBytes = 64 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw Error('Shared resource cache maxBytes must be a non-negative integer');
    }
  }
  get(key: string, load: () => Promise<Blob>, expectedSize?: number): Promise<Blob> {
    const hit = this.values.get(key);
    if (hit) {
      // LRU refresh.
      this.values.delete(key);
      this.values.set(key, hit);
      return Promise.resolve(hit.data);
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const result = load()
      .then((data) => {
        if (expectedSize !== undefined && data.size !== expectedSize) {
          throw Error('Size mismatch ' + key);
        }
        if (data.size > 0 && data.size <= this.maxBytes) {
          const existing = this.values.get(key);
          if (existing) this.used -= existing.size;
          this.values.set(key, { data, size: data.size });
          this.used += data.size;
          while (this.used > this.maxBytes) {
            const oldest = this.values.entries().next().value as [string, { data: Blob; size: number }] | undefined;
            if (!oldest) break;
            this.values.delete(oldest[0]);
            this.used -= oldest[1].size;
          }
        }
        return data;
      })
      .finally(() => {
        if (this.inflight.get(key) === result) this.inflight.delete(key);
      });
    this.inflight.set(key, result);
    return result;
  }
  stats() {
    return { used: this.used, maxBytes: this.maxBytes, entries: this.values.size, inflight: this.inflight.size };
  }
  clear() {
    this.inflight.clear();
    this.values.clear();
    this.used = 0;
  }
}

/**
 * Resolver mounted with immutable collection snapshots. Multiple revisions of
 * one logical ID can coexist; exact `Ref`s always resolve their pinned
 * revision. Bare ID lookups select the preferred (first current) revision.
 */
export class Resources {
  private catalogs = new Map<ResourceId, Catalog>();
  private entries = new Map<string, Entry>();
  private preferred = new Map<string, string>();
  private bytes = new Map<string, Promise<Blob>>();
  private decoded = new Map<Decoder<unknown>, Map<string, Promise<unknown>>>();
  private verifiedCapabilities = new Map<string, Promise<ResourceCapabilities | undefined>>();
  constructor(
    readonly audience: Audience = 'client',
    readonly shared?: ResourceSharedCache,
  ) {}
  list(kind?: Kind) {
    const out: Descriptor[] = [];
    for (const entry of this.entries.values()) {
      if (this.preferred.get(entry.descriptor.id) !== refKey(entry.descriptor)) continue;
      if (!kind || entry.descriptor.kind === kind) out.push(entry.descriptor);
    }
    return out;
  }
  listAll(kind?: Kind) {
    return Array.from(this.entries.values(), (e) => e.descriptor).filter(
      (d) => !kind || d.kind === kind,
    );
  }
  revisionsOf(id: string) {
    const rid = resolveResourceId(id);
    return Array.from(this.entries.values(), (e) => e.descriptor).filter(
      (descriptor) => descriptor.id === rid,
    );
  }
  describe(ref: Ref | ResourceId | string) {
    const isString = typeof ref === 'string';
    const id = resolveResourceId(isString ? (ref as string) : (ref as Ref).id);
    const key = isString ? this.preferred.get(id) : refKey({ ...(ref as Ref), id });
    const entry = key ? this.entries.get(key) : undefined;
    const normalized = isString ? id : { ...(ref as Ref), id };
    if (!entry || (!isString && !matches(normalized as Ref, entry.descriptor)))
      throw Error('Unavailable resource or revision ' + id);
    return entry.descriptor;
  }
  /** Mounted collection metadata, without exposing its backing provider. */
  catalog(id: string): Catalog | undefined {
    return this.catalogs.get(resolveResourceId(id));
  }
  /** A mounted collection view for composing a fresh resolver (e.g. download validation). */
  collection(id: string): Collection | undefined {
    const catalog = this.catalog(id);
    if (!catalog) return undefined;
    return collection(catalog, (d) => this.read(d));
  }
  mount(source: Collection, options: { editable?: boolean } = {}) {
    const catalog = validateCatalog(source.catalog, options.editable);
    if (this.catalogs.has(catalog.id)) throw Error('Collection already mounted ' + catalog.id);
    for (const req of catalog.requires) {
      const installed = this.catalogs.get(req.id);
      if (!installed || !matches(req, installed))
        throw Error('Required collection ' + req.id + '@' + req.revision);
    }
    const selected = catalog.resources.filter(
      (d) => this.audience === 'server' || d.audience === 'client',
    );
    const incoming = new Map(selected.map((d) => [refKey(d), d]));
    const done = new Set<string>(),
      visiting = new Set<string>();
    const visit = (d: Descriptor) => {
      const key = refKey(d);
      if (done.has(key)) return;
      if (this.entries.has(key)) throw Error('Resource revision collision ' + key);
      if (visiting.has(key) || visiting.size >= 512)
        throw Error('Cyclic or too deep dependency ' + key);
      visiting.add(key);
      for (const dep of d.dependencies) {
        const local = incoming.get(refKey(dep));
        const entry = this.entries.get(refKey(dep));
        const target = local ?? entry?.descriptor;
        if (!target || !matches(dep, target))
          throw Error('Missing or incompatible dependency ' + dep.id + '@' + dep.revision);
        if (d.audience === 'client' && target.audience === 'server')
          throw Error('Client cannot depend on private resource');
        if (local) visit(local);
        else if (!catalog.requires.some((r) => r.id === entry!.source.catalog.id))
          throw Error('Undeclared collection dependency ' + dep.id);
      }
      visiting.delete(key);
      done.add(key);
    };
    for (const d of selected) visit(d);
    const bound = collection(catalog, (d) => source.read(d), source.retention);
    for (const descriptor of selected) {
      const key = refKey(descriptor);
      this.entries.set(key, { source: bound, descriptor });
      if (!this.preferred.has(descriptor.id)) this.preferred.set(descriptor.id, key);
    }
    this.catalogs.set(catalog.id, catalog);
    return selected;
  }
  /**
   * Replace a previously mounted catalog in place after validating the new
   * snapshot. Used by long-lived gateway sessions when authorized discovery
   * metadata changes; entries from other catalogs are preserved.
   */
  replace(source: Collection) {
    const catalog = validateCatalog(source.catalog);
    const id = catalog.id;
    if (!this.catalogs.has(id)) return this.mount(source);
    for (const [cid, mounted] of this.catalogs) {
      if (cid !== id && mounted.requires.some((req) => req.id === id)) {
        throw Error(`Catalog ${id} is required by ${cid}`);
      }
    }
    const previousCatalogs = new Map(this.catalogs);
    const previousEntries = new Map(this.entries);
    const previousPreferred = new Map(this.preferred);
    for (const [key, entry] of [...this.entries]) {
      if (entry.source.catalog.id === id) this.entries.delete(key);
    }
    for (const [rid, key] of [...this.preferred]) {
      if (!this.entries.has(key)) this.preferred.delete(rid);
    }
    this.catalogs.delete(id);
    try {
      return this.mount(source);
    } catch (error) {
      this.catalogs = previousCatalogs;
      this.entries = previousEntries;
      this.preferred = previousPreferred;
      throw error;
    }
  }
  /** Remove a mounted catalog whose entries are not required by another catalog. */
  unmount(catalogId: string) {
    const id = resolveResourceId(catalogId);
    if (!this.catalogs.has(id)) return 0;
    for (const [cid, mounted] of this.catalogs) {
      if (cid !== id && mounted.requires.some((req) => req.id === id)) {
        throw Error(`Catalog ${id} is required by ${cid}`);
      }
    }
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.source.catalog.id === id) {
        this.entries.delete(key);
        removed++;
      }
    }
    for (const [rid, key] of [...this.preferred]) {
      if (!this.entries.has(key)) this.preferred.delete(rid);
    }
    this.catalogs.delete(id);
    return removed;
  }
  /** Dependency-first discovery without fetching payloads. */
  plan(root: Ref | ResourceId | string) {
    const order = new Map<string, Descriptor>();
    const visit = (d: Descriptor) => {
      const key = refKey(d);
      if (order.has(key)) return;
      for (const ref of d.dependencies) visit(this.describe(ref));
      order.set(key, d);
    };
    visit(this.describe(root));
    return [...order.values()];
  }
  async read(ref: Ref | ResourceId | string): Promise<Blob> {
    const d = this.describe(ref),
      entry = this.entries.get(refKey(d))!;
    const load = async () => {
      const blob = await entry.source.read(d);
      if (d.size !== undefined && blob.size !== d.size) throw Error('Size mismatch ' + d.id);
      if (d.sha256 && (await sha256(blob)) !== d.sha256) throw Error('Hash mismatch ' + d.id);
      return blob;
    };
    if (!d.sha256) return load();
    const key = d.sha256;
    let result = this.bytes.get(key);
    if (!result) {
      if (this.shared) {
        result = this.shared.get(key, load, d.size);
      } else {
        result = load().catch((err) => {
          if (this.bytes.get(key) === result) this.bytes.delete(key);
          throw err;
        });
        this.bytes.set(key, result);
        if (entry.source.retention === 'transient')
          void result.then(
            () => {
              if (this.bytes.get(key) === result) this.bytes.delete(key);
            },
            () => {},
          );
      }
    }
    const data = await result;
    if (d.size !== undefined && data.size !== d.size) throw Error('Size mismatch ' + d.id);
    return data;
  }
  /**
   * Return declared capability metadata, optionally recomputing it from the
   * payload. `trusted` lets hosts skip payload reads only for sources whose
   * metadata is already bound by a trusted index (for example engine content).
   */
  async capabilities(
    ref: Ref | ResourceId | string,
    options: { verify?: boolean; trusted?: (descriptor: Descriptor) => boolean } = {},
  ): Promise<ResourceCapabilities | undefined> {
    const d = this.describe(ref);
    if (!options.verify) return d.capabilities;
    if (d.capabilities && options.trusted?.(d)) return d.capabilities;
    const verifiable =
      d.kind === 'model' ||
      d.kind === 'texture' ||
      d.kind === 'binary' ||
      d.kind === 'content';
    if (!verifiable) return d.capabilities;
    const key = `${d.id}@${d.sha256 ?? d.revision}`;
    const cached = this.verifiedCapabilities.get(key);
    if (cached) return cached;
    const check = (async () => {
      const blob = await this.read(d);
      const computed = await capabilitiesForBlob(d.id, d.kind, blob);
      if (d.capabilities && (!computed || !capabilitiesEqual(d.capabilities, computed))) {
        throw Error(`Capability metadata mismatch for ${d.id}`);
      }
      return computed ?? d.capabilities;
    })().catch((error) => {
      this.verifiedCapabilities.delete(key);
      throw error;
    });
    this.verifiedCapabilities.set(key, check);
    return check;
  }
  async resolve(root: Ref | ResourceId | string) {
    return Promise.all(
      this.plan(root).map(async (descriptor) => ({ descriptor, data: await this.read(descriptor) })),
    );
  }
  /** Cache decoded plain data, never mutable instances or failed loads. */
  async decode<T>(ref: Ref | ResourceId | string, decoder: Decoder<T>): Promise<T> {
    const d = this.describe(ref);
    const run = async () => decoder({ descriptor: d, data: await this.read(d) });
    if (!d.sha256) return run();
    let cache = this.decoded.get(decoder);
    if (!cache) {
      cache = new Map();
      this.decoded.set(decoder, cache);
    }
    const key = `${d.id}@${d.sha256 ?? d.revision}`;
    let value = cache.get(key);
    if (!value) {
      value = run().catch((err) => {
        cache.delete(key);
        throw err;
      });
      cache.set(key, value);
    }
    return structuredClone((await value) as T);
  }
  clearCache() {
    this.bytes.clear();
    this.decoded.clear();
    this.verifiedCapabilities.clear();
  }
}
