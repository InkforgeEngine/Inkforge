import { useSyncExternalStore } from 'react';
import { uiStore } from '../../ui/declarative/store';
import { UiPanelRoot } from './UiRenderer';

export function UiModalHost() {
  useSyncExternalStore(uiStore.subscribe, uiStore.getSnapshot, uiStore.getSnapshot);
  const modals = uiStore.getModals();
  if (modals.length === 0) return null;

  return (
    <div className="fixed inset-0 z-50 pointer-events-none">
      {modals.map((instance, idx) => (
        <div
          key={instance.id}
          data-ui-modal={instance.id}
          onClick={(e) => {
            if (e.target === e.currentTarget && instance.dismissible) {
              uiStore.close(instance.id);
            }
          }}
          style={{ zIndex: 50 + idx }}
          className="fixed inset-0 flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4 pointer-events-auto"
        >
          <UiPanelRoot instance={instance} />
        </div>
      ))}
    </div>
  );
}
