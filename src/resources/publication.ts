import { decode } from '../engine/world';
import { parseLibrary, type GameLibrary } from '../engine/gameplay/library';
import {
  parseAiPayload,
  parseRigCalibrationResourcePayload,
  parseAnimationProfileResourcePayload,
  parseModelRegionsPayload,
  parseRepresentationPayload,
  parseRpgPayload,
} from './authoringSchemas';
import { clientZone, importContent, loadPublishedZone, type Content } from './project';
import {
  collection,
  validateCatalog,
  validateResourceCapabilities,
  sha256,
  type CollectionAccess,
  type Draft,
  type Collection,
  type PublisherId,
  type Ref,
  type ResourceId,
} from './catalog';
import {
  capabilitiesForBlob,
  capabilitiesEqual,
  verifyDescriptorCapabilities,
} from './capabilities';
import { Resources } from './resolver';

export interface PublishMetadata {
  readonly publisher?: PublisherId;
  readonly title?: string;
  readonly description?: string;
  readonly access?: CollectionAccess;
}

/** Snapshot bytes independently of subsequent edits, even for a file-backed Blob. */
export async function publish(
  identity: Ref,
  drafts: readonly Draft[],
  requires: readonly Ref[] = [],
  metadata: PublishMetadata = {},
): Promise<Collection> {
  const bytes = new Map<ResourceId, Blob>();
  const resources = await Promise.all(
    drafts.map(async (draft) => {
      const { data, capabilities, ...descriptor } = draft;
      let copy = new Blob([await data.arrayBuffer()]);
      if (descriptor.kind === 'zone' && descriptor.audience === 'client') {
        copy = clientZone(await decode(copy));
      }
      bytes.set(descriptor.id, copy);
      const computed = await capabilitiesForBlob(descriptor.id, descriptor.kind, copy);
      if (capabilities !== undefined) {
        const claimed = validateResourceCapabilities(
          capabilities,
          `capabilities for ${descriptor.id}`,
        );
        if (!computed || !capabilitiesEqual(claimed, computed)) {
          throw Error(`Capability metadata mismatch for ${descriptor.id}`);
        }
      }
      return {
        ...descriptor,
        ...(computed ? { capabilities: computed } : capabilities ? { capabilities } : {}),
        sha256: await sha256(copy),
        size: copy.size,
      };
    }),
  );
  const catalog = validateCatalog({
    ...identity,
    format: 1,
    requires,
    resources,
    ...metadata,
  });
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
    } else if (
      d.kind === 'model' &&
      (d.capabilities?.format === 'gltf' || d.capabilities?.format === 'glb')
    ) {
      // glTF/GLB models are resource-backed content, not legacy Yam packs.
      await verifyDescriptorCapabilities(d, payloads.get(d.id)!);
    } else if (d.kind === 'binary' || d.kind === 'content') {
      await verifyDescriptorCapabilities(d, payloads.get(d.id)!);
    } else if (d.kind === 'representation') {
      parseRepresentationPayload(await payloads.get(d.id)!.text(), d.id);
    } else if (d.kind === 'model-regions') {
      parseModelRegionsPayload(await payloads.get(d.id)!.text(), d.id);
    } else if (d.kind === 'rig-calibration') {
      parseRigCalibrationResourcePayload(await payloads.get(d.id)!.text(), d.id);
    } else if (d.kind === 'animation-profile') {
      parseAnimationProfileResourcePayload(await payloads.get(d.id)!.text(), d.id);
    } else if (d.kind === 'rpg') {
      parseRpgPayload(await payloads.get(d.id)!.text(), d.id);
    } else if (d.kind === 'ai') {
      parseAiPayload(await payloads.get(d.id)!.text(), d.id);
    } else if (d.kind === 'library') {
      const library: GameLibrary = parseLibrary(await payloads.get(d.id)!.text());
      if (library.scriptFiles || library.prefabFiles) {
        throw Error(`Unresolved library file list in ${d.id}`);
      }
      if (library.rpg.trim()) parseRpgPayload(library.rpg, d.id);
      if (library.ai) parseAiPayload(JSON.stringify(library.ai), d.id);
    } else if (d.audience === 'client') content = await importContent(content, registry, d);
    else if (d.kind !== 'script') throw Error('Unsupported private asset ' + d.id);
  }
  return snapshot;
}
