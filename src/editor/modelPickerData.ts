import {
  contentPath,
  type Descriptor,
  type ResourceGltfMetadata,
} from '../resources/catalog';
import type { PickerItem } from './ResourcePicker';

/**
 * Normalize an `engine:<path>` catalog ID to the `engine://<path>` virtual path
 * used by Studio model picker items and info maps. Other locators pass through.
 */
export function normalizeModelPickerId(id: string | undefined): string | undefined {
  if (!id) return id;
  if (id.startsWith('engine:') && !id.startsWith('engine://')) {
    try {
      return contentPath(id);
    } catch {
      return id;
    }
  }
  return id;
}

export interface ModelPickerInfo {
  readonly id: string;
  readonly resourceId: Descriptor['id'];
  readonly format: 'gltf' | 'glb' | 'yam';
  readonly capabilities: NonNullable<ResourceGltfMetadata['capabilities']>;
  readonly skeletons: readonly (readonly string[])[];
  readonly clipNames: readonly string[];
  readonly dependencies: readonly string[];
}

function pickerLabel(id: string): string {
  const afterColon = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
  const leaf = afterColon.includes('/') ? afterColon.slice(afterColon.lastIndexOf('/') + 1) : afterColon;
  return leaf.replace(/\.lua$/i, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const YAM_CAPABILITIES: NonNullable<ResourceGltfMetadata['capabilities']> = {
  renderable: true,
  animationOnly: false,
  skinned: false,
  static: true,
  clipCount: 0,
  jointCount: 0,
};

function descriptorModelInfo(
  descriptor: Descriptor,
  metadata: ResourceGltfMetadata | undefined,
  id: string,
  group: string,
  format?: 'gltf' | 'glb' | 'yam',
): { item: PickerItem; info: ModelPickerInfo } | undefined {
  if (descriptor.kind !== 'model') return undefined;
  const yam =
    format === 'yam' ||
    descriptor.capabilities?.format === 'yam' ||
    /\.ya?ml$/i.test(descriptor.id);
  if (!metadata && !yam) return undefined;
  const capabilities = metadata?.capabilities ?? YAM_CAPABILITIES;
  if (!capabilities.renderable) return undefined;
  const modelFormat =
    format ??
    (yam
      ? 'yam'
      : descriptor.capabilities?.format === 'glb' || descriptor.id.endsWith('.glb')
        ? 'glb'
        : 'gltf');
  const clipNames = metadata?.clips.map((clip) => clip.name).filter(Boolean).join(' ') ?? '';
  return {
    item: {
      id,
      name: pickerLabel(descriptor.id),
      subtitle: id,
      group: `${group} · ${modelFormat.toUpperCase()}`,
      badge: capabilities.skinned ? 'skinned' : 'static',
      searchText: [
        id,
        descriptor.id,
        modelFormat,
        capabilities.skinned ? 'skinned skeletal character model' : 'static model',
        `${capabilities.jointCount} joints`,
        `${capabilities.clipCount} clips`,
        clipNames,
      ]
        .filter(Boolean)
        .join(' '),
    },
    info: {
      id,
      resourceId: descriptor.id,
      format: modelFormat,
      capabilities,
      skeletons: metadata?.skeletons ?? [],
      clipNames:
        metadata?.clips
          .map((clip) => clip.name)
          .filter((name): name is string => !!name) ?? [],
      dependencies: descriptor.dependencies.map((dependency) => dependency.id),
    },
  };
}

/** Studio-side preliminary compatibility check; runtime validates full bind/rest data. */
export function partCompatibility(
  base: ModelPickerInfo | undefined,
  part: ModelPickerInfo | undefined,
): { compatible: boolean; reason?: string } {
  if (!base) return { compatible: false, reason: 'Select a base model first' };
  if (!part) return { compatible: false, reason: 'Unknown part model' };
  if (!part.capabilities.skinned) return { compatible: false, reason: 'Part is not a skinned mesh' };
  if (!base.capabilities.skinned) return { compatible: false, reason: 'Base is not a skinned model' };
  const baseJoints = base.skeletons[0];
  const partJoints = part.skeletons[0];
  if (!baseJoints?.length || !partJoints?.length) {
    return { compatible: false, reason: 'Skeleton metadata is unavailable' };
  }
  if (baseJoints.length !== partJoints.length) {
    return {
      compatible: false,
      reason: `Joint count mismatch (base ${baseJoints.length}, part ${partJoints.length})`,
    };
  }
  const baseNames = new Set(baseJoints);
  if (baseNames.size !== baseJoints.length) {
    return { compatible: false, reason: 'Base skeleton contains duplicate joint names' };
  }
  const partNames = new Set(partJoints);
  if (partNames.size !== partJoints.length) {
    return { compatible: false, reason: 'Part skeleton contains duplicate joint names' };
  }
  const missing = partJoints.find((name) => !baseNames.has(name));
  if (missing) {
    return { compatible: false, reason: `Skeleton is missing base joint "${missing}"` };
  }
  // Reordered joints are supported at runtime by remapping the part skeleton;
  // the resource-backed preflight verifies exact hierarchy and bind/rest data.
  return { compatible: true };
}

/** Build placeable-model picker entries from any resource descriptors through generic capabilities. */
export function modelEntriesFromDescriptors(
  descriptors: readonly Descriptor[],
  options: { group?: string; resourceIdPrefix?: string } = {},
): { items: PickerItem[]; info: Map<string, ModelPickerInfo> } {
  const items: PickerItem[] = [];
  const info = new Map<string, ModelPickerInfo>();
  for (const descriptor of descriptors) {
    if (descriptor.kind !== 'model') continue;
    const gltf = descriptor.capabilities?.gltf;
    const yam =
      descriptor.capabilities?.format === 'yam' || /\.ya?ml$/i.test(descriptor.id);
    if (!gltf && !yam) continue;
    const id = descriptor.id.startsWith('engine:')
      ? contentPath(descriptor.id)
      : options.resourceIdPrefix
        ? options.resourceIdPrefix + descriptor.id
        : descriptor.id;
    const built = descriptorModelInfo(descriptor, gltf, id, options.group ?? 'Content');
    if (!built) continue;
    items.push(built.item);
    info.set(id, built.info);
  }
  items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { items, info };
}

export function modelEntriesFromEngineIndex(index: {
  catalog: { resources: readonly Descriptor[] };
  metadata: Readonly<Record<string, { format?: string; mediaType?: string; gltf?: ResourceGltfMetadata }>>;
}): { items: PickerItem[]; info: Map<string, ModelPickerInfo> } {
  const descriptors: Descriptor[] = [];
  for (const descriptor of index.catalog.resources) {
    if (descriptor.kind !== 'model') continue;
    const metadata = index.metadata[descriptor.id];
    const gltf = descriptor.capabilities?.gltf ?? metadata?.gltf;
    if (!gltf) continue;
    const capabilities =
      descriptor.capabilities ??
      (metadata
        ? {
            format: metadata.format === 'glb' ? 'glb' : 'gltf',
            mediaType: metadata.mediaType ?? 'model/gltf+json',
            gltf,
          }
        : undefined);
    descriptors.push({
      ...descriptor,
      ...(capabilities ? { capabilities } : {}),
    });
  }
  return modelEntriesFromDescriptors(descriptors, { group: 'Engine content' });
}

export interface AnimationBankEntry {
  readonly id: string;
  readonly label: string;
  readonly animationOnly: boolean;
  readonly jointCount: number;
  readonly clips: readonly { name: string; duration: number | null }[];
}

/**
 * List glTF/GLB resources that expose animation clips, including `animationOnly`
 * banks. Placeable model pickers remain unchanged (excluding `animationOnly`).
 */
export function animationBankEntriesFromDescriptors(
  descriptors: readonly Descriptor[],
): AnimationBankEntry[] {
  const out: AnimationBankEntry[] = [];
  for (const descriptor of descriptors) {
    if (descriptor.kind !== 'model') continue;
    const gltf = descriptor.capabilities?.gltf;
    if (!gltf || !gltf.clips.length) continue;
    const clips = gltf.clips
      .filter((c): c is { name: string; duration: number | null; channels: number } => Boolean(c.name))
      .map((c) => ({ name: c.name, duration: c.duration }));
    if (!clips.length) continue;
    out.push({
      id: descriptor.id,
      label: pickerLabel(descriptor.id),
      animationOnly: gltf.capabilities.animationOnly,
      jointCount: gltf.capabilities.jointCount,
      clips,
    });
  }
  out.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  return out;
}
