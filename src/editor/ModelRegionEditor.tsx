import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Mesh } from 'three';
import { decodeTriangles, type ModelRegion } from '../engine/representation';
import { RegionViewport } from './RegionViewport';

export interface BaseMesh {
  key: string;
  mesh: Mesh;
  label: string;
  triangleCount: number;
}

export function ModelRegionEditor({
  meshes,
  original,
  regions,
  usage,
  saveOptions,
  onSave,
  onCancel,
  error,
  saving,
}: {
  meshes: BaseMesh[];
  original: ModelRegion | null;
  regions: ModelRegion[];
  usage: number;
  saveOptions: ReactNode;
  onSave: (region?: ModelRegion) => void;
  onCancel: () => void;
  error: string;
  saving: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const [name, setName] = useState(() => {
    if (original) return original.id.replaceAll('_', ' ');
    let i = 1;
    while (regions.some((item) => item.id === `Region_${i}`)) i++;
    return `Region ${i}`;
  });
  const [key, setKey] = useState(() => {
    if (original?.mesh) return original.mesh;
    return [...meshes].sort((a, b) => b.triangleCount - a.triangleCount)[0]!.key;
  });
  const [ranges, setRanges] = useState(original?.triangles ?? '');
  const [painted, setPainted] = useState<Set<number>>();
  const [deleting, setDeleting] = useState(false);
  const mesh = meshes.find((item) => item.key === key);
  const selection = useMemo(() => {
    if (painted) return { faces: painted, error: '' };
    try {
      const faces = mesh && ranges ? decodeTriangles(ranges, mesh.triangleCount) : new Set<number>();
      return { faces, error: '' };
    } catch (reason) {
      return { faces: new Set<number>(), error: (reason as Error).message };
    }
  }, [mesh, ranges, painted]);
  const id = name.replaceAll(' ', '_');
  const region = { id, mesh: key, triangles: ranges };
  let problem = selection.error;
  if (!name.trim() || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    problem = 'Use a name with letters A–Z, numbers, spaces, hyphens or underscores.';
  } else if (regions.some((item) => item.id === id && item.id !== original?.id)) {
    problem = 'That region name is taken. Choose another.';
  } else if (!mesh) {
    problem = 'This mesh is no longer available. Choose a new mesh and select faces again.';
  }
  return createPortal(
    <dialog
      className="model-region-dialog"
      aria-labelledby="model-region-title"
      ref={dialog}
      onCancel={(event) => {
        if (saving) event.preventDefault();
        else onCancel();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <h2 id="model-region-title">{original ? 'Edit region' : 'New region'}</h2>
        <p>{usage ? `Used by ${usage} ${usage === 1 ? 'part' : 'parts'} in this representation. Editing creates a new region set.` :
          'Save a selection to use it on any part of this model.'}</p>
      </header>
      <div className="region-fields">
        <label>
          Region name
          <input value={name} maxLength={64} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          Base mesh
          <select
            value={key}
            onChange={(event) => {
              setKey(event.target.value);
              setPainted(undefined);
              setRanges('');
            }}
          >
            {!mesh && <option value={key} disabled>Missing mesh</option>}
            {meshes.map((item) => <option value={item.key} key={item.key}>{item.label}</option>)}
          </select>
        </label>
      </div>
      {mesh && (
        <RegionViewport
          key={key}
          mesh={mesh.mesh}
          faces={selection.faces}
          onChange={(text, faces) => {
            setPainted(faces);
            setRanges(text);
          }}
        />
      )}
      <div className="region-summary">
        <strong>{selection.faces.size.toLocaleString()} faces selected</strong>
      </div>
      <details>
        <summary>Manual triangle ranges</summary>
        <label>
          Zero-based, in ascending order (for example 0-7,10,13-20)
          <textarea
            rows={2}
            value={ranges}
            spellCheck={false}
            onChange={(event) => {
              setPainted(undefined);
              setRanges(event.target.value);
            }}
          />
        </label>
      </details>
      {saveOptions}
      {(problem || error) && <p role="alert">{problem || error}</p>}
      {deleting ? (
        <footer>
          <p>Delete this region? Parts with no other targets will switch to Overlay.</p>
          <button type="button" disabled={saving} onClick={() => setDeleting(false)}>Keep</button>
          <button type="button" disabled={saving} className="region-delete" onClick={() => onSave()}>Delete</button>
        </footer>
      ) : (
        <footer>
          {original && (
            <button type="button" disabled={saving} className="region-delete" onClick={() => setDeleting(true)}>
              Delete region
            </button>
          )}
          <button type="button" disabled={saving} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className="region-save"
            disabled={saving || !!problem || !selection.faces.size}
            onClick={() => onSave(region)}
          >
            Save region
          </button>
        </footer>
      )}
    </dialog>,
    document.body,
  );
}
