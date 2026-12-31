import type { Entity, Prefab, Script } from '../engine/scene';
import type { Session } from '../engine/session';
import type { Zone } from '../engine/world';

const RESERVED_SCRIPT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export interface ScriptDependencies {
  entities: { id: string; name: string }[];
  prefabs: { id: string; name: string }[];
  total: number;
}

export function normalizeScriptKey(rawKey: string): string {
  return rawKey.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').trim();
}

export function validateScriptKey(
  rawKey: string,
  existing: Record<string, Script>,
): { key?: string; error?: string } {
  const key = normalizeScriptKey(rawKey);
  if (!key) return { error: 'Script name cannot be empty.' };
  const segments = key.split('/').filter(Boolean);
  if (!segments.length) return { error: 'Script name cannot be empty.' };
  if (segments.some((seg) => RESERVED_SCRIPT_KEYS.has(seg))) {
    return { error: 'Script name uses a reserved identifier.' };
  }
  if (Object.hasOwn(existing, key)) {
    return { error: `A script named "${key}" already exists.` };
  }
  return { key };
}

/** Find all entities and prefabs in a zone referencing a script key. */
export function findScriptDependencies(zone: Zone, scriptKey: string): ScriptDependencies {
  const entities: { id: string; name: string }[] = [];
  for (const e of zone.entities) {
    if (e.scripts.some((a) => a.script === scriptKey)) {
      entities.push({ id: e.id, name: e.name || e.id });
    }
  }
  const prefabs: { id: string; name: string }[] = [];
  for (const [id, p] of Object.entries(zone.prefabs)) {
    if (p.nodes.some((n) => n.scripts.some((a) => a.script === scriptKey))) {
      prefabs.push({ id, name: p.name || id });
    }
  }
  return { entities, prefabs, total: entities.length + prefabs.length };
}

/** Create a new script resource with validation, undo/redo history, and remote delta sync. */
export function createScript(s: Session, rawKey: string, script: Script): string {
  s.access.edit('editor.scripts');
  const check = validateScriptKey(rawKey, s.zone.scripts);
  if (check.error || !check.key) throw Error(check.error ?? 'Invalid script name');
  s.change(
    'scripts',
    { ...s.zone.scripts, [check.key]: structuredClone(script) },
    'editor.scripts',
  );
  return check.key;
}

export type FolderNode = {
  path: string;
  name: string;
  children: FolderNode[];
  count: number;
};

/** Build a sorted folder tree from '/'-separated virtual paths. */
export function buildFolderTree(
  rootPath: string,
  rootName: string,
  paths: string[],
  extraFolders: Iterable<string> = [],
): FolderNode {
  const root: FolderNode = { path: rootPath, name: rootName, children: [], count: 0 };
  const map = new Map<string, FolderNode>([[rootPath, root]]);

  const ensureFolder = (segments: string[]) => {
    let cur = root;
    let curPath = rootPath;
    for (const raw of segments) {
      const seg = raw.trim();
      if (!seg) continue;
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let next = map.get(curPath);
      if (!next) {
        next = { path: curPath, name: seg, children: [], count: 0 };
        map.set(curPath, next);
        cur.children.push(next);
      }
      cur = next;
    }
    return cur;
  };

  for (const extra of extraFolders) {
    const rel =
      rootPath && extra.startsWith(rootPath + '/')
        ? extra.slice(rootPath.length + 1)
        : extra === rootPath
          ? ''
          : extra;
    if (rel) ensureFolder(rel.split('/'));
  }

  for (const p of paths) {
    const segments = splitPath(p);
    const folderSegments = segments.slice(0, -1);
    let cur = root;
    cur.count++;
    let curPath = rootPath;
    for (const seg of folderSegments) {
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let next = map.get(curPath);
      if (!next) {
        next = { path: curPath, name: seg, children: [], count: 0 };
        map.set(curPath, next);
        cur.children.push(next);
      }
      next.count++;
      cur = next;
    }
  }

  const sort = (node: FolderNode) => {
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    for (const c of node.children) sort(c);
  };
  sort(root);
  return root;
}

/** Split a virtual asset or namespace ID (supports ':' as a folder boundary). */
export function splitPath(id: string): string[] {
  return id
    .replaceAll('\\', '/')
    .replaceAll(':', '/')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function baseName(id: string): string {
  const parts = splitPath(id);
  return parts.length ? parts[parts.length - 1] : id;
}

export function dirPath(id: string): string {
  const parts = splitPath(id);
  return parts.length > 1 ? parts.slice(0, -1).join('/') : '';
}

export function scriptFolderPath(scriptKey: string): string {
  const parts = scriptKey.replaceAll('\\', '/').split('/').filter(Boolean);
  return parts.length > 1 ? 'Scripts/' + parts.slice(0, -1).join('/') : 'Scripts';
}

export function modelFolderPath(modelKey: string): string {
  const d = dirPath(modelKey);
  return d ? 'Models/' + d : 'Models';
}

export function prefabFolderPath(prefabName: string): string {
  const parts = prefabName.replaceAll('\\', '/').split('/').filter(Boolean);
  return parts.length > 1 ? 'Prefabs/' + parts.slice(0, -1).join('/') : 'Prefabs';
}

export function joinVirtualPath(folder: string, name: string): string {
  const cleanFolder = folder.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const cleanName = name.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  return cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName;
}

function updateScriptRefsInNodes(nodes: Entity[], oldKey: string, newKey?: string): Entity[] {
  return nodes.map((e) => {
    if (!e.scripts.some((a) => a.script === oldKey)) return e;
    const scripts =
      newKey === undefined
        ? e.scripts.filter((a) => a.script !== oldKey)
        : e.scripts.map((a) => (a.script === oldKey ? { ...a, script: newKey } : a));
    return { ...e, scripts };
  });
}

function updateMeshRefsInNodes(nodes: Entity[], oldKey: string, newKey?: string): Entity[] {
  return nodes.map((e) => (e.mesh === oldKey ? { ...e, mesh: newKey } : e));
}

function updatePrefabs(
  prefabs: Zone['prefabs'],
  updater: (nodes: Entity[]) => Entity[],
): Zone['prefabs'] {
  const next: Zone['prefabs'] = {};
  for (const [id, p] of Object.entries(prefabs)) {
    const nodes = updater(p.nodes);
    next[id] = nodes === p.nodes ? p : { ...p, nodes };
  }
  return next;
}

/** Rename/move a script atomically across zone.scripts, entities, prefabs, imports, and drafts. */
export function renameScript(s: Session, oldKey: string, rawNewKey: string): string {
  s.access.edit('editor.scripts');
  const newKey = normalizeScriptKey(rawNewKey);
  if (!newKey) throw Error('Script name cannot be empty');
  if (newKey === oldKey) return oldKey;
  if (!Object.hasOwn(s.zone.scripts, oldKey)) throw Error('Unknown script: ' + oldKey);
  const check = validateScriptKey(newKey, s.zone.scripts);
  if (check.error) throw Error(check.error);

  const prevScripts = s.zone.scripts;
  const prevEntities = s.zone.entities;
  const prevPrefabs = s.zone.prefabs;
  const prevImports = s.zone.imports;
  const prevDraft = s.drafts.get(oldKey);

  const nextScripts: Zone['scripts'] = {};
  for (const [k, v] of Object.entries(prevScripts)) {
    nextScripts[k === oldKey ? newKey : k] = v;
  }
  let nextImports = prevImports;
  if (prevImports && Object.hasOwn(prevImports, oldKey)) {
    nextImports = {};
    for (const [k, v] of Object.entries(prevImports)) {
      nextImports[k === oldKey ? newKey : k] = v;
    }
  }
  const nextEntities = updateScriptRefsInNodes(prevEntities, oldKey, newKey);
  const nextPrefabs = updatePrefabs(prevPrefabs, (nodes) => updateScriptRefsInNodes(nodes, oldKey, newKey));

  const apply = () => {
    s.zone.scripts = nextScripts;
    s.zone.entities = nextEntities;
    s.zone.prefabs = nextPrefabs;
    if (nextImports !== prevImports) s.zone.imports = nextImports;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(nextEntities);
    if (prevDraft) {
      s.drafts.delete(oldKey);
      s.drafts.set(newKey, prevDraft);
    }
  };
  const revert = () => {
    s.zone.scripts = prevScripts;
    s.zone.entities = prevEntities;
    s.zone.prefabs = prevPrefabs;
    if (nextImports !== prevImports) s.zone.imports = prevImports;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(prevEntities);
    if (prevDraft) {
      s.drafts.delete(newKey);
      s.drafts.set(oldKey, prevDraft);
    }
  };
  apply();
  s.history.commit({ grant: 'editor.scripts', apply, revert }, true);
  if (s.remoteAuthor) {
    s.emitRemoteDelta({ kind: 'scripts', upsert: { [newKey]: nextScripts[newKey] }, remove: [oldKey] });
    const changed = nextEntities.filter((e, i) => e !== prevEntities[i]);
    if (changed.length) s.emitRemoteDelta({ kind: 'entities', upsert: changed });
    s.emitRemoteDelta({ kind: 'prefabs', upsert: nextPrefabs });
  }
  s.notify();
  return newKey;
}

/** Delete a script atomically, detaching it from all entities and prefabs. */
export function deleteScript(s: Session, key: string) {
  s.access.edit('editor.scripts');
  if (!Object.hasOwn(s.zone.scripts, key)) return;

  const prevScripts = s.zone.scripts;
  const prevEntities = s.zone.entities;
  const prevPrefabs = s.zone.prefabs;
  const prevDraft = s.drafts.get(key);

  const nextScripts = { ...prevScripts };
  delete nextScripts[key];
  const nextEntities = updateScriptRefsInNodes(prevEntities, key, undefined);
  const nextPrefabs = updatePrefabs(prevPrefabs, (nodes) => updateScriptRefsInNodes(nodes, key, undefined));

  const apply = () => {
    s.zone.scripts = nextScripts;
    s.zone.entities = nextEntities;
    s.zone.prefabs = nextPrefabs;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(nextEntities);
    s.drafts.delete(key);
  };
  const revert = () => {
    s.zone.scripts = prevScripts;
    s.zone.entities = prevEntities;
    s.zone.prefabs = prevPrefabs;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(prevEntities);
    if (prevDraft) s.drafts.set(key, prevDraft);
  };
  apply();
  s.history.commit({ grant: 'editor.scripts', apply, revert }, true);
  if (s.remoteAuthor) {
    s.emitRemoteDelta({ kind: 'scripts', remove: [key] });
    const changed = nextEntities.filter((e, i) => e !== prevEntities[i]);
    if (changed.length) s.emitRemoteDelta({ kind: 'entities', upsert: changed });
    s.emitRemoteDelta({ kind: 'prefabs', upsert: nextPrefabs });
  }
  s.notify();
}

/** Rename/move a model asset atomically across zone.assets, entities, and prefabs. */
export function renameModel(s: Session, oldKey: string, rawNewKey: string): string {
  s.access.edit('editor.entities');
  const newKey = rawNewKey.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').trim();
  if (!newKey) throw Error('Model name cannot be empty');
  if (newKey === oldKey) return oldKey;
  if (!Object.hasOwn(s.zone.assets, oldKey)) throw Error('Unknown model: ' + oldKey);
  if (Object.hasOwn(s.zone.assets, newKey)) throw Error('A model already exists at ' + newKey);

  const prevAssets = s.zone.assets;
  const prevEntities = s.zone.entities;
  const prevPrefabs = s.zone.prefabs;

  const nextAssets: Zone['assets'] = {};
  for (const [k, v] of Object.entries(prevAssets)) {
    nextAssets[k === oldKey ? newKey : k] = v;
  }
  const nextEntities = updateMeshRefsInNodes(prevEntities, oldKey, newKey);
  const nextPrefabs = updatePrefabs(prevPrefabs, (nodes) => updateMeshRefsInNodes(nodes, oldKey, newKey));

  const apply = () => {
    s.zone.assets = nextAssets;
    s.zone.entities = nextEntities;
    s.zone.prefabs = nextPrefabs;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(nextEntities);
  };
  const revert = () => {
    s.zone.assets = prevAssets;
    s.zone.entities = prevEntities;
    s.zone.prefabs = prevPrefabs;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(prevEntities);
  };
  apply();
  s.history.commit({ grant: 'editor.entities', apply, revert }, true);
  if (s.remoteAuthor) {
    s.emitRemoteDelta({ kind: 'assets', upsert: { [newKey]: nextAssets[newKey] }, remove: [oldKey] });
    const changed = nextEntities.filter((e, i) => e !== prevEntities[i]);
    if (changed.length) s.emitRemoteDelta({ kind: 'entities', upsert: changed });
    s.emitRemoteDelta({ kind: 'prefabs', upsert: nextPrefabs });
  }
  s.notify();
  return newKey;
}

/** Delete a model asset atomically, clearing mesh references from entities and prefabs. */
export function deleteModel(s: Session, key: string) {
  s.access.edit('editor.entities');
  if (!Object.hasOwn(s.zone.assets, key)) return;

  const prevAssets = s.zone.assets;
  const prevEntities = s.zone.entities;
  const prevPrefabs = s.zone.prefabs;

  const nextAssets = { ...prevAssets };
  delete nextAssets[key];
  const nextEntities = updateMeshRefsInNodes(prevEntities, key, undefined);
  const nextPrefabs = updatePrefabs(prevPrefabs, (nodes) => updateMeshRefsInNodes(nodes, key, undefined));

  const apply = () => {
    s.zone.assets = nextAssets;
    s.zone.entities = nextEntities;
    s.zone.prefabs = nextPrefabs;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(nextEntities);
  };
  const revert = () => {
    s.zone.assets = prevAssets;
    s.zone.entities = prevEntities;
    s.zone.prefabs = prevPrefabs;
    s.scene = new (s.scene.constructor as new (nodes: Entity[]) => typeof s.scene)(prevEntities);
  };
  apply();
  s.history.commit({ grant: 'editor.entities', apply, revert }, true);
  if (s.remoteAuthor) {
    s.emitRemoteDelta({ kind: 'assets', remove: [key] });
    const changed = nextEntities.filter((e, i) => e !== prevEntities[i]);
    if (changed.length) s.emitRemoteDelta({ kind: 'entities', upsert: changed });
    s.emitRemoteDelta({ kind: 'prefabs', upsert: nextPrefabs });
  }
  s.notify();
}

export function renamePrefab(s: Session, id: string, rawName: string) {
  const name = rawName.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').trim();
  if (!name) throw Error('Prefab name cannot be empty');
  const existing = s.zone.prefabs[id];
  if (!existing) throw Error('Unknown prefab');
  if (existing.name === name) return;
  s.change('prefabs', { ...s.zone.prefabs, [id]: { ...existing, name } as Prefab }, 'editor.entities');
}

export function deletePrefab(s: Session, id: string) {
  if (!Object.hasOwn(s.zone.prefabs, id)) return;
  s.deletePrefabSource(id);
}

export function attachScriptToEntity(s: Session, entityId: string, scriptId: string) {
  const target = s.scene.nodes.get(entityId);
  if (!target) return;
  if (!Object.hasOwn(s.zone.scripts, scriptId)) return;
  if (target.scripts.some((a) => a.script === scriptId)) {
    s.toast(`${baseName(scriptId)} is already attached to ${target.name}`);
    return;
  }
  s.editId(entityId, { scripts: [...target.scripts, { script: scriptId, props: {} }] });
  s.toast(`Attached ${baseName(scriptId)} to ${target.name}`);
}
