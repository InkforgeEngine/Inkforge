import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '../engine/session';
import type { ModelRepresentation } from '../engine/representation';
import type { ContentVisibility } from '../../Server/packages/shared/content';
import { ModelRepresentationEditor } from './ModelRepresentationEditor';
import { ResourceVisibility } from './RepresentationResources';
import { saveRepresentation } from './modelRegionResources';
import { useModelPicker } from './modelPicker';

export function RepresentationDialog({
  session,
  onClose,
}: {
  session: Session;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState<ModelRepresentation>();
  const [title, setTitle] = useState('Custom character representation');
  const [visibility, setVisibility] = useState<ContentVisibility>('private');
  const [publish, setPublish] = useState(false);
  const [allowExport, setAllowExport] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const modelPicker = useModelPickerForSession(session);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const save = async () => {
    if (!value?.base) {
      setError('Choose a base model first.');
      return;
    }
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const saved = await saveRepresentation(session, value, {
        title,
        visibility,
        publish,
        restrictions: allowExport ? [] : ['export'],
      });
      if (session.gatewayContent && !saved.published) {
        setStatus(
          `Draft saved as ${saved.id}@${saved.revision}. Publish it in Gateway Content before selecting it on an entity or archetype.`,
        );
        return;
      }
      session.notify();
      onClose();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <dialog
      className="model-region-dialog representation-dialog"
      aria-labelledby="representation-dialog-title"
      ref={dialog}
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <h2 id="representation-dialog-title">Reusable representation</h2>
        <p>Author a representation once and reference it from entities, prefabs and RPG archetypes.</p>
      </header>
      <div className="region-fields">
        <label>
          Title
          <input
            value={title}
            maxLength={160}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
      </div>
      <ModelRepresentationEditor
        value={value}
        showBasePicker
        modelPicker={modelPicker}
        resources={session.resources}
        session={session}
        onChange={(next) => {
          setError('');
          setValue(next ?? undefined);
        }}
      />
      <ResourceVisibility
        session={session}
        visibility={visibility}
        publish={publish}
        onVisibility={setVisibility}
        onPublish={setPublish}
        allowExport={allowExport}
        onAllowExport={setAllowExport}
      />
      {session.gatewayContent && !publish && (
        <p className="ai-help">Drafts stay private and cannot be selected until published.</p>
      )}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert" className="model-representation-error">{error}</p>}
      <footer>
        <button type="button" disabled={busy} onClick={onClose}>Close</button>
        <button type="button" className="region-save" disabled={busy || !value?.base} onClick={() => void save()}>
          {busy ? 'Saving…' : publish && session.gatewayContent ? 'Publish representation' : 'Save representation'}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}

// Keeps the dialog's model list in sync with mounted/gateway resources.
function useModelPickerForSession(session: Session) {
  return useModelPicker(session.zone.assets, session.resources, session.version);
}
