import { Terrain, type Grid } from './terrain';
export const settings = {
  seed: 112,
  base: 3,
  range: 15,
  scale: 34,
  octaves: 5,
  persistence: 0.48,
  lacunarity: 2,
  roughness: 0.28,
  warp: 5,
  terrace: 0,
  water: 0,
  shore: 0.7,
  rockSlope: 38,
  snow: 14,
};
export type Settings = typeof settings;
export function hash(x: number, z: number, seed: number) {
  let h = Math.imul(x, 374761393) + Math.imul(z, 668265263) + Math.imul(seed, 144269);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const ease = (v: number) => v * v * (3 - 2 * v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function noise(x: number, z: number, seed: number) {
  const i = Math.floor(x),
    j = Math.floor(z),
    u = ease(x - i),
    v = ease(z - j);
  return (
    lerp(
      lerp(hash(i, j, seed), hash(i + 1, j, seed), u),
      lerp(hash(i, j + 1, seed), hash(i + 1, j + 1, seed), u),
      v,
    ) *
      2 -
    1
  );
}
export function generate(grid: Grid, g: Settings, palette = [0, 1, 2, 3]) {
  const t = new Terrain(grid);
  if (
    !Object.values(g).every(Number.isFinite) ||
    g.scale <= 0 ||
    !Number.isInteger(g.octaves) ||
    g.octaves < 1 ||
    g.octaves > 12 ||
    g.persistence < 0 ||
    g.lacunarity <= 0
  )
    throw Error('Check generator parameters');
  for (let z = 0; z <= grid.depth; z++)
    for (let x = 0; x <= grid.width; x++) {
      const X = x * grid.cell,
        Z = z * grid.cell;
      const warp = g.warp * noise(X / g.scale, Z / g.scale, g.seed + 13);
      let h = 0,
        total = 0,
        weight = 1,
        f = 1 / g.scale;
      for (let k = 0; k < g.octaves; k++) {
        h += noise((X + warp) * f, (Z - warp) * f, g.seed + k) * weight;
        total += weight;
        weight *= g.persistence;
        f *= g.lacunarity;
      }
      let y = g.base + (g.range * h) / total + (hash(x, z, g.seed) - 0.5) * g.roughness;
      if (g.terrace > 0) y = Math.round(y / g.terrace) * g.terrace;
      t.heights[t.vertex(x, z)] = y;
    }
  for (let z = 0; z < grid.depth; z++)
    for (let x = 0; x < grid.width; x++) {
      const p = t.sample((x + 0.5) * grid.cell, (z + 0.5) * grid.cell)!;
      t.materials[t.cell(x, z)] =
        palette[p.slope > g.rockSlope ? 2 : p.y < g.water + g.shore ? 1 : p.y > g.snow ? 3 : 0];
    }
  return t;
}
