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
  type ResourceId,
} from './catalog';
type Entry = { descriptor: Descriptor; source: Collection };
export type Resolved = { descriptor: Descriptor; data: Blob };
export type Decoder<T> = (resource: Resolved) => Promise<T>;

/** One selected revision per ID per resolver. Build a fresh resolver to switch a published snapshot. */
export class Resources {
  private catalogs = new Map<ResourceId, Catalog>();
  private entries = new Map<ResourceId, Entry>();
  private bytes = new Map<string, Promise<Blob>>();
  private decoded = new Map<Decoder<unknown>, Map<ResourceId, Promise<unknown>>>();
  constructor(readonly audience: Audience = 'client') {}
  list(kind?: Kind) {
    return Array.from(this.entries.values(), (e) => e.descriptor).filter(
      (d) => !kind || d.kind === kind,
    );
  }
  describe(ref: Ref | ResourceId | string) {
    const id = typeof ref === 'string' ? resolveResourceId(ref) : resolveResourceId(ref.id);
    const entry = this.entries.get(id);
    const normalized = typeof ref === 'string' ? id : { ...ref, id };
    if (!entry || (typeof ref !== 'string' && !matches(normalized as Ref, entry.descriptor)))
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
    const incoming = new Map(selected.map((d) => [d.id, d]));
    const done = new Set<string>(),
      visiting = new Set<string>();
    const visit = (d: Descriptor) => {
      if (done.has(d.id)) return;
      if (this.entries.has(d.id)) throw Error('Resource collision ' + d.id);
      if (visiting.has(d.id) || visiting.size >= 128)
        throw Error('Cyclic or too deep dependency ' + d.id);
      visiting.add(d.id);
      for (const dep of d.dependencies) {
        const local = incoming.get(dep.id);
        const entry = this.entries.get(dep.id);
        const target = local ?? entry?.descriptor;
        if (!target || !matches(dep, target))
          throw Error('Missing or incompatible dependency ' + dep.id);
        if (d.audience === 'client' && target.audience === 'server')
          throw Error('Client cannot depend on private resource');
        if (local) visit(local);
        else if (!catalog.requires.some((r) => r.id === entry!.source.catalog.id))
          throw Error('Undeclared collection dependency ' + dep.id);
      }
      visiting.delete(d.id);
      done.add(d.id);
    };
    for (const d of selected) visit(d);
    const bound = collection(catalog, (d) => source.read(d), source.retention);
    for (const descriptor of selected) this.entries.set(descriptor.id, { source: bound, descriptor });
    this.catalogs.set(catalog.id, catalog);
    return selected;
  }
  /** Dependency-first discovery without fetching payloads. */
  plan(root: Ref | ResourceId | string) {
    const order = new Map<string, Descriptor>();
    const visit = (d: Descriptor) => {
      if (order.has(d.id)) return;
      for (const ref of d.dependencies) visit(this.describe(ref));
      order.set(d.id, d);
    };
    visit(this.describe(root));
    return [...order.values()];
  }
  async read(ref: Ref | ResourceId | string): Promise<Blob> {
    const d = this.describe(ref),
      entry = this.entries.get(d.id)!;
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
    const data = await result;
    if (data.size !== d.size) throw Error('Size mismatch ' + d.id);
    return data;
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
    let value = cache.get(d.id);
    if (!value) {
      value = run().catch((err) => {
        cache.delete(d.id);
        throw err;
      });
      cache.set(d.id, value);
    }
    return structuredClone((await value) as T);
  }
  clearCache() {
    this.bytes.clear();
    this.decoded.clear();
  }
}
