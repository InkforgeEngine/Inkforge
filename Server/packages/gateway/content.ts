import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  namespaceOf,
  parseResourceRestrictions,
  reference,
  resolveResourceId,
  resourceId,
  resourceKinds,
  validateCatalog,
  validateResourceCapabilities,
  validateRestrictionProvenance,
  type Catalog,
  type Descriptor,
  type ExportPolicy,
  type Kind,
  type Ref,
  type ResourceCapabilities,
  type ResourceId,
  type ResourceRestriction,
  type ResourceRestrictionAuthority,
  type ResourceRestrictionProvenance,
} from '../../../src/resources/catalog';
import { capabilitiesForBlob } from '../../../src/resources/capabilities';
import { inspectEngineContent } from '../../../src/resources/engineContent';
import { parse as parseYaml } from 'yaml';
import { readMaterials } from '../../../src/engine/materials';
import { parseModel } from '../../../src/vendor/yam';
import { parseLibrary, clientLibrary, type GameLibrary } from '../../../src/engine/gameplay/library';
import {
  parseAiPayload,
  type RequiredResource,
  parsePrefabPayload as parseSharedPrefabPayload,
  parseRepresentationPayload,
  parseModelRegionsPayload,
  parseRigCalibrationResourcePayload,
  parseAnimationProfileResourcePayload,
  parseUiResourcePayload,
  parseRpgPayload,
  payloadRequiredReferences,
} from '../../../src/resources/authoringSchemas';
import { animationProfileBankReferences } from '../../../src/engine/animation/profile';
import { hasAuthoritativeAiFields, stripAuthoritativeAiFields } from '../../../src/engine/ai/definitions';
import { validatePrefab } from '../../../src/resources/project';
import type { Prefab } from '../../../src/engine/scene';
import { validatePassiveNode } from '../shared/pocket';
import { GatewayError, badRequest, conflict, forbidden, notFound, tooLarge } from './errors';
import {
  descriptorRef,
  evaluateExportPolicySync,
  formatExportBlocker,
  formatExportRejection,
  normalizeDeclaredPolicy,
} from '../../../src/resources/restrictions';
import {
  can,
  canAuthorContent,
  canAuthorAllKinds,
  canPublishAllKinds,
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
  ContentDuplicateRequest,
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
const CONTENT_KINDS: readonly Kind[] = [
  'model',
  'texture',
  'binary',
  'content',
  'material',
  'prefab',
  'script',
  'library',
  'representation',
  'model-regions',
  'rig-calibration',
  'animation-profile',
  'ui',
  'ai',
  'rpg',
];
const MAX_CATALOG_RESOURCES = 4096;

export function clientDerivedId(id: string): ResourceId {
  return resourceId(id + '.client');
}

function parsePrefabPayload(text: string, id: string): Prefab {
  let value: unknown;
  try {
    value = text.trim().startsWith('{')
      ? JSON.parse(text)
      : parseYaml(text, { maxAliasCount: 30 });
  } catch (error) {
    throw new GatewayError(400, 'invalid_prefab', `${id}: ${(error as Error).message}`);
  }
  try {
    validatePrefab(value as Prefab);
  } catch (error) {
    throw new GatewayError(400, 'invalid_prefab', `${id}: ${(error as Error).message}`);
  }
  return value as Prefab;
}

function projectPrefabClient(prefab: Prefab, allowedScripts: ReadonlySet<string>): Prefab {
  const projected = {
    ...prefab,
    nodes: prefab.nodes.map((node) => {
      const stripped = stripAuthoritativeAiFields(node);
      return {
        ...stripped,
        scripts: (stripped.scripts ?? []).filter((attachment) =>
          allowedScripts.has(attachment.script),
        ),
      };
    }),
  };
  try {
    validatePrefab(projected);
  } catch (error) {
    throw new GatewayError(400, 'invalid_prefab', (error as Error).message);
  }
  return projected;
}

function namespaceRefs(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  if (!/^[a-z][a-z0-9.-]*:/i.test(value)) return [];
  try {
    return [resolveResourceId(value)];
  } catch {
    throw new GatewayError(400, 'invalid_reference', `Invalid resource reference ${value}`);
  }
}

function validatePrefabScripts(prefab: Prefab) {
  for (const node of prefab.nodes) {
    for (const attachment of node.scripts) {
      if (typeof attachment.script !== 'string' || !/^[a-z][a-z0-9.-]*:/i.test(attachment.script)) {
        throw new GatewayError(
          400,
          'invalid_prefab',
          `Prefab script attachment "${attachment.script}" must reference a script resource ID`,
        );
      }
    }
  }
}

function materialTextureReferences(text: string, id: string): string[] {
  let values;
  try {
    values = readMaterials(text);
  } catch (error) {
    throw new GatewayError(400, 'invalid_material', `${id}: ${(error as Error).message}`);
  }
  if (values.length !== 1) {
    throw new GatewayError(400, 'invalid_material', `${id}: expected exactly one material per descriptor`);
  }
  const refs = new Set<string>();
  const visit = (region: NonNullable<(typeof values)[number]['faces']['top']>) => {
    for (const value of [region.texture, region.normalTexture, region.emissiveTexture, region.heightTexture]) {
      for (const ref of namespaceRefs(value)) refs.add(ref);
    }
  };
  for (const region of [...Object.values(values[0].faces), ...(values[0].variants ?? [])]) {
    if (region && typeof region === 'object') visit(region);
  }
  return [...refs];
}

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
  restrictions: string;
  restriction_provenance: string;
  title: string | null;
  description: string | null;
  state: 'draft' | 'published';
  created_by: string;
  created_at: number;
  published_at: number | null;
};

type OperatorRestrictionRow = {
  realm: string;
  id: string;
  restrictions: string;
  updated_by: string;
  updated_at: number;
};

type StoredPolicy = {
  restrictions: ResourceRestriction[];
  restrictionProvenance: ResourceRestrictionProvenance[];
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
  return (
    can(actor.access, 'collective.' + grant.subject_id + '.manage') ||
    actor.access.roles.some((role) => role.toLowerCase() === grant.subject_id.toLowerCase())
  );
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

function hasExplicitGrant(
  grants: readonly Pick<GrantRow, 'subject_kind' | 'subject_id'>[],
  actor: ContentActor,
) {
  return grants.some((grant) => grantMatches(grant, actor));
}

function canSeeServerResource(
  resource: Pick<ResourceRow, 'owner_kind' | 'owner_id'>,
  actor: ContentActor,
  grants: readonly Pick<GrantRow, 'subject_kind' | 'subject_id'>[],
) {
  return (
    ownerMatches({ kind: resource.owner_kind, id: resource.owner_id }, actor) ||
    canManageContent(actor.access) ||
    hasExplicitGrant(grants, actor)
  );
}

function parseStoredPolicy(row: RevisionRow): StoredPolicy {
  let restrictions: ResourceRestriction[] = [];
  let provenance: ResourceRestrictionProvenance[] = [];
  try {
    restrictions = [
      ...(parseResourceRestrictions(
        JSON.parse(row.restrictions || '[]'),
        `stored restrictions for ${row.id}@${row.revision}`,
      ) ?? []),
    ];
    provenance = [
      ...(validateRestrictionProvenance(
        JSON.parse(row.restriction_provenance || '[]'),
        restrictions,
        `stored restriction provenance for ${row.id}@${row.revision}`,
      ) ?? []),
    ];
  } catch (error) {
    throw new GatewayError(
      500,
      'corrupt_policy',
      `Stored export policy is invalid for ${row.id}@${row.revision}: ${(error as Error).message}`,
    );
  }
  return { restrictions, restrictionProvenance: provenance };
}

function revisionRowToSummary(row: RevisionRow, policy: ExportPolicy): ContentRevisionSummary {
  const capabilities = row.capabilities
    ? validateResourceCapabilities(JSON.parse(row.capabilities), `capabilities for ${row.id}`)
    : undefined;
  const dependencies = JSON.parse(row.dependencies) as Ref[];
  const stored = parseStoredPolicy(row);
  return {
    id: row.id as ResourceId,
    revision: row.revision,
    sha256: row.sha256,
    size: row.size,
    kind: row.kind,
    audience: row.audience,
    dependencies,
    ...(capabilities ? { capabilities } : {}),
    restrictions: stored.restrictions,
    ...(stored.restrictionProvenance.length
      ? { restrictionProvenance: stored.restrictionProvenance }
      : {}),
    effectiveRestrictions: [...policy.restrictions],
    restrictionBlockers: [...policy.blockers],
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
    readonly engineResources: readonly Descriptor[] = [],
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
        restrictions TEXT NOT NULL DEFAULT '[]',
        restriction_provenance TEXT NOT NULL DEFAULT '[]',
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
      CREATE TABLE IF NOT EXISTS content_derivations(
        realm TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_revision TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY(realm, source_id, source_revision)
      );
      CREATE TABLE IF NOT EXISTS content_operator_restrictions(
        realm TEXT NOT NULL,
        id TEXT NOT NULL,
        restrictions TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(realm, id)
      );
      CREATE TABLE IF NOT EXISTS content_legacy_sources(
        realm TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_revision TEXT NOT NULL,
        projection_id TEXT,
        projection_revision TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(realm, source_key)
      );
    `);
    const revisionColumns = new Set(
      this.db
        .query<{ name: string }, []>('PRAGMA table_info(content_revisions)')
        .all()
        .map((column) => column.name),
    );
    if (!revisionColumns.has('restrictions')) {
      this.db.exec(
        "ALTER TABLE content_revisions ADD COLUMN restrictions TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!revisionColumns.has('restriction_provenance')) {
      this.db.exec(
        "ALTER TABLE content_revisions ADD COLUMN restriction_provenance TEXT NOT NULL DEFAULT '[]'",
      );
    }
    // Expired pending uploads no longer reserve quota. Blob files are retained:
    // destructive collection requires complete reference tracking across worlds,
    // drafts and active uploads, which is documented as a follow-up requirement.
    this.db.run('DELETE FROM content_uploads WHERE realm=? AND created_at<?', [
      this.realm,
      Date.now() - 24 * 60 * 60 * 1000,
    ]);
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

  private writeBlob(sha256: string, bytes: Uint8Array): boolean {
    const path = this.blobPath(sha256);
    if (existsSync(path)) return false;
    mkdirSync(join(this.blobsDir, sha256.slice(0, 2)), { recursive: true });
    const tmp = path + '.' + crypto.randomUUID() + '.tmp';
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, path);
      return true;
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          // Preserve the original write error.
        }
      }
      // Content-addressed blobs are immutable: another concurrent writer winning the rename is safe.
      if (existsSync(path)) return false;
      throw error;
    }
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

  private pendingBytes(account: string, consumed = '') {
    return (
      this.db
        .query<{ used: number }, [string, string, string, number]>(
          'SELECT COALESCE(SUM(size),0) used FROM content_uploads WHERE realm=? AND account=? AND sha256<>? AND created_at>=?',
        )
        .get(this.realm, account, consumed, Date.now() - 86400000)?.used ?? 0
    );
  }

  private quotaFor(actor: ContentActor): ContentQuota {
    return {
      pendingBytes: this.pendingBytes(actor.account.toLowerCase()),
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

  private operatorRestrictionRow(id: string) {
    return this.db
      .query<OperatorRestrictionRow, [string, string]>(
        'SELECT * FROM content_operator_restrictions WHERE realm=? AND id=?',
      )
      .get(this.realm, id);
  }

  private operatorRestrictionsFor(id: string): ResourceRestriction[] {
    const row = this.operatorRestrictionRow(id);
    if (!row) return [];
    try {
      return [
        ...(parseResourceRestrictions(
          JSON.parse(row.restrictions),
          `operator restrictions for ${id}`,
        ) ?? []),
      ];
    } catch (error) {
      throw new GatewayError(
        500,
        'corrupt_policy',
        `Stored operator restrictions are invalid for ${id}: ${(error as Error).message}`,
      );
    }
  }

  private operatorDeclarationsFor(id: string): ResourceRestrictionProvenance[] {
    const row = this.operatorRestrictionRow(id);
    if (!row) return [];
    const restrictions = this.operatorRestrictionsFor(id);
    return restrictions.map((restriction) => ({
      restriction,
      authority: 'operator' as const,
      source: 'operator:' + row.updated_by,
    }));
  }

  private descriptorFromRevision(rev: RevisionRow): Descriptor {
    const summary = revisionRowToSummary(rev, {
      allowed: true,
      restrictions: [],
      blockers: [],
    });
    return Object.freeze({
      id: summary.id,
      revision: summary.revision,
      sha256: summary.sha256,
      kind: summary.kind,
      audience: summary.audience,
      size: summary.size,
      dependencies: summary.dependencies,
      ...(summary.capabilities ? { capabilities: summary.capabilities } : {}),
      ...(summary.restrictions.length ? { restrictions: summary.restrictions } : {}),
      ...(summary.restrictionProvenance?.length
        ? { restrictionProvenance: summary.restrictionProvenance }
        : {}),
    });
  }

  private descriptorForRevision(_row: ResourceRow, rev: RevisionRow): Descriptor {
    return this.descriptorFromRevision(rev);
  }

  private effectivePolicyForDescriptor(descriptor: Descriptor): ExportPolicy {
    return evaluateExportPolicySync(
      descriptor,
      (ref) => {
        if (ref.id.startsWith('engine:')) {
          if (!this.engineResources.length) return undefined;
          const engine = this.engineResources.find(
            (entry) =>
              entry.id === ref.id &&
              entry.revision === ref.revision &&
              (!ref.sha256 || entry.sha256 === ref.sha256),
          );
          if (!engine) {
            throw Error(`Unknown or incompatible bundled engine dependency ${ref.id}@${ref.revision}`);
          }
          return engine;
        }
        const rev = this.revisionRow(ref.id, ref.revision);
        return rev ? this.descriptorFromRevision(rev) : undefined;
      },
      {
        externalPrefixes: ['engine:'],
        extraDeclarations: (target) => this.operatorDeclarationsFor(target.id),
      },
    );
  }

  private policyForRevision(rev: RevisionRow): ExportPolicy {
    return this.effectivePolicyForDescriptor(this.descriptorFromRevision(rev));
  }

  private revisionSummary(rev: RevisionRow): ContentRevisionSummary {
    return revisionRowToSummary(rev, this.policyForRevision(rev));
  }

  /** Declared policy copied to derived resources; inherited/operator restrictions become source-locked. */
  private revisionPolicyForCommit(
    actor: ContentActor,
    existing: ResourceRow | null | undefined,
    ownerKind: ContentOwner['kind'],
    ownerId: string,
    inputRestrictions: readonly ResourceRestriction[] | undefined,
    copiedPolicy?: StoredPolicy,
  ): StoredPolicy {
    if (copiedPolicy) return copiedPolicy;
    if (!existing) {
      if (inputRestrictions === undefined) return { restrictions: [], restrictionProvenance: [] };
      const restrictions = [
        ...(parseResourceRestrictions(inputRestrictions, 'restrictions') ?? []),
      ];
      const provenance = restrictions.map((restriction) => ({
        restriction,
        authority: 'creator' as const,
        source: actor.account.toLowerCase(),
      }));
      return normalizeDeclaredPolicy(restrictions, provenance, 'restrictions');
    }
    const previous = this.revisionRows(existing.id).at(-1);
    const previousStored = previous ? parseStoredPolicy(previous) : { restrictions: [], restrictionProvenance: [] };
    const previousPolicy = normalizeDeclaredPolicy(
      previousStored.restrictions,
      previousStored.restrictionProvenance,
      'stored restrictions',
    );
    const owner = ownerMatches({ kind: ownerKind, id: ownerId }, actor);
    const manager = canManageContent(actor.access);
    if (inputRestrictions !== undefined && !owner && !manager) {
      throw forbidden('Only the resource owner or operator can change export restrictions');
    }
    if (inputRestrictions === undefined) {
      return normalizeDeclaredPolicy(
        previousPolicy.restrictions,
        previousPolicy.restrictionProvenance,
        'restrictions',
      );
    }
    const requested = [
      ...(parseResourceRestrictions(inputRestrictions, 'restrictions') ?? []),
    ];
    const locked = previousPolicy.restrictionProvenance.filter(
      (entry) => entry.authority !== 'creator',
    );
    const authority: ResourceRestrictionAuthority = !owner && manager ? 'operator' : 'creator';
    const source = authority === 'operator'
      ? 'operator:' + actor.account.toLowerCase()
      : actor.account.toLowerCase();
    const declarations = [
      ...locked,
      ...requested.map((restriction) => ({ restriction, authority, source })),
    ];
    return normalizeDeclaredPolicy(
      declarations.map((entry) => entry.restriction),
      declarations,
      'restrictions',
    );
  }

  private derivedPolicy(sourceId: string, sourceRevision: string, sourceRev: RevisionRow): StoredPolicy {
    const declared = parseStoredPolicy(sourceRev);
    const policy = this.policyForRevision(sourceRev);
    const provenance: ResourceRestrictionProvenance[] = [...declared.restrictionProvenance];
    const source = `${sourceId}@${sourceRevision}`;
    for (const restriction of policy.restrictions) {
      const hasEntry = provenance.some((entry) => entry.restriction === restriction);
      const declaredEntry = declared.restrictionProvenance.some(
        (entry) => entry.restriction === restriction,
      );
      if (!declaredEntry || !hasEntry) {
        provenance.push({ restriction, authority: 'source', source });
      }
    }
    if (declared.restrictions.length && !provenance.length) {
      for (const restriction of declared.restrictions) {
        provenance.push({ restriction, authority: 'source', source });
      }
    }
    return normalizeDeclaredPolicy(provenance.map((entry) => entry.restriction), provenance);
  }

  isPublicResource(id: string): boolean {
    const row = this.resourceRow(id);
    return row?.visibility === 'public' && !!row.published_revision;
  }

  /** Resolver used by world/document policy checks; verifies exact pins and bundled engine refs. */
  policyDescriptor(ref: Ref): Descriptor | undefined {
    if (ref.id.startsWith('engine:')) {
      return this.engineResources.find(
        (entry) =>
          entry.id === ref.id &&
          entry.revision === ref.revision &&
          (!ref.sha256 || entry.sha256 === ref.sha256),
      );
    }
    const rev = this.revisionRow(ref.id, ref.revision);
    if (!rev || (ref.sha256 && rev.sha256 !== ref.sha256)) return undefined;
    return this.descriptorFromRevision(rev);
  }

  /** Repository-internal exact revision descriptor (used by environment manifests). */
  exactDescriptorSystem(id: string, revision: string): Descriptor {
    const row = this.resourceRow(id);
    const rev = this.revisionRow(id, revision);
    if (!row || !rev) throw notFound(`Resource revision not found: ${id}@${revision}`);
    return this.descriptorForRevision(row, rev);
  }

  /** Exact published revision descriptor for an authoring/composition actor. */
  exactPublishedDescriptor(
    actor: ContentActor | undefined,
    id: string,
    revision?: string,
  ): Descriptor {
    const row = this.resourceRow(id);
    if (!row) throw notFound(`Resource not found: ${id}`);
    const chosen = revision ?? row.published_revision;
    if (!chosen) throw conflict(`Resource ${id} has no published revision`, 'not_published');
    const rev = this.revisionRow(id, chosen);
    if (!rev || rev.state !== 'published') throw notFound(`Published revision not found: ${id}@${chosen}`);
    if (actor) {
      const grants = this.grantRows(id);
      if (!canReadPublished(row, actor, grants) && !canEditResource(row, actor, grants)) {
        throw forbidden(`Access denied to ${id}@${chosen}`);
      }
      if (row.audience === 'server' && !canSeeServerResource(row, actor, grants)) {
        throw forbidden(`Access denied to server resource ${id}@${chosen}`);
      }
    }
    return this.descriptorForRevision(row, rev);
  }

  readRevisionSystem(
    id: string,
    revision: string,
  ): { bytes: Uint8Array<ArrayBuffer>; revision: ContentRevisionSummary } {
    const row = this.resourceRow(id);
    const rev = this.revisionRow(id, revision);
    if (!row || !rev || rev.state !== 'published') {
      throw notFound(`Published resource revision not found: ${id}@${revision}`);
    }
    return { bytes: this.readStoredBlob(rev.sha256), revision: this.revisionSummary(rev) };
  }

  clientProjectionOf(id: string, revision: string): { id: ResourceId; revision: string } {
    const row = this.db
      .query<{ target_id: string; target_revision: string }, [string, string, string]>(
        'SELECT target_id, target_revision FROM content_derivations WHERE realm=? AND source_id=? AND source_revision=?',
      )
      .get(this.realm, id, revision);
    return row
      ? { id: resourceId(row.target_id), revision: row.target_revision }
      : { id: resourceId(id), revision };
  }

  hasClientProjection(id: string, revision: string): boolean {
    const projection = this.clientProjectionOf(id, revision);
    return projection.id !== id || projection.revision !== revision;
  }

  private requirePayloadText(bytes: Uint8Array<ArrayBuffer>, id: string): string {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new GatewayError(400, 'invalid_payload', `${id} is not valid UTF-8 text`);
    }
  }

  private inspectPrefab(id: string, audience: 'client' | 'server', text: string) {
    const prefab = parsePrefabPayload(text, id);
    if (audience === 'client' && prefab.nodes.some((node) => hasAuthoritativeAiFields(node))) {
      throw new GatewayError(
        400,
        'invalid_prefab',
        `Client prefab ${id} contains server-authoritative AI fields; publish it as a server resource and derive its client projection`,
      );
    }
    validatePrefabScripts(prefab);
  }

  private inspectLibrary(id: string, audience: 'client' | 'server', text: string): GameLibrary {
    let lib: GameLibrary;
    try {
      lib = parseLibrary(text);
    } catch (error) {
      throw new GatewayError(400, 'invalid_library', `${id}: ${(error as Error).message}`);
    }
    if (lib.scriptFiles || lib.prefabFiles) {
      throw new GatewayError(
        400,
        'invalid_library',
        `Library ${id} must be resolved before publication (scriptFiles/prefabFiles remaining)`,
      );
    }
    if (audience === 'client') {
      const scripts = lib.scripts ?? {};
      const hasServerScript = Object.values(scripts).some((script) => script.audience === 'server');
      const hasAuthoritativePrefab = Object.values(lib.prefabs ?? {}).some((prefab) =>
        prefab.nodes.some(
          (node) =>
            hasAuthoritativeAiFields(node) ||
            node.scripts.some((attachment) => !Object.hasOwn(scripts, attachment.script)),
        ),
      );
      if (lib.ai !== undefined || hasServerScript || hasAuthoritativePrefab) {
        throw new GatewayError(
          400,
          'invalid_library',
          `Client library ${id} contains server-only definitions; publish the raw library as server audience and derive its client projection`,
        );
      }
    }
    return lib;
  }

  private async inspectPayload(
    id: string,
    kind: Kind,
    audience: 'client' | 'server',
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    if (!CONTENT_KINDS.includes(kind)) {
      throw new GatewayError(
        400,
        'unsupported_kind',
        `Gateway repository accepts ${CONTENT_KINDS.join(', ')} resources; ${kind} is not a reusable content kind`,
      );
    }
    const capabilities = await capabilitiesForBlob(id, kind, new Blob([bytes]));
    if (kind === 'model' && (!capabilities || !['gltf', 'glb'].includes(capabilities.format))) {
      const source = this.requirePayloadText(bytes, id);
      try {
        parseModel(source);
      } catch (error) {
        throw new GatewayError(
          400,
          'invalid_model',
          `Model ${id} must contain valid glTF, GLB or Yam model data: ${(error as Error).message}`,
        );
      }
    }
    if (kind === 'texture' && (!capabilities || capabilities.format !== 'image')) {
      throw new GatewayError(400, 'invalid_texture', `Texture ${id} must be a supported image`);
    }
    if (
      capabilities &&
      (capabilities.format === 'gltf' || capabilities.format === 'glb') &&
      kind !== 'model'
    ) {
      throw new GatewayError(400, 'invalid_capabilities', `Model capabilities require kind "model" for ${id}`);
    }
    if (kind === 'material') materialTextureReferences(this.requirePayloadText(bytes, id), id);
    if (kind === 'model' && (!capabilities || !['gltf', 'glb'].includes(capabilities.format))) {
      parseModel(this.requirePayloadText(bytes, id));
    }
    if (kind === 'prefab') this.inspectPrefab(id, audience, this.requirePayloadText(bytes, id));
    if (kind === 'library') this.inspectLibrary(id, audience, this.requirePayloadText(bytes, id));
    if (kind === 'script') {
      const source = this.requirePayloadText(bytes, id);
      if (!source.trim()) throw new GatewayError(400, 'invalid_script', `Script ${id} is empty`);
    }
    if (kind === 'representation') {
      try {
        parseRepresentationPayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_representation', (error as Error).message);
      }
    }
    if (kind === 'model-regions') {
      try {
        parseModelRegionsPayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_model_regions', (error as Error).message);
      }
    }
    if (kind === 'rig-calibration') {
      try {
        parseRigCalibrationResourcePayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_rig_calibration', (error as Error).message);
      }
    }
    if (kind === 'animation-profile') {
      try {
        parseAnimationProfileResourcePayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_animation_profile', (error as Error).message);
      }
    }
    if (kind === 'ui') {
      if (audience !== 'client') {
        throw new GatewayError(400, 'invalid_ui_audience', `UI resource ${id} must have audience "client"`);
      }
      try {
        parseUiResourcePayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_ui', (error as Error).message);
      }
    }
    if (kind === 'ai') {
      try {
        parseAiPayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_ai', (error as Error).message);
      }
    }
    if (kind === 'rpg') {
      try {
        parseRpgPayload(this.requirePayloadText(bytes, id), id);
      } catch (error) {
        throw new GatewayError(400, 'invalid_rpg', (error as Error).message);
      }
    }
    return capabilities;
  }

  private requiredResourceReferences(
    id: string,
    kind: Kind,
    bytes: Uint8Array<ArrayBuffer>,
    capabilities?: ResourceCapabilities,
  ): RequiredResource[] {
    if (kind === 'model' && (capabilities?.format === 'glb' || capabilities?.format === 'gltf')) return [];
    try {
      return payloadRequiredReferences(kind, id, bytes);
    } catch (error) {
      throw new GatewayError(400, `invalid_${kind}`, (error as Error).message);
    }
  }

  private recordDerivation(
    sourceId: string,
    sourceRevision: string,
    targetId: string,
    targetRevision: string,
    kind: string,
  ) {
    this.db.run(
      `INSERT INTO content_derivations(realm, source_id, source_revision, target_id, target_revision, kind)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(realm, source_id, source_revision) DO UPDATE SET
         target_id=excluded.target_id, target_revision=excluded.target_revision, kind=excluded.kind`,
      [this.realm, sourceId, sourceRevision, targetId, targetRevision, kind],
    );
  }

  private hasClientProjectionResource(id: ResourceId) {
    const derived = clientDerivedId(id);
    return (
      Boolean(this.resourceRow(derived)) ||
      Boolean(
        this.db
          .query<{ target_id: string }, [string, string]>(
            'SELECT target_id FROM content_derivations WHERE realm=? AND source_id=? LIMIT 1',
          )
          .get(this.realm, id),
      )
    );
  }

  private async computeClientProjection(input: {
    id: ResourceId;
    kind: Kind;
    bytes: Uint8Array<ArrayBuffer>;
    dependencies: Ref[];
    restrictions?: ResourceRestriction[];
    restrictionProvenance?: ResourceRestrictionProvenance[];
    title?: string;
    description?: string;
  }): Promise<
    | {
        id: ResourceId;
        kind: Kind;
        bytes: Uint8Array<ArrayBuffer>;
        dependencies: Ref[];
        restrictions: ResourceRestriction[];
        restrictionProvenance: ResourceRestrictionProvenance[];
        title?: string;
        description?: string;
        capabilities?: ResourceCapabilities;
      }
    | undefined
  > {
    if (input.kind !== 'library' && input.kind !== 'prefab') return undefined;
    const text = this.requirePayloadText(input.bytes, input.id);
    const existing = this.hasClientProjectionResource(input.id);
    let projectedBytes: Uint8Array<ArrayBuffer>;
    if (input.kind === 'library') {
      const library = parseLibrary(text);
      const projected = clientLibrary(library);
      if (!existing && JSON.stringify(projected) === JSON.stringify(library)) return undefined;
      projectedBytes = new TextEncoder().encode(JSON.stringify(projected)) as Uint8Array<ArrayBuffer>;
    } else {
      const prefab = parsePrefabPayload(text, input.id);
      const clientScripts = new Set<string>();
      let hasNonClientDependency = false;
      for (const dependency of input.dependencies) {
        try {
          const target = this.exactDescriptorSystem(dependency.id, dependency.revision);
          if (target.audience === 'client') {
            if (target.kind === 'script') clientScripts.add(target.id);
          } else hasNonClientDependency = true;
        } catch {
          hasNonClientDependency = true;
        }
      }
      const hasAuthoritative = prefab.nodes.some((node) => hasAuthoritativeAiFields(node));
      const referencesServerScript = prefab.nodes.some((node) =>
        node.scripts.some((attachment) => !clientScripts.has(attachment.script)),
      );
      if (!existing && !hasAuthoritative && !hasNonClientDependency && !referencesServerScript) {
        return undefined;
      }
      projectedBytes = new TextEncoder().encode(
        JSON.stringify(projectPrefabClient(prefab, clientScripts)),
      ) as Uint8Array<ArrayBuffer>;
    }
    const dependencies = input.dependencies.filter((dependency) => {
      if (dependency.id.startsWith('engine:')) return true;
      try {
        return this.exactDescriptorSystem(dependency.id, dependency.revision).audience === 'client';
      } catch {
        return false;
      }
    });
    const id = clientDerivedId(input.id);
    const capabilities = await this.inspectPayload(id, input.kind, 'client', projectedBytes);
    return {
      id,
      kind: input.kind,
      bytes: projectedBytes,
      dependencies,
      restrictions: input.restrictions ?? [],
      restrictionProvenance: input.restrictionProvenance ?? [],
      ...(input.title ? { title: `${input.title} (client)` } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(capabilities ? { capabilities } : {}),
    };
  }

  private persistClientProjection(
    sourceRow: ResourceRow,
    sourceRevision: string,
    projection: {
      id: ResourceId;
      kind: Kind;
      bytes: Uint8Array<ArrayBuffer>;
      dependencies: Ref[];
      restrictions: ResourceRestriction[];
      restrictionProvenance: ResourceRestrictionProvenance[];
      title?: string;
      description?: string;
      capabilities?: ResourceCapabilities;
    },
  ) {
    const sha = sha256Hex(projection.bytes);
    const dependenciesJson = JSON.stringify(projection.dependencies);
    const restrictionsJson = JSON.stringify(projection.restrictions);
    const provenanceJson = JSON.stringify(projection.restrictionProvenance);
    const now = Date.now();
    const namespace = namespaceOf(projection.id);
    this.db
      .transaction(() => {
        const existing = this.resourceRow(projection.id);
        if (existing && (existing.kind !== projection.kind || existing.audience !== 'client')) {
          throw conflict(`Derived client projection ${projection.id} has an incompatible kind or audience`);
        }
        const same = this.db
          .query<RevisionRow, [string, string, string, string, string, string, string]>(
            `SELECT * FROM content_revisions
             WHERE realm=? AND id=? AND sha256=? AND kind=? AND audience='client'
               AND dependencies=? AND restrictions=? AND restriction_provenance=? AND state='published'
             ORDER BY CAST(revision AS INTEGER) DESC LIMIT 1`,
          )
          .get(
            this.realm,
            projection.id,
            sha,
            projection.kind,
            dependenciesJson,
            restrictionsJson,
            provenanceJson,
          );
        let targetRevision: string;
        if (same) {
          targetRevision = same.revision;
          if (existing) {
            this.db.run(
              'UPDATE content_resources SET visibility=?, published_revision=?, updated_at=? WHERE realm=? AND id=?',
              [sourceRow.visibility, targetRevision, now, this.realm, projection.id],
            );
          }
        } else {
          const countRow = this.db
            .query<{ n: number }, [string, string]>(
              'SELECT COUNT(*) AS n FROM content_revisions WHERE realm=? AND id=?',
            )
            .get(this.realm, projection.id);
          targetRevision = String((countRow?.n ?? 0) + 1);
          const title = projection.title ?? existing?.title ?? null;
          const description = projection.description ?? existing?.description ?? null;
          if (existing) {
            this.db.run(
              `UPDATE content_resources
               SET visibility=?, title=?, description=?, published_revision=?, updated_at=?
               WHERE realm=? AND id=?`,
              [sourceRow.visibility, title, description, targetRevision, now, this.realm, projection.id],
            );
          } else {
            const namespaceRow = this.db
              .query<{ namespace: string }, [string, string]>(
                'SELECT namespace FROM content_namespaces WHERE realm=? AND namespace=?',
              )
              .get(this.realm, namespace);
            if (!namespaceRow) {
              this.db.run(
                'INSERT INTO content_namespaces(realm, namespace, owner_kind, owner_id, created_at) VALUES (?,?,?,?,?)',
                [this.realm, namespace, 'operator', this.realm, now],
              );
            }
            this.db.run(
              `INSERT INTO content_resources
                 (realm, id, namespace, kind, audience, owner_kind, owner_id, visibility, title, description, published_revision, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              [
                this.realm,
                projection.id,
                namespace,
                projection.kind,
                'client',
                'operator',
                this.realm,
                sourceRow.visibility,
                title,
                description,
                targetRevision,
                now,
                now,
              ],
            );
          }
          this.db.run(
            `INSERT INTO content_revisions
               (realm, id, revision, kind, audience, sha256, size, dependencies, capabilities,
                restrictions, restriction_provenance,
                title, description, state, created_by, created_at, published_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
              this.realm,
              projection.id,
              targetRevision,
              projection.kind,
              'client',
              sha,
              projection.bytes.byteLength,
              dependenciesJson,
              projection.capabilities ? JSON.stringify(projection.capabilities) : null,
              restrictionsJson,
              provenanceJson,
              title,
              description,
              'published',
              'client-projection',
              now,
              now,
            ],
          );
        }
        this.recordDerivation(
          sourceRow.id,
          sourceRevision,
          projection.id,
          targetRevision,
          projection.kind,
        );
      })
      .immediate();
    this.writeBlob(sha, projection.bytes);
  }

  /**
   * Import an immutable resource from a non-destructive legacy source (pack or
   * shared library). Repeatable: unchanged source keys do not create revisions.
   * Mixed-audience libraries/prefabs are stored as server raw + derived client
   * projection under a deterministic `.client` ID (not location-specific).
   */
  async importLegacyResource(input: {
    sourceKey: string;
    id: string;
    kind: Kind;
    audience: 'client' | 'server';
    bytes: Uint8Array<ArrayBuffer>;
    dependencies: Ref[];
    restrictions?: readonly ResourceRestriction[];
    restrictionProvenance?: readonly ResourceRestrictionProvenance[];
    title?: string;
    visibility?: ContentVisibility;
  }): Promise<{ descriptor: Descriptor; projection?: Descriptor }> {
    if (!CONTENT_KINDS.includes(input.kind)) {
      throw new GatewayError(400, 'unsupported_kind', `Unsupported resource kind ${input.kind}`);
    }
    const id = resourceId(input.id);
    const namespace = namespaceOf(id);
    if (RESERVED_NAMESPACES.has(namespace)) return { descriptor: this.importEnvironmentRoot(input) };
    const dependencies = [...input.dependencies];
    const policy = this.normalizeLegacyPolicy(input);
    if (input.kind === 'model-regions') {
      const regions = parseModelRegionsPayload(this.requirePayloadText(input.bytes, id), id);
      const baseId = resolveResourceId(regions.base);
      if (baseId.startsWith('engine:')) {
        const base = this.engineResources.find(
          (entry) => entry.id === baseId && entry.kind === 'model' && entry.audience === 'client',
        );
        if (base && !dependencies.some((entry) => entry.id === baseId)) {
          dependencies.push(reference({
            id: base.id,
            revision: base.revision,
            ...(base.sha256 ? { sha256: base.sha256 } : {}),
          }));
        }
      }
    }
    if (input.kind === 'animation-profile') {
      const profile = parseAnimationProfileResourcePayload(this.requirePayloadText(input.bytes, id), id);
      for (const bank of animationProfileBankReferences(profile)) {
        const bankId = resolveResourceId(bank);
        if (!bankId.startsWith('engine:')) continue;
        const bundled = this.engineResources.find(
          (entry) => entry.id === bankId && entry.kind === 'model' && entry.audience === 'client',
        );
        if (bundled && !dependencies.some((entry) => entry.id === bankId)) {
          dependencies.push(reference({
            id: bundled.id,
            revision: bundled.revision,
            ...(bundled.sha256 ? { sha256: bundled.sha256 } : {}),
          }));
        }
      }
    }
    const sourceHash = sha256Hex(
      JSON.stringify({
        id, kind: input.kind, audience: input.audience, visibility: input.visibility ?? 'public',
        bytes: sha256Hex(input.bytes),
        dependencies: [...dependencies]
          .map((dep) => `${dep.id}@${dep.revision}@${dep.sha256 ?? ''}`)
          .sort(),
        restrictions: policy.restrictions,
        restrictionProvenance: policy.restrictionProvenance,
      }),
    );
    const prior = this.db
      .query<
        {
          source_hash: string;
          target_id: string;
          target_revision: string;
          projection_id: string | null;
          projection_revision: string | null;
        },
        [string, string]
      >(
        'SELECT source_hash, target_id, target_revision, projection_id, projection_revision FROM content_legacy_sources WHERE realm=? AND source_key=?',
      )
      .get(this.realm, input.sourceKey);
    if (prior?.source_hash === sourceHash) {
      const descriptor = this.exactDescriptorSystem(prior.target_id, prior.target_revision);
      const projection =
        prior.projection_id && prior.projection_revision
          ? this.exactDescriptorSystem(prior.projection_id, prior.projection_revision)
          : undefined;
      return { descriptor, ...(projection ? { projection } : {}) };
    }

    const text = ['library', 'prefab', 'material', 'script', 'content'].includes(input.kind)
      ? this.requirePayloadText(input.bytes, id)
      : undefined;
    let raw = input.bytes;
    let rawAudience = input.audience;
    let projection: { id: ResourceId; bytes: Uint8Array<ArrayBuffer>; kind: Kind } | undefined;
    if (input.kind === 'library' && text !== undefined) {
      let lib: GameLibrary;
      try {
        lib = parseLibrary(text);
      } catch (error) {
        throw new GatewayError(400, 'invalid_library', `${id}: ${(error as Error).message}`);
      }
      if (lib.scriptFiles || lib.prefabFiles) {
        throw new GatewayError(
          400,
          'invalid_library',
          `Library ${id} must be resolved before import (scriptFiles/prefabFiles remaining)`,
        );
      }
      if (input.audience === 'client') {
        const projectedLib = clientLibrary(lib);
        if (JSON.stringify(projectedLib) !== JSON.stringify(lib)) {
          rawAudience = 'server';
          const projectionBytes = new TextEncoder().encode(
            JSON.stringify(projectedLib),
          ) as Uint8Array<ArrayBuffer>;
          projection = { id: clientDerivedId(id), bytes: projectionBytes, kind: 'library' };
        }
      }
    }
    if (input.kind === 'prefab' && text !== undefined && input.audience === 'client') {
      const prefab = parsePrefabPayload(text, id);
      const clientScripts = new Set<string>();
      let hasNonClientDependency = false;
      for (const dependency of dependencies) {
        try {
          const target = this.exactDescriptorSystem(dependency.id, dependency.revision);
          if (target.audience === 'client') {
            if (target.kind === 'script') clientScripts.add(target.id);
          } else {
            hasNonClientDependency = true;
          }
        } catch {
          hasNonClientDependency = true;
        }
      }
      const referencesServerScript = prefab.nodes.some((node) =>
        node.scripts.some((attachment) => !clientScripts.has(attachment.script)),
      );
      if (
        hasNonClientDependency ||
        referencesServerScript ||
        prefab.nodes.some((node) => hasAuthoritativeAiFields(node))
      ) {
        rawAudience = 'server';
        const projected = projectPrefabClient(prefab, clientScripts);
        projection = {
          id: clientDerivedId(id),
          bytes: new TextEncoder().encode(JSON.stringify(projected)) as Uint8Array<ArrayBuffer>,
          kind: 'prefab',
        };
      }
    }
    const rawPrepared = await this.prepareLegacyRevision({
      id,
      kind: input.kind,
      audience: rawAudience,
      bytes: raw,
      restrictions: policy.restrictions,
      restrictionProvenance: policy.restrictionProvenance,
    });
    const projectionPrepared = projection
      ? await this.prepareLegacyRevision({
          id: projection.id,
          kind: projection.kind,
          audience: 'client',
          bytes: projection.bytes,
          restrictions: policy.restrictions,
          restrictionProvenance: policy.restrictionProvenance,
        })
      : undefined;
    const { rawDescriptor, projectedDescriptor } = this.db.transaction(() => {
      const committed = this.commitLegacyImportEntry({
        input,
        id,
        rawAudience,
        rawDependencies: dependencies,
        policy,
        sourceHash,
        rawPrepared,
        projection,
        projectionPrepared,
      });
      return committed;
    }).immediate();
    this.writeBlob(rawPrepared.sha, raw);
    if (projection && projectionPrepared) {
      this.writeBlob(projectionPrepared.sha, projection.bytes);
    }
    return {
      descriptor: rawDescriptor,
      ...(projectedDescriptor ? { projection: projectedDescriptor } : {}),
    };
  }

  /**
   * Batch-import an entire legacy pack in topological order, performing async
   * payload inspection and idempotent blob writes up front and committing all
   * SQLite metadata, derivations, source pins and audit rows in a single atomic
   * `BEGIN IMMEDIATE` transaction per pack (preserving `synchronous=FULL`).
   */
  async importLegacyPack(
    items: readonly {
      sourceKey: string;
      id: string;
      kind: Kind;
      audience: 'client' | 'server';
      bytes: Uint8Array<ArrayBuffer>;
      dependencies: Ref[];
      restrictions?: readonly ResourceRestriction[];
      restrictionProvenance?: readonly ResourceRestrictionProvenance[];
      title?: string;
      visibility?: ContentVisibility;
    }[],
  ): Promise<Map<ResourceId, { descriptor: Descriptor; projection?: Descriptor }>> {
    const results = new Map<ResourceId, { descriptor: Descriptor; projection?: Descriptor }>();
    const preparedItems: Array<{
      input: (typeof items)[number];
      id: ResourceId;
      rawAudience: 'client' | 'server';
      rawDependencies: Ref[];
      policy: { restrictions: ResourceRestriction[]; restrictionProvenance: ResourceRestrictionProvenance[] };
      sourceHash: string;
      rawPrepared: Awaited<ReturnType<ContentRepository['prepareLegacyRevision']>>;
      projection?: { id: ResourceId; bytes: Uint8Array<ArrayBuffer>; kind: Kind };
      projectionPrepared?: Awaited<ReturnType<ContentRepository['prepareLegacyRevision']>>;
    }> = [];
    const knownAudience = new Map<string, 'client' | 'server'>();
    const knownKind = new Map<string, Kind>();
    const pendingBlobs: Array<{ sha: string; bytes: Uint8Array<ArrayBuffer> }> = [];
    const isSamePack = new Set(items.map((item) => resourceId(item.id)));

    for (const input of items) {
      if (!CONTENT_KINDS.includes(input.kind)) {
        throw new GatewayError(400, 'unsupported_kind', `Unsupported resource kind ${input.kind}`);
      }
      const id = resourceId(input.id);
      const namespace = namespaceOf(id);
      if (RESERVED_NAMESPACES.has(namespace)) {
        this.importEnvironmentRoot(input);
      }
      const dependencies = [...input.dependencies];
      const policy = this.normalizeLegacyPolicy(input);
      if (input.kind === 'model-regions') {
        const regions = parseModelRegionsPayload(this.requirePayloadText(input.bytes, id), id);
        const baseId = resolveResourceId(regions.base);
        if (baseId.startsWith('engine:')) {
          const base = this.engineResources.find(
            (entry) => entry.id === baseId && entry.kind === 'model' && entry.audience === 'client',
          );
          if (base && !dependencies.some((entry) => entry.id === baseId)) {
            dependencies.push(reference({
              id: base.id,
              revision: base.revision,
              ...(base.sha256 ? { sha256: base.sha256 } : {}),
            }));
          }
        }
      }
      if (input.kind === 'animation-profile') {
        const profile = parseAnimationProfileResourcePayload(this.requirePayloadText(input.bytes, id), id);
        for (const bank of animationProfileBankReferences(profile)) {
          const bankId = resolveResourceId(bank);
          if (!bankId.startsWith('engine:')) continue;
          const bundled = this.engineResources.find(
            (entry) => entry.id === bankId && entry.kind === 'model' && entry.audience === 'client',
          );
          if (bundled && !dependencies.some((entry) => entry.id === bankId)) {
            dependencies.push(reference({
              id: bundled.id,
              revision: bundled.revision,
              ...(bundled.sha256 ? { sha256: bundled.sha256 } : {}),
            }));
          }
        }
      }
      // Fast-path unchanged resource only when none of its same-pack deps are being re-imported.
      const hasDirtyPackDep = dependencies.some((dep) => isSamePack.has(dep.id) && !results.has(dep.id));
      const resolvedDeps = dependencies.map((dep) => {
        const mapped = results.get(dep.id);
        return mapped
          ? {
              id: mapped.descriptor.id,
              revision: mapped.descriptor.revision,
              ...(mapped.descriptor.sha256 ? { sha256: mapped.descriptor.sha256 } : {}),
            }
          : dep;
      });
      const sourceHash = !hasDirtyPackDep
        ? sha256Hex(
            JSON.stringify({
              id, kind: input.kind, audience: input.audience, visibility: input.visibility ?? 'public',
              bytes: sha256Hex(input.bytes),
              dependencies: [...resolvedDeps]
                .map((dep) => `${dep.id}@${dep.revision}@${dep.sha256 ?? ''}`)
                .sort(),
              restrictions: policy.restrictions,
              restrictionProvenance: policy.restrictionProvenance,
            }),
          )
        : '';
      if (sourceHash) {
        const prior = this.db
          .query<
            {
              source_hash: string;
              target_id: string;
              target_revision: string;
              projection_id: string | null;
              projection_revision: string | null;
            },
            [string, string]
          >(
            'SELECT source_hash, target_id, target_revision, projection_id, projection_revision FROM content_legacy_sources WHERE realm=? AND source_key=?',
          )
          .get(this.realm, input.sourceKey);
        if (prior?.source_hash === sourceHash) {
          const descriptor = this.exactDescriptorSystem(prior.target_id, prior.target_revision);
          const projection =
            prior.projection_id && prior.projection_revision
              ? this.exactDescriptorSystem(prior.projection_id, prior.projection_revision)
              : undefined;
          knownAudience.set(descriptor.id, descriptor.audience);
          knownKind.set(descriptor.id, descriptor.kind);
          results.set(id, { descriptor, ...(projection ? { projection } : {}) });
          continue;
        }
      }

      const text = ['library', 'prefab', 'material', 'script', 'content'].includes(input.kind)
        ? this.requirePayloadText(input.bytes, id)
        : undefined;
      let rawAudience = input.audience;
      let projection: { id: ResourceId; bytes: Uint8Array<ArrayBuffer>; kind: Kind } | undefined;
      if (input.kind === 'library' && text !== undefined) {
        let lib: GameLibrary;
        try {
          lib = parseLibrary(text);
        } catch (error) {
          throw new GatewayError(400, 'invalid_library', `${id}: ${(error as Error).message}`);
        }
        if (lib.scriptFiles || lib.prefabFiles) {
          throw new GatewayError(
            400,
            'invalid_library',
            `Library ${id} must be resolved before import (scriptFiles/prefabFiles remaining)`,
          );
        }
        if (input.audience === 'client') {
          const projectedLib = clientLibrary(lib);
          let hasServerDep = false;
          for (const dep of dependencies) {
            if (dep.id.startsWith('engine:')) continue;
            const aud = knownAudience.get(dep.id);
            if (aud !== undefined) {
              if (aud === 'server') {
                hasServerDep = true;
                break;
              }
              continue;
            }
            try {
              if (this.exactDescriptorSystem(dep.id, dep.revision).audience === 'server') {
                hasServerDep = true;
                break;
              }
            } catch {
              // Dependency validation reports unknown dependencies below.
            }
          }
          if (JSON.stringify(projectedLib) !== JSON.stringify(lib) || hasServerDep) {
            rawAudience = 'server';
            const projectionBytes = new TextEncoder().encode(
              JSON.stringify(projectedLib),
            ) as Uint8Array<ArrayBuffer>;
            projection = { id: clientDerivedId(id), bytes: projectionBytes, kind: 'library' };
          }
        }
      }
      if (input.kind === 'prefab' && text !== undefined && input.audience === 'client') {
        const prefab = parsePrefabPayload(text, id);
        const clientScripts = new Set<string>();
        let hasNonClientDependency = false;
        for (const dep of dependencies) {
          if (dep.id.startsWith('engine:')) continue;
          const aud = knownAudience.get(dep.id);
          const knd = knownKind.get(dep.id);
          if (aud !== undefined) {
            if (aud === 'client') {
              if (knd === 'script') clientScripts.add(dep.id);
            } else {
              hasNonClientDependency = true;
            }
            continue;
          }
          try {
            const target = this.exactDescriptorSystem(dep.id, dep.revision);
            if (target.audience === 'client') {
              if (target.kind === 'script') clientScripts.add(target.id);
            } else {
              hasNonClientDependency = true;
            }
          } catch {
            hasNonClientDependency = true;
          }
        }
        const referencesServerScript = prefab.nodes.some((node) =>
          node.scripts.some((attachment) => !clientScripts.has(attachment.script)),
        );
        if (
          hasNonClientDependency ||
          referencesServerScript ||
          prefab.nodes.some((node) => hasAuthoritativeAiFields(node))
        ) {
          rawAudience = 'server';
          const projected = projectPrefabClient(prefab, clientScripts);
          projection = {
            id: clientDerivedId(id),
            bytes: new TextEncoder().encode(JSON.stringify(projected)) as Uint8Array<ArrayBuffer>,
            kind: 'prefab',
          };
        }
      }
      knownAudience.set(id, rawAudience);
      knownKind.set(id, input.kind);
      const rawPrepared = await this.prepareLegacyRevision({
        id,
        kind: input.kind,
        audience: rawAudience,
        bytes: input.bytes,
        restrictions: policy.restrictions,
        restrictionProvenance: policy.restrictionProvenance,
      });
      pendingBlobs.push({ sha: rawPrepared.sha, bytes: input.bytes });
      const projectionPrepared = projection
        ? await this.prepareLegacyRevision({
            id: projection.id,
            kind: projection.kind,
            audience: 'client',
            bytes: projection.bytes,
            restrictions: policy.restrictions,
            restrictionProvenance: policy.restrictionProvenance,
          })
        : undefined;
      if (projection && projectionPrepared) {
        pendingBlobs.push({ sha: projectionPrepared.sha, bytes: projection.bytes });
      }
      preparedItems.push({
        input,
        id,
        rawAudience,
        rawDependencies: dependencies,
        policy,
        sourceHash,
        rawPrepared,
        projection,
        projectionPrepared,
      });
    }

    if (!preparedItems.length) return results;

    // Write immutable content-addressed blobs before opening the atomic DB transaction.
    // Track newly created blobs so a failed transaction cleans unreferenced files without
    // deleting a digest committed concurrently by another process/writer.
    const newlyWrittenBlobs: Array<{ sha: string; path: string }> = [];
    try {
      for (const blob of pendingBlobs) {
        if (this.writeBlob(blob.sha, blob.bytes)) {
          newlyWrittenBlobs.push({ sha: blob.sha, path: this.blobPath(blob.sha) });
        }
      }

      this.db.transaction(() => {
        for (const item of preparedItems) {
          const mappedDeps = item.rawDependencies.map((dep) => {
            if (dep.id.startsWith('engine:')) return dep;
            const mapped = results.get(dep.id);
            return mapped
              ? {
                  id: mapped.descriptor.id,
                  revision: mapped.descriptor.revision,
                  ...(mapped.descriptor.sha256 ? { sha256: mapped.descriptor.sha256 } : {}),
                }
              : dep;
          });
          const sourceHash =
            item.sourceHash ||
            sha256Hex(
              JSON.stringify({
                id: item.id,
                kind: item.input.kind,
                audience: item.input.audience,
                visibility: item.input.visibility ?? 'public',
                bytes: item.rawPrepared.sha,
                dependencies: [...mappedDeps]
                  .map((dep) => `${dep.id}@${dep.revision}@${dep.sha256 ?? ''}`)
                  .sort(),
                restrictions: item.policy.restrictions,
                restrictionProvenance: item.policy.restrictionProvenance,
              }),
            );
          const committed = this.commitLegacyImportEntry({
            input: item.input,
            id: item.id,
            rawAudience: item.rawAudience,
            rawDependencies: mappedDeps,
            policy: item.policy,
            sourceHash,
            rawPrepared: item.rawPrepared,
            projection: item.projection,
            projectionPrepared: item.projectionPrepared,
          });
          results.set(item.id, {
            descriptor: committed.rawDescriptor,
            ...(committed.projectedDescriptor ? { projection: committed.projectedDescriptor } : {}),
          });
        }
      }).immediate();
    } catch (error) {
      for (const entry of newlyWrittenBlobs) {
        try {
          const inRevisions = this.db
            .query<{ ok: number }, [string]>(
              'SELECT 1 AS ok FROM content_revisions WHERE sha256=? LIMIT 1',
            )
            .get(entry.sha);
          const inUploads = this.db
            .query<{ ok: number }, [string]>(
              'SELECT 1 AS ok FROM content_uploads WHERE sha256=? LIMIT 1',
            )
            .get(entry.sha);
          if (inRevisions || inUploads) continue;
          unlinkSync(entry.path);
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            // Preserve the original import error.
          }
        }
      }
      throw error;
    }

    return results;
  }

  private commitLegacyImportEntry(args: {
    input: {
      sourceKey: string;
      id: string;
      kind: Kind;
      audience: 'client' | 'server';
      bytes: Uint8Array<ArrayBuffer>;
      title?: string;
      visibility?: ContentVisibility;
    };
    id: ResourceId;
    rawAudience: 'client' | 'server';
    rawDependencies: Ref[];
    policy: { restrictions: ResourceRestriction[]; restrictionProvenance: ResourceRestrictionProvenance[] };
    sourceHash: string;
    rawPrepared: {
      sha: string;
      capabilities: ResourceCapabilities | undefined;
      restrictionsJson: string;
      provenanceJson: string;
      inspectionDependencies?: readonly string[];
      requiredDependencies: ReturnType<ContentRepository['requiredResourceReferences']>;
    };
    projection?: { id: ResourceId; bytes: Uint8Array<ArrayBuffer>; kind: Kind };
    projectionPrepared?: {
      sha: string;
      capabilities: ResourceCapabilities | undefined;
      restrictionsJson: string;
      provenanceJson: string;
      inspectionDependencies?: readonly string[];
      requiredDependencies: ReturnType<ContentRepository['requiredResourceReferences']>;
    };
  }): { rawDescriptor: Descriptor; projectedDescriptor?: Descriptor } {
    const { input, id, rawAudience, rawDependencies, policy, sourceHash, rawPrepared, projection, projectionPrepared } = args;
    const rawDescriptor = this.commitLegacyRevisionSync(
      {
        id,
        kind: input.kind,
        audience: rawAudience,
        bytesLength: input.bytes.byteLength,
        dependencies: rawDependencies,
        title: input.title,
        visibility: input.visibility ?? 'public',
        sourceActor: 'legacy-import',
      },
      rawPrepared,
    );
    let projectedDescriptor: Descriptor | undefined;
    if (projection && projectionPrepared) {
      const projectedDependencies = rawDependencies.filter((dep) => {
        if (dep.id.startsWith('engine:')) return true;
        try {
          return this.exactDescriptorSystem(dep.id, dep.revision).audience === 'client';
        } catch {
          return false;
        }
      });
      const rawRev = this.revisionRow(id, rawDescriptor.revision);
      const projectionPolicy = rawRev
        ? this.derivedPolicy(id, rawDescriptor.revision, rawRev)
        : policy;
      projectedDescriptor = this.commitLegacyRevisionSync(
        {
          id: projection.id,
          kind: projection.kind,
          audience: 'client',
          bytesLength: projection.bytes.byteLength,
          dependencies: projectedDependencies,
          title: input.title ? `${input.title} (client)` : undefined,
          visibility: input.visibility ?? 'public',
          sourceActor: 'legacy-import',
        },
        {
          ...projectionPrepared,
          restrictionsJson: JSON.stringify(projectionPolicy.restrictions),
          provenanceJson: JSON.stringify(projectionPolicy.restrictionProvenance),
        },
      );
      this.recordDerivation(
        id,
        rawDescriptor.revision,
        projectedDescriptor.id,
        projectedDescriptor.revision,
        projection.kind,
      );
    } else {
      this.recordDerivation(id, rawDescriptor.revision, id, rawDescriptor.revision, input.kind);
    }
    this.db.run(
      `INSERT INTO content_legacy_sources
         (realm, source_key, source_hash, target_id, target_revision, projection_id, projection_revision, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(realm, source_key) DO UPDATE SET
         source_hash=excluded.source_hash, target_id=excluded.target_id,
         target_revision=excluded.target_revision, projection_id=excluded.projection_id,
         projection_revision=excluded.projection_revision, updated_at=excluded.updated_at`,
      [
        this.realm,
        input.sourceKey,
        sourceHash,
        rawDescriptor.id,
        rawDescriptor.revision,
        projectedDescriptor?.id ?? null,
        projectedDescriptor?.revision ?? null,
        Date.now(),
      ],
    );
    this.audit?.(input.sourceKey, 'legacy_import', id, {
      revision: rawDescriptor.revision,
      projection: projectedDescriptor ? `${projectedDescriptor.id}@${projectedDescriptor.revision}` : null,
      restrictions: policy.restrictions,
      restrictionProvenance: policy.restrictionProvenance,
    });
    return { rawDescriptor, projectedDescriptor };
  }

  private importEnvironmentRoot(input: { id: string; kind: Kind; bytes: Uint8Array; dependencies: Ref[] }): Descriptor {
    throw new GatewayError(
      400,
      'reserved_environment',
      `Environment documents are stored by the gateway world repository, not as generic resource ${input.id}`,
    );
  }

  private normalizeLegacyPolicy(input: {
    sourceKey: string;
    restrictions?: readonly ResourceRestriction[];
    restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }): StoredPolicy {
    const restrictions = [
      ...(parseResourceRestrictions(input.restrictions ?? [], 'legacy resource restrictions') ?? []),
    ];
    if (!restrictions.length) return { restrictions: [], restrictionProvenance: [] };
    const provenance = [
      ...(validateRestrictionProvenance(
        input.restrictionProvenance,
        restrictions,
        'legacy restriction provenance',
      ) ?? []),
    ];
    for (const restriction of restrictions) {
      if (!provenance.some((entry) => entry.restriction === restriction)) {
        provenance.push({ restriction, authority: 'pack', source: input.sourceKey });
      }
    }
    return normalizeDeclaredPolicy(restrictions, provenance);
  }

  private async prepareLegacyRevision(input: {
    id: ResourceId;
    kind: Kind;
    audience: 'client' | 'server';
    bytes: Uint8Array<ArrayBuffer>;
    restrictions?: readonly ResourceRestriction[];
    restrictionProvenance?: readonly ResourceRestrictionProvenance[];
  }): Promise<{
    sha: string;
    capabilities: ResourceCapabilities | undefined;
    restrictionsJson: string;
    provenanceJson: string;
    inspectionDependencies?: readonly string[];
    requiredDependencies: ReturnType<ContentRepository['requiredResourceReferences']>;
  }> {
    const { id, kind, audience, bytes } = input;
    const policy = normalizeDeclaredPolicy(
      input.restrictions ?? [],
      input.restrictionProvenance ?? [],
      `legacy restrictions for ${id}`,
    );
    const capabilities = await this.inspectPayload(id, kind, audience, bytes);
    const sha = sha256Hex(bytes);
    const namespace = namespaceOf(id);
    const inspection =
      kind === 'model' && (capabilities?.format === 'glb' || capabilities?.format === 'gltf')
        ? inspectEngineContent(id.slice(namespace.length + 1), bytes)
        : undefined;
    return {
      sha,
      capabilities,
      restrictionsJson: JSON.stringify(policy.restrictions),
      provenanceJson: JSON.stringify(policy.restrictionProvenance),
      inspectionDependencies: inspection?.dependencies,
      requiredDependencies: this.requiredResourceReferences(id, kind, bytes, capabilities),
    };
  }

  private commitLegacyRevisionSync(
    input: {
      id: ResourceId;
      kind: Kind;
      audience: 'client' | 'server';
      bytesLength: number;
      dependencies: Ref[];
      title?: string;
      visibility: ContentVisibility;
      sourceActor: string;
    },
    prepared: {
      sha: string;
      capabilities: ResourceCapabilities | undefined;
      restrictionsJson: string;
      provenanceJson: string;
      inspectionDependencies?: readonly string[];
      requiredDependencies: ReturnType<ContentRepository['requiredResourceReferences']>;
    },
  ): Descriptor {
    const { id, kind, audience, bytesLength, dependencies } = input;
    const { sha, capabilities, restrictionsJson, provenanceJson } = prepared;
    const namespace = namespaceOf(id);
    const existing = this.resourceRow(id);
    if (existing && existing.owner_kind !== 'operator') {
      throw conflict(
        `Legacy import cannot replace ${existing.owner_kind}-owned resource ${id}`,
        'legacy_collision',
      );
    }
    const namespaceRow = this.db
      .query<{ owner_kind: string; owner_id: string }, [string, string]>(
        'SELECT owner_kind, owner_id FROM content_namespaces WHERE realm=? AND namespace=?',
      )
      .get(this.realm, namespace);
    if (namespaceRow && namespaceRow.owner_kind !== 'operator') {
      throw conflict(
        `Legacy import cannot claim namespace ${namespace} owned by ${namespaceRow.owner_kind}:${namespaceRow.owner_id}`,
        'legacy_collision',
      );
    }
    if (input.sourceActor === 'legacy-import') {
      this.assertDependencyIntegrity(undefined, {
        id, kind, audience, dependencies, publish: true,
        visibility: existing?.visibility ?? input.visibility,
        ownerKind: 'operator', ownerId: this.realm,
        inspectionDependencies: prepared.inspectionDependencies,
        requiredDependencies: prepared.requiredDependencies,
      });
    }
    // Reuse an existing identical published revision when present.
    const same = this.db
      .query<RevisionRow, [string, string, string, string]>(
        `SELECT * FROM content_revisions
         WHERE realm=? AND id=? AND sha256=? AND kind=? AND state='published'
         ORDER BY CAST(revision AS INTEGER) DESC LIMIT 1`,
      )
      .get(this.realm, id, sha, kind);
    if (
      same &&
      same.audience === audience &&
      same.dependencies === JSON.stringify(dependencies) &&
      same.restrictions === restrictionsJson &&
      same.restriction_provenance === provenanceJson
    ) {
      return this.descriptorForRevision(this.resourceRow(id) ?? ({
        realm: this.realm,
        id,
        namespace,
        kind,
        audience,
        owner_kind: 'operator',
        owner_id: this.realm,
        visibility: input.visibility,
        title: input.title ?? null,
        description: null,
        published_revision: same.revision,
        created_at: same.created_at,
        updated_at: same.published_at ?? same.created_at,
      } as ResourceRow), same);
    }
    const now = Date.now();
    if (existing) {
      if (existing.kind !== kind) throw conflict(`Legacy resource ${id} kind changed`);
      if (existing.audience !== audience) {
        throw conflict(
          `Legacy resource ${id} audience changed; preserve the existing revision and publish an explicitly reviewed migration`,
        );
      }
    } else if (!namespaceRow) {
      this.db.run(
        'INSERT INTO content_namespaces(realm, namespace, owner_kind, owner_id, created_at) VALUES (?,?,?,?,?)',
        [this.realm, namespace, 'operator', this.realm, now],
      );
    }
    const countRow = this.db
      .query<{ n: number }, [string, string]>(
        'SELECT COUNT(*) AS n FROM content_revisions WHERE realm=? AND id=?',
      )
      .get(this.realm, id);
    const revision = String((countRow?.n ?? 0) + 1);
    const ownerKind = existing?.owner_kind ?? 'operator';
    const ownerId = existing?.owner_id ?? this.realm;
    const visibility = existing?.visibility ?? input.visibility;
    const title = input.title ?? existing?.title ?? null;
    if (existing) {
      this.db.run(
        'UPDATE content_resources SET published_revision=?, updated_at=? WHERE realm=? AND id=?',
        [revision, now, this.realm, id],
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
          kind,
          audience,
          ownerKind,
          ownerId,
          visibility,
          title,
          null,
          revision,
          now,
          now,
        ],
      );
    }
    this.db.run(
      `INSERT INTO content_revisions
         (realm, id, revision, kind, audience, sha256, size, dependencies, capabilities,
          restrictions, restriction_provenance, title, description, state, created_by, created_at, published_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        this.realm,
        id,
        revision,
        kind,
        audience,
        sha,
        bytesLength,
        JSON.stringify(dependencies),
        capabilities ? JSON.stringify(capabilities) : null,
        restrictionsJson,
        provenanceJson,
        title,
        null,
        'published',
        input.sourceActor,
        now,
        now,
      ],
    );
    return this.exactDescriptorSystem(id, revision);
  }

  async putBlob(actor: ContentActor, bytes: Uint8Array, expectedSha256: string) {
    if (!canAuthorContent(actor.access)) throw forbidden();
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
      throw badRequest('Invalid blob digest');
    }
    if (bytes.byteLength > this.settings.maxUploadBytes) {
      throw tooLarge(`Upload exceeds limit (${this.settings.maxUploadBytes} bytes)`);
    }
    const actual = sha256Hex(bytes);
    if (actual !== expectedSha256) throw badRequest('Blob SHA-256 mismatch', 'digest_mismatch');
    const account = actor.account.toLowerCase();
    const now = Date.now();
    this.db.run('DELETE FROM content_uploads WHERE realm=? AND account=? AND created_at<?', [
      this.realm,
      account,
      now - 86400000,
    ]);
    const pendingRow = this.db
      .query<{ size: number }, [string, string, string]>(
        'SELECT size FROM content_uploads WHERE realm=? AND account=? AND sha256=?',
      )
      .get(this.realm, account, actual);
    if (!pendingRow) {
      const pending = this.pendingBytes(account);
      const committed = this.usedBytes('account', account);
      if (committed + pending + bytes.byteLength > this.settings.accountQuotaBytes) {
        throw new GatewayError(
          409,
          'quota_exceeded',
          `Account content quota exceeded (${this.settings.accountQuotaBytes} bytes)`,
        );
      }
      this.db.run(
        'INSERT INTO content_uploads(realm, account, sha256, size, created_at) VALUES (?,?,?,?,?)',
        [this.realm, account, actual, bytes.byteLength, now],
      );
    }
    this.writeBlob(actual, bytes);
    return { sha256: actual, size: bytes.byteLength };
  }

  private assertDependencyIntegrity(
    actor: ContentActor | undefined,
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
      requiredDependencies?: readonly RequiredResource[];
    },
  ) {
    const { id, kind, audience, visibility, dependencies, publish } = options;
    const seen = new Set<string>();
    for (const dep of dependencies) {
      if (dep.id === id) throw new GatewayError(400, 'invalid_dependency', 'Resource cannot depend on itself');
      if (seen.has(dep.id)) throw new GatewayError(400, 'invalid_dependency', 'Duplicate dependency');
      seen.add(dep.id);
    }
    if (kind === 'model' && options.inspectionDependencies) {
      const namespace = namespaceOf(id);
      const expected = [...new Set(options.inspectionDependencies.map((rel) => `${namespace}:${rel}`))].sort();
      const declared = dependencies.filter((dep) => !dep.id.startsWith('engine:')).map((dep) => dep.id).sort();
      if (JSON.stringify(expected) !== JSON.stringify(declared)) {
        throw new GatewayError(
          400,
          'invalid_dependency',
          'Model dependencies must exactly match its external glTF resources',
        );
      }
    }
    const parsedLibraries = new Map<string, GameLibrary | null>();
    const libraryProvides = (reqKind: string, reqId: string): boolean => {
      if (reqKind !== 'script' && reqKind !== 'prefab') return false;
      for (const candidate of dependencies) {
        if (candidate.id.startsWith('engine:')) continue;
        const rev = this.revisionRow(candidate.id, candidate.revision);
        if (!rev || rev.kind !== 'library') continue;
        const cacheKey = `${rev.id}@${rev.revision}`;
        let parsed = parsedLibraries.get(cacheKey);
        if (parsed === undefined) {
          try {
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(this.readStoredBlob(rev.sha256));
            parsed = parseLibrary(raw);
          } catch {
            parsed = null;
          }
          parsedLibraries.set(cacheKey, parsed);
        }
        if (!parsed) continue;
        if (reqKind === 'script' && parsed.scripts && Object.hasOwn(parsed.scripts, reqId)) {
          return true;
        }
        if (reqKind === 'prefab' && parsed.prefabs && Object.hasOwn(parsed.prefabs, reqId)) {
          return true;
        }
      }
      return false;
    };
    for (const required of options.requiredDependencies ?? []) {
      const dep = dependencies.find((entry) => entry.id === required.id);
      if (required.id.startsWith('engine:')) {
        const bundled = this.engineResources.find(entry => entry.id === required.id);
        if (((kind === 'model-regions' || kind === 'animation-profile') && !dep) ||
            (required.pin && (!dep || dep.revision !== required.pin.revision ||
                (required.pin.sha256 && required.pin.sha256 !== bundled?.sha256))) ||
            (this.engineResources.length && (!bundled || bundled.kind !== required.kind ||
                (audience === 'client' && bundled.audience !== 'client'))))
          throw badRequest(`Missing or invalid engine dependency ${required.id}`);
        continue;
      }
      const depRevision = dep ? this.revisionRow(dep.id, dep.revision) : undefined;
      if (!dep || !depRevision) {
        if (!required.pin && libraryProvides(required.kind, required.id)) {
          continue;
        }
        throw new GatewayError(
          400,
          'missing_dependency',
          `Resource ${id} references ${required.kind} ${required.id} but does not declare it in dependencies`,
        );
      }
      if (required.pin && (dep.revision !== required.pin.revision ||
          (required.pin.sha256 && required.pin.sha256 !== depRevision.sha256))) {
        throw badRequest(`Exact representation dependency mismatch for ${required.id}`);
      }
      if (depRevision.kind !== required.kind) {
        throw new GatewayError(
          400,
          'invalid_dependency',
          `Resource ${id} requires ${required.id} to be a ${required.kind}, got ${depRevision.kind}`,
        );
      }
    }
    for (const dep of dependencies) {
      if (dep.id.startsWith('engine:')) {
        if (this.engineResources.length && !this.engineResources.some(d =>
          d.id === dep.id && d.revision === dep.revision && (!dep.sha256 || d.sha256 === dep.sha256) &&
          (audience === 'server' || d.audience === 'client')))
          throw badRequest(`Invalid bundled dependency ${dep.id}@${dep.revision}`);
        continue;
      }
      const depResource = this.resourceRow(dep.id);
      const depRevision = this.revisionRow(dep.id, dep.revision);
      if (!depResource || !depRevision) {
        throw new GatewayError(400, 'unknown_dependency', `Unknown dependency ${dep.id}@${dep.revision}`);
      }
      if (dep.sha256 && dep.sha256 !== depRevision.sha256) {
        throw new GatewayError(
          400,
          'digest_mismatch',
          `Dependency digest mismatch ${dep.id}@${dep.revision}`,
        );
      }
      if (audience === 'client' && depRevision.audience === 'server') {
        throw new GatewayError(
          400,
          'audience_violation',
          `Client resource ${id} cannot depend on server resource ${dep.id}`,
        );
      }
      if (
        kind === 'model' &&
        !['binary', 'texture', 'content', 'model', 'material'].includes(depRevision.kind)
      ) {
        throw new GatewayError(
          400,
          'invalid_dependency',
          `Model ${id} dependency ${dep.id} has unsupported kind ${depRevision.kind}`,
        );
      }
      if (kind === 'material' && depRevision.kind !== 'texture') {
        throw new GatewayError(
          400,
          'invalid_dependency',
          `Material ${id} dependency ${dep.id} must be a texture`,
        );
      }
      if (publish) {
        if (depRevision.state !== 'published') {
          throw new GatewayError(
            400,
            'unpublished_dependency',
            `Dependency ${dep.id}@${dep.revision} is not published`,
          );
        }
        if (visibility === 'public' && depResource.visibility !== 'public') {
          throw new GatewayError(
            400,
            'visibility_violation',
            `Public resource ${id} cannot depend on non-public ${dep.id}`,
          );
        }
        if (
          visibility !== 'public' &&
          depResource.visibility !== 'public' &&
          (depResource.owner_kind !== options.ownerKind || depResource.owner_id !== options.ownerId)
        ) {
          throw new GatewayError(
            400,
            'visibility_violation',
            `Resource ${id} cannot depend on another owner's non-public ${dep.id}`,
          );
        }
      } else if (
        depRevision.state === 'draft' &&
        (!actor || !canEditResource(depResource, actor, this.grantRows(dep.id)))
      ) {
        throw new GatewayError(
          403,
          'forbidden',
          `Access denied to draft dependency ${dep.id}@${dep.revision}`,
        );
      }
    }
    for (const required of options.requiredDependencies ?? []) {
      if (!required.regionBase || required.id.startsWith('engine:')) continue;
      const dep = dependencies.find(entry => entry.id === required.id)!;
      const revision = this.revisionRow(dep.id, dep.revision)!;
      const regions = parseModelRegionsPayload(this.requirePayloadText(this.readStoredBlob(revision.sha256), dep.id), dep.id);
      const actual = dependencies.find(entry => entry.id === required.regionBase) ??
        this.engineResources.find(entry => entry.id === required.regionBase);
      const expected = (JSON.parse(revision.dependencies) as Ref[]).find(entry => entry.id === required.regionBase);
      if (resolveResourceId(regions.base) !== required.regionBase || !expected ||
          (!actual && !required.regionBase.startsWith('engine:')) ||
          (actual && (expected.revision !== actual.revision ||
            (expected.sha256 && actual.sha256 && expected.sha256 !== actual.sha256))))
        throw badRequest(`Region set ${dep.id} does not match the exact base model revision`);
      for (const target of required.targets ?? []) {
        if (!regions.regions.some(region => region.id === target))
          throw badRequest(`Unknown model region ${target} in ${dep.id}`);
      }
    }
  }

  private passive(kind: Kind, audience: string, deps: readonly Ref[], seen = new Set<string>()) {
    if (
      audience !== 'client' ||
      !['binary', 'texture', 'model', 'prefab', 'representation', 'model-regions', 'rig-calibration', 'animation-profile', 'ui', 'material', 'content'].includes(kind)
    )
      throw forbidden('Only passive client assets are permitted');
    for (const dep of deps) {
      if (dep.id.startsWith('engine:')) continue;
      const key = dep.id + '@' + dep.revision;
      if (seen.has(key)) continue;
      seen.add(key);
      const rev = this.revisionRow(dep.id, dep.revision);
      if (!rev) throw badRequest('Missing dependency');
      this.passive(rev.kind, rev.audience, JSON.parse(rev.dependencies), seen);
      if (rev.kind === 'prefab') this.passivePrefab(dep.id, this.readStoredBlob(rev.sha256));
    }
  }

  assertPassiveRevision(id: string, revision: string) {
    const row = this.resourceRow(id);
    const rev = row ? this.revisionRow(id, revision) : undefined;
    if (!row || !rev) throw badRequest('Missing pocket resource ' + id + '@' + revision);
    this.passive(row.kind, row.audience, JSON.parse(rev.dependencies));
    if (rev.kind === 'prefab') this.passivePrefab(id, this.readStoredBlob(rev.sha256));
  }

  private passiveResource(row: ResourceRow, revision = row.published_revision) {
    const rev = revision && this.revisionRow(row.id, revision);
    if (!rev) throw forbidden('No passive revision available');
    this.passive(row.kind, row.audience, JSON.parse(rev.dependencies));
    if (rev.kind === 'prefab') this.passivePrefab(row.id, this.readStoredBlob(rev.sha256));
  }

  private passivePrefab(id: string, bytes: Uint8Array) {
    try {
      parseSharedPrefabPayload(new TextDecoder().decode(bytes), id).nodes.forEach(validatePassiveNode);
    } catch (error) {
      throw badRequest((error as Error).message);
    }
  }

  async commit(actor: ContentActor, input: ContentCommitRequest) {
    return this.commitRevision(actor, input, false);
  }

  private async commitRevision(
    actor: ContentActor,
    input: ContentCommitRequest,
    duplicate: boolean,
    copiedPolicy?: StoredPolicy,
  ) {
    if (!canAuthorContent(actor.access)) throw forbidden();
    if (!input || typeof input !== 'object') throw badRequest('Invalid content commit');
    if (!resourceKinds.includes(input.kind)) throw badRequest('Invalid resource kind');
    if (!CONTENT_KINDS.includes(input.kind)) {
      throw new GatewayError(
        400,
        'unsupported_kind',
        `Gateway repository accepts ${CONTENT_KINDS.join(', ')} resources; ${input.kind} is not a reusable content kind`,
      );
    }
    if (input.audience !== 'client' && input.audience !== 'server') throw badRequest('Invalid audience');
    if (input.visibility !== undefined && !validVisibility(input.visibility)) {
      throw badRequest('Invalid visibility');
    }
    const publish = input.publish === true;
    if (publish && !canPublishContent(actor.access)) throw forbidden();
    if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) {
      throw badRequest('Invalid resource digest');
    }

    let id: ResourceId;
    let namespace: string;
    try {
      if (input.id !== undefined) {
        id = resourceId(input.id);
        namespace = namespaceOf(id);
        if (RESERVED_NAMESPACES.has(namespace)) throw badRequest('Reserved namespace', 'reserved_namespace');
        if (!this.resourceRow(id)) this.ensureNamespace(actor, namespace);
      } else {
        namespace = input.namespace !== undefined ? safeNamespace(input.namespace) : this.personalNamespace(actor);
        this.ensureNamespace(actor, namespace);
        const path = safePath(input.path);
        id = resourceId(`${namespace}:${path}`);
      }
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw badRequest((error as Error).message);
    }

    const existing = this.resourceRow(id);
    const grants = existing ? this.grantRows(id) : [];
    const ownerKind = existing?.owner_kind ?? 'account';
    const ownerId = existing?.owner_id ?? actor.account.toLowerCase();
    if (existing) {
      if (!canEditResource(existing, actor, grants)) throw forbidden();
      if (existing.kind !== input.kind) throw conflict('Resource kind cannot change between revisions');
      if (existing.audience !== input.audience) {
        throw conflict('Resource audience cannot change between revisions');
      }
      if (input.visibility !== undefined && input.visibility !== existing.visibility) {
        if (
          !canPublishContent(actor.access) ||
          (!ownerMatches({ kind: ownerKind, id: ownerId }, actor) && !canManageContent(actor.access))
        )
          throw forbidden();
        if (!canPublishAllKinds(actor.access)) this.passiveResource(existing);
        if (existing.published_revision) {
          const published = this.revisionRow(existing.id, existing.published_revision);
          if (!published) throw conflict('Published revision unavailable');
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

    // Runtime delivery reveals digests. Knowledge of one does not authorize publication.
    const account = actor.account.toLowerCase();
    if (
      !duplicate &&
      !this.db
        .query(
          'SELECT 1 FROM content_uploads WHERE realm=? AND account=? AND sha256=? AND created_at>=?',
        )
        .get(this.realm, account, input.sha256, Date.now() - 86400000) &&
      !this.db
        .query('SELECT 1 FROM content_revisions WHERE realm=? AND created_by=? AND sha256=?')
        .get(this.realm, account, input.sha256)
    )
      throw forbidden('Upload this resource before committing it');
    const bytes = this.readStoredBlob(input.sha256);
    if (bytes.byteLength > this.settings.maxUploadBytes) {
      throw tooLarge(`Upload exceeds limit (${this.settings.maxUploadBytes} bytes)`);
    }
    const actual = sha256Hex(bytes);
    if (actual !== input.sha256) throw badRequest('Stored blob digest mismatch', 'digest_mismatch');

    const capabilities = await this.inspectPayload(id, input.kind, input.audience, bytes);
    const relativePath = id.slice(namespace.length + 1);
    const inspection =
      input.kind === 'model' &&
      capabilities &&
      (capabilities.format === 'gltf' || capabilities.format === 'glb')
        ? inspectEngineContent(
            /\.(?:gltf|glb)$/i.test(relativePath)
              ? relativePath
              : relativePath + (capabilities.format === 'glb' ? '.glb' : '.gltf'),
            bytes,
          )
        : undefined;
    let dependencies: Ref[];
    let title: string | undefined;
    let description: string | undefined;
    try {
      dependencies = (input.dependencies ?? []).map((dep) => reference(dep));
      title = textField(input.title, 'title');
      description = textField(input.description, 'description');
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw badRequest((error as Error).message);
    }

    const visibility = input.visibility ?? existing?.visibility ?? 'public';
    let policy: StoredPolicy;
    try {
      policy = this.revisionPolicyForCommit(
        actor,
        existing,
        ownerKind,
        ownerId,
        input.restrictions,
        copiedPolicy,
      );
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw badRequest((error as Error).message);
    }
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
      requiredDependencies: this.requiredResourceReferences(id, input.kind, bytes, capabilities),
    });
    if (!canAuthorAllKinds(actor.access) || (publish && !canPublishAllKinds(actor.access))) {
      this.passive(input.kind, input.audience, dependencies);
      if (input.kind === 'prefab') this.passivePrefab(id, bytes);
    }
    const quota =
      this.usedBytes(ownerKind, ownerId) +
      (ownerKind === 'account'
        ? this.pendingBytes(ownerId, ownerId === account ? input.sha256 : '')
        : 0);
    if (quota + bytes.byteLength > this.settings.accountQuotaBytes) {
      throw new GatewayError(
        409,
        'quota_exceeded',
        `Account content quota exceeded (${this.settings.accountQuotaBytes} bytes)`,
      );
    }

    const now = Date.now();
    const projectionTitle = title ?? existing?.title ?? undefined;
    const projectionDescription = description ?? existing?.description ?? undefined;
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
            restrictions, restriction_provenance, title, description, state, created_by, created_at, published_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
          JSON.stringify(policy.restrictions),
          JSON.stringify(policy.restrictionProvenance),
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
    if (
      publish &&
      input.audience === 'server' &&
      (input.kind === 'library' || input.kind === 'prefab')
    ) {
      const sourceRow = this.resourceRow(id);
      const sourceRev = this.revisionRow(id, result.revision);
      if (sourceRow && sourceRev) {
        const projectionPolicy = this.derivedPolicy(id, result.revision, sourceRev);
        const projection = await this.computeClientProjection({
          id,
          kind: input.kind,
          bytes,
          dependencies,
          restrictions: projectionPolicy.restrictions,
          restrictionProvenance: projectionPolicy.restrictionProvenance,
          ...(projectionTitle ? { title: projectionTitle } : {}),
          ...(projectionDescription ? { description: projectionDescription } : {}),
        });
        if (projection) this.persistClientProjection(sourceRow, result.revision, projection);
      }
    }

    this.audit?.(actor.account, publish ? 'publish' : 'revise', id, {
      revision: result.revision,
      kind: input.kind,
      audience: input.audience,
      visibility,
      size: bytes.byteLength,
      dependencies: dependencies.map((dep) => `${dep.id}@${dep.revision}`),
      restrictions: policy.restrictions,
      restrictionProvenance: policy.restrictionProvenance,
    });
    return this.detail(actor, id);
  }

  async publish(actor: ContentActor, rawId: string, revision?: string) {
    if (!canPublishContent(actor.access)) throw forbidden();
    let id: ResourceId;
    try {
      id = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    const row = this.resourceRow(id);
    if (!row) throw notFound('Resource not found');
    const grants = this.grantRows(id);
    if (!canEditResource(row, actor, grants)) throw forbidden();
    const chosen =
      revision ??
      this.db
        .query<{ revision: string }, [string, string]>(
          `SELECT revision FROM content_revisions
           WHERE realm=? AND id=? AND state='draft'
           ORDER BY CAST(revision AS INTEGER) DESC, created_at DESC LIMIT 1`,
        )
        .get(this.realm, id)?.revision;
    if (!chosen) throw conflict('No draft revision to publish', 'no_draft');
    const rev = this.revisionRow(id, chosen);
    if (!rev) throw notFound('Unknown revision');
    if (rev.state === 'published') throw conflict('Revision is already published');
    const targets: Array<{ resource: ResourceRow; revision: RevisionRow }> = [];
    const seen = new Set<string>();
    const collect = (resource: ResourceRow, current: RevisionRow, stack: Set<string>) => {
      if (!canPublishAllKinds(actor.access)) {
        this.passive(current.kind, current.audience, JSON.parse(current.dependencies));
        if (current.kind === 'prefab')
          this.passivePrefab(resource.id, this.readStoredBlob(current.sha256));
      }
      const key = `${resource.id}@${current.revision}`;
      if (seen.has(key)) return;
      if (stack.has(key)) throw badRequest('Cyclic dependency closure');
      if (current.state === 'draft' && !canEditResource(resource, actor, this.grantRows(resource.id))) {
        throw forbidden();
      }
      stack.add(key);
      for (const dependency of JSON.parse(current.dependencies) as Ref[]) {
        if (dependency.id.startsWith('engine:')) continue;
        const dependencyResource = this.resourceRow(dependency.id);
        const dependencyRevision = this.revisionRow(dependency.id, dependency.revision);
        if (!dependencyResource || !dependencyRevision) {
          throw badRequest(`Unknown dependency ${dependency.id}@${dependency.revision}`);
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
          requiredDependencies: this.requiredResourceReferences(
            target.resource.id, target.revision.kind, this.readStoredBlob(target.revision.sha256),
            target.revision.capabilities ? JSON.parse(target.revision.capabilities) : undefined,
          ),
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
    for (const target of targets) {
      if (
        target.revision.audience !== 'server' ||
        (target.revision.kind !== 'library' && target.revision.kind !== 'prefab')
      ) {
        continue;
      }
      const sourceRow = this.resourceRow(target.resource.id);
      const sourceRevision = this.revisionRow(target.resource.id, target.revision.revision);
      if (!sourceRow || !sourceRevision) continue;
      const projectionPolicy = this.derivedPolicy(
        target.resource.id,
        sourceRevision.revision,
        sourceRevision,
      );
      const projection = await this.computeClientProjection({
        id: resourceId(sourceRow.id),
        kind: target.revision.kind as Kind,
        bytes: this.readStoredBlob(sourceRevision.sha256),
        dependencies: JSON.parse(sourceRevision.dependencies) as Ref[],
        restrictions: projectionPolicy.restrictions,
        restrictionProvenance: projectionPolicy.restrictionProvenance,
        ...(sourceRevision.title ? { title: sourceRevision.title } : {}),
        ...(sourceRevision.description ? { description: sourceRevision.description } : {}),
      });
      if (projection) {
        this.persistClientProjection(sourceRow, sourceRevision.revision, projection);
      }
    }
    this.audit?.(actor.account, 'publish', id, {
      revision: chosen,
      closure: targets.map((target) => `${target.resource.id}@${target.revision.revision}`),
    });
    return this.detail(actor, id);
  }

  async duplicate(
    actor: ContentActor,
    rawId: string,
    input: ContentDuplicateRequest = {},
  ): Promise<ContentResourceDetail> {
    if (!canAuthorContent(actor.access)) throw forbidden();
    if (input.publish === true && !canPublishContent(actor.access)) throw forbidden();
    let sourceId: ResourceId;
    try {
      sourceId = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    const row = this.resourceRow(sourceId);
    if (!row) throw notFound('Resource not found');
    const grants = this.grantRows(sourceId);
    const canEdit = canEditResource(row, actor, grants);
    const chosen = input.revision ?? row.published_revision ?? (canEdit ? this.draftRevisionFor(row) : undefined);
    if (!chosen) throw conflict('Resource has no published revision to duplicate', 'not_published');
    const rev = this.revisionRow(sourceId, chosen);
    if (!rev) throw notFound('Unknown revision');
    if (rev.state === 'draft') {
      if (!canEdit) throw forbidden();
    } else if (!canReadPublished(row, actor, grants)) {
      throw forbidden();
    }
    if (row.audience === 'server' && !canSeeServerResource(row, actor, grants)) {
      throw forbidden();
    }
    if (input.visibility !== undefined && !validVisibility(input.visibility)) {
      throw badRequest('Invalid visibility');
    }
    if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 512)) {
      throw badRequest('Invalid title');
    }
    const sourcePolicy = this.policyForRevision(rev);
    const rawDuplicateKinds: readonly Kind[] = ['model', 'texture', 'binary', 'content', 'script'];
    if (rawDuplicateKinds.includes(rev.kind) && sourcePolicy.restrictions.includes('export')) {
      const sourceDescriptor = this.descriptorFromRevision(rev);
      throw new GatewayError(
        403,
        'export_restricted',
        formatExportRejection(descriptorRef(sourceDescriptor), sourcePolicy),
        sourcePolicy.blockers.map(formatExportBlocker),
      );
    }
    const storedSource = parseStoredPolicy(rev);
    const normalizedSource = normalizeDeclaredPolicy(
      storedSource.restrictions,
      storedSource.restrictionProvenance,
      `restrictions for ${sourceId}@${rev.revision}`,
    );
    const copiedDeclarations: ResourceRestrictionProvenance[] =
      normalizedSource.restrictionProvenance.map((entry) =>
        entry.authority === 'creator'
          ? {
              ...entry,
              authority: 'source' as const,
              source: `${sourceId}@${rev.revision}`,
            }
          : entry,
      );
    for (const restriction of sourcePolicy.restrictions) {
      if (!copiedDeclarations.some((entry) => entry.restriction === restriction)) {
        copiedDeclarations.push({
          restriction,
          authority: 'source',
          source: `${sourceId}@${rev.revision}`,
        });
      }
    }
    const copiedPolicy: StoredPolicy = normalizeDeclaredPolicy(
      copiedDeclarations.map((entry) => entry.restriction),
      copiedDeclarations,
      `duplicated restrictions for ${sourceId}@${rev.revision}`,
    );
    const namespace = input.namespace !== undefined ? safeNamespace(input.namespace) : this.personalNamespace(actor);
    this.ensureNamespace(actor, namespace);
    const sourcePath = sourceId.slice(namespaceOf(sourceId).length + 1);
    const leaf = sourcePath.includes('/') ? sourcePath.slice(sourcePath.lastIndexOf('/') + 1) : sourcePath;
    const path = safePath(input.path ?? `${leaf}-copy`);
    const targetId = resourceId(`${namespace}:${path}`);
    if (this.resourceRow(targetId)) {
      throw conflict(`Resource already exists: ${targetId}`, 'resource_exists');
    }
    const bytes = this.readStoredBlob(rev.sha256);
    await this.commitRevision(
      actor,
      {
        id: targetId,
        kind: rev.kind,
        audience: rev.audience,
        visibility: input.visibility ?? row.visibility,
        ...(input.title !== undefined
          ? { title: input.title }
          : row.title
            ? { title: `${row.title} (copy)` }
            : {}),
        ...(row.description ? { description: row.description } : {}),
        sha256: rev.sha256,
        dependencies: JSON.parse(rev.dependencies) as Ref[],
        publish: input.publish === true,
      },
      true,
      copiedPolicy,
    );
    this.audit?.(actor.account, 'duplicate', targetId, {
      source: `${sourceId}@${rev.revision}`,
      bytes: bytes.byteLength,
      restrictions: copiedPolicy.restrictions,
    });
    return this.detail(actor, targetId);
  }

  async list(actor: ContentActor, query: ContentListQuery = {}): Promise<ContentListResponse> {
    if (typeof query.kind === 'string' && !resourceKinds.includes(query.kind)) {
      throw badRequest('Invalid resource kind');
    }
    const includeDrafts = query.includeDrafts === true;
    const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
    const limit = Number.isInteger(query.limit) ? Math.max(1, Math.min(500, query.limit!)) : 200;
    const offset = Number.isInteger(query.offset) ? Math.max(0, query.offset!) : 0;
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
      if (row.audience === 'server' && !canSeeServerResource(row, actor, grants)) continue;
      if (query.kind && row.kind !== query.kind) continue;
      if (query.passive) {
        const revision = row.published_revision ?? draftRev;
        if (!revision) continue;
        try {
          this.passiveResource(row, revision);
        } catch {
          continue;
        }
      }
      if (query.namespace && row.namespace !== query.namespace) continue;
      if (query.owner) {
        const [kind, ...rest] = query.owner.includes(':')
          ? query.owner.split(':')
          : ['account', query.owner];
        if (row.owner_kind !== kind || row.owner_id !== rest.join(':').toLowerCase()) continue;
      }
      if (q) {
        const hay =
          `${row.id} ${row.title ?? ''} ${row.description ?? ''} ${row.kind} ${row.namespace}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      resources.push(resourceRowToSummary(row, includeDrafts ? draftRev : undefined));
    }
    resources.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return {
      realm: this.realm,
      namespace: this.personalNamespace(actor),
      quota: this.quotaFor(actor),
      resources: resources.slice(offset, offset + limit),
      total: resources.length,
    };
  }

  detail(actor: ContentActor, rawId: string): ContentResourceDetail {
    let id: ResourceId;
    try {
      id = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    const row = this.resourceRow(id);
    if (!row) throw notFound('Resource not found');
    const grants = this.grantRows(id);
    const canEdit = canEditResource(row, actor, grants);
    const readable = canReadPublished(row, actor, grants);
    const draftRev = canEdit ? this.draftRevisionFor(row) : undefined;
    if (!readable && !draftRev && !canEdit) throw forbidden();
    if (row.audience === 'server' && !canSeeServerResource(row, actor, grants)) {
      throw forbidden();
    }
    const revisions = this.revisionRows(id)
      .filter((rev) => canEdit || rev.state === 'published')
      .map((rev) => this.revisionSummary(rev));
    const operatorRestrictions = this.operatorRestrictionsFor(id);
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
      ...(operatorRestrictions.length ? { operatorRestrictions } : {}),
    };
  }

  readBlob(actor: ContentActor, rawId: string, revision?: string) {
    let id: ResourceId;
    try {
      id = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    const row = this.resourceRow(id);
    if (!row) throw notFound('Resource not found');
    const chosen = revision ?? row.published_revision ?? undefined;
    if (!chosen) throw conflict('Resource has no published revision', 'not_published');
    const rev = this.revisionRow(id, chosen);
    if (!rev) throw notFound('Unknown revision');
    const grants = this.grantRows(id);
    const canEdit = canEditResource(row, actor, grants);
    if (rev.state === 'draft') {
      if (!canEdit) throw forbidden();
    } else if (!canReadPublished(row, actor, grants)) {
      throw forbidden();
    }
    if (rev.audience === 'server' && !canSeeServerResource(row, actor, grants)) {
      throw forbidden();
    }
    const bytes = this.readStoredBlob(rev.sha256);
    return {
      bytes,
      revision: this.revisionSummary(rev),
    };
  }

  /** Evaluate current declared, inherited and operator export restrictions for one revision. */
  exportPolicy(actor: ContentActor, rawId: string, revision?: string): ExportPolicy {
    let id: ResourceId;
    try {
      id = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    const row = this.resourceRow(id);
    if (!row) throw notFound('Resource not found');
    const grants = this.grantRows(id);
    const canEdit = canEditResource(row, actor, grants);
    const chosen =
      revision ??
      row.published_revision ??
      (canEdit ? this.draftRevisionFor(row) : undefined);
    if (!chosen) throw conflict('Resource has no revision to evaluate', 'not_published');
    const rev = this.revisionRow(id, chosen);
    if (!rev) throw notFound('Unknown revision');
    if (rev.state === 'draft') {
      if (!canEdit) throw forbidden();
    } else if (!canReadPublished(row, actor, grants)) {
      throw forbidden();
    }
    if (row.audience === 'server' && !canSeeServerResource(row, actor, grants)) {
      throw forbidden();
    }
    return this.policyForRevision(rev);
  }

  /** Operator-imposed export restrictions apply to every revision of an existing resource. */
  setOperatorRestrictions(
    actor: ContentActor,
    rawId: string,
    restrictionsInput: unknown,
  ): ContentResourceDetail {
    if (!canManageContent(actor.access)) throw forbidden();
    let id: ResourceId;
    try {
      id = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    if (!this.resourceRow(id)) throw notFound('Resource not found');
    let restrictions: ResourceRestriction[];
    try {
      restrictions = [
        ...(parseResourceRestrictions(
          restrictionsInput ?? [],
          `operator restrictions for ${id}`,
        ) ?? []),
      ];
    } catch (error) {
      throw badRequest((error as Error).message);
    }
    const now = Date.now();
    if (restrictions.length) {
      this.db.run(
        `INSERT INTO content_operator_restrictions(realm, id, restrictions, updated_by, updated_at)
         VALUES (?,?,?,?,?)
         ON CONFLICT(realm, id) DO UPDATE SET
           restrictions=excluded.restrictions, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
        [this.realm, id, JSON.stringify(restrictions), actor.account.toLowerCase(), now],
      );
    } else {
      this.db.run('DELETE FROM content_operator_restrictions WHERE realm=? AND id=?', [
        this.realm,
        id,
      ]);
    }
    this.audit?.(actor.account, 'operator_restrictions', id, { restrictions });
    return this.detail(actor, id);
  }

  async catalog(
    actor: ContentActor,
    engineRevision?: string,
  ): Promise<ContentCatalogResponse> {
    const rows = this.db
      .query<ResourceRow, [string]>('SELECT * FROM content_resources WHERE realm=?')
      .all(this.realm);
    // Discovery uses current publication pointers; dependency resolution uses
    // exact immutable revisions. Both can be represented together because
    // catalogs allow multiple revisions of one logical ID.
    const current = new Map<ResourceId, Descriptor>();
    const exact = new Map<string, Descriptor>();
    for (const row of rows) {
      if (row.audience !== 'client') continue;
      const grants = this.grantRows(row.id);
      if (!canReadPublished(row, actor, grants)) continue;
      for (const rev of this.revisionRows(row.id)) {
        if (rev.state !== 'published') continue;
        const descriptor = this.descriptorForRevision(row, rev);
        exact.set(`${descriptor.id}@${descriptor.revision}`, descriptor);
        if (row.published_revision === rev.revision) current.set(row.id as ResourceId, descriptor);
      }
    }
    const chosen = new Map<string, Descriptor>();
    const visiting = new Set<string>();
    const include = (descriptor: Descriptor, forceCurrent: boolean): boolean => {
      const key = `${descriptor.id}@${descriptor.revision}`;
      if (chosen.has(key)) return true;
      if (visiting.has(key)) return false;
      visiting.add(key);
      for (const dependency of descriptor.dependencies) {
        if (dependency.id.startsWith('engine:')) {
          if (this.engineResources.length) {
            const bundled = this.engineResources.find(
              (entry) =>
                entry.id === dependency.id &&
                entry.audience === 'client' &&
                entry.revision === dependency.revision &&
                (!dependency.sha256 || entry.sha256 === dependency.sha256),
            );
            if (!bundled) {
              visiting.delete(key);
              return false;
            }
          }
          continue;
        }
        const target = exact.get(`${dependency.id}@${dependency.revision}`);
        if (
          !target ||
          (dependency.sha256 !== undefined && target.sha256 !== dependency.sha256) ||
          !include(target, false)
        ) {
          visiting.delete(key);
          return false;
        }
      }
      visiting.delete(key);
      chosen.set(key, descriptor);
      void forceCurrent;
      return true;
    };
    const currentKeys = new Set<string>();
    for (const descriptor of current.values()) {
      if (include(descriptor, true)) currentKeys.add(`${descriptor.id}@${descriptor.revision}`);
    }
    const ordered = [
      ...currentKeys,
      ...[...chosen.keys()].filter((key) => !currentKeys.has(key)),
    ].map((key) => chosen.get(key)!);
    const descriptors = ordered;
    if (descriptors.length > MAX_CATALOG_RESOURCES) {
      throw new GatewayError(
        409,
        'catalog_limit',
        `Gateway content catalog exceeds ${MAX_CATALOG_RESOURCES} resources`,
      );
    }
    const hasEngineDependency = descriptors.some((descriptor) =>
      descriptor.dependencies.some((dep) => dep.id.startsWith('engine:')),
    );
    if (hasEngineDependency && !engineRevision) {
      throw badRequest('Engine content revision is required for this catalog');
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
    let id: ResourceId;
    try {
      id = resourceId(rawId);
    } catch {
      throw badRequest('Invalid resource ID');
    }
    const row = this.resourceRow(id);
    if (!row) throw notFound('Resource not found');
    const isOwner = ownerMatches({ kind: row.owner_kind, id: row.owner_id }, actor);
    if (!isOwner && !canManageContent(actor.access)) throw forbidden();
    if (!canPublishAllKinds(actor.access))
      this.passiveResource(row, row.published_revision ?? this.draftRevisionFor(row));
    if (body.visibility !== undefined && !validVisibility(body.visibility)) {
      throw badRequest('Invalid visibility');
    }
    if (
      (body.visibility !== undefined || body.grants !== undefined) &&
      !canPublishContent(actor.access)
    ) {
      throw forbidden();
    }
    if (body.visibility !== undefined && body.visibility !== row.visibility && row.published_revision) {
      const published = this.revisionRow(row.id, row.published_revision);
      if (!published) throw conflict('Published revision unavailable');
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
      if (!Array.isArray(body.grants) || body.grants.length > 256) throw badRequest('Invalid grants');
      const seen = new Set<string>();
      try {
        grants = body.grants.map((raw) => {
          const subject = normalizeSubject(raw?.subjectKind, raw?.subjectId);
          if (raw.level !== 'read' && raw.level !== 'edit') throw badRequest('Invalid grant level');
          const key = `${subject.kind}:${subject.id}`;
          if (seen.has(key)) throw badRequest('Duplicate grant subject');
          seen.add(key);
          return { subjectKind: subject.kind, subjectId: subject.id, level: raw.level };
        });
      } catch (error) {
        if (error instanceof GatewayError) throw error;
        throw badRequest((error as Error).message);
      }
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
      if (
        row.audience === 'server' &&
        (row.kind === 'library' || row.kind === 'prefab')
      ) {
        const projectionId = clientDerivedId(row.id);
        if (this.resourceRow(projectionId)) {
          this.db.run(
            'UPDATE content_resources SET visibility=?, updated_at=? WHERE realm=? AND id=?',
            [visibility, now, this.realm, projectionId],
          );
        }
      }
    }).immediate();
    this.audit?.(actor.account, 'access', id, { visibility, grants: grants?.length ?? undefined });
    return this.detail(actor, id);
  }
}
