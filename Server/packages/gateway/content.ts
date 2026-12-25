import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  namespaceOf,
  reference,
  resourceId,
  resourceKinds,
  validateCatalog,
  validateResourceCapabilities,
  type Catalog,
  type Descriptor,
  type Kind,
  type Ref,
  type ResourceId,
} from '../../../src/resources/catalog';
import { capabilitiesForBlob } from '../../../src/resources/capabilities';
import { inspectEngineContent } from '../../../src/resources/engineContent';
import {
  can,
  canAuthorContent,
  canManageContent,
  canPublishContent,
  type Access,
} from '../shared/permissions';
import type { ServerSettings } from '../shared/settings';
import type {
  ContentAccessRequest,
  ContentCatalogResponse,
  ContentCommitRequest,
  ContentGrant,
  ContentGrantLevel,
  ContentListQuery,
  ContentListResponse,
  ContentOwner,
  ContentQuota,
  ContentResourceDetail,
  ContentResourceSummary,
  ContentRevisionSummary,
  ContentVisibility,
} from '../shared/content';

const VISIBILITIES: readonly ContentVisibility[] = ['public', 'restricted', 'private'];
const RESERVED_NAMESPACES = new Set(['engine', 'project', 'world', 'gateway', 'system', 'inkforge']);
const M1_KINDS: readonly Kind[] = ['model', 'texture', 'binary', 'content'];
const MAX_CATALOG_RESOURCES = 4096;

type ResourceRow = {
  realm: string;
  id: string;
  namespace: string;
  kind: Kind;
  audience: 'client' | 'server';
  owner_kind: ContentOwner['kind'];
  owner_id: string;
  visibility: ContentVisibility;
  title: string | null;
  description: string | null;
  published_revision: string | null;
  created_at: number;
  updated_at: number;
};

type RevisionRow = {
  realm: string;
  id: string;
  revision: string;
  kind: Kind;
  audience: 'client' | 'server';
  sha256: string;
  size: number;
  dependencies: string;
  capabilities: string | null;
  title: string | null;
  description: string | null;
  state: 'draft' | 'published';
  created_by: string;
  created_at: number;
  published_at: number | null;
};

type GrantRow = {
  subject_kind: ContentGrant['subjectKind'];
  subject_id: string;
  level: ContentGrantLevel;
};

export type ContentActor = { account: string; access: Access };

type ContentAudit = (
  actor: string,
  action: string,
  target: string,
  details?: Record<string, unknown>,
) => void;

/** Stable SHA-256 digest over raw bytes (used for upload/commit and catalog revisions). */
function sha256Hex(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validVisibility(value: unknown): value is ContentVisibility {
  return typeof value === 'string' && (VISIBILITIES as readonly string[]).includes(value);
}

function textField(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > 512) throw Error(`Invalid ${label}`);
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function safePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw Error('Missing resource path');
  const path = value.trim();
  if (path.length > 180 || path.startsWith('/') || path.endsWith('/') || path.includes('\\')) {
    throw Error('Invalid resource path');
  }
  for (const segment of path.split('/')) {
    if (!segment || segment === '.' || segment === '..' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment)) {
      throw Error('Invalid resource path');
    }
  }
  return path;
}

function safeNamespace(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length < 2 ||
    value.length > 48 ||
    !/^[a-z][a-z0-9.-]*$/.test(value) ||
    RESERVED_NAMESPACES.has(value)
  ) {
    throw Error('Invalid or reserved namespace');
  }
  return value;
}

function normalizeSubject(kind: unknown, id: unknown): { kind: 'account' | 'collective'; id: string } {
  if (kind !== 'account' && kind !== 'collective') throw Error('Invalid grant subject kind');
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw Error('Invalid grant subject');
  }
  const normalized = kind === 'account' ? id.toLowerCase() : id.toLowerCase();
  if (normalized === 'server') throw Error('Invalid grant subject');
  return { kind, id: normalized };
}

function ownerMatches(owner: ContentOwner, actor: ContentActor) {
  return owner.kind === 'account' && owner.id === actor.account.toLowerCase();
}

function grantMatches(
  grant: Pick<GrantRow, 'subject_kind' | 'subject_id'>,
  actor: ContentActor,
) {
  if (grant.subject_kind === 'account') return grant.subject_id === actor.account.toLowerCase();
  return actor.access.roles.some((role) => role.toLowerCase() === grant.subject_id.toLowerCase());
}

function canReadPublished(
  resource: Pick<ResourceRow, 'owner_kind' | 'owner_id' | 'visibility'>,
  actor: ContentActor,
  grants: readonly Pick<GrantRow, 'subject_kind' | 'subject_id' | 'level'>[],
) {
  if (ownerMatches({ kind: resource.owner_kind, id: resource.owner_id }, actor)) return true;
  if (canManageContent(actor.access) || can(actor.access, 'content.read')) return true;
  if (resource.visibility === 'public') return true;
  return grants.some((grant) => grantMatches(grant, actor));
}

function canEditResource(
  resource: Pick<ResourceRow, 'owner_kind' | 'owner_id'>,
  actor: ContentActor,
  grants: readonly Pick<GrantRow, 'subject_kind' | 'subject_id' | 'level'>[],
) {
  if (ownerMatches({ kind: resource.owner_kind, id: resource.owner_id }, actor)) return true;
  if (canManageContent(actor.access)) return true;
  return grants.some((grant) => grant.level === 'edit' && grantMatches(grant, actor));
}

function revisionRowToSummary(row: RevisionRow): ContentRevisionSummary {
  const capabilities = row.capabilities
    ? validateResourceCapabilities(JSON.parse(row.capabilities), `capabilities for ${row.id}`)
    : undefined;
  const dependencies = JSON.parse(row.dependencies) as Ref[];
  return {
    id: row.id as ResourceId,
    revision: row.revision,
    sha256: row.sha256,
    size: row.size,
    kind: row.kind,
    audience: row.audience,
    dependencies,
    ...(capabilities ? { capabilities } : {}),
    ...(row.title ? { title: row.title } : {}),
    ...(row.description ? { description: row.description } : {}),
    state: row.state,
    createdBy: row.created_by,
    createdAt: row.created_at,
    ...(row.published_at !== null ? { publishedAt: row.published_at } : {}),
  };
}

function resourceRowToSummary(
  row: ResourceRow,
  draftRevision: string | undefined,
): ContentResourceSummary {
  const owner: ContentOwner = { kind: row.owner_kind, id: row.owner_id };
  return {
    id: row.id as ResourceId,
    namespace: row.namespace,
    kind: row.kind,
    audience: row.audience,
    owner,
    visibility: row.visibility,
    ...(row.title ? { title: row.title } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.published_revision ? { publishedRevision: row.published_revision } : {}),
    ...(draftRevision ? { draftRevision } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Gateway-managed content repository.
 *
 * Stores resource identity/ownership/access in the gateway SQLite database and
 * immutable revision metadata, with verified bytes in content-addressed local
 * blob storage. Authorization decisions are made here using the caller's
 * resolved account and effective permissions.
 */
export class ContentRepository {
  readonly contentDir: string;
  private readonly blobsDir: string;

  constructor(
    private readonly db: Database,
    private readonly realm: string,
    contentDir: string,
    private readonly settings: ServerSettings['content'],
    private readonly audit?: ContentAudit,
  ) {
    this.contentDir = resolve(contentDir);
    this.blobsDir = join(this.contentDir, 'blobs');
    mkdirSync(this.blobsDir, { recursive: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS content_namespaces(
        realm TEXT NOT NULL,
        namespace TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(realm, namespace)
      );
      CREATE TABLE IF NOT EXISTS content_owner_namespaces(
        realm TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        PRIMARY KEY(realm, owner_kind, owner_id)
      );
      CREATE TABLE IF NOT EXISTS content_resources(
        realm TEXT NOT NULL,
        id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        kind TEXT NOT NULL,
        audience TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        visibility TEXT NOT NULL,
        title TEXT,
        description TEXT,
        published_revision TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(realm, id)
      );
      CREATE TABLE IF NOT EXISTS content_revisions(
        realm TEXT NOT NULL,
        id TEXT NOT NULL,
        revision TEXT NOT NULL,
        kind TEXT NOT NULL,
        audience TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        dependencies TEXT NOT NULL,
        capabilities TEXT,
        title TEXT,
        description TEXT,
        state TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        published_at INTEGER,
        PRIMARY KEY(realm, id, revision)
      );
      CREATE TABLE IF NOT EXISTS content_grants(
        realm TEXT NOT NULL,
        id TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        level TEXT NOT NULL,
        PRIMARY KEY(realm, id, subject_kind, subject_id)
      );
      CREATE TABLE IF NOT EXISTS content_uploads(
        realm TEXT NOT NULL,
        account TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(realm, account, sha256)
      );
      CREATE INDEX IF NOT EXISTS idx_content_resources_owner
        ON content_resources(realm, owner_kind, owner_id);
      CREATE INDEX IF NOT EXISTS idx_content_revisions_id
        ON content_revisions(realm, id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_content_grants_id
        ON content_grants(realm, id);
    `);
  }

  private personalNamespace(actor: ContentActor): string {
    const ownerKind = 'account';
    const ownerId = actor.account.toLowerCase();
    const existing = this.db
      .query<{ namespace: string }, [string, string, string]>(
        'SELECT namespace FROM content_owner_namespaces WHERE realm=? AND owner_kind=? AND owner_id=?',
      )
      .get(this.realm, ownerKind, ownerId);
    if (existing) return existing.namespace;
    let suffix = '';
    const base = 'u-' + actor.account.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    for (;;) {
      const candidate = (base + suffix).slice(0, 48);
      const taken = this.db
        .query<{ owner_kind: string; owner_id: string }, [string, string]>(
          'SELECT owner_kind, owner_id FROM content_namespaces WHERE realm=? AND namespace=?',
        )
        .get(this.realm, candidate);
      if (!taken) {
        const now = Date.now();
        this.db.transaction(() => {
          this.db.run(
            'INSERT INTO content_namespaces(realm, namespace, owner_kind, owner_id, created_at) VALUES (?,?,?,?,?)',
            [this.realm, candidate, ownerKind, ownerId, now],
          );
          this.db.run(
            'INSERT INTO content_owner_namespaces(realm, owner_kind, owner_id, namespace) VALUES (?,?,?,?)',
            [this.realm, ownerKind, ownerId, candidate],
          );
        })();
        return candidate;
      }
      if (taken.owner_kind === ownerKind && taken.owner_id === ownerId) return candidate;
      suffix = '-' + sha256Hex(ownerKind + ':' + ownerId).slice(0, 8);
    }
  }

  private ensureNamespace(actor: ContentActor, namespace: string) {
    if (RESERVED_NAMESPACES.has(namespace)) throw Error('Reserved namespace');
    let row = this.db
      .query<{ owner_kind: string; owner_id: string }, [string, string]>(
        'SELECT owner_kind, owner_id FROM content_namespaces WHERE realm=? AND namespace=?',
      )
      .get(this.realm, namespace);
    if (!row && namespace === this.personalNamespace(actor)) {
      row = { owner_kind: 'account', owner_id: actor.account.toLowerCase() };
    }
    if (!row) {
      if (!canManageContent(actor.access)) throw Error('Namespace not owned by account');
      const now = Date.now();
      this.db.run(
        'INSERT INTO content_namespaces(realm, namespace, owner_kind, owner_id, created_at) VALUES (?,?,?,?,?)',
        [this.realm, namespace, 'account', actor.account.toLowerCase(), now],
      );
      return;
    }
    if (row.owner_kind !== 'account' || row.owner_id !== actor.account.toLowerCase()) {
      if (!canManageContent(actor.access)) throw Error('Namespace not owned by account');
    }
  }

  private blobPath(sha256: string) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid digest');
    return join(this.blobsDir, sha256.slice(0, 2), sha256);
  }

  private writeBlob(sha256: string, bytes: Uint8Array) {
    const path = this.blobPath(sha256);
    if (existsSync(path)) return;
    mkdirSync(join(this.blobsDir, sha256.slice(0, 2)), { recursive: true });
    const tmp = path + '.' + crypto.randomUUID() + '.tmp';
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  }

  private readStoredBlob(sha256: string): Uint8Array<ArrayBuffer> {
    const path = this.blobPath(sha256);
    if (!existsSync(path)) throw Error('Resource bytes not found');
    const data = readFileSync(path);
    const copy = new ArrayBuffer(data.byteLength);
    new Uint8Array(copy).set(data);
    return new Uint8Array(copy);
  }

  private resourceRow(id: string) {
    return this.db
      .query<ResourceRow, [string, string]>(
        'SELECT * FROM content_resources WHERE realm=? AND id=?',
      )
      .get(this.realm, id);
  }

  private revisionRows(id: string) {
    return this.db
      .query<RevisionRow, [string, string]>(
        `SELECT * FROM content_revisions WHERE realm=? AND id=?
         ORDER BY CAST(revision AS INTEGER) ASC, created_at ASC`,
      )
      .all(this.realm, id);
  }

  private revisionRow(id: string, revision: string) {
    return this.db
      .query<RevisionRow, [string, string, string]>(
        'SELECT * FROM content_revisions WHERE realm=? AND id=? AND revision=?',
      )
      .get(this.realm, id, revision);
  }

  private grantRows(id: string) {
    return this.db
      .query<GrantRow, [string, string]>(
        'SELECT subject_kind, subject_id, level FROM content_grants WHERE realm=? AND id=?',
      )
      .all(this.realm, id);
  }

  private usedBytes(ownerKind: string, ownerId: string) {
    return (
      this.db
        .query<{ used: number | null }, [string, string, string]>(
          `SELECT COALESCE(SUM(rev.size), 0) AS used
           FROM content_revisions rev
           JOIN content_resources res
             ON res.realm = rev.realm AND res.id = rev.id
           WHERE rev.realm=? AND res.owner_kind=? AND res.owner_id=?`,
        )
        .get(this.realm, ownerKind, ownerId)?.used ?? 0
    );
  }

  private quotaFor(actor: ContentActor): ContentQuota {
    return {
      usedBytes: this.usedBytes('account', actor.account.toLowerCase()),
      limitBytes: this.settings.accountQuotaBytes,
    };
  }

  private draftRevisionFor(row: ResourceRow) {
    return this.db
      .query<{ revision: string }, [string, string]>(
        `SELECT revision FROM content_revisions
         WHERE realm=? AND id=? AND state='draft'
         ORDER BY CAST(revision AS INTEGER) DESC, created_at DESC LIMIT 1`,
      )
      .get(this.realm, row.id)?.revision;
  }

  async putBlob(actor: ContentActor, bytes: Uint8Array, expectedSha256: string) {
    if (!canAuthorContent(actor.access)) throw Error('Access denied');
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
      throw Error('Invalid blob digest');
    }
    if (bytes.byteLength > this.settings.maxUploadBytes) {
      throw Error(`Upload exceeds limit (${this.settings.maxUploadBytes} bytes)`);
    }
    const actual = sha256Hex(bytes);
    if (actual !== expectedSha256) throw Error('Blob SHA-256 mismatch');
    const account = actor.account.toLowerCase();
    const now = Date.now();
    const pendingRow = this.db
      .query<{ size: number }, [string, string, string]>(
        'SELECT size FROM content_uploads WHERE realm=? AND account=? AND sha256=?',
      )
      .get(this.realm, account, actual);
    if (!pendingRow) {
      this.db.run('DELETE FROM content_uploads WHERE realm=? AND account=? AND created_at<?', [
        this.realm,
        account,
        now - 24 * 60 * 60 * 1000,
      ]);
      const pending =
        this.db
          .query<{ used: number | null }, [string, string]>(
            'SELECT COALESCE(SUM(size),0) AS used FROM content_uploads WHERE realm=? AND account=?',
          )
          .get(this.realm, account)?.used ?? 0;
      const committed = this.usedBytes('account', account);
      if (committed + pending + bytes.byteLength > this.settings.accountQuotaBytes) {
        throw Error(`Account content quota exceeded (${this.settings.accountQuotaBytes} bytes)`);
      }
      this.db.run(
        'INSERT INTO content_uploads(realm, account, sha256, size, created_at) VALUES (?,?,?,?,?)',
        [this.realm, account, actual, bytes.byteLength, now],
      );
    }
    this.writeBlob(actual, bytes);
    return { sha256: actual, size: bytes.byteLength };
  }

  private async inspectPayload(id: string, kind: Kind, bytes: Uint8Array<ArrayBuffer>) {
    if (!M1_KINDS.includes(kind)) {
      throw Error(
        `Gateway repository currently accepts ${M1_KINDS.join(', ')} resources; ${kind} definitions arrive in a later milestone`,
      );
    }
    const capabilities = await capabilitiesForBlob(id, kind, new Blob([bytes]));
    if (kind === 'model' && (!capabilities || !['gltf', 'glb'].includes(capabilities.format))) {
      throw Error(`Model ${id} must contain valid glTF or GLB data`);
    }
    if (kind === 'texture' && (!capabilities || capabilities.format !== 'image')) {
      throw Error(`Texture ${id} must be a supported image`);
    }
    if (
      capabilities &&
      (capabilities.format === 'gltf' || capabilities.format === 'glb') &&
      kind !== 'model'
    ) {
      throw Error(`Model capabilities require kind "model" for ${id}`);
    }
    return capabilities;
  }

  private assertDependencyIntegrity(
    actor: ContentActor,
    options: {
      id: string;
      kind: Kind;
      audience: 'client' | 'server';
      visibility: ContentVisibility;
      ownerKind: string;
      ownerId: string;
      dependencies: Ref[];
      publish: boolean;
      inspectionDependencies?: readonly string[];
    },
  ) {
    const { id, kind, audience, visibility, dependencies, publish } = options;
    const seen = new Set<string>();
    for (const dep of dependencies) {
      if (dep.id === id) throw Error('Resource cannot depend on itself');
      if (seen.has(dep.id)) throw Error('Duplicate dependency');
      seen.add(dep.id);
    }
    if (kind === 'model' && options.inspectionDependencies) {
      const namespace = namespaceOf(id);
      const expected = [...new Set(options.inspectionDependencies.map((rel) => `${namespace}:${rel}`))].sort();
      const declared = dependencies.filter((dep) => !dep.id.startsWith('engine:')).map((dep) => dep.id).sort();
      if (JSON.stringify(expected) !== JSON.stringify(declared)) {
        throw Error('Model dependencies must exactly match its external glTF resources');
      }
    }
    for (const dep of dependencies) {
      if (dep.id.startsWith('engine:')) continue;
      const depResource = this.resourceRow(dep.id);
      const depRevision = this.revisionRow(dep.id, dep.revision);
      if (!depResource || !depRevision) throw Error(`Unknown dependency ${dep.id}@${dep.revision}`);
      if (dep.sha256 && dep.sha256 !== depRevision.sha256) {
        throw Error(`Dependency digest mismatch ${dep.id}@${dep.revision}`);
      }
      if (audience === 'client' && depRevision.audience === 'server') {
        throw Error(`Client resource ${id} cannot depend on server resource ${dep.id}`);
      }
      if (kind === 'model' && !['binary', 'texture', 'content', 'model'].includes(depRevision.kind)) {
        throw Error(`Model ${id} dependency ${dep.id} has unsupported kind ${depRevision.kind}`);
      }
      if (publish) {
        if (depRevision.state !== 'published') {
          throw Error(`Dependency ${dep.id}@${dep.revision} is not published`);
        }
        if (visibility === 'public' && depResource.visibility !== 'public') {
          throw Error(`Public resource ${id} cannot depend on non-public ${dep.id}`);
        }
        if (
          visibility !== 'public' &&
          depResource.visibility !== 'public' &&
          (depResource.owner_kind !== options.ownerKind || depResource.owner_id !== options.ownerId)
        ) {
          throw Error(`Resource ${id} cannot depend on another owner's non-public ${dep.id}`);
        }
      } else if (depRevision.state === 'draft' && !canEditResource(depResource, actor, this.grantRows(dep.id))) {
        throw Error(`Access denied to draft dependency ${dep.id}@${dep.revision}`);
      }
    }
  }

  async commit(actor: ContentActor, input: ContentCommitRequest) {
    if (!canAuthorContent(actor.access)) throw Error('Access denied');
    if (!input || typeof input !== 'object') throw Error('Invalid content commit');
    if (!resourceKinds.includes(input.kind)) throw Error('Invalid resource kind');
    if (!M1_KINDS.includes(input.kind)) {
      throw Error(
        `Gateway repository currently accepts ${M1_KINDS.join(', ')} resources; ${input.kind} definitions arrive in a later milestone`,
      );
    }
    if (input.audience !== 'client' && input.audience !== 'server') throw Error('Invalid audience');
    if (input.visibility !== undefined && !validVisibility(input.visibility)) {
      throw Error('Invalid visibility');
    }
    const publish = input.publish === true;
    if (publish && !canPublishContent(actor.access)) throw Error('Access denied');
    if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) {
      throw Error('Invalid resource digest');
    }

    let id: ResourceId;
    let namespace: string;
    if (input.id !== undefined) {
      id = resourceId(input.id);
      namespace = namespaceOf(id);
      if (RESERVED_NAMESPACES.has(namespace)) throw Error('Reserved namespace');
      if (!this.resourceRow(id)) this.ensureNamespace(actor, namespace);
    } else {
      namespace = input.namespace !== undefined ? safeNamespace(input.namespace) : this.personalNamespace(actor);
      this.ensureNamespace(actor, namespace);
      const path = safePath(input.path);
      id = resourceId(`${namespace}:${path}`);
    }

    const existing = this.resourceRow(id);
    const grants = existing ? this.grantRows(id) : [];
    const ownerKind = existing?.owner_kind ?? 'account';
    const ownerId = existing?.owner_id ?? actor.account.toLowerCase();
    if (existing) {
      if (!canEditResource(existing, actor, grants)) throw Error('Access denied');
      if (existing.kind !== input.kind) throw Error('Resource kind cannot change between revisions');
      if (existing.audience !== input.audience) throw Error('Resource audience cannot change between revisions');
      if (input.visibility !== undefined && input.visibility !== existing.visibility) {
        if (!canPublishContent(actor.access)) throw Error('Access denied');
        if (existing.published_revision) {
          const published = this.revisionRow(existing.id, existing.published_revision);
          if (!published) throw Error('Published revision unavailable');
          this.assertDependencyIntegrity(actor, {
            id,
            kind: existing.kind,
            audience: existing.audience,
            visibility: input.visibility,
            ownerKind,
            ownerId,
            dependencies: JSON.parse(published.dependencies) as Ref[],
            publish: true,
          });
        }
      }
    }

    const bytes = this.readStoredBlob(input.sha256);
    if (bytes.byteLength > this.settings.maxUploadBytes) {
      throw Error(`Upload exceeds limit (${this.settings.maxUploadBytes} bytes)`);
    }
    const actual = sha256Hex(bytes);
    if (actual !== input.sha256) throw Error('Stored blob digest mismatch');

    const capabilities = await this.inspectPayload(id, input.kind, bytes);
    const relativePath = id.slice(namespace.length + 1);
    const inspection =
      input.kind === 'model'
        ? inspectEngineContent(
            /\.(?:gltf|glb)$/i.test(relativePath)
              ? relativePath
              : relativePath + (capabilities?.format === 'glb' ? '.glb' : '.gltf'),
            bytes,
          )
        : undefined;
    const dependencies = (input.dependencies ?? []).map((dep) => reference(dep));
    const title = textField(input.title, 'title');
    const description = textField(input.description, 'description');

    const visibility = input.visibility ?? existing?.visibility ?? 'public';
    this.assertDependencyIntegrity(actor, {
      id,
      kind: input.kind,
      audience: input.audience,
      visibility,
      ownerKind,
      ownerId,
      dependencies,
      publish,
      inspectionDependencies: inspection?.dependencies,
    });
    const quota = this.usedBytes(ownerKind, ownerId);
    if (quota + bytes.byteLength > this.settings.accountQuotaBytes) {
      throw Error(`Account content quota exceeded (${this.settings.accountQuotaBytes} bytes)`);
    }

    const now = Date.now();
    const result = this.db.transaction(() => {
      const countRow = this.db
        .query<{ n: number }, [string, string]>(
          'SELECT COUNT(*) AS n FROM content_revisions WHERE realm=? AND id=?',
        )
        .get(this.realm, id);
      const revision = String((countRow?.n ?? 0) + 1);
      const state = publish ? 'published' : 'draft';
      const publishedAt = publish ? now : null;
      const revisionTitle = title ?? existing?.title ?? null;
      const revisionDescription = description ?? existing?.description ?? null;
      if (existing) {
        this.db.run(
          `UPDATE content_resources SET visibility=?, title=?, description=?,
             published_revision=CASE WHEN ?='published' THEN ? ELSE published_revision END,
             updated_at=? WHERE realm=? AND id=?`,
          [
            visibility,
            revisionTitle,
            revisionDescription,
            state,
            revision,
            now,
            this.realm,
            id,
          ],
        );
      } else {
        this.db.run(
          `INSERT INTO content_resources
             (realm, id, namespace, kind, audience, owner_kind, owner_id, visibility, title, description, published_revision, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            this.realm,
            id,
            namespace,
            input.kind,
            input.audience,
            ownerKind,
            ownerId,
            visibility,
            revisionTitle,
            revisionDescription,
            publish ? revision : null,
            now,
            now,
          ],
        );
      }
      this.db.run('DELETE FROM content_uploads WHERE realm=? AND account=? AND sha256=?', [
        this.realm,
        actor.account.toLowerCase(),
        input.sha256,
      ]);
      this.db.run(
        `INSERT INTO content_revisions
           (realm, id, revision, kind, audience, sha256, size, dependencies, capabilities,
            title, description, state, created_by, created_at, published_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          this.realm,
          id,
          revision,
          input.kind,
          input.audience,
          input.sha256,
          bytes.byteLength,
          JSON.stringify(dependencies),
          capabilities ? JSON.stringify(capabilities) : null,
          revisionTitle,
          revisionDescription,
          state,
          actor.account.toLowerCase(),
          now,
          publishedAt,
        ],
      );
      return { id, revision, state };
    }).immediate();

    this.audit?.(actor.account, publish ? 'publish' : 'revise', id, {
      revision: result.revision,
      kind: input.kind,
      audience: input.audience,
      visibility,
      size: bytes.byteLength,
      dependencies: dependencies.map((dep) => `${dep.id}@${dep.revision}`),
    });
    return this.detail(actor, id);
  }

  async publish(actor: ContentActor, rawId: string, revision?: string) {
    if (!canPublishContent(actor.access)) throw Error('Access denied');
    const id = resourceId(rawId);
    const row = this.resourceRow(id);
    if (!row) throw Error('Resource not found');
    const grants = this.grantRows(id);
    if (!canEditResource(row, actor, grants)) throw Error('Access denied');
    const chosen =
      revision ??
      this.db
        .query<{ revision: string }, [string, string]>(
          `SELECT revision FROM content_revisions
           WHERE realm=? AND id=? AND state='draft'
           ORDER BY CAST(revision AS INTEGER) DESC, created_at DESC LIMIT 1`,
        )
        .get(this.realm, id)?.revision;
    if (!chosen) throw Error('No draft revision to publish');
    const rev = this.revisionRow(id, chosen);
    if (!rev) throw Error('Unknown revision');
    if (rev.state === 'published') throw Error('Revision is already published');
    const targets: Array<{ resource: ResourceRow; revision: RevisionRow }> = [];
    const seen = new Set<string>();
    const collect = (resource: ResourceRow, current: RevisionRow, stack: Set<string>) => {
      const key = `${resource.id}@${current.revision}`;
      if (seen.has(key)) return;
      if (stack.has(key)) throw Error('Cyclic dependency closure');
      if (current.state === 'draft' && !canEditResource(resource, actor, this.grantRows(resource.id))) {
        throw Error('Access denied');
      }
      stack.add(key);
      for (const dependency of JSON.parse(current.dependencies) as Ref[]) {
        if (dependency.id.startsWith('engine:')) continue;
        const dependencyResource = this.resourceRow(dependency.id);
        const dependencyRevision = this.revisionRow(dependency.id, dependency.revision);
        if (!dependencyResource || !dependencyRevision) {
          throw Error(`Unknown dependency ${dependency.id}@${dependency.revision}`);
        }
        if (dependencyRevision.state === 'draft') {
          collect(dependencyResource, dependencyRevision, stack);
        }
      }
      stack.delete(key);
      if (current.state === 'draft') {
        seen.add(key);
        targets.push({ resource, revision: current });
      }
    };
    collect(row, rev, new Set());
    const now = Date.now();
    this.db.transaction(() => {
      for (const target of targets) {
        this.assertDependencyIntegrity(actor, {
          id: target.resource.id,
          kind: target.revision.kind,
          audience: target.revision.audience,
          visibility: target.resource.visibility,
          ownerKind: target.resource.owner_kind,
          ownerId: target.resource.owner_id,
          dependencies: JSON.parse(target.revision.dependencies) as Ref[],
          publish: true,
        });
        this.db.run(
          "UPDATE content_revisions SET state='published', published_at=? WHERE realm=? AND id=? AND revision=?",
          [now, this.realm, target.resource.id, target.revision.revision],
        );
        this.db.run(
          'UPDATE content_resources SET published_revision=?, updated_at=? WHERE realm=? AND id=?',
          [target.revision.revision, now, this.realm, target.resource.id],
        );
      }
    }).immediate();
    this.audit?.(actor.account, 'publish', id, {
      revision: chosen,
      closure: targets.map((target) => `${target.resource.id}@${target.revision.revision}`),
    });
    return this.detail(actor, id);
  }

  async list(actor: ContentActor, query: ContentListQuery = {}): Promise<ContentListResponse> {
    if (typeof query.kind === 'string' && !resourceKinds.includes(query.kind)) {
      throw Error('Invalid resource kind');
    }
    const includeDrafts = query.includeDrafts === true;
    const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
    const limit = Number.isInteger(query.limit) ? Math.max(1, Math.min(500, query.limit!)) : 200;
    const rows = this.db
      .query<ResourceRow, [string]>('SELECT * FROM content_resources WHERE realm=?')
      .all(this.realm);
    const resources: ContentResourceSummary[] = [];
    for (const row of rows) {
      const grants = this.grantRows(row.id);
      const canEdit = canEditResource(row, actor, grants);
      const readable = canReadPublished(row, actor, grants);
      const draftRev = canEdit ? this.draftRevisionFor(row) : undefined;
      if (!readable && !draftRev) continue;
      if (!row.published_revision && !(includeDrafts && draftRev)) continue;
      if (!row.published_revision && readable && !canEdit && !canManageContent(actor.access)) continue;
      if (row.audience === 'server' && !ownerMatches({ kind: row.owner_kind, id: row.owner_id }, actor) && !canManageContent(actor.access)) {
        continue;
      }
      if (query.kind && row.kind !== query.kind) continue;
      if (query.namespace && row.namespace !== query.namespace) continue;
      if (query.owner) {
        const [kind, ...rest] = query.owner.includes(':') ? query.owner.split(':') : ['account', query.owner];
        if (row.owner_kind !== kind || row.owner_id !== rest.join(':').toLowerCase()) continue;
      }
      if (q) {
        const hay = `${row.id} ${row.title ?? ''} ${row.description ?? ''} ${row.kind} ${row.namespace}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      resources.push(resourceRowToSummary(row, includeDrafts ? draftRev : undefined));
    }
    resources.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return {
      realm: this.realm,
      namespace: this.personalNamespace(actor),
      quota: this.quotaFor(actor),
      resources: resources.slice(0, limit),
    };
  }

  detail(actor: ContentActor, rawId: string): ContentResourceDetail {
    const id = resourceId(rawId);
    const row = this.resourceRow(id);
    if (!row) throw Error('Resource not found');
    const grants = this.grantRows(id);
    const canEdit = canEditResource(row, actor, grants);
    const readable = canReadPublished(row, actor, grants);
    const draftRev = canEdit ? this.draftRevisionFor(row) : undefined;
    if (!readable && !draftRev && !canEdit) throw Error('Access denied');
    if (
      row.audience === 'server' &&
      !ownerMatches({ kind: row.owner_kind, id: row.owner_id }, actor) &&
      !canManageContent(actor.access)
    ) {
      throw Error('Access denied');
    }
    const revisions = this.revisionRows(id)
      .filter((rev) => canEdit || rev.state === 'published')
      .map(revisionRowToSummary);
    const summary = resourceRowToSummary(row, draftRev);
    const publicGrants = grants.map((grant) => ({
      subjectKind: grant.subject_kind,
      subjectId: grant.subject_id,
      level: grant.level,
    }));
    return {
      ...summary,
      revisions,
      ...(canEdit ? { grants: publicGrants } : {}),
      ...(ownerMatches({ kind: row.owner_kind, id: row.owner_id }, actor) || canManageContent(actor.access)
        ? { usageBytes: revisions.reduce((sum, rev) => sum + rev.size, 0) }
        : {}),
    };
  }

  readBlob(actor: ContentActor, rawId: string, revision?: string) {
    const id = resourceId(rawId);
    const row = this.resourceRow(id);
    if (!row) throw Error('Resource not found');
    const chosen = revision ?? row.published_revision ?? undefined;
    if (!chosen) throw Error('Resource has no published revision');
    const rev = this.revisionRow(id, chosen);
    if (!rev) throw Error('Unknown revision');
    const grants = this.grantRows(id);
    const canEdit = canEditResource(row, actor, grants);
    if (rev.state === 'draft') {
      if (!canEdit) throw Error('Access denied');
    } else if (!canReadPublished(row, actor, grants)) {
      throw Error('Access denied');
    }
    if (rev.audience === 'server' && !ownerMatches({ kind: row.owner_kind, id: row.owner_id }, actor) && !canManageContent(actor.access)) {
      throw Error('Access denied');
    }
    const bytes = this.readStoredBlob(rev.sha256);
    return {
      bytes,
      revision: revisionRowToSummary(rev),
    };
  }

  async catalog(
    actor: ContentActor,
    engineRevision?: string,
  ): Promise<ContentCatalogResponse> {
    const rows = this.db
      .query<ResourceRow, [string]>('SELECT * FROM content_resources WHERE realm=?')
      .all(this.realm);
    const candidates = new Map<ResourceId, Descriptor>();
    for (const row of rows) {
      if (row.audience !== 'client' || !row.published_revision) continue;
      const grants = this.grantRows(row.id);
      if (!canReadPublished(row, actor, grants)) continue;
      const rev = this.revisionRow(row.id, row.published_revision);
      if (!rev || rev.state !== 'published') continue;
      const summary = revisionRowToSummary(rev);
      candidates.set(summary.id, {
        id: summary.id,
        revision: summary.revision,
        sha256: summary.sha256,
        kind: summary.kind,
        audience: summary.audience,
        size: summary.size,
        dependencies: summary.dependencies,
        ...(summary.capabilities ? { capabilities: summary.capabilities } : {}),
      });
    }
    const included = new Map<ResourceId, Descriptor>();
    const visit = (id: ResourceId, visiting: Set<ResourceId>): boolean => {
      if (included.has(id)) return true;
      if (visiting.has(id)) return false;
      const descriptor = candidates.get(id);
      if (!descriptor) return false;
      visiting.add(id);
      for (const dependency of descriptor.dependencies) {
        if (dependency.id.startsWith('engine:')) {
          if (engineRevision && dependency.revision !== engineRevision) {
            visiting.delete(id);
            return false;
          }
          continue;
        }
        const target = candidates.get(dependency.id);
        if (
          !target ||
          target.revision !== dependency.revision ||
          (dependency.sha256 !== undefined && target.sha256 !== dependency.sha256) ||
          !visit(dependency.id, visiting)
        ) {
          visiting.delete(id);
          return false;
        }
      }
      visiting.delete(id);
      included.set(id, descriptor);
      return true;
    };
    for (const id of candidates.keys()) visit(id, new Set());
    const descriptors = [...included.values()].sort((a, b) => a.id.localeCompare(b.id));
    if (descriptors.length > MAX_CATALOG_RESOURCES) {
      throw Error(`Gateway content catalog exceeds ${MAX_CATALOG_RESOURCES} resources`);
    }
    const hasEngineDependency = descriptors.some((descriptor) =>
      descriptor.dependencies.some((dep) => dep.id.startsWith('engine:')),
    );
    if (hasEngineDependency && !engineRevision) {
      throw Error('Engine content revision is required for this catalog');
    }
    const requires = engineRevision
      ? [reference({ id: 'engine:content', revision: engineRevision })]
      : [];
    const canonical = JSON.stringify({
      id: 'gateway:content',
      requires,
      resources: descriptors,
    });
    const revision = 'g' + sha256Hex(canonical).slice(0, 32);
    const catalog: Catalog = validateCatalog({
      format: 1,
      id: resourceId('gateway:content'),
      revision,
      requires,
      resources: descriptors,
    });
    return {
      realm: this.realm,
      namespace: this.personalNamespace(actor),
      quota: this.quotaFor(actor),
      catalog,
      resources: descriptors.length,
    };
  }

  async updateAccess(actor: ContentActor, rawId: string, body: ContentAccessRequest) {
    const id = resourceId(rawId);
    const row = this.resourceRow(id);
    if (!row) throw Error('Resource not found');
    const isOwner = ownerMatches({ kind: row.owner_kind, id: row.owner_id }, actor);
    if (!isOwner && !canManageContent(actor.access)) throw Error('Access denied');
    if (body.visibility !== undefined && !validVisibility(body.visibility)) {
      throw Error('Invalid visibility');
    }
    if ((body.visibility !== undefined || body.grants !== undefined) && !canPublishContent(actor.access)) {
      throw Error('Access denied');
    }
    if (body.visibility !== undefined && body.visibility !== row.visibility && row.published_revision) {
      const published = this.revisionRow(row.id, row.published_revision);
      if (!published) throw Error('Published revision unavailable');
      this.assertDependencyIntegrity(actor, {
        id,
        kind: row.kind,
        audience: row.audience,
        visibility: body.visibility,
        ownerKind: row.owner_kind,
        ownerId: row.owner_id,
        dependencies: JSON.parse(published.dependencies) as Ref[],
        publish: true,
      });
    }
    let grants: ContentGrant[] | undefined;
    if (body.grants !== undefined) {
      if (!Array.isArray(body.grants) || body.grants.length > 256) throw Error('Invalid grants');
      const seen = new Set<string>();
      grants = body.grants.map((raw) => {
        const subject = normalizeSubject(raw?.subjectKind, raw?.subjectId);
        if (raw.level !== 'read' && raw.level !== 'edit') throw Error('Invalid grant level');
        const key = `${subject.kind}:${subject.id}`;
        if (seen.has(key)) throw Error('Duplicate grant subject');
        seen.add(key);
        return { subjectKind: subject.kind, subjectId: subject.id, level: raw.level };
      });
    }
    const visibility = body.visibility ?? row.visibility;
    const now = Date.now();
    this.db.transaction(() => {
      this.db.run(
        'UPDATE content_resources SET visibility=?, updated_at=? WHERE realm=? AND id=?',
        [visibility, now, this.realm, id],
      );
      if (grants) {
        this.db.run('DELETE FROM content_grants WHERE realm=? AND id=?', [this.realm, id]);
        for (const grant of grants) {
          this.db.run(
            'INSERT INTO content_grants(realm, id, subject_kind, subject_id, level) VALUES (?,?,?,?,?)',
            [this.realm, id, grant.subjectKind, grant.subjectId, grant.level],
          );
        }
      }
    }).immediate();
    this.audit?.(actor.account, 'access', id, { visibility, grants: grants?.length ?? undefined });
    return this.detail(actor, id);
  }
}
