import type { Point } from '../terrain';
import type { Terrain } from '../terrain';

/** Heightfield line of sight. Blocked when terrain rises more than `clearance` above the segment. */
export function heightfieldLos(terrain: Terrain, a: Point, b: Point, clearance = 0.4) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    dz = b.z - a.z;
  const dist = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(dist) || !Number.isFinite(a.x + a.y + a.z + b.x + b.y + b.z)) return false;
  if (dist < 1e-4) return true;
  const step = Math.max(terrain.grid.cell || 1, 0.5);
  const steps = Math.min(256, Math.max(1, Math.ceil(dist / step)));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const sample = terrain.sample(a.x + dx * t, a.z + dz * t);
    if (sample && sample.y > a.y + dy * t + clearance) return false;
  }
  return true;
}
