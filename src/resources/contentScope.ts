import {
  catalogMetadataKey,
  collection,
  namespaceOf,
  matches,
  publisherId,
  reference,
  resolveResourceId,
  resourceKinds,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type CollectionAccess,
  type Descriptor,
  type Kind,
  type PublisherId,
  type Ref,
  type ResourceFormat,
  type ResourceId,
} from './catalog';
import { DownloadCache, updateCache, type CacheIndex, type CacheStore } from './cache';
import {
  assertCatalogAuthority,
  validateTrustedSources,
  type ContentSource,
  type SourceCollectionEntry,
} from './sources';
import { ResourceSharedCache, Resources } from './resolver';

export interface ContentConsumer {
  readonly account?: string;
  readonly realm?: string;
  readonly deployment?: string;
}

export interface ContentPolicy {
  readonly allowedPublishers?: readonly PublisherId[];
  readonly deniedPublishers?: readonly PublisherId[];
  readonly allowedCollections?: readonly ResourceId[];
  readonly deniedCollections?: readonly ResourceId[];
  readonly allowedKinds?: readonly Kind[];
  readonly deniedKinds?: readonly Kind[];
  readonly allowedFormats?: readonly ResourceFormat[];
  readonly deniedFormats?: readonly ResourceFormat[];
  readonly allowedModelCapabilities?: readonly ModelCapabilityFlag[];
  readonly deniedModelCapabilities?: readonly ModelCapabilityFlag[];
  /** Only explicit operator policy can grant executable/content-script use. */
  readonly allowExecution?: boolean;
  /** Explicit operator grants for restricted/private collection identities. */
  readonly grantedCollections?: readonly ResourceId[];
  /** Cap collections returned per source during discovery. */
  readonly maxCollectionsPerSource?: number;
}

export type ModelCapabilityFlag = 'renderable' | 'animationOnly' | 'skinned' | 'static';

export interface ContentScopeOptions {
  readonly sources: readonly ContentSource[];
  readonly consumer?: ContentConsumer;
  readonly policy?: ContentPolicy;
  readonly audience?: 'client' | 'server';
  readonly cache?: DownloadCache;
  readonly shared?: ResourceSharedCache;
  readonly cacheStore?: CacheStore;
  /** Bound on cached collection metadata entries for this scope (default 256). */
  readonly maxCatalogMetadata?: number;
}

export interface AccessDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface ContentCollectionSummary {
  readonly ref: Ref;
  readonly sourceId: string;
  readonly publisher: PublisherId;
  readonly title?: string;
  readonly description?: string;
  readonly access: CollectionAccess;
  readonly resourceCount: number;
  readonly discoverable: boolean;
  readonly readable: boolean;
}

export interface ContentDiscoveryError {
  readonly sourceId?: string;
  readonly collection?: Ref;
  readonly message: string;
}

export interface ContentDiscoveryResult {
  readonly collections: readonly ContentCollectionSummary[];
  readonly errors: readonly ContentDiscoveryError[];
}

export interface ContentResolution {
  readonly collection: Ref;
  readonly collections: readonly Ref[];
  readonly resources: Resources;
  readonly released: boolean;
  release(): void;
}

interface LocatedCatalog {
  readonly source: ContentSource;
  readonly catalog: Catalog;
  readonly metadataKey: string;
}

interface NormalizedPolicy {
  allowedPublishers?: ReadonlySet<string>;
  deniedPublishers?: ReadonlySet<string>;
  allowedCollections?: ReadonlySet<string>;
  deniedCollections?: ReadonlySet<string>;
  allowedKinds?: ReadonlySet<Kind>;
  deniedKinds?: ReadonlySet<Kind>;
  allowedFormats?: ReadonlySet<ResourceFormat>;
  deniedFormats?: ReadonlySet<ResourceFormat>;
  allowedModelCapabilities?: ReadonlySet<ModelCapabilityFlag>;
  deniedModelCapabilities?: ReadonlySet<ModelCapabilityFlag>;
  allowExecution: boolean;
  grantedCollections?: ReadonlySet<string>;
  maxCollectionsPerSource: number;
}

const EXECUTABLE_KINDS: readonly Kind[] = ['script', 'prefab', 'library'];
const MODEL_CAPABILITY_FLAGS: readonly ModelCapabilityFlag[] = [
  'renderable',
  'animationOnly',
  'skinned',
  'static',
];
const FORMATS: readonly ResourceFormat[] = [
  'gltf',
  'glb',
  'yam',
  'image',
  'binary',
  'text',
  'unknown',
];

/** Small in-memory CacheStore for scopes that do not share a host cache. */
export function memoryCacheStore(): CacheStore {
  let index: CacheIndex = { limit: 256 * 1024 * 1024, items: [] };
  const data = new Map<string, Blob>();
  return async (action) => {
    const change = updateCache(index, action);
    index = change.index;
    for (const key of change.remove) data.delete(key);
    if (action.op === 'put' && change.write) data.set(action.key, action.data);
    if (action.op === 'clear') data.clear();
    return {
      ...change.stats,
      ...(action.op === 'get' && change.read && data.has(action.key)
        ? { data: data.get(action.key) }
        : {}),
    };
  };
}

function publisherSet(
  values: readonly PublisherId[] | undefined,
  label: string,
): ReadonlySet<string> | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length > 4096) throw Error(`Invalid ${label}`);
  const out = new Set<string>();
  for (const value of values) out.add(publisherId(value));
  return out;
}

function resourceSet(
  values: readonly ResourceId[] | undefined,
  label: string,
): ReadonlySet<string> | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length > 4096) throw Error(`Invalid ${label}`);
  const out = new Set<string>();
  for (const value of values) out.add(resolveResourceId(value));
  return out;
}

function kindSet(values: readonly Kind[] | undefined, label: string): ReadonlySet<Kind> | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length === 0 || values.some((kind) => !resourceKinds.includes(kind))) {
    throw Error(`Invalid ${label}`);
  }
  return new Set(values);
}

function formatSet(
  values: readonly ResourceFormat[] | undefined,
  label: string,
): ReadonlySet<ResourceFormat> | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length === 0 || values.some((value) => !FORMATS.includes(value))) {
    throw Error(`Invalid ${label}`);
  }
  return new Set(values);
}

function capabilityFlagSet(
  values: readonly ModelCapabilityFlag[] | undefined,
  label: string,
): ReadonlySet<ModelCapabilityFlag> | undefined {
  if (values === undefined) return undefined;
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.some((value) => !MODEL_CAPABILITY_FLAGS.includes(value))
  ) {
    throw Error(`Invalid ${label}`);
  }
  return new Set(values);
}

function identityValue(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw Error(`Invalid content consumer ${label}`);
  }
  return value;
}

function normalizePolicy(policy: ContentPolicy = {}): NormalizedPolicy {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw Error('Invalid content policy');
  }
  const max = policy.maxCollectionsPerSource ?? 1024;
  if (!Number.isSafeInteger(max) || max < 1 || max > 4096) {
    throw Error('Invalid maxCollectionsPerSource');
  }
  return {
    allowedPublishers: publisherSet(policy.allowedPublishers, 'allowedPublishers'),
    deniedPublishers: publisherSet(policy.deniedPublishers, 'deniedPublishers'),
    allowedCollections: resourceSet(policy.allowedCollections, 'allowedCollections'),
    deniedCollections: resourceSet(policy.deniedCollections, 'deniedCollections'),
    allowedKinds: kindSet(policy.allowedKinds, 'allowedKinds'),
    deniedKinds: kindSet(policy.deniedKinds, 'deniedKinds'),
    allowedFormats: formatSet(policy.allowedFormats, 'allowedFormats'),
    deniedFormats: formatSet(policy.deniedFormats, 'deniedFormats'),
    allowedModelCapabilities: capabilityFlagSet(
      policy.allowedModelCapabilities,
      'allowedModelCapabilities',
    ),
    deniedModelCapabilities: capabilityFlagSet(
      policy.deniedModelCapabilities,
      'deniedModelCapabilities',
    ),
    allowExecution: policy.allowExecution === true,
    grantedCollections: resourceSet(policy.grantedCollections, 'grantedCollections'),
    maxCollectionsPerSource: max,
  };
}

function matchesSubject(access: CollectionAccess, consumer: ContentConsumer): boolean {
  return Boolean(
    (access.accounts?.length && consumer.account && access.accounts.includes(consumer.account)) ||
      (access.realms?.length && consumer.realm && access.realms.includes(consumer.realm)) ||
      (access.deployments?.length &&
        consumer.deployment &&
        access.deployments.includes(consumer.deployment)),
  );
}

/**
 * Authorize collection discovery/read against operator policy and collection
 * metadata. Publisher identity always comes from the trusted source when the
 * catalog omits a claim, and must already match when it declares one.
 */
export function collectionAccessDecision(
  catalog: Catalog,
  sourcePublisher: PublisherId,
  consumer: ContentConsumer,
  policyInput: ContentPolicy = {},
): { decision: AccessDecision; discoverable: boolean; publisher: PublisherId } {
  const policy = normalizePolicy(policyInput);
  const publisher = catalog.publisher ?? sourcePublisher;
  const deny = (reason: string): { decision: AccessDecision; discoverable: boolean; publisher: PublisherId } => ({
    decision: { allowed: false, reason },
    discoverable: false,
    publisher,
  });
  if (policy.deniedPublishers?.has(publisher)) return deny(`Publisher "${publisher}" is denied`);
  if (policy.allowedPublishers && !policy.allowedPublishers.has(publisher)) {
    return deny(`Publisher "${publisher}" is not in the allowed publisher list`);
  }
  if (policy.deniedCollections?.has(catalog.id)) return deny(`Collection ${catalog.id} is denied`);
  if (policy.allowedCollections && !policy.allowedCollections.has(catalog.id)) {
    return deny(`Collection ${catalog.id} is not in the allowed collection list`);
  }
  const access = catalog.access ?? { visibility: 'public' };
  if (access.visibility === 'public') {
    return {
      decision: { allowed: true },
      discoverable: true,
      publisher,
    };
  }
  const granted = policy.grantedCollections?.has(catalog.id) === true;
  const subject = matchesSubject(access, consumer);
  if (!granted && !subject) {
    return deny(`Collection ${catalog.id} requires authorized ${access.visibility} access`);
  }
  return {
    decision: { allowed: true },
    discoverable: access.visibility === 'restricted',
    publisher,
  };
}

function resourceAccessDecision(
  source: ContentSource,
  catalog: Catalog,
  descriptor: Descriptor,
  action: 'read' | 'use' | 'execute',
  policy: NormalizedPolicy,
  audience: 'client' | 'server',
): AccessDecision {
  if (audience === 'client' && descriptor.audience === 'server') {
    return { allowed: false, reason: `Server resource ${descriptor.id} is not client-accessible` };
  }
  if (policy.deniedKinds?.has(descriptor.kind)) {
    return { allowed: false, reason: `Resource kind "${descriptor.kind}" is denied` };
  }
  if (policy.allowedKinds && !policy.allowedKinds.has(descriptor.kind)) {
    return { allowed: false, reason: `Resource kind "${descriptor.kind}" is not in the allowed kinds` };
  }
  if (source.trust.allowedKinds && !source.trust.allowedKinds.includes(descriptor.kind)) {
    return { allowed: false, reason: `Source is not authorized for kind "${descriptor.kind}"` };
  }
  const capabilityPolicyConfigured = Boolean(
    policy.allowedFormats ||
      policy.deniedFormats ||
      policy.allowedModelCapabilities ||
      policy.deniedModelCapabilities,
  );
  const capabilityKind =
    descriptor.kind === 'model' ||
    descriptor.kind === 'texture' ||
    descriptor.kind === 'binary' ||
    descriptor.kind === 'content';
  if (capabilityPolicyConfigured && capabilityKind && !descriptor.capabilities) {
    return {
      allowed: false,
      reason: `Resource ${descriptor.id} lacks capability metadata required by policy`,
    };
  }
  if (descriptor.capabilities) {
    const format = descriptor.capabilities.format;
    if (policy.deniedFormats?.has(format)) {
      return { allowed: false, reason: `Resource format "${format}" is denied` };
    }
    if (policy.allowedFormats && !policy.allowedFormats.has(format)) {
      return { allowed: false, reason: `Resource format "${format}" is not in the allowed formats` };
    }
  }
  if (
    descriptor.kind === 'model' &&
    (policy.allowedModelCapabilities || policy.deniedModelCapabilities)
  ) {
    const modelCapabilities = descriptor.capabilities?.gltf?.capabilities;
    if (policy.allowedModelCapabilities) {
      if (
        !modelCapabilities ||
        ![...policy.allowedModelCapabilities].some((flag) => modelCapabilities[flag])
      ) {
        return { allowed: false, reason: `Model ${descriptor.id} lacks an allowed model capability` };
      }
    }
    if (
      modelCapabilities &&
      policy.deniedModelCapabilities &&
      [...policy.deniedModelCapabilities].some((flag) => modelCapabilities[flag])
    ) {
      return { allowed: false, reason: `Model ${descriptor.id} uses a denied model capability` };
    }
  }
  if (action === 'execute') {
    if (!policy.allowExecution) return { allowed: false, reason: 'Execution is not enabled by this content policy' };
    if (!source.trust.allowExecution) {
      return { allowed: false, reason: `Source ${source.id} is not authorized to execute content` };
    }
    if (!EXECUTABLE_KINDS.includes(descriptor.kind)) {
      return { allowed: false, reason: `Resource kind "${descriptor.kind}" is not executable` };
    }
  }
  if (catalog.access?.visibility !== 'public' && !policy.grantedCollections?.has(catalog.id)) {
    // Collection-level access was already checked by the scope; this is only
    // reachable through the exported pure helpers if called without a scope.
  }
  return { allowed: true };
}

function sourceMayContain(source: ContentSource, collectionId: ResourceId): boolean {
  if (source.trust.collections && !source.trust.collections.includes(collectionId)) return false;
  return source.trust.namespaces.includes(namespaceOf(collectionId));
}

function projectCatalog(located: LocatedCatalog, allowed: (descriptor: Descriptor) => boolean): Catalog {
  const resources = located.catalog.resources.filter(allowed);
  if (resources.length === located.catalog.resources.length) return located.catalog;
  return validateCatalog(
    { ...located.catalog, resources },
    located.source.editable === true,
  );
}

/**
 * Authorized content scope over a set of trusted sources. It keeps discovery,
 * access, revision selection, dependency resolution and payload reads
 * separate; discovering a collection never downloads resource payloads.
 */
export class ContentScope {
  private disposed = false;
  private readonly normalizedPolicy: NormalizedPolicy;
  private readonly consumer: ContentConsumer;
  private readonly sources: readonly ContentSource[];
  private readonly located = new Map<string, Promise<LocatedCatalog>>();
  private readonly activeResolutions = new Set<ContentResolution>();
  private readonly shared: ResourceSharedCache;
  private readonly sharedOwned: boolean;
  private readonly cache: DownloadCache;
  private readonly cacheOwned: boolean;
  private readonly maxCatalogMetadata: number;
  readonly audience: 'client' | 'server';

  constructor(options: ContentScopeOptions) {
    if (!options || typeof options !== 'object') throw Error('Invalid content scope options');
    if (!Array.isArray(options.sources)) throw Error('Content scope requires trusted sources');
    validateTrustedSources(options.sources);
    this.sources = Object.freeze([...options.sources]);
    this.normalizedPolicy = normalizePolicy(options.policy);
    this.consumer = Object.freeze({
      ...(options.consumer?.account !== undefined
        ? { account: identityValue(options.consumer.account, 'account') }
        : {}),
      ...(options.consumer?.realm !== undefined
        ? { realm: identityValue(options.consumer.realm, 'realm') }
        : {}),
      ...(options.consumer?.deployment !== undefined
        ? { deployment: identityValue(options.consumer.deployment, 'deployment') }
        : {}),
    });
    this.audience = options.audience ?? 'client';
    if (this.audience !== 'client' && this.audience !== 'server') {
      throw Error('Invalid content scope audience');
    }
    const maxCatalogMetadata = options.maxCatalogMetadata ?? 256;
    if (
      !Number.isSafeInteger(maxCatalogMetadata) ||
      maxCatalogMetadata < 8 ||
      maxCatalogMetadata > 4096
    ) {
      throw Error('Invalid content scope maxCatalogMetadata (8-4096)');
    }
    this.maxCatalogMetadata = maxCatalogMetadata;
    if (options.shared) {
      this.shared = options.shared;
      this.sharedOwned = false;
    } else {
      this.shared = new ResourceSharedCache(options.audience === 'client' ? 64 * 1024 * 1024 : 64 * 1024 * 1024);
      this.sharedOwned = true;
    }
    if (options.cache) {
      this.cache = options.cache;
      this.cacheOwned = false;
    } else {
      const store = options.cacheStore ?? memoryCacheStore();
      this.cache = new DownloadCache(store);
      this.cacheOwned = true;
    }
  }

  private assertUsable() {
    if (this.disposed) throw Error('Content scope has been disposed');
  }

  private refKey(ref: Ref): string {
    return `${ref.id}@${ref.revision}`;
  }

  private locate(refInput: Ref): Promise<LocatedCatalog> {
    this.assertUsable();
    const ref = reference(refInput);
    const key = this.refKey(ref);
    const cached = this.located.get(key);
    if (cached) {
      // Refresh aged metadata entry under the bound.
      this.located.delete(key);
      this.located.set(key, cached);
      return cached;
    }
    const loading = (async (): Promise<LocatedCatalog> => {
      const candidates = this.sources.filter((source) => sourceMayContain(source, ref.id));
      if (!candidates.length) {
        throw Error(`No trusted content source is authorized for collection ${key}`);
      }
      const outcomes = await Promise.allSettled(
        candidates.map(async (source) => {
          const rawCatalog = await source.catalog(ref);
          const editable = source.editable === true;
          const catalog = validateCatalog(rawCatalog, editable);
          if (!matches(ref, catalog)) {
            throw Error(`Source "${source.id}" returned an unexpected revision for ${key}`);
          }
          assertCatalogAuthority(source.trust, catalog, { editable });
          return {
            source,
            catalog,
            metadataKey: catalogMetadataKey(catalog),
          } satisfies LocatedCatalog;
        }),
      );
      const successes: LocatedCatalog[] = [];
      const errors: string[] = [];
      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'fulfilled') successes.push(outcome.value);
        else {
          const source = candidates[index]!;
          errors.push(`${source.id}: ${(outcome.reason as Error)?.message ?? String(outcome.reason)}`);
        }
      });
      if (!successes.length) {
        throw Error(`Collection ${key} unavailable from trusted sources (${errors.join('; ')})`);
      }
      const distinct = new Map<string, LocatedCatalog>();
      for (const success of successes) {
        const existing = distinct.get(success.metadataKey);
        if (!existing) distinct.set(success.metadataKey, success);
      }
      if (distinct.size > 1) {
        throw Error(
          `Conflicting publication for ${key} across trusted sources ` +
            `(${successes.map((entry) => `${entry.source.id}:${entry.catalog.publisher ?? entry.source.publisher}`).join(', ')})`,
        );
      }
      return successes[0]!;
    })().catch((error) => {
      this.located.delete(key);
      throw error;
    });
    this.located.set(key, loading);
    while (this.located.size > this.maxCatalogMetadata) {
      const oldest = this.located.keys().next().value as string | undefined;
      if (!oldest || oldest === key) break;
      this.located.delete(oldest);
    }
    return loading;
  }

  /** Fetch and authorize collection metadata without reading any payloads. */
  async catalog(collection: Ref): Promise<Catalog> {
    const ref = reference(collection);
    const located = await this.locate(ref);
    const access = collectionAccessDecision(
      located.catalog,
      located.source.publisher,
      this.consumer,
      this.policySnapshot(),
    );
    if (!access.decision.allowed) throw Error(access.decision.reason ?? `Collection ${collection.id} denied`);
    return projectCatalog(located, (descriptor) =>
      resourceAccessDecision(
        located.source,
        located.catalog,
        descriptor,
        'use',
        this.normalizedPolicy,
        this.audience,
      ).allowed,
    );
  }

  /** Discovery returns public and authorized restricted collections; never payloads. */
  async discover(options: { signal?: AbortSignal } = {}): Promise<ContentDiscoveryResult> {
    this.assertUsable();
    const errors: ContentDiscoveryError[] = [];
    const summaries = new Map<string, ContentCollectionSummary>();
    for (const source of this.sources) {
      let entries: readonly SourceCollectionEntry[];
      try {
        entries = await source.discover(options.signal);
      } catch (error) {
        errors.push({ sourceId: source.id, message: (error as Error)?.message ?? String(error) });
        continue;
      }
      if (entries.length > this.normalizedPolicy.maxCollectionsPerSource) {
        errors.push({
          sourceId: source.id,
          message: `Source listed ${entries.length} collections, exceeding limit ${this.normalizedPolicy.maxCollectionsPerSource}`,
        });
        entries = entries.slice(0, this.normalizedPolicy.maxCollectionsPerSource);
      }
      for (const entry of entries) {
        let located: LocatedCatalog;
        try {
          located = await this.locate(entry.ref);
        } catch (error) {
          errors.push({
            sourceId: source.id,
            collection: entry.ref,
            message: (error as Error)?.message ?? String(error),
          });
          continue;
        }
        const access = collectionAccessDecision(
          located.catalog,
          located.source.publisher,
          this.consumer,
          this.policySnapshot(),
        );
        if (!access.decision.allowed || !access.discoverable) continue;
        const key = this.refKey(entry.ref);
        if (summaries.has(key)) continue;
        const catalog = located.catalog;
        const visible = projectCatalog(located, (descriptor) =>
          resourceAccessDecision(
            located.source,
            located.catalog,
            descriptor,
            'use',
            this.normalizedPolicy,
            this.audience,
          ).allowed,
        );
        summaries.set(key, {
          ref: reference(catalog),
          sourceId: located.source.id,
          publisher: access.publisher,
          ...(catalog.title !== undefined ? { title: catalog.title } : {}),
          ...(catalog.description !== undefined ? { description: catalog.description } : {}),
          access: catalog.access ?? { visibility: 'public' },
          resourceCount: visible.resources.length,
          discoverable: true,
          readable: access.decision.allowed,
        });
      }
    }
    return {
      collections: [...summaries.values()].sort(
        (a, b) => a.ref.id.localeCompare(b.ref.id) || a.ref.revision.localeCompare(b.ref.revision),
      ),
      errors,
    };
  }

  private async readLocated(located: LocatedCatalog, descriptor: Descriptor, signal?: AbortSignal) {
    const actual = located.catalog.resources.find((entry) => entry.id === descriptor.id);
    if (!actual || !matches(descriptor, actual)) {
      throw Error(`Resource ${descriptor.id}@${descriptor.revision} is not in ${located.catalog.id}`);
    }
    const decision = resourceAccessDecision(
      located.source,
      located.catalog,
      actual,
      'read',
      this.normalizedPolicy,
      this.audience,
    );
    if (!decision.allowed) throw Error(decision.reason ?? `Resource ${actual.id} denied`);
    const download = async () => {
      const data = await located.source.read(actual, signal);
      if (actual.size !== undefined && data.size !== actual.size) {
        throw Error(`Size mismatch ${actual.id}`);
      }
      if (actual.sha256 && (await sha256(data)) !== actual.sha256) {
        throw Error(`Hash mismatch ${actual.id}`);
      }
      return data;
    };
    if (actual.sha256 && actual.size !== undefined && actual.audience === 'client') {
      return this.cache.fetch(actual, download);
    }
    return download();
  }

  /** Open a collection view whose reads are authorized and digest-verified. */
  async openCollection(collectionRef: Ref): Promise<Collection> {
    const ref = reference(collectionRef);
    const located = await this.locate(ref);
    const projected = await this.catalog(ref);
    return collection(projected, (descriptor) => {
      const actual = projected.resources.find((entry) => entry.id === descriptor.id);
      if (!actual || !matches(descriptor, actual)) {
        throw Error(`Resource ${descriptor.id} is not in ${projected.id}`);
      }
      return this.readLocated(located, actual);
    });
  }

  /** Check collection access without fetching payloads. */
  async authorizeCollection(collectionRef: Ref, action: 'read' | 'use' | 'execute' = 'read'): Promise<AccessDecision> {
    const ref = reference(collectionRef);
    let located: LocatedCatalog;
    try {
      located = await this.locate(ref);
    } catch (error) {
      return { allowed: false, reason: (error as Error).message };
    }
    const access = collectionAccessDecision(
      located.catalog,
      located.source.publisher,
      this.consumer,
      this.policySnapshot(),
    );
    if (!access.decision.allowed) return access.decision;
    if (action === 'execute') {
      if (!this.normalizedPolicy.allowExecution) {
        return { allowed: false, reason: 'Execution is not enabled by this content policy' };
      }
      if (!located.source.trust.allowExecution) {
        return { allowed: false, reason: `Source ${located.source.id} is not authorized to execute content` };
      }
    }
    return { allowed: true };
  }

  /** Check access to one resource; execution is independent from read/use access. */
  async authorizeResource(
    collectionRef: Ref,
    descriptor: Descriptor,
    action: 'read' | 'use' | 'execute' = 'read',
  ): Promise<AccessDecision> {
    const collectionDecision = await this.authorizeCollection(collectionRef, action);
    if (!collectionDecision.allowed) return collectionDecision;
    const located = await this.locate(collectionRef);
    const actual = located.catalog.resources.find((entry) => entry.id === descriptor.id);
    if (!actual || !matches(descriptor, actual)) {
      return { allowed: false, reason: `Resource ${descriptor.id} is not in ${located.catalog.id}` };
    }
    return resourceAccessDecision(
      located.source,
      located.catalog,
      actual,
      action,
      this.normalizedPolicy,
      this.audience,
    );
  }

  /**
   * Resolve an immutable collection revision and its required collection
   * closure into a fresh Resources resolver. Payload bytes remain lazy.
   * Multiple resolution objects may use different revisions in one scope;
   * shared verified digest bytes come from the scope's shared cache.
   */
  async resolve(collectionRef: Ref): Promise<ContentResolution> {
    this.assertUsable();
    const ref = reference(collectionRef);
    const rootLocated = await this.locate(ref);
    const access = await this.authorizeCollection(ref, 'use');
    if (!access.allowed) throw Error(access.reason ?? `Collection ${ref.id} denied`);
    const ordered: LocatedCatalog[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();

    const visit = async (located: LocatedCatalog, path: string[]) => {
      const key = this.refKey(reference(located.catalog));
      if (visited.has(key)) return;
      if (visiting.has(key)) {
        throw Error(`Cyclic collection dependency involving ${key}`);
      }
      visiting.add(key);
      for (const required of located.catalog.requires) {
        const parentAccess = await this.authorizeCollection(required, 'use');
        if (!parentAccess.allowed) {
          throw Error(
            `Required collection ${required.id}@${required.revision} denied: ${parentAccess.reason ?? 'unauthorized'}`,
          );
        }
        const parent = await this.locate(required);
        await visit(parent, [...path, key]);
      }
      visiting.delete(key);
      visited.add(key);
      ordered.push(located);
    };
    await visit(rootLocated, []);

    const resources = new Resources(this.audience, this.shared);
    for (const located of ordered) {
      const projected = projectCatalog(located, (descriptor) => {
        const decision = resourceAccessDecision(
          located.source,
          located.catalog,
          descriptor,
          'use',
          this.normalizedPolicy,
          this.audience,
        );
        return decision.allowed;
      });
      const view = collection(projected, (descriptor) => this.readLocated(located, descriptor));
      resources.mount(view, { editable: located.source.editable === true });
    }
    let released = false;
    const resolution: ContentResolution = {
      collection: ref,
      collections: Object.freeze(ordered.map((entry) => reference(entry.catalog))),
      resources,
      get released() {
        return released;
      },
      release: () => {
        if (released) return;
        released = true;
        this.activeResolutions.delete(resolution);
        resources.clearCache();
      },
    };
    this.activeResolutions.add(resolution);
    return resolution;
  }

  /** Clone sources/policy/cache under another audience without duplicating bytes. */
  forAudience(audience: 'client' | 'server'): ContentScope {
    return new ContentScope({
      sources: this.sources,
      consumer: this.consumer,
      policy: this.policySnapshot(),
      audience,
      cache: this.cache,
      shared: this.shared,
      maxCatalogMetadata: this.maxCatalogMetadata,
    });
  }

  private policySnapshot(): ContentPolicy {
    return {
      allowedPublishers: this.normalizedPolicy.allowedPublishers
        ? [...this.normalizedPolicy.allowedPublishers]
        : undefined,
      deniedPublishers: this.normalizedPolicy.deniedPublishers
        ? [...this.normalizedPolicy.deniedPublishers]
        : undefined,
      allowedCollections: this.normalizedPolicy.allowedCollections
        ? ([...this.normalizedPolicy.allowedCollections] as ResourceId[])
        : undefined,
      deniedCollections: this.normalizedPolicy.deniedCollections
        ? ([...this.normalizedPolicy.deniedCollections] as ResourceId[])
        : undefined,
      allowedKinds: this.normalizedPolicy.allowedKinds
        ? ([...this.normalizedPolicy.allowedKinds] as Kind[])
        : undefined,
      deniedKinds: this.normalizedPolicy.deniedKinds
        ? ([...this.normalizedPolicy.deniedKinds] as Kind[])
        : undefined,
      allowedFormats: this.normalizedPolicy.allowedFormats
        ? ([...this.normalizedPolicy.allowedFormats] as ResourceFormat[])
        : undefined,
      deniedFormats: this.normalizedPolicy.deniedFormats
        ? ([...this.normalizedPolicy.deniedFormats] as ResourceFormat[])
        : undefined,
      allowedModelCapabilities: this.normalizedPolicy.allowedModelCapabilities
        ? ([...this.normalizedPolicy.allowedModelCapabilities] as ModelCapabilityFlag[])
        : undefined,
      deniedModelCapabilities: this.normalizedPolicy.deniedModelCapabilities
        ? ([...this.normalizedPolicy.deniedModelCapabilities] as ModelCapabilityFlag[])
        : undefined,
      allowExecution: this.normalizedPolicy.allowExecution,
      grantedCollections: this.normalizedPolicy.grantedCollections
        ? ([...this.normalizedPolicy.grantedCollections] as ResourceId[])
        : undefined,
      maxCollectionsPerSource: this.normalizedPolicy.maxCollectionsPerSource,
    };
  }

  /**
   * Authoritative parity contract: a collection's client-visible dependency
   * closure must resolve through a client-audience scope over the same trusted
   * sources. Server-only resources are excluded, never treated as ambient.
   */
  async validateClientClosure(collectionRef: Ref): Promise<ContentResolution> {
    const clientScope = this.audience === 'client' ? this : this.forAudience('client');
    return clientScope.resolve(collectionRef);
  }

  stats() {
    return {
      disposed: this.disposed,
      audience: this.audience,
      sources: this.sources.length,
      locatedCatalogs: this.located.size,
      maxCatalogMetadata: this.maxCatalogMetadata,
      activeResolutions: this.activeResolutions.size,
      sharedCache: this.shared.stats(),
    };
  }

  clearCache() {
    this.assertUsable();
    this.located.clear();
    for (const source of this.sources) source.clearCache?.();
    if (this.cacheOwned) void this.cache.clear().catch(() => undefined);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const resolution of [...this.activeResolutions]) resolution.release();
    this.activeResolutions.clear();
    this.located.clear();
    for (const source of this.sources) source.clearCache?.();
    if (this.sharedOwned) this.shared.clear();
    if (this.cacheOwned) void this.cache.clear().catch(() => undefined);
  }
}
