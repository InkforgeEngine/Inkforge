import { useEffect, useRef, useSyncExternalStore } from 'react';
import { uiStore } from '../../ui/declarative/store';
import { inputArbiter } from '../../ui/inputArbiter';
import { UiPanelRoot } from './UiRenderer';

export function UiModalHost() {
  useSyncExternalStore(uiStore.subscribe, uiStore.getSnapshot, uiStore.getSnapshot);
  const modals = uiStore.getModals();
  const modalKey = modals.map((m) => `${m.id}:${m.dismissible ? 1 : 0}`).join('|');
  const registeredRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const nextIds = new Set(modals.map((m) => `ui-modal:${m.id}`));
    // Pop only modals that were actually closed so surviving modals keep their previousFocus.
    for (const prevId of [...registeredRef.current]) {
      if (!nextIds.has(prevId)) {
        inputArbiter.pop(prevId);
        registeredRef.current.delete(prevId);
      }
    }
    // Push only newly opened modals or updated specs without double-popping existing ones.
    for (const instance of modals) {
      const arbiterId = `ui-modal:${instance.id}`;
      if (!registeredRef.current.has(arbiterId)) {
        inputArbiter.push({
          id: arbiterId,
          kind: 'modal',
          dismissible: instance.dismissible,
          restoreFocus: true,
          onDismiss: () => uiStore.close(instance.id),
        });
        registeredRef.current.add(arbiterId);
      }
    }
  }, [modalKey]);

  useEffect(() => {
    return () => {
      for (const id of [...registeredRef.current]) {
        inputArbiter.pop(id);
      }
      registeredRef.current.clear();
    };
  }, []);

  if (modals.length === 0) return null;

  return (
    <div data-ui-modal-host="" className="fixed inset-0 z-50 pointer-events-none">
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
