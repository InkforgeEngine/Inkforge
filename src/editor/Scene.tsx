import { PrototypeFields } from './PrototypeFields';
import { support } from '../engine/surfaces';
import { MaterialSelect } from './MaterialSelect';
import { AuthoringReferenceBadge } from './AuthoringReferenceBadge';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Lamp,
  Package,
  HeartPulse,
  ArrowRightLeft,
  Box,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Crosshair,
  Folder,
  FolderPlus,
  MapPin,
  PackagePlus,
  Plus,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import { parseCatalog, sourceFor } from '../engine/gameplay/catalog';
import { effectiveZone, librariesFor } from '../engine/gameplay/library';
import { entity, instantiate, transform, uid, type Entity, type Properties } from '../engine/scene';
import {
  duplicateEntityBranch,
  pathPrefix,
  prefabSourceFor,
} from '../engine/prefab';
import type { Session } from '../engine/session';
import { clamp } from '../engine/terrain';
import { storage } from '../host';
import { Field, Num, nameFor, type Props } from './fields';
import type { EngineViewport } from '../engine/viewport';
import { createPrototype, prototypes, uniqueKey, type Prototype } from '../engine/prototypes';
import { endDrag, getDrag, readDrag, startDrag } from './dnd';
import { groupFromId, labelFromId, ResourcePicker, type PickerItem } from './ResourcePicker';
import { normalizeModelPickerId, useModelPicker } from './modelPicker';
import { changeRepresentationBase, ModelRepresentationEditor } from './ModelRepresentationEditor';
import { RepresentationPicker } from './RepresentationResources';
import { attachScriptToEntity, baseName, createScript } from './vfs';
import { CreateScriptDialog } from './ScriptDialogs';
import { AffordancesSection } from './Affordances';
import { effectiveStudioAi } from './AiDefinitionEditors';
import { ENGINE_AI_DEFINITIONS } from '../engine/ai/definitions';

const isFolder = (e: Entity) =>
  !e.solid &&
  !e.mesh &&
  !e.spawner &&
  !e.spawn &&
  !e.transfer &&
  !e.light &&
  !e.collider &&
  !e.trigger &&
  !e.scripts.length;

function hasOverride(e: Entity, path: string[]) {
  return (e.prefabOverrides ?? []).some(
    (entry) => pathPrefix(entry.path, path) || pathPrefix(path, entry.path),
  );
}

function OverrideReset({
  s,
  e,
  path,
  label,
}: {
  s: Session;
  e: Entity;
  path: string[];
  label?: string;
}) {
  if (!hasOverride(e, path)) return null;
  return (
    <button
      type="button"
      className="prefab-reset"
      title={`Reset ${path.join('.')} to inherited`}
      onClick={() => {
        try {
          s.resetOverride(path);
        } catch (err) {
          s.error(err);
        }
      }}
    >
      Reset {label ?? 'override'}
    </button>
  );
}

export function duplicateSelected(s: Session) {
  const e = s.current;
  if (!e) return;
  const nodes = duplicateEntityBranch(s.zone, e.id, 1);
  const usedSpawns: Record<string, unknown> = { ...s.zone.spawns };
  const usedTransfers: Record<string, unknown> = { ...s.zone.transitions };
  for (const [i, n] of nodes.entries()) {
    if (n.spawn !== undefined) {
      const old = n.spawn;
      const next = uniqueKey(old, usedSpawns);
      usedSpawns[next] = true;
      n.spawn = next;
      if (i === 0 && n.name === old) n.name = next;
    }
    if (n.transfer !== undefined) {
      const old = n.transfer.key;
      const next = uniqueKey(old, usedTransfers);
      usedTransfers[next] = true;
      n.transfer = { ...n.transfer, key: next };
      if (i === 0 && n.name === old) n.name = next;
    }
  }
  s.add(nodes);
}

const prototypeIcons = {
  entity: Box, folder: FolderPlus, spawn: MapPin, respawn: HeartPulse, transfer: ArrowRightLeft,
  npc: Bot, loot: Package, trigger: Crosshair, light: Lamp, box: Box,
};
type TreeMenu = { add?: boolean; x: number; y: number; id: string };

export function Tree({
  s,
  view,
  open,
  toggle,
  query,
  search,
}: Props & {
  view: EngineViewport;
  open: Set<string>;
  toggle: (next: Set<string>) => void;
  query: string;
  search: (next: string) => void;
}) {
  const treeRef = useRef<HTMLDivElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [menu, setMenu] = useState<TreeMenu | null>(null);
  const graph = s.scene;
  const trimmed = query.trim().toLowerCase();

  useEffect(() => {
    if (!s.selected) return;
    let cur = graph.nodes.get(s.selected)?.parent;
    let added = false;
    const next = new Set(open);
    while (cur) {
      if (!next.has(cur)) {
        next.add(cur);
        added = true;
      }
      cur = graph.nodes.get(cur)?.parent;
    }
    if (added) toggle(next);
    const raf = requestAnimationFrame(() => {
      treeRef.current?.querySelector('.node.chosen')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
    // Only react to selection or graph changes so collapsing a folder doesn't immediately re-expand it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.selected, graph]);

  const renamingId = renaming?.id ?? null;
  useEffect(() => {
    if (renamingId) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renamingId]);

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

  const viewPoint = () => {
    const t = s.zone.terrain;
    const x = clamp(view.rig.focus.x, 0, t.width);
    const z = clamp(view.rig.focus.z, 0, t.depth);
    return { x, y: t.sample(x, z)?.y ?? view.rig.focus.y, z };
  };

  const toLocal = (wp: { x: number; y: number; z: number }, parentId: string) => {
    const pw = graph.world.get(parentId)!;
    const el = pw.clone().invert().elements;
    return {
      x: el[0] * wp.x + el[4] * wp.y + el[8] * wp.z + el[12],
      y: el[1] * wp.x + el[5] * wp.y + el[9] * wp.z + el[13],
      z: el[2] * wp.x + el[6] * wp.y + el[10] * wp.z + el[14],
    };
  };

  const createNode = (node: Entity, explicitParent?: string) => {
    try {
      const parent =
        explicitParent && graph.nodes.has(explicitParent)
          ? graph.nodes.get(explicitParent)
          : s.current && isFolder(s.current)
            ? s.current
            : undefined;
      if (parent) {
        const local = toLocal(node.transform, parent.id);
        node.parent = parent.id;
        node.transform = { ...node.transform, ...local };
        if (!open.has(parent.id)) {
          const next = new Set(open);
          next.add(parent.id);
          toggle(next);
        }
      }
      s.add([node]);
      s.shelf = 'Scene';
      s.notify();
    } catch (err) {
      s.error(err);
    }
  };

  const canDropOn = (targetId: string) => {
    const drag = getDrag();
    if (!drag) return false;
    if (drag.kind === 'entity') {
      if (drag.id === targetId || !graph.nodes.has(drag.id)) return false;
      return !graph.branch(drag.id).some((n) => n.id === targetId);
    }
    return drag.kind === 'script' || drag.kind === 'prefab' || drag.kind === 'model';
  };

  const handleDropOn = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setDropId(null);
    const drag = readDrag(e);
    if (!drag) return;
    try {
      if (drag.kind === 'entity') {
        if (drag.id === targetId || graph.branch(drag.id).some((n) => n.id === targetId)) return;
        const { transform: local, parent } = graph.reparent(drag.id, targetId);
        s.editId(drag.id, { transform: local, parent });
        if (!open.has(targetId)) toggle(new Set([...open, targetId]));
      } else if (drag.kind === 'script') {
        attachScriptToEntity(s, targetId, drag.id);
      } else if (drag.kind === 'prefab') {
        const prefab = s.zone.prefabs[drag.id];
        if (!prefab) return;
        const local = toLocal(viewPoint(), targetId);
        const nodes = instantiate(prefab, local, drag.id);
        nodes[0].parent = targetId;
        s.add(nodes);
        if (!open.has(targetId)) toggle(new Set([...open, targetId]));
      } else if (drag.kind === 'model') {
        const node = entity(baseName(drag.id), toLocal(viewPoint(), targetId), drag.id);
        node.parent = targetId;
        s.add([node]);
        if (!open.has(targetId)) toggle(new Set([...open, targetId]));
      }
    } catch (err) {
      s.error(err);
    }
  };

  const commitRename = () => {
    if (!renaming) return;
    const { id, value } = renaming;
    setRenaming(null);
    const clean = value.trim();
    if (!clean) return;
    try {
      s.editId(id, { name: clean });
    } catch (err) {
      s.error(err);
    }
  };

  const renderIcon = (e: Entity, hasChildren: boolean) => {
    if (e.spawner) return e.spawner.kind === 'npc' ? <Bot /> : <Package />;
    if (e.respawnPool) return <HeartPulse />;
    if (e.trigger) return <Crosshair />;
    if (e.light) return <Lamp />;
    if (e.spawn !== undefined) return <MapPin className="icon-spawn" />;
    if (e.transfer !== undefined) return <ArrowRightLeft className="icon-transfer" />;
    if (e.ai?.enabled || e.npc) return <Bot />;
    if (hasChildren || isFolder(e)) return <Folder />;
    return <Box />;
  };

  const matches = useMemo(() => {
    if (!trimmed) return [];
    return s.zone.entities.filter(
      (e) =>
        e.name.toLowerCase().includes(trimmed) ||
        e.respawnPool?.toLowerCase().includes(trimmed) ||
        (e.spawner && (prototypes[e.spawner.kind] + ' ' + e.spawner.source).toLowerCase().includes(trimmed)) ||
        (e.spawn !== undefined && e.spawn.toLowerCase().includes(trimmed)) ||
        (e.transfer !== undefined && e.transfer.key.toLowerCase().includes(trimmed)),
    );
  }, [s.zone.entities, trimmed]);

  const visibleOrder = useMemo(() => {
    if (trimmed) return matches.slice(0, 150).map((e) => e.id);
    const out: string[] = [];
    const walk = (id: string) => {
      out.push(id);
      if (open.has(id)) {
        for (const c of graph.children.get(id) ?? []) walk(c);
      }
    };
    for (const root of graph.children.get('') ?? []) walk(root);
    return out;
  }, [trimmed, matches, open, graph]);

  const onTreeKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest('input')) return;
    if (!visibleOrder.length) return;
    const idx = visibleOrder.indexOf(s.selected);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      s.select(visibleOrder[Math.min(visibleOrder.length - 1, idx + 1)]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      s.select(visibleOrder[Math.max(0, idx < 0 ? 0 : idx - 1)]);
    } else if (e.key === 'ArrowRight' && s.selected) {
      const children = graph.children.get(s.selected);
      if (children?.size && !open.has(s.selected)) {
        e.preventDefault();
        toggle(new Set([...open, s.selected]));
      }
    } else if (e.key === 'ArrowLeft' && s.selected) {
      if (open.has(s.selected)) {
        e.preventDefault();
        const next = new Set(open);
        next.delete(s.selected);
        toggle(next);
      } else {
        const parent = graph.nodes.get(s.selected)?.parent;
        if (parent) {
          e.preventDefault();
          s.select(parent);
        }
      }
    }
  };

  const canEdit = s.access.can('editor.entities');

  const draw = (id: string, depth = 0, flat = false): React.ReactNode => {
    const e = graph.nodes.get(id)!,
      children = graph.children.get(id);
    const hasChildren = !!children?.size;
    const show = !flat && open.has(id);
    const parentName = flat && e.parent ? graph.nodes.get(e.parent)?.name : undefined;
    const badge = e.spawner ? prototypes[e.spawner.kind] : e.respawnPool ? 'respawn' : hasChildren
      ? String(children!.size)
      : e.spawn !== undefined
        ? 'spawn'
        : e.transfer !== undefined
          ? 'transfer'
          : parentName
            ? parentName
            : '';
    const isRenaming = renaming?.id === id;
    return (
      <div key={id}>
        <div
          className={
            'node ' + (s.selected === id ? 'chosen ' : '') + (dropId === id ? 'drop-target' : '')
          }
          style={{ paddingLeft: depth * 13 }}
          draggable={canEdit && !isRenaming}
          onDragStart={(ev) => startDrag(ev, { kind: 'entity', id })}
          onDragEnd={() => {
            setDropId(null);
            endDrag();
          }}
          onDragOver={(ev) => {
            if (canEdit && canDropOn(id)) {
              ev.preventDefault();
              setDropId(id);
            }
          }}
          onDragLeave={() => setDropId((cur) => (cur === id ? null : cur))}
          onDrop={(ev) => handleDropOn(ev, id)}
          onContextMenu={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            s.select(id);
            setMenu({ x: ev.clientX, y: ev.clientY, id });
          }}
        >
          {!flat && hasChildren ? (
            <button
              onClick={() => {
                const next = new Set(open);
                show ? next.delete(id) : next.add(id);
                toggle(next);
              }}
              aria-label={'Expand ' + e.name}
            >
              {show ? <ChevronDown /> : <ChevronRight />}
            </button>
          ) : (
            <i />
          )}
          {isRenaming ? (
            <input
              ref={renameRef}
              className="inline-rename"
              value={renaming.value}
              onChange={(ev) => setRenaming({ id, value: ev.target.value })}
              onBlur={commitRename}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') {
                  ev.preventDefault();
                  commitRename();
                } else if (ev.key === 'Escape') {
                  ev.preventDefault();
                  setRenaming(null);
                }
              }}
            />
          ) : (
            <button
              onClick={() => s.select(id)}
              onDoubleClick={() => {
                s.select(id);
                view.focus();
              }}
              title={
                e.name + (parentName ? ' (in ' + parentName + ')' : '') + ' · Double-click to focus'
              }
            >
              {renderIcon(e, hasChildren)}
              <span>{e.name}</span>
              {e.scripts.length > 0 && <Code2 />}
              {badge && <small>{badge}</small>}
            </button>
          )}
        </div>
        {show && [...(children ?? [])].map((child) => draw(child, depth + 1))}
      </div>
    );
  };

  const menuEntity = menu ? graph.nodes.get(menu.id) : undefined;
  return (
    <>
      <div className="title">
        <h2>Hierarchy</h2>
        <div className="row">
          <button
            aria-label="Add scene object"
            title="Add scene object"
            aria-haspopup="menu"
            disabled={!canEdit}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({ add: true, id: '', x: rect.left, y: rect.bottom });
            }}
          >
            <Plus /> Add
          </button>
          <button
            aria-label="Create folder"
            title="Create folder"
            disabled={!canEdit}
            onClick={() => createNode(createPrototype('folder', s.zone, viewPoint()))}
          >
            <FolderPlus />
          </button>
          <button
            aria-label="Create spawn"
            title="Create spawn"
            disabled={!canEdit}
            onClick={() => createNode(createPrototype('spawn', s.zone, viewPoint()))}
          >
            <MapPin className="icon-spawn" />
          </button>
          <button
            aria-label="Create transfer"
            title="Create transfer"
            disabled={!canEdit}
            onClick={() => createNode(createPrototype('transfer', s.zone, viewPoint()))}
          >
            <ArrowRightLeft className="icon-transfer" />
          </button>
        </div>
      </div>
      <input
        type="search"
        placeholder="Find a scene object"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <div
        className="tree"
        ref={treeRef}
        tabIndex={0}
        onKeyDown={onTreeKeyDown}
        onDragOver={(ev) => {
          const drag = getDrag();
          if (canEdit && drag?.kind === 'entity') {
            ev.preventDefault();
            setDropId('__root__');
          }
        }}
        onDragLeave={() => setDropId((cur) => (cur === '__root__' ? null : cur))}
        onDrop={(ev) => {
          const drag = readDrag(ev);
          setDropId(null);
          if (!canEdit || drag?.kind !== 'entity') return;
          ev.preventDefault();
          const node = graph.nodes.get(drag.id);
          if (!node?.parent) return;
          try {
            const { transform: local, parent } = graph.reparent(drag.id, undefined);
            s.editId(drag.id, { transform: local, parent });
          } catch (err) {
            s.error(err);
          }
        }}
      >
        {trimmed ? (
          matches.length ? (
            <>
              {matches.slice(0, 150).map((e) => draw(e.id, 0, true))}
              {matches.length > 150 && (
                <p>Showing 150 of {matches.length} matches. Refine your search to see more.</p>
              )}
            </>
          ) : (
            <p>No matching entities.</p>
          )
        ) : (
          [...(graph.children.get('') ?? [])].map((id) => draw(id))
        )}
        {dropId === '__root__' && <div className="tree-root-drop">Drop here to move to scene root</div>}
      </div>
      {!graph.nodes.size && <p>Add a scene object or drag a prefab from the Project browser.</p>}

      {menu?.add && (
        <div className="context-menu" role="menu" aria-label="Add scene object"
          style={{ left: Math.min(menu.x, window.innerWidth - 210), top: Math.max(0, Math.min(menu.y, window.innerHeight - 320)), maxHeight: '95vh', overflowY: 'auto' }}
          onPointerDown={(event) => event.stopPropagation()}>
          {(Object.keys(prototypes) as Prototype[]).map((kind) => {
            const Icon = prototypeIcons[kind];
            return <button key={kind} role="menuitem" disabled={!canEdit} onClick={() => {
              setMenu(null);
              createNode(createPrototype(kind, s.zone, viewPoint()), menu.id || undefined);
            }}><Icon /> {prototypes[kind]}</button>;
          })}
        </div>
      )}
      {menu && !menu.add && menuEntity && (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 200),
            top: Math.min(menu.y, window.innerHeight - 280),
          }}
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              setMenu(null);
              s.select(menuEntity.id);
              view.focus();
            }}
          >
            <Crosshair /> Focus (F)
          </button>
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => {
              setMenu(null);
              setRenaming({ id: menuEntity.id, value: menuEntity.name });
            }}
          >
            Rename
          </button>
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => {
              setMenu(null);
              try {
                duplicateSelected(s);
              } catch (err) {
                s.error(err);
              }
            }}
          >
            <Copy /> Duplicate (Ctrl+D)
          </button>
          <hr />
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => setMenu({ ...menu, add: true })}
          >
            <Plus /> Add child…
          </button>
          {menuEntity.parent && (
            <button
              type="button"
              disabled={!canEdit}
              onClick={() => {
                setMenu(null);
                try {
                  const { transform: local, parent } = graph.reparent(menuEntity.id, undefined);
                  s.editId(menuEntity.id, { transform: local, parent });
                } catch (err) {
                  s.error(err);
                }
              }}
            >
              Move to root
            </button>
          )}
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => {
              setMenu(null);
              const name = nameFor('Prefab name', menuEntity.name, {});
              if (name)
                s.change('prefabs', { ...s.zone.prefabs, [uid()]: s.prefab(name) }, 'editor.entities');
            }}
          >
            <PackagePlus /> Create prefab
          </button>
          <hr />
          <button
            type="button"
            className="danger"
            disabled={!canEdit || menuEntity.spawn === 'start'}
            onClick={() => {
              setMenu(null);
              if (!graph.children.get(menuEntity.id)?.size || confirm('Delete this hierarchy?')) {
                try {
                  s.remove();
                } catch (err) {
                  s.error(err);
                }
              }
            }}
          >
            <Trash2 /> Delete (Del)
          </button>
        </div>
      )}
    </>
  );
}

function EntityPicker({
  s,
  label,
  value,
  set,
  parent = false,
}: Props & { label: string; value?: string; set: (id: string) => void; parent?: boolean }) {
  const items = useMemo<PickerItem[]>(() => {
    const out: PickerItem[] = [];
    for (const e of s.zone.entities) {
      if (parent && e.id === s.selected) continue;
      const parentName = e.parent ? s.scene.nodes.get(e.parent)?.name : undefined;
      const badge = e.spawn
        ? 'spawn'
        : e.transfer
          ? 'transfer'
          : e.npc || e.ai?.enabled
            ? 'NPC'
            : e.mesh
              ? 'mesh'
              : 'group';
      out.push({
        id: e.id,
        name: e.name,
        subtitle: parentName ? `${parentName} / ${e.id.slice(0, 6)}` : e.id.slice(0, 8),
        group: badge,
        badge,
        searchText: `${e.name} ${e.id} ${parentName ?? ''} ${e.spawn ?? ''} ${e.npc ?? ''}`,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [s.zone.entities, s.scene.nodes, parent, s.selected]);

  return (
    <ResourcePicker
      compact
      label={label}
      value={value || undefined}
      placeholder={parent ? 'Scene root' : 'Choose entity…'}
      items={items}
      onChange={(next) => set(next ?? '')}
    />
  );
}

function PropertiesView({
  defaults = {},
  overrides,
  descriptions,
  set,
}: {
  defaults?: Properties;
  overrides: Properties;
  descriptions?: Record<string, string>;
  set: (next: Properties) => void;
}) {
  const merged = { ...defaults, ...overrides };
  const updateValue = (k: string, nextVal: Properties[string]) => {
    const nextOverrides = { ...overrides };
    if (Object.hasOwn(defaults, k) && nextVal === defaults[k]) {
      delete nextOverrides[k];
    } else {
      nextOverrides[k] = nextVal;
    }
    set(nextOverrides);
  };
  const resetValue = (k: string) => {
    const nextOverrides = { ...overrides };
    delete nextOverrides[k];
    set(nextOverrides);
  };
  return (
    <>
      {Object.entries(merged).map(([k, v]) => {
        const caption = descriptions?.[k]?.trim();
        const isOverridden = Object.hasOwn(overrides, k) && Object.hasOwn(defaults, k);
        return (
          <Fragment key={k}>
            <div className="prop-row-wrap">
              {typeof v === 'number' ? (
                <Num label={k} value={v} set={(n) => updateValue(k, n)} />
              ) : typeof v === 'boolean' ? (
                <label>
                  {k}
                  <input
                    type="checkbox"
                    checked={v}
                    onChange={(e) => updateValue(k, e.target.checked)}
                  />
                </label>
              ) : (
                <Field label={k} value={v} set={(n) => updateValue(k, n)} />
              )}
              {isOverridden && (
                <button
                  type="button"
                  className="prop-reset-btn"
                  title={`Reset to default (${String(defaults[k])})`}
                  aria-label={`Reset ${k} to default`}
                  onClick={() => resetValue(k)}
                >
                  ↺
                </button>
              )}
            </div>
            {caption && <p className="field-hint prop-caption">{caption}</p>}
          </Fragment>
        );
      })}
    </>
  );
}

export function Attachments({
  s,
  e,
  onOpenScript,
  onOpenGateway,
}: Props & { e: Entity; onOpenScript?: (scriptId: string) => void; onOpenGateway?: () => void }) {
  const [signal, setSignal] = useState(e.trigger ? 'entered' : 'interacted'),
    [method, setMethod] = useState('OnSignal'),
    [target, setTarget] = useState('');
  const [createOpen, setCreateOpen] = useState<{ initialName: string } | null>(null);
  const attached = new Set(e.scripts.map((a) => a.script));
  const availableScripts = useMemo(
    () => effectiveZone(s.zone).scripts,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [s.zone, s.zone.scripts, s.zone.resourceRefs, s.version],
  );
  const effectiveScriptMeta = (scriptId: string) => {
    const base = availableScripts[scriptId];
    const draft = s.drafts.get(scriptId);
    if (!draft) {
      return {
        defaults: base?.defaults ?? {},
        descriptions: base?.propertyDescriptions,
      };
    }
    let defaults = base?.defaults ?? {};
    try {
      const parsed = JSON.parse(draft.defaults || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        defaults = parsed as Properties;
      }
    } catch {
      // Keep last valid defaults while the draft JSON is incomplete.
    }
    return {
      defaults,
      descriptions: draft.descriptions ?? base?.propertyDescriptions,
    };
  };
  const signalSuggestions = useMemo(() => {
    const out: string[] = [];
    const add = (name: string) => {
      if (name && !out.includes(name)) out.push(name);
    };
    if (typeof e.trigger === 'number' && e.trigger > 0) {
      add('entered');
      add('exited');
    }
    add('interacted');
    for (const attachment of e.scripts) {
      const source = availableScripts[attachment.script]?.source ?? '';
      for (const m of source.matchAll(/DeclareSignal\s*\(\s*["']([^"']+)["']/g)) {
        if (m[1]) add(m[1]);
      }
    }
    return out;
  }, [e.trigger, e.scripts, availableScripts]);
  const methodSuggestions = useMemo(() => {
    const targetEntity = target ? s.scene.nodes.get(target) : undefined;
    if (!targetEntity) return [];
    const lifecycle = new Set(['OnReady', 'OnTick', 'OnDestroy', 'OnUpdate']);
    const primary: string[] = [];
    const secondary: string[] = [];
    for (const attachment of targetEntity.scripts) {
      const source = availableScripts[attachment.script]?.source ?? '';
      for (const m of source.matchAll(/function\s+[A-Za-z_]\w*:([A-Za-z_]\w*)\s*\(/g)) {
        const name = m[1];
        if (!name || primary.includes(name) || secondary.includes(name)) continue;
        if (lifecycle.has(name)) secondary.push(name);
        else primary.push(name);
      }
    }
    return [...primary, ...secondary];
  }, [target, s.scene, availableScripts]);
  const scriptItems = useMemo<PickerItem[]>(
    () =>
      Object.entries(availableScripts)
        .filter(([, sc]) => (sc.kind ?? 'behaviour') === 'behaviour')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, sc]) => ({
          id: k,
          name: baseName(k),
          subtitle: k,
          group: groupFromId(k, 'root'),
          badge: sc.audience ?? 'client',
          disabled: attached.has(k),
        })),
    [availableScripts, e.scripts],
  );
  return (
    <fieldset disabled={!s.access.can('editor.scripts')}>
      <h3>Behaviours</h3>
      {e.scripts.map((a, i) => (
        <div key={`${a.script}-${i}`}>
          <div className="row">
            <AuthoringReferenceBadge
              s={s}
              id={a.script}
              kind="script"
              onOpenGateway={onOpenGateway}
            />
            <button
              type="button"
              className="script-link"
              title={
                Object.hasOwn(s.zone.scripts, a.script)
                  ? 'Open ' + a.script + ' in Lua IDE'
                  : 'Gateway script · edit its source in the Gateway content dialog'
              }
              onClick={() => {
                if (Object.hasOwn(s.zone.scripts, a.script)) onOpenScript?.(a.script);
                else onOpenGateway?.();
              }}
            >
              <Code2 />
              <span>{a.script}</span>
            </button>
            <button
              className="end"
              title="Detach behaviour from this entity (keeps script resource)"
              aria-label="Detach behaviour"
              onClick={() => s.editId(e.id, { scripts: e.scripts.filter((_, j) => i !== j) })}
            >
              <X />
            </button>
          </div>
          {(() => {
            const meta = effectiveScriptMeta(a.script);
            return (
              <PropertiesView
                defaults={meta.defaults}
                overrides={a.props}
                descriptions={meta.descriptions}
                set={(props) =>
                  s.editId(e.id, { scripts: e.scripts.map((b, j) => (i === j ? { ...a, props } : b)) })
                }
              />
            );
          })()}
        </div>
      ))}
      <ResourcePicker
        compact
        title="Attach Lua behaviour"
        items={scriptItems}
        emptyText="No behaviour scripts yet. Click New script to create one."
        onChange={(scriptKey) => {
          if (scriptKey) s.editId(e.id, { scripts: [...e.scripts, { script: scriptKey, props: {} }] });
        }}
        headerAction={({ close, query }) => (
          <button
            type="button"
            className="picker-action-btn"
            onClick={() => {
              close();
              setCreateOpen({ initialName: query.trim() });
            }}
          >
            <Plus size={14} /> New script
          </button>
        )}
        renderTrigger={({ open }) => (
          <button
            type="button"
            className="wide"
            disabled={!s.access.can('editor.scripts')}
            onClick={open}
          >
            <Plus />
            Attach Lua behaviour
          </button>
        )}
      />
      <CreateScriptDialog
        open={createOpen !== null}
        onClose={() => setCreateOpen(null)}
        existingKeys={s.zone.scripts}
        mode="attach"
        initialName={createOpen?.initialName}
        entityName={e.name}
        onCreate={({ key, script, openInEditor }) => {
          try {
            const createdKey = createScript(s, key, script);
            s.editId(e.id, { scripts: [...e.scripts, { script: createdKey, props: {} }] });
            s.toast(`Created and attached ${baseName(createdKey)}`);
            if (openInEditor) onOpenScript?.(createdKey);
          } catch (err) {
            s.error(err);
          }
        }}
      />
      <h3>Signals</h3>
      {e.wires.map((w, i) => (
        <div className="row" key={`${w.signal}-${w.target}-${w.method}-${i}`}>
          <span>
            {w.signal} → {s.scene.nodes.get(w.target)?.name}.{w.method}
          </span>
          <button
            title="Disconnect"
            onClick={() => s.edit({ wires: e.wires.filter((_, j) => j !== i) })}
          >
            <Unplug />
          </button>
        </div>
      ))}
      <details>
        <summary>Connect signal</summary>
        <label>
          Signal
          <input
            type="text"
            list="entity-signal-options"
            value={signal}
            placeholder="interacted / entered / custom"
            onChange={(ev) => setSignal(ev.target.value)}
          />
          <datalist id="entity-signal-options">
            {signalSuggestions.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <EntityPicker s={s} label="Target" value={target} set={setTarget} />
        <label>
          Method
          <input
            type="text"
            list="entity-method-options"
            value={method}
            placeholder="Select target to list Lua methods"
            onChange={(ev) => setMethod(ev.target.value)}
          />
          <datalist id="entity-method-options">
            {methodSuggestions.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <button
          disabled={!signal || !method || !target}
          onClick={() => s.edit({ wires: [...e.wires, { signal, target, method }] })}
        >
          Connect
        </button>
      </details>
    </fieldset>
  );
}

export function Inspector({
  s,
  focus,
  onOpenScript,
  onOpenRpgNpc,
  onOpenAi,
  onOpenGateway,
}: Props & {
  focus: () => void;
  onOpenScript?: (scriptId: string) => void;
  onOpenRpgNpc?: (archetypeId: string) => void;
  onOpenGateway?: () => void;
  onOpenAi?: (
    kind:
      | 'channel'
      | 'profile'
      | 'behaviours'
      | 'actions'
      | 'considerations'
      | 'personalities'
      | 'situations'
      | 'factProviders',
    id: string,
  ) => void;
}) {
  const [zones, setZones] = useState<{ name: string; id: string }[]>([]);
  const [dropActive, setDropActive] = useState(false);
  const activeZone = effectiveZone(s.zone);
  const modelPicker = useModelPicker(activeZone.assets, s.resources, s.version);
  const zoneLibs = librariesFor(s.zone);
  const rpgCatalog = useMemo(() => {
    try {
      return parseCatalog(sourceFor(effectiveZone(s.zone)));
    } catch {
      return undefined;
    }
  }, [s.zone, s.zone.rpg, s.zone.metadata.project, s.zone.libraryRefs, zoneLibs]);
  const studioAi = useMemo(
    () => effectiveStudioAi(s),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [s.zone.ai, s.zone.libraryRefs, s.version],
  );
  useEffect(() => {
    storage
      .list()
      .then(setZones)
      .catch(() => {});
  }, [s.zone.id, s.saved]);
  const e = s.current;
  if (!e)
    return (
      <>
        <h2>Inspector</h2>
        <p>Select an entity in the scene or hierarchy to edit its components.</p>
      </>
    );
  const npcArchetype = e.npc ? rpgCatalog?.npcs[e.npc] : undefined;
  const hasArchetypeVisual = !!(npcArchetype?.representation || npcArchetype?.representationRef);
  const inherited = e.representation === undefined && !e.representationRef;
  const shownRef = inherited ? npcArchetype?.representationRef : e.representationRef;
  const shownRepresentation = inherited ? npcArchetype?.representation : e.representation;
  const selectedModelId = shownRepresentation?.base ?? e.mesh;
  const selectedModelInfo = modelPicker.info(selectedModelId);
  const showRepresentationEditor =
    e.representation !== undefined ||
    hasArchetypeVisual ||
    !!selectedModelInfo;
  const archetypeHasAi = !!npcArchetype?.ai?.enabled;
  const behaviourItems: PickerItem[] = Object.entries({
    ...(ENGINE_AI_DEFINITIONS.behaviours ?? {}),
    ...(studioAi.behaviours ?? {}),
  }).map(([id, def]) => ({
    id,
    name: def.name?.trim() || id,
    subtitle: def.description || 'Behaviour package',
    group: Object.hasOwn(ENGINE_AI_DEFINITIONS.behaviours ?? {}, id) ? 'Engine behaviours' : 'Behaviours',
  }));
  const personalityItems: PickerItem[] = Object.entries({
    ...(ENGINE_AI_DEFINITIONS.personalities ?? {}),
    ...(studioAi.personalities ?? {}),
  }).map(([id, def]) => ({
    id,
    name: def.name?.trim() || id,
    subtitle: def.description || 'Personality profile',
    group: Object.hasOwn(ENGINE_AI_DEFINITIONS.personalities ?? {}, id) ? 'Engine personalities' : 'Personalities',
  }));
  const tryEdit = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      s.error(err);
    }
  };
  const t = e.transform;
  const prefabSource = e.prefab ? prefabSourceFor(s.zone, e.prefab, e.prefabRef) : undefined;
  const overrides = e.prefabOverrides ?? [];
  const update = (key: keyof typeof t, value: number) =>
    tryEdit(() => s.edit({ transform: { ...t, [key]: value } }));
  const snapToGround = () => {
    const wp = s.scene.position(e.id);
    const g = support(s.zone, s.scene, wp);
    if (g === undefined) return;
    const m = s.scene.world.get(e.id)!.clone();
    m.elements[13] = g;
    if (e.parent) m.premultiply(s.scene.world.get(e.parent)!.clone().invert());
    tryEdit(() => s.edit({ transform: transform(m) }));
  };
  return (
    <fieldset
      className={dropActive ? 'drop-target' : ''}
      disabled={!s.access.can('editor.entities')}
      key={e.id}
      onDragOver={(ev) => {
        if (getDrag()?.kind === 'script') {
          ev.preventDefault();
          setDropActive(true);
        }
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(ev) => {
        setDropActive(false);
        const drag = readDrag(ev);
        if (drag?.kind === 'script') {
          ev.preventDefault();
          tryEdit(() => attachScriptToEntity(s, e.id, drag.id));
        }
      }}
    >
      <div className="title">
        <h2>Inspector</h2>
        <div className="row">
          <button title="Focus (F)" onClick={focus}>
            <Crosshair />
          </button>
          <button title="Duplicate (Ctrl+D)" onClick={() => tryEdit(() => duplicateSelected(s))}>
            <Copy />
          </button>
          <button
            className="danger"
            title="Delete (Del)"
            disabled={e.spawn === 'start'}
            onClick={() => {
              if (!s.scene.children.get(e.id)?.size || confirm('Delete this hierarchy?'))
                tryEdit(() => s.remove());
            }}
          >
            <Trash2 />
          </button>
        </div>
      </div>
      {e.prefab && (
        <div className="component-box prefab-source-panel">
          <div className="row">
            <PackagePlus />
            <span>
              Prefab source: <strong>{prefabSource?.prefab.name ?? e.prefab}</strong>
            </span>
          </div>
          <small>
            {prefabSource
              ? prefabSource.owner === 'resource'
                ? `Gateway resource · template ${e.template}`
                : `${prefabSource.owner === 'local' ? 'This Zone (Local)' : `Shared library${prefabSource.libraryId ? ' · ' + prefabSource.libraryId : ''}`} · template ${e.template}`
              : 'Source unavailable'}
          </small>
          <AuthoringReferenceBadge
            s={s}
            id={e.prefab}
            instance={e}
            kind="prefab"
            onOpenGateway={onOpenGateway}
          />
          {prefabSource && (
            <button
              type="button"
              className="wide"
              onClick={() => {
                tryEdit(() => s.openPrefabEdit(e.prefab!, e.prefabRef));
              }}
            >
              Edit source prefab
            </button>
          )}
          {overrides.length > 0 && (
            <div className="prefab-overrides-list">
              <div className="row">
                <span>Instance overrides ({overrides.length})</span>
                <button
                  type="button"
                  className="end prefab-reset"
                  onClick={() => tryEdit(() => s.resetOverride([]))}
                >
                  Reset all
                </button>
              </div>
              {overrides.map((entry, index) => (
                <div className="row prefab-override-row" key={`${entry.path.join('.')}:${index}`}>
                  <code>{entry.path.join('.')}</code>
                  <button
                    type="button"
                    className="prefab-reset"
                    title={`Reset ${entry.path.join('.')} to inherited`}
                    onClick={() => tryEdit(() => s.resetOverride(entry.path))}
                  >
                    Reset
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className={hasOverride(e, ['name']) ? 'prefab-override-field' : ''}>
        <Field label="Name" value={e.name} set={(name) => tryEdit(() => s.edit({ name }))} />
        <OverrideReset s={s} e={e} path={['name']} label="name" />
      </div>
      <div className={hasOverride(e, ['enabled']) ? 'prefab-override-field' : ''}>
        <label>
          Enabled
          <input
            type="checkbox"
            checked={e.enabled}
            onChange={(ev) => tryEdit(() => s.edit({ enabled: ev.target.checked }))}
          />
        </label>
        <OverrideReset s={s} e={e} path={['enabled']} label="enabled" />
      </div>
      <EntityPicker
        s={s}
        parent
        label="Parent"
        value={e.parent}
        set={(id) =>
          tryEdit(() => {
            const { transform: local, parent } = s.scene.reparent(e.id, id || undefined);
            s.edit({ transform: local, parent });
          })
        }
      />
      <button
        className="wide"
        onClick={() => {
          const name = nameFor('Prefab name', e.name, {});
          if (name)
            s.change('prefabs', { ...s.zone.prefabs, [uid()]: s.prefab(name) }, 'editor.entities');
        }}
      >
        <PackagePlus />
        Create prefab
      </button>
      <PrototypeFields s={s} node={e} npcs={Object.keys(rpgCatalog?.npcs ?? {})} items={Object.keys(rpgCatalog?.items ?? {})} tryEdit={tryEdit} />
      <h3>Local transform</h3>
      <div className="row">
        {(['translate', 'rotate'] as const).map((m) => (
          <button
            className={m === s.gizmo ? 'chosen' : ''}
            key={m}
            onClick={() => {
              s.gizmo = m;
              s.notify();
            }}
          >
            {m === 'translate' ? 'Move' : 'Rotate'}
          </button>
        ))}
        <label>
          Snap
          <input
            type="checkbox"
            checked={s.snap}
            onChange={() => {
              s.snap = !s.snap;
              s.notify();
            }}
          />
        </label>
      </div>
      <div className={hasOverride(e, ['transform']) ? 'prefab-override-field' : ''}>
        <div className="axes">
          {(['x', 'y', 'z'] as const).map((k) => (
            <Num key={k} label={k.toUpperCase()} value={t[k]} set={(v) => update(k, v)} />
          ))}
        </div>
        <div className="axes">
          {(['pitch', 'yaw', 'roll'] as const).map((k) => (
            <Num key={k} label={k} value={t[k]} set={(v) => update(k, v)} />
          ))}
        </div>
        <Num label="Scale" value={t.scale} min={0.001} set={(v) => update('scale', v)} />
        <OverrideReset s={s} e={e} path={['transform']} label="transform" />
      </div>
      <button className="wide" onClick={snapToGround}>
        Snap to ground
      </button>
      <h3>Components</h3>
      {e.solid ? (
        <fieldset>
          <legend>Structural box · top pivot</legend>
          {(['width', 'height', 'depth'] as const).map((k) => (
            <Num
              key={k}
              label={k}
              min={0.02}
              max={1024}
              value={e.solid![k]}
              set={(v) => tryEdit(() => s.edit({ solid: { ...e.solid!, [k]: v } }))}
            />
          ))}
          <AuthoringReferenceBadge
            s={s}
            id={e.solid.material}
            instance={e.materialRef ? e : undefined}
            kind="material"
            onOpenGateway={onOpenGateway}
          />
          <MaterialSelect
            library={activeZone.library}
            label="Material"
            value={e.solid.material}
            onChange={(material) =>
              tryEdit(() => s.edit({ solid: { ...e.solid!, material } }))
            }
            onEditPalette={() => {
              s.shelf = 'Materials';
              s.notify();
            }}
          />
          {!e.solid.material && (
            <label>
              Finish
              <input
                type="color"
                value={e.solid.color}
                onChange={(ev) =>
                  tryEdit(() => s.edit({ solid: { ...e.solid!, color: ev.target.value } }))
                }
              />
            </label>
          )}
          <label>
            <input
              type="checkbox"
              checked={!!e.solid.hidden}
              onChange={(ev) =>
                tryEdit(() => s.edit({ solid: { ...e.solid!, hidden: ev.target.checked } }))
              }
            />
            Collision only
          </label>
          <button onClick={() => tryEdit(() => s.edit({ solid: undefined }))}>Remove box</button>
        </fieldset>
      ) : (
        <button
          onClick={() =>
            tryEdit(() => s.edit({ solid: { width: 4, height: 0.25, depth: 4, color: '#998774' } }))
          }
        >
          <Plus />
          Walkable box
        </button>
      )}
      <div className={hasOverride(e, ['mesh']) ? 'prefab-override-field' : ''}>
        <ResourcePicker
          compact
          label="Mesh"
          value={normalizeModelPickerId(selectedModelId)}
          placeholder="None"
          clearable={!shownRepresentation?.parts?.length}
          missingLabel={(id) =>
            !s.gatewayContent &&
            id.includes(':') &&
            !id.startsWith('engine:') &&
            !id.startsWith('project:')
              ? `${labelFromId(id)} (sign in to resolve)`
              : `${id} (missing)`
          }
          items={
            shownRepresentation !== undefined
              ? modelPicker.items.filter((item) => !!modelPicker.info(item.id))
              : modelPicker.items
          }
          onChange={(mesh) =>
            tryEdit(() => {
              if (shownRepresentation !== undefined) {
                s.edit({
                  representationRef: undefined,
                  representation: mesh
                    ? changeRepresentationBase(shownRepresentation, mesh)
                    : undefined,
                });
              } else s.edit({ mesh });
            })
          }
        />
        <OverrideReset s={s} e={e} path={['mesh']} label="mesh" />
        <AuthoringReferenceBadge
          s={s}
          id={selectedModelId}
          instance={e.meshRef && selectedModelId === e.mesh ? e : undefined}
          kind="model"
          onOpenGateway={onOpenGateway}
        />
      </div>
      {selectedModelInfo && (
        <p className="ai-help">
          Bundled {selectedModelInfo.format.toUpperCase()} model ·{' '}
          {selectedModelInfo.capabilities.skinned ? 'skeletal' : 'static'} ·{' '}
          {selectedModelInfo.capabilities.jointCount} joints · {selectedModelInfo.capabilities.clipCount}{' '}
          clips · {selectedModelInfo.dependencies.length} dependencies
        </p>
      )}
      <div className={hasOverride(e, ['representation']) || hasOverride(e, ['representationRef']) ? 'prefab-override-field' : ''}>
          {hasArchetypeVisual && inherited && (
            <p className="ai-help model-representation-inherited" role="status">
              Representation inherited from NPC archetype {npcArchetype?.name ?? e.npc}. Editing
              creates an entity-level override.
            </p>
          )}
          <RepresentationPicker
            key={`rep-picker:${e.id}`}
            session={s}
            pinned={shownRef}
            onSelect={(representation, representationRef) => tryEdit(() =>
              s.edit({ representation: inherited && shownRef && !representationRef && !representation ? null : representation, representationRef }),
            )}
          />
          {!shownRef && showRepresentationEditor && (
            <ModelRepresentationEditor
              key={`rep-editor:${e.id}`}
              value={shownRepresentation}
              fallbackBase={e.mesh}
              modelPicker={modelPicker}
              resources={s.resources}
              session={s}
              onChange={(representation) => tryEdit(() => s.edit({ representation, representationRef: undefined }))}
            />
          )}
          {hasArchetypeVisual && !inherited && (
            <div className="row model-representation-actions">
              <button
                type="button"
                onClick={() => tryEdit(() => s.edit({ representation: undefined, representationRef: undefined }))}
              >
                Use archetype default
              </button>
              <button
                type="button"
                onClick={() => tryEdit(() => s.edit({ representation: null, representationRef: undefined }))}
              >
                No representation
              </button>
            </div>
          )}
          <OverrideReset s={s} e={e} path={['representation']} label="representation" />
          <OverrideReset s={s} e={e} path={['representationRef']} label="representation reference" />
      </div>
      {(e.mesh || e.representation?.base) && (
        <div className={hasOverride(e, ['clip']) ? 'prefab-override-field' : ''}>
          <Field
            label={e.representation?.animationProfile ? 'Animation state' : 'Clip'}
            value={e.clip ?? ''}
            set={(clip) => tryEdit(() => s.edit({ clip: clip || undefined }))}
          />
          <OverrideReset s={s} e={e} path={['clip']} label="clip" />
        </div>
      )}
      {(['collider', 'trigger', 'light'] as const).map((k) => (
        <div key={k}>
          <div className="row">
            {e[k] === undefined ? (
              <button onClick={() => tryEdit(() => s.edit({ [k]: k === 'light' ? '#ffe3aa' : 1 }))}>
                <Plus />
                {k === 'collider' ? 'Collider' : k === 'trigger' ? 'Trigger' : 'Light'}
              </button>
            ) : (
              <>
                {k === 'light' ? (
                  <label>
                    Light
                    <input
                      type="color"
                      value={e.light}
                      onChange={(ev) => tryEdit(() => s.edit({ light: ev.target.value }))}
                    />
                  </label>
                ) : (
                  <Num
                    label={k === 'trigger' ? 'Trigger radius (m)' : 'Collider radius (m)'}
                    value={e[k]!}
                    min={0}
                    set={(v) => tryEdit(() => s.edit({ [k]: v }))}
                  />
                )}
                <button title={'Remove ' + k} onClick={() => tryEdit(() => s.edit({ [k]: undefined }))}>
                  <X />
                </button>
              </>
            )}
          </div>
          {k === 'trigger' && e.trigger !== undefined && (
            <p className="ai-help">
              Emits &quot;entered&quot; / &quot;exited&quot; (actor) when a player crosses this radius. Handle via{' '}
              <code>self.entity:Connect(&quot;entered&quot;, fn)</code> or Signals below.
            </p>
          )}
        </div>
      ))}
      <div className="row">
        {e.spawn === undefined ? (
          <button
            onClick={() =>
              tryEdit(() => s.edit({ spawn: uniqueKey(e.name.trim() || 'spawn', s.zone.spawns) }))
            }
          >
            <Plus />
            Spawn
          </button>
        ) : (
          <>
            <Field
              label="Spawn key"
              value={e.spawn}
              set={(key) => tryEdit(() => s.edit({ spawn: key.trim() }))}
            />
            <button
              title={e.spawn === 'start' ? "The 'start' spawn is required" : 'Remove spawn'}
              disabled={e.spawn === 'start'}
              onClick={() => tryEdit(() => s.edit({ spawn: undefined, respawnPool: undefined }))}
            >
              <X />
            </button>
          </>
        )}
      </div>
      {e.transfer === undefined ? (
        <div className="row">
          <button
            onClick={() =>
              tryEdit(() =>
                s.edit({
                  transfer: {
                    key: uniqueKey(e.name.trim() || 'transfer', s.zone.transitions),
                    zone: s.zone.id,
                    spawn: 'start',
                  },
                }),
              )
            }
          >
            <Plus />
            Transfer
          </button>
        </div>
      ) : (
        <div className="component-box">
          <div className="row">
            <ArrowRightLeft className="icon-transfer" />
            <span>Transfer</span>
            <button
              className="end"
              title="Remove transfer"
              onClick={() => tryEdit(() => s.edit({ transfer: undefined }))}
            >
              <X />
            </button>
          </div>
          <Field
            label="Transfer key"
            value={e.transfer.key}
            set={(key) => tryEdit(() => s.edit({ transfer: { ...e.transfer!, key: key.trim() } }))}
          />
          <ResourcePicker
            compact
            label="Destination location"
            value={e.transfer.zone}
            clearable={false}
            items={[
              {
                id: s.zone.id,
                name: `${s.zone.name} (this zone)`,
                subtitle: s.zone.id,
                group: 'Current',
              },
              ...zones
                .filter((item) => item.id !== s.zone.id)
                .map((item) => ({
                  id: item.id,
                  name: item.name,
                  subtitle: item.id,
                  group: 'Zones',
                })),
            ]}
            onChange={(next) => {
              if (next) tryEdit(() => s.edit({ transfer: { ...e.transfer!, zone: next } }));
            }}
          />
          <Field
            label="Location ID"
            value={e.transfer.zone}
            set={(value) => {
              if (/^[a-zA-Z0-9_-]{1,128}$/.test(value.trim()))
                tryEdit(() => s.edit({ transfer: { ...e.transfer!, zone: value.trim() } }));
            }}
          />
          <Field
            label="Target spawn"
            value={e.transfer.spawn ?? ''}
            set={(spawn) =>
              tryEdit(() => s.edit({ transfer: { ...e.transfer!, spawn: spawn || undefined } }))
            }
          />
          <label className="row">
            <input
              type="checkbox"
              checked={Boolean(e.transfer.menuTravel)}
              onChange={(ev) =>
                tryEdit(() =>
                  s.edit({
                    transfer: {
                      ...e.transfer!,
                      menuTravel: ev.target.checked,
                    },
                  }),
                )
              }
            />
            <span>Show in travel menu</span>
          </label>
          {e.transfer.menuTravel && (
            <div className="row">
              <Field
                label="Requires discovery key"
                value={e.transfer.requiresDiscovery ?? ''}
                placeholder={`discovered.${e.transfer.zone}`}
                set={(requiresDiscovery) =>
                  tryEdit(() =>
                    s.edit({
                      transfer: {
                        ...e.transfer!,
                        requiresDiscovery: requiresDiscovery.trim() || undefined,
                      },
                    }),
                  )
                }
              />
              <button
                type="button"
                title={`Set to discovered.${e.transfer.zone}`}
                onClick={() =>
                  tryEdit(() =>
                    s.edit({
                      transfer: {
                        ...e.transfer!,
                        requiresDiscovery: `discovered.${e.transfer!.zone}`,
                      },
                    }),
                  )
                }
              >
                Use zone
              </button>
            </div>
          )}
        </div>
      )}
        <Attachments s={s} e={e} onOpenScript={onOpenScript} onOpenGateway={onOpenGateway} />
      <h3>Gameplay &amp; AI</h3>
      <div className="component-box">
        <ResourcePicker
          compact
          label="NPC Archetype"
          value={e.npc}
          placeholder="None"
          items={Object.entries(rpgCatalog?.npcs ?? {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([archId, arch]) => ({
              id: archId,
              name: arch.name ?? archId,
              subtitle: [
                archId,
                arch.class ? (rpgCatalog?.classes[arch.class]?.name ?? arch.class) : null,
              ]
                .filter(Boolean)
                .join(' · '),
              group: arch.ai?.enabled ? (arch.ai.role ?? 'AI') : 'Static',
              badge: arch.ai?.enabled ? 'AI' : undefined,
            }))}
          onChange={(npc) => tryEdit(() => s.edit({ npc }))}
        />
        {e.npc && (
          <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
            {npcArchetype && (
              <small style={{ color: 'var(--muted)', flex: '1 1 auto' }}>
                {[
                  npcArchetype.class
                    ? (rpgCatalog?.classes[npcArchetype.class]?.name ?? npcArchetype.class)
                    : null,
                  npcArchetype.ai?.enabled ? `AI: ${npcArchetype.ai.role ?? 'enabled'}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'Profile assigned'}
              </small>
            )}
            {onOpenRpgNpc && npcArchetype && (
              <button type="button" onClick={() => onOpenRpgNpc(e.npc!)}>
                Edit archetype
              </button>
            )}
          </div>
        )}
      </div>
      <div className="component-box">
        <div className="row">
          <span>Interactions</span>
        </div>
        {(e.interactions ?? []).map((act, idx) => (
          <div className="row" key={`${act.id}:${idx}`} style={{ gap: 4 }}>
            <input
              type="text"
              aria-label="Interaction action ID"
              placeholder="id"
              defaultValue={act.id}
              style={{ width: '42%' }}
              onBlur={(ev) => {
                const id = ev.target.value.trim();
                if (!id || id === act.id) return;
                const next = (e.interactions ?? []).map((item, i) =>
                  i === idx ? { ...item, id } : item,
                );
                tryEdit(() => s.edit({ interactions: next }));
              }}
            />
            <input
              type="text"
              aria-label="Interaction label"
              placeholder="Label"
              defaultValue={act.label}
              style={{ flex: 1 }}
              onBlur={(ev) => {
                const label = ev.target.value.trim();
                if (!label || label === act.label) return;
                const next = (e.interactions ?? []).map((item, i) =>
                  i === idx ? { ...item, label } : item,
                );
                tryEdit(() => s.edit({ interactions: next }));
              }}
            />
            <button
              type="button"
              title="Remove interaction"
              onClick={() => {
                const next = (e.interactions ?? []).filter((_, i) => i !== idx);
                tryEdit(() => s.edit({ interactions: next.length ? next : undefined }));
              }}
            >
              <X />
            </button>
          </div>
        ))}
        <div className="row">
          <button
            type="button"
            onClick={() => {
              const existing = e.interactions ?? [];
              let n = existing.length + 1;
              let nextId = `action_${n}`;
              while (existing.some((a) => a.id === nextId)) nextId = `action_${++n}`;
              tryEdit(() =>
                s.edit({
                  interactions: [...existing, { id: nextId, label: 'Interact' }],
                  interactive: true,
                }),
              );
            }}
          >
            <Plus />
            Add action
          </button>
        </div>
      </div>

      <div className="component-box">
        <div className="row">
          <span>Tags</span>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
          {(e.tags ?? []).map((tag) => (
            <button
              key={tag}
              type="button"
              title={'Remove tag ' + tag}
              onClick={() => tryEdit(() => s.edit({ tags: (e.tags ?? []).filter((t) => t !== tag) }))}
            >
              {tag} ×
            </button>
          ))}
        </div>
        <div className="row">
          <input
            type="text"
            placeholder="Add tag (Enter)"
            onKeyDown={(ev) => {
              if (ev.key !== 'Enter') return;
              ev.preventDefault();
              const input = ev.currentTarget;
              const tag = input.value.trim();
              if (!tag) return;
              if (!(e.tags ?? []).includes(tag)) {
                tryEdit(() => s.edit({ tags: [...(e.tags ?? []), tag] }));
              }
              input.value = '';
            }}
          />
        </div>
      </div>

      <AffordancesSection s={s} e={e} onOpenAi={onOpenAi} />

      {!e.ai?.enabled ? (
        <div className="row">
          <button
            type="button"
            onClick={() =>
              tryEdit(() =>
                s.edit({
                  ai: {
                    enabled: true,
                    role: 'scout',
                    dialogueRole: 'any',
                    sightRadius: 18,
                    hearingRadius: 28,
                    moveSpeed: 3.6,
                    decisionCooldown: 1.6,
                    useBuiltInLocomotion: true,
                  },
                }),
              )
            }
          >
            <Plus />
            {archetypeHasAi ? 'Override NPC AI' : 'NPC AI'}
          </button>
        </div>
      ) : (
        <div className="component-box">
          <div className="row">
            <Bot />
            <span>{archetypeHasAi ? 'NPC AI overrides' : 'NPC AI'}</span>
            <OverrideReset s={s} e={e} path={['ai']} label="AI" />
            <button
              type="button"
              className="end"
              title="Disable NPC AI"
              onClick={() => tryEdit(() => s.edit({ ai: undefined }))}
            >
              <X />
            </button>
          </div>
          <ResourcePicker
            label="Behaviour package"
            value={e.ai.behaviour ?? undefined}
            items={behaviourItems}
            placeholder={e.ai.behaviour === null ? 'Explicitly cleared' : 'Inherited / engine default'}
            onChange={(behaviour) =>
              tryEdit(() => s.edit({ ai: { ...e.ai!, behaviour: behaviour ?? null } }))
            }
          />
          <div className="ai-condition-row">
            {typeof e.ai.behaviour === 'string' && (
              <button
                type="button"
                className="ai-link ai-small-btn"
                onClick={() => onOpenAi?.('behaviours', e.ai!.behaviour!)}
              >
                Open behaviour
              </button>
            )}
            <OverrideReset s={s} e={e} path={['ai', 'behaviour']} label="behaviour" />
          </div>
          <ResourcePicker
            label="Personality profile"
            value={e.ai.personality ?? undefined}
            items={personalityItems}
            placeholder={e.ai.personality === null ? 'Explicitly cleared' : 'Inherited / engine default'}
            onChange={(personality) =>
              tryEdit(() => s.edit({ ai: { ...e.ai!, personality: personality ?? null } }))
            }
          />
          <div className="ai-condition-row">
            {typeof e.ai.personality === 'string' && (
              <button
                type="button"
                className="ai-link ai-small-btn"
                onClick={() => onOpenAi?.('personalities', e.ai!.personality!)}
              >
                Open personality
              </button>
            )}
            <OverrideReset s={s} e={e} path={['ai', 'personality']} label="personality" />
          </div>
          <Field
            label="Role"
            value={e.ai.role ?? 'scout'}
            set={(role) => tryEdit(() => s.edit({ ai: { ...e.ai!, role } }))}
          />
          <Field
            label="Dialogue role"
            value={e.ai.dialogueRole ?? 'any'}
            set={(dialogueRole) => tryEdit(() => s.edit({ ai: { ...e.ai!, dialogueRole } }))}
          />
          <Field
            label="Social ID"
            value={e.ai.socialId ?? ''}
            set={(socialId) =>
              tryEdit(() => s.edit({ ai: { ...e.ai!, socialId: socialId || undefined } }))
            }
          />
          <Num
            label="Sight radius"
            value={e.ai.sightRadius ?? 18}
            min={1}
            set={(sightRadius) => tryEdit(() => s.edit({ ai: { ...e.ai!, sightRadius } }))}
          />
          <Num
            label="Hearing radius"
            value={e.ai.hearingRadius ?? 28}
            min={1}
            set={(hearingRadius) => tryEdit(() => s.edit({ ai: { ...e.ai!, hearingRadius } }))}
          />
          <Num
            label="Move speed"
            value={e.ai.moveSpeed ?? 3.6}
            min={0.1}
            step={0.1}
            set={(moveSpeed) => tryEdit(() => s.edit({ ai: { ...e.ai!, moveSpeed } }))}
          />
          <Field
            label="Movement profile"
            value={e.ai.movementProfile ?? ''}
            set={(movementProfile) =>
              tryEdit(() =>
                s.edit({ ai: { ...e.ai!, movementProfile: movementProfile || undefined } }),
              )
            }
          />
          <Num
            label="Decision cooldown"
            value={e.ai.decisionCooldown ?? 1.6}
            min={0.2}
            step={0.1}
            set={(decisionCooldown) => tryEdit(() => s.edit({ ai: { ...e.ai!, decisionCooldown } }))}
          />
          <Num
            label="Softmax temperature"
            value={e.ai.softmaxTemperature ?? 1}
            min={0.01}
            max={1000}
            step={0.05}
            set={(softmaxTemperature) =>
              tryEdit(() => s.edit({ ai: { ...e.ai!, softmaxTemperature } }))
            }
          />
          <Num
            label="Trait variation"
            value={e.ai.variation ?? 1}
            min={0}
            max={2}
            step={0.05}
            set={(variation) => tryEdit(() => s.edit({ ai: { ...e.ai!, variation } }))}
          />
          <label>
            Conspicuous
            <input
              type="checkbox"
              checked={e.ai.conspicuous ?? false}
              onChange={(ev) =>
                tryEdit(() => s.edit({ ai: { ...e.ai!, conspicuous: ev.target.checked } }))
              }
            />
          </label>
          <label>
            Built-in locomotion
            <input
              type="checkbox"
              checked={e.ai.useBuiltInLocomotion ?? true}
              onChange={(ev) =>
                tryEdit(() => s.edit({ ai: { ...e.ai!, useBuiltInLocomotion: ev.target.checked } }))
              }
            />
          </label>
          <h4>Trait Biases</h4>
          {(['greed', 'curiosity', 'industrious', 'courage', 'patience', 'teamwork'] as const).map(
            (trait) => (
              <Num
                key={trait}
                label={trait}
                value={e.ai?.traitBiases?.[trait] ?? 0}
                min={-50}
                max={50}
                step={5}
                set={(v) =>
                  tryEdit(() =>
                    s.edit({
                      ai: {
                        ...e.ai!,
                        traitBiases: { ...(e.ai!.traitBiases ?? {}), [trait]: v },
                      },
                    }),
                  )
                }
              />
            ),
          )}
        </div>
      )}
    </fieldset>
  );
}
