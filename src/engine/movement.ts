import type { SceneData } from './scene';
import type { Zone } from './world';
import type { Point } from './terrain';

export function walk(
  zone: Zone,
  s: SceneData,
  from: Point,
  x: number,
  z: number,
  maxSlope = 46,
): Point | undefined {
  const p = zone.terrain.sample(x, z);
  if (!p || (p.slope > maxSlope && p.y > zone.environment.water - 0.65)) return;
  for (const id of s.spatial.near(x, z, s.maxRadius + 0.28)) {
    const radius = s.nodes.get(id)!.collider;
    if (!radius) continue;
    const q = s.position(id),
      d = Math.hypot(x - q.x, z - q.z);
    if (
      d < radius * s.world.get(id)!.getMaxScaleOnAxis() + 0.28 &&
      d < Math.hypot(from.x - q.x, from.z - q.z)
    )
      return;
  }
  return { x, y: Math.max(zone.environment.water - 0.65, p.y), z };
}
/** Slide along obstructions. Short substeps keep movement below collider skin width. */
export function advance(zone: Zone, scene: SceneData, p: Point, dx: number, dz: number, maxSlope = 46) {
  const steps = Math.ceil(Math.hypot(dx, dz) / Math.min(0.1, zone.terrain.grid.cell / 2));
  if (!Number.isFinite(steps) || steps > 1024) return p;
  for (let i = 0; i < steps; i++) {
    const x = p.x + dx / steps,
      z = p.z + dz / steps;
    const next =
      walk(zone, scene, p, x, z, maxSlope) ??
      (dx ? walk(zone, scene, p, x, p.z, maxSlope) : undefined) ??
      (dz ? walk(zone, scene, p, p.x, z, maxSlope) : undefined);
    if (!next) break;
    p = next;
  }
  return p;
}
