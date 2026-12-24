import { useEffect, useMemo, useState } from 'react';
import { bundledEngineContent } from '../host';
import { contentPath, type Descriptor } from '../resources/catalog';
import type {
  EngineContentGltfMetadata,
  EngineContentIndex,
  EngineContentResourceMetadata,
} from '../resources/engineContent';
import { assetPickerItems, labelFromId, type PickerItem } from './ResourcePicker';

export interface ModelPickerInfo {
  readonly id: string;
  readonly resourceId: Descriptor['id'];
  readonly format: 'gltf' | 'glb';
  readonly capabilities: NonNullable<EngineContentGltfMetadata['capabilities']>;
  readonly dependencies: readonly string[];
}

function engineModelEntries(index: EngineContentIndex): {
  items: PickerItem[];
  info: Map<string, ModelPickerInfo>;
} {
  const info = new Map<string, ModelPickerInfo>();
  const items: PickerItem[] = [];
  for (const descriptor of index.catalog.resources) {
    if (descriptor.kind !== 'model') continue;
    const metadata = index.metadata[descriptor.id] as EngineContentResourceMetadata | undefined;
    const gltf = metadata?.gltf;
    if (!gltf || !metadata || !['gltf', 'glb'].includes(metadata.format)) continue;
    if (!gltf.capabilities.renderable) continue;
    const id = contentPath(descriptor.id);
    const clipNames = gltf.clips.map((clip) => clip.name).filter(Boolean).join(' ');
    items.push({
      id,
      name: labelFromId(descriptor.id),
      subtitle: id,
      group: `Engine content · ${metadata.format.toUpperCase()}`,
      badge: gltf.capabilities.skinned ? 'skinned' : 'static',
      searchText: [
        id,
        descriptor.id,
        metadata.format,
        gltf.capabilities.skinned ? 'skinned skeletal character model' : 'static model',
        `${gltf.capabilities.jointCount} joints`,
        `${gltf.capabilities.clipCount} clips`,
        clipNames,
      ]
        .filter(Boolean)
        .join(' '),
    });
    info.set(id, {
      id,
      resourceId: descriptor.id,
      format: metadata.format as 'gltf' | 'glb',
      capabilities: gltf.capabilities,
      dependencies: descriptor.dependencies.map((dependency) => dependency.id),
    });
  }
  items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { items, info };
}

/**
 * Minimal Studio model picker integration for bundled engine content plus the
 * existing zone asset library. Animation-only and binary resources are excluded
 * from the placeable model list.
 */
export function useModelPicker(zoneAssets: Record<string, { kind: string }>): {
  items: PickerItem[];
  info: (id: string | undefined) => ModelPickerInfo | undefined;
} {
  const [index, setIndex] = useState<EngineContentIndex | undefined>();
  useEffect(() => {
    let active = true;
    void bundledEngineContent()
      .then((runtime) => {
        if (active) setIndex(runtime.index);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  const engine = useMemo(
    () => (index ? engineModelEntries(index) : { items: [], info: new Map<string, ModelPickerInfo>() }),
    [index],
  );
  const items = useMemo(
    () => [...assetPickerItems(zoneAssets), ...engine.items],
    [zoneAssets, engine.items],
  );
  return {
    items,
    info: (id) => (id ? engine.info.get(id) : undefined),
  };
}
