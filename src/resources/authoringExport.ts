import {
  collection,
  reference,
  resourceId,
  sha256,
  validateCatalog,
  type Descriptor,
  type Ref,
  type ResourceId,
} from './catalog';
import type { GatewayContentSession } from './gatewayContent';
import { writePack } from './zip';
import { ResourceExportBlockedError } from './restrictions';

export type PortableExportResult = {
  blob: Blob;
  fileName: string;
  included: ResourceId[];
  engine: ResourceId[];
  external: ResourceId[];
};

/**
 * Build a portable client pack for one authorized published resource closure.
 * Server-private or unauthorized resources fail explicitly instead of silently
 * producing an incomplete project.
 */
export async function exportPortableResourcePack(
  gateway: GatewayContentSession,
  rootId: string,
  revision?: string,
): Promise<PortableExportResult> {
  if (!gateway.catalog) await gateway.refreshCatalog();
  let rootRevision = revision;
  if (!rootRevision) {
    const current = gateway.catalog?.resources.find((entry) => entry.id === rootId);
    if (current) rootRevision = current.revision;
    else {
      const detail = await gateway.detail(rootId);
      rootRevision = detail.publishedRevision;
      if (!rootRevision) throw Error(`Resource ${rootId} has no published revision`);
    }
  }
  const policy = await gateway.exportPolicy(rootId, rootRevision);
  if (!policy.allowed) {
    throw new ResourceExportBlockedError(
      reference({ id: resourceId(rootId), revision: rootRevision }),
      policy,
    );
  }
  const descriptors = new Map<string, Descriptor>();
  const engine = new Map<string, Ref>();
  const visiting = new Set<string>();
  const visit = async (ref: Ref, known?: Descriptor): Promise<void> => {
    if (ref.id.startsWith('engine:')) {
      engine.set(`${ref.id}@${ref.revision}`, reference(ref));
      return;
    }
    const key = `${ref.id}@${ref.revision}`;
    if (descriptors.has(key)) return;
    if (visiting.has(key)) throw Error(`Cyclic dependency while exporting ${ref.id}@${ref.revision}`);
    visiting.add(key);
    let descriptor = known;
    if (!descriptor) {
      const catalogMatch = gateway.catalog?.resources.find(
        (entry) => entry.id === ref.id && entry.revision === ref.revision,
      );
      if (catalogMatch) descriptor = catalogMatch;
      else {
        const detail = await gateway.detail(ref.id);
        const rev = detail.revisions.find((entry) => entry.revision === ref.revision);
        if (!rev) throw Error(`Resource ${ref.id}@${ref.revision} is unavailable for export`);
        descriptor = {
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
        };
      }
    }
    if (descriptor.audience !== 'client') {
      throw Error(
        `Resource ${descriptor.id}@${descriptor.revision} is server-private and cannot be exported in a client pack`,
      );
    }
    if (descriptor.kind === 'zone') {
      throw Error(`Zone ${descriptor.id} is an environment document, not a portable asset`);
    }
    if (!descriptor.sha256 || descriptor.size === undefined) {
      throw Error(`Resource ${descriptor.id}@${descriptor.revision} has no verified published bytes`);
    }
    try {
      for (const dependency of descriptor.dependencies) {
        await visit(dependency);
      }
      descriptors.set(key, descriptor);
    } finally {
      visiting.delete(key);
    }
  };
  if (!revision) {
    const current = gateway.catalog?.resources.find((entry) => entry.id === rootId);
    if (current) {
      await visit(reference(current), current);
    } else {
      const detail = await gateway.detail(rootId);
      const rev = detail.revisions.find((entry) => entry.revision === detail.publishedRevision);
      if (!rev) throw Error(`Resource ${rootId} has no published revision`);
      await visit(reference({
        id: rev.id,
        revision: rev.revision,
        sha256: rev.sha256,
      }));
    }
  } else {
    await visit(reference({ id: rootId as ResourceId, revision }));
  }
  const list = [...descriptors.values()].sort((a, b) => a.id.localeCompare(b.id));
  const requires: Ref[] = [];
  for (const ref of engine.values()) {
    if (ref.id === 'engine:content') {
      const installed = gateway.catalog?.requires.find((entry) => entry.id === 'engine:content');
      if (installed) requires.push(reference(installed));
    }
  }
  const catalog = validateCatalog({
    format: 1,
    id: resourceId('export:portable'),
    revision: '1',
    requires,
    resources: list,
  });
  const source = collection(catalog, async (descriptor) => {
    const blob = await gateway.fetchBlob(descriptor.id, descriptor.revision);
    if (
      descriptor.sha256 &&
      (blob.size !== descriptor.size || (await sha256(blob)) !== descriptor.sha256)
    ) {
      throw Error(`Export bytes failed verification for ${descriptor.id}@${descriptor.revision}`);
    }
    return blob;
  });
  const blob = await writePack(source);
  const leaf = rootId.includes(':') ? rootId.slice(rootId.indexOf(':') + 1) : rootId;
  const fileName =
    leaf
      .replace(/[\\/]+/g, '-')
      .replace(/[^A-Za-z0-9_.-]+/g, '_')
      .replace(/\.(gltf|glb|ya?ml|lua|json)$/i, '') || 'inkforge-pack';
  return {
    blob,
    fileName: `${fileName}.pack.zip`,
    included: list.map((entry) => entry.id),
    engine: [...engine.values()].map((entry) => entry.id),
    external: [],
  };
}
