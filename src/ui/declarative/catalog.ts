import type { UiDocument } from './compiler';

export const UI_ANCHORS = [
  'viewport-top',
  'viewport-left',
  'viewport-right',
  'viewport-bottom',
] as const;

export type UiAnchorName = typeof UI_ANCHORS[number];

const UI_ANCHOR_SET = new Set<string>(UI_ANCHORS);

export function isUiAnchor(name: string): name is UiAnchorName {
  return UI_ANCHOR_SET.has(name);
}

/** Hosts may register their own declarative UI documents at runtime. */
export const PREDEFINED_UI_DOCUMENTS: Readonly<Record<string, UiDocument>> = Object.freeze({});
