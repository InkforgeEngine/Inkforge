import { DungeonTools } from './DungeonTools';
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
  X,
} from 'lucide-react';
import { brushes, defaults, terrainLayers, type Grid } from '../engine/terrain';
import { effectiveZone } from '../engine/gameplay/library';
import { surfaceRole, type Library, type PaletteMaterial } from '../engine/materials';
import { usePaletteSwatch } from './MaterialSelect';
import { buildTerrain } from './generate';
import { settings, type Settings } from '../engine/generator';
import { decode, forkZone, makeZone, makeDimension, type Preset } from '../engine/world';
import { hydrateZoneLibraries, storage } from '../host';
import { Field, Num, Range, UploadFiles, type Props } from './fields';
import type { EngineViewport } from '../engine/viewport';
import { entity, SceneData } from '../engine/scene';
import { clamp } from '../engine/terrain';
import { uniqueKey } from './Markers';
import { formatCountdown } from './RemoteDialog';

const noiseLabels: Record<keyof Settings, string> = {
  seed: 'Seed',
  base: 'Base height',
  range: 'Height range',
  scale: 'Noise scale',
  octaves: 'Octaves',
  persistence: 'Persistence',
  lacunarity: 'Lacunarity',
  roughness: 'Roughness',
  warp: 'Domain warp',
  terrace: 'Terrace steps',
  water: 'Water level',
  shore: 'Shore height',
  rockSlope: 'Rock slope',
  snow: 'Snow height',
  resourceDensity: 'Resource density',
};
const envLabels: Record<
  'water' | 'distance' | 'ambient' | 'sun' | 'sky' | 'fog' | 'waterColor',
  string
> = {
  water: 'Water level',
  distance: 'Fog distance',
  ambient: 'Ambient light',
  sun: 'Sun light',
  sky: 'Sky color',
  fog: 'Fog color',
  waterColor: 'Water color',
};

function SharedLibrariesSection({ s, onOpenSharedLibs }: { s: Props['s']; onOpenSharedLibs?: () => void }) {
  const z = s.zone;
  const refs = z.libraryRefs ?? [];
  const [available, setAvailable] = useState<{ id: string; label: string; zones?: number }[]>([]);
  const [pick, setPick] = useState('');

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const seen = new Map<string, { id: string; label: string; zones?: number }>();
      for (const d of s.resources.list()) {
        if (d.kind === 'library') seen.set(d.id, { id: d.id, label: d.id });
      }
      if (s.remoteAuthor) {
        try {
          const res = await fetch(new URL('/libraries', s.remoteAuthor.gateway.url), {
            headers: { Authorization: 'Bearer ' + s.remoteAuthor.token },
          });
          if (res.ok) {
            const data = (await res.json()) as {
              libraries: { id: string; name?: string; affectedZones?: unknown[] }[];
            };
            for (const lib of data.libraries ?? []) {
              seen.set(lib.id, {
                id: lib.id,
                label: lib.name ? `${lib.name} (${lib.id})` : lib.id,
                zones: lib.affectedZones?.length ?? 0,
              });
            }
          }
        } catch {
          // Ignore network list errors inside panel.
        }
      } else {
        const local = await storage.listLibraries().catch(() => []);
        for (const lib of local) {
          seen.set(lib.id, { id: lib.id, label: lib.name ? `${lib.name} (${lib.id})` : lib.id });
        }
      }
      if (alive) setAvailable([...seen.values()].sort((a, b) => a.id.localeCompare(b.id)));
    };
    void load();
    return () => {
      alive = false;
    };
  }, [s.resources, s.remoteAuthor, z.id]);

  const unattached = available.filter((a) => !refs.includes(a.id));

  return (
    <>
      {refs.map((id) => (
        <div className="row" key={id}>
          <span className="muted-item" title={id}>
            {id}
          </span>
          <button
            className="end danger"
            title={'Detach ' + id}
            disabled={!s.access.can('editor.scripts')}
            onClick={() => {
              const next = refs.filter((r) => r !== id);
              s.change('libraryRefs', next.length ? next : undefined, 'editor.scripts');
              void hydrateZoneLibraries(s.zone, s.resources).then(() => {
                s.scene = new SceneData(s.zone.entities);
                s.notify();
              });
            }}
          >
            <X />
          </button>
        </div>
      ))}
      {!refs.length && <p>No shared libraries attached.</p>}
      <div className="row">
        <select
          aria-label="Attach shared library"
          value={pick}
          onChange={(e) => setPick(e.target.value)}
        >
          <option value="">Attach library…</option>
          {unattached.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
              {a.zones !== undefined ? ` · ${a.zones} zone${a.zones === 1 ? '' : 's'}` : ''}
            </option>
          ))}
        </select>
        <button
          disabled={!pick || !s.access.can('editor.scripts')}
          onClick={() => {
            if (!pick) return;
            s.change('libraryRefs', [...refs, pick], 'editor.scripts');
            setPick('');
            void hydrateZoneLibraries(s.zone, s.resources).then(() => {
              s.scene = new SceneData(s.zone.entities);
              s.notify();
            });
          }}
        >
          <Plus />
        </button>
      </div>
      {onOpenSharedLibs && (
        <button type="button" className="wide" onClick={onOpenSharedLibs}>
          Manage / Create Shared Libraries…
        </button>
      )}
    </>
  );
}

function PalettePaintButton({
  s,
  mat,
  library,
  selected,
  onSelect,
}: {
  s: Props['s'];
  mat: PaletteMaterial;
  library: Library;
  selected: boolean;
  onSelect: () => void;
}) {
  const url = usePaletteSwatch(library, mat, false, 'top', 24);
  return (
    <button type="button" className={'item ' + (selected ? 'chosen' : '')} onClick={onSelect}>
      {url ? (
        <img className="swatch" src={url} alt="" style={{ objectFit: 'cover', imageRendering: 'pixelated' }} />
      ) : (
        <i className="swatch" style={{ background: mat.tint ?? '#999' }} />
      )}
      <span>{mat.name}</span>
      <small>{mat.kind}</small>
    </button>
  );
}

const icons = [ArrowUp, ArrowDown, AlignVerticalJustifyEnd, Blend, Layers, Paintbrush];
export function Sculpt({ s }: Props) {
  const b = s.brush;
  const isPaletteMode = !!b.paletteId;
  const library = effectiveZone(s.zone).library;
  const paletteList = library.palette ?? [];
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
          <h3>Layer</h3>
          <div className="tools">
            <button
              className={isPaletteMode ? 'chosen' : ''}
              onClick={() => {
                const first = paletteList[0];
                b.paletteId = first?.id ?? '__empty__';
                s.notify();
              }}
            >
              Palette
            </button>
            {terrainLayers.map((layer) => {
              const activeLayer = !isPaletteMode && (b.layer ?? 'base') === layer;
              return (
                <button
                  key={layer}
                  className={activeLayer ? 'chosen' : ''}
                  onClick={() => {
                    b.paletteId = undefined;
                    b.layer = layer;
                    const first = library.surfaces.find((m) => surfaceRole(m) === layer);
                    b.material = first
                      ? s.materializeTerrainSurface(first.id)
                      : layer === 'base'
                        ? 0
                        : -1;
                    s.notify();
                  }}
                >
                  {layer[0].toUpperCase() + layer.slice(1)}
                </button>
              );
            })}
          </div>
          {isPaletteMode ? (
            <>
              <h3>Registered Palette</h3>
              {paletteList.map((mat) => (
                  <PalettePaintButton
                    key={mat.id}
                    s={s}
                    mat={mat}
                    library={library}
                    selected={b.paletteId === mat.id}
                    onSelect={() => {
                      s.materializeTerrainPalette(mat.id);
                      b.paletteId = mat.id;
                      s.notify();
                    }}
                  />
              ))}
              {!paletteList.length && <p>No palette materials registered yet.</p>}
              <button
                type="button"
                className="wide"
                onClick={() => {
                  s.shelf = 'Materials';
                  s.notify();
                }}
              >
                Manage Palette…
              </button>
            </>
          ) : (
            <>
              <h3>
                {(b.layer ?? 'base') === 'base'
                  ? 'Base material'
                  : (b.layer ?? 'base')[0].toUpperCase() + (b.layer ?? 'base').slice(1) + ' overlay'}
              </h3>
              {(b.layer ?? 'base') !== 'base' && (
                <button
                  className={'item ' + (b.material < 0 ? 'chosen' : '')}
                  onClick={() => {
                    b.material = -1;
                    s.notify();
                  }}
                >
                  Clear {b.layer}
                </button>
              )}
              {library.surfaces.map((m) => {
                if (surfaceRole(m) !== (b.layer ?? 'base')) return null;
                const selected = s.zone.library.surfaces[b.material]?.id === m.id;
                return (
                  <button
                    key={m.id}
                    className={'item ' + (selected ? 'chosen' : '')}
                    onClick={() => {
                      b.material = s.materializeTerrainSurface(m.id);
                      s.notify();
                    }}
                  >
                    <i className="swatch" style={{ background: m.tint ?? '#fff' }} />
                    <span>{m.name}</span>
                    {m.allowedBlocks?.length ? <small>{m.allowedBlocks.join(', ')}</small> : null}
                  </button>
                );
              })}
              {!library.surfaces.some((m) => surfaceRole(m) === (b.layer ?? 'base')) && (
                <p>No {b.layer} definitions imported in this zone.</p>
              )}
              <button
                type="button"
                className="wide"
                onClick={() => {
                  s.shelf = 'Materials';
                  s.notify();
                }}
              >
                Manage Palette…
              </button>
            </>
          )}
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
          s.shelf = s.zone.dimension ? 'Dimensions' : 'Zone';
          s.notify();
        }}
      >
        Generation settings
      </button>
    </fieldset>
  );
}

export function ZonePanel({
  s,
  view,
  onOpenRemote,
  onOpenSharedLibs,
}: Props & { view: EngineViewport; onOpenRemote?: () => void; onOpenSharedLibs?: () => void }) {
  const z = s.zone;
  const ra = s.remoteAuthor;
  const dimensions = s.shelf === 'Dimensions';
  const [preset, setPreset] = useState<Preset>('interior');
  const [title, setTitle] = useState('Guildhall');
  const [extent, setExtent] = useState(64);
  const [maintDelay, setMaintDelay] = useState(30);
  const [maintReason, setMaintReason] = useState('Scheduled world maintenance');
  const [maintBusy, setMaintBusy] = useState(false);
  const [maintNow, setMaintNow] = useState(Date.now());
  useEffect(() => {
    if (!ra || ra.state !== 'closing') return;
    const t = setInterval(() => setMaintNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [ra, ra?.state, ra?.endsAt]);
  const runMaint = async (op: 'schedule' | 'cancel' | 'enter' | 'online') => {
    if (!ra) return;
    setMaintBusy(true);
    try {
      await ra.maintenance(
        op === 'schedule'
          ? { op, delaySeconds: maintDelay, reason: maintReason }
          : op === 'enter'
            ? { op, reason: maintReason }
            : { op },
      );
      s.toast(
        `World ${op === 'online' ? 'is now online' : op === 'cancel' ? 'maintenance cancelled' : 'updated'}`,
      );
    } catch (err) {
      s.error(err);
    } finally {
      setMaintBusy(false);
    }
  };
  const [g, config] = useState<Settings>({ ...settings, ...z.generator });
  const [autoSeed, setAutoSeed] = useState(true);
  const [grid, size] = useState<Grid>({ ...defaults, ...z.terrain.grid });
  const [copyName, setCopyName] = useState<string>();
  const [zones, setZones] = useState<{ name: string; id: string }[]>([]);
  useEffect(() => {
    storage.list().then(setZones).catch(s.error);
  }, [s, s.saved, z]);
  const bundled = storage.projectZoneIds().filter(id => !zones.some(item => item.id === id));
  const openLocation = async (id: string) => {
    try {
      const next = await storage.load(id);
      if (s.zone === z && discard()) s.replace(next);
    } catch (error) {
      s.error(error);
    }
  };
  const spawnEntities = z.entities.filter((e) => e.spawn !== undefined);
  const transferEntities = z.entities.filter((e) => e.transfer !== undefined);
  const entityTransferKeys = new Set(transferEntities.map((e) => e.transfer!.key));
  const headlessTransitions = Object.entries(z.transitions).filter(
    ([id]) => !entityTransferKeys.has(id),
  );
  const addLandmark = (kind: 'spawn' | 'transfer') => {
    const t = z.terrain;
    const x = clamp(view.rig.focus.x, 0, t.width);
    const depth = clamp(view.rig.focus.z, 0, t.depth);
    const at = { x, y: t.sample(x, depth)?.y ?? view.rig.focus.y, z: depth };
    if (kind === 'spawn') {
      const key = uniqueKey('spawn', z.spawns);
      const node = entity(key, at);
      node.spawn = key;
      s.add([node]);
    } else {
      const key = uniqueKey('transfer', z.transitions);
      const node = entity(key, at);
      node.transfer = { key, zone: z.id, spawn: 'start' };
      s.add([node]);
    }
    s.shelf = 'Scene';
    s.notify();
  };
  const discard = () => !s.dirty || confirm('Discard unsaved zone changes?');
  const carryAssets = () =>
    (!s.dirty ||
      confirm(
        'Use current assets, prefabs, shared libraries and Lua drafts in the new location? Other unsaved changes will be discarded.',
      )) &&
    s.applyDrafts();
  const [busy, setBusy] = useState(false);
  const create = async (newZone: boolean) => {
    let revision = s.history.revision;
    const build = async (genSettings: Settings) => {
      setBusy(true);
      const terrain = await buildTerrain({ ...grid, empty: false }, genSettings, z.library.surfaces);
      if (s.zone !== z || s.mode !== 'editor' || s.history.revision !== revision)
        throw Error('Zone changed during generation. Try again.');
      return terrain;
    };
    const nextSettings = () => {
      if (!autoSeed) return g;
      const next = { ...g, seed: Math.floor(Math.random() * 999999) + 1 };
      config(next);
      return next;
    };
    try {
      s.access.edit('editor.terrain');
      if (newZone) {
        const name = prompt('New zone name', 'Highlands')?.trim();
        if (!name || !carryAssets()) return;
        revision = s.history.revision;
        const chosen = nextSettings();
        const next = makeZone(name, z.library, grid, chosen, await build(chosen));
        Object.assign(
          next,
          structuredClone({
            assets: z.assets,
            scripts: z.scripts,
            prefabs: z.prefabs,
            imports: z.imports,
            libraryRefs: z.libraryRefs,
          }),
        );
        await hydrateZoneLibraries(next, s.resources);
        if (s.zone !== z || revision !== s.history.revision) return;
        s.replace(next, false);
        s.shelf = 'Terrain';
      } else {
        if (!confirm('Regenerate terrain and replace all current sculpting and paint?')) return;
        const chosen = nextSettings();
        const terrain = await build(chosen);
        if (!terrain.inside(z.spawns.start.x, z.spawns.start.z))
          throw Error('Move the start spawn inside the new bounds first');
        const old = { terrain: z.terrain, generator: z.generator, environment: z.environment };
        const next = { terrain, generator: chosen, environment: { ...z.environment, water: chosen.water } };
        s.history.commit({
          grant: 'editor.terrain',
          apply: () => Object.assign(z, next),
          revert: () => Object.assign(z, old),
        });
        if (ra) await ra.sendTerrainReplace(z);
      }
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
      <h2>{dimensions ? 'Dimensions' : 'Zone'}</h2>
      {ra ? (
        <div className="remote-zone-panel">
          <div className="row">
            <strong>{ra.realmName}</strong>
            <span className={`state-pill ${ra.state}`}>
              {ra.state === 'closing' ? `Closing ${formatCountdown(ra.endsAt, maintNow)}` : ra.state}
            </span>
            <span className="rev-badge">r{ra.revision}</span>
          </div>
          <small>
            Saved r{ra.savedRevision} · {ra.editors.length} editor(s)
            {ra.dirty ? ' · Unsaved changes' : ' · Saved'}
            {ra.space ? ` · Space owner: ${ra.space.owner}` : ''}
          </small>
          {ra.state !== 'maintenance' && (
            <p className="field-hint">
              World is currently {ra.state}.
              {ra.permissions.maintenance
                ? ' Enter maintenance to enable remote editing.'
                : ' You need maintenance permission to take it offline for editing.'}
            </p>
          )}
          {ra.state === 'maintenance' && (
            <>
              {!ra.permissions.edit && !ra.permissions.resources && !ra.permissions.scripts && (
                <p className="field-hint">
                  Read-only remote session: this account cannot edit this world.
                </p>
              )}
              {(ra.permissions.edit || ra.permissions.resources || ra.permissions.scripts) &&
                !ra.permissions.save && (
                  <p className="field-hint">
                    Editing is available, but saving to the server requires world.save permission.
                  </p>
                )}
              {!ra.permissions.publish && (
                <p className="field-hint">
                  Bringing this world online requires world publish permission.
                </p>
              )}
            </>
          )}
          {ra.permissions.maintenance && (
            <>
              {ra.state !== 'maintenance' && (
                <>
                  <Num
                    label="Notice (sec)"
                    value={maintDelay}
                    min={1}
                    max={86400}
                    step={5}
                    set={setMaintDelay}
                  />
                  <Field label="Reason" value={maintReason} set={setMaintReason} />
                </>
              )}
              <div className="row">
                {ra.state === 'online' && (
                  <>
                    <button disabled={maintBusy} onClick={() => void runMaint('schedule')}>
                      Schedule
                    </button>
                    <button disabled={maintBusy} onClick={() => void runMaint('enter')}>
                      Maintain now
                    </button>
                  </>
                )}
                {ra.state === 'closing' && (
                  <>
                    <button disabled={maintBusy} onClick={() => void runMaint('cancel')}>
                      Cancel
                    </button>
                    <button disabled={maintBusy} onClick={() => void runMaint('enter')}>
                      Enter now
                    </button>
                  </>
                )}
              </div>
            </>
          )}
          {ra.state === 'maintenance' && (
            <div className="row">
              {ra.permissions.save && (
                <button disabled={maintBusy} onClick={() => void s.save().catch(s.error)}>
                  Save to server
                </button>
              )}
              {ra.permissions.publish && (
                <button
                  className="primary"
                  disabled={maintBusy || ra.dirty}
                  title={ra.dirty ? 'Save changes first' : 'Validate and bring world online'}
                  onClick={() => void runMaint('online')}
                >
                  Bring online
                </button>
              )}
            </div>
          )}
          {(ra.diagnostics.length > 0 || (ra.syncStatus === 'error' && ra.lastError)) && (
            <div className="remote-error" role="alert">
              <strong>{ra.lastError || 'Validation failed'}</strong>
              {ra.diagnostics.length > 0 && (
                <ul>
                  {ra.diagnostics.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="row">
            {onOpenRemote && <button onClick={onOpenRemote}>Remote Worlds…</button>}
            <button onClick={() => s.closeRemote()}>Disconnect</button>
          </div>
        </div>
      ) : (
        onOpenRemote && (
          <button className="wide" onClick={onOpenRemote}>
            {dimensions ? 'Open Remote Dimensions…' : 'Open Remote Worlds…'}
          </button>
        )
      )}
      {dimensions && !ra && (
        <fieldset>
          <legend>Create dimension</legend>
          <Field label="Name" value={title} set={setTitle} />
          <label>
            Preset
            <select value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
              <option value="interior">Interior</option>
              <option value="exterior">Exterior</option>
              <option value="dungeon">Dungeon</option>
            </select>
          </label>
          <Num label="Extent" min={16} max={512} step={1} value={extent} set={setExtent} />
          <button
            className="primary wide"
            disabled={!title.trim()}
            onClick={() => {
              if (!carryAssets()) return;
              try {
                const next = makeDimension(title.trim(), z.library, preset, Math.round(extent));
                Object.assign(
                  next,
                  structuredClone({
                    assets: z.assets,
                    prefabs: { ...next.prefabs, ...z.prefabs },
                    imports: z.imports,
                    scripts: z.scripts,
                    libraryRefs: z.libraryRefs,
                  }),
                );
                s.replace(next, false);
                void hydrateZoneLibraries(next, s.resources)
                  .then(() => {
                    if (s.zone === next) s.scene = new SceneData(next.entities);
                    s.notify();
                  })
                  .catch(s.error);
              } catch (err) {
                s.error(err);
              }
            }}
          >
            <Plus />
            New dimension
          </button>
        </fieldset>
      )}
      {dimensions &&
        z.entities
          .filter((e) => e.dungeon)
          .map((node) => <DungeonTools key={node.id} s={s} view={view} node={node} />)}
      <h3>Current {z.dimension ?? 'zone'}</h3>
      <fieldset disabled={busy || !s.access.can('editor.terrain')}>
        {busy && <p role="status">Generating terrain…</p>}
        <small className="zone-id" title="Zone ID">
          {z.id}
        </small>
        {!ra?.space?.pocket && (
          <Field value={z.name} label="Name" set={(name) => s.change('name', name, 'editor.terrain')} />
        )}
        {!ra?.space?.pocket && (!z.terrain.grid.empty || (!dimensions && !ra)) && (
          <>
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
            <Num
              label="Seed"
              value={g.seed}
              step={1}
              set={(v) => {
                config({ ...g, seed: v });
                setAutoSeed(false);
              }}
            />
            <label>
              <input
                type="checkbox"
                checked={autoSeed}
                onChange={(e) => setAutoSeed(e.target.checked)}
              />
              Randomize seed on next terrain generation
            </label>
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
                    label={noiseLabels[k]}
                    value={g[k]}
                    step={k === 'octaves' ? 1 : 0.1}
                    set={(v) => config({ ...g, [k]: v })}
                  />
                ))}
            </details>
            <div className="row">
              {!dimensions && !ra && (
                <button className="primary" onClick={() => create(true)}>
                  <Plus />
                  New zone
                </button>
              )}
              {!dimensions && !ra && storage.templates().map((name) => (
                <button
                  key={name}
                  onClick={async () => {
                    try {
                      s.access.edit('editor.terrain');
                      setBusy(true);
                      const next = await storage.newFromTemplate(name);
                      if (s.zone === z && discard()) s.replace(next, false);
                    } catch (error) {
                      s.error(error);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  New {name}
                </button>
              ))}
              {!z.terrain.grid.empty && (
                <button onClick={() => create(false)}>
                  <RefreshCw />
                  Regenerate
                </button>
              )}
            </div>
          </>
        )}
        <h3>Environment</h3>
        {z.dimension === 'dungeon' && (
          <Num
            label="Player light"
            min={0}
            max={100}
            value={env.lantern ?? 13}
            set={(lantern) => s.change('environment', { ...env, lantern }, 'editor.terrain')}
          />
        )}

        {(['water', 'distance', 'ambient', 'sun'] as const)
          .filter((k) => k !== 'water' || !z.terrain.grid.empty)
          .map((k) => (
            <Num
              key={k}
              label={envLabels[k]}
              min={k === 'water' ? -1000 : k === 'distance' ? 10 : 0}
              max={k === 'distance' ? 1200 : 1000}
              value={env[k]}
              set={(v) => s.change('environment', { ...env, [k]: v }, 'editor.terrain')}
            />
          ))}
        {(['sky', 'fog', 'waterColor'] as const)
          .filter((k) => k !== 'waterColor' || !z.terrain.grid.empty)
          .map((k) => (
            <label key={k}>
              {envLabels[k]}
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
        {!ra?.space?.pocket && (
          <details>
            <summary>Shared libraries ({(z.libraryRefs ?? []).length})</summary>
            <p>
              Attach reusable RPG, script, prefab, dialogue, narrative, and encounter libraries shared
              across regions.
            </p>
            <SharedLibrariesSection s={s} onOpenSharedLibs={onOpenSharedLibs} />
          </details>
        )}
        <details>
          <summary>
            Landmarks ({spawnEntities.length + transferEntities.length + headlessTransitions.length})
          </summary>
          <p>Spawns and transfers are edited directly as entities in the Hierarchy and Inspector.</p>
          {spawnEntities.map((e) => (
            <button
              key={e.id}
              className="item"
              title={`Select spawn ${e.spawn} · Double-click to focus`}
              onClick={() => s.select(e.id)}
              onDoubleClick={() => {
                s.select(e.id);
                view.focus();
              }}
            >
              <MapPin className="icon-spawn" />
              <span>{e.spawn}</span>
              <small>spawn</small>
            </button>
          ))}
          <button className="wide" onClick={() => addLandmark('spawn')}>
            <Plus /> Add spawn at view center
          </button>
          {(transferEntities.length > 0 || headlessTransitions.length > 0) && <h3>Transfers</h3>}
          {transferEntities.map((e) => (
            <button
              key={e.id}
              className="item"
              title={`Select transfer ${e.transfer!.key} · Double-click to focus`}
              onClick={() => s.select(e.id)}
              onDoubleClick={() => {
                s.select(e.id);
                view.focus();
              }}
            >
              <ArrowRightLeft className="icon-transfer" />
              <span>
                {e.transfer!.key} → {e.transfer!.spawn ?? 'start'}
              </span>
              <small>transfer</small>
            </button>
          ))}
          {headlessTransitions.map(([id, t]) => (
            <div className="row" key={id}>
              <span className="muted-item">
                <ArrowRightLeft className="icon-transfer" />
                {id} → {t.zone}
              </span>
              <button
                className="end danger"
                title={'Remove transition ' + id}
                onClick={() => {
                  const next = { ...z.transitions };
                  delete next[id];
                  s.change('transitions', next, 'editor.terrain');
                }}
              >
                <X />
              </button>
            </div>
          ))}
          <button className="wide" onClick={() => addLandmark('transfer')}>
            <Plus /> Add transfer at view center
          </button>
        </details>
      </fieldset>
      {!ra && (
        <>
          <h3>Saved locations</h3>
          {copyName === undefined ? (
            <button
              disabled={busy || !s.access.can('editor.terrain')}
              onClick={() => setCopyName(z.name + ' copy')}
            >
              Edit a copy
            </button>
          ) : (
            <fieldset>
              <legend>New editable copy</legend>
              <Field label="Copy name" value={copyName} set={setCopyName} />
              <small>
                Includes current edits and Lua drafts. The original save stays unchanged.
                Save the copy to keep it on this device. Shared libraries stay linked.
              </small>
              <div className="row">
                <button
                  disabled={!copyName.trim() || busy}
                  onClick={() => {
                    try {
                      if (!s.applyDrafts()) return;
                      s.replace(forkZone(z, copyName.trim()), false);
                      setCopyName(undefined);
                      s.toast('Editing a new copy. Save to keep it on this device.');
                    } catch (error) {
                      s.error(error);
                    }
                  }}
                >
                  Create copy
                </button>
                <button onClick={() => setCopyName(undefined)}>Cancel</button>
              </div>
            </fieldset>
          )}
          {zones.map((item) => (
            <button
              className="item"
              key={item.id}
              title={item.id}
              onClick={() => openLocation(item.id)}
            >
              Open {item.name}
              <small>{item.id.slice(0, 8)}</small>
            </button>
          ))}
          {!zones.length && <p>Saved zones on this device appear here.</p>}
          {bundled.length > 0 && <h3>Bundled locations</h3>}
          {bundled.map(id => (
            <button key={id} className="item" onClick={() => openLocation(id)}>
              Open {id}
            </button>
          ))}
          <div className="row">
            <UploadFiles
              label="Open file"
              accept=".inkforge"
              s={s}
              read={async ([file]) => {
                const next = await decode(file);
                await hydrateZoneLibraries(next, s.resources);
                if (s.zone === z && discard()) s.replace(next, false);
              }}
            />
            <button
              disabled={!s.access.can('editor.save')}
              onClick={() => {
                try {
                  if (s.applyDrafts()) storage.export(z, true, s.resources);
                } catch (error) {
                  s.error(error);
                }
              }}
            >
              Export client file
            </button>
          </div>
          <button
            disabled={!s.access.can('editor.save')}
            onClick={() => {
              try {
                if (s.applyDrafts()) storage.export(z, false, s.resources);
              } catch (error) {
                s.error(error);
              }
            }}
          >
            Back up author file
          </button>
          <p>Author files include server-only scripts. Keep them private.</p>
        </>
      )}
    </>
  );
}
