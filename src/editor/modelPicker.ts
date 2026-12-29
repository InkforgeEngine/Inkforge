import { useEffect, useMemo, useState } from 'react';
import { bundledEngineContent } from '../host';
import type { Resources } from '../resources/resolver';
import type { Descriptor } from '../resources/catalog';
import type { EngineContentIndex } from '../resources/engineContent';
import { assetPickerItems, type PickerItem } from './ResourcePicker';
import {
  modelEntriesFromDescriptors,
  modelEntriesFromEngineIndex,
  normalizeModelPickerId,
  type ModelPickerInfo,
} from './modelPickerData';

export {
  modelEntriesFromDescriptors,
  modelEntriesFromEngineIndex,
  normalizeModelPickerId,
  partCompatibility,
  type ModelPickerInfo,
} from './modelPickerData';

/**
 * Minimal Studio model picker integration for bundled engine content, mounted
 * resource catalogs (including gateway-managed content) and the local zone
 * asset library. Animation-only and binary resources are excluded.
 */
export function useModelPicker(
  zoneAssets: Record<string, { kind: string }>,
  resources?: Resources,
  revision = 0,
): {
  items: PickerItem[];
  info: (id: string | undefined) => ModelPickerInfo | undefined;
} {
  const [index, setIndex] = useState<EngineContentIndex | undefined>();
  useEffect(() => {
    if (resources) return;
    let active = true;
    void bundledEngineContent()
      .then((runtime) => {
        if (active) setIndex(runtime.index);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [resources]);
  const engine = useMemo(() => {
    if (resources) return undefined;
    return index
      ? modelEntriesFromEngineIndex(index)
      : { items: [], info: new Map<string, ModelPickerInfo>() };
  }, [index, resources]);
  const mounted = useMemo(() => {
    if (!resources) return undefined;
    const byNamespace = new Map<string, Descriptor[]>();
    for (const descriptor of resources.list('model')) {
      const namespace = descriptor.id.slice(0, descriptor.id.indexOf(':'));
      const list = byNamespace.get(namespace);
      if (list) list.push(descriptor);
      else byNamespace.set(namespace, [descriptor]);
    }
    const items: PickerItem[] = [];
    const info = new Map<string, ModelPickerInfo>();
    for (const [namespace, descriptors] of byNamespace) {
      const group = namespace === 'engine' ? 'Engine content' : `Gateway · ${namespace}`;
      const built = modelEntriesFromDescriptors(descriptors, { group });
      items.push(...built.items);
      for (const [id, entry] of built.info) info.set(id, entry);
    }
    // Keep hidden pinned catalogs out of the browseable picker list, while
    // still allowing metadata/compatibility lookups for already-pinned refs.
    for (const descriptor of resources.listAll('model')) {
      if (info.has(descriptor.id)) continue;
      const built = modelEntriesFromDescriptors([descriptor], { group: 'Pinned' });
      for (const [id, entry] of built.info) {
        if (!info.has(id)) info.set(id, entry);
      }
    }
    return { items, info };
    // The resolver mutates on mount/replace; callers pass the session version.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resources, revision]);
  const source = mounted ?? engine;
  const items = useMemo(() => {
    const merged = new Map<string, PickerItem>();
    for (const item of assetPickerItems(zoneAssets)) merged.set(item.id, item);
    for (const item of source?.items ?? []) merged.set(item.id, item);
    return [...merged.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }, [zoneAssets, source]);
  return {
    items,
    info: (id) => {
      if (!id) return undefined;
      return source?.info.get(id) ?? source?.info.get(normalizeModelPickerId(id) ?? id);
    },
  };
}
