import { useEffect, useMemo, useState } from 'react';
import { bundledEngineContent } from '../host';
import type { EngineContentIndex } from '../resources/engineContent';
import { assetPickerItems, type PickerItem } from './ResourcePicker';
import {
  modelEntriesFromEngineIndex,
  type ModelPickerInfo,
} from './modelPickerData';

export {
  modelEntriesFromDescriptors,
  modelEntriesFromEngineIndex,
  partCompatibility,
  type ModelPickerInfo,
} from './modelPickerData';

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
    () =>
      index
        ? modelEntriesFromEngineIndex(index)
        : { items: [], info: new Map<string, ModelPickerInfo>() },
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
