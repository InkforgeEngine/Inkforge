import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Boxes,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileCode2,
  FilePlus2,
  Folder,
  FolderPlus,
  Globe,
  LayoutGrid,
  List,
  PackageOpen,
  Plus,
  Terminal,
  Trash2,
} from 'lucide-react';
import { entity } from '../engine/scene';
import { prefabSourceFor } from '../engine/prefab';
import { surfaceRole } from '../engine/materials';
import { effectiveZone, librariesFor } from '../engine/gameplay/library';
import type { Session } from '../engine/session';
import { reference, type Descriptor } from '../resources/catalog';
import type { ContentResourceSummary } from '../../Server/packages/shared/content';
import { labelFromId } from './ResourcePicker';
import { RepresentationDialog } from './RepresentationDialog';
import { UiLayoutDialog } from './UiLayoutDialog';
import { copyToSharedLibrary } from './sharedLibraryClient';
import type { TerrainLayer } from '../engine/terrain';
import { UploadFiles } from './fields';
import { endDrag, getDrag, readDrag, startDrag } from './dnd';
import { CreateScriptDialog, DeleteScriptDialog, RenameScriptDialog } from './ScriptDialogs';
import {
  baseName,
  buildFolderTree,
  createScript as createScriptHelper,
  deleteModel,
  deletePrefab,
  deleteScript,
  findScriptDependencies,
  joinVirtualPath,
  modelFolderPath,
  normalizeScriptKey,
  prefabFolderPath,
  renameModel,
  renamePrefab,
  renameScript,
  scriptFolderPath,
  validateScriptKey,
  type FolderNode,
} from './vfs';
import {
  beginPlacement,
  importAtlasAssets,
  importYamAsset,
} from './Resources';

export type DockTab = 'Project' | 'Catalog' | 'Console';

type TileItem =
  | { kind: 'folder'; id: string; label: string; badge: string }
  | { kind: 'prefab'; id: string; label: string; fullPath: string; badge: string; shared?: boolean }
  | { kind: 'model'; id: string; label: string; fullPath: string; badge: string; shared?: boolean }
  | { kind: 'script'; id: string; label: string; fullPath: string; badge: string; dirty: boolean; shared?: boolean }
  | { kind: 'ui'; id: string; label: string; fullPath: string; badge: string }
  | { kind: 'material'; id: string; index: number; layer: TerrainLayer; label: string; tint: string; badge: string }
  | { kind: 'palette'; id: string; label: string; tint: string; badge: string; shared?: boolean };

type TileMenu = { x: number; y: number; item: Exclude<TileItem, { kind: 'folder' | 'material' | 'palette' | 'ui' }> };

export function ProjectDock({
  s,
  tab,
  setTab,
  collapsed,
  setCollapsed,
  height,
  onResizeStart,
  onOpenScript,
  onOpenMaterial,
  onOpenSharedLibs,
}: {
  s: Session;
  tab: DockTab;
  setTab: (next: DockTab) => void;
  collapsed: boolean;
  setCollapsed: (next: boolean) => void;
  height: number;
  onResizeStart: (e: React.PointerEvent) => void;
  onOpenScript: (key: string) => void;
  onOpenMaterial?: (id?: string) => void;
  onOpenSharedLibs?: () => void;
}) {
  const z = s.zone;
  const eff = effectiveZone(z);
  const sharedLibs = librariesFor(z) ?? [];
  const [projectFolder, setProjectFolder] = useState('');
  const [editingRepresentation, setEditingRepresentation] = useState(false);
  const [editingUi, setEditingUi] = useState<string | null | undefined>(undefined);
  const [catalogFolder, setCatalogFolder] = useState('');
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));
  const [query, setQuery] = useState('');
  const [catalogQuery, setCatalogQuery] = useState('');
  const [gatewayQuery, setGatewayQuery] = useState('');
  const [gatewayKind, setGatewayKind] = useState('');
  const [gatewayPage, setGatewayPage] = useState(0);
  const [gatewayItems, setGatewayItems] = useState<ContentResourceSummary[]>([]);
  const [gatewayTotal, setGatewayTotal] = useState(0);
  const [gatewayLoading, setGatewayLoading] = useState(false);
  const [gatewayError, setGatewayError] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [pending, setPending] = useState('');
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ kind: 'prefab' | 'model' | 'script'; id: string; value: string } | null>(null);
  const [menu, setMenu] = useState<TileMenu | null>(null);
  const [createScriptOpen, setCreateScriptOpen] = useState(false);
  const [deleteScriptKey, setDeleteScriptKey] = useState<string | null>(null);
  const [pendingRenameScript, setPendingRenameScript] = useState<{ oldKey: string; newKey: string } | null>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLPreElement>(null);

  const renamingTarget = renaming ? `${renaming.kind}:${renaming.id}` : null;
  useEffect(() => {
    if (renamingTarget) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renamingTarget]);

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

  useEffect(() => {
    if (tab === 'Console' && !collapsed && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [tab, collapsed, s.logs.length]);

  const projectPaths = useMemo(() => {
    const out: string[] = [];
    for (const p of Object.values(eff.prefabs)) out.push(joinVirtualPath('Prefabs', p.name));
    for (const id of Object.keys(eff.assets)) out.push(joinVirtualPath('Models', id));
    for (const id of Object.keys(eff.scripts)) out.push(joinVirtualPath('Scripts', id));
    for (const ui of z.uiResources ?? []) out.push(joinVirtualPath('UI', ui.title || ui.id));
    for (const m of eff.library.palette ?? []) {
      out.push(`Materials/Palette/${m.name}`);
    }
    for (const m of eff.library.surfaces) {
      const role = surfaceRole(m);
      const label = role[0].toUpperCase() + role.slice(1);
      out.push(`Materials/${label}/${m.name}`);
    }
    return out;
  }, [eff.prefabs, eff.assets, eff.scripts, z.uiResources, eff.library.palette, eff.library.surfaces]);

  const projectTree = useMemo(
    () =>
      buildFolderTree('', 'project://', projectPaths, [
        'Prefabs',
        'Models',
        'Scripts',
        'Materials/Palette',
        'Materials/Base',
        'Materials/Resource',
        'Materials/Cover',
        'Materials/Effect',
        ...extraFolders,
      ]),
    [projectPaths, extraFolders],
  );

  const catalogAll = useMemo(
    () => s.resources.list().filter((d) => d.kind !== 'zone' && !z.imports?.[d.id]),
    [s.resources, z.imports, s.version],
  );
  const gatewayCatalog = s.gatewayContent?.catalog;
  const gatewayIds = useMemo(
    () => new Set(gatewayCatalog?.resources.map((d) => d.id) ?? []),
    [gatewayCatalog],
  );
  const localCatalogAll = useMemo(
    () =>
      catalogAll.filter(
        (d) =>
          !gatewayIds.has(d.id) &&
          (!s.remoteAuthor?.space?.pocket ||
            (d.id.startsWith('engine:') &&
              d.kind === 'model' &&
              d.capabilities?.gltf?.capabilities.renderable !== false)),
      ),
    [catalogAll, gatewayIds, s.remoteAuthor?.space?.pocket],
  );
  const catalogTree = useMemo(
    () => buildFolderTree('', 'catalog://', localCatalogAll.map((d) => d.id)),
    [localCatalogAll],
  );
  const gatewaySession = s.gatewayContent;
  const gatewayCatalogRevision = gatewayCatalog?.revision;
  useEffect(() => {
    if (tab !== 'Catalog' || !gatewaySession || gatewaySession.invalidated) {
      if (!gatewaySession) {
        setGatewayItems([]);
        setGatewayTotal(0);
      }
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      setGatewayLoading(true);
      setGatewayError('');
      void gatewaySession
        .list({
          passive: !!s.remoteAuthor?.space?.pocket,
          ...(gatewayKind ? { kind: gatewayKind as ContentResourceSummary['kind'] } : {}),
          ...(gatewayQuery.trim() ? { q: gatewayQuery.trim() } : {}),
          includeDrafts: true,
          limit: 50,
          offset: gatewayPage * 50,
        })
        .then((result) => {
          if (!active || s.gatewayContent !== gatewaySession) return;
          setGatewayItems(result.resources);
          setGatewayTotal(result.total);
        })
        .catch((err) => {
          if (!active || s.gatewayContent !== gatewaySession) return;
          setGatewayItems([]);
          setGatewayTotal(0);
          setGatewayError((err as Error).message);
        })
        .finally(() => {
          if (active) setGatewayLoading(false);
        });
    }, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    tab,
    gatewaySession,
    gatewayCatalogRevision,
    gatewayKind,
    gatewayQuery,
    gatewayPage,
    s.gatewayContent,
  ]);

  const findNode = (root: FolderNode, path: string): FolderNode | undefined => {
    if (root.path === path) return root;
    for (const c of root.children) {
      const hit = findNode(c, path);
      if (hit) return hit;
    }
    return undefined;
  };

  const canDropOnProjectFolder = (targetFolder: string) => {
    const d = getDrag();
    if (!d) return false;
    if (d.kind === 'script') return targetFolder === 'Scripts' || targetFolder.startsWith('Scripts/');
    if (d.kind === 'model') return targetFolder === 'Models' || targetFolder.startsWith('Models/');
    if (d.kind === 'prefab') return targetFolder === 'Prefabs' || targetFolder.startsWith('Prefabs/');
    return false;
  };

  const handleDropOnProjectFolder = (e: React.DragEvent, targetFolder: string) => {
    e.preventDefault();
    setDropFolder(null);
    const d = readDrag(e);
    if (!d) return;
    try {
      if (d.kind === 'script' && (targetFolder === 'Scripts' || targetFolder.startsWith('Scripts/'))) {
        const sub = targetFolder === 'Scripts' ? '' : targetFolder.slice('Scripts/'.length);
        const target = joinVirtualPath(sub, baseName(d.id));
        if (target !== d.id) {
          const check = validateScriptKey(target, z.scripts);
          if (check.error || !check.key) throw Error(check.error ?? 'Invalid script name');
          if (findScriptDependencies(z, d.id).total > 0) {
            setPendingRenameScript({ oldKey: d.id, newKey: check.key });
          } else {
            const next = renameScript(s, d.id, check.key);
            s.toast('Moved ' + next);
          }
        }
      } else if (d.kind === 'model' && (targetFolder === 'Models' || targetFolder.startsWith('Models/'))) {
        const sub = targetFolder === 'Models' ? '' : targetFolder.slice('Models/'.length);
        const next = renameModel(s, d.id, joinVirtualPath(sub, baseName(d.id)));
        s.toast('Moved ' + next);
      } else if (d.kind === 'prefab' && (targetFolder === 'Prefabs' || targetFolder.startsWith('Prefabs/'))) {
        const p = z.prefabs[d.id];
        if (!p) return;
        const sub = targetFolder === 'Prefabs' ? '' : targetFolder.slice('Prefabs/'.length);
        const next = joinVirtualPath(sub, baseName(p.name));
        renamePrefab(s, d.id, next);
        s.toast('Moved ' + next);
      }
    } catch (err) {
      s.error(err);
    }
  };

  const tiles = useMemo<TileItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: TileItem[] = [];
    const activeNode = findNode(projectTree, projectFolder) ?? projectTree;

    if (!q) {
      for (const child of activeNode.children) {
        out.push({
          kind: 'folder',
          id: child.path,
          label: child.name,
          badge: child.count ? String(child.count) : '',
        });
      }
    }

    const matchFolder = (itemFolder: string) => !projectFolder || itemFolder === projectFolder;

    for (const [id, p] of Object.entries(eff.prefabs)) {
      const folder = prefabFolderPath(p.name);
      const isShared = !Object.hasOwn(z.prefabs, id);
      if (q ? p.name.toLowerCase().includes(q) : matchFolder(folder)) {
        out.push({
          kind: 'prefab',
          id,
          label: projectFolder ? baseName(p.name) : p.name,
          fullPath: p.name,
          badge: isShared ? 'shared' : 'prefab',
          shared: isShared,
        });
      }
    }

    for (const [id, a] of Object.entries(eff.assets)) {
      const folder = modelFolderPath(id);
      const isShared = !Object.hasOwn(z.assets, id);
      if (q ? id.toLowerCase().includes(q) || a.kind.toLowerCase().includes(q) : matchFolder(folder)) {
        out.push({
          kind: 'model',
          id,
          label: projectFolder ? baseName(id) : id,
          fullPath: id,
          badge: isShared ? 'shared' : a.kind,
          shared: isShared,
        });
      }
    }

    for (const [id, sc] of Object.entries(eff.scripts)) {
      const folder = scriptFolderPath(id);
      const isShared = !Object.hasOwn(z.scripts, id);
      if (q ? id.toLowerCase().includes(q) : matchFolder(folder)) {
        out.push({
          kind: 'script',
          id,
          label: projectFolder ? baseName(id) : id,
          fullPath: id,
          badge: isShared ? 'shared' : sc.audience === 'server' ? 'server' : 'lua',
          dirty: !isShared && s.drafts.has(id),
          shared: isShared,
        });
      }
    }

    for (const ui of z.uiResources ?? []) {
      const label = ui.title || baseName(ui.id);
      if (q ? label.toLowerCase().includes(q) || ui.id.toLowerCase().includes(q) : matchFolder('UI')) {
        out.push({
          kind: 'ui',
          id: ui.id,
          label,
          fullPath: ui.id,
          badge: 'ui',
        });
      }
    }

    if (q || projectFolder === 'Materials/Palette') {
      const localPalIds = new Set((z.library.palette ?? []).map((m) => m.id));
      for (const m of eff.library.palette ?? []) {
        const isShared = !localPalIds.has(m.id);
        if (q ? m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) : true) {
          out.push({
            kind: 'palette',
            id: m.id,
            label: m.name,
            tint: m.tint ?? '#888',
            badge: isShared ? 'shared' : m.kind,
            shared: isShared,
          });
        }
      }
    }
    if (q || projectFolder.startsWith('Materials/')) {
      for (const [index, m] of z.library.surfaces.entries()) {
        const layer = surfaceRole(m);
        const cap = layer[0].toUpperCase() + layer.slice(1);
        const folder = 'Materials/' + cap;
        if (q ? m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) : folder === projectFolder) {
          out.push({
            kind: 'material',
            id: m.id,
            index,
            layer,
            label: m.name,
            tint: m.tint ?? '#fff',
            badge: layer,
          });
        }
      }
    }
    return out;
  }, [projectTree, projectFolder, query, z.prefabs, z.assets, z.scripts, z.uiResources, z.library.palette, z.library.surfaces, s.drafts]);

  const catalogItems = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return localCatalogAll.filter((d) => {
      if (q) return d.id.toLowerCase().includes(q) || d.kind.toLowerCase().includes(q);
      if (!catalogFolder) return true;
      const normalized = d.id.replaceAll('\\', '/').replaceAll(':', '/');
      return normalized.startsWith(catalogFolder + '/');
    });
  }, [localCatalogAll, catalogFolder, catalogQuery]);

  const placeReferenceDescriptor = async (descriptor: Descriptor) => {
    if (!s.access.can('editor.entities')) return;
    if (descriptor.id.startsWith('engine:')) {
      if (descriptor.kind === 'model') {
        const name = labelFromId(descriptor.id);
        beginPlacement(s, { name, nodes: [entity(name, {}, descriptor.id)] });
        s.notify();
      } else {
        s.toast('Engine-bundled resources are already available by reference.');
      }
      return;
    }
    const pinned = await s.ensureAuthoringResource(descriptor);
    if (pinned.kind === 'prefab') {
      const source = prefabSourceFor(s.zone, pinned.id, pinned);
      if (!source) throw Error(`Prefab source ${pinned.id} is not available in the authoring context`);
      beginPlacement(s, source.prefab, pinned.id, reference(pinned));
      s.toast(`Placing ${labelFromId(pinned.id)} by reference (rev ${pinned.revision})`);
    } else if (pinned.kind === 'model') {
      const name = labelFromId(pinned.id);
      beginPlacement(s, {
        name,
        nodes: [{ ...entity(name, {}, pinned.id), meshRef: reference(pinned) }],
      });
      s.toast(`Placing ${name} by reference (rev ${pinned.revision})`);
    } else if (pinned.kind === 'script') {
      const entity = s.current;
      if (entity) {
        s.edit({
          scripts: [...entity.scripts, { script: pinned.id, props: {} }],
        });
        s.toast(`Attached gateway script ${pinned.id} (rev ${pinned.revision})`);
      } else {
        s.toast(`Pinned script ${pinned.id}; select an entity and attach it from Behaviours.`);
      }
    } else if (pinned.kind === 'material') {
      const entity = s.current;
      if (entity?.solid) {
        s.edit({ solid: { ...entity.solid, material: pinned.id }, materialRef: reference(pinned) });
        s.toast(`Applied gateway material ${pinned.id} (rev ${pinned.revision})`);
      } else {
        s.toast(`Pinned material ${pinned.id} (rev ${pinned.revision})`);
      }
    } else if (pinned.kind === 'ui') {
      setEditingUi(pinned.id);
    } else {
      s.toast(`Attached ${pinned.kind} ${pinned.id} by reference (rev ${pinned.revision})`);
    }
    s.notify();
  };

  const placeGatewayItem = async (item: ContentResourceSummary) => {
    const session = s.gatewayContent;
    if (!session) return;
    if (item.kind === 'ui') {
      setEditingUi(item.id);
      return;
    }
    if (!item.publishedRevision) {
      s.toast(`Publish ${item.id} before placing it in an environment.`);
      return;
    }
    const exact = () =>
      session.catalog?.resources.find(
        (entry) => entry.id === item.id && entry.revision === item.publishedRevision,
      );
    let descriptor = exact();
    if (!descriptor) {
      await session.refreshCatalog().catch(() => undefined);
      descriptor = exact();
    }
    if (!descriptor) {
      throw Error(
        `Gateway catalog does not expose ${item.id} revision ${item.publishedRevision}; refresh and try again`,
      );
    }
    await placeReferenceDescriptor(descriptor);
  };

  const placeMountedCatalogItem = async (descriptor: Descriptor) => {
    if (descriptor.id.startsWith('engine:')) {
      await placeReferenceDescriptor(descriptor);
      return;
    }
    setPending(descriptor.id);
    try {
      await s.install(descriptor);
      if (descriptor.kind === 'prefab') {
        const source = prefabSourceFor(s.zone, descriptor.id);
        if (source) beginPlacement(s, source.prefab, descriptor.id);
      } else if (descriptor.kind === 'model') {
        beginPlacement(s, {
          name: labelFromId(descriptor.id),
          nodes: [entity(labelFromId(descriptor.id), {}, descriptor.id)],
        });
      }
      s.toast('Imported ' + descriptor.id);
    } finally {
      setPending('');
    }
  };

  const createFolder = () => {
    const parent =
      projectFolder.startsWith('Prefabs') ||
      projectFolder.startsWith('Models') ||
      projectFolder.startsWith('Scripts')
        ? projectFolder
        : 'Prefabs';
    const name = prompt(`New folder inside ${parent}/`)?.trim();
    if (!name) return;
    const path = joinVirtualPath(parent, name);
    setExtraFolders((prev) => (prev.includes(path) ? prev : [...prev, path]));
    setExpanded((prev) => new Set([...prev, '', parent, path]));
    setProjectFolder(path);
  };

  const scriptInitialFolder = projectFolder.startsWith('Scripts/')
    ? projectFolder.slice('Scripts/'.length)
    : '';

  const createScript = () => {
    setCreateScriptOpen(true);
  };

  const commitRename = () => {
    if (!renaming) return;
    const { kind, id, value } = renaming;
    setRenaming(null);
    const trimmed = value.trim();
    if (!trimmed) return;
    try {
      if (kind === 'script') {
        const target = normalizeScriptKey(trimmed);
        if (!target || target === id) return;
        const check = validateScriptKey(target, z.scripts);
        if (check.error || !check.key) throw Error(check.error ?? 'Invalid script name');
        if (findScriptDependencies(z, id).total > 0) {
          setPendingRenameScript({ oldKey: id, newKey: check.key });
        } else {
          renameScript(s, id, check.key);
        }
      } else if (kind === 'model') renameModel(s, id, trimmed);
      else renamePrefab(s, id, trimmed);
    } catch (err) {
      s.error(err);
    }
  };

  const renderFolderTree = (
    node: FolderNode,
    selected: string,
    onSelect: (path: string) => void,
    isProject: boolean,
    depth = 0,
  ): React.ReactNode => {
    const isOpen = node.path === '' || expanded.has(node.path);
    const isDrop = isProject && dropFolder === node.path;
    return (
      <div key={node.path || '__root__'}>
        <div
          className={
            'dock-folder ' +
            (selected === node.path ? 'chosen ' : '') +
            (isDrop ? 'drop-target' : '')
          }
          style={{ paddingLeft: depth * 12 + 4 }}
          onDragOver={
            isProject
              ? (e) => {
                  if (canDropOnProjectFolder(node.path)) {
                    e.preventDefault();
                    setDropFolder(node.path);
                  }
                }
              : undefined
          }
          onDragLeave={isProject ? () => setDropFolder((cur) => (cur === node.path ? null : cur)) : undefined}
          onDrop={isProject ? (e) => handleDropOnProjectFolder(e, node.path) : undefined}
        >
          {node.children.length > 0 && node.path !== '' ? (
            <button
              type="button"
              aria-label={'Expand ' + node.name}
              onClick={() => {
                const next = new Set(expanded);
                isOpen ? next.delete(node.path) : next.add(node.path);
                setExpanded(next);
              }}
            >
              {isOpen ? <ChevronDown /> : <ChevronRight />}
            </button>
          ) : (
            <i />
          )}
          <button type="button" onClick={() => onSelect(node.path)}>
            <Folder />
            <span>{node.name}</span>
            {node.count > 0 && <small>{node.count}</small>}
          </button>
        </div>
        {isOpen &&
          node.children.map((child) => renderFolderTree(child, selected, onSelect, isProject, depth + 1))}
      </div>
    );
  };

  const breadcrumbs = (rootLabel: string, path: string, onSelect: (p: string) => void) => {
    const parts = path ? path.split('/') : [];
    return (
      <div className="dock-crumbs">
        <button type="button" onClick={() => onSelect('')}>
          {rootLabel}
        </button>
        {parts.map((part, i) => {
          const full = parts.slice(0, i + 1).join('/');
          return (
            <span key={full}>
              <em>/</em>
              <button type="button" onClick={() => onSelect(full)}>
                {part}
              </button>
            </span>
          );
        })}
      </div>
    );
  };

  const canEditEntities = s.access.can('editor.entities');
  const canEditScripts = s.access.can('editor.scripts');
  const showConsole = s.access.can('developer.console');

  return (
    <section
      className={'dock ' + (collapsed ? 'collapsed' : '')}
      style={{ height: collapsed ? undefined : height }}
      aria-label="Asset browser and console"
    >
      {!collapsed && <div className="splitter-h" onPointerDown={onResizeStart} title="Drag to resize" />}
      <div className="dock-bar">
        <div className="dock-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'Project'}
            className={tab === 'Project' ? 'active' : ''}
            onClick={() => {
              setTab('Project');
              setCollapsed(false);
            }}
          >
            <Boxes />
            Project
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'Catalog'}
            className={tab === 'Catalog' ? 'active' : ''}
            onClick={() => {
              setTab('Catalog');
              setCollapsed(false);
            }}
          >
            <PackageOpen />
            Catalog {catalogAll.length > 0 && <small>{catalogAll.length}</small>}
          </button>
          {showConsole && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'Console'}
              className={tab === 'Console' ? 'active' : ''}
              onClick={() => {
                setTab('Console');
                setCollapsed(false);
              }}
            >
              <Terminal />
              Console {s.logs.length > 0 && <small>{s.logs.length}</small>}
            </button>
          )}
        </div>
        <button
          type="button"
          className="end"
          title={collapsed ? 'Expand panel' : 'Collapse panel'}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <ChevronUp /> : <ChevronDown />}
        </button>
      </div>

      {editingRepresentation && (
        <RepresentationDialog session={s} onClose={() => setEditingRepresentation(false)} />
      )}
      {editingUi !== undefined && (
        <UiLayoutDialog
          session={s}
          initialId={editingUi ?? undefined}
          onClose={() => setEditingUi(undefined)}
        />
      )}
      {!collapsed && tab === 'Project' && (
        <div className="dock-body">
          <div className="dock-tree">
            {renderFolderTree(projectTree, projectFolder, setProjectFolder, true)}
          </div>
          <div className="dock-content">
            <div className="dock-toolbar">
              {breadcrumbs('project://', projectFolder, setProjectFolder)}
              {canEditEntities && (
                <>
                  <button type="button" onClick={() => setEditingRepresentation(true)}>
                    <Plus /> Representation
                  </button>
                  <button type="button" onClick={() => setEditingUi(null)}>
                    <Plus /> UI Layout
                  </button>
                </>
              )}
              <input
                type="search"
                placeholder="Filter project…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button
                type="button"
                title={viewMode === 'grid' ? 'List view' : 'Grid view'}
                onClick={() => setViewMode((m) => (m === 'grid' ? 'list' : 'grid'))}
              >
                {viewMode === 'grid' ? <List /> : <LayoutGrid />}
              </button>
              {onOpenSharedLibs && (
                <button
                  type="button"
                  title="Attach or create shared libraries across zones"
                  onClick={onOpenSharedLibs}
                >
                  <Globe size={13} />
                </button>
              )}
              {canEditEntities && (
                <button type="button" title="New folder" onClick={createFolder}>
                  <FolderPlus />
                </button>
              )}
              {canEditScripts && (
                <button type="button" title="New Lua script" onClick={createScript}>
                  <FilePlus2 />
                </button>
              )}
              {canEditEntities && (
                <>
                  <UploadFiles
                    label="Yam"
                    s={s}
                    accept=".yml,.yaml"
                    read={(files) => importYamAsset(s, files)}
                  />
                  <UploadFiles
                    label="Materials"
                    s={s}
                    multiple
                    accept=".yml,.yaml,image/png,image/webp,image/jpeg"
                    read={(files) => importAtlasAssets(s, files)}
                  />
                </>
              )}
            </div>
            <div className={'dock-items ' + viewMode}>
              {tiles.map((item) => {
                if (item.kind === 'folder') {
                  return (
                    <button
                      type="button"
                      key={'folder:' + item.id}
                      className={'dock-tile folder ' + (dropFolder === item.id ? 'drop-target' : '')}
                      onClick={() => {
                        setExpanded((prev) => new Set([...prev, item.id]));
                        setProjectFolder(item.id);
                      }}
                      onDragOver={(e) => {
                        if (canDropOnProjectFolder(item.id)) {
                          e.preventDefault();
                          setDropFolder(item.id);
                        }
                      }}
                      onDragLeave={() => setDropFolder((cur) => (cur === item.id ? null : cur))}
                      onDrop={(e) => handleDropOnProjectFolder(e, item.id)}
                    >
                      <Folder />
                      <span>{item.label}</span>
                      {item.badge && <small>{item.badge}</small>}
                    </button>
                  );
                }

                if (item.kind === 'ui') {
                  return (
                    <button
                      type="button"
                      key={'ui:' + item.id}
                      className="dock-tile"
                      title={`${item.label} (${item.id}) · Double-click to edit`}
                      onDoubleClick={() => setEditingUi(item.id)}
                      onClick={() => setEditingUi(item.id)}
                    >
                      <LayoutGrid />
                      <span>{item.label}</span>
                      <small>{item.badge}</small>
                    </button>
                  );
                }

                if (item.kind === 'palette') {
                  return (
                    <button
                      type="button"
                      key={'pal:' + item.id}
                      className="dock-tile"
                      title={`${item.label} (${item.badge}) · Click to paint · Double-click to edit`}
                      onClick={() => {
                        s.brush.tool = 'Paint';
                        s.brush.paletteId = item.id;
                        s.shelf = 'Terrain';
                        s.notify();
                      }}
                      onDoubleClick={() => onOpenMaterial?.(item.id)}
                    >
                      <i className="swatch" style={{ background: item.tint }} />
                      <span>{item.label}</span>
                      <small>{item.badge}</small>
                    </button>
                  );
                }

                if (item.kind === 'material') {
                  return (
                    <button
                      type="button"
                      key={'mat:' + item.id}
                      className="dock-tile"
                      draggable
                      title={`${item.label} (${item.layer}) · Click to paint`}
                      onDragStart={(e) =>
                        startDrag(e, { kind: 'material', index: item.index, layer: item.layer })
                      }
                      onDragEnd={endDrag}
                      onClick={() => {
                        s.brush.tool = 'Paint';
                        s.brush.paletteId = undefined;
                        s.brush.layer = item.layer;
                        s.brush.material = item.index;
                        s.shelf = 'Terrain';
                        s.notify();
                      }}
                    >
                      <i className="swatch" style={{ background: item.tint }} />
                      <span>{item.label}</span>
                      <small>{item.badge}</small>
                    </button>
                  );
                }

                const isRenaming = renaming?.kind === item.kind && renaming.id === item.id;
                const Icon =
                  item.kind === 'prefab' ? Boxes : item.kind === 'model' ? Box : FileCode2;
                const isChosen = item.kind === 'prefab' && s.placement?.ref === item.id;
                return (
                  <div
                    key={item.kind + ':' + item.id}
                    className={'dock-tile-wrap ' + (isChosen ? 'chosen' : '')}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setMenu({ x: e.clientX, y: e.clientY, item });
                    }}
                  >
                    {isRenaming ? (
                      <input
                        ref={renameRef}
                        className="inline-rename"
                        value={renaming.value}
                        onChange={(e) => setRenaming({ ...renaming, value: e.target.value })}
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
                        className={'dock-tile ' + item.kind + (isChosen ? ' chosen' : '')}
                        aria-label={item.kind === 'prefab' ? item.label : undefined}
                        draggable
                        title={
                          item.kind === 'script'
                            ? `${item.fullPath} · Double-click to open, drag onto entity to attach`
                            : `${item.fullPath} · Click to place, drag into viewport`
                        }
                        onDragStart={(e) => startDrag(e, { kind: item.kind, id: item.id })}
                        onDragEnd={endDrag}
                        onClick={() => {
                          if (item.kind === 'prefab') beginPlacement(s, eff.prefabs[item.id], item.id);
                          else if (item.kind === 'model')
                            beginPlacement(s, { name: item.id, nodes: [entity(item.id, {}, item.id)] });
                        }}
                        onDoubleClick={() => {
                          if (item.kind === 'script') onOpenScript(item.id);
                          else if (item.kind === 'prefab')
                            beginPlacement(s, eff.prefabs[item.id], item.id);
                          else if (item.kind === 'model')
                            beginPlacement(s, { name: item.id, nodes: [entity(item.id, {}, item.id)] });
                        }}
                      >
                        <Icon />
                        <span>
                          {item.label}
                          {item.kind === 'script' && item.dirty ? ' *' : ''}
                        </span>
                        <small>{item.badge}</small>
                      </button>
                    )}
                  </div>
                );
              })}
              {tiles.length === 0 && <p>No items in this folder.</p>}
            </div>
          </div>
        </div>
      )}

      {!collapsed && tab === 'Catalog' && (
        <div className="dock-body">
          <div className="dock-tree">
            {renderFolderTree(catalogTree, catalogFolder, setCatalogFolder, false)}
          </div>
          <div className="dock-content">
            <div className="dock-toolbar">
              {gatewaySession ? (
                <span className="dock-scope-label">Gateway</span>
              ) : (
                breadcrumbs('catalog://', catalogFolder, setCatalogFolder)
              )}
              <input
                type="search"
                aria-label="Filter catalog"
                placeholder={gatewaySession ? 'Search gateway content…' : 'Filter catalog…'}
                value={gatewaySession ? gatewayQuery : catalogQuery}
                onChange={(e) => {
                  if (gatewaySession) {
                    setGatewayQuery(e.target.value);
                    setGatewayPage(0);
                  } else setCatalogQuery(e.target.value);
                }}
              />
              {gatewaySession && (
                <select
                  aria-label="Catalog resource kind"
                  value={gatewayKind}
                  onChange={(e) => {
                    setGatewayKind(e.target.value);
                    setGatewayPage(0);
                  }}
                >
                  <option value="">All kinds</option>
                  {[
                    'model',
                    'texture',
                    'material',
                    'prefab',
                    'script',
                    'library',
                    'representation',
                    'ui',
                    'model-regions',
                    'ai',
                    'rpg',
                    'binary',
                    'content',
                  ]
                    .filter(
                      (kind) =>
                        !s.remoteAuthor?.space?.pocket ||
                        !['ai', 'rpg', 'library', 'script'].includes(kind),
                    )
                    .map((kind) => (
                      <option key={kind} value={kind}>
                        {kind}
                      </option>
                    ))}
                </select>
              )}
              {canEditEntities && (
                <UploadFiles
                  label="Mount ZIP"
                  s={s}
                  accept=".zip"
                  read={async ([file]) => s.mountPack(file)}
                />
              )}
            </div>
            {gatewaySession && (
              <div className="gateway-browser-meta">
                <span aria-live="polite">
                  {gatewayLoading ? 'Loading gateway content…' : `${gatewayTotal} gateway resources`}
                </span>
                {gatewayTotal > 50 && (
                  <>
                    <button
                      type="button"
                      disabled={gatewayPage <= 0 || gatewayLoading}
                      onClick={() => setGatewayPage((page) => Math.max(0, page - 1))}
                    >
                      Previous
                    </button>
                    <span>
                      Page {gatewayPage + 1} / {Math.max(1, Math.ceil(gatewayTotal / 50))}
                    </span>
                    <button
                      type="button"
                      disabled={(gatewayPage + 1) * 50 >= gatewayTotal || gatewayLoading}
                      onClick={() => setGatewayPage((page) => page + 1)}
                    >
                      Next
                    </button>
                  </>
                )}
              </div>
            )}
            {gatewayError && (
              <p className="remote-error" role="alert">
                {gatewayError}
              </p>
            )}
            <div className={'dock-items ' + viewMode}>
              {gatewaySession &&
                gatewayItems.map((item) => (
                  <button
                    type="button"
                    key={'gateway:' + item.id + ':' + (item.publishedRevision ?? 'draft')}
                    className="dock-tile catalog gateway-resource"
                    data-resource-id={item.id}
                    data-kind={item.kind}
                    data-published-revision={item.publishedRevision ?? ''}
                    disabled={!!pending || !canEditEntities}
                    title={
                      item.publishedRevision
                        ? `Use ${item.id} by reference · published r${item.publishedRevision}`
                        : `${item.id} is a draft; publish it before placing it in an environment`
                    }
                    onClick={async () => {
                      try {
                        setPending(item.id);
                        await placeGatewayItem(item);
                      } catch (err) {
                        s.error(err);
                      } finally {
                        setPending('');
                      }
                    }}
                  >
                    <Plus />
                    <span>{item.title || labelFromId(item.id)}</span>
                    <small>
                      {pending === item.id
                        ? 'Loading…'
                        : `${item.kind} · ${item.publishedRevision ? 'r' + item.publishedRevision : 'draft'}`}
                    </small>
                  </button>
                ))}
              {gatewaySession &&
                !gatewayLoading &&
                !gatewayError &&
                gatewayItems.length === 0 && (
                  <p>No gateway resources match this filter.</p>
                )}
              {catalogItems.slice(0, 80).map((d) => (
                <button
                  type="button"
                  key={d.id}
                  className="dock-tile catalog"
                  disabled={!!pending || !canEditEntities}
                  draggable={canEditEntities}
                  title={
                    d.id.startsWith('engine:')
                      ? `Use engine resource ${d.id} by reference`
                      : `Import ${s.resources.plan(d).length} resources · rev ${d.revision}`
                  }
                  onDragStart={(e) => startDrag(e, { kind: 'catalog', id: d.id })}
                  onDragEnd={endDrag}
                  onClick={async () => {
                    try {
                      await placeMountedCatalogItem(d);
                    } catch (err) {
                      s.error(err);
                    }
                  }}
                >
                  <Plus />
                  <span>{baseName(d.id)}</span>
                  <small>{pending === d.id ? 'Loading…' : d.kind}</small>
                </button>
              ))}
              {!gatewaySession && catalogItems.length === 0 && (
                <p>No mounted pack resources. Click Mount ZIP to browse a resource pack.</p>
              )}
              {catalogItems.length > 80 && (
                <p>Showing first 80 of {catalogItems.length} resources. Narrow with a folder or search.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {!collapsed && tab === 'Console' && showConsole && (
        <div className="dock-console">
          <div className="dock-toolbar">
            {s.access.can('developer.debug') && <span className="dock-diag">{s.diagnostics()}</span>}
            <button
              type="button"
              className="end"
              disabled={!s.logs.length}
              onClick={() => {
                s.logs = [];
                s.notify();
              }}
            >
              Clear
            </button>
          </div>
          <pre ref={logRef}>{s.logs.slice(-200).join('\n') || 'No messages'}</pre>
        </div>
      )}

      {menu && (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 180),
            top: Math.min(menu.y, window.innerHeight - 150),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              const it = menu.item;
              setMenu(null);
              if (it.kind === 'script') onOpenScript(it.id);
              else if (it.kind === 'prefab') beginPlacement(s, eff.prefabs[it.id], it.id);
              else beginPlacement(s, { name: it.id, nodes: [entity(it.id, {}, it.id)] });
            }}
          >
            {menu.item.kind === 'script' ? 'Open in Lua IDE' : 'Place in scene'}
          </button>
          {menu.item.kind === 'prefab' && (
            <>
              <button
                type="button"
                onClick={() => {
                  const it = menu.item;
                  setMenu(null);
                  try {
                    s.openPrefabEdit(it.id);
                  } catch (err) {
                    s.error(err);
                  }
                }}
              >
                Edit prefab source
              </button>
              <button
                type="button"
                onClick={() => {
                  const it = menu.item;
                  setMenu(null);
                  try {
                    s.duplicatePrefabSource(it.id);
                  } catch (err) {
                    s.error(err);
                  }
                }}
              >
                {menu.item.shared ? 'Duplicate as local prefab' : 'Duplicate prefab'}
              </button>
            </>
          )}
          {!menu.item.shared && sharedLibs.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const it = menu.item;
                const target = z.libraryRefs?.[0] ?? sharedLibs[0]?.id;
                setMenu(null);
                if (!target) return;
                void copyToSharedLibrary(s, target, { kind: it.kind, id: it.id })
                  .then((out) =>
                    s.toast(
                      `Copied "${it.label}" to ${target}` +
                        (out.warning ? ` · ${out.warning}` : ''),
                    ),
                  )
                  .catch(s.error);
              }}
            >
              <Globe size={12} /> Copy to Shared ({z.libraryRefs?.[0] ?? sharedLibs[0]?.id})
            </button>
          )}
          {!menu.item.shared && (
            <button
              type="button"
              onClick={() => {
                const it = menu.item;
                setMenu(null);
                setRenaming({
                  kind: it.kind,
                  id: it.id,
                  value: it.kind === 'prefab' ? z.prefabs[it.id].name : it.id,
                });
              }}
            >
              Rename / Move
            </button>
          )}
          {!menu.item.shared && <hr />}
          {!menu.item.shared && (
            <button
              type="button"
              className="danger"
              onClick={() => {
                const it = menu.item;
                setMenu(null);
                try {
                  if (it.kind === 'script') setDeleteScriptKey(it.id);
                  else if (it.kind === 'model' && confirm(`Delete model "${it.id}"?`)) deleteModel(s, it.id);
                  else if (it.kind === 'prefab' && confirm(`Delete prefab "${it.fullPath}"?`))
                    deletePrefab(s, it.id);
                } catch (err) {
                  s.error(err);
                }
              }}
            >
              <Trash2 /> Delete
            </button>
          )}
        </div>
      )}
      <CreateScriptDialog
        open={createScriptOpen}
        onClose={() => setCreateScriptOpen(false)}
        existingKeys={z.scripts}
        mode="create"
        initialFolder={scriptInitialFolder}
        onCreate={({ key, script }) => {
          try {
            const created = createScriptHelper(s, key, script);
            s.toast('Created ' + created);
            onOpenScript(created);
          } catch (err) {
            s.error(err);
          }
        }}
      />
      <RenameScriptDialog
        pending={pendingRenameScript}
        currentEntityId={s.current?.id}
        dependencies={
          pendingRenameScript
            ? findScriptDependencies(z, pendingRenameScript.oldKey)
            : { entities: [], prefabs: [], total: 0 }
        }
        onClose={() => setPendingRenameScript(null)}
        onConfirm={(oldKey, newKey) => {
          try {
            const next = renameScript(s, oldKey, newKey);
            s.toast('Renamed to ' + next);
          } catch (err) {
            s.error(err);
          }
        }}
      />
      <DeleteScriptDialog
        scriptKey={deleteScriptKey}
        dependencies={
          deleteScriptKey
            ? findScriptDependencies(z, deleteScriptKey)
            : { entities: [], prefabs: [], total: 0 }
        }
        onClose={() => setDeleteScriptKey(null)}
        onConfirm={(key) => {
          try {
            deleteScript(s, key);
            s.toast('Deleted ' + key);
          } catch (err) {
            s.error(err);
          }
        }}
      />
    </section>
  );
}
