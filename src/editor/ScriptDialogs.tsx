import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, FileCode2, Trash2, X } from 'lucide-react';
import type { Script } from '../engine/scene';
import {
  buildScriptFromTemplate,
  getScriptTemplate,
  SCRIPT_TEMPLATES,
  type ScriptTemplateId,
} from './scriptTemplates';
import {
  joinVirtualPath,
  normalizeScriptKey,
  validateScriptKey,
  type ScriptDependencies,
} from './vfs';

export function CreateScriptDialog({
  open,
  onClose,
  existingKeys,
  mode,
  initialName,
  initialFolder = '',
  initialTemplateId,
  entityName,
  onCreate,
}: {
  open: boolean;
  onClose: () => void;
  existingKeys: Record<string, Script>;
  mode: 'attach' | 'create';
  initialName?: string;
  initialFolder?: string;
  initialTemplateId?: ScriptTemplateId;
  entityName?: string;
  onCreate: (result: { key: string; script: Script; openInEditor: boolean }) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const templates = useMemo(
    () =>
      mode === 'attach'
        ? SCRIPT_TEMPLATES.filter((t) => t.kind === 'behaviour')
        : SCRIPT_TEMPLATES,
    [mode],
  );

  const defaultTemplateId: ScriptTemplateId =
    initialTemplateId && templates.some((t) => t.id === initialTemplateId)
      ? initialTemplateId
      : templates[0].id;

  const [templateId, setTemplateId] = useState<ScriptTemplateId>(defaultTemplateId);
  const [name, setName] = useState('');
  const [audience, setAudience] = useState<'client' | 'server' | 'shared'>(
    getScriptTemplate(defaultTemplateId).audience,
  );
  const [openInEditor, setOpenInEditor] = useState(true);
  const [touchedName, setTouchedName] = useState(false);

  const selectedTemplate = useMemo(() => {
    const found = templates.find((t) => t.id === templateId);
    return found ?? templates[0];
  }, [templates, templateId]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      const tpl = getScriptTemplate(defaultTemplateId);
      setTemplateId(tpl.id);
      setAudience(tpl.audience);
      setOpenInEditor(true);
      const seed = initialName?.trim();
      if (seed) {
        setName(seed);
        setTouchedName(true);
      } else {
        const cleanFolder = normalizeScriptKey(initialFolder);
        setName(cleanFolder ? joinVirtualPath(cleanFolder, tpl.defaultName) : tpl.defaultName);
        setTouchedName(false);
      }
      if (!dlg.open) dlg.showModal();
      requestAnimationFrame(() => {
        nameRef.current?.focus();
        nameRef.current?.select();
      });
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open, defaultTemplateId, initialName, initialFolder]);

  const validation = useMemo(
    () => validateScriptKey(name, existingKeys),
    [name, existingKeys],
  );

  const selectTemplate = (id: ScriptTemplateId) => {
    const tpl = getScriptTemplate(id);
    setTemplateId(id);
    setAudience(tpl.audience);
    if (!touchedName) {
      const cleanFolder = normalizeScriptKey(initialFolder);
      setName(cleanFolder ? joinVirtualPath(cleanFolder, tpl.defaultName) : tpl.defaultName);
    }
  };

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (validation.error || !validation.key) return;
    onCreate({
      key: validation.key,
      script: buildScriptFromTemplate(selectedTemplate, audience),
      openInEditor,
    });
    onClose();
  };

  const title =
    mode === 'attach'
      ? entityName
        ? `New behaviour for ${entityName}`
        : 'New behaviour script'
      : 'Create Lua script';

  return createPortal(
    <dialog
      ref={dialogRef}
      className="script-dialog"
      aria-label={title}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <form onSubmit={submit} className="script-dialog-form">
        <header className="picker-head">
          <div>
            <h3>{title}</h3>
            <small>
              {mode === 'attach'
                ? 'Creates a script resource and attaches it to the selected entity.'
                : 'Choose a name, template, and execution side.'}
            </small>
          </div>
          <button type="button" aria-label="Close dialog" onClick={onClose}>
            <X size={16} />
          </button>
        </header>

        <div className="script-dialog-body">
          <label className="script-dialog-field">
            <span>Script name / path</span>
            <input
              ref={nameRef}
              type="text"
              value={name}
              placeholder="e.g. campfire_damage or gameplay/door"
              onChange={(e) => {
                setName(e.target.value);
                setTouchedName(true);
              }}
            />
            {validation.error ? (
              <small className="script-dialog-error" role="alert">
                {validation.error}
              </small>
            ) : (
              <small className="script-dialog-hint">
                Stored as <code>{validation.key}</code>
              </small>
            )}
          </label>

          <div className="script-dialog-field">
            <span>Template</span>
            <div className="script-template-grid" role="radiogroup" aria-label="Script template">
              {templates.map((tpl) => {
                const active = tpl.id === selectedTemplate.id;
                return (
                  <button
                    type="button"
                    key={tpl.id}
                    role="radio"
                    aria-checked={active}
                    className={'script-template-card' + (active ? ' chosen' : '')}
                    onClick={() => selectTemplate(tpl.id)}
                  >
                    <div className="script-template-card-head">
                      <FileCode2 size={14} />
                      <strong>{tpl.label}</strong>
                      <span className="picker-badge">{tpl.audience}</span>
                    </div>
                    <small>{tpl.description}</small>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="script-dialog-field">
            <span>Execution side</span>
            <div className="segmented" role="group" aria-label="Execution side">
              {(['client', 'shared', 'server'] as const).map((side) => (
                <button
                  type="button"
                  key={side}
                  className={audience === side ? 'chosen' : ''}
                  onClick={() => setAudience(side)}
                >
                  {side === 'client' ? 'Client' : side === 'shared' ? 'Shared' : 'Server'}
                </button>
              ))}
            </div>
          </div>

          {mode === 'attach' && (
            <label className="script-dialog-check">
              <input
                type="checkbox"
                checked={openInEditor}
                onChange={(e) => setOpenInEditor(e.target.checked)}
              />
              <span>Open in Lua editor after creating</span>
            </label>
          )}
        </div>

        <footer className="picker-foot">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={!!validation.error}
          >
            {mode === 'attach' ? 'Create & Attach' : 'Create Script'}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}

export function RenameScriptDialog({
  pending,
  dependencies,
  currentEntityId,
  onClose,
  onConfirm,
}: {
  pending: { oldKey: string; newKey: string } | null;
  dependencies: ScriptDependencies;
  currentEntityId?: string;
  onClose: () => void;
  onConfirm: (oldKey: string, newKey: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (pending) {
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [pending]);

  const otherEntities = currentEntityId
    ? dependencies.entities.filter((e) => e.id !== currentEntityId)
    : dependencies.entities;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="script-dialog delete"
      aria-label="Rename script resource"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <header className="picker-head">
        <div>
          <h3>Rename script resource</h3>
          <small>
            {pending?.oldKey} → {pending?.newKey}
          </small>
        </div>
        <button type="button" aria-label="Close dialog" onClick={onClose}>
          <X size={16} />
        </button>
      </header>

      <div className="script-dialog-body">
        <div className="script-dep-warn">
          <AlertTriangle size={16} />
          <div>
            <strong>
              Updates {dependencies.total}{' '}
              {dependencies.total === 1 ? 'reference' : 'references'}
            </strong>
            <p>
              Renaming <code>{pending?.oldKey}</code> to <code>{pending?.newKey}</code> updates all
              references below across the zone
              {otherEntities.length > 0 && currentEntityId
                ? ` (including ${otherEntities.length} other ${otherEntities.length === 1 ? 'entity' : 'entities'})`
                : ''}
              :
            </p>
            {dependencies.entities.length > 0 && (
              <div className="script-dep-list">
                <span>Entities ({dependencies.entities.length}):</span>
                <ul>
                  {dependencies.entities.map((item) => (
                    <li key={item.id}>
                      {item.name}
                      {currentEntityId && item.id === currentEntityId ? ' (selected)' : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {dependencies.prefabs.length > 0 && (
              <div className="script-dep-list">
                <span>Prefabs ({dependencies.prefabs.length}):</span>
                <ul>
                  {dependencies.prefabs.map((item) => (
                    <li key={item.id}>{item.name}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>

      <footer className="picker-foot">
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            if (!pending) return;
            onConfirm(pending.oldKey, pending.newKey);
            onClose();
          }}
        >
          Rename & Update References
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}

export function DeleteScriptDialog({
  scriptKey,
  dependencies,
  isShared = false,
  onClose,
  onConfirm,
}: {
  scriptKey: string | null;
  dependencies: ScriptDependencies;
  isShared?: boolean;
  onClose: () => void;
  onConfirm: (scriptKey: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (scriptKey) {
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [scriptKey]);

  const hasDeps = dependencies.total > 0;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="script-dialog delete"
      aria-label="Delete script resource"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <header className="picker-head">
        <div>
          <h3>Delete script resource</h3>
          <small>{scriptKey}</small>
        </div>
        <button type="button" aria-label="Close dialog" onClick={onClose}>
          <X size={16} />
        </button>
      </header>

      <div className="script-dialog-body">
        {isShared ? (
          <div className="script-dep-warn">
            <AlertTriangle size={16} />
            <div>
              <strong>Shared library script</strong>
              <p>
                Deleting <code>{scriptKey}</code> removes it from the shared library. Any zones or
                entities that reference it may lose this behaviour.
              </p>
            </div>
          </div>
        ) : hasDeps ? (
          <div className="script-dep-warn">
            <AlertTriangle size={16} />
            <div>
              <strong>
                Used by {dependencies.total}{' '}
                {dependencies.total === 1 ? 'reference' : 'references'}
              </strong>
              <p>Deleting this script will detach it from:</p>
              {dependencies.entities.length > 0 && (
                <div className="script-dep-list">
                  <span>Entities ({dependencies.entities.length}):</span>
                  <ul>
                    {dependencies.entities.map((item) => (
                      <li key={item.id}>{item.name}</li>
                    ))}
                  </ul>
                </div>
              )}
              {dependencies.prefabs.length > 0 && (
                <div className="script-dep-list">
                  <span>Prefabs ({dependencies.prefabs.length}):</span>
                  <ul>
                    {dependencies.prefabs.map((item) => (
                      <li key={item.id}>{item.name}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        ) : (
          <p className="script-dialog-ok">
            No entities or prefabs in this zone reference <code>{scriptKey}</code>.
          </p>
        )}
      </div>

      <footer className="picker-foot">
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="danger-btn"
          onClick={() => {
            if (!scriptKey) return;
            onConfirm(scriptKey);
            onClose();
          }}
        >
          <Trash2 size={14} />
          {hasDeps ? 'Detach & Delete' : 'Delete Script'}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
