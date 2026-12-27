import type {
  Audience,
  Catalog,
  Descriptor,
  ExportPolicyBlocker,
  Kind,
  Ref,
  ResourceCapabilities,
  ResourceId,
  ResourceRestriction,
  ResourceRestrictionProvenance,
} from '../../../src/resources/catalog';

export type ContentVisibility = 'public' | 'restricted' | 'private';
export type ContentOwnerKind = 'account' | 'collective' | 'operator';
export type ContentOwner = { kind: ContentOwnerKind; id: string };
export type ContentGrantLevel = 'read' | 'edit';
export type ContentGrantSubjectKind = 'account' | 'collective';
export type ContentGrant = {
  subjectKind: ContentGrantSubjectKind;
  subjectId: string;
  level: ContentGrantLevel;
};
export type ContentRevisionState = 'draft' | 'published';

export type ContentRevisionSummary = {
  id: ResourceId;
  revision: string;
  sha256: string;
  size: number;
  kind: Kind;
  audience: Audience;
  dependencies: Ref[];
  capabilities?: ResourceCapabilities;
  /** Declared restrictions stored on this immutable revision. */
  restrictions: ResourceRestriction[];
  restrictionProvenance?: ResourceRestrictionProvenance[];
  /** Declared + inherited dependency + current operator policy restrictions. */
  effectiveRestrictions: ResourceRestriction[];
  restrictionBlockers: ExportPolicyBlocker[];
  title?: string;
  description?: string;
  state: ContentRevisionState;
  createdBy: string;
  createdAt: number;
  publishedAt?: number;
};

export type ContentResourceSummary = {
  id: ResourceId;
  namespace: string;
  kind: Kind;
  audience: Audience;
  owner: ContentOwner;
  visibility: ContentVisibility;
  title?: string;
  description?: string;
  publishedRevision?: string;
  draftRevision?: string;
  createdAt: number;
  updatedAt: number;
};

export type ContentResourceDetail = ContentResourceSummary & {
  revisions: ContentRevisionSummary[];
  grants?: ContentGrant[];
  usageBytes?: number;
  /** Current operator-mandated restrictions applied to all revisions of this ID. */
  operatorRestrictions?: ResourceRestriction[];
};

export type ContentCommitRequest = {
  /** Existing or explicit namespaced resource ID. When omitted, namespace + path are allocated. */
  id?: string;
  namespace?: string;
  path?: string;
  kind: Kind;
  audience: Audience;
  visibility?: ContentVisibility;
  title?: string;
  description?: string;
  sha256: string;
  dependencies?: Ref[];
  /** Creator-declared restrictions for this revision. Omit to preserve existing declarations. */
  restrictions?: ResourceRestriction[];
  /** Publish immediately when true; otherwise create/update a draft revision. */
  publish?: boolean;
};

export type ContentPublishRequest = { revision?: string };
export type ContentAccessRequest = { visibility?: ContentVisibility; grants?: ContentGrant[] };
export type ContentOperatorRestrictionsRequest = { restrictions?: ResourceRestriction[] };
export type ContentExportPolicyRequest = { revision?: string };

export type ContentDuplicateRequest = {
  /** Source revision; defaults to published, or draft when explicitly requested by an editor. */
  revision?: string;
  /** Optional destination path in the actor's personal namespace or explicit namespace. */
  namespace?: string;
  path?: string;
  title?: string;
  visibility?: ContentVisibility;
  /** Publish the duplicated root immediately when authorized; dependencies remain existing refs. */
  publish?: boolean;
};

export type ContentListQuery = {
  passive?: boolean;
  kind?: Kind;
  namespace?: string;
  q?: string;
  owner?: string;
  includeDrafts?: boolean;
  limit?: number;
  offset?: number;
};

export type ContentQuota = { pendingBytes?: number; usedBytes: number; limitBytes: number };

export type ContentListResponse = {
  realm: string;
  namespace: string;
  quota: ContentQuota;
  resources: ContentResourceSummary[];
  /** Total matching resources before offset/limit pagination. */
  total: number;
};

export type ContentCatalogResponse = {
  realm: string;
  namespace: string;
  quota: ContentQuota;
  catalog: Catalog;
  resources: number;
};

/** Immutable authored environment revision with exact resource closures. */
export type EnvironmentManifest = {
  format: 1;
  worldId: string;
  /** Published authored document digest. */
  revision: string;
  documentSha256: string;
  documentSize: number;
  /** Declared server-side roots (libraries, prefabs, scripts, models, etc.). */
  serverRoots: Ref[];
  /** Client-safe roots; library/prefab projections replace raw mixed-audience resources. */
  clientRoots: Ref[];
  /** Server root to derived client projection mapping, when a visible form is derived. */
  clientProjections?: { source: Ref; target: Ref }[];
  /** Exact transitive server closure descriptors (includes client resources needed by server). */
  server: Descriptor[];
  /** Exact client-visible closure descriptors. Never contains server-audience resources. */
  client: Descriptor[];
  /** Engine content dependencies encountered in closures. */
  engineDependencies: Ref[];
  metrics: {
    resourceCount: number;
    clientResourceCount: number;
    totalBytes: number;
    clientBytes: number;
    /** Distinct immutable revisions resolved (including revisions sharing a logical ID). */
    revisionCount: number;
  };
};

export type EnvironmentSummary = {
  id: string;
  publishedRevision?: string;
  activeRevision?: string;
  updatedAt: number;
  revisions: number;
  permissionState?: string;
};

export type NodeWorldSummary = {
  id: string;
  publishedRevision: string;
  activeRevision?: string;
  revisionCount: number;
};

export type NodeWorldBundle = {
  worldId: string;
  revision: string;
  documentSha256: string;
  documentSize: number;
  manifest: EnvironmentManifest;
};

/** Client runtime view of an admitted environment: client closure only. */
export type RuntimeEnvironmentResponse = {
  worldId: string;
  revision: string;
  documentSha256: string;
  documentSize: number;
  /** Digest/size of the deterministic client-safe environment document. */
  clientDocumentSha256: string;
  clientDocumentSize: number;
  manifest: Pick<
    EnvironmentManifest,
    | 'format'
    | 'worldId'
    | 'revision'
    | 'documentSha256'
    | 'documentSize'
    | 'clientRoots'
    | 'client'
    | 'engineDependencies'
    | 'metrics'
  > & {
    clientProjections?: { source: Ref; target: Ref }[];
  };
};
