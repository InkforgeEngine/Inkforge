import { carve } from './dungeon';
import { Box3, BoxGeometry, Ray, Triangle, Vector3 as V, type BufferGeometry } from 'three';
import type { SceneData } from './scene';
import type { Point } from './terrain';
import type { Zone } from './world';

type Face = { tri: Triangle; normal: V; box: Box3; owner?: string };
type Branch = { box: Box3; left?: Branch; right?: Branch; faces?: Face[] };
function tree(faces: Face[]): Branch {
  const box = new Box3();
  for (const f of faces) box.union(f.box);
  if (faces.length < 12) return { box, faces };
  const size = box.getSize(new V()),
    axis = size.x > size.z ? 'x' : 'z';
  faces.sort((a, b) => a.box.min[axis] + a.box.max[axis] - b.box.min[axis] - b.box.max[axis]);
  const half = faces.length >> 1;
  return { box, left: tree(faces.slice(0, half)), right: tree(faces.slice(half)) };
}
export class Surfaces {
  private root?: Branch;
  faces: Face[] = [];
  /** World-space bounds of every face added so far (empty when no faces). */
  readonly bounds = new Box3();
  add(geometry: BufferGeometry, owner?: string) {
    this.root = undefined;
    const p = geometry.getAttribute('position'),
      idx = geometry.index;
    const vertex = (i: number) => new V().fromBufferAttribute(p, idx ? idx.getX(i) : i);
    for (let i = 0; i < (idx?.count ?? p.count); i += 3) {
      const tri = new Triangle(vertex(i), vertex(i + 1), vertex(i + 2));
      const box = new Box3().setFromPoints([tri.a, tri.b, tri.c]);
      this.faces.push({
        tri,
        normal: tri.getNormal(new V()),
        box,
        owner,
      });
      this.bounds.union(box);
    }
  }
  hit(
    o: Point,
    d: Point,
    limit = Infinity,
    minY = -2,
    backfaceCulling = false,
    out?: { normal?: V },
    ignoreOwners?: ReadonlySet<string>,
  ) {
    if (!this.faces.length) return;
    const ray = new Ray(new V().copy(o), new V().copy(d).normalize()),
      tmp = new V();
    let best: V | undefined, bestNormal: V | undefined;
    this.root ??= tree(this.faces);
    const visit = (branch: Branch) => {
      if (!ray.intersectsBox(branch.box) || branch.box.distanceToPoint(ray.origin) > limit) return;
      if (!branch.faces) {
        visit(branch.left!);
        visit(branch.right!);
        return;
      }
      for (const { tri, normal, box, owner } of branch.faces) {
        if (owner !== undefined && ignoreOwners?.has(owner)) continue;
        if (normal.y < minY || !ray.intersectsBox(box)) continue;
        if (ray.intersectTriangle(tri.a, tri.b, tri.c, backfaceCulling, tmp)) {
          const dist = tmp.distanceTo(ray.origin);
          if (dist <= limit) {
            limit = dist;
            best = tmp.clone();
            bestNormal = normal;
          }
        }
      }
    };
    visit(this.root);
    if (out && bestNormal) {
      // Direct reference to the stored per-face normal; callers must not mutate it.
      out.normal = bestNormal;
    }
    return best;
  }
  /**
   * Collect the face boxes overlapping the world-space XZ rectangle
   * [minX, maxX] × [minZ, maxZ] (optionally also overlapping Y bounds
   * [minY, maxY]), appending them into `out` using the same lazily built BVH
   * as `hit()`. Boxes are references to internal storage; callers must not
   * mutate them. Returns the number of boxes appended.
   */
  collectFaceBoxes(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    out: Box3[],
    minY = -Infinity,
    maxY = Infinity,
  ): number {
    if (!this.faces.length) return 0;
    this.root ??= tree(this.faces);
    const start = out.length;
    const visit = (branch: Branch) => {
      const b = branch.box;
      if (
        b.max.x < minX ||
        b.min.x > maxX ||
        b.max.z < minZ ||
        b.min.z > maxZ ||
        b.max.y < minY ||
        b.min.y > maxY
      )
        return;
      if (!branch.faces) {
        visit(branch.left!);
        visit(branch.right!);
        return;
      }
      for (const face of branch.faces) {
        const fb = face.box;
        if (
          fb.max.x < minX ||
          fb.min.x > maxX ||
          fb.max.z < minZ ||
          fb.min.z > maxZ ||
          fb.max.y < minY ||
          fb.min.y > maxY
        )
          continue;
        out.push(fb);
      }
    };
    visit(this.root);
    return out.length - start;
  }
}
const cache = new WeakMap<SceneData, { revision: number; value: Surfaces }>();
export function surfaces(s: SceneData) {
  const old = cache.get(s);
  if (old?.revision === s.solidRevision) return old.value;
  const value = new Surfaces();
  for (const id of s.enabled) {
    const d = s.nodes.get(id)?.dungeon;
    if (d) {
      const mesh = carve(d).applyMatrix4(s.world.get(id)!);
      value.add(mesh, id);
      mesh.dispose();
    }
    const shape = s.nodes.get(id)?.solid;
    if (!shape) continue;
    const { width, height, depth } = shape;
    const geometry = new BoxGeometry(width, height, depth)
      .translate(0, -height / 2, 0)
      .applyMatrix4(s.world.get(id)!);
    value.add(geometry, id);
    geometry.dispose();
  }
  cache.set(s, { revision: s.solidRevision, value });
  return value;
}
/** The entity and all of its descendants; safe against missing parents and cycles. */
export function entitySubtree(s: SceneData, id: string): ReadonlySet<string> {
  const out = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const current = stack.pop()!;
    if (out.has(current) || !s.nodes.has(current)) continue;
    out.add(current);
    for (const child of s.children.get(current) ?? []) stack.push(child);
  }
  return out;
}
/**
 * Whether the segment from `a` (eye lifted by `lift`) to `b` is unobstructed.
 * When `ignoreEntity` is supplied, solids owned by that entity or its
 * descendants are ignored (e.g. a target's own solid child at its own root).
 */
export function clearSight(s: SceneData, a: Point, b: Point, lift = 0, ignoreEntity?: string) {
  const delta = new V().subVectors(b, a);
  return !surfaces(s).hit(
    { ...a, y: a.y + lift },
    delta,
    delta.length() - 0.01,
    -2,
    false,
    undefined,
    ignoreEntity === undefined ? undefined : entitySubtree(s, ignoreEntity),
  );
}
export function support(z: Zone, s: SceneData, p: Point, slope = 46) {
  const land = z.terrain.sample(p.x, p.z);
  const floor = surfaces(s).hit(
    { ...p, y: p.y + 0.36 },
    { x: 0, y: -1, z: 0 },
    Infinity,
    Math.cos((slope * Math.PI) / 180),
  );
  const y = land ? Math.max(land.y, z.environment.water - 0.65) : undefined;
  if (floor && (y === undefined || floor.y >= y)) return floor.y;
  if (land && (land.slope <= slope || land.y <= z.environment.water - 0.65)) return y;
}
export function settle(z: Zone, s: SceneData, p: Point, dt: number): Point {
  if (!s.solidRevision && !z.terrain.grid.empty) return p;
  const floor = support(z, s, p);
  if (floor !== undefined && Math.abs(floor - p.y) < 0.0001) return p;
  const y = Math.max(floor ?? -Infinity, p.y - 9 * dt);
  if (y < z.spawns.start.y - 128 && floor === undefined) return { ...z.spawns.start };
  return { x: p.x, y, z: p.z };
}
