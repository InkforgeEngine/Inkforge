import { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Blend,
  Paintbrush,
  AlignVerticalJustifyEnd,
  Layers,
  Plus,
  RefreshCw,
  ArrowRightLeft,
  MapPin,
  Crosshair,
  X,
} from 'lucide-react';
import { brushes, defaults, type Grid } from '../engine/terrain';
import { buildTerrain } from './generate';
import { settings, type Settings } from '../engine/generator';
import { decode, makeZone } from '../engine/world';
import { storage } from '../host';
import { Field, Num, Range, UploadFiles, type Props } from './fields';
import type { EngineViewport } from '../engine/viewport';
import { transferMarker } from './Markers';

const icons = [ArrowUp, ArrowDown, AlignVerticalJustifyEnd, Blend, Layers, Paintbrush];
export function Sculpt({ s }: Props) {
  const b = s.brush;
  return (
    <fieldset disabled={!s.access.can('editor.terrain')}>
      <h2>Terrain</h2>
      <div className="tools">
        {brushes.map((tool, i) => {
          const Icon = icons[i];
          return (
            <button
              key={tool}
              className={b.tool === tool ? 'chosen' : ''}
              onClick={() => {
                b.tool = tool;
                s.notify();
              }}
            >
              <Icon />
              {tool}
            </button>
          );
        })}
      </div>
      <h3>Brush</h3>
      <Range
        label="Radius"
        min={0.5}
        max={32}
        step={0.5}
        value={b.radius}
        set={(n) => {
          b.radius = n;
          s.notify();
        }}
      />
      <Range
        label="Strength"
        min={0.01}
        value={b.strength}
        set={(n) => {
          b.strength = n;
          s.notify();
        }}
      />
      <Range
        label="Falloff"
        min={0}
        max={4}
        step={0.1}
        value={b.falloff}
        set={(n) => {
          b.falloff = n;
          s.notify();
        }}
      />
      {['Flatten', 'Terrace'].includes(b.tool) && (
        <Num
          label={b.tool === 'Flatten' ? 'Target height' : 'Step height'}
          value={b.target}
          set={(n) => {
            b.target = n;
            s.notify();
          }}
        />
      )}
      {b.tool === 'Paint' && (
        <>
          <h3>Surface material</h3>
          {s.zone.library.surfaces.map((m, i) => (
            <button
              key={m.id}
              className={'item ' + (i === b.material ? 'chosen' : '')}
              onClick={() => {
                b.material = i;
                s.notify();
              }}
            >
              <i className="swatch" style={{ background: m.tint ?? '#fff' }} />
              {m.name}
            </button>
          ))}
        </>
      )}
      <h3>Heightfield</h3>
      <p>
        {s.zone.terrain.grid.width} × {s.zone.terrain.grid.depth} cells · {s.zone.terrain.grid.chunk} per
        chunk edge
      </p>
      <button
        className="wide"
        onClick={() => {
          s.shelf = 'Zone';
          s.notify();
        }}
      >
        Generation settings
      </button>
    </fieldset>
  );
}

export function ZonePanel({ s, view }: Props & { view: EngineViewport }) {
  const z = s.zone;
  const placement = () => {
    if (s.current) return s.scene.position(s.selected);
    const { x, z: depth, y } = view.rig.focus;
    return { x, y: z.terrain.sample(x, depth)?.y ?? y, z: depth };
  };
  const [g, config] = useState<Settings>({ ...settings, ...z.generator });
  const [grid, size] = useState<Grid>({ ...defaults, ...z.terrain.grid });
  const [zones, setZones] = useState<{ name: string; id: string }[]>([]);
  const [destination, setDestination] = useState(''),
    [spawn, setSpawn] = useState('start');
  useEffect(() => {
    storage.list().then(setZones).catch(s.error);
  }, [s, s.saved, z]);
  const discard = () => !s.dirty || confirm('Discard unsaved zone changes?');
  const [busy, setBusy] = useState(false);
  const create = async (newZone: boolean) => {
    const revision = s.history.revision;
    const build = async () => {
      setBusy(true);
      const terrain = await buildTerrain(grid, g);
      if (s.zone !== z || s.mode !== 'editor' || s.history.revision !== revision)
        throw Error('Zone changed during generation. Try again.');
      return terrain;
    };
    try {
      s.access.edit('editor.terrain');
      if (newZone) {
        const name = prompt('New zone name', 'Highlands')?.trim();
        if (!name || !discard() || !s.applyDrafts()) return;
        const next = makeZone(name, z.library, grid, g, await build());
        Object.assign(
          next,
          structuredClone({
            assets: z.assets,
            scripts: z.scripts,
            prefabs: z.prefabs,
            imports: z.imports,
          }),
        );
        s.replace(next, false);
      } else {
        if (!confirm('Regenerate terrain and replace all current sculpting and paint?')) return;
        const terrain = await build();
        if (!terrain.inside(z.spawns.start.x, z.spawns.start.z))
          throw Error('Move the start spawn inside the new bounds first');
        const old = { terrain: z.terrain, generator: z.generator, environment: z.environment };
        const next = { terrain, generator: g, environment: { ...z.environment, water: g.water } };
        s.history.commit({
          grant: 'editor.terrain',
          apply: () => Object.assign(z, next),
          revert: () => Object.assign(z, old),
        });
      }
      s.shelf = 'Terrain';
      s.notify();
    } catch (err) {
      s.error(err);
    } finally {
      setBusy(false);
    }
  };
  const camera = z.camera ?? { distance: 16, pitch: 22, yaw: 0, min: 3, max: 39 };
  const env = z.environment;
  return (
    <>
      <h2>Zone</h2>
      <fieldset disabled={busy || !s.access.can('editor.terrain')}>
        {busy && <p role="status">Generating terrain…</p>}
        <small className="zone-id" title="Zone ID">
          {z.id}
        </small>
        <Field value={z.name} label="Name" set={(name) => s.change('name', name, 'editor.terrain')} />
        <h3>Generation</h3>
        <div className="axes">
          {(['width', 'depth', 'cell'] as const).map((k) => (
            <Num
              key={k}
              label={k}
              min={k === 'cell' ? 0.25 : 1}
              step={k === 'cell' ? 0.25 : 1}
              max={4096}
              value={grid[k]}
              set={(v) => size({ ...grid, [k]: v })}
            />
          ))}
        </div>
        <Num label="Seed" value={g.seed} step={1} set={(v) => config({ ...g, seed: v })} />
        <details>
          <summary>Noise &amp; materials</summary>
          <Num
            label="Chunk cells"
            min={4}
            max={256}
            step={1}
            value={grid.chunk}
            set={(v) => size({ ...grid, chunk: v })}
          />
          <label>
            Diagonal
            <select
              value={grid.diagonal}
              onChange={(e) => size({ ...grid, diagonal: e.target.value as Grid['diagonal'] })}
            >
              {['forward', 'backward', 'alternating'].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          {(Object.keys(g) as (keyof Settings)[])
            .filter((k) => k !== 'seed')
            .map((k) => (
              <Num
                key={k}
                label={k}
                value={g[k]}
                step={k === 'octaves' ? 1 : 0.1}
                set={(v) => config({ ...g, [k]: v })}
              />
            ))}
        </details>
        <div className="row">
          <button className="primary" onClick={() => create(true)}>
            <Plus />
            New zone
          </button>
          <button onClick={() => create(false)}>
            <RefreshCw />
            Regenerate
          </button>
        </div>
        <h3>Environment</h3>
        {(['water', 'distance', 'ambient', 'sun'] as const).map((k) => (
          <Num
            key={k}
            label={k === 'distance' ? 'Fog distance' : k}
            min={k === 'water' ? -1000 : k === 'distance' ? 10 : 0}
            max={k === 'distance' ? 1200 : 1000}
            value={env[k]}
            set={(v) => s.change('environment', { ...env, [k]: v }, 'editor.terrain')}
          />
        ))}
        {(['sky', 'fog', 'waterColor'] as const).map((k) => (
          <label key={k}>
            {k}
            <input
              type="color"
              value={env[k]}
              onChange={(e) =>
                s.change('environment', { ...env, [k]: e.target.value }, 'editor.terrain')
              }
            />
          </label>
        ))}
        <details>
          <summary>Runtime camera</summary>
          {(['distance', 'pitch', 'yaw', 'min', 'max'] as const).map((k) => (
            <Num
              key={k}
              label={k}
              value={camera[k]}
              min={k === 'pitch' ? 6 : k === 'yaw' ? -360 : 1}
              max={k === 'pitch' ? 87 : k === 'yaw' ? 360 : 300}
              set={(v) => {
                const next = { ...camera, [k]: v };
                if (next.min <= next.max) s.change('camera', next, 'editor.terrain');
                else s.toast('Minimum zoom must fit inside maximum zoom');
              }}
            />
          ))}
        </details>
        <details>
          <summary>Spawns &amp; transitions</summary>
          {Object.entries(z.spawns).map(([name, p]) => (
            <div key={name}>
              <button
                className="landmark spawn"
                title={'Focus spawn ' + name}
                onClick={() => view.focusPoint(p)}
              >
                <MapPin />
                {name}
                <Crosshair className="end" />
              </button>
              <div className="axes">
                {(['x', 'y', 'z'] as const).map((k) => (
                  <Num
                    key={k}
                    label={k}
                    value={p[k]}
                    min={k === 'y' ? -10000 : 0}
                    max={k === 'y' ? 10000 : k === 'x' ? z.terrain.width : z.terrain.depth}
                    set={(v) =>
                      s.change('spawns', { ...z.spawns, [name]: { ...p, [k]: v } }, 'editor.terrain')
                    }
                  />
                ))}
              </div>
            </div>
          ))}
          <button
            onClick={() => {
              const key = prompt('Spawn name');
              if (key)
                s.change(
                  'spawns',
                  {
                    ...z.spawns,
                    [key]: placement(),
                  },
                  'editor.terrain',
                );
            }}
          >
            Add spawn at {s.current ? 'selection' : 'view center'}
          </button>
          <h3>Transfers</h3>
          {Object.entries(z.transitions).map(([id, t]) => {
            const point = transferMarker(z, id);
            return (
              <div className="transfer-row" key={id}>
                <button
                  className="landmark transfer"
                  title={'Focus transfer ' + id}
                  disabled={!point}
                  onClick={() => point && view.focusPoint(point)}
                >
                  <ArrowRightLeft />
                  {id} → {t.spawn ?? 'start'}
                </button>
                <button
                  title={'Remove transfer ' + id}
                  onClick={() => {
                    const next = { ...z.transitions };
                    delete next[id];
                    s.change('transitions', next, 'editor.terrain');
                  }}
                >
                  <X />
                </button>
                <button
                  className="place-marker"
                  onClick={() => {
                    const marker = placement();
                    s.change(
                      'transitions',
                      { ...z.transitions, [id]: { ...t, marker } },
                      'editor.terrain',
                    );
                    view.focusPoint(marker);
                  }}
                >
                  {t.marker ? 'Move' : 'Place'} marker at {s.current ? 'selection' : 'view center'}
                </button>
              </div>
            );
          })}
          <label>
            Destination
            <select value={destination} onChange={(e) => setDestination(e.target.value)}>
              <option value="">This zone</option>
              {zones.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <Field label="Spawn" value={spawn} set={setSpawn} />
          <button
            onClick={() => {
              const key = prompt('Transition name');
              if (key)
                s.change(
                  'transitions',
                  { ...z.transitions, [key]: { zone: destination || z.id, spawn, marker: placement() } },
                  'editor.terrain',
                );
            }}
          >
            Add transition at {s.current ? 'selection' : 'view center'}
          </button>
        </details>
      </fieldset>
      <h3>Saved zones</h3>
      {zones.map((item) => (
        <button
          className="item"
          key={item.id}
          onClick={async () => {
            try {
              if (discard()) s.replace(await storage.load(item.id));
            } catch (e) {
              s.error(e);
            }
          }}
        >
          {item.name}
          <small>Open</small>
        </button>
      ))}
      {!zones.length && <p>Saved zones on this device appear here.</p>}
      <div className="row">
        <UploadFiles
          label="Open file"
          accept=".inkforge"
          s={s}
          read={async ([file]) => {
            if (discard()) s.replace(await decode(file));
          }}
        />
        <button
          disabled={!s.access.can('editor.save')}
          onClick={() => {
            if (s.applyDrafts()) storage.export(z);
          }}
        >
          Export client file
        </button>
      </div>
      <button
        disabled={!s.access.can('editor.save')}
        onClick={() => {
          if (s.applyDrafts()) storage.export(z, false);
        }}
      >
        Back up author file
      </button>
      <p>Author files include server-only scripts. Keep them private.</p>
    </>
  );
}
