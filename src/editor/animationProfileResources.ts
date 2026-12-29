import {
  validateAnimationProfile,
  type AnimationProfile,
} from '../engine/animation/profile';
import type { Session } from '../engine/session';
import {
  reference,
  resolveResourceId,
  resourceId,
  type Ref,
  type ResourceRestriction,
} from '../resources/catalog';
import type { ContentVisibility } from '../../Server/packages/shared/content';

export type AnimationProfileSaveOptions = {
  title?: string;
  description?: string;
  visibility?: ContentVisibility;
  restrictions?: ResourceRestriction[];
  publish?: boolean;
  existingId?: string;
};

export async function loadAnimationProfileResource(
  s: Session,
  id: string,
): Promise<AnimationProfile> {
  const descriptor = s.resources.describe(id);
  if (descriptor.kind !== 'animation-profile') {
    throw Error('The selected resource is not an animation profile.');
  }
  return validateAnimationProfile(
    JSON.parse(await (await s.resources.read(descriptor)).text()),
    descriptor.id,
  );
}

/**
 * Save an animation profile either locally (portable `project:animation-profiles/*`)
 * or to the connected gateway (draft or published immutable revision).
 */
export async function saveAnimationProfileResource(
  s: Session,
  profile: AnimationProfile,
  options: AnimationProfileSaveOptions = {},
): Promise<string> {
  const validated = validateAnimationProfile(profile);
  const gateway = s.gatewayContent;
  if (!gateway) {
    return s.upsertAnimationProfile(
      validated,
      options.title ?? 'Animation profile',
      options.existingId?.startsWith('project:animation-profiles/')
        ? options.existingId
        : undefined,
      options.restrictions !== undefined ? { restrictions: options.restrictions } : undefined,
    );
  }
  const visibility = options.visibility ?? 'private';
  const publish = options.publish === true;
  if (!gateway.canAuthor() || (publish && !gateway.canPublish())) {
    throw Error(
      publish
        ? 'Publishing animation profiles requires content authoring and publishing permission.'
        : 'Saving animation profile drafts requires content authoring permission.',
    );
  }
  if (!gateway.namespace) await gateway.list({ limit: 1 });
  const slug =
    (options.title ?? 'profile')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'profile';
  const id =
    options.existingId &&
    !options.existingId.startsWith('project:') &&
    options.existingId.startsWith(`${gateway.namespace}:`)
      ? resourceId(options.existingId)
      : resourceId(
          `${gateway.namespace}:animation-profiles/${slug}-${crypto.randomUUID().slice(0, 8)}.json`,
        );
  const dependencies: Ref[] = [];
  const seen = new Set<string>();
  for (const clip of validated.clips) {
    if (!clip.bank) continue;
    const bankId = resolveResourceId(clip.bank);
    if (seen.has(bankId)) continue;
    seen.add(bankId);
    const descriptor = s.resources.describe(bankId);
    dependencies.push(reference(descriptor));
  }
  const blob = new Blob([JSON.stringify(validated, null, 2)], { type: 'application/json' });
  const uploaded = await gateway.uploadBlob(blob);
  const detail = await gateway.commit(
    {
      id,
      kind: 'animation-profile',
      audience: 'client',
      visibility,
      title: options.title ?? `Animation profile (${slug})`,
      ...(options.description ? { description: options.description } : {}),
      ...(options.restrictions !== undefined ? { restrictions: options.restrictions } : {}),
      sha256: uploaded.sha256,
      dependencies,
      publish,
    },
    publish,
  );
  const revision =
    detail.revisions.find(
      (entry) => entry.revision === (publish ? detail.publishedRevision : detail.draftRevision),
    ) ?? detail.revisions[detail.revisions.length - 1];
  if (!revision) throw Error('Gateway did not return the animation profile revision.');
  if (publish) {
    await s.ensureAuthoringResource({
      id: revision.id,
      revision: revision.revision,
      sha256: revision.sha256,
      size: revision.size,
      kind: 'animation-profile',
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
