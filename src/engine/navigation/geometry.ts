/**
 * Navigation tile builder over the shared world geometry.
 *
 * Each tile is sampled on a NAV_CELL grid. For every column we collect vertical
 * boundary candidates (terrain surface + structural solids via downward ray
 * sweep), turn consecutive boundaries into spans, validate each floor with the
 * shared physical `support()` semantics (slope-agnostic), measure horizontal
 * clearance with 8 rays plus terrain cliff probes, and pack everything into the
 * typed-array `NavTile` representation.
 *
 * The generation core is parameterized by RAW DATA (`RawGeometrySource`): a
 * terrain height slice (with hole mask) plus eventually a flat triangle soup of
 * the structural faces. The in-process draft/buildNavTile path is a thin
 * adapter that snapshots the same raw view from `{ zone, scene }` per tile
 * begin; the navigation worker runs the exact same core off-thread against
 * transferred snapshots.
 *
 * Terrain-only zones (solidRevision === 0) never touch the structural
 * raycaster, keeping a 32×32 tile to one terrain sample + one support probe per
 * column.
 */
import { BufferGeometry, Float32BufferAttribute, type Box3, type Vector3 } from 'three';
import type { SceneData } from '../scene';
import { surfaces, Surfaces } from '../surfaces';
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
import { extractTerrainSlice, type TerrainDiagonal } from './worker-protocol';

export type NavGeometrySource = { zone: Zone; scene: SceneData };

/**
 * Raw terrain window consumed by the generation core.
 *
 * `heights` is the vertex slice with stride `(width + 1)` (width/depth are the
 * SLICE grid dimensions in terrain cells). `originX/originZ` locate the slice
 * origin in GLOBAL terrain cell indices: terrain diagonal selection (`flip`)
 * and `sample` clamping use the global indices so the slice reproduces the
 * global `Terrain` exactly. `gridWidth/gridDepth/gridEmpty` describe the full
 * grid for `inside` bounds and vertex scans. `holes` is the per-cell HOLE mask
 * (length width * depth) reproducing `Terrain.sample` material checks.
 */
export type RawTerrainSource = {
  heights: Float32Array;
  width: number;
  depth: number;
  cell: number;
  /** Global vertex-column/row of heights[0] (slice origin), in cells. */
  originX: number;
  originZ: number;
  water: number;
  holes?: Uint8Array;
  diagonal?: TerrainDiagonal;
  gridWidth?: number;
  gridDepth?: number;
  gridEmpty?: boolean;
};

/**
 * Raw geometry source for one tile.
 * - `faces`: flat triangle soup (x,y,z per vertex) of the structural faces;
 *   `undefined` = terrain-only (solidRevision === 0 equivalent).
 * - `surfaces`: optional prebuilt `Surfaces` for `faces` (the in-process
 *   adapter passes the cached `surfaces(scene)`; the worker builds one per
 *   snapshot). When omitted and `faces` is present, the core lazily builds and
 *   caches a `Surfaces` per faces array.
 */
export type RawGeometrySource = {
  terrain: RawTerrainSource;
  faces: Float32Array | undefined;
  surfaces?: Surfaces;
};

const COLUMNS = TILE_COLUMNS * TILE_COLUMNS;
const MAX_CANDIDATES = 40; // 32 structural sweep hits + 1 terrain, with slack
const STRUCTURAL_SWEEP_DEPTH = 512;
const STRUCTURAL_SWEEP_HITS = 32;
const PROBE_OFFSET = 0.22; // structural slope probe ray offset
const PROBE_FLAT = 0.02; // deltas at or below this count as slope 0
const MIN_SPAN_HEIGHT = 0.05;
const MIN_CLEARANCE = 0.05;

/**
 * Per-column candidate scratch. Only used transiently inside a single
 * `stepNavTile` column; never holds cross-step state, so drafts cannot clobber
 * each other via module scratch.
 */
const candY = new Float64Array(MAX_CANDIDATES);
const candSlope = new Float64Array(MAX_CANDIDATES);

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

/**
 * Per-span band scratch. Transient within one `measureClearanceBands` call
 * (one span); no draft state lives here.
 */
const bandEye = new Float64Array(CLEARANCE_BANDS);
const bandBest = new Float64Array(CLEARANCE_BANDS);
const bandActive = new Uint8Array(CLEARANCE_BANDS);
const bandDone = new Uint8Array(CLEARANCE_BANDS);
const bandCliff = new Uint8Array(CLEARANCE_BANDS);
const bandStruct = new Uint8Array(CLEARANCE_BANDS);

// --- raw terrain view (normalized once per tile begin) ---

type RawTerrainView = {
  heights: Float32Array;
  width: number;
  depth: number;
  cell: number;
  originX: number;
  originZ: number;
  water: number;
  holes: Uint8Array | undefined;
  diagonal: TerrainDiagonal;
  gridWidth: number;
  gridDepth: number;
  gridEmpty: boolean;
};

type RawGeometryContext = {
  terrain: RawTerrainView;
  structural: boolean;
  srf: Surfaces | undefined;
};

/** Reusable sample result: all callers read y/slope immediately. */
const sampleOut = { y: 0, slope: 0 };

/**
 * Incremental tile-generation draft. Owns all cross-step state: per-column
 * span data for columns `[0, nextColumn)`, per-tile masks and bounds, and the
 * sweep start height. Multiple drafts (and synchronous `buildNavTile` calls)
 * can interleave freely: module-level scratch is only used transiently inside
 * one column and never holds draft state.
 */
export type NavTileDraft = {
  tx: number;
  tz: number;
  /** Completed-column cursor: columns [0, nextColumn) hold span data. */
  nextColumn: number;

  // --- Internal draft-owned state (do not read or mutate externally). ---
  originX: number;
  originZ: number;
  /** Sweep start height from terrain + structural bounds (begin-time). */
  startY: number;
  structural: boolean;
  structuralMax: number;
  /** Raw generation context captured at begin (terrain slice + surfaces). */
  context: RawGeometryContext;
  /**
   * Per-column structural masks built once per tile from the face AABBs:
   * - colFootprint: some face box can intersect a vertical line through the
   *   column (allows skipping the structural downward sweep).
   * - colReachMinY/MaxY: vertical extent of every face box whose horizontal
   *   AABB is within CLEARANCE_LIMIT of the column.
   */
  colFootprint: Uint8Array;
  colReachMinY: Float64Array;
  colReachMaxY: Float64Array;
  /** Face boxes within tile reach (used by the clearance ray-saving test). */
  tileReachBoxes: Box3[];
  // Unpacked per-column span payload (fixed stride per column).
  counts: Uint8Array;
  floors: Float64Array;
  ceilings: Float64Array;
  clearance: Uint8Array;
  slopes: Uint8Array;
};

/** Cache of worker-side Surfaces built from a face soup array. */
const faceSoupCache = new WeakMap<Float32Array, Surfaces>();

/**
 * Build a `Surfaces` structure (triangle faces ready for a lazy BVH) from a
 * flat non-indexed triangle soup (x, y, z per vertex). Does not touch the main
 * `surfaces.ts` cache; the BVH (`tree`) is still built lazily on first query.
 */
export function surfacesFromFaceSoup(faces: Float32Array): Surfaces {
  const srf = new Surfaces();
  if (!faces.length) return srf;
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(faces, 3));
  srf.add(geometry);
  geometry.dispose();
  return srf;
}

function faceSoupSurfaces(faces: Float32Array): Surfaces {
  let srf = faceSoupCache.get(faces);
  if (!srf) {
    srf = surfacesFromFaceSoup(faces);
    faceSoupCache.set(faces, srf);
  }
  return srf;
}

function resolveRawGeometry(source: RawGeometrySource): RawGeometryContext {
  const raw = source.terrain;
  const view: RawTerrainView = {
    heights: raw.heights,
    width: raw.width,
    depth: raw.depth,
    cell: raw.cell,
    originX: raw.originX,
    originZ: raw.originZ,
    water: raw.water,
    holes: raw.holes,
    diagonal: raw.diagonal ?? 'alternating',
    gridWidth: raw.gridWidth ?? raw.originX + raw.width,
    gridDepth: raw.gridDepth ?? raw.originZ + raw.depth,
    gridEmpty: raw.gridEmpty ?? raw.heights.length === 0,
  };
  const structural = source.faces !== undefined || source.surfaces !== undefined;
  const srf =
    source.surfaces ?? (source.faces !== undefined ? faceSoupSurfaces(source.faces) : undefined);
  return { terrain: view, structural, srf };
}

/**
 * Raw equivalent of `Terrain.sample` (only y/slope are consumed by the
 * pipeline): identical grid mapping, global-index alternating diagonal, hole
 * material check and slope formula.
 */
function sampleRaw(t: RawTerrainView, x: number, z: number): { y: number; slope: number } | undefined {
  if (t.gridEmpty) return undefined;
  const s = t.cell;
  if (x < 0 || z < 0 || x > t.gridWidth * s || z > t.gridDepth * s) return undefined;
  let i = Math.floor(x / s);
  if (i > t.gridWidth - 1) i = t.gridWidth - 1;
  let j = Math.floor(z / s);
  if (j > t.gridDepth - 1) j = t.gridDepth - 1;
  const li = i - t.originX;
  const lj = j - t.originZ;
  if (t.holes && t.holes[lj * t.width + li] === 1) return undefined;
  const stride = t.width + 1;
  const k = lj * stride + li;
  const h = t.heights;
  const a = h[k];
  const b = h[k + 1];
  const c = h[k + stride];
  const d = h[k + stride + 1];
  const u = x / s - i;
  const v = z / s - j;
  let dx = b - a;
  let dz = c - a;
  let base = a;
  const flip = t.diagonal === 'backward' || (t.diagonal === 'alternating' && ((i + j) & 1) === 1);
  if (flip) {
    if (v > u) dx = d - c;
    else dz = d - b;
  } else if (u + v > 1) {
    dx = d - c;
    dz = d - b;
    base = b + c - d;
  }
  const len = Math.hypot(dx, s, dz);
  sampleOut.y = base + dx * u + dz * v;
  sampleOut.slope = (Math.acos(s / len) * 180) / Math.PI;
  return sampleOut;
}

/** Highest terrain vertex under this tile (interior zones without terrain use 64). */
function maxTerrainYView(t: RawTerrainView, minX: number, minZ: number): number {
  if (t.gridEmpty) return 64;
  const s = t.cell;
  const stride = t.width + 1;
  const x0 = Math.max(0, Math.floor(minX / s));
  const x1 = Math.min(t.gridWidth, Math.ceil((minX + NAV_TILE) / s));
  const z0 = Math.max(0, Math.floor(minZ / s));
  const z1 = Math.min(t.gridDepth, Math.ceil((minZ + NAV_TILE) / s));
  let max = -Infinity;
  for (let z = z0; z <= z1; z++)
    for (let x = x0; x <= x1; x++) {
      const h = t.heights[(z - t.originZ) * stride + (x - t.originX)];
      if (h > max) max = h;
    }
  return Number.isFinite(max) ? max : 0;
}

/** Max heightfield vertex within `radius` of (cx, cz) — conservative cliff gate. */
function maxTerrainNearView(t: RawTerrainView, cx: number, cz: number, radius: number): number {
  const s = t.cell;
  const stride = t.width + 1;
  const x0 = Math.max(0, Math.floor((cx - radius) / s));
  const x1 = Math.min(t.gridWidth, Math.ceil((cx + radius) / s));
  const z0 = Math.max(0, Math.floor((cz - radius) / s));
  const z1 = Math.min(t.gridDepth, Math.ceil((cz + radius) / s));
  let max = -Infinity;
  for (let z = z0; z <= z1; z++)
    for (let x = x0; x <= x1; x++) {
      const h = t.heights[(z - t.originZ) * stride + (x - t.originX)];
      if (h > max) max = h;
    }
  return Number.isFinite(max) ? max : -Infinity;
}

/**
 * Raw equivalent of `support(zone, scene, p, slope)`: terrain sample + surfaces
 * downward floor hit with slope filter + water clamp.
 */
function supportRaw(
  t: RawTerrainView,
  srf: Surfaces | undefined,
  p: { x: number; y: number; z: number },
  slope: number,
): number | undefined {
  const land = sampleRaw(t, p.x, p.z);
  const landY = land ? land.y : undefined;
  const landSlope = land ? land.slope : undefined;
  const floor = srf
    ? srf.hit(
        { x: p.x, y: p.y + 0.36, z: p.z },
        { x: 0, y: -1, z: 0 },
        Infinity,
        Math.cos((slope * Math.PI) / 180),
      )
    : undefined;
  const waterY = t.water - 0.65;
  const y = landY !== undefined ? Math.max(landY, waterY) : undefined;
  if (floor && (y === undefined || floor.y >= y)) return floor.y;
  if (landY !== undefined && (landSlope! <= slope || landY <= waterY)) return y;
  return undefined;
}

function prepareColumnMasks(draft: NavTileDraft, srf: Surfaces): void {
  const { colFootprint, colReachMinY, colReachMaxY, tileReachBoxes } = draft;
  const originX = draft.originX;
  const originZ = draft.originZ;
  colFootprint.fill(0);
  colReachMinY.fill(Infinity);
  colReachMaxY.fill(-Infinity);
  tileReachBoxes.length = 0;
  const reach = CLEARANCE_LIMIT;
  // Bounded query: only faces whose box overlaps the tile expanded by the
  // clearance reach can affect any column mask (same filter as the old scan).
  const count = srf.collectFaceBoxes(
    originX - reach,
    originZ - reach,
    originX + NAV_TILE + reach,
    originZ + NAV_TILE + reach,
    tileReachBoxes,
  );
  if (!count) return;
  const eps = 1e-6;
  for (let f = 0; f < count; f++) {
    const box = tileReachBoxes[f];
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

/**
 * Collect vertical boundary candidates for one column into candY/candSlope.
 * Terrain contributes its surface (slope from the heightfield); structural
 * solids contribute one candidate per downward-ray hit, with slope derived from
 * four offset probe rays. Candidates are sorted ascending and deduplicated
 * within 0.05. Returns the candidate count.
 */
function collectCandidates(
  terrain: RawTerrainView,
  srf: Surfaces | undefined,
  startY: number,
  cx: number,
  cz: number,
  sweep: boolean,
): number {
  let n = 0;
  const land = sampleRaw(terrain, cx, cz);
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
function segmentBlocked(
  cx: number,
  cz: number,
  ex: number,
  ez: number,
  eyeY: number,
  boxes: Box3[],
): boolean {
  const dx = ex - cx;
  const dz = ez - cz;
  const zeroX = Math.abs(dx) < 1e-12;
  const zeroZ = Math.abs(dz) < 1e-12;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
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
  terrain: RawTerrainView,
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
  boxes: Box3[],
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
    const cliff = !terrain.gridEmpty && terrainNearMax > eyeY + 0.1;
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
          const land = sampleRaw(terrain, cx + dir.x * t, cz + dir.z * t);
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
          segmentBlocked(cx, cz, cx + dir.x * testLen, cz + dir.z * testLen, bandEye[b], boxes)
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
          const land = sampleRaw(terrain, cx + dir.x * t, cz + dir.z * t);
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

function quantizeClearance(clearance: number): number {
  return clearance >= CLEARANCE_LIMIT ? 255 : Math.min(255, Math.floor(clearance / CLEARANCE_QUANTUM));
}

/**
 * Begin a raw tile draft: per-tile setup only (terrain/structural max scan,
 * sweep start height, clearance masks and reach boxes from the face AABBs).
 * Column work happens in `stepRawNavTile`.
 */
export function beginRawNavTile(source: RawGeometrySource, tx: number, tz: number): NavTileDraft {
  const context = resolveRawGeometry(source);
  const { terrain, structural, srf } = context;
  const originX = tx * NAV_TILE;
  const originZ = tz * NAV_TILE;
  // Sweep start must clear real structural geometry as well as terrain; the
  // surfaces bounds are already computed while building the face tree.
  const terrainMax = maxTerrainYView(terrain, originX, originZ);
  const structuralMax = srf ? srf.bounds.max.y : -Infinity;
  const startY = Math.min(512, Math.max(8, Math.max(terrainMax, structuralMax) + 4));
  const draft: NavTileDraft = {
    tx,
    tz,
    nextColumn: 0,
    originX,
    originZ,
    startY,
    structural,
    structuralMax,
    context,
    colFootprint: new Uint8Array(COLUMNS),
    colReachMinY: new Float64Array(COLUMNS),
    colReachMaxY: new Float64Array(COLUMNS),
    tileReachBoxes: [],
    counts: new Uint8Array(COLUMNS),
    floors: new Float64Array(COLUMNS * MAX_COLUMN_SPANS),
    ceilings: new Float64Array(COLUMNS * MAX_COLUMN_SPANS),
    clearance: new Uint8Array(COLUMNS * MAX_COLUMN_SPANS * CLEARANCE_BANDS),
    slopes: new Uint8Array(COLUMNS * MAX_COLUMN_SPANS),
  };
  if (srf) prepareColumnMasks(draft, srf);
  return draft;
}

/**
 * Process up to `maxColumns` columns of a draft (candidates, sweep, spans,
 * support validation, clearance bands). Returns the number of columns
 * processed. Never consults the clock; the caller owns budget slicing. Each
 * column's output depends only on its own inputs and the begin-time masks, so
 * the result is independent of how columns are grouped across steps.
 */
function stepDraft(draft: NavTileDraft, maxColumns: number): number {
  if (draft.nextColumn >= COLUMNS) return 0;
  const limit = Number.isFinite(maxColumns)
    ? Math.max(0, Math.floor(maxColumns))
    : COLUMNS - draft.nextColumn;
  if (limit <= 0) return 0;
  const { terrain, srf } = draft.context;
  const originX = draft.originX;
  const originZ = draft.originZ;
  let processed = 0;
  while (processed < limit && draft.nextColumn < COLUMNS) {
    const col = draft.nextColumn;
    const cx = originX + ((col % TILE_COLUMNS) + 0.5) * NAV_CELL;
    const cz = originZ + (Math.floor(col / TILE_COLUMNS) + 0.5) * NAV_CELL;
    const sweep = srf !== undefined && draft.colFootprint[col] !== 0;
    const n = collectCandidates(terrain, srf, draft.startY, cx, cz, sweep);
    const terrainNearMax = terrain.gridEmpty
      ? -Infinity
      : maxTerrainNearView(terrain, cx, cz, CLEARANCE_LIMIT + 2 * terrain.cell);
    let m = 0;
    // Candidates ascend, so stored spans ascend too; stopping at the cap keeps
    // the lowest MAX_COLUMN_SPANS floors (bridge decks etc.).
    for (let k = 0; k < n && m < MAX_COLUMN_SPANS; k++) {
      const floor = candY[k];
      const ceiling = k + 1 < n ? candY[k + 1] : floor + 64;
      if (ceiling - floor < MIN_SPAN_HEIGHT) continue;
      // Standability check against the shared physical helper semantics.
      // Slope 90 keeps validation slope-agnostic; we store slope and let
      // profiles filter.
      probe.x = cx;
      probe.y = floor + 0.05;
      probe.z = cz;
      const sup = supportRaw(terrain, srf, probe, 90);
      if (sup === undefined || Math.abs(sup - floor) > 0.15) continue;
      const slot = col * MAX_COLUMN_SPANS + m;
      draft.floors[slot] = floor;
      draft.ceilings[slot] = ceiling;
      const cbase = slot * CLEARANCE_BANDS;
      measureClearanceBands(
        srf,
        terrain,
        cx,
        cz,
        floor,
        ceiling,
        terrainNearMax,
        draft.colReachMinY[col],
        draft.colReachMaxY[col],
        draft.structuralMax,
        draft.clearance,
        cbase,
        draft.tileReachBoxes,
      );
      const slope = candSlope[k];
      draft.slopes[slot] = slope <= 0 ? 0 : slope >= 90 ? 90 : Math.round(slope);
      m++;
    }
    draft.counts[col] = m;
    draft.nextColumn++;
    processed++;
  }
  return processed;
}

export function stepRawNavTile(draft: NavTileDraft, maxColumns: number): number {
  return stepDraft(draft, maxColumns);
}

/** In-process adapter: extract the raw snapshot (terrain slice + surfaces) for a tile. */
function inProcessRawSource(source: NavGeometrySource, tx: number, tz: number): RawGeometrySource {
  const { zone, scene } = source;
  const slice = extractTerrainSlice(zone, tx, tz);
  const structural = scene.solidRevision > 0;
  return {
    terrain: {
      heights: slice.heights,
      width: slice.heightWidth,
      depth: slice.heightDepth,
      cell: slice.cell,
      originX: slice.originX,
      originZ: slice.originZ,
      water: zone.environment.water,
      holes: slice.holes,
      diagonal: slice.diagonal,
      gridWidth: slice.gridWidth,
      gridDepth: slice.gridDepth,
      gridEmpty: slice.gridEmpty,
    },
    faces: undefined,
    surfaces: structural ? surfaces(scene) : undefined,
  };
}

/**
 * Begin a tile draft: per-tile setup only (terrain/structural max scan, sweep
 * start height, clearance masks and reach boxes from the face AABBs). Column
 * work happens in `stepNavTile`.
 */
export function beginNavTile(source: NavGeometrySource, tx: number, tz: number): NavTileDraft {
  return beginRawNavTile(inProcessRawSource(source, tx, tz), tx, tz);
}

export function stepNavTile(
  draft: NavTileDraft,
  _source: NavGeometrySource,
  maxColumns: number,
): number {
  return stepDraft(draft, maxColumns);
}

export function draftDone(draft: NavTileDraft): boolean {
  return draft.nextColumn >= COLUMNS;
}

/**
 * Pack the final typed-array NavTile. Only valid when `draftDone(draft)`.
 * Packing copies out of the draft, so the draft can be discarded afterwards.
 */
export function finishNavTile(draft: NavTileDraft): NavTile {
  if (!draftDone(draft)) throw new Error('finishNavTile: draft is not complete');
  const { tx, tz, originX, originZ } = draft;
  const counts = draft.counts.slice();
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
      floors[base + i] = draft.floors[slot];
      ceilings[base + i] = draft.ceilings[slot];
      const csrc = slot * CLEARANCE_BANDS;
      const cdst = (base + i) * CLEARANCE_BANDS;
      for (let b = 0; b < CLEARANCE_BANDS; b++) clearance[cdst + b] = draft.clearance[csrc + b];
      slopes[base + i] = draft.slopes[slot];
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

/**
 * Synchronous atomic tile build: thin wrapper over the draft API
 * (begin + step(Infinity) + finish). Byte-identical to the draft path.
 */
export function buildNavTile(source: NavGeometrySource, tx: number, tz: number): NavTile {
  const draft = beginNavTile(source, tx, tz);
  stepNavTile(draft, source, Infinity);
  return finishNavTile(draft);
}

/** Synchronous atomic raw tile build (worker path). */
export function buildRawNavTile(source: RawGeometrySource, tx: number, tz: number): NavTile {
  const draft = beginRawNavTile(source, tx, tz);
  stepDraft(draft, Infinity);
  return finishNavTile(draft);
}
