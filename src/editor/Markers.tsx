import { useLayoutEffect, useMemo, useRef } from 'react';
import { MapPin, ArrowRightLeft, Bot, Package, RotateCcw, Radar } from 'lucide-react';
import { Matrix4, Vector3 } from 'three';
import type { Zone } from '../engine/world';
import type { SceneData } from '../engine/scene';
import type { Session } from '../engine/session';
import type { EngineViewport } from '../engine/viewport';
import type { Point } from '../engine/terrain';

export { uniqueKey } from '../engine/prototypes';

export function transferMarker(zone: Zone, id: string) {
  const t = zone.transitions[id];
  return t.marker ?? (t.zone === zone.id ? (t.point ?? zone.spawns[t.spawn ?? 'start']) : undefined);
}

export type LandmarkPin = {
  id?: string;
  kind: 'spawn' | 'transfer' | 'spawner' | 'respawn' | 'trigger';
  name: string;
  point: Point;
  Icon: typeof MapPin;
};


export function locations(zone: Zone, scene: SceneData): LandmarkPin[] {
  const pins: LandmarkPin[] = [];
  const entityTransfers = new Set<string>();
  for (const e of zone.entities) {
    if (e.spawn !== undefined && scene.nodes.has(e.id)) {
      pins.push({
        id: e.id,
        kind: e.respawnPool ? 'respawn' : 'spawn',
        name: e.respawnPool ? e.spawn + ' · ' + e.respawnPool : e.spawn,
        point: scene.position(e.id),
        Icon: e.respawnPool ? RotateCcw : MapPin,
      });
    }
    if (e.transfer !== undefined && scene.nodes.has(e.id)) {
      entityTransfers.add(e.transfer.key);
      pins.push({
        id: e.id,
        kind: 'transfer',
        name: e.transfer.key,
        point: scene.position(e.id),
        Icon: ArrowRightLeft,
      });
    }
    if (e.spawner && scene.nodes.has(e.id)) {
      const sp = e.spawner;
      pins.push({
        id: e.id,
        kind: 'spawner',
        name: sp.source?.trim() || e.name,
        point: scene.position(e.id),
        Icon: sp.kind === 'loot' ? Package : Bot,
      });
    }
    if (typeof e.trigger === 'number' && e.trigger > 0 && scene.nodes.has(e.id)) {
      pins.push({
        id: e.id,
        kind: 'trigger',
        name: e.name,
        point: scene.position(e.id),
        Icon: Radar,
      });
    }
  }
  for (const name of Object.keys(zone.transitions)) {
    if (entityTransfers.has(name)) continue;
    const t = zone.transitions[name];
    if (t.marker) pins.push({ kind: 'transfer', name, point: t.marker, Icon: ArrowRightLeft });
  }
  return pins;
}

export function Markers({ s, view }: { s: Session; view: EngineViewport }) {
  const root = useRef<HTMLDivElement>(null);
  const pins = useMemo(
    () => locations(s.zone, s.scene),
    [s.zone, s.scene, s.zone.spawns, s.zone.transitions, s.version],
  );
  useLayoutEffect(() => {
    const layer = root.current!;
    const labels = pins.map(({ point }, i) => ({
      point,
      el: layer.children[i] as HTMLElement,
      x: 0,
      y: 0,
      visible: false,
    }));
    const v = new Vector3();
    const previous = new Matrix4(),
      projection = new Matrix4();
    let width = 0,
      height = 0;
    view.drawMarkers = () => {
      const w = layer.clientWidth,
        h = layer.clientHeight;
      projection.multiplyMatrices(view.camera.projectionMatrix, view.camera.matrixWorldInverse);
      if (width === w && height === h && projection.equals(previous)) return;
      previous.copy(projection);
      width = w;
      height = h;
      for (const [i, label] of labels.entries()) {
        const { point, el } = label;
        v.copy(point).applyMatrix4(projection);
        label.visible = Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && Math.abs(v.z) <= 1;
        el.hidden = !label.visible;
        if (!label.visible) continue;
        const x = (label.x = Math.round(((v.x + 1) * w) / 2));
        const y = Math.round(((1 - v.y) * h) / 2);
        let top = y;
        // Stack coincident names while keeping each leader anchored to its own point.
        for (let j = 0; j < i; j++) {
          const other = labels[j];
          if (other.visible && Math.abs(x - other.x) < 118 && Math.abs(top - other.y) < 28) {
            top = other.y - 28;
            j = -1;
          }
        }
        label.y = top;
        el.style.transform = 'translate(' + x + 'px,' + y + 'px)';
        el.style.setProperty('--stem', 14 + y - top + 'px');
      }
    };
    view.drawMarkers();
    return () => {
      view.drawMarkers = undefined;
    };
  }, [pins, view]);
  return (
    <div ref={root} className="world-markers">
      {pins.map(({ id, kind, name, Icon }, i) => {
        const chosen = !!id && s.selected === id;
        return (
          <div
            className={'landmark ' + kind + (chosen ? ' chosen' : '')}
            key={(id ?? '') + ':' + kind + ':' + name}
            style={{ zIndex: chosen ? 100 : -i }}
          >
            <span
              role={id ? 'button' : undefined}
              tabIndex={-1}
              style={s.placement ? { pointerEvents: 'none' } : undefined}
              title={id ? `${name} (${kind}) · Click to select, double-click to focus` : name}
              onClick={
                id
                  ? (e) => {
                      e.stopPropagation();
                      s.select(id);
                    }
                  : undefined
              }
              onDoubleClick={
                id
                  ? (e) => {
                      e.stopPropagation();
                      s.select(id);
                      view.focus();
                    }
                  : undefined
              }
            >
              <Icon />
              {name}
            </span>
          </div>
        );
      })}
    </div>
  );
}
