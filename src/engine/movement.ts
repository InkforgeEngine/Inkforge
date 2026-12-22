import { support, surfaces } from './surfaces';
import type { SceneData } from './scene';
import type { Zone } from './world';
import type { Point } from './terrain';
import type { MovementProfile } from './navigation/types';

export function walk(
  zone: Zone,
  s: SceneData,
  from: Point,
  x: number,
  z: number,
  maxSlope = 46,
  profile?: MovementProfile,
): Point | undefined {
  if (!zone.terrain.inside(x, z)) return;
  const floor = support(zone, s, { x, y: from.y, z }, maxSlope);
  if (floor === undefined && (!zone.terrain.grid.empty || !s.solidRevision)) return;
  const y = Math.max(floor ?? -Infinity, from.y - 0.14);
  if (s.solidRevision) {
    const mesh = surfaces(s),
      dx = x - from.x,
      dz = z - from.z;
    const start = Math.max(from.y, y);
    // Without a profile, keep the original hardcoded human probes bit-for-bit.
    const base = profile ? 0.21 * profile.height : 0.37;
    const headroom = profile ? profile.height * 0.78 : 1.36;
    if (mesh.hit({ x, y: start + base, z }, { x: 0, y: 1, z: 0 }, headroom)) return;
    const probes = profile ? [base, 0.52 * profile.height, 0.96 * profile.height] : [0.37, 0.9, 1.68];
    const reach = Math.hypot(dx, dz) + (profile ? profile.radius : 0.26);
    for (const h of probes) {
      if (mesh.hit({ x: from.x, y: start + h, z: from.z }, { x: dx, y: 0, z: dz }, reach)) return;
    }
    // With an explicit profile, check lateral body clearance at the destination.
    // One horizontal probe per side (near the feet) bounds the extra cost to 2 rays.
    if (profile && (dx || dz)) {
      const origin = { x, y: start + base, z };
      if (
        mesh.hit(origin, { x: -dz, y: 0, z: dx }, profile.radius) ||
        mesh.hit(origin, { x: dz, y: 0, z: -dx }, profile.radius)
      )
        return;
    }
  }
  const skin = profile ? profile.radius : 0.28;
  const vertical = profile ? profile.height : 1.75;
  for (const id of s.spatial.near(x, z, s.maxRadius + skin)) {
    const radius = s.nodes.get(id)!.collider;
    if (!radius) continue;
    const q = s.position(id),
      d = Math.hypot(x - q.x, z - q.z);
    if (
      (!s.solidRevision || Math.abs(q.y - y) < vertical) &&
      d < radius * s.world.get(id)!.getMaxScaleOnAxis() + skin &&
      d < Math.hypot(from.x - q.x, from.z - q.z)
    )
      return;
  }
  return { x, y, z };
}
/** Slide along obstructions. Short substeps keep movement below collider skin width. */
export function advance(
  zone: Zone,
  scene: SceneData,
  p: Point,
  dx: number,
  dz: number,
  maxSlope = 46,
  profile?: MovementProfile,
) {
  const steps = Math.ceil(Math.hypot(dx, dz) / Math.min(0.1, zone.terrain.grid.cell / 2));
  if (!Number.isFinite(steps) || steps > 1024) return p;
  for (let i = 0; i < steps; i++) {
    const x = p.x + dx / steps,
      z = p.z + dz / steps;
    const next =
      walk(zone, scene, p, x, z, maxSlope, profile) ??
      (dx ? walk(zone, scene, p, x, p.z, maxSlope, profile) : undefined) ??
      (dz ? walk(zone, scene, p, p.x, z, maxSlope, profile) : undefined);
    if (!next) break;
    p = next;
  }
  return p;
}

/** A bounded local search. Height is part of the key so landings above the start remain reachable. */
export function detour(zone: Zone, scene: SceneData, start: Point, goal: Point) {
  const distance = (p: Point) => Math.hypot(p.x - goal.x, p.y - goal.y, p.z - goal.z);
  const queue = [{ p: start, path: [] as Point[], score: distance(start) }],
    seen = new Set<string>();
  let best = queue[0];
  for (let i = 0; queue.length && i < 128; i++) {
    queue.sort((a, b) => b.score - a.score);
    const item = queue.pop()!;
    if (distance(item.p) < distance(best.p)) best = item;
    if (distance(item.p) < 1) break;
    for (const [x, z] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const p = advance(zone, scene, item.p, x, z);
      if (Math.hypot(p.x - item.p.x - x, p.z - item.p.z - z) > 0.01 || p.y < item.p.y - 1) continue;
      const key = [p.x, p.y, p.z].map((v) => Math.round(v * 2)).join();
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ p, path: [...item.path, p], score: item.path.length + 1.25 * distance(p) });
    }
  }
  return best.path;
}
