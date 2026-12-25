import {
  matches,
  reference,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type Descriptor,
  type Kind,
  type Ref,
  type ResourceId,
} from './catalog';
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
} & Partial<Access>;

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
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw Error(data.error || `Gateway content request failed (${res.status})`);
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
  private engineRevision?: string;

  constructor(
    readonly gateway: Gateway,
    auth: GatewayContentAuth,
    readonly timeout = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
    private readonly target?: Resources,
    private readonly engineRevisionProvider?: () => string | undefined,
  ) {
    this.token = auth.session;
    this.account = auth.account;
    this.capabilities = {
      roles: auth.roles ?? [],
      permissions: auth.permissions ?? {},
      effective: auth.effective ?? { permissions: {} },
    };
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

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(new URL(path, this.gateway.url), {
      ...init,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + this.token,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(this.timeout),
    });
    return responseJson<T>(res);
  }

  private updateAccountMeta(response: { namespace: string; quota: ContentQuota }) {
    this.namespace = response.namespace;
    this.quota = response.quota;
  }

  async list(query: ContentListQuery = {}): Promise<ContentListResponse> {
    const url = new URL('/content', this.gateway.url);
    if (query.kind) url.searchParams.set('kind', query.kind);
    if (query.namespace) url.searchParams.set('namespace', query.namespace);
    if (query.q) url.searchParams.set('q', query.q);
    if (query.owner) url.searchParams.set('owner', query.owner);
    if (query.includeDrafts) url.searchParams.set('includeDrafts', '1');
    if (query.limit) url.searchParams.set('limit', String(query.limit));
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + this.token },
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout),
    });
    const data = await responseJson<ContentListResponse>(res);
    this.updateAccountMeta(data);
    return data;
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
    const revision = engineRevision ?? this.engineRevisionProvider?.() ?? this.engineRevision;
    const url = new URL('/content/catalog', this.gateway.url);
    if (revision) url.searchParams.set('engineRevision', revision);
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + this.token },
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout),
    });
    const data = await responseJson<ContentCatalogResponse>(res);
    this.updateAccountMeta(data);
    this.catalog = validateCatalog(data.catalog);
    this.engineRevision = revision;
    if (this.target) this.target.replace(this.collectionFor(this.catalog));
    return this.catalog;
  }

  async uploadBlob(blob: Blob) {
    const digest = await sha256(blob);
    const res = await fetch(new URL('/content/blobs', this.gateway.url), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + this.token,
        'Content-Type': 'application/octet-stream',
        'X-Inkforge-Sha256': digest,
      },
      body: blob,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout),
    });
    return responseJson<{ sha256: string; size: number }>(res);
  }

  async commit(input: ContentCommitRequest): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>('/content/resources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    await this.refreshCatalog().catch(() => undefined);
    return data;
  }

  async publish(id: string, revision?: string): Promise<ContentResourceDetail> {
    const data = await this.request<ContentResourceDetail>(
      `/content/resources/${encodeURIComponent(id)}/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(revision ? { revision } : {}),
      },
    );
    await this.refreshCatalog().catch(() => undefined);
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

  async fetchBlob(id: string, revision?: string): Promise<Blob> {
    const url = new URL(`/content/resources/${encodeURIComponent(id)}/blob`, this.gateway.url);
    if (revision) url.searchParams.set('revision', revision);
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + this.token },
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw Error(data.error || `Could not read ${id}`);
    }
    return res.blob();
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
    const descriptors = new Map<ResourceId, Descriptor>();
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
      const existing = descriptors.get(ref.id);
      if (existing) {
        if (existing.revision !== rev.revision || existing.sha256 !== rev.sha256) {
          throw Error(
            `Preview requires multiple revisions of ${ref.id}; resolve each revision separately`,
          );
        }
        return;
      }
      descriptors.set(ref.id, {
        id: rev.id,
        revision: rev.revision,
        sha256: rev.sha256,
        kind: rev.kind,
        audience: rev.audience,
        size: rev.size,
        dependencies: rev.dependencies,
        ...(rev.capabilities ? { capabilities: rev.capabilities } : {}),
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
      sha256: uploadedRoot.sha256,
      dependencies: dependencyRefs,
      publish,
    });
  }
}
