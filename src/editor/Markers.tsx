import { useLayoutEffect, useMemo, useRef } from 'react';
import { MapPin, ArrowRightLeft } from 'lucide-react';
import { Matrix4, Vector3 } from 'three';
import type { Zone } from '../engine/world';
import type { EngineViewport } from '../engine/viewport';

export function transferMarker(zone: Zone, id: string) {
  const t = zone.transitions[id];
  return t.marker ?? (t.zone === zone.id ? (t.point ?? zone.spawns[t.spawn ?? 'start']) : undefined);
}
export function locations(zone: Zone) {
  const pins = Object.entries(zone.spawns).map(([name, point]) => ({
    kind: 'spawn',
    name,
    point,
    Icon: MapPin,
  }));
  for (const name of Object.keys(zone.transitions)) {
    const point = transferMarker(zone, name);
    if (point) pins.push({ kind: 'transfer', name, point, Icon: ArrowRightLeft });
  }
  return pins;
}

export function Markers({ zone, view }: { zone: Zone; view: EngineViewport }) {
  const root = useRef<HTMLDivElement>(null);
  const pins = useMemo(() => locations(zone), [zone, zone.spawns, zone.transitions]);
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
      {pins.map(({ kind, name, Icon }, i) => (
        <div className={'landmark ' + kind} key={kind + name} style={{ zIndex: -i }}>
          <span>
            <Icon />
            {name}
          </span>
        </div>
      ))}
    </div>
  );
}
