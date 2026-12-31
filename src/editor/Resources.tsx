import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Braces,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Folder,
  FolderPlus,
  Plus,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { LuaCodeEditor } from '../components/declarative/LuaCodeEditor';
import { entity, type Prefab, type Properties, type Script, type Value } from '../engine/scene';
import { type GameLibrary } from '../engine/gameplay/library';
import type { Session } from '../engine/session';
import { imageData } from '../host';
import { imageKey, readMaterials, rectangle, maps } from '../engine/materials';
import { Yam } from '../render/mesh';
import { UploadFiles, type Props } from './fields';
import { ScopeBar } from './SharedLibraryModal';
import { loadSharedLibrary, saveSharedLibrary } from './sharedLibraryClient';
import { endDrag, getDrag, readDrag, startDrag } from './dnd';
import { CreateScriptDialog, DeleteScriptDialog, RenameScriptDialog } from './ScriptDialogs';
import { DEFAULT_LUA_TEMPLATE, type ScriptTemplateId } from './scriptTemplates';
import {
  attachScriptToEntity,
  baseName,
  buildFolderTree,
  createScript,
  deleteScript,
  findScriptDependencies,
  joinVirtualPath,
  normalizeScriptKey,
  renameScript,
  validateScriptKey,
  type FolderNode,
} from './vfs';

export { DEFAULT_LUA_TEMPLATE };

export function beginPlacement(s: Session, prefab: Prefab, ref?: string, pin?: import('../resources/catalog').Ref) {
  s.access.edit('editor.entities');
  s.shelf = 'Scene';
  s.placement = { prefab, ref, pin };
  s.scale = prefab.nodes[0].transform.scale;
  s.rotation = prefab.nodes[0].transform.yaw;
  s.notify();
}

export async function importYamAsset(s: Session, [file]: File[]) {
  const z = s.zone;
  const source = await file.text(),
    model = Yam.fromYaml(source);
  const id = file.name.replace(/\.ya?ml$/i, '');
  if (Object.hasOwn(z.assets, id) && !confirm('Replace ' + id + '?')) return;
  if (s.zone !== z) throw Error('Zone changed during import');
  s.change('assets', { ...z.assets, [id]: { kind: 'yam', source } }, 'editor.entities');
  beginPlacement(s, { name: id, nodes: [entity(id, {}, id)] });
  s.toast(id + ' · ' + model.layers.length + ' layers · ' + model.animations.size + ' clips');
}

export async function importAtlasAssets(s: Session, files: File[]) {
  const z = s.zone;
  const images = { ...z.library.images },
    surfaces = z.library.surfaces.slice();
  for (const file of files.filter((f) => f.type.startsWith('image/')))
    images[imageKey(file.name)] = await imageData(file);
  const docs = files.filter((f) => /\.ya?ml$/i.test(f.name));
  if (!docs.length) throw Error('Select a material YAML file with its atlas images');
  let added = 0;
  const roles = { base: 0, resource: 0, cover: 0, effect: 0 };
  for (const file of docs)
    for (const m of readMaterials(await file.text())) {
      for (const r of [...Object.values(m.faces), ...(m.variants ?? [])]) {
        const { color } = maps(r, images);
        if (!color) throw Error('Include ' + r.texture + ' with the YAML');
        const img = new Image();
        img.src = color;
        await img.decode();
        rectangle(r, img.width, img.height);
        rectangle(r, img.width, img.height, true);
      }
      const index = surfaces.findIndex((v) => v.id === m.id);
      if (index < 0) surfaces.push(m);
      else surfaces[index] = m;
      roles[m.role]++;
      added++;
    }
  if (s.zone !== z) throw Error('Zone changed during import');
  s.change('library', { images, surfaces }, 'editor.entities');
  s.toast(
    `Imported ${added} materials (${roles.base} base, ${roles.resource} resource, ${roles.cover} cover, ${roles.effect} effect)`,
  );
}

type ScriptMenu = { x: number; y: number; key: string };

function PropertyDefaultsEditor({
  defaultsJson,
  descriptions,
  onChange,
  onChangeDescriptions,
  disabled,
}: {
  defaultsJson: string;
  descriptions: Record<string, string>;
  onChange: (nextJson: string) => void;
  onChangeDescriptions: (nextDescriptions: Record<string, string>) => void;
  disabled: boolean;
}) {
  const [jsonMode, setJsonMode] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newType, setNewType] = useState<'string' | 'number' | 'boolean'>('string');

  const parsed = useMemo<{ ok: true; value: Properties } | { ok: false; error: string }>(() => {
    try {
      const obj = JSON.parse(defaultsJson || '{}');
      if (
        !obj ||
        Array.isArray(obj) ||
        typeof obj !== 'object' ||
        Object.values(obj).some((v) => !['boolean', 'number', 'string'].includes(typeof v))
      ) {
        return { ok: false, error: 'Must be an object of strings, numbers, or booleans.' };
      }
      return { ok: true, value: obj as Properties };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }, [defaultsJson]);

  const commitObj = (next: Properties) => onChange(JSON.stringify(next, null, 2));

  const setEntry = (key: string, val: Value) => {
    if (!parsed.ok) return;
    commitObj({ ...parsed.value, [key]: val });
  };

  const removeEntry = (key: string) => {
    if (!parsed.ok) return;
    const next = { ...parsed.value };
    delete next[key];
    commitObj(next);
    if (Object.hasOwn(descriptions, key)) {
      const nextDesc = { ...descriptions };
      delete nextDesc[key];
      onChangeDescriptions(nextDesc);
    }
  };

  const changeType = (key: string, type: 'string' | 'number' | 'boolean') => {
    if (!parsed.ok) return;
    const cur = parsed.value[key];
    const nextVal: Value =
      type === 'number'
        ? Number.isFinite(Number(cur))
          ? Number(cur)
          : 0
        : type === 'boolean'
          ? Boolean(cur)
          : String(cur);
    setEntry(key, nextVal);
  };

  const addEntry = () => {
    if (!parsed.ok) return;
    const key = newKey.trim();
    if (!key || Object.hasOwn(parsed.value, key)) return;
    const val: Value = newType === 'number' ? 0 : newType === 'boolean' ? false : '';
    commitObj({ ...parsed.value, [key]: val });
    setNewKey('');
  };

  return (
    <div className="lua-props">
      <div className="lua-props-head">
        <span>
          <SlidersHorizontal /> Property defaults
        </span>
        <button
          type="button"
          className={jsonMode ? 'chosen' : ''}
          onClick={() => setJsonMode((v) => !v)}
          title={jsonMode ? 'Switch to visual property editor' : 'Edit raw JSON'}
        >
          <Braces />
          {jsonMode ? 'Visual' : 'JSON'}
        </button>
      </div>
      {jsonMode || !parsed.ok ? (
        <div className="lua-props-json">
          {!parsed.ok && <p className="lua-props-err">{parsed.error}</p>}
          <textarea
            aria-label="Property defaults"
            rows={8}
            disabled={disabled}
            value={defaultsJson}
            onChange={(e) => onChange(e.target.value)}
          />
        </div>
      ) : (
        <div className="lua-props-list">
          {Object.entries(parsed.value).length === 0 && (
            <p className="lua-props-empty">No default properties declared.</p>
          )}
          {Object.entries(parsed.value).map(([k, v]) => {
            const type = typeof v as 'string' | 'number' | 'boolean';
            return (
              <div className="lua-prop-row" key={k}>
                <div className="lua-prop-top">
                  <strong>{k}</strong>
                  <select
                    aria-label={k + ' type'}
                    disabled={disabled}
                    value={type}
                    onChange={(e) => changeType(k, e.target.value as 'string' | 'number' | 'boolean')}
                  >
                    <option value="string">string</option>
                    <option value="number">number</option>
                    <option value="boolean">bool</option>
                  </select>
                  <button
                    type="button"
                    className="danger"
                    title={'Remove ' + k}
                    disabled={disabled}
                    onClick={() => removeEntry(k)}
                  >
                    <X />
                  </button>
                </div>
                {type === 'boolean' ? (
                  <label>
                    Default
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={v as boolean}
                      onChange={(e) => setEntry(k, e.target.checked)}
                    />
                  </label>
                ) : type === 'number' ? (
                  <input
                    type="number"
                    step="any"
                    aria-label={k + ' default'}
                    disabled={disabled}
                    value={v as number}
                    onChange={(e) => setEntry(k, Number(e.target.value))}
                  />
                ) : (
                  <input
                    type="text"
                    aria-label={k + ' default'}
                    disabled={disabled}
                    value={v as string}
                    onChange={(e) => setEntry(k, e.target.value)}
                  />
                )}
                <input
                  type="text"
                  className="lua-prop-desc"
                  aria-label={k + ' description'}
                  placeholder="Description (optional caption in Inspector)"
                  disabled={disabled}
                  value={descriptions[k] ?? ''}
                  onChange={(e) => {
                    const next = { ...descriptions };
                    if (e.target.value) next[k] = e.target.value;
                    else delete next[k];
                    onChangeDescriptions(next);
                  }}
                />
              </div>
            );
          })}
          {!disabled && (
            <div className="lua-prop-add">
              <input
                type="text"
                placeholder="Property name"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addEntry();
                  }
                }}
              />
              <div className="row">
                <select
                  aria-label="New property type"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as 'string' | 'number' | 'boolean')}
                >
                  <option value="string">string</option>
                  <option value="number">number</option>
                  <option value="boolean">bool</option>
                </select>
                <button
                  type="button"
                  disabled={!newKey.trim() || Object.hasOwn(parsed.value, newKey.trim())}
                  onClick={addEntry}
                >
                  <Plus /> Add
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Scripts({
  s,
  activeScript,
  onSelectScript,
  onOpenSharedLibs,
}: Props & {
  activeScript?: string;
  onSelectScript?: (key: string) => void;
  onOpenSharedLibs?: () => void;
}) {
  const attachedRefs = s.zone.libraryRefs ?? [];
  const [scope, setScope] = useState<'local' | string>('local');
  const [sharedLib, setSharedLib] = useState<GameLibrary | null>(null);
  const activeScope = scope === 'local' || attachedRefs.includes(scope) ? scope : 'local';
  const isShared = activeScope !== 'local';

  useEffect(() => {
    if (!isShared) {
      setSharedLib(null);
      return;
    }
    let alive = true;
    void loadSharedLibrary(s, activeScope)
      .then((loaded) => {
        if (alive) setSharedLib(loaded);
      })
      .catch((err) => s.error(err));
    return () => {
      alive = false;
    };
  }, [s, activeScope, isShared]);

  const scripts = isShared ? (sharedLib?.scripts ?? {}) : s.zone.scripts;
  const commitScripts = (nextScripts: Record<string, Script>) => {
    if (isShared && sharedLib) {
      const updated: GameLibrary = { ...sharedLib, scripts: nextScripts };
      setSharedLib(updated);
      void saveSharedLibrary(s, activeScope, updated)
        .then((out) => {
          s.toast(`Saved shared scripts (${activeScope})` + (out.warning ? ` · ${out.warning}` : ''));
        })
        .catch((err) => s.error(err));
      return;
    }
    s.change('scripts', nextScripts, 'editor.scripts');
  };
  const scriptKeys = Object.keys(scripts);
  const [filter, setFilter] = useState('');
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));
  const initialScriptId =
    activeScript && Object.hasOwn(scripts, activeScript)
      ? activeScript
      : s.current?.scripts.find((a) => Object.hasOwn(scripts, a.script))?.script ?? '';
  const [openTabs, setOpenTabs] = useState<string[]>(() => (initialScriptId ? [initialScriptId] : []));
  const [internalId, setInternalId] = useState<string>(() => initialScriptId);
  const [showProps, setShowProps] = useState(true);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null);
  const [menu, setMenu] = useState<ScriptMenu | null>(null);
  const [createDialog, setCreateDialog] = useState<{ templateId?: ScriptTemplateId } | null>(null);
  const [deleteKey, setDeleteKey] = useState<string | null>(null);
  const [pendingRename, setPendingRename] = useState<{ oldKey: string; newKey: string } | null>(null);
  const renameRef = useRef<HTMLInputElement>(null);

  // The active script is always one of the open tabs; with no tabs open, nothing is active.
  const requested = activeScript || internalId;
  const activeId = Object.hasOwn(scripts, requested)
    ? requested
    : openTabs.find((t) => Object.hasOwn(scripts, t)) ?? '';

  useEffect(() => {
    if (!activeId) return;
    setOpenTabs((prev) => {
      const cleaned = prev.filter((t) => Object.hasOwn(scripts, t));
      if (!cleaned.includes(activeId)) return [...cleaned, activeId];
      return cleaned.length === prev.length ? prev : cleaned;
    });
  }, [activeId, scripts]);

  const renamingKey = renaming?.key ?? null;
  useEffect(() => {
    if (renamingKey) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renamingKey]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const choose = (key: string) => {
    if (!key) return;
    setInternalId(key);
    onSelectScript?.(key);
    setOpenTabs((prev) => (prev.includes(key) ? prev : [...prev.filter((t) => Object.hasOwn(scripts, t)), key]));
  };

  const closeTab = (key: string) => {
    const live = openTabs.filter((t) => Object.hasOwn(scripts, t));
    const idx = live.indexOf(key);
    const next = live.filter((t) => t !== key);
    setOpenTabs(next);
    if (activeId === key) {
      const fallback = next[Math.min(idx, next.length - 1)] ?? '';
      setInternalId(fallback);
      onSelectScript?.(fallback);
    }
  };

  const normalizeDescriptions = (raw?: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!raw) return out;
    for (const [k, v] of Object.entries(raw)) {
      const trimmed = typeof v === 'string' ? v.trim() : '';
      if (trimmed) out[k] = trimmed;
    }
    return out;
  };
  const sameDescriptions = (a?: Record<string, string>, b?: Record<string, string>) => {
    const na = normalizeDescriptions(a);
    const nb = normalizeDescriptions(b);
    const ka = Object.keys(na).sort();
    const kb = Object.keys(nb).sort();
    if (ka.length !== kb.length) return false;
    return ka.every((k, i) => k === kb[i] && na[k] === nb[k]);
  };
  const script = activeId ? scripts[activeId] : undefined;
  const { source, defaults, descriptions } = activeId
    ? (!isShared && s.drafts.get(activeId)
        ? {
            source: s.drafts.get(activeId)!.source,
            defaults: s.drafts.get(activeId)!.defaults,
            descriptions: s.drafts.get(activeId)!.descriptions ?? script?.propertyDescriptions ?? {},
          }
        : {
            source: script?.source ?? '',
            defaults: JSON.stringify(script?.defaults ?? {}, null, 2),
            descriptions: script?.propertyDescriptions ?? {},
          })
    : { source: '', defaults: '{}', descriptions: {} };
  const dirty = !isShared && !!activeId && s.drafts.has(activeId);

  const draft = (
    nextSource: string,
    nextDefaults: string,
    nextDescriptions: Record<string, string> = descriptions,
  ) => {
    if (!activeId || !script) return;
    s.access.edit('editor.scripts');
    if (isShared) {
      try {
        const parsed = JSON.parse(nextDefaults || '{}') as Properties;
        const cleaned = normalizeDescriptions(nextDescriptions);
        const pruned: Record<string, string> = {};
        for (const [k, v] of Object.entries(cleaned)) {
          if (Object.hasOwn(parsed, k)) pruned[k] = v;
        }
        const nextScript: Script = { ...script, source: nextSource, defaults: parsed };
        if (Object.keys(pruned).length) nextScript.propertyDescriptions = pruned;
        else delete nextScript.propertyDescriptions;
        commitScripts({ ...scripts, [activeId]: nextScript });
      } catch {
        // Defer saving shared defaults until JSON is valid.
      }
      return;
    }
    if (
      nextSource === script.source &&
      nextDefaults === JSON.stringify(script.defaults, null, 2) &&
      sameDescriptions(nextDescriptions, script.propertyDescriptions)
    )
      s.drafts.delete(activeId);
    else s.drafts.set(activeId, { source: nextSource, defaults: nextDefaults, descriptions: nextDescriptions });
    s.notify();
  };

  const save = () => {
    if (isShared) {
      commitScripts({ ...scripts });
      return;
    }
    if (s.applyDrafts()) s.toast('Applied scripts to the zone');
  };

  const importLuaScript = (src: string, original: string) => {
    const stem = normalizeScriptKey(original) || 'Imported.lua';
    let key = stem;
    let i = 2;
    while (Object.hasOwn(scripts, key)) {
      const clean = stem.replace(/\.lua$/i, '');
      key = `${clean}_${i++}.lua`;
    }
    const imported: Script = {
      source: src,
      defaults: {},
      kind: 'behaviour',
      audience: 'client',
    };
    try {
      if (isShared) commitScripts({ ...scripts, [key]: imported });
      else createScript(s, key, imported);
      choose(key);
    } catch (err) {
      s.error(err);
    }
  };

  const duplicateScript = (key: string) => {
    const src = scripts[key];
    if (!src) return;
    const parts = key.split('/');
    const file = parts.pop()!;
    const folder = parts.join('/');
    const stem = file.replace(/\.lua$/i, '');
    let candidate = joinVirtualPath(folder, stem + 'Copy.lua');
    let i = 2;
    while (Object.hasOwn(scripts, candidate)) {
      candidate = joinVirtualPath(folder, `${stem}Copy${i++}.lua`);
    }
    const nextScripts = { ...scripts, [candidate]: structuredClone(src) };
    if (isShared) commitScripts(nextScripts);
    else s.change('scripts', nextScripts, 'editor.scripts');
    choose(candidate);
  };

  const renameSharedOrLocal = (key: string, rawTarget: string): string => {
    if (!isShared) return renameScript(s, key, rawTarget);
    const nextKey = normalizeScriptKey(rawTarget);
    if (!nextKey || nextKey === key) return key;
    const check = validateScriptKey(nextKey, scripts);
    if (check.error || !check.key) throw Error(check.error ?? 'Invalid script name');
    const nextScripts: Record<string, Script> = {};
    for (const [k, v] of Object.entries(scripts)) {
      nextScripts[k === key ? check.key : k] = v;
    }
    commitScripts(nextScripts);
    return check.key;
  };

  const executeRename = (oldKey: string, target: string) => {
    try {
      const next = renameSharedOrLocal(oldKey, target);
      setOpenTabs((prev) => prev.map((t) => (t === oldKey ? next : t)));
      if (activeId === oldKey) {
        setInternalId(next);
        onSelectScript?.(next);
      }
      s.toast('Renamed to ' + next);
    } catch (err) {
      s.error(err);
    }
  };

  const requestRename = (oldKey: string, rawTarget: string) => {
    const target = normalizeScriptKey(rawTarget);
    if (!target || target === oldKey) return;
    const check = validateScriptKey(target, scripts);
    if (check.error || !check.key) {
      s.error(Error(check.error ?? 'Invalid script name'));
      return;
    }
    if (!isShared) {
      const deps = findScriptDependencies(s.zone, oldKey);
      if (deps.total > 0) {
        setPendingRename({ oldKey, newKey: check.key });
        return;
      }
    }
    executeRename(oldKey, check.key);
  };

  const commitRename = () => {
    if (!renaming) return;
    const { key, value } = renaming;
    setRenaming(null);
    requestRename(key, value);
  };

  const confirmDeleteScript = (key: string) => {
    try {
      if (isShared) {
        const next = { ...scripts };
        delete next[key];
        commitScripts(next);
      } else {
        deleteScript(s, key);
      }
      closeTab(key);
      s.toast('Deleted ' + key);
    } catch (err) {
      s.error(err);
    }
  };

  const addFolder = () => {
    const name = prompt('New script folder (e.g. Gameplay or AI/Enemies)')?.trim();
    if (!name) return;
    const clean = name.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    setExtraFolders((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setExpanded((prev) => new Set([...prev, '', clean]));
  };

  const moveScriptToFolder = (scriptKey: string, folderPath: string) => {
    const target = joinVirtualPath(folderPath, baseName(scriptKey));
    if (target === scriptKey) return;
    requestRename(scriptKey, target);
  };

  const trimmed = filter.trim().toLowerCase();
  const visibleKeys = useMemo(
    () => scriptKeys.filter((k) => !trimmed || k.toLowerCase().includes(trimmed)).sort(),
    [scriptKeys, trimmed],
  );
  const folderTree = useMemo(
    () => buildFolderTree('', 'Scripts', visibleKeys, trimmed ? [] : extraFolders),
    [visibleKeys, extraFolders, trimmed],
  );

  const scriptsInFolder = (folderPath: string) =>
    visibleKeys.filter((k) => {
      const parts = k.replaceAll('\\', '/').split('/').filter(Boolean);
      const dir = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
      return dir === folderPath;
    });

  const renderFolder = (node: FolderNode, depth = 0): React.ReactNode => {
    const isRoot = node.path === '';
    const isOpen = isRoot || !!trimmed || expanded.has(node.path);
    const items = scriptsInFolder(node.path);
    const isDrop = dropFolder === node.path;
    return (
      <div key={node.path || '__root__'}>
        {!isRoot && (
          <div
            className={'lua-tree-folder ' + (isDrop ? 'drop-target' : '')}
            style={{ paddingLeft: depth * 12 }}
            onDragOver={(e) => {
              const d = getDrag();
              if (d?.kind === 'script') {
                e.preventDefault();
                setDropFolder(node.path);
              }
            }}
            onDragLeave={() => setDropFolder((cur) => (cur === node.path ? null : cur))}
            onDrop={(e) => {
              e.preventDefault();
              setDropFolder(null);
              const d = readDrag(e);
              if (d?.kind === 'script') moveScriptToFolder(d.id, node.path);
            }}
            onClick={() => {
              const next = new Set(expanded);
              isOpen ? next.delete(node.path) : next.add(node.path);
              setExpanded(next);
            }}
          >
            {isOpen ? <ChevronDown /> : <ChevronRight />}
            <Folder />
            <span>{node.name}</span>
            <small>{node.count}</small>
          </div>
        )}
        {isOpen && (
          <>
            {node.children.map((child) => renderFolder(child, isRoot ? 0 : depth + 1))}
            {items.map((key) => {
              const isDirty = s.drafts.has(key);
              const meta = scripts[key];
              const isServer = meta?.audience === 'server';
              const isShared = meta?.audience === 'shared';
              const kindBadge =
                meta?.kind === 'init'
                  ? 'INIT'
                  : meta?.kind === 'main'
                    ? 'MAIN'
                    : meta?.kind === 'module'
                      ? 'MOD'
                      : '';
              const isActive = key === activeId;
              const isRenaming = renaming?.key === key;
              return (
                <div
                  key={key}
                  className={'lua-tree-file ' + (isActive ? 'chosen' : '')}
                  style={{ paddingLeft: (isRoot ? 0 : depth + 1) * 12 + 4 }}
                  draggable={!isRenaming}
                  onDragStart={(e) => startDrag(e, { kind: 'script', id: key })}
                  onDragEnd={endDrag}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ x: e.clientX, y: e.clientY, key });
                  }}
                >
                  {isRenaming ? (
                    <input
                      ref={renameRef}
                      className="inline-rename"
                      value={renaming.value}
                      onChange={(e) => setRenaming({ key, value: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenaming(null);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => choose(key)}
                      title={key + (isServer ? ' (server only)' : ' (client)')}
                    >
                      <FileCode2 />
                      <span>
                        {baseName(key)}
                        {isDirty ? ' *' : ''}
                      </span>
                      {kindBadge && <em className="badge-srv">{kindBadge}</em>}
                      {isServer && <em className="badge-srv">SRV</em>}
                      {isShared && <em className="badge-srv">SHR</em>}
                    </button>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
    );
  };

  const canEditScripts = s.access.can('editor.scripts');
  return (
    <fieldset className="lua-workspace" disabled={!canEditScripts}>
      <div
        className={'lua-tree ' + (dropFolder === '' ? 'drop-target' : '')}
        onDragOver={(e) => {
          const d = getDrag();
          if (d?.kind === 'script') {
            e.preventDefault();
            setDropFolder('');
          }
        }}
        onDragLeave={() => setDropFolder((cur) => (cur === '' ? null : cur))}
        onDrop={(e) => {
          e.preventDefault();
          setDropFolder(null);
          const d = readDrag(e);
          if (d?.kind === 'script') moveScriptToFolder(d.id, '');
        }}
      >
        <div className="title">
          <h2>Scripts</h2>
          <div className="row">
            <button
              type="button"
              title="New script"
              aria-label="New script"
              onClick={() => setCreateDialog({ templateId: 'behaviour-interact' })}
            >
              <Plus />
            </button>
            <button
              type="button"
              title="New folder"
              aria-label="New script folder"
              onClick={addFolder}
            >
              <FolderPlus />
            </button>
          </div>
        </div>
        <input
          type="search"
          placeholder="Filter scripts…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
          <button
            type="button"
            title="New init.lua"
            onClick={() => setCreateDialog({ templateId: 'init' })}
          >
            init
          </button>
          <button
            type="button"
            title="New main.lua"
            onClick={() => setCreateDialog({ templateId: 'main' })}
          >
            main
          </button>
          <button
            type="button"
            title="New server/main.lua"
            onClick={() => setCreateDialog({ templateId: 'server-main' })}
          >
            srv main
          </button>
          <button
            type="button"
            title="New Lua module"
            onClick={() => setCreateDialog({ templateId: 'module' })}
          >
            module
          </button>
        </div>
        <UploadFiles
          label="Import .lua"
          s={s}
          accept=".lua"
          read={async ([f]) => importLuaScript(await f.text(), f.name)}
        />
        <div className="lua-tree-list">
          {visibleKeys.length || extraFolders.length ? (
            renderFolder(folderTree)
          ) : (
            <p>No scripts yet. Click + to create one.</p>
          )}
        </div>
      </div>

      <div className="lua-main">
        {onOpenSharedLibs && (
          <ScopeBar s={s} scope={activeScope} onChange={setScope} onManage={onOpenSharedLibs} />
        )}
        <div className="lua-tabs" role="tablist" aria-label="Open scripts">
          {openTabs
            .filter((t) => Object.hasOwn(scripts, t))
            .map((key) => (
              <div
                key={key}
                role="tab"
                aria-selected={key === activeId}
                className={'lua-tab ' + (key === activeId ? 'active' : '')}
                onClick={() => choose(key)}
                title={key}
              >
                <FileCode2 />
                <span>
                  {baseName(key)}
                  {s.drafts.has(key) ? ' *' : ''}
                </span>
                <button
                  type="button"
                  aria-label={'Close ' + baseName(key)}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(key);
                  }}
                >
                  <X />
                </button>
              </div>
            ))}
        </div>

        {script ? (
          <>
            <div className="lua-toolbar">
              <span className="lua-path" title={activeId}>
                Scripts / {activeId.split('/').join(' / ')}
                {dirty ? ' *' : ''}
              </span>
              {!isShared &&
                (() => {
                  const deps = findScriptDependencies(s.zone, activeId);
                  const otherEntities = s.current
                    ? deps.entities.filter((ent) => ent.id !== s.current!.id)
                    : deps.entities;
                  const usedByOther = otherEntities.length > 0 || deps.prefabs.length > 0;
                  const tooltipParts: string[] = [];
                  if (deps.entities.length) {
                    tooltipParts.push('Entities: ' + deps.entities.map((ent) => ent.name).join(', '));
                  }
                  if (deps.prefabs.length) {
                    tooltipParts.push('Prefabs: ' + deps.prefabs.map((pf) => pf.name).join(', '));
                  }
                  const tooltip = tooltipParts.length
                    ? tooltipParts.join('\n')
                    : 'Not referenced by any entity or prefab in this zone.';
                  return (
                    <span
                      className={
                        'lua-usage-badge' +
                        (usedByOther ? ' warn' : deps.total > 0 ? ' active' : '')
                      }
                      title={tooltip}
                    >
                      {deps.total === 0
                        ? 'Unused'
                        : `Used by ${deps.total} ${deps.total === 1 ? 'ref' : 'refs'}`}
                    </span>
                  );
                })()}
              {script.profile === 'restricted' || s.zone.imports?.[activeId] ? (
                <label className="lua-check" title="Restricted Lua uses the shared VM">
                  <input
                    type="checkbox"
                    checked={s.approved(activeId) && !dirty}
                    disabled={dirty || !s.access.can('developer.execute') || script.audience === 'server'}
                    onChange={(e) => s.approve(activeId, e.target.checked)}
                  />
                  Allow in playtest
                </label>
              ) : (
                <>
                  <select
                    aria-label="Script kind"
                    value={script.kind ?? 'behaviour'}
                    onChange={(e) =>
                      commitScripts({
                        ...scripts,
                        [activeId]: {
                          ...script,
                          kind: e.target.value as 'behaviour' | 'init' | 'main' | 'module',
                        },
                      })
                    }
                  >
                    <option value="behaviour">Behaviour</option>
                    <option value="init">Init</option>
                    <option value="main">Main</option>
                    <option value="module">Module</option>
                  </select>
                  <div className="segmented" role="group" aria-label="Execution side">
                    {(['client', 'shared', 'server'] as const).map((side) => (
                      <button
                        type="button"
                        key={side}
                        className={(script.audience ?? 'client') === side ? 'chosen' : ''}
                        onClick={() =>
                          commitScripts({ ...scripts, [activeId]: { ...script, audience: side } })
                        }
                      >
                        {side === 'client' ? 'Client' : side === 'shared' ? 'Shared' : 'Server'}
                      </button>
                    ))}
                  </div>
                </>
              )}
              <button
                type="button"
                className={dirty ? 'primary' : ''}
                onClick={save}
                title="Apply all script changes (Ctrl+S saves zone)"
              >
                <Save />
                Apply
              </button>
              {(script.kind ?? 'behaviour') === 'behaviour' && (
                <button
                  type="button"
                  disabled={!s.current || !s.access.can('editor.entities')}
                  onClick={() => attachScriptToEntity(s, s.current!.id, activeId)}
                  title={
                    s.current ? `Attach to ${s.current.name}` : 'Select an entity in Scene to attach'
                  }
                >
                  <FileCode2 />
                  Attach
                </button>
              )}
              <button
                type="button"
                className={showProps ? 'chosen' : ''}
                onClick={() => setShowProps((v) => !v)}
                title="Toggle property defaults panel"
              >
                <SlidersHorizontal />
              </button>
            </div>

            <div className="lua-editor-split">
              <div className="lua-code-wrap">
                <LuaCodeEditor
                  key={activeId}
                  value={source}
                  height="100%"
                  onChange={(v) => draft(v, defaults, descriptions)}
                  onSubmit={() => void s.save().catch(s.error)}
                  readOnly={!canEditScripts}
                />
              </div>
              {showProps && (
                <PropertyDefaultsEditor
                  defaultsJson={defaults}
                  descriptions={descriptions}
                  onChange={(nextDefaults) => draft(source, nextDefaults, descriptions)}
                  onChangeDescriptions={(nextDescriptions) => draft(source, defaults, nextDescriptions)}
                  disabled={!canEditScripts}
                />
              )}
            </div>
          </>
        ) : (
          <div className="lua-empty">
            <FileCode2 size={32} />
            <p>Select a script from the tree or create a new one.</p>
            <button
              type="button"
              className="primary"
              onClick={() => setCreateDialog({ templateId: 'behaviour-interact' })}
            >
              <Plus /> New script
            </button>
          </div>
        )}
      </div>

      {menu && (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 180),
            top: Math.min(menu.y, window.innerHeight - 170),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              choose(menu.key);
              setMenu(null);
            }}
          >
            <FileCode2 /> Open
          </button>
          <button
            type="button"
            onClick={() => {
              setRenaming({ key: menu.key, value: menu.key });
              setMenu(null);
            }}
          >
            Rename / Move
          </button>
          <button
            type="button"
            onClick={() => {
              duplicateScript(menu.key);
              setMenu(null);
            }}
          >
            <Copy /> Duplicate
          </button>
          {s.current && (
            <button
              type="button"
              onClick={() => {
                attachScriptToEntity(s, s.current!.id, menu.key);
                setMenu(null);
              }}
            >
              Attach to {s.current.name}
            </button>
          )}
          <hr />
          <button
            type="button"
            className="danger"
            onClick={() => {
              setDeleteKey(menu.key);
              setMenu(null);
            }}
          >
            <Trash2 /> Delete
          </button>
        </div>
      )}

      <CreateScriptDialog
        open={createDialog !== null}
        onClose={() => setCreateDialog(null)}
        existingKeys={scripts}
        mode="create"
        initialTemplateId={createDialog?.templateId}
        onCreate={({ key, script }) => {
          try {
            if (isShared) commitScripts({ ...scripts, [key]: script });
            else createScript(s, key, script);
            choose(key);
            s.toast('Created ' + key);
          } catch (err) {
            s.error(err);
          }
        }}
      />

      <RenameScriptDialog
        pending={pendingRename}
        currentEntityId={s.current?.id}
        dependencies={
          pendingRename && !isShared
            ? findScriptDependencies(s.zone, pendingRename.oldKey)
            : { entities: [], prefabs: [], total: 0 }
        }
        onClose={() => setPendingRename(null)}
        onConfirm={executeRename}
      />

      <DeleteScriptDialog
        scriptKey={deleteKey}
        isShared={isShared}
        dependencies={
          deleteKey && !isShared
            ? findScriptDependencies(s.zone, deleteKey)
            : { entities: [], prefabs: [], total: 0 }
        }
        onClose={() => setDeleteKey(null)}
        onConfirm={confirmDeleteScript}
      />
    </fieldset>
  );
}
