import { useEffect, useState } from 'react';
import { Globe, Layers, Plus, Unlink, X } from 'lucide-react';
import { librariesFor } from '../engine/gameplay/library';
import type { Session } from '../engine/session';
import {
  attachLibrary,
  createAndAttachLibrary,
  detachLibrary,
  listAvailableLibraries,
  type SharedLibraryEntry,
} from './sharedLibraryClient';

export function ScopeBar({
  s,
  scope,
  onChange,
  onManage,
}: {
  s: Session;
  scope: 'local' | string;
  onChange: (next: 'local' | string) => void;
  onManage: () => void;
}) {
  const refs = s.zone.libraryRefs ?? [];
  return (
    <div className="shared-scope-bar" role="tablist" aria-label="Authoring scope">
      <button
        type="button"
        role="tab"
        aria-selected={scope === 'local'}
        className={'shared-scope-pill ' + (scope === 'local' ? 'chosen' : '')}
        onClick={() => onChange('local')}
        title="Edit content stored only in this zone"
      >
        This Zone (Local)
      </button>
      {refs.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={scope === id}
          className={'shared-scope-pill shared ' + (scope === id ? 'chosen' : '')}
          onClick={() => onChange(id)}
          title={`Edit shared library ${id}`}
        >
          <Globe size={11} /> {id}
        </button>
      ))}
      <button
        type="button"
        className="shared-scope-manage"
        onClick={onManage}
        title="Attach, detach, or create shared libraries across zones"
      >
        <Plus size={11} /> Shared Libraries…
      </button>
    </div>
  );
}

export function SharedLibraryModal({
  s,
  open,
  onClose,
}: {
  s: Session;
  open: boolean;
  onClose: () => void;
}) {
  const [available, setAvailable] = useState<SharedLibraryEntry[]>([]);
  const [newId, setNewId] = useState(
    () => `${s.gatewayContent?.namespace || 'game'}:shared/core`,
  );
  const [newName, setNewName] = useState('Shared Core');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const attachedRefs = Array.from(
    new Set([
      ...(s.zone.libraryRefs ?? []),
      ...(s.zone.resourceRefs ?? [])
        .filter(
          (ref) =>
            s.authoringDescriptors.get(`${ref.id}@${ref.revision}`)?.kind === 'library',
        )
        .map((ref) => ref.id),
    ]),
  );
  const loadedLibs = librariesFor(s.zone) ?? [];
  const canEdit = s.access.can('editor.scripts');

  const refresh = async () => {
    const list = await listAvailableLibraries(s);
    setAvailable(list);
  };

  useEffect(() => {
    if (!open) return;
    setError('');
    void refresh();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, s.zone.id]);

  if (!open) return null;

  const unattached = available.filter((e) => !attachedRefs.includes(e.id));

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="pal-modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pal-modal" role="dialog" aria-modal="true" aria-label="Shared Libraries">
        <div className="pal-modal-head">
          <div>
            <h3>Shared Libraries</h3>
            <small>
              Share models, prefabs, scripts, materials/palette, and RPG definitions across multiple zones
            </small>
          </div>
          <button type="button" onClick={onClose} aria-label="Close">
            <X size={15} />
          </button>
        </div>

        <div className="pal-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {error && (
            <div className="remote-error">
              <strong>{error}</strong>
            </div>
          )}

          <div className="pal-section">
            <h4>Attached to {s.zone.name} ({attachedRefs.length})</h4>
            {attachedRefs.length ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {attachedRefs.map((id) => {
                  const loaded = loadedLibs.find((l) => l.id === id);
                  const meta = available.find((a) => a.id === id);
                  const counts = loaded
                    ? [
                        `${Object.keys(loaded.assets ?? {}).length} models`,
                        `${Object.keys(loaded.prefabs ?? {}).length} prefabs`,
                        `${Object.keys(loaded.scripts ?? {}).length} scripts`,
                        `${loaded.materials?.palette?.length ?? 0} palette`,
                      ].join(' · ')
                    : 'Not loaded';
                  return (
                    <div key={id} className="row" style={{ alignItems: 'center', gap: 8 }}>
                      <Globe size={14} style={{ color: '#ffc676', flexShrink: 0 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <strong style={{ fontSize: 12 }}>
                          {loaded?.name || meta?.name || id}
                        </strong>
                        <div style={{ fontSize: 10, color: '#9aa3b2' }}>
                          {id} · {counts}
                          {meta?.affectedZones?.length
                            ? ` · used by ${meta.affectedZones.length} zone${meta.affectedZones.length === 1 ? '' : 's'}`
                            : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="danger"
                        disabled={busy || !canEdit}
                        onClick={() => void run(() => detachLibrary(s, id))}
                      >
                        <Unlink size={12} /> Detach
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="pal-empty">
                No shared libraries attached yet. Attach an existing one or create a new library below.
              </p>
            )}
          </div>

          <div className="pal-section">
            <h4>Available Libraries ({unattached.length})</h4>
            {unattached.length ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {unattached.map((entry) => (
                  <div key={entry.id} className="row" style={{ alignItems: 'center', gap: 8 }}>
                    <Layers size={14} style={{ color: '#9aa3b2', flexShrink: 0 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <strong style={{ fontSize: 12 }}>{entry.name || entry.id}</strong>
                      <div style={{ fontSize: 10, color: '#9aa3b2' }}>
                        {entry.id}
                        {entry.affectedZones?.length
                          ? ` · used by ${entry.affectedZones.length} zone${entry.affectedZones.length === 1 ? '' : 's'}`
                          : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || !canEdit}
                      onClick={() => void run(() => attachLibrary(s, entry.id))}
                    >
                      <Plus size={12} /> Attach
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="pal-empty">No other unattached libraries found.</p>
            )}
          </div>

          <div className="pal-section">
            <h4>Create New Shared Library</h4>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <label style={{ flex: 1, minWidth: 180 }}>
                Library ID (namespace:path)
                <input
                  type="text"
                  value={newId}
                  placeholder="mygame:shared/core"
                  disabled={busy || !canEdit}
                  onChange={(e) => setNewId(e.target.value)}
                />
              </label>
              <label style={{ flex: 1, minWidth: 160 }}>
                Display Name
                <input
                  type="text"
                  value={newName}
                  placeholder="Shared Core"
                  disabled={busy || !canEdit}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="primary"
                style={{ alignSelf: 'flex-end' }}
                disabled={busy || !canEdit || !newId.trim()}
                onClick={() =>
                  void run(async () => {
                    await createAndAttachLibrary(s, newId, newName);
                    s.toast(`Created and attached ${newId.trim()}`);
                  })
                }
              >
                <Plus size={13} /> Create &amp; Attach
              </button>
            </div>
            <p className="field-hint">
              {s.remoteAuthor
                ? 'Creates a new loose pack under Server/assets/ on the live gateway and attaches it to this zone.'
                : 'Saves locally in Studio storage so any zone on this device can attach it.'}
            </p>
          </div>
        </div>

        <div className="pal-modal-foot">
          <button type="button" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
