import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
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
import { entity, instantiate, transform, uid, type Entity, type Properties } from '../engine/scene';
import type { Session } from '../engine/session';
import { clamp } from '../engine/terrain';
import { storage } from '../host';
import { Field, Num, nameFor, type Props } from './fields';
import type { EngineViewport } from '../engine/viewport';
import { uniqueKey } from './Markers';
import { endDrag, getDrag, readDrag, startDrag } from './dnd';
import { attachScriptToEntity, baseName } from './vfs';

const isFolder = (e: Entity) =>
  !e.mesh && !e.spawn && !e.transfer && !e.light && !e.collider && !e.trigger && !e.scripts.length;

export function duplicateSelected(s: Session) {
  const e = s.current;
  if (!e) return;
  const p = s.prefab(e.name);
  const nodes = instantiate(p, { x: p.nodes[0].transform.x + 1 });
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

type TreeMenu = { x: number; y: number; id: string };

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

  useEffect(() => {
    if (renaming) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renaming]);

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
    if (e.spawn !== undefined) return <MapPin className="icon-spawn" />;
    if (e.transfer !== undefined) return <ArrowRightLeft className="icon-transfer" />;
    if (e.ai?.enabled) return <Bot />;
    if (hasChildren || isFolder(e)) return <Folder />;
    return <Box />;
  };

  const matches = useMemo(() => {
    if (!trimmed) return [];
    return s.zone.entities.filter(
      (e) =>
        e.name.toLowerCase().includes(trimmed) ||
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
    const badge = hasChildren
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
            'node ' +
            (s.selected === id ? 'chosen ' : '') +
            (dropId === id ? 'drop-target' : '')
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
                e.name +
                (parentName ? ' (in ' + parentName + ')' : '') +
                ' · Double-click to focus'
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
            aria-label="Create entity"
            title="Create entity"
            disabled={!canEdit}
            onClick={() => createNode(entity('Entity', viewPoint()))}
          >
            <Plus />
          </button>
          <button
            aria-label="Create folder"
            title="Create folder"
            disabled={!canEdit}
            onClick={() => createNode(entity('Group', viewPoint()))}
          >
            <FolderPlus />
          </button>
          <button
            aria-label="Create spawn"
            title="Create spawn"
            disabled={!canEdit}
            onClick={() => {
              const key = uniqueKey('spawn', s.zone.spawns);
              const node = entity(key, viewPoint());
              node.spawn = key;
              createNode(node);
            }}
          >
            <MapPin className="icon-spawn" />
          </button>
          <button
            aria-label="Create transfer"
            title="Create transfer"
            disabled={!canEdit}
            onClick={() => {
              const key = uniqueKey('transfer', s.zone.transitions);
              const node = entity(key, viewPoint());
              node.transfer = { key, zone: s.zone.id, spawn: 'start' };
              createNode(node);
            }}
          >
            <ArrowRightLeft className="icon-transfer" />
          </button>
        </div>
      </div>
      <input
        type="search"
        placeholder="Find an entity"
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
      {!graph.nodes.size && <p>Add an entity or drag a prefab from the Project browser.</p>}

      {menu && menuEntity && (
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
            onClick={() => {
              setMenu(null);
              createNode(entity('Entity', viewPoint()), menuEntity.id);
            }}
          >
            <Plus /> Add child entity
          </button>
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => {
              setMenu(null);
              createNode(entity('Group', viewPoint()), menuEntity.id);
            }}
          >
            <FolderPlus /> Add child folder
          </button>
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => {
              setMenu(null);
              const key = uniqueKey('spawn', s.zone.spawns);
              const n = entity(key, viewPoint());
              n.spawn = key;
              createNode(n, menuEntity.id);
            }}
          >
            <MapPin className="icon-spawn" /> Add child spawn
          </button>
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => {
              setMenu(null);
              const key = uniqueKey('transfer', s.zone.transitions);
              const n = entity(key, viewPoint());
              n.transfer = { key, zone: s.zone.id, spawn: 'start' };
              createNode(n, menuEntity.id);
            }}
          >
            <ArrowRightLeft className="icon-transfer" /> Add child transfer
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
  const [filter, search] = useState('');
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of s.zone.entities) counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
    return counts;
  }, [s.zone.entities]);
  const all = s.zone.entities.filter(
    (e) =>
      (!parent || e.id !== s.selected) &&
      (!filter || e.name.toLowerCase().includes(filter.toLowerCase())),
  );
  const options = all.slice(0, 100);
  if (value && !options.find((e) => e.id === value) && s.scene.nodes.has(value))
    options.push(s.scene.nodes.get(value)!);
  return (
    <>
      {s.zone.entities.length > 100 && (
        <input
          type="search"
          placeholder={'Filter ' + label.toLowerCase() + 's'}
          value={filter}
          onChange={(e) => search(e.target.value)}
        />
      )}
      <label>
        {label}
        <select value={value ?? ''} onChange={(e) => set(e.target.value)}>
          <option value="">{parent ? 'Scene root' : 'Choose…'}</option>
          {options.map((e) => (
            <option key={e.id} value={e.id}>
              {(nameCounts.get(e.name) ?? 0) > 1 ? `${e.name} · ${e.id.slice(0, 4)}` : e.name}
            </option>
          ))}
        </select>
      </label>
      {all.length > 100 && (
        <p className="field-hint">Showing 100 of {all.length} — filter to narrow.</p>
      )}
    </>
  );
}

function PropertiesView({ values, set }: { values: Properties; set: (next: Properties) => void }) {
  return (
    <>
      {Object.entries(values).map(([k, v]) =>
        typeof v === 'number' ? (
          <Num key={k} label={k} value={v} set={(n) => set({ ...values, [k]: n })} />
        ) : typeof v === 'boolean' ? (
          <label key={k}>
            {k}
            <input
              type="checkbox"
              checked={v}
              onChange={(e) => set({ ...values, [k]: e.target.checked })}
            />
          </label>
        ) : (
          <Field key={k} label={k} value={v} set={(n) => set({ ...values, [k]: n })} />
        ),
      )}
    </>
  );
}

export function Attachments({
  s,
  e,
  onOpenScript,
}: Props & { e: Entity; onOpenScript?: (scriptId: string) => void }) {
  const [signal, setSignal] = useState('interacted'),
    [method, setMethod] = useState('OnSignal'),
    [target, setTarget] = useState('');
  const attached = new Set(e.scripts.map((a) => a.script));
  return (
    <fieldset disabled={!s.access.can('editor.scripts')}>
      <h3>Behaviours</h3>
      {e.scripts.map((a, i) => (
        <div key={`${a.script}-${i}`}>
          <div className="row">
            <button
              type="button"
              className="script-link"
              title={'Open ' + a.script + ' in Lua IDE'}
              onClick={() => onOpenScript?.(a.script)}
            >
              <Code2 />
              <span>{a.script}</span>
            </button>
            <button
              className="end"
              aria-label="Detach script"
              onClick={() => s.edit({ scripts: e.scripts.filter((_, j) => i !== j) })}
            >
              <X />
            </button>
          </div>
          <PropertiesView
            values={{ ...s.zone.scripts[a.script]?.defaults, ...a.props }}
            set={(props) =>
              s.edit({ scripts: e.scripts.map((b, j) => (i === j ? { ...a, props } : b)) })
            }
          />
        </div>
      ))}
      <select
        aria-label="Attach script"
        value=""
        onChange={(evt) => s.edit({ scripts: [...e.scripts, { script: evt.target.value, props: {} }] })}
      >
        <option value="" disabled>
          + Attach Lua script
        </option>
        {Object.keys(s.zone.scripts).map((k) => (
          <option key={k} value={k} disabled={attached.has(k)}>
            {k}
          </option>
        ))}
      </select>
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
        <Field label="Signal" value={signal} set={setSignal} />
        <EntityPicker s={s} label="Target" value={target} set={setTarget} />
        <Field label="Method" value={method} set={setMethod} />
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
}: Props & { focus: () => void; onOpenScript?: (scriptId: string) => void }) {
  const [zones, setZones] = useState<{ name: string; id: string }[]>([]);
  const [dropActive, setDropActive] = useState(false);
  useEffect(() => {
    storage.list().then(setZones).catch(() => {});
  }, [s.zone.id, s.saved]);
  const e = s.current;
  if (!e)
    return (
      <>
        <h2>Inspector</h2>
        <p>Select an entity in the scene or hierarchy to edit its components.</p>
      </>
    );
  const tryEdit = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      s.error(err);
    }
  };
  const t = e.transform;
  const update = (key: keyof typeof t, value: number) =>
    tryEdit(() => s.edit({ transform: { ...t, [key]: value } }));
  const snapToGround = () => {
    const wp = s.scene.position(e.id);
    const g = s.zone.terrain.sample(wp.x, wp.z);
    if (!g) return;
    const m = s.scene.world.get(e.id)!.clone();
    m.elements[13] = g.y;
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
      <Field label="Name" value={e.name} set={(name) => tryEdit(() => s.edit({ name }))} />
      <label>
        Enabled
        <input
          type="checkbox"
          checked={e.enabled}
          onChange={(ev) => tryEdit(() => s.edit({ enabled: ev.target.checked }))}
        />
      </label>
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
      <button className="wide" onClick={snapToGround}>
        Snap to ground
      </button>
      <h3>Components</h3>
      <label>
        Mesh
        <select
          value={e.mesh ?? ''}
          onChange={(ev) => tryEdit(() => s.edit({ mesh: ev.target.value || undefined }))}
        >
          <option value="">None</option>
          {Object.keys(s.zone.assets).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      {e.mesh && s.zone.assets[e.mesh]?.kind === 'yam' && (
        <Field label="Clip" value={e.clip ?? ''} set={(clip) => tryEdit(() => s.edit({ clip }))} />
      )}
      {(['collider', 'trigger', 'light'] as const).map((k) => (
        <div key={k} className="row">
          {e[k] === undefined ? (
            <button onClick={() => tryEdit(() => s.edit({ [k]: k === 'light' ? '#ffe3aa' : 1 }))}>
              <Plus />
              {k}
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
                  label={k + ' radius'}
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
              onClick={() => tryEdit(() => s.edit({ spawn: undefined }))}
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
          <label>
            Destination zone
            <select
              aria-label="Destination zone"
              value={e.transfer.zone}
              onChange={(ev) =>
                tryEdit(() => s.edit({ transfer: { ...e.transfer!, zone: ev.target.value } }))
              }
            >
              <option value={s.zone.id}>This zone</option>
              {zones
                .filter((item) => item.id !== s.zone.id)
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              {e.transfer.zone !== s.zone.id && !zones.some((item) => item.id === e.transfer!.zone) && (
                <option value={e.transfer.zone}>{e.transfer.zone}</option>
              )}
            </select>
          </label>
          <Field
            label="Target spawn"
            value={e.transfer.spawn ?? ''}
            set={(spawn) =>
              tryEdit(() => s.edit({ transfer: { ...e.transfer!, spawn: spawn || undefined } }))
            }
          />
        </div>
      )}
      <Attachments s={s} e={e} onOpenScript={onOpenScript} />
      <h3>Gameplay &amp; AI</h3>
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
              onClick={() =>
                tryEdit(() =>
                  s.edit({ tags: (e.tags ?? []).filter((t) => t !== tag) }),
                )
              }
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

      {!e.affordances ? (
        <div className="row">
          <button
            type="button"
            onClick={() => tryEdit(() => s.edit({ affordances: { interaction: 0.5 } }))}
          >
            <Plus />
            Affordances
          </button>
        </div>
      ) : (
        <div className="component-box">
          <div className="row">
            <span>Affordances</span>
            <button
              type="button"
              className="end"
              title="Remove affordances"
              onClick={() => tryEdit(() => s.edit({ affordances: undefined }))}
            >
              <X />
            </button>
          </div>
          {(['curiosity', 'novelty', 'reward', 'gathering', 'comfort', 'danger', 'interaction', 'social'] as const).map(
            (key) => (
              <Num
                key={key}
                label={key}
                value={e.affordances?.[key] ?? 0}
                min={0}
                max={1}
                step={0.05}
                set={(v) =>
                  tryEdit(() => s.edit({ affordances: { ...e.affordances, [key]: v } }))
                }
              />
            ),
          )}
        </div>
      )}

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
            NPC AI
          </button>
        </div>
      ) : (
        <div className="component-box">
          <div className="row">
            <Bot />
            <span>NPC AI</span>
            <button
              type="button"
              className="end"
              title="Disable NPC AI"
              onClick={() => tryEdit(() => s.edit({ ai: undefined }))}
            >
              <X />
            </button>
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
          <Num
            label="Decision cooldown"
            value={e.ai.decisionCooldown ?? 1.6}
            min={0.2}
            step={0.1}
            set={(decisionCooldown) =>
              tryEdit(() => s.edit({ ai: { ...e.ai!, decisionCooldown } }))
            }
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
                tryEdit(() =>
                  s.edit({ ai: { ...e.ai!, useBuiltInLocomotion: ev.target.checked } }),
                )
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
