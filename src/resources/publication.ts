import { decode } from '../engine/world';
import { clientZone, importContent, loadPublishedZone, type Content } from './project';
import {
  collection,
  validateCatalog,
  sha256,
  type Ref,
  type Draft,
  type Collection,
  type ResourceId,
} from './catalog';
import { Resources } from './resolver';
/** Snapshot bytes independently of subsequent edits, even for a file-backed Blob. */
export async function publish(
  identity: Ref,
  drafts: readonly Draft[],
  requires: readonly Ref[] = [],
): Promise<Collection> {
  const bytes = new Map<ResourceId, Blob>();
  const resources = await Promise.all(
    drafts.map(async (draft) => {
      const { data, ...descriptor } = draft;
      let copy = new Blob([await data.arrayBuffer()]);
      if (descriptor.kind === 'zone' && descriptor.audience === 'client') {
        copy = clientZone(await decode(copy));
      }
      bytes.set(descriptor.id, copy);
      return { ...descriptor, sha256: await sha256(copy), size: copy.size };
    }),
  );
  const catalog = validateCatalog({ ...identity, format: 1, requires, resources });
  return collection(catalog, async (d) => bytes.get(d.id)!);
}
/** Storage must atomically reject overwriting any existing ID and revision. */
export interface RevisionStore {
  save(snapshot: Collection): Promise<void>;
  open(identity: Ref): Promise<Collection>;
}

/** Stage an immutable snapshot and validate its content before making it visible.
 * Hosts supply already admitted dependencies in dependency order and enforce
 * namespace rights, upload limits and script review outside the resolver.
 */
export async function stageRevision(source: Collection, dependencies: readonly Collection[] = []) {
  const catalog = validateCatalog(source.catalog);
  const registry = new Resources('server');
  for (const dependency of dependencies) registry.mount(dependency);
  const payloads = new Map<ResourceId, Blob>();
  const snapshot = collection(catalog, async (d) => payloads.get(d.id)!);
  const entries = registry.mount(snapshot);
  for (const d of entries) {
    const data = await source.read(d);
    if (data.size !== d.size) throw Error('Size mismatch ' + d.id);
    const copy = new Blob([await data.arrayBuffer()]);
    if ((await sha256(copy)) !== d.sha256) throw Error('Hash mismatch ' + d.id);
    payloads.set(d.id, copy);
  }
  let content: Content = { assets: {}, scripts: {}, library: { images: {}, surfaces: [] }, prefabs: {} };
  for (const d of entries) {
    if (d.kind === 'zone') {
      if (d.audience === 'client') await loadPublishedZone(registry, d);
      else await decode(payloads.get(d.id)!);
    } else if (d.audience === 'client') content = await importContent(content, registry, d);
    else if (d.kind !== 'script') throw Error('Unsupported private asset ' + d.id);
  }
  return snapshot;
}
