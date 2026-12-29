import { parse, stringify } from 'yaml';
import type { UiPanelType } from '../ui/declarative/compiler';
import type { UiDocumentMeta } from '../ui/declarative/contracts';

export interface StructuredUiDoc {
  raw: Record<string, unknown>;
  preservedConstructs: string[];
}

export interface HierarchyEntry {
  path: number[];
  key: string;
  depth: number;
  type: string;
  label: string;
  id?: string;
  isComponentUse: boolean;
  canHaveChildren: boolean;
}

const CONTAINER_TYPES = new Set([
  'window',
  'panel',
  'row',
  'column',
  'grid',
  'scroll',
  'section',
  'tabs',
  'tab',
  'footer',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function scanAdvancedConstructs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) scanAdvancedConstructs(item, out);
    return;
  }
  if (!isRecord(node)) return;
  if (typeof node.use === 'string') out.add('use');
  if (node.slots !== undefined) out.add('slots');
  if (Object.keys(node).length === 1 && 'param' in node) out.add('param');
  for (const val of Object.values(node)) scanAdvancedConstructs(val, out);
}

export function parseStructuredUiDocument(
  yamlText: string,
): { ok: true; doc: StructuredUiDoc } | { ok: false; error: string } {
  try {
    const parsed = parse(yamlText);
    if (!isRecord(parsed)) {
      return { ok: false, error: 'Document root must be a YAML mapping.' };
    }
    if (!isRecord(parsed.panel)) {
      return { ok: false, error: 'Structured editor requires a root `panel` mapping.' };
    }
    const found = new Set<string>();
    if (parsed.imports !== undefined) found.add('imports');
    if (parsed.components !== undefined) {
      found.add('components');
      scanAdvancedConstructs(parsed.components, found);
    }
    scanAdvancedConstructs(parsed.panel, found);
    return {
      ok: true,
      doc: {
        raw: structuredClone(parsed),
        preservedConstructs: [...found],
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function serializeStructuredUiDocument(doc: StructuredUiDoc): string {
  return stringify(doc.raw, { indent: 2, lineWidth: 100 });
}

export function getNodeAtPath(
  doc: StructuredUiDoc,
  path: readonly number[],
): Record<string, unknown> | undefined {
  let current: unknown = doc.raw.panel;
  for (const idx of path) {
    if (!isRecord(current) || !Array.isArray(current.children)) return undefined;
    current = current.children[idx];
  }
  return isRecord(current) ? current : undefined;
}

function nodeLabel(node: Record<string, unknown>): string {
  if (typeof node.use === 'string') return `use: ${node.use}`;
  if (isRecord(node.props)) {
    const label = node.props.label ?? node.props.title ?? node.props.text ?? node.props.action;
    if (typeof label === 'string' && label.trim()) return label.trim();
    if (isRecord(label)) {
      if (typeof label.bind === 'string') return `{bind: ${label.bind}}`;
      if (typeof label.local === 'string') return `{local: ${label.local}}`;
    }
  }
  if (typeof node.id === 'string') return node.id;
  return '';
}

export function listHierarchy(doc: StructuredUiDoc): HierarchyEntry[] {
  const entries: HierarchyEntry[] = [];
  const walk = (node: unknown, path: number[], depth: number) => {
    if (!isRecord(node)) return;
    const isUse = typeof node.use === 'string';
    const type = isUse ? 'use' : typeof node.type === 'string' ? node.type : 'panel';
    entries.push({
      path: [...path],
      key: path.length ? path.join('.') : 'root',
      depth,
      type,
      label: nodeLabel(node),
      ...(typeof node.id === 'string' ? { id: node.id } : {}),
      isComponentUse: isUse,
      canHaveChildren: !isUse && CONTAINER_TYPES.has(type),
    });
    if (Array.isArray(node.children)) {
      node.children.forEach((child, idx) => walk(child, [...path, idx], depth + 1));
    }
  };
  walk(doc.raw.panel, [], 0);
  return entries;
}

function cloneDoc(doc: StructuredUiDoc): StructuredUiDoc {
  return {
    raw: structuredClone(doc.raw),
    preservedConstructs: [...doc.preservedConstructs],
  };
}

function defaultPropsForType(type: UiPanelType): Record<string, unknown> {
  switch (type) {
    case 'text':
      return { text: 'New label' };
    case 'badge':
      return { text: 'Status', variant: 'gold' };
    case 'progress':
      return { label: 'Progress', value: 50, max: 100 };
    case 'timer':
      return { label: 'Time', remainingSec: 45, warnAtSec: 10 };
    case 'button':
      return { label: 'Action', variant: 'secondary' };
    case 'image':
      return { resource: '', width: 32, height: 32 };
    case 'icon':
      return { name: 'star' };
    case 'row':
    case 'column':
      return { gap: 8 };
    case 'panel':
      return { padding: 10, gap: 8 };
    case 'window':
      return { title: 'Panel', width: 360 };
    default:
      return {};
  }
}

export function addChildNode(
  doc: StructuredUiDoc,
  parentPath: readonly number[],
  type: UiPanelType,
): { doc: StructuredUiDoc; newPath: number[] } {
  const next = cloneDoc(doc);
  const parent = getNodeAtPath(next, parentPath);
  if (!parent) return { doc, newPath: [...parentPath] };
  const children: unknown[] = Array.isArray(parent.children) ? parent.children : [];
  parent.children = children;
  const child: Record<string, unknown> = { type, props: defaultPropsForType(type) };
  if (CONTAINER_TYPES.has(type)) child.children = [];
  const idx = children.length;
  children.push(child);
  return { doc: next, newPath: [...parentPath, idx] };
}

export function removeNode(doc: StructuredUiDoc, path: readonly number[]): StructuredUiDoc {
  if (path.length === 0) return doc; // Cannot remove root panel.
  const next = cloneDoc(doc);
  const parent = getNodeAtPath(next, path.slice(0, -1));
  if (!parent || !Array.isArray(parent.children)) return doc;
  parent.children.splice(path[path.length - 1], 1);
  return next;
}

export function moveNode(
  doc: StructuredUiDoc,
  path: readonly number[],
  delta: -1 | 1,
): { doc: StructuredUiDoc; newPath: number[] } {
  if (path.length === 0) return { doc, newPath: [] };
  const idx = path[path.length - 1];
  const target = idx + delta;
  const next = cloneDoc(doc);
  const parent = getNodeAtPath(next, path.slice(0, -1));
  if (!parent || !Array.isArray(parent.children)) return { doc, newPath: [...path] };
  if (target < 0 || target >= parent.children.length) return { doc, newPath: [...path] };
  const [moved] = parent.children.splice(idx, 1);
  parent.children.splice(target, 0, moved);
  return { doc: next, newPath: [...path.slice(0, -1), target] };
}

export function setNodeProp(
  doc: StructuredUiDoc,
  path: readonly number[],
  key: string,
  value: unknown,
): StructuredUiDoc {
  const next = cloneDoc(doc);
  const node = getNodeAtPath(next, path);
  if (!node) return doc;
  const props: Record<string, unknown> = isRecord(node.props) ? node.props : {};
  node.props = props;
  if (value === undefined) delete props[key];
  else props[key] = value;
  return next;
}

export function updateDocumentMeta(
  doc: StructuredUiDoc,
  patch: Partial<UiDocumentMeta>,
): StructuredUiDoc {
  const next = cloneDoc(doc);
  next.raw.format = 1;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next.raw[k];
    else next.raw[k] = v;
  }
  return next;
}

export function listDeclaredActions(doc: StructuredUiDoc): string[] {
  if (!Array.isArray(doc.raw.actions)) return [];
  return doc.raw.actions
    .map((a) => (isRecord(a) && typeof a.id === 'string' ? a.id : ''))
    .filter(Boolean);
}

export function addDeclaredAction(doc: StructuredUiDoc, actionId: string): StructuredUiDoc {
  const trimmed = actionId.trim();
  if (!trimmed || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(trimmed)) return doc;
  const next = cloneDoc(doc);
  const actions = Array.isArray(next.raw.actions) ? next.raw.actions : [];
  if (actions.some((a) => isRecord(a) && a.id === trimmed)) return doc;
  actions.push({ id: trimmed, payload: {} });
  next.raw.actions = actions;
  return next;
}

export function removeDeclaredAction(doc: StructuredUiDoc, actionId: string): StructuredUiDoc {
  const next = cloneDoc(doc);
  if (!Array.isArray(next.raw.actions)) return doc;
  next.raw.actions = next.raw.actions.filter((a) => !(isRecord(a) && a.id === actionId));
  return next;
}

export function collectBindKeys(node: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectBindKeys(item, out);
  } else if (isRecord(node)) {
    if (Object.keys(node).length === 1 && typeof node.bind === 'string') {
      out.add(node.bind);
    } else {
      for (const v of Object.values(node)) collectBindKeys(v, out);
    }
  }
  return [...out].sort();
}
