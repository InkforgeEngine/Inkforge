import {
  matches,
  reference,
  resourceId,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type Descriptor,
  type ExportPolicy,
  type Kind,
  type Ref,
  type ResourceId,
  type ResourceRestriction,
} from './catalog';
import { decode } from '../engine/world';
import type { Zone } from '../engine/world';
import { hydrateClientEnvironment } from './environmentClient';
import {
  bindRuntimeDescriptors,
  runtimeRefKey,
} from './environmentHydration';
import {
  rewriteAppearanceRepresentation,
  validateRuntimeAppearance,
} from './appearanceClient';
import type { DownloadCache } from './cache';
import type { RuntimeEnvironmentResponse } from '../../Server/packages/shared/content';
import type { RuntimeAppearanceResponse } from '../../Server/packages/shared/appearance';
import { inspectEngineContent } from './engineContent';
import { foundation } from './foundation';
import { loadBundledEngineContent } from './engineContent';
import { Resources } from './resolver';
import type { Gateway } from '../multiplayer/client';
import type { Access } from '../../Server/packages/shared/permissions';
import {
  canAuthorContent,
  canPublishContent,
  can,
} from '../../Server/packages/shared/permissions';
import type {
  ContentAccessRequest,
  ContentCatalogResponse,
  ContentCommitRequest,
  ContentDuplicateRequest,
  ContentListQuery,
  ContentListResponse,
  ContentQuota,
  ContentResourceDetail,
  ContentRevisionSummary,
} from '../../Server/packages/shared/content';
import { DEFAULT_CLIENT_SETTINGS } from '../settingManager';

export type GatewayContentAuth = {
  session: string;
  account: string;
  expiresAt?: number;
} & Partial<Access>;

export type GatewayContentError = Error & { status?: number; code?: string };

function revisionOf(detail: ContentResourceDetail, state: 'draft' | 'published'): ContentRevisionSummary {
  const expected = state === 'published' ? detail.publishedRevision : detail.draftRevision;
  if (expected) {
    const hit = detail.revisions.find((rev) => rev.revision === expected);
    if (hit) return hit;
  }
  const matching = detail.revisions.filter((rev) => rev.state === state);
  const latest = matching[matching.length - 1];
  if (!latest) throw Error(`Resource ${detail.id} has no ${state} revision`);
  return latest;
}

async function responseJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string } & T;
  if (!res.ok) {
    const error = Error(data.error || `Gateway content request failed (${res.status})`) as GatewayContentError;
    error.status = res.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

function safeFileName(name: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) {
    throw Error(
      `Unsupported filename "${name}"; use letters, numbers, ".", "_" and "-" in resource paths`,
    );
  }
  return name;
}

/** Browser/client session for a gateway-managed content repository. */
export class GatewayContentSession {
  readonly token: string;
  readonly account: string;
  readonly capabilities: Pick<Access, 'roles' | 'permissions' | 'effective'>;
  namespace = '';
  quota: ContentQuota = { usedBytes: 0, limitBytes: 0 };
  catalog?: Catalog;
  invalidated?: string;
  readonly expiresAt?: number;
  private engineRevision?: string;
  private readonly controller = new AbortController();
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<(reason: string) => void>();
  private readonly onInvalidated?: (reason: string) => void;
  private readonly runtimeEnvironments = new Map<
    string,
    {
      worldId: string;
      revision: string;
      collectionId: ResourceId;
      environment: RuntimeEnvironmentResponse;
      document: Uint8Array<ArrayBuffer>;
      controller: AbortController;
    }
  >();
  private readonly runtimeAppearances = new Map<
    string,
    {
      appearanceId: string;
      collectionId?: ResourceId;
      metadata: RuntimeAppearanceResponse;
      hydrated: import('../engine/representation').ModelRepresentation;
      refs: number;
    }
  >();
  private readonly appearanceLoads = new Map<
    string,
    Promise<{
      metadata: RuntimeAppearanceResponse;
      collectionId?: ResourceId;
      hydrated: import('../engine/representation').ModelRepresentation;
    }>
  >();
  private appearanceEpoch = 0;
  readonly counters = {
    runtimeEnvironmentsOpened: 0,
    runtimeEnvironmentsReused: 0,
    runtimeEnvironmentOpenMs: 0,
    runtimeEnvironmentReuseMs: 0,
    runtimeMetadataFetches: 0,
    runtimeDocumentFetches: 0,
    runtimeDocumentCacheHits: 0,
    runtimeDocumentBytesFetched: 0,
    runtimeResourceReads: 0,
    runtimeResourceRequests: 0,
    runtimeResourceBytes: 0,
    appearanceBytes: 0,
  };
  get activeAppearanceCount() {
    return this.runtimeAppearances.size;
  }
  get activeEnvironmentCount() {
    return this.runtimeEnvironments.size;
  }

  constructor(
    readonly gateway: Gateway,
    auth: GatewayContentAuth,
    readonly timeout = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
    private readonly target?: Resources,
    private readonly engineRevisionProvider?: () => string | undefined,
    onInvalidated?: (reason: string) => void,
    private readonly cache?: DownloadCache,
  ) {
    this.token = auth.session;
    this.account = auth.account;
    this.expiresAt = auth.expiresAt;
    this.onInvalidated = onInvalidated;
    this.capabilities = {
      roles: auth.roles ?? [],
      permissions: auth.permissions ?? {},
      effective: auth.effective ?? { permissions: {} },
    };
    if (this.expiresAt !== undefined) {
      const delay = this.expiresAt - Date.now();
      if (delay <= 0) queueMicrotask(() => this.invalidate('Session expired'));
      else {
        this.expiryTimer = setTimeout(() => this.invalidate('Session expired'), delay);
      }
    }
  }

  onInvalidate(listener: (reason: string) => void) {
    this.listeners.add(listener);
    if (this.invalidated) listener(this.invalidated);
    return () => this.listeners.delete(listener);
  }

  private assertActive() {
    if (this.invalidated) throw Error(this.invalidated);
  }

  private requestSignal(timeout = this.timeout, extra?: AbortSignal) {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeout)]);
    return extra ? AbortSignal.any([signal, extra]) : signal;
  }

  /** Release session-owned registrations and cancel pending requests. Cached bytes are retained. */
  dispose(reason?: string) {
    clearTimeout(this.expiryTimer);
    if (reason && !this.invalidated) this.invalidated = reason;
    this.controller.abort();
    for (const [key, state] of [...this.runtimeEnvironments]) {
      state.controller.abort();
      if (this.target) {
        try {
          this.target.unmount(state.collectionId);
        } catch {
          // Authorization is still cleared below.
        }
      }
      this.runtimeEnvironments.delete(key);
    }
    this.closeAllAppearances();
    if (this.target) {
      try {
        this.target.unmount('gateway:content');
      } catch {
        // A dependent catalog is an engine/runtime condition; authorization is still cleared.
      }
    }
    this.catalog = undefined;
    if (reason) {
      for (const listener of this.listeners) {
        try {
          listener(reason);
        } catch {
          // Listener errors must not prevent auth cleanup.
        }
      }
      this.listeners.clear();
    }
  }

  private invalidate(reason: string) {
    if (this.invalidated) return;
    this.dispose(reason);
    this.onInvalidated?.(reason);
  }

  private handleFailure(error: unknown, res?: Response) {
    const status = res?.status ?? (error as GatewayContentError)?.status;
    const code = (error as GatewayContentError)?.code;
    if (status === 401 || code === 'session_expired' || code === 'unauthorized') {
      this.invalidate('Session expired or revoked; reconnect to the gateway');
    }
    return error;
  }

  can(key: string) {
    return can(this.capabilities, key);
  }

  canAuthor() {
    return canAuthorContent(this.capabilities);
  }

  canPublish() {
    return canPublishContent(this.capabilities);
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    extraSignal?: AbortSignal,
  ): Promise<T> {
    this.assertActive();
    try {
      const res = await fetch(new URL(path, this.gateway.url), {
        ...init,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + this.token,
          ...(init.headers ?? {}),
        },
        signal: this.requestSignal(this.timeout, extraSignal),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        const error = Error(
          data.error || `Gateway content request failed (${res.status})`,
        ) as GatewayContentError;
        error.status = res.status;
        error.code = data.code;
        throw this.handleFailure(error, res);
      }
      return (await res.json()) as T;
    } catch (error) {
      throw this.handleFailure(error);
    }
  }

  private updateAccountMeta(response: { namespace: string; quota: ContentQuota }) {
    this.namespace = response.namespace;
    this.quota = response.quota;
  }

  async list(query: ContentListQuery = {}): Promise<ContentListResponse> {
    this.assertActive();
    const url = new URL('/content', this.gateway.url);
    if (query.passive) url.searchParams.set('passive', '1');
    if (query.kind) url.searchParams.set('kind', query.kind);
    if (query.namespace) url.searchParams.set('namespace', query.namespace);
    if (query.q) url.searchParams.set('q', query.q);
    if (query.owner) url.searchParams.set('owner', query.owner);
    if (query.includeDrafts) url.searchParams.set('includeDrafts', '1');
    if (query.limit) url.searchParams.set('limit', String(query.limit));
    if (query.offset) url.searchParams.set('offset', String(query.offset));
    try {
      const res = await fetch(url, {
        headers: { Authorization: 'Bearer ' + this.token },
        redirect: 'error',
        signal: this.requestSignal(),
      });
      const data = await responseJson<ContentListResponse>(res);
      this.updateAccountMeta(data);
      return data;
    } catch (error) {
      throw this.handleFailure(error);
    }
  }

  async detail(id: string): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>(
      `/content/resources/${encodeURIComponent(id)}`,
      { method: 'GET' },
    );
    return data;
  }

  private collectionFor(catalog: Catalog): Collection {
    const fetchBlob = (id: string, revision: string) => this.fetchBlob(id, revision);
    return {
      catalog,
      retention: 'transient',
      async read(ref) {
        const descriptor = catalog.resources.find((entry) => matches(ref, entry));
        if (!descriptor) throw Error('Unknown resource revision ' + ref.id);
        return fetchBlob(descriptor.id, descriptor.revision);
      },
    };
  }

  async refreshCatalog(engineRevision?: string): Promise<Catalog> {
    this.assertActive();
    const revision = engineRevision ?? this.engineRevisionProvider?.() ?? this.engineRevision;
    const url = new URL('/content/catalog', this.gateway.url);
    if (revision) url.searchParams.set('engineRevision', revision);
    try {
      const res = await fetch(url, {
        headers: { Authorization: 'Bearer ' + this.token },
        redirect: 'error',
        signal: this.requestSignal(),
      });
      const data = await responseJson<ContentCatalogResponse>(res);
      this.assertActive();
      this.updateAccountMeta(data);
      this.catalog = validateCatalog(data.catalog);
      this.engineRevision = revision;
      if (this.target) this.target.replace(this.collectionFor(this.catalog));
      return this.catalog;
    } catch (error) {
      throw this.handleFailure(error);
    }
  }

  async uploadBlob(blob: Blob) {
    this.assertActive();
    const digest = await sha256(blob);
    try {
      const res = await fetch(new URL('/content/blobs', this.gateway.url), {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.token,
          'Content-Type': 'application/octet-stream',
          'X-Inkforge-Sha256': digest,
        },
        body: blob,
        redirect: 'error',
        signal: this.requestSignal(),
      });
      return await responseJson<{ sha256: string; size: number }>(res);
    } catch (error) {
      throw this.handleFailure(error);
    }
  }

  async commit(input: ContentCommitRequest, refresh = true): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>('/content/resources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (refresh) await this.refreshCatalog().catch(() => undefined);
    return data;
  }

  async duplicate(
    id: string,
    input: ContentDuplicateRequest = {},
  ): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>(
      `/content/resources/${encodeURIComponent(id)}/duplicate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    await this.refreshCatalog().catch(() => undefined);
    return data;
  }

  async publish(
    id: string,
    revision?: string,
    refresh = true,
  ): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>(
      `/content/resources/${encodeURIComponent(id)}/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(revision ? { revision } : {}),
      },
    );
    if (refresh) await this.refreshCatalog().catch(() => undefined);
    return data;
  }

  async updateAccess(id: string, body: ContentAccessRequest): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>(
      `/content/resources/${encodeURIComponent(id)}/access`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    await this.refreshCatalog().catch(() => undefined);
    return data;
  }

  /** Authoritative current export policy for an exact revision (defaults to published). */
  async exportPolicy(id: string, revision?: string): Promise<ExportPolicy> {
    const url = new URL(
      `/content/resources/${encodeURIComponent(id)}/export-policy`,
      this.gateway.url,
    );
    if (revision) url.searchParams.set('revision', revision);
    try {
      const res = await fetch(url, {
        headers: { Authorization: 'Bearer ' + this.token },
        redirect: 'error',
        signal: this.requestSignal(),
      });
      const data = await responseJson<ExportPolicy>(res);
      this.assertActive();
      return data;
    } catch (error) {
      throw this.handleFailure(error);
    }
  }

  /** Operator-only dynamic restriction applied to all revisions of a resource. */
  async setOperatorRestrictions(
    id: string,
    restrictions: readonly ResourceRestriction[],
  ): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>(
      `/content/resources/${encodeURIComponent(id)}/restrictions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ restrictions }),
      },
    );
    await this.refreshCatalog().catch(() => undefined);
    return data;
  }

  private async requestBytes(
    path: string,
    extraSignal?: AbortSignal,
    timeout = this.timeout,
  ): Promise<Uint8Array<ArrayBuffer>> {
    this.assertActive();
    const res = await fetch(new URL(path, this.gateway.url), {
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + this.token },
      signal: this.requestSignal(timeout, extraSignal),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      const error = Error(data.error || `Gateway request failed (${res.status})`) as GatewayContentError;
      error.status = res.status;
      error.code = data.code;
      throw this.handleFailure(error, res);
    }
    const raw = new Uint8Array(await res.arrayBuffer());
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    return bytes;
  }

  private runtimeCollectionId(worldId: string, revision: string) {
    const safeWorld = worldId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'world';
    const safeRevision = 'r_' + revision.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    return resourceId(`gateway:environment/${safeWorld}/${safeRevision}`);
  }

  private validateRuntimeEnvironment(
    environment: RuntimeEnvironmentResponse,
    worldId: string,
    revision: string,
  ) {
    if (
      !environment ||
      environment.worldId !== worldId ||
      environment.revision !== revision ||
      environment.manifest?.worldId !== worldId ||
      environment.manifest?.revision !== revision ||
      !Array.isArray(environment.manifest.client) ||
      !Array.isArray(environment.manifest.clientRoots)
    ) {
      throw Error('Invalid runtime environment response');
    }
    for (const descriptor of environment.manifest.client) {
      if (descriptor.audience !== 'client') {
        throw Error(`Server-private resource ${descriptor.id} in client environment manifest`);
      }
      if (descriptor.kind === 'zone') {
        throw Error('Unexpected zone resource in client environment manifest');
      }
    }
  }

  private mountRuntimeEnvironment(
    environment: RuntimeEnvironmentResponse,
    signal: AbortSignal,
  ): ResourceId {
    if (!this.target) throw Error('Gateway content session has no client resource resolver');
    const target = this.target;
    const descriptors = new Map(
      environment.manifest.client.map((descriptor) => [
        `${descriptor.id}@${descriptor.revision}`,
        descriptor,
      ]),
    );
    const collectionId = this.runtimeCollectionId(environment.worldId, environment.revision);
    const requires: Ref[] = [];
    for (const id of ['engine:foundation', 'engine:content']) {
      const installed = target.catalog(id);
      if (installed) requires.push(reference({ id: installed.id, revision: installed.revision }));
    }
    const catalog = validateCatalog({
      format: 1,
      id: collectionId,
      revision: environment.revision,
      requires,
      resources: environment.manifest.client,
    });
    const collection: Collection = {
      catalog,
      retention: 'transient',
      read: async (ref) => {
        const descriptor = descriptors.get(`${ref.id}@${ref.revision}`);
        if (!descriptor) throw Error(`Environment resource unavailable ${ref.id}@${ref.revision}`);
        this.counters.runtimeResourceReads++;
        const download = async () => {
          this.assertActive();
          const path = `/content/runtime/environments/${encodeURIComponent(environment.worldId)}/${encodeURIComponent(environment.revision)}/resources/${encodeURIComponent(descriptor.id)}/blob?revision=${encodeURIComponent(descriptor.revision)}`;
          const bytes = await this.requestBytes(path, signal);
          this.counters.runtimeResourceRequests++;
          this.counters.runtimeResourceBytes += bytes.byteLength;
          return new Blob([bytes]);
        };
        if (this.cache && descriptor.sha256 && descriptor.size !== undefined) {
          return this.cache.fetch(descriptor, download);
        }
        return download();
      },
    };
    target.mount(collection, { hidden: true });
    return collectionId;
  }

  /**
   * Open an admitted environment from the gateway using the persistent session
   * resolver. Returns a freshly hydrated runtime zone without persistently
   * copying gateway resource bytes into the authored environment.
   */
  async openEnvironment(
    worldId: string,
    revision: string,
  ): Promise<{
    zone: Zone;
    environment: RuntimeEnvironmentResponse;
    collectionId: ResourceId;
  }> {
    this.assertActive();
    if (!this.target) throw Error('Gateway content session has no client resource resolver');
    const started = performance.now();
    const key = `${worldId}@${revision}`;
    const existing = this.runtimeEnvironments.get(key);
    if (existing) {
      // Network-free reuse is not sufficient: a sign-out/revocation or changed
      // admission must invalidate cached metadata/resolution on the next use.
      const metadataPath = `/content/runtime/environments/${encodeURIComponent(worldId)}/${encodeURIComponent(revision)}`;
      this.counters.runtimeMetadataFetches++;
      const confirmed = await this.request<RuntimeEnvironmentResponse>(
        metadataPath,
        { method: 'GET' },
        existing.controller.signal,
      );
      this.validateRuntimeEnvironment(confirmed, worldId, revision);
      if (
        confirmed.clientDocumentSha256 !== existing.environment.clientDocumentSha256 ||
        confirmed.manifest.revision !== existing.environment.manifest.revision
      ) {
        throw Error('Immutable environment revision changed on the gateway');
      }
      this.counters.runtimeEnvironmentsReused++;
      const zone = await decode(new Blob([existing.document]));
      if (zone.id !== worldId) throw Error('Unexpected zone in cached environment');
      const hydrated = await hydrateClientEnvironment(zone, existing.environment.manifest, this.target);
      this.counters.runtimeEnvironmentReuseMs += performance.now() - started;
      return {
        zone: hydrated.zone,
        environment: existing.environment,
        collectionId: existing.collectionId,
      };
    }
    const envController = new AbortController();
    let collectionId: ResourceId | undefined;
    try {
      const path = `/content/runtime/environments/${encodeURIComponent(worldId)}/${encodeURIComponent(revision)}`;
      this.counters.runtimeMetadataFetches++;
      const environment = await this.request<RuntimeEnvironmentResponse>(
        path,
        { method: 'GET' },
        envController.signal,
      );
      this.validateRuntimeEnvironment(environment, worldId, revision);
      let document: Uint8Array<ArrayBuffer>;
      const cachedDocument = this.cache
        ? await this.cache.getRaw(environment.clientDocumentSha256)
        : undefined;
      if (cachedDocument) {
        if (cachedDocument.size !== environment.clientDocumentSize) {
          throw Error('Cached client environment document size mismatch');
        }
        this.counters.runtimeDocumentCacheHits++;
        const raw = new Uint8Array(await cachedDocument.arrayBuffer());
        document = new Uint8Array(raw.byteLength);
        document.set(raw);
      } else {
        this.counters.runtimeDocumentFetches++;
        document = await this.requestBytes(path + '/document', envController.signal);
        this.counters.runtimeDocumentBytesFetched += document.byteLength;
        if (document.byteLength !== environment.clientDocumentSize) {
          throw Error('Client environment document size mismatch');
        }
        if ((await sha256(new Blob([document]))) !== environment.clientDocumentSha256) {
          throw Error('Client environment document digest mismatch');
        }
        if (this.cache) {
          await this.cache.putRaw(
            environment.clientDocumentSha256,
            new Blob([new Uint8Array(document)]),
          );
        }
      }
      const zone = await decode(new Blob([document]));
      if (zone.id !== worldId) throw Error('Unexpected environment document zone');
      collectionId = this.mountRuntimeEnvironment(environment, envController.signal);
      const hydrated = await hydrateClientEnvironment(zone, environment.manifest, this.target);
      this.runtimeEnvironments.set(key, {
        worldId,
        revision,
        collectionId,
        environment,
        document,
        controller: envController,
      });
      this.counters.runtimeEnvironmentsOpened++;
      this.counters.runtimeEnvironmentOpenMs += performance.now() - started;
      return { zone: hydrated.zone, environment, collectionId };
    } catch (error) {
      envController.abort();
      if (collectionId) {
        try {
          this.target.unmount(collectionId);
        } catch {
          // Best-effort cleanup after hydration failure.
        }
      }
      throw this.handleFailure(error);
    }
  }

  private runtimeAppearanceCollectionId(appearanceId: string) {
    const safe = appearanceId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || 'appearance';
    return resourceId(`gateway:appearance/${safe}`);
  }

  /**
   * Open the authorized client visual closure for a character appearance and
   * bind exact gateway resources to deterministic runtime handles.
   */
  private appearanceScope(entry: {
    appearanceId: string;
    hydrated: import('../engine/representation').ModelRepresentation;
  }) {
    let released = false;
    return {
      representation: structuredClone(entry.hydrated),
      release: () => {
        if (released) return;
        released = true;
        this.releaseAppearanceEntry(entry);
      },
    };
  }

  private async mountAppearance(
    appearanceId: string,
    metadata: RuntimeAppearanceResponse,
    epoch: number,
  ) {
    if (!this.target) throw Error('Gateway content session has no client resource resolver');
    const descriptors = new Map(
      metadata.client.map((descriptor) => [
        `${descriptor.id}@${descriptor.revision}`,
        descriptor,
      ]),
    );
    const collectionId = this.runtimeAppearanceCollectionId(appearanceId);
    try {
      if (metadata.client.length) {
        if (this.target.catalog(collectionId)) {
          try {
            this.target.unmount(collectionId);
          } catch {
            // Replace the transient appearance collection below.
          }
        }
        const requires: Ref[] = [];
        for (const id of ['engine:foundation', 'engine:content']) {
          const installed = this.target.catalog(id);
          if (installed) requires.push(reference({ id: installed.id, revision: installed.revision }));
        }
        const catalog = validateCatalog({
          format: 1,
          id: collectionId,
          revision: metadata.appearanceId,
          requires,
          resources: metadata.client,
        });
        this.target.mount(
          {
            catalog,
            retention: 'transient',
            read: async (ref) => {
              this.assertActive();
              const descriptor = descriptors.get(`${ref.id}@${ref.revision}`);
              if (!descriptor) {
                throw Error(`Appearance resource unavailable ${ref.id}@${ref.revision}`);
              }
              const read = async () => {
                this.assertActive();
                this.counters.runtimeResourceReads++;
                const path = `/content/runtime/appearances/${encodeURIComponent(appearanceId)}/resources/${encodeURIComponent(descriptor.id)}/blob?revision=${encodeURIComponent(descriptor.revision)}`;
                const bytes = await this.requestBytes(path);
                this.assertActive();
                this.counters.runtimeResourceRequests++;
                this.counters.runtimeResourceBytes += bytes.byteLength;
                this.counters.appearanceBytes += bytes.byteLength;
                return new Blob([bytes]);
              };
              if (this.cache && descriptor.sha256 && descriptor.size !== undefined) {
                const data = await this.cache.fetch(descriptor, read);
                this.assertActive();
                return data;
              }
              return read();
            },
          },
          { hidden: true },
        );
      }
      const bindings = await bindRuntimeDescriptors(this.target, metadata.client, []);
      this.assertActive();
      if (this.appearanceEpoch !== epoch) throw Error('Appearance scope was closed');
      const handlesById = new Map<string, string>();
      for (const dependency of metadata.dependencies) {
        const handle = bindings.handlesByRef.get(runtimeRefKey(dependency));
        if (!handle) {
          throw Error(
            `Appearance dependency ${dependency.id}@${dependency.revision} is not mounted`,
          );
        }
        handlesById.set(dependency.id, handle);
      }
      const hydrated = rewriteAppearanceRepresentation(metadata, handlesById);
      this.assertActive();
      if (this.appearanceEpoch !== epoch) throw Error('Appearance scope was closed');
      const entry = {
        appearanceId,
        ...(metadata.client.length ? { collectionId } : {}),
        metadata,
        hydrated,
        refs: 0,
      };
      this.runtimeAppearances.set(appearanceId, entry);
      return { metadata, collectionId, hydrated };
    } catch (error) {
      if (metadata.client.length) {
        try {
          this.target.unmount(collectionId);
        } catch {
          // Best-effort cleanup after hydration failure.
        }
      }
      throw this.handleFailure(error);
    }
  }

  async openAppearance(appearanceId: string): Promise<{
    representation: import('../engine/representation').ModelRepresentation;
    release(): void;
  }> {
    this.assertActive();
    if (!this.target) throw Error('Gateway content session has no client resource resolver');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(appearanceId)) {
      throw Error('Invalid character appearance token');
    }
    const epoch = this.appearanceEpoch;
    const metadata = validateRuntimeAppearance(
      await this.request<RuntimeAppearanceResponse>(
        `/content/runtime/appearances/${encodeURIComponent(appearanceId)}`,
        { method: 'GET' },
      ),
      appearanceId,
    );
    this.assertActive();
    if (epoch !== this.appearanceEpoch) throw Error('Appearance scope was closed');
    const existing = this.runtimeAppearances.get(appearanceId);
    if (existing && JSON.stringify(existing.metadata) === JSON.stringify(metadata)) {
      existing.refs++;
      return this.appearanceScope(existing);
    }
    const pending = this.appearanceLoads.get(appearanceId);
    if (pending) {
      await pending;
      this.assertActive();
      const entry = this.runtimeAppearances.get(appearanceId);
      if (!entry || JSON.stringify(entry.metadata) !== JSON.stringify(metadata)) {
        throw Error('Appearance metadata changed while opening');
      }
      entry.refs++;
      return this.appearanceScope(entry);
    }
    if (existing) this.dropAppearance(appearanceId);
    const load = this.mountAppearance(appearanceId, metadata, epoch);
    this.appearanceLoads.set(appearanceId, load);
    try {
      await load;
      this.assertActive();
      const entry = this.runtimeAppearances.get(appearanceId);
      if (!entry || JSON.stringify(entry.metadata) !== JSON.stringify(metadata)) {
        throw Error('Appearance metadata changed while opening');
      }
      entry.refs++;
      return this.appearanceScope(entry);
    } finally {
      if (this.appearanceLoads.get(appearanceId) === load) {
        this.appearanceLoads.delete(appearanceId);
      }
    }
  }

  private releaseAppearanceEntry(entry: {
    appearanceId: string;
    hydrated: import('../engine/representation').ModelRepresentation;
  }) {
    const current = this.runtimeAppearances.get(entry.appearanceId);
    if (!current || current !== entry) return;
    current.refs--;
    if (current.refs <= 0) this.dropAppearance(entry.appearanceId);
  }

  private dropAppearance(appearanceId: string) {
    const entry = this.runtimeAppearances.get(appearanceId);
    if (!entry) return;
    this.runtimeAppearances.delete(appearanceId);
    if (entry.collectionId && this.target) {
      try {
        this.target.unmount(entry.collectionId);
      } catch {
        // Authorization is cleared even if the collection was already removed.
      }
    }
  }

  /** Release all runtime appearance authorizations and mounted aliases. */
  closeAllAppearances() {
    this.appearanceEpoch++;
    for (const id of [...this.runtimeAppearances.keys()]) this.dropAppearance(id);
    this.appearanceLoads.clear();
  }

  /** Release runtime authorization for selected environments; verified caches remain intact. */
  closeEnvironment(worldId: string, revision: string) {
    const key = `${worldId}@${revision}`;
    const state = this.runtimeEnvironments.get(key);
    if (!state) return;
    state.controller.abort();
    this.runtimeEnvironments.delete(key);
    if (this.target) {
      try {
        this.target.unmount(state.collectionId);
      } catch {
        // Authorization for the catalog is still dropped from this session.
      }
    }
  }

  closeEnvironmentsExcept(keys: readonly string[]) {
    const keep = new Set(keys);
    for (const key of [...this.runtimeEnvironments.keys()]) {
      if (keep.has(key)) continue;
      const state = this.runtimeEnvironments.get(key)!;
      this.closeEnvironment(state.worldId, state.revision);
    }
  }

  closeAllEnvironments() {
    this.closeEnvironmentsExcept([]);
  }

  async signOut() {
    try {
      if (!this.invalidated) {
        await this.request('/content/session/logout', { method: 'POST' });
      }
    } catch {
      // Local authorization cleanup must still complete if the gateway is unreachable.
    } finally {
      this.dispose('Signed out');
    }
  }

  async fetchBlob(id: string, revision?: string, pocket?: string): Promise<Blob> {
    this.assertActive();
    const url = new URL(`/content/resources/${encodeURIComponent(id)}/blob`, this.gateway.url);
    if (pocket) url.searchParams.set('pocket', pocket);
    if (revision) url.searchParams.set('revision', revision);
    try {
      const res = await fetch(url, {
        headers: { Authorization: 'Bearer ' + this.token },
        redirect: 'error',
        signal: this.requestSignal(),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        const error = Error(data.error || `Could not read ${id}`) as GatewayContentError;
        error.status = res.status;
        error.code = data.code;
        throw this.handleFailure(error, res);
      }
      this.assertActive();
      return res.blob();
    } catch (error) {
      throw this.handleFailure(error);
    }
  }

  /**
   * Resolve exact resources needed to author a pinned environment. Client
   * descriptors are mounted into the shared resolver (hidden, exact revision)
   * so renderers/previews can resolve them without copying bytes into the zone.
   * Server-audience resources are fetched directly for authorized Studio tools
   * and never mounted into the client resolver.
   */
  async resolveAuthoringRefs(
    refs: readonly Ref[],
    pocket?: string,
  ): Promise<{
    descriptors: Descriptor[];
    read(ref: Ref): Promise<Blob>;
  }> {
    this.assertActive();
    const descriptors = new Map<string, Descriptor>();
    const scoped = new Map<string, Descriptor>();
    if (pocket) {
      const scene = await this.request<Descriptor[]>(
        '/content/authoring?pocket=' + encodeURIComponent(pocket),
      );
      for (const d of scene) scoped.set(d.id + '@' + d.revision, d);
    }
    const read = (ref: Ref) =>
      this.fetchBlob(ref.id, ref.revision, scoped.has(ref.id + '@' + ref.revision) ? pocket : undefined);
    const visiting = new Set<string>();
    const visit = async (raw: Ref, known?: ContentResourceDetail): Promise<void> => {
      const ref = reference(raw);
      if (ref.id.startsWith('engine:')) return;
      const key = `${ref.id}@${ref.revision}`;
      if (descriptors.has(key)) return;
      if (visiting.has(key)) return;
      visiting.add(key);
      const bound = scoped.get(key);
      if (bound) {
        if (!matches(ref, bound)) throw Error('Pinned resource digest mismatch');
        for (const dep of bound.dependencies) await visit(dep);
        descriptors.set(key, bound);
        visiting.delete(key);
        return;
      }
      const detail = known ?? (await this.detail(ref.id));
      const revision = detail.revisions.find((entry) => entry.revision === ref.revision);
      if (!revision) throw Error(`Unknown resource revision ${ref.id}@${ref.revision}`);
      if (ref.sha256 && ref.sha256 !== revision.sha256) {
        throw Error(`Digest mismatch for ${ref.id}@${ref.revision}`);
      }
      if (revision.state !== 'published') {
        throw Error(`Resource ${ref.id}@${ref.revision} is not published`);
      }
      const descriptor: Descriptor = {
        id: revision.id,
        revision: revision.revision,
        sha256: revision.sha256,
        kind: revision.kind,
        audience: revision.audience,
        size: revision.size,
        dependencies: revision.dependencies,
        ...(revision.capabilities ? { capabilities: revision.capabilities } : {}),
        ...(revision.restrictions?.length ? { restrictions: revision.restrictions } : {}),
        ...(revision.restrictionProvenance?.length
          ? { restrictionProvenance: revision.restrictionProvenance }
          : {}),
      };
      for (const dependency of revision.dependencies) await visit(dependency);
      descriptors.set(key, descriptor);
      visiting.delete(key);
    };
    for (const ref of refs) await visit(ref);
    const all = [...descriptors.values()];
    const client = all.filter((descriptor) => descriptor.audience === 'client');
    if (this.target) {
      const pinId = resourceId('gateway:authoring-pins');
      if (this.target.catalog(pinId)) this.target.unmount(pinId);
      const requires: Ref[] = [];
      for (const id of ['engine:foundation', 'engine:content']) {
        const installed = this.target.catalog(id);
        if (installed) requires.push(reference({ id: installed.id, revision: installed.revision }));
      }
      if (client.length) {
        const catalog = validateCatalog({
          format: 1,
          id: pinId,
          revision:
            'pin' +
            (
              await sha256(new Blob([JSON.stringify(client.map((d) => [d.id, d.revision, d.sha256]))]))
            ).slice(0, 32),
          requires,
          resources: client,
        });
        this.target.mount(
          {
            catalog,
            retention: 'transient',
            read,
          },
          { hidden: true },
        );
      }
    }
    return {
      descriptors: all,
      read: async (raw) => {
        const ref = reference(raw);
        if (ref.id.startsWith('engine:'))
          return this.target ? this.target.read(ref) : (await foundation()).read(ref);
        return read(ref);
      },
    };
  }

  /**
   * Build a revision-specific resolver for Studio preview (including drafts)
   * without importing the resource into a zone or the shared catalog resolver.
   */
  async previewResolver(
    id: string,
    revision?: string,
  ): Promise<{
    resources: Resources;
    root: Ref;
    detail: ContentResourceDetail;
    revision: ContentRevisionSummary;
  }> {
    const detail = await this.detail(id);
    const rootRevision =
      (revision ? detail.revisions.find((rev) => rev.revision === revision) : undefined) ??
      revisionOf(detail, detail.publishedRevision ? 'published' : 'draft');
    const descriptors = new Map<string, Descriptor>();
    let needsEngine = false;

    const visit = async (ref: Ref, known?: ContentResourceDetail): Promise<void> => {
      if (ref.id.startsWith('engine:')) {
        needsEngine = true;
        return;
      }
      const depDetail = known ?? (await this.detail(ref.id));
      const rev = depDetail.revisions.find((entry) => entry.revision === ref.revision);
      if (!rev) throw Error(`Unknown revision ${ref.id}@${ref.revision}`);
      if (rev.audience !== 'client') throw Error(`Resource ${ref.id} is not client-visible`);
      const key = `${ref.id}@${ref.revision}`;
      if (descriptors.has(key)) return;
      descriptors.set(key, {
        id: rev.id,
        revision: rev.revision,
        sha256: rev.sha256,
        kind: rev.kind,
        audience: rev.audience,
        size: rev.size,
        dependencies: rev.dependencies,
        ...(rev.capabilities ? { capabilities: rev.capabilities } : {}),
        ...(rev.restrictions?.length ? { restrictions: rev.restrictions } : {}),
        ...(rev.restrictionProvenance?.length
          ? { restrictionProvenance: rev.restrictionProvenance }
          : {}),
      });
      for (const dependency of rev.dependencies) await visit(dependency);
    };

    await visit({ id: rootRevision.id, revision: rootRevision.revision, sha256: rootRevision.sha256 }, detail);
    const resources = new Resources('client');
    resources.mount(await foundation());
    let requires: Ref[] = [];
    if (needsEngine) {
      const engine = await loadBundledEngineContent();
      resources.mount(engine.collection);
      requires = [engine.ref];
    }
    const list = [...descriptors.values()].sort((a, b) => a.id.localeCompare(b.id));
    const catalog = validateCatalog({
      format: 1,
      id: 'gateway:preview',
      revision: 'p' + (await sha256(new Blob([JSON.stringify(list)]))).slice(0, 32),
      requires,
      resources: list,
    });
    resources.mount(this.collectionFor(catalog));
    return {
      resources,
      root: reference({
        id: rootRevision.id,
        revision: rootRevision.revision,
        sha256: rootRevision.sha256,
      }),
      detail,
      revision: rootRevision,
    };
  }

  /**
   * Upload and commit a supported model (GLB, self-contained glTF, or glTF with
   * companion buffer/image files selected alongside it). Companion files become
   * independent resources referenced by exact revision.
   */
  async importModel(
    files: readonly File[],
    options: {
      title?: string;
      description?: string;
      visibility?: 'public' | 'restricted' | 'private';
      restrictions?: ResourceRestriction[];
      publish?: boolean;
      path?: string;
    } = {},
  ): Promise<ContentResourceDetail> {
    if (!this.canAuthor()) throw Error('This account lacks content authoring permission');
    const publish = options.publish !== false;
    if (publish && !this.canPublish()) throw Error('This account lacks content publishing permission');
    if (!this.namespace) await this.list();
    const visibility = options.visibility ?? 'public';
    const modelFiles = files.filter((file) => /\.(gltf|glb)$/i.test(file.name));
    if (modelFiles.length !== 1) {
      throw Error('Select exactly one .gltf or .glb model file');
    }
    const root = modelFiles[0];
    safeFileName(root.name);
    const rootBytes = new Uint8Array(await root.arrayBuffer());
    const inspection = inspectEngineContent(root.name, rootBytes);
    if (inspection.kind !== 'model') throw Error(`${root.name} is not a valid glTF/GLB model`);
    const rootPath = options.path ?? `models/${root.name}`;
    if (!/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(rootPath)) {
      throw Error('Invalid model path');
    }
    const rootDir = rootPath.includes('/') ? rootPath.slice(0, rootPath.lastIndexOf('/')) : '';
    const companionByLeaf = new Map<string, File>();
    for (const file of files) {
      if (file === root) continue;
      if (companionByLeaf.has(file.name)) {
        throw Error(`Ambiguous companion file name "${file.name}"`);
      }
      companionByLeaf.set(file.name, file);
    }
    const expectedDeps = inspection.dependencies;
    const dependencyRefs: Ref[] = [];
    const usedCompanions = new Set<string>();
    for (const relative of expectedDeps) {
      const leaf = relative.includes('/') ? relative.slice(relative.lastIndexOf('/') + 1) : relative;
      const companion = companionByLeaf.get(leaf);
      if (!companion) {
        throw Error(`Missing glTF companion file "${relative}" required by ${root.name}`);
      }
      usedCompanions.add(leaf);
      safeFileName(companion.name);
      const depPath = rootDir ? `${rootDir}/${relative}` : relative;
      if (!/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(depPath)) {
        throw Error(`Unsupported glTF dependency path "${depPath}"`);
      }
      const extension = leaf.slice(leaf.lastIndexOf('.') + 1).toLowerCase();
      const kind: Kind = ['png', 'jpg', 'jpeg', 'webp'].includes(extension) ? 'texture' : 'binary';
      const uploaded = await this.uploadBlob(companion);
      const committed = await this.commit({
        path: depPath,
        kind,
        audience: 'client',
        visibility,
        ...(options.restrictions !== undefined ? { restrictions: options.restrictions } : {}),
        sha256: uploaded.sha256,
        dependencies: [],
        publish,
      });
      const revision = revisionOf(
        committed,
        publish ? 'published' : 'draft',
      );
      dependencyRefs.push({
        id: committed.id,
        revision: revision.revision,
        sha256: revision.sha256,
      });
    }
    for (const leaf of companionByLeaf.keys()) {
      if (!usedCompanions.has(leaf)) {
        throw Error(`Unused companion file "${leaf}" selected with ${root.name}`);
      }
    }
    const uploadedRoot = await this.uploadBlob(root);
    return this.commit({
      path: rootPath,
      kind: 'model',
      audience: 'client',
      visibility,
      ...(options.title ? { title: options.title } : {}),
      ...(options.description ? { description: options.description } : {}),
      ...(options.restrictions !== undefined ? { restrictions: options.restrictions } : {}),
      sha256: uploadedRoot.sha256,
      dependencies: dependencyRefs,
      publish,
    });
  }
}
