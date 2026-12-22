/**
 * Navigation tile builder over the shared world geometry.
 *
 * Each tile is sampled on a NAV_CELL grid. For every column we collect vertical
 * boundary candidates (terrain surface + structural solids via downward ray
 * sweep), turn consecutive boundaries into spans, validate each floor with the
 * shared physical `support()` helper (slope-agnostic), measure horizontal
 * clearance with 8 rays plus terrain cliff probes, and pack everything into the
 * typed-array `NavTile` representation.
 *
 * Terrain-only zones (solidRevision === 0) never touch the structural raycaster,
 * keeping a 32×32 tile to one `Terrain.sample` + one `support` per column.
 */
import type { SceneData } from '../scene';
import { surfaces, support, type Surfaces } from '../surfaces';
import type { Terrain } from '../terrain';
import type { Zone } from '../world';
import {
  CLEARANCE_LIMIT,
  CLEARANCE_QUANTUM,
  MAX_COLUMN_SPANS,
  NAV_CELL,
  NAV_TILE,
  TILE_COLUMNS,
  type NavTile,
} from './tile';

export type NavGeometrySource = { zone: Zone; scene: SceneData };

const COLUMNS = TILE_COLUMNS * TILE_COLUMNS;
const MAX_CANDIDATES = 32; // 24 structural sweep hits + 1 terrain, with slack
const STRUCTURAL_SWEEP_START = 32; // above the tile's tallest terrain vertex
const STRUCTURAL_SWEEP_DEPTH = 512;
const STRUCTURAL_SWEEP_HITS = 24;
const PROBE_OFFSET = 0.22; // structural slope probe ray offset
const PROBE_FLAT = 0.02; // deltas at or below this count as slope 0
const MIN_SPAN_HEIGHT = 0.05;
const MIN_CLEARANCE = 0.05;

/** Per-column candidate scratch (reused; buildNavTile is synchronous). */
const candY = new Float64Array(MAX_CANDIDATES);
const candSlope = new Float64Array(MAX_CANDIDATES);

/** Per-column span scratch: counts are capped, so the total is bounded. */
const scratchFloor = new Float64Array(COLUMNS * MAX_COLUMN_SPANS);
const scratchCeiling = new Float64Array(COLUMNS * MAX_COLUMN_SPANS);
const scratchClearance = new Uint8Array(COLUMNS * MAX_COLUMN_SPANS);
const scratchSlope = new Uint8Array(COLUMNS * MAX_COLUMN_SPANS);

/** Reused ray endpoints — `Surfaces.hit` copies them, nothing retains them. */
const from = { x: 0, y: 0, z: 0 };
const probe = { x: 0, y: 0, z: 0 };
const down = { x: 0, y: -1, z: 0 };
const RAY_DIRS: { x: number; y: number; z: number }[] = [];
for (let d = 0; d < 8; d++) {
  const a = (d * Math.PI) / 4;
  RAY_DIRS.push({ x: Math.cos(a), y: 0, z: Math.sin(a) });
}
const CLIFF_FRACTIONS = [0.25, 0.5, 0.75, 1];

export function tileCoordAt(x: number, z: number): { tx: number; tz: number } {
  return { tx: Math.floor(x / NAV_TILE), tz: Math.floor(z / NAV_TILE) };
}

export function tileBounds(
  tx: number,
  tz: number,
): {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
} {
  const minX = tx * NAV_TILE;
  const minZ = tz * NAV_TILE;
  return { minX, minZ, maxX: minX + NAV_TILE, maxZ: minZ + NAV_TILE };
}

/** Highest terrain vertex under this tile (interior zones without terrain use 64). */
function maxTerrainY(terrain: Terrain, minX: number, minZ: number): number {
  if (terrain.grid.empty) return 64;
  const s = terrain.grid.cell;
  const stride = terrain.grid.width + 1;
  const x0 = Math.max(0, Math.floor(minX / s));
  const x1 = Math.min(terrain.grid.width, Math.ceil((minX + NAV_TILE) / s));
  const z0 = Math.max(0, Math.floor(minZ / s));
  const z1 = Math.min(terrain.grid.depth, Math.ceil((minZ + NAV_TILE) / s));
  let max = -Infinity;
  for (let z = z0; z <= z1; z++)
    for (let x = x0; x <= x1; x++) {
      const h = terrain.heights[z * stride + x];
      if (h > max) max = h;
    }
  return Number.isFinite(max) ? max : 0;
}

/**
 * Collect vertical boundary candidates for one column into candY/candSlope.
 * Terrain contributes its surface (slope from the heightfield); structural
 * solids contribute one candidate per downward-ray hit, with slope derived from
 * four offset probe rays. Candidates are sorted ascending and deduplicated
 * within 0.05. Returns the candidate count.
 */
function collectCandidates(
  terrain: Terrain,
  srf: Surfaces | undefined,
  startY: number,
  cx: number,
  cz: number,
): number {
  let n = 0;
  const land = terrain.sample(cx, cz);
  if (land) {
    candY[0] = land.y;
    candSlope[0] = land.slope;
    n = 1;
  }
  if (srf) {
    from.x = cx;
    from.z = cz;
    from.y = startY;
    for (let i = 0; i < STRUCTURAL_SWEEP_HITS; i++) {
      const hit = srf.hit(from, down, STRUCTURAL_SWEEP_DEPTH);
      if (!hit) break;
      const y = hit.y;
      let dup = false;
      for (let c = 0; c < n; c++)
        if (Math.abs(y - candY[c]) < 0.05) {
          dup = true;
          break;
        }
      if (!dup) {
        candY[n] = y;
        candSlope[n] = structuralSlope(srf, cx, cz, y);
        n++;
      }
      from.y = y - 0.02;
    }
  }
  // Insertion sort ascending by y (n is small).
  for (let i = 1; i < n; i++) {
    const y = candY[i],
      s = candSlope[i];
    let j = i - 1;
    while (j >= 0 && candY[j] > y) {
      candY[j + 1] = candY[j];
      candSlope[j + 1] = candSlope[j];
      j--;
    }
    candY[j + 1] = y;
    candSlope[j + 1] = s;
  }
  // Dedup within 0.05, keeping the lower boundary of each cluster.
  let m = 0;
  for (let i = 0; i < n; i++) {
    if (m > 0 && candY[i] - candY[m - 1] < 0.05) continue;
    candY[m] = candY[i];
    candSlope[m] = candSlope[i];
    m++;
  }
  return m;
}

/** Slope of a structural surface at (cx, cz, y) via four offset probe rays. */
function structuralSlope(srf: Surfaces, cx: number, cz: number, y: number): number {
  let maxDelta = 0;
  for (let d = 0; d < 4; d++) {
    const dx = d === 0 ? PROBE_OFFSET : d === 1 ? -PROBE_OFFSET : 0;
    const dz = d === 2 ? PROBE_OFFSET : d === 3 ? -PROBE_OFFSET : 0;
    probe.x = cx + dx;
    probe.y = y + 0.05;
    probe.z = cz + dz;
    // minY filters to upward-facing surfaces so a probe that starts under an
    // inclined top face cannot report the slab's bottom face as the slope.
    const hit = srf.hit(probe, down, 0.6, 0.05);
    if (!hit) continue;
    const delta = Math.abs(hit.y - y);
    if (delta > maxDelta) maxDelta = delta;
  }
  if (maxDelta <= PROBE_FLAT) return 0;
  return Math.min(90, (Math.atan(maxDelta / PROBE_OFFSET) * 180) / Math.PI);
}

/**
 * Horizontal clearance (metres) for a span whose floor is at `floorY`, probed
 * at eye height `eyeY` with 8 horizontal rays plus terrain cliff samples.
 * Cliff sampling only runs when the heightfield can actually block: a cheap
 * vertex scan around the column gates the 32 `Terrain.sample` calls away on
 * open ground.
 */
function measureClearance(
  srf: Surfaces | undefined,
  terrain: Terrain,
  cx: number,
  cz: number,
  eyeY: number,
): number {
  let best = CLEARANCE_LIMIT;
  const cliffGate =
    !terrain.grid.empty &&
    terrainMaxNear(terrain, cx, cz, CLEARANCE_LIMIT + 2 * terrain.grid.cell) > eyeY + 0.1;
  for (let d = 0; d < 8; d++) {
    const dir = RAY_DIRS[d];
    from.x = cx;
    from.y = eyeY;
    from.z = cz;
    let dist = CLEARANCE_LIMIT;
    if (srf) {
      const hit = srf.hit(from, dir, CLEARANCE_LIMIT);
      if (hit) {
        const h = Math.hypot(hit.x - cx, hit.z - cz);
        if (h < dist) dist = h;
      }
    }
    // Terrain is not part of Surfaces: probe for blocking cliffs along the ray.
    if (cliffGate)
      for (const f of CLIFF_FRACTIONS) {
        const t = f * dist;
        const land = terrain.sample(cx + dir.x * t, cz + dir.z * t);
        if (land && land.y > eyeY + 0.1) {
          if (t < dist) dist = t;
          break;
        }
      }
    if (dist < best) best = dist;
    if (best < MIN_CLEARANCE) break;
  }
  return best;
}

/** Max heightfield vertex within `radius` of (cx, cz) — conservative cliff gate. */
function terrainMaxNear(terrain: Terrain, cx: number, cz: number, radius: number): number {
  const s = terrain.grid.cell;
  const stride = terrain.grid.width + 1;
  const x0 = Math.max(0, Math.floor((cx - radius) / s));
  const x1 = Math.min(terrain.grid.width, Math.ceil((cx + radius) / s));
  const z0 = Math.max(0, Math.floor((cz - radius) / s));
  const z1 = Math.min(terrain.grid.depth, Math.ceil((cz + radius) / s));
  let max = -Infinity;
  for (let z = z0; z <= z1; z++)
    for (let x = x0; x <= x1; x++) {
      const h = terrain.heights[z * stride + x];
      if (h > max) max = h;
    }
  return Number.isFinite(max) ? max : -Infinity;
}

function quantizeClearance(clearance: number): number {
  return clearance >= CLEARANCE_LIMIT ? 255 : Math.min(255, Math.round(clearance / CLEARANCE_QUANTUM));
}

export function buildNavTile(source: NavGeometrySource, tx: number, tz: number): NavTile {
  const { zone, scene } = source;
  const terrain = zone.terrain;
  const originX = tx * NAV_TILE;
  const originZ = tz * NAV_TILE;
  const structural = scene.solidRevision > 0;
  const srf = structural ? surfaces(scene) : undefined;
  const startY = Math.min(
    512,
    Math.max(8, maxTerrainY(terrain, originX, originZ) + STRUCTURAL_SWEEP_START),
  );
  const counts = new Uint8Array(COLUMNS);

  for (let col = 0; col < COLUMNS; col++) {
    const cx = originX + ((col % TILE_COLUMNS) + 0.5) * NAV_CELL;
    const cz = originZ + (Math.floor(col / TILE_COLUMNS) + 0.5) * NAV_CELL;
    const n = collectCandidates(terrain, srf, startY, cx, cz);
    let m = 0;
    // Candidates ascend, so stored spans ascend too; stopping at the cap keeps
    // the lowest MAX_COLUMN_SPANS floors (bridge decks etc.).
    for (let k = 0; k < n && m < MAX_COLUMN_SPANS; k++) {
      const floor = candY[k];
      const ceiling = k + 1 < n ? candY[k + 1] : floor + 64;
      if (ceiling - floor < MIN_SPAN_HEIGHT) continue;
      // Standability check against the shared physical helper. Slope 90 keeps
      // validation slope-agnostic; we store slope and let profiles filter.
      probe.x = cx;
      probe.y = floor + 0.05;
      probe.z = cz;
      const sup = support(zone, scene, probe, 90);
      if (sup === undefined || Math.abs(sup - floor) > 0.15) continue;
      const eyeY = floor + Math.min(0.45, (ceiling - floor) * 0.4);
      const slot = col * MAX_COLUMN_SPANS + m;
      scratchFloor[slot] = floor;
      scratchCeiling[slot] = ceiling;
      scratchClearance[slot] = quantizeClearance(measureClearance(srf, terrain, cx, cz, eyeY));
      const slope = candSlope[k];
      scratchSlope[slot] = slope <= 0 ? 0 : slope >= 90 ? 90 : Math.round(slope);
      m++;
    }
    counts[col] = m;
  }

  const offsets = new Uint32Array(COLUMNS + 1);
  let total = 0;
  for (let c = 0; c < COLUMNS; c++) {
    offsets[c] = total;
    total += counts[c];
  }
  offsets[COLUMNS] = total;

  const floors = new Float32Array(total);
  const ceilings = new Float32Array(total);
  const clearance = new Uint8Array(total);
  const slopes = new Uint8Array(total);
  for (let c = 0; c < COLUMNS; c++) {
    const base = offsets[c];
    const count = counts[c];
    for (let i = 0; i < count; i++) {
      const slot = c * MAX_COLUMN_SPANS + i;
      floors[base + i] = scratchFloor[slot];
      ceilings[base + i] = scratchCeiling[slot];
      clearance[base + i] = scratchClearance[slot];
      slopes[base + i] = scratchSlope[slot];
    }
  }

  return {
    tx,
    tz,
    originX,
    originZ,
    spans: total,
    floors,
    ceilings,
    clearance,
    slopes,
    counts,
    offsets,
  };
}
