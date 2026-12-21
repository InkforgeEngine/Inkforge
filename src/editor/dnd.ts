import type { DragEvent } from 'react';
import type { TerrainLayer } from '../engine/terrain';

export type DragPayload =
  | { kind: 'entity'; id: string }
  | { kind: 'prefab'; id: string }
  | { kind: 'model'; id: string }
  | { kind: 'script'; id: string }
  | { kind: 'material'; index: number; layer: TerrainLayer }
  | { kind: 'catalog'; id: string };

export const DRAG_MIME = 'application/x-inkforge-drag';

let activeDrag: DragPayload | undefined;

export function startDrag(e: DragEvent, payload: DragPayload) {
  activeDrag = payload;
  try {
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
    e.dataTransfer.setData('text/plain', payload.kind === 'material' ? String(payload.index) : payload.id);
    e.dataTransfer.effectAllowed = payload.kind === 'entity' ? 'move' : 'copyMove';
  } catch {
    // Synthetic or restricted drag events may disallow setData.
  }
}

export function getDrag(): DragPayload | undefined {
  return activeDrag;
}

export function readDrag(e: DragEvent | globalThis.DragEvent): DragPayload | undefined {
  if (activeDrag) return activeDrag;
  try {
    const raw = e.dataTransfer?.getData(DRAG_MIME);
    if (raw) return JSON.parse(raw) as DragPayload;
  } catch {
    // Ignore invalid drag payload.
  }
  return undefined;
}

export function endDrag() {
  activeDrag = undefined;
}
