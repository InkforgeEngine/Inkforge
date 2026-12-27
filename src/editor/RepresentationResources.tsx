import { useEffect, useRef, useState } from 'react';
import type { ContentVisibility } from '../../Server/packages/shared/content';
import type { Session } from '../engine/session';
import type { ModelRepresentation } from '../engine/representation';
import { reference, type Ref } from '../resources/catalog';
import { loadRepresentation } from './modelRegionResources';
import { labelFromId, ResourcePicker } from './ResourcePicker';

export function ResourceVisibility({
  session,
  visibility,
  publish,
  onVisibility,
  onPublish,
  allowExport,
  onAllowExport,
  exportDisabled = false,
  exportReason,
}: {
  session: Session;
  visibility: ContentVisibility;
  publish: boolean;
  onVisibility: (next: ContentVisibility) => void;
  onPublish: (next: boolean) => void;
  allowExport: boolean;
  onAllowExport: (next: boolean) => void;
  exportDisabled?: boolean;
  exportReason?: string;
}) {
  const gateway = session.gatewayContent;
  return (
    <div className="region-fields">
      {gateway && (
        <>
          <label>
            Visibility
            <select
              value={visibility}
              onChange={(event) => onVisibility(event.target.value as ContentVisibility)}
            >
              <option value="private">Private</option>
              <option value="restricted">Shared with grants</option>
              <option value="public">Shared publicly</option>
            </select>
          </label>
          <label>
            Save as
            <select
              value={publish ? 'published' : 'draft'}
              onChange={(event) => onPublish(event.target.value === 'published')}
            >
              <option value="draft">Draft</option>
              <option value="published" disabled={!gateway.canPublish()}>
                Published resource
              </option>
            </select>
          </label>
        </>
      )}
      <label className="resource-export-policy">
        <input
          type="checkbox"
          checked={allowExport}
          disabled={exportDisabled}
          onChange={(event) => onAllowExport(event.target.checked)}
        />
        Allow portable content export
      </label>
      <small>
        {exportDisabled && exportReason
          ? exportReason
          : allowExport
            ? 'Authorized users may export this resource and its dependency closure.'
            : 'Authorized users may use this resource inside Inkforge, but portable and raw content exports are blocked.'}
      </small>
    </div>
  );
}

export function RepresentationPicker({ session, pinned, onSelect, copyOnly = false }: {
  session: Session;
  pinned?: Ref;
  onSelect: (value?: ModelRepresentation, ref?: Ref) => void;
  copyOnly?: boolean;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, [session, pinned?.id, pinned?.revision]);
  const choices = new Map<string, Ref>();
  for (const descriptor of session.resources.listAll('representation')) {
    choices.set(`${descriptor.id}@${descriptor.revision}`, reference(descriptor));
  }
  for (const descriptor of session.gatewayContent?.catalog?.resources ?? []) {
    if (descriptor.kind === 'representation') {
      choices.set(`${descriptor.id}@${descriptor.revision}`, reference(descriptor));
    }
  }
  const current = pinned && `${pinned.id}@${pinned.revision}`;
  if (current && pinned) choices.set(current, pinned);
  const select = async (ref: Ref | undefined, copy: boolean) => {
    setError('');
    if (!ref) return onSelect();
    const token = ++request.current;
    setBusy(true);
    try {
      if (!ref.id.startsWith('project:') && session.gatewayContent) {
        await session.ensureAuthoringResource(ref);
      }
      const value = await loadRepresentation(session, ref);
      if (token === request.current) {
        if (copy) onSelect(value);
        else onSelect(undefined, ref);
      }
    } catch (reason) {
      if (token === request.current) setError((reason as Error).message);
    } finally {
      if (token === request.current) setBusy(false);
    }
  };
  return (
    <div className="model-representation">
      <ResourcePicker
        compact
        label={copyOnly ? 'Load a copy' : 'Reusable representation'}
        value={current}
        disabled={busy}
        placeholder={copyOnly ? 'Choose representation' : 'Use inline settings'}
        items={Array.from(choices, ([id, ref]) => ({ id, name: labelFromId(ref.id), subtitle: id }))}
        onChange={(id) => void select(id ? choices.get(id) : undefined, copyOnly)}
      />
      {pinned && (
        <>
          <p className="ai-help">Pinned to {current}</p>
          <button type="button" disabled={busy} onClick={() => void select(pinned, true)}>Edit inline copy</button>
        </>
      )}
      {busy && <p role="status">Loading representation…</p>}
      {error && <p className="model-representation-error" role="alert">{error}</p>}
    </div>
  );
}
