import { Terrain, type Grid } from './terrain';
import { canHostCover, canHostResource, surfaceRole, type Surface } from './materials';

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
  resourceDensity: 0.15,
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

function findSurface(
  surfaces: readonly Surface[],
  role: 'base' | 'cover' | 'resource',
  preferredIds: readonly string[],
): number {
  for (const target of preferredIds) {
    const idx = surfaces.findIndex(
      (s) => surfaceRole(s) === role && s.id.toLowerCase() === target.toLowerCase(),
    );
    if (idx >= 0) return idx;
  }
  return -1;
}

export function generate(grid: Grid, g: Settings, surfaces?: readonly Surface[]) {
  const t = new Terrain(grid);
  if (
    !Object.values(g).every(Number.isFinite) ||
    g.scale <= 0 ||
    !Number.isInteger(g.octaves) ||
    g.octaves < 1 ||
    g.octaves > 12 ||
    g.persistence < 0 ||
    g.lacunarity <= 0 ||
    g.resourceDensity < 0 ||
    g.resourceDensity > 1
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

  if (!surfaces?.length) {
    for (let z = 0; z < grid.depth; z++)
      for (let x = 0; x < grid.width; x++) {
        const p = t.sample((x + 0.5) * grid.cell, (z + 0.5) * grid.cell)!;
        t.materials[t.cell(x, z)] =
          p.slope > g.rockSlope ? 2 : p.y < g.water + g.shore ? 1 : p.y > g.snow ? 3 : 0;
      }
    return t;
  }

  const baseIndices = surfaces
    .map((s, i) => (surfaceRole(s) === 'base' ? i : -1))
    .filter((i) => i >= 0);
  if (!baseIndices.length) throw Error('Terrain generation requires at least one base surface');

  const grassCover = findSurface(surfaces, 'cover', ['grass', 'dry_grass', 'moss']);
  const snowCover = findSurface(surfaces, 'cover', ['snow']);

  const grassBase = findSurface(surfaces, 'base', ['grass', 'moss']);
  const dirtBase = findSurface(surfaces, 'base', ['dirt', 'soil']);
  const sandBase = findSurface(surfaces, 'base', ['sand', 'desert_sand']);
  const stoneBase = findSurface(surfaces, 'base', ['stone', 'rock', 'desert_stone']);
  const snowBase = findSurface(surfaces, 'base', ['snow']);

  const lowBase =
    grassCover >= 0 && dirtBase >= 0
      ? dirtBase
      : grassBase >= 0
        ? grassBase
        : dirtBase >= 0
          ? dirtBase
          : baseIndices[0];
  const shoreBase = sandBase >= 0 ? sandBase : baseIndices[Math.min(1, baseIndices.length - 1)];
  const rockBase = stoneBase >= 0 ? stoneBase : baseIndices[Math.min(2, baseIndices.length - 1)];
  const peakBase =
    snowCover >= 0 ? rockBase : snowBase >= 0 ? snowBase : baseIndices[Math.min(3, baseIndices.length - 1)];

  // Only resource overlays with visible textures participate in surface vein placement.
  const resources = surfaces
    .map((s, i) => (surfaceRole(s) === 'resource' && Object.keys(s.faces).length > 0 ? i : -1))
    .filter((i) => i >= 0);

  for (let z = 0; z < grid.depth; z++)
    for (let x = 0; x < grid.width; x++) {
      const idx = t.cell(x, z);
      const p = t.sample((x + 0.5) * grid.cell, (z + 0.5) * grid.cell)!;
      let baseIdx: number;
      let coverIdx = -1;
      if (p.slope > g.rockSlope) {
        baseIdx = rockBase;
      } else if (p.y < g.water + g.shore) {
        baseIdx = shoreBase;
      } else if (p.y > g.snow) {
        baseIdx = peakBase;
        if (snowCover >= 0 && canHostCover(surfaces[baseIdx], surfaces[snowCover])) coverIdx = snowCover;
      } else {
        baseIdx = lowBase;
        if (grassCover >= 0 && canHostCover(surfaces[baseIdx], surfaces[grassCover])) coverIdx = grassCover;
      }
      t.materials[idx] = baseIdx;
      if (coverIdx >= 0) t.covers[idx] = coverIdx + 1;

      if (resources.length && g.resourceDensity > 0 && coverIdx < 0) {
        const baseSurf = surfaces[baseIdx];
        const eligible = resources.filter((ri) => canHostResource(baseSurf, surfaces[ri]));
        if (eligible.length) {
          const cluster = (noise(x / 6, z / 6, g.seed + 701) + 1) * 0.5;
          const threshold = 1 - g.resourceDensity * 0.65;
          if (cluster > threshold) {
            const pickNoise = (noise(x / 11, z / 11, g.seed + 911) + 1) * 0.5;
            const pick = eligible[Math.min(eligible.length - 1, Math.floor(pickNoise * eligible.length))];
            t.resources[idx] = pick + 1;
          }
        }
      }
    }
  return t;
}
