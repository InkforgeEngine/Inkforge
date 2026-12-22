import { useEffect, useState } from 'react';
import { Mesh, MeshBasicMaterial, DoubleSide, Vector3 } from 'three';
import { carve, generateDungeon, type Passage, type Dungeon } from '../engine/dungeon';
import type { EngineViewport } from '../engine/viewport';
import type { Point } from '../engine/terrain';
import { instantiate, type Entity } from '../engine/scene';
import { Num, type Props } from './fields';

export function DungeonTools({ s, view, node }: { view: EngineViewport; node: Entity } & Props) {
  const d = node.dungeon!,
    list = d.sections;
  const [g, set] = useState(d.settings),
    [autoSeed, setAutoSeed] = useState(true),
    [index, choose] = useState(0),
    [anchor, pick] = useState<Point>();
  const [offset, move] = useState({ x: 8, y: 0, z: 0 }),
    [preview, show] = useState(false);
  const [prefab, select] = useState(''),
    [density, amount] = useState(0.3);
  const i = Math.min(index, list.length - 1),
    current = list[i],
    a = anchor ?? current.b;
  const draft = { ...current, a, b: { x: a.x + offset.x, y: a.y + offset.y, z: a.z + offset.z } };
  const matrix = s.graph.world.get(node.id)!;
  useEffect(() => {
    if (!preview) return;
    const ghost = new Mesh(
      carve({ settings: g, sections: [draft] }),
      new MeshBasicMaterial({
        color: '#ffcf75',
        transparent: true,
        opacity: 0.35,
        side: DoubleSide,
        depthTest: false,
        depthWrite: false,
      }),
    );
    ghost.applyMatrix4(matrix);
    ghost.renderOrder = 100;
    view.scene.add(ghost);
    return () => {
      ghost.removeFromParent();
      ghost.geometry.dispose();
      ghost.material.dispose();
    };
  }, [preview, current, anchor, offset, g, matrix, view]);
  useEffect(() => {
    const handler = (e: PointerEvent) => {
      if (e.button !== 0 || !e.altKey) return;
      e.stopImmediatePropagation();
      const p = view.pickTerrain(e.clientX, e.clientY);
      if (!p) return;
      const v = new Vector3().copy(p).applyMatrix4(matrix.clone().invert());
      let best = Infinity,
        section = 0,
        floor = v.y;
      list.forEach(({ a, b }, j) => {
        const dir = new Vector3().subVectors(b, a);
        const t = Math.max(
          0,
          Math.min(1, new Vector3().subVectors(v, a).dot(dir) / (dir.lengthSq() || 1)),
        );
        const q = new Vector3().lerpVectors(a, b, t),
          dist = q.distanceTo(v);
        if (dist < best) {
          best = dist;
          section = j;
          floor = q.y;
        }
      });
      choose(section);
      pick({ x: v.x, y: floor, z: v.z });
      show(true);
    };
    view.element.addEventListener('pointerdown', handler, true);
    return () => view.element.removeEventListener('pointerdown', handler, true);
  }, [list, matrix, view]);
  function apply(next: Dungeon, selected = i) {
    try {
      carve(next).dispose();
      s.editId(node.id, { dungeon: next });
      choose(selected);
      pick(undefined);
      show(false);
    } catch (e) {
      s.error(e);
    }
  }
  const finish = d.finish ?? { variation: 0.85, scale: 1, veins: 0.32 };
  function edit(patch: Partial<Passage>) {
    apply({ ...d, sections: list.map((p, j) => (i === j ? { ...p, ...patch } : p)) });
  }
  return (
    <fieldset disabled={!s.access.can('editor.entities')}>
      <legend>Passages · {list.length}</legend>
      <div className="segmented" role="group" aria-label="Dungeon view mode">
        <button
          type="button"
          className={s.dungeonView === 'interior' ? 'chosen' : ''}
          title="Interior: cull near walls to see inside"
          onClick={() => {
            s.dungeonView = 'interior';
            s.notify();
          }}
        >
          Interior
        </button>
        <button
          type="button"
          className={s.dungeonView === 'skinned' ? 'chosen' : ''}
          title="Skinned: show exterior rock shell"
          onClick={() => {
            s.dungeonView = 'skinned';
            s.notify();
          }}
        >
          Skinned
        </button>
      </div>
      <details>
        <summary>Generation</summary>
        {Object.entries(g).map(([k, v]) => (
          <Num
            key={k}
            label={k}
            value={v}
            min={k === 'width' || k === 'chamber' ? 1 : k === 'height' ? 2 : 0}
            step={k === 'seed' || k === 'branches' ? 1 : 0.05}
            max={
              k === 'seed'
                ? 999999
                : k === 'branches'
                  ? 48
                  : k === 'frequency' || k === 'roughness'
                    ? 1
                    : k === 'rise'
                      ? 0.5
                      : 32
            }
            set={(n) => {
              set({ ...g, [k]: n });
              if (k === 'seed') setAutoSeed(false);
            }}
          />
        ))}
        <label>
          <input
            type="checkbox"
            checked={autoSeed}
            onChange={(e) => setAutoSeed(e.target.checked)}
          />
          Randomize seed
        </label>
        <button
          onClick={() => {
            const nextG = autoSeed
              ? { ...g, seed: Math.floor(Math.random() * 999999) + 1 }
              : g;
            if (autoSeed) set(nextG);
            apply({ ...generateDungeon(s.zone.terrain.width, nextG), finish }, 0);
          }}
        >
          Regenerate passages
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
      <label>
        Section
        <select
          value={i}
          onChange={(e) => {
            choose(+e.target.value);
            pick(undefined);
            show(false);
          }}
        >
          {list.map((p, j) => (
            <option key={j} value={j}>
              {j + 1} · {new Vector3().subVectors(p.a, p.b).length() < 0.01 ? 'Chamber' : 'Tunnel'} ·{' '}
              {p.width} m
            </option>
          ))}
        </select>
      </label>
      <button onClick={() => view.focusPoint(new Vector3().copy(a).applyMatrix4(matrix))}>
        Focus endpoint
      </button>
      <div className="axes">
        {(['width', 'height'] as const).map((k) => (
          <Num
            key={k}
            label={k}
            value={current[k]}
            min={k === 'height' ? 2 : 1}
            max={128}
            set={(n) => edit({ [k]: n })}
          />
        ))}
      </div>
      <label>
        Surface
        <input type="color" value={current.color} onChange={(e) => edit({ color: e.target.value })} />
      </label>
      <details>
        <summary>Reshape endpoints</summary>
        {(['a', 'b'] as const).map((k) => (
          <div key={k} className="axes">
            {(['x', 'y', 'z'] as const).map((axis) => (
              <Num
                key={axis}
                label={k + '.' + axis}
                value={current[k][axis]}
                set={(n) => edit({ [k]: { ...current[k], [axis]: n } })}
              />
            ))}
          </div>
        ))}
        <button
          disabled={list.length === 1}
          onClick={() => apply({ ...d, sections: list.filter((_, j) => j !== i) }, 0)}
        >
          Remove section
        </button>
      </details>
      <p>Alt + click a wall to branch, or extend the selected endpoint. Y controls rise.</p>
      <div className="axes">
        {(['x', 'y', 'z'] as const).map((k) => (
          <Num
            key={k}
            label={'Δ ' + k}
            value={offset[k]}
            set={(n) => {
              move({ ...offset, [k]: n });
              show(true);
            }}
          />
        ))}
      </div>
      <label>
        Connect to
        <select
          value=""
          onChange={(e) => {
            const b = list[+e.target.value].b;
            move({ x: b.x - a.x, y: b.y - a.y, z: b.z - a.z });
            show(true);
          }}
        >
          <option value="" disabled>
            Endpoint…
          </option>
          {list.map((_, j) => (
            <option key={j} value={j}>
              Section {j + 1}
            </option>
          ))}
        </select>
      </label>
      <div className="row">
        <button onClick={() => show(!preview)}>{preview ? 'Cancel' : 'Preview'}</button>
        <button
          disabled={!preview}
          className="primary"
          onClick={() => apply({ ...d, sections: [...list, draft] }, list.length)}
        >
          Extrude
        </button>
      </div>
      <button
        onClick={() =>
          apply({ ...d, sections: [...list, { ...draft, b: a, width: g.chamber }] }, list.length)
        }
      >
        Add chamber here
      </button>
      <details>
        <summary>Environmental scatter</summary>
        <select value={prefab} onChange={(e) => select(e.target.value)}>
          <option value="">Choose prefab…</option>
          {Object.entries(s.zone.prefabs).map(([k, v]) => (
            <option key={k} value={k}>
              {v.name}
            </option>
          ))}
        </select>
        <Num label="Density" min={0} max={1} value={density} set={amount} />
        <button
          disabled={!prefab}
          onClick={() => {
            try {
              const nodes = list.flatMap(({ a, b, width }, j) => {
                if (Math.abs(Math.sin((j + 1) * g.seed * 3.17)) > density) return [];
                const p = new Vector3()
                  .lerpVectors(a, b, 0.5)
                  .add(new Vector3(b.z - a.z, 0, a.x - b.x).normalize().multiplyScalar(width * 0.33))
                  .applyMatrix4(matrix);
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
