import { useState } from 'react';
import {
  Box,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Crosshair,
  Folder,
  PackagePlus,
  Plus,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import { entity, instantiate, uid, type Entity, type Properties } from '../engine/scene';
import { Field, Num, nameFor, type Props } from './fields';
import type { EngineViewport } from '../engine/viewport';
import { locations } from './Markers';
export function Tree({ s, view }: Props & { view: EngineViewport }) {
  const [open, toggle] = useState<Set<string>>(new Set());
  const [query, search] = useState('');
  const graph = s.scene;
  const draw = (id: string, depth = 0): React.ReactNode => {
    const e = graph.nodes.get(id)!,
      children = graph.children.get(id);
    const show = open.has(id);
    return (
      <div key={id}>
        <div
          className={'node ' + (s.selected === id ? 'chosen' : '')}
          style={{ paddingLeft: depth * 13 }}
        >
          {children?.size ? (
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
          <button
            onClick={() => s.select(id)}
            onDoubleClick={view.focus}
            title={e.name + ' · Double-click to focus'}
          >
            {children?.size ? <Folder /> : <Box />}
            <span>{e.name}</span>
            {e.scripts.length > 0 && <Code2 />}
            {children?.size && <small>{children.size}</small>}
          </button>
        </div>
        {show && [...(children ?? [])].map((child) => draw(child, depth + 1))}
      </div>
    );
  };
  return (
    <>
      <div className="title">
        <h2>Hierarchy</h2>
        <button
          aria-label="Create entity"
          title="Create entity"
          disabled={!s.access.can('editor.entities')}
          onClick={() => {
            s.add([entity('Entity', s.zone.spawns.start)]);
            s.shelf = 'Scene';
            s.notify();
          }}
        >
          <Plus />
        </button>
      </div>
      <input
        type="search"
        placeholder="Find an entity"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <div className="tree">
        {locations(s.zone)
          .filter((m) => m.name.toLowerCase().includes(query.toLowerCase()))
          .map(({ kind, name, point, Icon }) => (
            <button
              className={'item landmark ' + kind}
              key={kind + name}
              onClick={() => view.focusPoint(point)}
              title={'Focus ' + kind + ' ' + name}
            >
              <Icon />
              {name}
              <small>{kind}</small>
            </button>
          ))}
        {query
          ? s.zone.entities
              .filter((e) => e.name.toLowerCase().includes(query.toLowerCase()))
              .slice(0, 150)
              .map((e) => draw(e.id))
          : [...(graph.children.get('') ?? [])].map((id) => draw(id))}
      </div>
      {!graph.nodes.size && <p>Add an entity or place a prefab from the library.</p>}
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
  const options = s.zone.entities
    .filter(
      (e) =>
        (!parent || e.id !== s.selected) &&
        (!filter || e.name.toLowerCase().includes(filter.toLowerCase())),
    )
    .slice(0, 100);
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
              {e.name} · {e.id.slice(0, 4)}
            </option>
          ))}
        </select>
      </label>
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
export function Attachments({ s, e }: Props & { e: Entity }) {
  const [signal, setSignal] = useState('interacted'),
    [method, setMethod] = useState('OnSignal'),
    [target, setTarget] = useState('');
  return (
    <fieldset disabled={!s.access.can('editor.scripts')}>
      <h3>Behaviours</h3>
      {e.scripts.map((a, i) => (
        <div key={i}>
          <div className="row">
            <Code2 />
            {a.script}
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
          <option key={k}>{k}</option>
        ))}
      </select>
      <h3>Signals</h3>
      {e.wires.map((w, i) => (
        <div className="row" key={i}>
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
export function Inspector({ s, focus }: Props & { focus: () => void }) {
  const e = s.current;
  if (!e)
    return (
      <>
        <h2>Inspector</h2>
        <p>Select an entity in the scene or hierarchy to edit its components.</p>
      </>
    );
  const t = e.transform;
  const update = (key: keyof typeof t, value: number) => s.edit({ transform: { ...t, [key]: value } });
  return (
    <fieldset disabled={!s.access.can('editor.entities')} key={e.id}>
      <div className="title">
        <h2>Inspector</h2>
        <div className="row">
          <button title="Focus (F)" onClick={focus}>
            <Crosshair />
          </button>
          <button
            title="Duplicate"
            onClick={() => {
              const p = s.prefab(e.name);
              s.add(instantiate(p, { x: p.nodes[0].transform.x + 1 }));
            }}
          >
            <Copy />
          </button>
          <button
            title="Delete"
            onClick={() => {
              if (!s.scene.children.get(e.id)?.size || confirm('Delete this hierarchy?')) s.remove();
            }}
          >
            <Trash2 />
          </button>
        </div>
      </div>
      <Field label="Name" value={e.name} set={(name) => s.edit({ name })} />
      <label>
        Enabled
        <input
          type="checkbox"
          checked={e.enabled}
          onChange={(ev) => s.edit({ enabled: ev.target.checked })}
        />
      </label>
      <EntityPicker
        s={s}
        parent
        label="Parent"
        value={e.parent}
        set={(id) => {
          try {
            const { transform, parent } = s.scene.reparent(e.id, id || undefined);
            s.edit({ transform, parent });
          } catch (err) {
            s.error(err);
          }
        }}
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
      {!e.parent && (
        <button className="wide" onClick={() => update('y', s.zone.terrain.sample(t.x, t.z)?.y ?? t.y)}>
          Snap to ground
        </button>
      )}
      <h3>Components</h3>
      <label>
        Mesh
        <select value={e.mesh ?? ''} onChange={(ev) => s.edit({ mesh: ev.target.value || undefined })}>
          <option value="">None</option>
          {Object.keys(s.zone.assets).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      {e.mesh && s.zone.assets[e.mesh]?.kind === 'yam' && (
        <Field label="Clip" value={e.clip ?? ''} set={(clip) => s.edit({ clip })} />
      )}
      {(['collider', 'trigger', 'light'] as const).map((k) => (
        <div key={k} className="row">
          {e[k] === undefined ? (
            <button onClick={() => s.edit({ [k]: k === 'light' ? '#ffe3aa' : 1 })}>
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
                    onChange={(ev) => s.edit({ light: ev.target.value })}
                  />
                </label>
              ) : (
                <Num label={k + ' radius'} value={e[k]!} min={0} set={(v) => s.edit({ [k]: v })} />
              )}
              <button title={'Remove ' + k} onClick={() => s.edit({ [k]: undefined })}>
                <X />
              </button>
            </>
          )}
        </div>
      ))}
      <Attachments s={s} e={e} />
    </fieldset>
  );
}
