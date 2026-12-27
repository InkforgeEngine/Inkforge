import {
  collection,
  matches,
  reference,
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
import { runtimeResourceHandle } from './runtimeRefs';
import { evaluateExportPolicySync } from './restrictions';
import type { ExportPolicy } from './catalog';

type EntrySource = { source: Collection; hidden: boolean };
type Entry = { descriptor: Descriptor; sources: Map<string, EntrySource> };
export type Resolved = { descriptor: Descriptor; data: Blob };
export type Decoder<T> = (resource: Resolved) => Promise<T>;
const refKey = (ref: Ref) => `${ref.id}@${ref.revision}`;
const MAX_DECODED_ENTRIES_PER_DECODER = 256;

function sameDescriptor(a: Descriptor, b: Descriptor) {
  return (
    a.id === b.id &&
    a.revision === b.revision &&
    a.sha256 === b.sha256 &&
    a.kind === b.kind &&
    a.audience === b.audience &&
    a.size === b.size &&
    JSON.stringify(a.dependencies) === JSON.stringify(b.dependencies) &&
    JSON.stringify(a.restrictions ?? []) === JSON.stringify(b.restrictions ?? []) &&
    JSON.stringify(a.restrictionProvenance ?? []) ===
      JSON.stringify(b.restrictionProvenance ?? [])
  );
}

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
 * revision. Bare ID lookups select the preferred revision for discovery.
 */
export class Resources {
  private catalogs = new Map<ResourceId, Catalog>();
  private hiddenCatalogs = new Set<ResourceId>();
  private entries = new Map<string, Entry>();
  private preferred = new Map<string, string>();
  private preferredExact = new Map<string, Ref>();
  private aliases = new Map<string, Ref>();
  private bytes = new Map<string, Promise<Blob>>();
  private decoded = new Map<Decoder<unknown>, Map<string, Promise<unknown>>>();
  private verifiedCapabilities = new Map<string, Promise<ResourceCapabilities | undefined>>();
  constructor(
    readonly audience: Audience = 'client',
    readonly shared?: ResourceSharedCache,
  ) {}

  private discoverable(entry: Entry) {
    return [...entry.sources.values()].some((source) => !source.hidden);
  }

  private recomputePreferred(id: string) {
    const matches = [...this.entries.entries()].filter(([, entry]) => entry.descriptor.id === id);
    if (!matches.length) {
      this.preferred.delete(id);
      return;
    }
    const pinned = this.preferredExact.get(id);
    if (pinned) {
      const key = refKey(pinned);
      if (this.entries.has(key)) {
        this.preferred.set(id, key);
        return;
      }
    }
    const visible = matches.find(([, entry]) => this.discoverable(entry));
    this.preferred.set(id, (visible ?? matches[0])![0]);
  }

  list(kind?: Kind) {
    const out: Descriptor[] = [];
    for (const entry of this.entries.values()) {
      if (this.preferred.get(entry.descriptor.id) !== refKey(entry.descriptor)) continue;
      if (!this.discoverable(entry)) continue;
      if (!kind || entry.descriptor.kind === kind) out.push(entry.descriptor);
    }
    return out;
  }
  /** All exact mounted revisions, including hidden runtime environment resources. */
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
    const alias = typeof ref === 'string' ? this.aliases.get(ref) : undefined;
    const target = alias ?? ref;
    const isString = typeof target === 'string';
    const id = resolveResourceId(isString ? target : (target as Ref).id);
    const key = isString ? this.preferred.get(id) : refKey({ ...(target as Ref), id });
    const entry = key ? this.entries.get(key) : undefined;
    const normalized = isString ? id : { ...(target as Ref), id };
    if (!entry || (!isString && !matches(normalized as Ref, entry.descriptor))) {
      if (alias && typeof ref === 'string') this.aliases.delete(ref);
      throw Error('Unavailable resource or revision ' + id);
    }
    return entry.descriptor;
  }
  /**
   * Prefer an exact mounted revision for bare-ID authoring lookups. Used while
   * Studio edits a pinned environment; runtime environment scopes use explicit
   * handles instead and never call this.
   */
  setPreferredExact(ref: Ref) {
    const descriptor = this.describe(reference(ref));
    const normalized = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    this.preferredExact.set(descriptor.id, normalized);
    this.recomputePreferred(descriptor.id);
  }

  clearPreferredExact() {
    if (!this.preferredExact.size) return;
    const ids = [...this.preferredExact.keys()];
    this.preferredExact.clear();
    for (const id of ids) this.recomputePreferred(id);
  }

  /** Bind a deterministic internal runtime handle to an already mounted exact revision. */
  bindAlias(handle: string, ref: Ref) {
    if (!/^runtime:[a-zA-Z0-9_-]+$/.test(handle)) throw Error('Invalid runtime resource handle');
    const descriptor = this.describe(ref);
    const normalized = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const existing = this.aliases.get(handle);
    if (existing) {
      if (existing.id !== normalized.id || existing.revision !== normalized.revision || existing.sha256 !== normalized.sha256) {
        throw Error('Runtime resource handle collision');
      }
      return handle;
    }
    this.aliases.set(handle, normalized);
    return handle;
  }
  /** Bind the deterministic handle for an exact mounted revision and return it. */
  async bindRuntime(ref: Ref | Descriptor): Promise<string> {
    const descriptor = this.describe(reference(ref));
    const normalized = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const handle = await runtimeResourceHandle(normalized);
    this.bindAlias(handle, normalized);
    return handle;
  }
  unbindAlias(handle: string) {
    this.aliases.delete(handle);
  }
  private pruneAliases() {
    for (const [handle, ref] of [...this.aliases]) {
      if (!this.entries.has(refKey(ref))) this.aliases.delete(handle);
    }
  }
  /** Mounted collection metadata, without exposing its backing provider. */
  catalog(id: string): Catalog | undefined {
    return this.catalogs.get(resolveResourceId(id));
  }
  /** Return a mounted collection owning the resolved exact resource revision. */
  catalogFor(ref: Ref | string): Catalog | undefined {
    const descriptor = this.describe(ref);
    const entry = this.entries.get(refKey(descriptor));
    const source = entry?.sources.values().next().value;
    return source?.source.catalog;
  }
  /** A mounted collection view for composing a fresh resolver (e.g. download validation). */
  collection(id: string): Collection | undefined {
    const catalog = this.catalog(id);
    if (!catalog) return undefined;
    return collection(catalog, (d) => this.read(d));
  }
  mount(source: Collection, options: { editable?: boolean; hidden?: boolean } = {}) {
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
      const existing = this.entries.get(key);
      if (existing && !sameDescriptor(existing.descriptor, d)) {
        throw Error('Resource revision collision ' + key);
      }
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
        else if (
          entry &&
          !catalog.requires.some((r) => entry.sources.has(r.id))
        )
          throw Error('Undeclared collection dependency ' + dep.id);
      }
      visiting.delete(key);
      done.add(key);
    };
    for (const d of selected) visit(d);
    const bound = collection(catalog, (d) => source.read(d), source.retention);
    const hidden = options.hidden === true;
    for (const descriptor of selected) {
      const key = refKey(descriptor);
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { descriptor, sources: new Map() };
        this.entries.set(key, entry);
      }
      entry.sources.set(catalog.id, { source: bound, hidden });
      this.recomputePreferred(descriptor.id);
    }
    this.catalogs.set(catalog.id, catalog);
    if (hidden) this.hiddenCatalogs.add(catalog.id);
    return selected;
  }
  private removeCatalogSource(id: ResourceId) {
    let detached = 0;
    for (const [key, entry] of [...this.entries]) {
      if (!entry.sources.has(id)) continue;
      const descriptor = entry.descriptor;
      entry.sources.delete(id);
      detached++;
      if (entry.sources.size === 0) this.entries.delete(key);
      this.recomputePreferred(descriptor.id);
    }
    this.catalogs.delete(id);
    this.hiddenCatalogs.delete(id);
    this.pruneAliases();
    return detached;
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
    const previousHidden = new Set(this.hiddenCatalogs);
    const previousEntries = new Map<string, Entry>();
    for (const [key, entry] of this.entries) {
      previousEntries.set(key, {
        descriptor: entry.descriptor,
        sources: new Map(entry.sources),
      });
    }
    const previousPreferred = new Map(this.preferred);
    const wasHidden = this.hiddenCatalogs.has(id);
    this.removeCatalogSource(id);
    try {
      return this.mount(source, { hidden: wasHidden });
    } catch (error) {
      this.catalogs = previousCatalogs;
      this.hiddenCatalogs = previousHidden;
      this.entries = previousEntries;
      this.preferred = previousPreferred;
      this.pruneAliases();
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
    return this.removeCatalogSource(id);
  }
  /**
   * Evaluate declared/inherited export restrictions over the exact mounted
   * closure. Engine references that are not mounted in this resolver are
   * treated as external references; a mounted restricted engine descriptor
   * still blocks.
   */
  exportPolicy(
    root: Ref | ResourceId | string | Descriptor,
    options: {
      externalPrefixes?: readonly string[];
      maxBlockers?: number;
    } = {},
  ): ExportPolicy {
    const descriptor =
      typeof root === 'string' || !('kind' in root && 'dependencies' in root)
        ? this.describe(root as Ref | ResourceId | string)
        : root;
    return evaluateExportPolicySync(
      descriptor,
      (ref) => {
        try {
          return this.describe(ref);
        } catch {
          return undefined;
        }
      },
      {
        externalPrefixes: options.externalPrefixes ?? ['engine:'],
        ...(options.maxBlockers !== undefined ? { maxBlockers: options.maxBlockers } : {}),
      },
    );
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
  /**
   * Identity of the exact root and its complete resolved dependency closure.
   * Decoded caches use this rather than root bytes alone: an unchanged glTF
   * document paired with a changed external texture/buffer is different content.
   */
  closureKey(ref: Ref | ResourceId | string): string {
    const visiting = new Set<string>();
    const visit = (target: Ref | ResourceId | string): string => {
      const descriptor = this.describe(target);
      const key = refKey(descriptor);
      if (visiting.has(key)) throw Error('Cyclic resource dependency ' + key);
      visiting.add(key);
      const dependencies = descriptor.dependencies
        .map((dependency) => visit(dependency))
        .sort();
      visiting.delete(key);
      return `${key}#${descriptor.sha256 ?? ''}(${dependencies.join(',')})`;
    };
    return visit(ref);
  }
  async read(ref: Ref | ResourceId | string): Promise<Blob> {
    const d = this.describe(ref),
      entry = this.entries.get(refKey(d))!;
    const sources = [...entry.sources.values()];
    const picked = sources[sources.length - 1]!;
    const load = async () => {
      const blob = await picked.source.read(d);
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
        if (picked.source.retention === 'transient')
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
    const key = this.closureKey(d);
    let value = cache.get(key);
    if (!value) {
      value = run().catch((err) => {
        cache.delete(key);
        throw err;
      });
      cache.set(key, value);
      while (cache.size > MAX_DECODED_ENTRIES_PER_DECODER) {
        const oldest = cache.keys().next().value as string | undefined;
        if (!oldest || oldest === key) break;
        cache.delete(oldest);
      }
    }
    return structuredClone((await value) as T);
  }
  clearCache() {
    this.bytes.clear();
    this.decoded.clear();
    this.verifiedCapabilities.clear();
  }
}
