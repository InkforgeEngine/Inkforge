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
import type { Vector3 } from 'three';
import type { SceneData } from '../scene';
import { surfaces, support, type Surfaces } from '../surfaces';
import type { Terrain } from '../terrain';
import type { Zone } from '../world';
import {
  CLEARANCE_BAND_HEIGHTS,
  CLEARANCE_BANDS,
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
const MAX_CANDIDATES = 40; // 32 structural sweep hits + 1 terrain, with slack
const STRUCTURAL_SWEEP_DEPTH = 512;
const STRUCTURAL_SWEEP_HITS = 32;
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
const scratchClearance = new Uint8Array(COLUMNS * MAX_COLUMN_SPANS * CLEARANCE_BANDS);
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

/** Cross-band reuse: a near-vertical face whose probed top covers a higher band. */
const VERTICAL_FACE_NY = 0.05;
const REUSE_TOP_MARGIN = 0.01;
const INSIDE_STEP = 0.005;
const UP = { x: 0, y: 1, z: 0 };
const normalOut: { normal?: Vector3 } = {};

/** Per-span band scratch (reused; buildNavTile is synchronous). */
const bandEye = new Float64Array(CLEARANCE_BANDS);
const bandBest = new Float64Array(CLEARANCE_BANDS);
const bandActive = new Uint8Array(CLEARANCE_BANDS);
const bandDone = new Uint8Array(CLEARANCE_BANDS);
const bandCliff = new Uint8Array(CLEARANCE_BANDS);
const bandStruct = new Uint8Array(CLEARANCE_BANDS);

/**
 * Per-column structural masks built once per tile from the face AABBs:
 * - colFootprint: some face box can intersect a vertical line through the column
 *   (allows skipping the structural downward sweep).
 * - colReachMinY/MaxY: vertical extent of every face box whose horizontal AABB
 *   is within CLEARANCE_LIMIT of the column (allows early-out when a probe
 *   height lies outside that extent, where no horizontal ray can hit anything).
 */
type SurfaceFace = {
  box: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
};
type SurfaceBox = SurfaceFace['box'];
const colFootprint = new Uint8Array(COLUMNS);
const colReachMinY = new Float64Array(COLUMNS);
const colReachMaxY = new Float64Array(COLUMNS);
const tileReachBoxes: SurfaceBox[] = [];
function prepareColumnMasks(srf: Surfaces, originX: number, originZ: number): void {
  colFootprint.fill(0);
  colReachMinY.fill(Infinity);
  colReachMaxY.fill(-Infinity);
  tileReachBoxes.length = 0;
  const faces = (srf as unknown as { faces: SurfaceFace[] }).faces;
  if (!faces?.length) return;
  const tileMaxX = originX + NAV_TILE;
  const tileMaxZ = originZ + NAV_TILE;
  const reach = CLEARANCE_LIMIT;
  const eps = 1e-6;
  for (let f = 0; f < faces.length; f++) {
    const box = faces[f].box;
    if (
      box.max.x < originX - reach ||
      box.min.x > tileMaxX + reach ||
      box.max.z < originZ - reach ||
      box.min.z > tileMaxZ + reach
    )
      continue;
    tileReachBoxes.push(box);
    // Cell-overlap ranges are conservative (never skip a column the box reaches).
    let x0 = Math.floor((box.min.x - eps - originX) / NAV_CELL);
    let x1 = Math.floor((box.max.x + eps - originX) / NAV_CELL);
    let z0 = Math.floor((box.min.z - eps - originZ) / NAV_CELL);
    let z1 = Math.floor((box.max.z + eps - originZ) / NAV_CELL);
    if (x1 >= 0 && x0 < TILE_COLUMNS && z1 >= 0 && z0 < TILE_COLUMNS) {
      if (x0 < 0) x0 = 0;
      if (x1 >= TILE_COLUMNS) x1 = TILE_COLUMNS - 1;
      if (z0 < 0) z0 = 0;
      if (z1 >= TILE_COLUMNS) z1 = TILE_COLUMNS - 1;
      for (let z = z0; z <= z1; z++) {
        const row = z * TILE_COLUMNS;
        for (let x = x0; x <= x1; x++) colFootprint[row + x] = 1;
      }
    }
    x0 = Math.floor((box.min.x - reach - eps - originX) / NAV_CELL);
    x1 = Math.floor((box.max.x + reach + eps - originX) / NAV_CELL);
    z0 = Math.floor((box.min.z - reach - eps - originZ) / NAV_CELL);
    z1 = Math.floor((box.max.z + reach + eps - originZ) / NAV_CELL);
    if (x1 < 0 || x0 >= TILE_COLUMNS || z1 < 0 || z0 >= TILE_COLUMNS) continue;
    if (x0 < 0) x0 = 0;
    if (x1 >= TILE_COLUMNS) x1 = TILE_COLUMNS - 1;
    if (z0 < 0) z0 = 0;
    if (z1 >= TILE_COLUMNS) z1 = TILE_COLUMNS - 1;
    const minY = box.min.y;
    const maxY = box.max.y;
    for (let z = z0; z <= z1; z++) {
      const row = z * TILE_COLUMNS;
      for (let x = x0; x <= x1; x++) {
        const c = row + x;
        if (minY < colReachMinY[c]) colReachMinY[c] = minY;
        if (maxY > colReachMaxY[c]) colReachMaxY[c] = maxY;
      }
    }
  }
}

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
  sweep: boolean,
): number {
  let n = 0;
  const land = terrain.sample(cx, cz);
  if (land) {
    candY[0] = land.y;
    candSlope[0] = land.slope;
    n = 1;
  }
  if (srf && sweep) {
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
 * Conservative AABB test: does any face box within the tile reach contain a
 * point of the horizontal segment (cx,cz)->(ex,ez) at height `eyeY`? Used to
 * prove no closer obstacle can be hit before reusing a band-0 face distance;
 * false positives only cost a band ray.
 */
function segmentBlocked(cx: number, cz: number, ex: number, ez: number, eyeY: number): boolean {
  const dx = ex - cx;
  const dz = ez - cz;
  const zeroX = Math.abs(dx) < 1e-12;
  const zeroZ = Math.abs(dz) < 1e-12;
  for (let i = 0; i < tileReachBoxes.length; i++) {
    const b = tileReachBoxes[i];
    if (b.min.y > eyeY || b.max.y < eyeY) continue;
    let tmin = 0;
    let tmax = 1;
    if (zeroX) {
      if (cx < b.min.x || cx > b.max.x) continue;
    } else {
      let t1 = (b.min.x - cx) / dx;
      let t2 = (b.max.x - cx) / dx;
      if (t1 > t2) {
        const t = t1;
        t1 = t2;
        t2 = t;
      }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) continue;
    }
    if (zeroZ) {
      if (cz < b.min.z || cz > b.max.z) continue;
    } else {
      let t1 = (b.min.z - cz) / dz;
      let t2 = (b.max.z - cz) / dz;
      if (t1 > t2) {
        const t = t1;
        t1 = t2;
        t2 = t;
      }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) continue;
    }
    return true;
  }
  return false;
}

/**
 * Horizontal clearance (metres, quantized bytes) for all probe bands of one
 * span. Each band casts the same 8 horizontal rays plus terrain cliff probes,
 * with two conservative ray-saving shortcuts:
 * - Column early-out: if the probe height lies outside the vertical extent of
 *   every structural face within CLEARANCE_LIMIT of the column (and terrain
 *   cliffs cannot block at that height), no obstacle can be hit -> 255.
 * - Cross-band reuse: if a band-0 ray hits a near-vertical face, one upward
 *   probe from just inside that face locates its top; if the top clears a
 *   higher band's probe height, that direction's distance at the higher band
 *   is derived from the same face plane (bounded by band-0 distance). When the
 *   top cannot be determined, the band ray is cast as before.
 */
function measureClearanceBands(
  srf: Surfaces | undefined,
  terrain: Terrain,
  cx: number,
  cz: number,
  floor: number,
  ceiling: number,
  terrainNearMax: number,
  structMinY: number,
  structMaxY: number,
  structCeil: number,
  out: Uint8Array,
  outBase: number,
): void {
  let anyActive = false;
  for (let b = 0; b < CLEARANCE_BANDS; b++) {
    const eyeY = floor + CLEARANCE_BAND_HEIGHTS[b];
    bandEye[b] = eyeY;
    bandBest[b] = CLEARANCE_LIMIT;
    bandActive[b] = 0;
    bandDone[b] = 1;
    bandCliff[b] = 0;
    bandStruct[b] = 0;
    // A band at or above the span ceiling is not usable airspace; leave it
    // unconstrained (255 sentinel) instead of probing inside the solid.
    if (eyeY >= ceiling) {
      out[outBase + b] = 255;
      continue;
    }
    const cliff = !terrain.grid.empty && terrainNearMax > eyeY + 0.1;
    const struct = !!srf && eyeY >= structMinY - 1e-6 && eyeY <= structMaxY + 1e-6;
    if (!cliff && !struct) {
      out[outBase + b] = 255;
      continue;
    }
    bandActive[b] = 1;
    bandDone[b] = 0;
    bandCliff[b] = cliff ? 1 : 0;
    bandStruct[b] = struct ? 1 : 0;
    anyActive = true;
  }
  if (!anyActive) return;

  for (let d = 0; d < 8; d++) {
    let allDone = true;
    for (let b = 0; b < CLEARANCE_BANDS; b++) {
      if (bandActive[b] && !bandDone[b]) {
        allDone = false;
        break;
      }
    }
    if (allDone) break;
    const dir = RAY_DIRS[d];

    // Band 0 (lowest probe) doubles as the cross-band reference.
    let refHit = false;
    let refDist = 0;
    let refX = 0;
    let refZ = 0;
    let refNx = 0;
    let refNy = 0;
    let refNz = 0;
    if (bandActive[0] && !bandDone[0]) {
      let dist = CLEARANCE_LIMIT;
      if (bandStruct[0]) {
        from.x = cx;
        from.y = bandEye[0];
        from.z = cz;
        const hit = srf!.hit(from, dir, CLEARANCE_LIMIT, -2, false, normalOut);
        if (hit) {
          const h = Math.hypot(hit.x - cx, hit.z - cz);
          if (h < dist) dist = h;
          refHit = true;
          refDist = h;
          refX = hit.x;
          refZ = hit.z;
          const n = normalOut.normal;
          if (n) {
            refNx = n.x;
            refNy = n.y;
            refNz = n.z;
          } else refHit = false;
        }
      }
      if (bandCliff[0]) {
        for (let ci = 0; ci < CLIFF_FRACTIONS.length; ci++) {
          const t = CLIFF_FRACTIONS[ci] * dist;
          const land = terrain.sample(cx + dir.x * t, cz + dir.z * t);
          if (land && land.y > bandEye[0] + 0.1) {
            if (t < dist) dist = t;
            break;
          }
        }
      }
      if (dist < bandBest[0]) bandBest[0] = dist;
      if (bandBest[0] < MIN_CLEARANCE) bandDone[0] = 1;
    }

    // One upward probe locates the top of a near-vertical band-0 hit face.
    let reuseOk = false;
    let reuseTop = -Infinity;
    let dotND = 0;
    if (refHit && Math.abs(refNy) <= VERTICAL_FACE_NY) {
      dotND = refNx * dir.x + refNz * dir.z;
      if (dotND !== 0) {
        let higherNeeded = false;
        for (let b = 1; b < CLEARANCE_BANDS; b++)
          if (bandActive[b] && !bandDone[b]) {
            higherNeeded = true;
            break;
          }
        if (higherNeeded) {
          const stepSign = dotND < 0 ? 1 : -1;
          probe.x = refX + dir.x * stepSign * INSIDE_STEP;
          probe.y = bandEye[0] - 0.002;
          probe.z = refZ + dir.z * stepSign * INSIDE_STEP;
          const upLimit = structCeil - probe.y + 1;
          if (upLimit > 0) {
            const upHit = srf!.hit(probe, UP, upLimit, -2, false, normalOut);
            const un = normalOut.normal;
            // Only an upward-facing top face proves the obstacle continues; a
            // grazing miss that hits an overhead underside must fall back.
            if (upHit && un && un.y > 0.05) {
              reuseTop = upHit.y;
              reuseOk = true;
            }
          }
        }
      }
    }

    // Higher bands: reuse the band-0 face distance when its top covers the
    // probe height, otherwise cast this band's ray.
    for (let b = 1; b < CLEARANCE_BANDS; b++) {
      if (!bandActive[b] || bandDone[b]) continue;
      let dist = CLEARANCE_LIMIT;
      let canReuse = reuseOk && bandStruct[b] && reuseTop >= bandEye[b] + REUSE_TOP_MARGIN;
      if (canReuse) {
        // Verify no face box (and therefore no triangle) lies closer along this
        // direction at the higher probe height; otherwise cast the band ray.
        const testLen = refDist - 1e-4;
        if (
          testLen > 0 &&
          segmentBlocked(cx, cz, cx + dir.x * testLen, cz + dir.z * testLen, bandEye[b])
        )
          canReuse = false;
      }
      if (canReuse) {
        let cand = refDist;
        if (Math.abs(refNy) > 1e-7) {
          const tb = refDist - ((bandEye[b] - bandEye[0]) * refNy) / dotND;
          if (tb < cand) cand = tb;
        }
        if (cand < 0) cand = 0;
        if (cand < dist) dist = cand;
      } else if (bandStruct[b]) {
        from.x = cx;
        from.y = bandEye[b];
        from.z = cz;
        const hit = srf!.hit(from, dir, CLEARANCE_LIMIT);
        if (hit) {
          const h = Math.hypot(hit.x - cx, hit.z - cz);
          if (h < dist) dist = h;
        }
      }
      // Terrain is not part of Surfaces: probe for blocking cliffs along the ray.
      if (bandCliff[b]) {
        for (let ci = 0; ci < CLIFF_FRACTIONS.length; ci++) {
          const t = CLIFF_FRACTIONS[ci] * dist;
          const land = terrain.sample(cx + dir.x * t, cz + dir.z * t);
          if (land && land.y > bandEye[b] + 0.1) {
            if (t < dist) dist = t;
            break;
          }
        }
      }
      if (dist < bandBest[b]) bandBest[b] = dist;
      if (bandBest[b] < MIN_CLEARANCE) bandDone[b] = 1;
    }
  }

  for (let b = 0; b < CLEARANCE_BANDS; b++)
    if (bandActive[b]) out[outBase + b] = quantizeClearance(bandBest[b]);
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
  return clearance >= CLEARANCE_LIMIT ? 255 : Math.min(255, Math.floor(clearance / CLEARANCE_QUANTUM));
}

export function buildNavTile(source: NavGeometrySource, tx: number, tz: number): NavTile {
  const { zone, scene } = source;
  const terrain = zone.terrain;
  const originX = tx * NAV_TILE;
  const originZ = tz * NAV_TILE;
  const structural = scene.solidRevision > 0;
  const srf = structural ? surfaces(scene) : undefined;
  // Sweep start must clear real structural geometry as well as terrain; the
  // surfaces bounds are already computed while building the face tree.
  const terrainMax = maxTerrainY(terrain, originX, originZ);
  const structuralMax = srf ? srf.bounds.max.y : -Infinity;
  const startY = Math.min(512, Math.max(8, Math.max(terrainMax, structuralMax) + 4));
  if (srf) prepareColumnMasks(srf, originX, originZ);
  const counts = new Uint8Array(COLUMNS);

  for (let col = 0; col < COLUMNS; col++) {
    const cx = originX + ((col % TILE_COLUMNS) + 0.5) * NAV_CELL;
    const cz = originZ + (Math.floor(col / TILE_COLUMNS) + 0.5) * NAV_CELL;
    const sweep = srf !== undefined && colFootprint[col] !== 0;
    const n = collectCandidates(terrain, srf, startY, cx, cz, sweep);
    const terrainNearMax = terrain.grid.empty
      ? -Infinity
      : terrainMaxNear(terrain, cx, cz, CLEARANCE_LIMIT + 2 * terrain.grid.cell);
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
      const slot = col * MAX_COLUMN_SPANS + m;
      scratchFloor[slot] = floor;
      scratchCeiling[slot] = ceiling;
      const cbase = slot * CLEARANCE_BANDS;
      measureClearanceBands(
        srf,
        terrain,
        cx,
        cz,
        floor,
        ceiling,
        terrainNearMax,
        colReachMinY[col],
        colReachMaxY[col],
        structuralMax,
        scratchClearance,
        cbase,
      );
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
  const clearance = new Uint8Array(total * CLEARANCE_BANDS);
  const slopes = new Uint8Array(total);
  for (let c = 0; c < COLUMNS; c++) {
    const base = offsets[c];
    const count = counts[c];
    for (let i = 0; i < count; i++) {
      const slot = c * MAX_COLUMN_SPANS + i;
      floors[base + i] = scratchFloor[slot];
      ceilings[base + i] = scratchCeiling[slot];
      const csrc = slot * CLEARANCE_BANDS;
      const cdst = (base + i) * CLEARANCE_BANDS;
      for (let b = 0; b < CLEARANCE_BANDS; b++) clearance[cdst + b] = scratchClearance[csrc + b];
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
