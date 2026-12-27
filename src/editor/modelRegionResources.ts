import {
  validateModelRegionSet,
  validateModelRepresentation,
  type ModelRegion,
  type ModelRepresentation,
} from '../engine/representation';
import type { Session } from '../engine/session';
import {
  executePublicationPlan,
  planRepresentationPublication,
} from '../resources/authoringPublish';
import { parseRepresentationPayload } from '../resources/authoringSchemas';
import {
  reference,
  resolveResourceId,
  resourceId,
  type Descriptor,
  type Ref,
  type ResourceId,
  type ResourceRestriction,
} from '../resources/catalog';
import type { ContentVisibility } from '../../Server/packages/shared/content';

export type ResourceSaveOptions = {
  title?: string;
  description?: string;
  visibility?: ContentVisibility;
  restrictions?: ResourceRestriction[];
  publish?: boolean;
  /** Optional exact gateway path. A new resource is created when omitted. */
  path?: string;
};

export async function loadModelRegions(s: Session, id: string, base: string): Promise<ModelRegion[]> {
  const descriptor = s.resources.describe(id);
  if (descriptor.kind !== 'model-regions') throw Error('The selected resource is not a model region set.');
  const set = validateModelRegionSet(JSON.parse(await (await s.resources.read(descriptor)).text()));
  const actual = s.resources.describe(base);
  const baseId = resolveResourceId(set.base);
  const expected = descriptor.dependencies.find((dependency) => dependency.id === baseId) ??
    (baseId.startsWith('engine:') ? s.resources.describe(baseId) : undefined);
  if (!expected || actual.id !== expected.id || actual.revision !== expected.revision ||
      (expected.sha256 !== undefined && actual.sha256 !== expected.sha256)) {
    throw Error('This region set was authored for a different base model revision.');
  }
  return set.regions;
}

/** Save as a new immutable resource so editing a shared set never changes other representations. */
export async function saveModelRegions(
  s: Session,
  base: string,
  regions: ModelRegion[],
  options: ResourceSaveOptions = {},
): Promise<string> {
  const baseDescriptor = s.resources.describe(base);
  const set = validateModelRegionSet({ base: baseDescriptor.id, regions });
  const gateway = s.gatewayContent;
  if (!gateway) {
    return s.upsertModelRegions(
      base,
      set.regions,
      undefined,
      options.restrictions !== undefined ? { restrictions: options.restrictions } : undefined,
    );
  }
  const visibility = options.visibility ?? 'private';
  const publish = options.publish === true;
  if (!gateway.canAuthor() || (publish && !gateway.canPublish())) {
    throw Error(
      publish
        ? 'Publishing model regions requires content authoring and publishing permission.'
        : 'Saving model region drafts requires content authoring permission.',
    );
  }
  if (!gateway.namespace) await gateway.list({ limit: 1 });
  const name = base.split('/').pop()!.split(':').pop()!.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48) || 'model';
  const id = resourceId(`${gateway.namespace}:model-regions/${name}-${crypto.randomUUID()}`);
  const blob = new Blob([JSON.stringify(set)], { type: 'application/json' });
  const uploaded = await gateway.uploadBlob(blob);
  const detail = await gateway.commit({
    id,
    kind: 'model-regions',
    audience: 'client',
    visibility,
    title: options.title ?? `Regions for ${base}`,
    ...(options.description ? { description: options.description } : {}),
    ...(options.restrictions !== undefined ? { restrictions: options.restrictions } : {}),
    sha256: uploaded.sha256,
    dependencies: [reference(baseDescriptor)],
    publish,
  }, publish);
  const revision = detail.revisions.find((entry) =>
    entry.revision === (publish ? detail.publishedRevision : detail.draftRevision),
  ) ?? detail.revisions[detail.revisions.length - 1];
  if (!revision) throw Error('Gateway did not return the model region set revision.');
  if (publish) {
    await s.ensureAuthoringResource({
      id: revision.id,
      revision: revision.revision,
      sha256: revision.sha256,
      size: revision.size,
      kind: 'model-regions',
      audience: revision.audience,
      dependencies: revision.dependencies,
      restrictions: revision.restrictions,
      ...(revision.restrictionProvenance
        ? { restrictionProvenance: revision.restrictionProvenance }
        : {}),
    });
    await gateway.refreshCatalog().catch(() => undefined);
  }
  return id;
}

export async function loadRepresentation(
  s: Session,
  input: Ref | ResourceId | string,
): Promise<ModelRepresentation> {
  const descriptor = s.resources.describe(input);
  if (descriptor.kind !== 'representation') {
    throw Error(`${descriptor.id} is a ${descriptor.kind}, not a representation resource.`);
  }
  const value = validateModelRepresentation(
    parseRepresentationPayload(await (await s.resources.read(descriptor)).text(), descriptor.id),
    descriptor.id,
  );
  if (!value) throw Error('Representation resource cannot be null.');
  return value;
}

export type SavedRepresentation = {
  id: ResourceId;
  revision: string;
  sha256?: string;
  descriptor: Descriptor;
  published: boolean;
};

export async function saveRepresentation(
  s: Session,
  value: ModelRepresentation,
  options: ResourceSaveOptions = {},
): Promise<SavedRepresentation> {
  const normalized = validateModelRepresentation(value);
  if (!normalized?.base) throw Error('Representation base model is required.');
  const gateway = s.gatewayContent;
  if (!gateway) {
    const id = resourceId(
      await s.upsertRepresentation(
        normalized,
        options.title,
        undefined,
        options.restrictions !== undefined ? { restrictions: options.restrictions } : undefined,
      ),
    );
    const descriptor = s.resources.describe(id);
    return {
      id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      descriptor,
      published: false,
    };
  }
  const visibility = options.visibility ?? 'private';
  const publish = options.publish === true;
  if (!gateway.canAuthor() || (publish && !gateway.canPublish())) {
    throw Error(
      publish
        ? 'Publishing a representation requires content authoring and publishing permission.'
        : 'Saving a representation draft requires content authoring permission.',
    );
  }
  const slug = (options.title ?? 'representation')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'representation';
  const path =
    options.path ??
    `representations/${slug}-${crypto.randomUUID().slice(0, 8)}.json`;
  const plan = await planRepresentationPublication(
    gateway,
    {
      ...normalized,
      base: normalized.base,
      ...(options.title ? { title: options.title } : {}),
      ...(options.description ? { description: options.description } : {}),
      visibility,
      ...(options.restrictions !== undefined ? { restrictions: options.restrictions } : {}),
      publish,
      path,
    },
    s.zone,
  );
  const { root } = await executePublicationPlan(gateway, plan, publish);
  const revision = root.revisions.find((entry) =>
    entry.revision === (publish ? root.publishedRevision : root.draftRevision),
  ) ?? root.revisions[root.revisions.length - 1];
  if (!revision) throw Error('Gateway did not return the representation revision.');
  const descriptor: Descriptor = {
    id: revision.id,
    revision: revision.revision,
    ...(revision.sha256 ? { sha256: revision.sha256 } : {}),
    size: revision.size,
    kind: revision.kind,
    audience: revision.audience,
    dependencies: revision.dependencies,
    ...(revision.capabilities ? { capabilities: revision.capabilities } : {}),
    ...(revision.restrictions?.length ? { restrictions: revision.restrictions } : {}),
    ...(revision.restrictionProvenance?.length
      ? { restrictionProvenance: revision.restrictionProvenance }
      : {}),
  };
  if (publish) {
    await s.ensureAuthoringResource(descriptor);
    await gateway.refreshCatalog().catch(() => undefined);
  }
  return {
    id: root.id,
    revision: revision.revision,
    ...(revision.sha256 ? { sha256: revision.sha256 } : {}),
    descriptor,
    published: publish,
  };
}
