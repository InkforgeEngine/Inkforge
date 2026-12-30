import {
  validateRigCalibration,
  type RigCalibration,
} from '../engine/animation/calibration';
import type { Session } from '../engine/session';
import {
  resourceId,
  type ResourceRestriction,
} from '../resources/catalog';
import type { ContentVisibility } from '../../Server/packages/shared/content';

export type RigCalibrationSaveOptions = {
  title?: string;
  description?: string;
  visibility?: ContentVisibility;
  restrictions?: ResourceRestriction[];
  publish?: boolean;
  existingId?: string;
};

export async function loadRigCalibrationResource(
  s: Session,
  id: string,
): Promise<RigCalibration> {
  const descriptor = s.resources.describe(id);
  if (descriptor.kind !== 'rig-calibration') {
    throw Error('The selected resource is not a rig calibration.');
  }
  return validateRigCalibration(
    JSON.parse(await (await s.resources.read(descriptor)).text()),
    descriptor.id,
  );
}

/**
 * Save a standalone reusable rig calibration either locally
 * (portable `project:rig-calibrations/*`) or to the connected gateway.
 */
export async function saveRigCalibrationResource(
  s: Session,
  calibration: RigCalibration,
  options: RigCalibrationSaveOptions = {},
): Promise<string> {
  const validated = validateRigCalibration(calibration);
  const gateway = s.gatewayContent;
  if (!gateway) {
    return s.upsertRigCalibration(
      validated,
      options.title ?? validated.name ?? 'Rig calibration',
      options.existingId?.startsWith('project:rig-calibrations/')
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
        ? 'Publishing rig calibrations requires content authoring and publishing permission.'
        : 'Saving rig calibration drafts requires content authoring permission.',
    );
  }
  if (!gateway.namespace) await gateway.list({ limit: 1 });
  const slug =
    (options.title ?? validated.name ?? 'rig')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'rig';
  const id =
    options.existingId &&
    !options.existingId.startsWith('project:') &&
    options.existingId.startsWith(`${gateway.namespace}:`)
      ? resourceId(options.existingId)
      : resourceId(
          `${gateway.namespace}:rig-calibrations/${slug}-${crypto.randomUUID().slice(0, 8)}.json`,
        );
  const blob = new Blob([JSON.stringify(validated, null, 2)], { type: 'application/json' });
  const uploaded = await gateway.uploadBlob(blob);
  const detail = await gateway.commit(
    {
      id,
      kind: 'rig-calibration',
      audience: 'client',
      visibility,
      title: options.title ?? validated.name ?? `Rig calibration (${slug})`,
      ...(options.description ? { description: options.description } : {}),
      ...(options.restrictions !== undefined ? { restrictions: options.restrictions } : {}),
      sha256: uploaded.sha256,
      dependencies: [],
      publish,
    },
    publish,
  );
  const revision =
    detail.revisions.find(
      (entry) => entry.revision === (publish ? detail.publishedRevision : detail.draftRevision),
    ) ?? detail.revisions[detail.revisions.length - 1];
  if (!revision) throw Error('Gateway did not return the rig calibration revision.');
  if (publish) {
    await s.ensureAuthoringResource({
      id: revision.id,
      revision: revision.revision,
      sha256: revision.sha256,
      size: revision.size,
      kind: 'rig-calibration',
      audience: 'client',
      dependencies: [],
    });
  }
  return revision.id;
}
