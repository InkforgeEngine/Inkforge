import { Box3, BufferGeometry, Color, Float32BufferAttribute, Vector3 as V } from 'three';
import { ConvexHull, type Face } from 'three/addons/math/ConvexHull.js';
import type { Point } from './terrain';
export type Passage = { a: Point; b: Point; width: number; height: number; color: string };
export const generation = {
  seed: 112,
  branches: 9,
  width: 4,
  height: 4,
  chamber: 9,
  frequency: 0.45,
  rise: 0.18,
  roughness: 0.55,
};
export type Dungeon = {
  finish?: { variation: number; scale: number; veins: number };
  settings: typeof generation;
  sections: Passage[];
};
const random = (seed: number) => () =>
  (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
export function generateDungeon(extent: number, g = generation): Dungeon {
  const rand = random(g.seed),
    center = { x: extent / 2, y: 0, z: extent / 2 },
    points = [center];
  const sections: Passage[] = [];
  const add = (a: Point, b: Point, width: number) =>
    sections.push({ a, b, width, height: g.height, color: '#59647a' });
  add(center, center, g.chamber);
  const margin = Math.max(g.chamber, g.width) * 0.55;
  const bound = (v: number) => Math.min(extent - margin, Math.max(margin, v));
  for (let i = 0; i < Math.min(48, g.branches); i++) {
    const a = points[Math.floor(rand() * points.length)];
    const angle = rand() * Math.PI * 2,
      length = (0.15 + rand() * 0.24) * extent;
    const x = bound(a.x + Math.cos(angle) * length),
      z = bound(a.z + Math.sin(angle) * length);
    const dist = Math.hypot(x - a.x, z - a.z);
    if (dist < g.width) continue;
    const b = { x, z, y: a.y + (rand() * 2 - 1) * dist * g.rise };
    add(a, b, g.width);
    points.push(b);
    if (rand() < g.frequency) add(b, b, g.chamber);
  }
  return { settings: { ...g }, sections };
}
export function validateDungeon(d: Dungeon, max = 128) {
  if (
    d.finish &&
    ![d.finish.variation, d.finish.veins, d.finish.scale].every(
      (v, i) => Number.isFinite(v) && v >= (i === 2 ? 0.1 : 0) && v <= (i === 2 ? 8 : 1),
    )
  )
    throw Error('Invalid rock finish');
  if (
    !Array.isArray(d.sections) ||
    !d.sections.length ||
    d.sections.length > max ||
    !Object.keys(generation).every((k) => Number.isFinite(d.settings[k as keyof typeof generation])) ||
    d.settings.roughness < 0 ||
    d.settings.roughness > 1
  )
    throw Error('Invalid dungeon or section quota exceeded');
  for (const { a, b, width, height, color } of d.sections) {
    if (
      ![a.x, a.y, a.z, b.x, b.y, b.z, width, height].every(
        (v) => Number.isFinite(v) && Math.abs(v) < 8192,
      ) ||
      width < 1 ||
      width > 128 ||
      height < 2 ||
      height > 128 ||
      !/^#[a-f0-9]{6}$/i.test(color)
    )
      throw Error('Invalid passage dimensions');
  }
}
// A passage is the convex sweep of two upright rings. Carve only the exposed
// boundary of their union, dropping shared walls and assigning coplanar ties once.
function subtract(poly: V[], planes: Face[], normal: V, keepTie: boolean) {
  const out: V[][] = [];
  for (const plane of planes) {
    const dist = poly.map((p) => plane.normal.dot(p) - plane.constant);
    if (dist.every((d) => d >= -1e-6)) {
      if (dist.every((d) => d <= 1e-6)) {
        if (keepTie && normal.dot(plane.normal) > 0.99999) return [...out, poly];
        continue;
      }
      return [...out, poly];
    }
    if (dist.every((d) => d <= 1e-6)) continue;
    const inside: V[] = [],
      outside: V[] = [];
    poly.forEach((p, i) => {
      const j = (i + 1) % poly.length,
        u = dist[i],
        v = dist[j];
      if (u <= 0) inside.push(p);
      if (u >= 0) outside.push(p);
      if (u * v < 0) {
        const cut = p.clone().lerp(poly[j], u / (u - v));
        inside.push(cut);
        outside.push(cut);
      }
    });
    if (outside.length >= 3) out.push(outside);
    poly = inside;
    if (poly.length < 3) break;
  }
  return out;
}
export function carve(d: Dungeon) {
  validateDungeon(d);
  const brushes = d.sections.map(({ a, b, width, height, color }, i) => {
    const rand = random(d.settings.seed + i),
      pts: V[] = [];
    // Start inclines at chamber mouths so a wider flat landing cannot leave a vertical lip.
    const mouth = (p: Point, q: Point) => {
      const length = Math.hypot(q.x - p.x, q.z - p.z);
      if (!length || p.y >= q.y) return p;
      let span = width;
      for (const section of d.sections)
        for (const v of [section.a, section.b])
          if (v.x === p.x && v.z === p.z && v.y === p.y) span = Math.max(span, section.width);
      const t = Math.min(0.45, (span * 0.5) / length);
      return { x: p.x + (q.x - p.x) * t, y: p.y, z: p.z + (q.z - p.z) * t };
    };
    if (Math.hypot(a.x - b.x, a.z - b.z) < 0.01 && a.y !== b.y) b = { ...b, x: a.x, z: a.z };
    const start = mouth(a, b),
      end = mouth(b, a),
      dx = end.x - start.x,
      dz = end.z - start.z;
    for (const p of [a, b, ...(a.y !== b.y ? [a.y < b.y ? start : end] : [])]) {
      for (let j = 0; j < 8; j++) {
        const angle = ((j + 0.5) * Math.PI) / 4,
          r = width * 0.5 * (1 - rand() * 0.2 * d.settings.roughness);
        const x = p.x + r * Math.cos(angle),
          z = p.z + r * Math.sin(angle);
        const u = ((x - start.x) * dx + (z - start.z) * dz) / (dx * dx + dz * dz);
        const y = dx || dz ? Math.max(Math.min(a.y, b.y), start.y + u * (end.y - start.y)) : p.y;
        const rise = height * (1 + rand() * 0.25 * d.settings.roughness);
        const taper = 1 - d.settings.roughness * (0.12 + rand() * 0.38);
        pts.push(new V(x, y, z), new V(p.x + (x - p.x) * taper, y + rise, p.z + (z - p.z) * taper));
        if (d.settings.roughness > 0) {
          const rim = 1 + rand() * 0.16 * d.settings.roughness;
          pts.push(
            new V(p.x + (x - p.x) * rim, y + height * (0.28 + 0.24 * rand()), p.z + (z - p.z) * rim),
          );
        }
      }
      if (a.x === b.x && a.y === b.y && a.z === b.z) break;
    }
    const hull = new ConvexHull().setFromPoints(pts);
    return { faces: hull.faces, box: new Box3().setFromPoints(pts), color: new Color(color) };
  });
  const vertices: number[] = [],
    colors: number[] = [];
  let budget = 400000;
  for (const [i, brush] of brushes.entries()) {
    const others = brushes
      .map((b, j) => ({ ...b, j }))
      .filter((b) => b.j !== i && b.box.intersectsBox(brush.box));
    for (const face of brush.faces) {
      let pieces = [[0, 1, 2].map((k) => face.getEdge(k).head().point)];
      for (const b of others) {
        budget -= pieces.length;
        if (budget < 0) throw Error('Too many overlapping dungeon sections');
        pieces = pieces.flatMap((poly) => subtract(poly, b.faces, face.normal, i < b.j));
        if (!pieces.length) break;
      }
      const tint = brush.color
        .clone()
        .multiplyScalar(0.98 + 0.02 * Math.cos(face.midpoint.x + face.midpoint.z));
      for (const poly of pieces)
        for (let k = 2; k < poly.length; k++) {
          for (const p of [poly[0], poly[k], poly[k - 1]]) {
            vertices.push(p.x, p.y, p.z);
            colors.push(tint.r, tint.g, tint.b);
          }
          if (vertices.length > 450000) throw Error('Dungeon triangle budget exceeded');
        }
    }
  }
  const mesh = new BufferGeometry();
  mesh.setAttribute('position', new Float32BufferAttribute(vertices, 3));
  mesh.setAttribute('color', new Float32BufferAttribute(colors, 3));
  mesh.computeVertexNormals();
  return mesh;
}
