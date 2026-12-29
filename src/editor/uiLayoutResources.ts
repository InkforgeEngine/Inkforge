import type { ContentVisibility } from '../../Server/packages/shared/content';
import type { Session } from '../engine/session';
import {
  reference,
  resolveResourceId,
  resourceId,
  type Ref,
  type ResourceRestriction,
} from '../resources/catalog';
import { extractUiDocumentDependencies } from '../ui/declarative/compiler';

export const DEFAULT_UI_HUD_YAML = `format: 1
mode: hud
anchor: viewport-top
passive: true
title: Match HUD
panel:
  type: panel
  props:
    padding: 10
    gap: 8
  children:
    - type: row
      props:
        gap: 10
        align: center
      children:
        - type: badge
          props:
            text:
              bind: phase
            variant: gold
        - type: timer
          props:
            label: Time
            endsAtMs:
              bind: endsAtMs
            warnAtSec: 10
    - type: progress
      props:
        label: Progress
        value:
          bind: current
        max:
          bind: total
        variant: accent
`;

export const DEFAULT_UI_MODAL_YAML = `format: 1
mode: modal
dismissible: true
title: Interactive Panel
actions:
  - id: primary
    payload: {}
  - id: close
    payload: {}
panel:
  type: window
  props:
    title: Interactive Panel
    width: 380
  children:
    - type: text
      props:
        text:
          bind: message
    - type: progress
      props:
        label: Charge
        value:
          bind: charge
        max: 100
        warnAt: 80
    - type: row
      props:
        gap: 8
      children:
        - type: button
          props:
            label: Activate
            variant: primary
            action: primary
        - type: button
          props:
            label: Close
            variant: ghost
            action: close
`;

export type UiLayoutSaveOptions = {
  title?: string;
  description?: string;
  visibility?: ContentVisibility;
  restrictions?: ResourceRestriction[];
  publish?: boolean;
  existingId?: string;
};

export async function loadUiLayoutResource(s: Session, id: string): Promise<string> {
  try {
    const descriptor = s.resources.describe(id);
    if (descriptor.kind !== 'ui') {
      throw Error('The selected resource is not a UI layout.');
    }
    const text = await (await s.resources.read(descriptor)).text();
    extractUiDocumentDependencies(text, descriptor.id);
    return text;
  } catch (err) {
    if (!s.gatewayContent || id.startsWith('project:')) throw err;
    const detail = await s.gatewayContent.detail(id);
    if (detail.kind !== 'ui') {
      throw Error('The selected resource is not a UI layout.');
    }
    const rev =
      detail.revisions.find((r) => r.revision === (detail.publishedRevision ?? detail.draftRevision)) ??
      detail.revisions[detail.revisions.length - 1];
    if (!rev) throw Error(`UI resource "${id}" has no readable revision.`);
    const blob = await s.gatewayContent.fetchBlob(id, rev.revision);
    const text = await blob.text();
    extractUiDocumentDependencies(text, id);
    return text;
  }
}

export async function loadUiLayoutMetadata(
  s: Session,
  id: string,
): Promise<{
  title?: string;
  visibility?: ContentVisibility;
  allowExport?: boolean;
}> {
  if (id.startsWith('project:')) {
    const rec = s.zone.uiResources?.find((r) => r.id === id);
    return {
      title: rec?.title,
      allowExport: !rec?.restrictions?.includes('export'),
    };
  }
  if (s.gatewayContent) {
    try {
      const detail = await s.gatewayContent.detail(id);
      const rev =
        detail.revisions.find((r) => r.revision === (detail.publishedRevision ?? detail.draftRevision)) ??
        detail.revisions[detail.revisions.length - 1];
      return {
        title: detail.title,
        visibility: detail.visibility,
        allowExport: !rev?.restrictions?.includes('export'),
      };
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Save a declarative UI resource either locally (`project:ui/*`) or to the
 * connected gateway (draft or published immutable revision).
 */
export async function saveUiLayoutResource(
  s: Session,
  yamlText: string,
  options: UiLayoutSaveOptions = {},
): Promise<{ id: string; revision: string; published: boolean }> {
  const parsed = extractUiDocumentDependencies(yamlText);
  const gateway = s.gatewayContent;
  if (!gateway) {
    const id = await s.upsertUiResource(
      yamlText,
      options.title ?? parsed.meta.title ?? 'UI layout',
      options.existingId?.startsWith('project:ui/') ? options.existingId : undefined,
      options.restrictions !== undefined ? { restrictions: options.restrictions } : undefined,
    );
    const desc = s.resources.describe(id);
    return { id, revision: desc.revision, published: true };
  }

  const visibility = options.visibility ?? 'private';
  const publish = options.publish === true;
  if (!gateway.canAuthor() || (publish && !gateway.canPublish())) {
    throw Error(
      publish
        ? 'Publishing UI layouts requires content authoring and publishing permission.'
        : 'Saving UI layout drafts requires content authoring permission.',
    );
  }
  if (!gateway.namespace) await gateway.list({ limit: 1 });
  const slug =
    (options.title ?? parsed.meta.title ?? 'layout')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'layout';
  const id =
    options.existingId &&
    !options.existingId.startsWith('project:') &&
    options.existingId.startsWith(`${gateway.namespace}:`)
      ? resourceId(options.existingId)
      : resourceId(`${gateway.namespace}:ui/${slug}-${crypto.randomUUID().slice(0, 8)}.yaml`);

  const dependencies: Ref[] = [];
  const seen = new Set<string>();
  for (const depRaw of [...parsed.textures, ...parsed.imports]) {
    const depId = resolveResourceId(depRaw);
    if (depId.startsWith('engine:') || seen.has(depId)) continue;
    seen.add(depId);
    let descriptor;
    try {
      descriptor = s.resources.describe(depId);
    } catch {
      descriptor = gateway.catalog?.resources.find((entry) => entry.id === depId);
      if (!descriptor) {
        await gateway.refreshCatalog().catch(() => undefined);
        descriptor = gateway.catalog?.resources.find((entry) => entry.id === depId);
      }
      if (!descriptor) {
        throw Error(`Dependency resource "${depId}" is unavailable in local or gateway catalogs.`);
      }
    }
    dependencies.push(reference(descriptor));
  }

  const blob = new Blob([yamlText], { type: 'text/yaml' });
  const uploaded = await gateway.uploadBlob(blob);
  const detail = await gateway.commit(
    {
      id,
      kind: 'ui',
      audience: 'client',
      visibility,
      title: options.title ?? parsed.meta.title ?? `UI layout (${slug})`,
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
  if (!revision) throw Error('Gateway did not return the UI layout revision.');
  if (publish) {
    await s.ensureAuthoringResource({
      id: revision.id,
      revision: revision.revision,
      sha256: revision.sha256,
      size: revision.size,
      kind: 'ui',
      audience: revision.audience,
      dependencies: revision.dependencies,
      restrictions: revision.restrictions,
      ...(revision.restrictionProvenance
        ? { restrictionProvenance: revision.restrictionProvenance }
        : {}),
    });
    await gateway.refreshCatalog().catch(() => undefined);
  }
  return { id, revision: revision.revision, published: publish };
}
