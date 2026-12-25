import type {
  Audience,
  Catalog,
  Kind,
  Ref,
  ResourceCapabilities,
  ResourceId,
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
  /** Publish immediately when true; otherwise create/update a draft revision. */
  publish?: boolean;
};

export type ContentPublishRequest = { revision?: string };
export type ContentAccessRequest = { visibility?: ContentVisibility; grants?: ContentGrant[] };

export type ContentListQuery = {
  kind?: Kind;
  namespace?: string;
  q?: string;
  owner?: string;
  includeDrafts?: boolean;
  limit?: number;
};

export type ContentQuota = { usedBytes: number; limitBytes: number };

export type ContentListResponse = {
  realm: string;
  namespace: string;
  quota: ContentQuota;
  resources: ContentResourceSummary[];
};

export type ContentCatalogResponse = {
  realm: string;
  namespace: string;
  quota: ContentQuota;
  catalog: Catalog;
  resources: number;
};
