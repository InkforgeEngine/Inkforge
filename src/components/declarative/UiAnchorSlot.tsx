import { useSyncExternalStore } from 'react';
import type { UiAnchorName } from '../../ui/declarative/catalog';
import { uiStore } from '../../ui/declarative/store';
import { UiPanelRoot } from './UiRenderer';

interface UiAnchorSlotProps {
  name: UiAnchorName;
  className?: string;
}

export function UiAnchorSlot({ name, className }: UiAnchorSlotProps) {
  useSyncExternalStore(uiStore.subscribe, uiStore.getSnapshot, uiStore.getSnapshot);
  const panels = uiStore.getAnchorPanels(name);
  if (panels.length === 0) return null;

  return (
    <div data-ui-anchor={name} className={className}>
      {panels.map((instance) => (
        <UiPanelRoot key={instance.id} instance={instance} />
      ))}
    </div>
  );
}
