import { useState } from 'react';
import {
  Crosshair,
  Maximize2,
  MousePointer2,
  Move,
  Plus,
  RotateCw,
  Scissors,
  Spline,
  Trash2,
} from 'lucide-react';
import {
  addConnectedSection,
  carve,
  generateDungeon,
  removeSection,
  removeTunnel,
  routeTunnel,
  type Dungeon,
  type DungeonGenerationSettings,
  type DungeonSection,
  type DungeonTunnel,
} from '../engine/dungeon';
import type { EngineViewport } from '../engine/viewport';
import type { DungeonTool } from '../engine/session';
import { instantiate, type Entity } from '../engine/scene';
import { Field, Num, type Props } from './fields';
import { Vector3 } from 'three';

const toolDefs: { id: DungeonTool; label: string; hint: string; icon: typeof MousePointer2 }[] = [
  { id: 'select', label: 'Select', hint: 'Click a section or tunnel in the viewport.', icon: MousePointer2 },
  { id: 'move', label: 'Move', hint: 'Drag the X/Y/Z handles to move sections; tunnels follow.', icon: Move },
  { id: 'resize', label: 'Resize', hint: 'Drag X (width), Y (height), or Z (length) handles.', icon: Maximize2 },
  { id: 'rotate', label: 'Rotate', hint: 'Rotate the selected section around Y.', icon: RotateCw },
  { id: 'drawTunnel', label: 'Draw Tunnel', hint: 'Click a start section, then a destination section.', icon: Spline },
  { id: 'cutTunnel', label: 'Cut Tunnel', hint: 'Click any tunnel in the viewport to remove it.', icon: Scissors },
];

export function DungeonTools({ s, view, node }: { view: EngineViewport; node: Entity } & Props) {
  const d = node.dungeon!;
  const [g, setG] = useState<DungeonGenerationSettings>(d.settings);
  const [autoSeed, setAutoSeed] = useState(true);
  const [newSec, setNewSec] = useState({ width: 8, length: 8, height: 5, tunnelWidth: 4, tunnelHeight: 4 });
  const [prefab, setPrefab] = useState('');
  const [density, setDensity] = useState(0.35);

  const matrix = s.graph.world.get(node.id)!;
  const finish = d.finish ?? { variation: 0.85, scale: 1, veins: 0.32 };

  const sel = s.dungeonSelection?.entityId === node.id ? s.dungeonSelection : undefined;
  const selectedSection =
    sel?.kind === 'section' ? d.sections.find((sec) => sec.id === sel.id) : undefined;
  const selectedTunnel =
    sel?.kind === 'tunnel' ? d.tunnels.find((tun) => tun.id === sel.id) : undefined;

  const sectionName = (id: string) => d.sections.find((sec) => sec.id === id)?.name || id;

  function apply(next: Dungeon, nextSel = sel) {
    try {
      carve(next).dispose();
      s.editId(node.id, { dungeon: next });
      s.dungeonSelection = nextSel;
      s.notify();
    } catch (e) {
      s.error(e);
    }
  }

  function updateSection(id: string, patch: Partial<DungeonSection>) {
    apply(
      { ...d, sections: d.sections.map((sec) => (sec.id === id ? { ...sec, ...patch } : sec)) },
      { entityId: node.id, kind: 'section', id },
    );
  }

  function updateTunnel(id: string, patch: Partial<DungeonTunnel>) {
    apply(
      { ...d, tunnels: d.tunnels.map((tun) => (tun.id === id ? { ...tun, ...patch } : tun)) },
      { entityId: node.id, kind: 'tunnel', id },
    );
  }

  function focusSection(sec: DungeonSection) {
    const center = new Vector3(sec.position.x, sec.position.y + sec.height * 0.5, sec.position.z).applyMatrix4(matrix);
    view.focusPoint(center, Math.max(10, Math.hypot(sec.width, sec.length, sec.height) * 1.4));
  }

  function focusTunnel(tun: DungeonTunnel) {
    const pts = routeTunnel(tun, d.sections);
    if (pts.length < 2) return;
    const mid = pts[Math.floor(pts.length / 2)];
    view.focusPoint(new Vector3(mid.x, mid.y + tun.height * 0.5, mid.z).applyMatrix4(matrix), Math.max(10, tun.width * 3.5));
  }

  const activeTool = toolDefs.find((t) => t.id === s.dungeonTool) ?? toolDefs[0];

  return (
    <fieldset disabled={!s.access.can('editor.entities')}>
      <legend>
        Dungeon · {d.sections.length} sections · {d.tunnels.length} tunnels
      </legend>

      <div className="dungeon-tool-grid" role="group" aria-label="Dungeon authoring tools">
        {toolDefs.map(({ id, label, hint, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className={s.dungeonTool === id ? 'chosen' : ''}
            title={hint}
            onClick={() => {
              s.dungeonTool = id;
              if (id !== 'drawTunnel') s.dungeonDrawFrom = undefined;
              s.notify();
            }}
          >
            <Icon size={14} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <p className="field-hint">{activeTool.hint}</p>

      {s.dungeonTool === 'drawTunnel' && (
        <div className="dungeon-subpanel">
          <div className="axes">
            <Num
              label="Width"
              min={1}
              max={64}
              value={s.dungeonNewTunnel.width}
              set={(width) => {
                s.dungeonNewTunnel = { ...s.dungeonNewTunnel, width };
                s.notify();
              }}
            />
            <Num
              label="Height"
              min={2}
              max={64}
              value={s.dungeonNewTunnel.height}
              set={(height) => {
                s.dungeonNewTunnel = { ...s.dungeonNewTunnel, height };
                s.notify();
              }}
            />
          </div>
          {s.dungeonDrawFrom && (
            <button
              type="button"
              onClick={() => {
                s.dungeonDrawFrom = undefined;
                s.notify();
              }}
            >
              Cancel connection from {sectionName(s.dungeonDrawFrom.sectionId)}
            </button>
          )}
        </div>
      )}

      <details open>
        <summary>Add section</summary>
        <div className="axes">
          <Num label="W" min={2} max={128} value={newSec.width} set={(width) => setNewSec({ ...newSec, width })} />
          <Num label="L" min={2} max={128} value={newSec.length} set={(length) => setNewSec({ ...newSec, length })} />
          <Num label="H" min={2} max={128} value={newSec.height} set={(height) => setNewSec({ ...newSec, height })} />
        </div>
        <div className="axes">
          <Num
            label="Tunnel W"
            min={1}
            max={64}
            value={newSec.tunnelWidth}
            set={(tunnelWidth) => setNewSec({ ...newSec, tunnelWidth })}
          />
          <Num
            label="Tunnel H"
            min={2}
            max={64}
            value={newSec.tunnelHeight}
            set={(tunnelHeight) => setNewSec({ ...newSec, tunnelHeight })}
          />
        </div>
        <button
          type="button"
          className="primary wide"
          onClick={() => {
            const parentId = selectedSection?.id ?? d.sections[0].id;
            const res = addConnectedSection(d, parentId, {
              ...newSec,
              extent: s.zone.terrain.width,
            });
            s.dungeonTool = 'move';
            apply(res.dungeon, { entityId: node.id, kind: 'section', id: res.sectionId });
            const created = res.dungeon.sections.find((sec) => sec.id === res.sectionId);
            if (created) focusSection(created);
          }}
        >
          <Plus size={14} />
          Add connected section
        </button>
      </details>

      {selectedSection && (
        <div className="dungeon-subpanel">
          <div className="row">
            <strong>Section</strong>
            <button type="button" className="end" title="Focus section" onClick={() => focusSection(selectedSection)}>
              <Crosshair size={13} />
            </button>
            <button
              type="button"
              className="danger"
              title="Delete section and its tunnels"
              disabled={d.sections.length <= 1}
              onClick={() => {
                try {
                  apply(removeSection(d, selectedSection.id), undefined);
                } catch (e) {
                  s.error(e);
                }
              }}
            >
              <Trash2 size={13} />
            </button>
          </div>
          <Field
            label="Name"
            value={selectedSection.name ?? ''}
            set={(name) => updateSection(selectedSection.id, { name })}
          />
          <div className="axes">
            {(['x', 'y', 'z'] as const).map((axis) => (
              <Num
                key={axis}
                label={axis.toUpperCase()}
                step={0.25}
                value={selectedSection.position[axis]}
                set={(v) =>
                  updateSection(selectedSection.id, {
                    position: { ...selectedSection.position, [axis]: v },
                  })
                }
              />
            ))}
          </div>
          <div className="axes">
            <Num
              label="W"
              min={2}
              max={128}
              value={selectedSection.width}
              set={(width) => updateSection(selectedSection.id, { width })}
            />
            <Num
              label="L"
              min={2}
              max={128}
              value={selectedSection.length}
              set={(length) => updateSection(selectedSection.id, { length })}
            />
            <Num
              label="H"
              min={2}
              max={128}
              value={selectedSection.height}
              set={(height) => updateSection(selectedSection.id, { height })}
            />
          </div>
          <div className="axes">
            <Num
              label="Yaw"
              step={5}
              value={selectedSection.yaw ?? 0}
              set={(yaw) => updateSection(selectedSection.id, { yaw })}
            />
            <Num
              label="Rough"
              min={0}
              max={1}
              step={0.05}
              value={selectedSection.roughness ?? d.settings.roughness}
              set={(roughness) => updateSection(selectedSection.id, { roughness })}
            />
          </div>
          <label>
            Color
            <input
              type="color"
              value={selectedSection.color}
              onChange={(e) => updateSection(selectedSection.id, { color: e.target.value })}
            />
          </label>
        </div>
      )}

      {selectedTunnel && (
        <div className="dungeon-subpanel">
          <div className="row">
            <strong>
              {sectionName(selectedTunnel.from)} ↔ {sectionName(selectedTunnel.to)}
            </strong>
            <button type="button" className="end" title="Focus tunnel" onClick={() => focusTunnel(selectedTunnel)}>
              <Crosshair size={13} />
            </button>
            <button
              type="button"
              className="danger"
              title="Cut tunnel"
              onClick={() => apply(removeTunnel(d, selectedTunnel.id), undefined)}
            >
              <Scissors size={13} />
            </button>
          </div>
          <div className="axes">
            <Num
              label="Width"
              min={1}
              max={64}
              value={selectedTunnel.width}
              set={(width) => updateTunnel(selectedTunnel.id, { width })}
            />
            <Num
              label="Height"
              min={2}
              max={64}
              value={selectedTunnel.height}
              set={(height) => updateTunnel(selectedTunnel.id, { height })}
            />
          </div>
          <Num
            label="Roughness"
            min={0}
            max={1}
            step={0.05}
            value={selectedTunnel.roughness ?? d.settings.roughness}
            set={(roughness) => updateTunnel(selectedTunnel.id, { roughness })}
          />
          <label>
            Color
            <input
              type="color"
              value={selectedTunnel.color}
              onChange={(e) => updateTunnel(selectedTunnel.id, { color: e.target.value })}
            />
          </label>
        </div>
      )}

      <details open>
        <summary>Sections ({d.sections.length})</summary>
        <div className="dungeon-list">
          {d.sections.map((sec) => {
            const active = selectedSection?.id === sec.id;
            return (
              <div key={sec.id} className={'dungeon-list-row' + (active ? ' chosen' : '')}>
                <button
                  type="button"
                  className="item"
                  onClick={() => {
                    s.dungeonSelection = { entityId: node.id, kind: 'section', id: sec.id };
                    s.selected = node.id;
                    s.notify();
                  }}
                  onDoubleClick={() => focusSection(sec)}
                >
                  <span>{sec.name || sec.id}</span>
                  <small>
                    {Math.round(sec.width)}×{Math.round(sec.length)}×{Math.round(sec.height)} · y{Math.round(sec.position.y)}
                  </small>
                </button>
                <button
                  type="button"
                  title="Delete section"
                  disabled={d.sections.length <= 1}
                  onClick={() => {
                    try {
                      apply(removeSection(d, sec.id), active ? undefined : sel);
                    } catch (e) {
                      s.error(e);
                    }
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            );
          })}
        </div>
      </details>

      <details>
        <summary>Tunnels ({d.tunnels.length})</summary>
        <div className="dungeon-list">
          {d.tunnels.map((tun) => {
            const active = selectedTunnel?.id === tun.id;
            return (
              <div key={tun.id} className={'dungeon-list-row' + (active ? ' chosen' : '')}>
                <button
                  type="button"
                  className="item"
                  onClick={() => {
                    s.dungeonSelection = { entityId: node.id, kind: 'tunnel', id: tun.id };
                    s.selected = node.id;
                    s.notify();
                  }}
                  onDoubleClick={() => focusTunnel(tun)}
                >
                  <span>
                    {sectionName(tun.from)} ↔ {sectionName(tun.to)}
                  </span>
                  <small>
                    {Math.round(tun.width)}×{Math.round(tun.height)}
                  </small>
                </button>
                <button
                  type="button"
                  title="Cut tunnel"
                  onClick={() => apply(removeTunnel(d, tun.id), active ? undefined : sel)}
                >
                  <Scissors size={12} />
                </button>
              </div>
            );
          })}
          {!d.tunnels.length && <p className="field-hint">No tunnels yet. Use Draw Tunnel to connect sections.</p>}
        </div>
      </details>

      <details>
        <summary>Generation</summary>
        <Num
          label="Seed"
          value={g.seed}
          step={1}
          min={0}
          max={999999}
          set={(seed) => {
            setG({ ...g, seed });
            setAutoSeed(false);
          }}
        />
        <label>
          <input type="checkbox" checked={autoSeed} onChange={(e) => setAutoSeed(e.target.checked)} />
          Randomize seed
        </label>
        <Num label="Sections" min={1} max={48} step={1} value={g.sections} set={(sections) => setG({ ...g, sections })} />
        <div className="axes">
          <Num label="Min size" min={2} max={64} value={g.minSize} set={(minSize) => setG({ ...g, minSize })} />
          <Num label="Max size" min={2} max={64} value={g.maxSize} set={(maxSize) => setG({ ...g, maxSize })} />
        </div>
        <div className="axes">
          <Num label="Min H" min={2} max={64} value={g.minHeight} set={(minHeight) => setG({ ...g, minHeight })} />
          <Num label="Max H" min={2} max={64} value={g.maxHeight} set={(maxHeight) => setG({ ...g, maxHeight })} />
        </div>
        <div className="axes">
          <Num label="Tunnel W" min={1} max={64} value={g.tunnelWidth} set={(tunnelWidth) => setG({ ...g, tunnelWidth })} />
          <Num label="Tunnel H" min={2} max={64} value={g.tunnelHeight} set={(tunnelHeight) => setG({ ...g, tunnelHeight })} />
        </div>
        <Num label="Connectivity" min={0} max={1} step={0.05} value={g.connectivity} set={(connectivity) => setG({ ...g, connectivity })} />
        <Num label="Rise" min={0} max={0.5} step={0.02} value={g.rise} set={(rise) => setG({ ...g, rise })} />
        <Num label="Roughness" min={0} max={1} step={0.05} value={g.roughness} set={(roughness) => setG({ ...g, roughness })} />
        <button
          type="button"
          className="wide"
          onClick={() => {
            const nextG = autoSeed
              ? { ...g, seed: Math.floor(Math.random() * 999999) + 1 }
              : g;
            if (autoSeed) setG(nextG);
            const gen = generateDungeon(s.zone.terrain.width, nextG);
            apply({ ...gen, finish }, { entityId: node.id, kind: 'section', id: gen.sections[0].id });
          }}
        >
          Regenerate dungeon
        </button>
      </details>

      <details>
        <summary>Rock texture</summary>
        {(['variation', 'scale', 'veins'] as const).map((k) => (
          <Num
            key={k}
            label={k}
            value={finish[k]}
            step={0.05}
            min={k === 'scale' ? 0.1 : 0}
            max={k === 'scale' ? 8 : 1}
            set={(v) => apply({ ...d, finish: { ...finish, [k]: v } })}
          />
        ))}
      </details>

      <details>
        <summary>Environmental scatter</summary>
        <select value={prefab} onChange={(e) => setPrefab(e.target.value)}>
          <option value="">Choose prefab…</option>
          {Object.entries(s.zone.prefabs).map(([k, v]) => (
            <option key={k} value={k}>
              {v.name}
            </option>
          ))}
        </select>
        <Num label="Density" min={0} max={1} step={0.05} value={density} set={setDensity} />
        <button
          type="button"
          disabled={!prefab}
          onClick={() => {
            try {
              const nodes = d.sections.flatMap((sec, j) => {
                if (Math.abs(Math.sin((j + 1) * d.settings.seed * 3.17)) > density) return [];
                const ox = Math.sin(j * 17.3) * sec.width * 0.25;
                const oz = Math.cos(j * 11.7) * sec.length * 0.25;
                const p = new Vector3(sec.position.x + ox, sec.position.y, sec.position.z + oz).applyMatrix4(matrix);
                return instantiate(s.zone.prefabs[prefab], {
                  x: p.x,
                  y: p.y,
                  z: p.z,
                  yaw: (j * 137) % 360,
                  scale: 1,
                });
              });
              if (nodes.length) s.add(nodes);
              else s.toast('No placements at this density');
            } catch (e) {
              s.error(e);
            }
          }}
        >
          Place prefab instances
        </button>
      </details>
    </fieldset>
  );
}
