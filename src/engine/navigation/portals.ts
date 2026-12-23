/**
 * Tile-level connectivity and portal-based hierarchical routing.
 *
 * This module is deliberately self-contained (no dependency on query.ts) so the
 * query service can layer it on top of the existing multi-span NavTile grid:
 *
 * - `ConnectivityCache.levels(tile)` clusters every span floor in a tile into
 *   routable vertical levels (tile-global, not per column).
 * - `ConnectivityCache.crossings(a, b, axis)` extracts profile-compatible
 *   portal crossings across the shared edge of two orthogonally adjacent tiles,
 *   mirroring the A* edge compatibility rule in query.ts.
 * - `findTileCorridor(...)` runs A* over (tile, level) nodes to produce a tile
 *   corridor constraining a later detailed local search.
 *
 * All cached data is keyed by tile identity plus a service-supplied geometry /
 * blocker revision. The integrator owns the revision and calls `sync(revision)`
 * (or `invalidate()`) whenever geometry or blockers change.
 */
import type { MovementProfile } from './types';
import {
  MAX_COLUMN_SPANS,
  NAV_TILE,
  TILE_COLUMNS,
  columnX,
  columnZ,
  spanCeiling,
  spanClearanceAtHeight,
  spanCount,
  spanFloor,
  spanSlopeDeg,
  type NavTile,
} from './tile';

/** A routable level inside one tile: spans clustered by vertical proximity. */
export type TileLevel = {
  /** Representative floor (the lowest span floor in the cluster). */
  floor: number;
  minFloor: number;
  maxFloor: number;
  /** Span count in this cluster. */
  spans: number;
};

/** A compatible crossing between levels of two adjacent tiles. */
export type PortalCrossing = {
  axis: 'x' | 'z'; // shared-edge normal axis
  a: { tx: number; tz: number; level: number };
  b: { tx: number; tz: number; level: number };
  /** A representative world crossing sample (for validation and diagnostics). */
  sample: { x: number; y: number; z: number };
};

/** Result of a hierarchical corridor search. */
export type CorridorResult = {
  status: 'found' | 'blocked' | 'budget';
  /** Ordered tile sequence from the start tile to the goal tile (inclusive). */
  corridor: { tx: number; tz: number }[];
  /** For diagnostics: the level route as (tileKey, level) pairs. Empty unless found. */
  levels: { tx: number; tz: number; level: number }[];
};

/** Tile access with budgeted, build-on-demand semantics. */
export type TileAccessor = {
  /** Cached tile or undefined when not built. */
  getTile(tx: number, tz: number): NavTile | undefined;
  /** Attempt a build within the caller's budget. Returns undefined when denied (budget exhausted or disallowed). Must NOT throw. */
  buildTile(tx: number, tz: number): NavTile | undefined;
};

export type ConnectivityCacheOptions = {
  /** Vertical gap above which consecutive span floors split into separate levels (default 1.0). */
  clusterTolerance?: number;
  /** Default corridor expansion cap used when findTileCorridor does not override it (default 4096). */
  maxExpansions?: number;
  /** Optional instrumentation hook: called after a cache miss is recomputed. */
  onCompute?: (kind: 'levels' | 'crossings') => void;
};

export type TileCorridorOptions = {
  /** Expansion cap for the corridor A* (default cache.maxExpansions, itself 4096). */
  maxExpansions?: number;
  /** Tile builds allowed per findTileCorridor call (default 24). */
  maxTileBuilds?: number;
  /** Reserved for future corridor padding; accepted for contract compatibility. */
  corridorPadding?: number;
};

// ---------------------------------------------------------------------------
// Constants and scratch buffers
// ---------------------------------------------------------------------------

const COLUMNS = TILE_COLUMNS * TILE_COLUMNS;
const MAX_TILE_SPANS = COLUMNS * MAX_COLUMN_SPANS;
const DEFAULT_CLUSTER_TOLERANCE = 1.0;
const DEFAULT_MAX_EXPANSIONS = 4096;
const DEFAULT_MAX_TILE_BUILDS = 24;
const LEVEL_CAP = 64; // max routable levels per tile (node key suffix)
const RISE_EPS = 1e-6;
const HEADROOM_SLACK = 0.01; // same slack as the query A* edge rule
const LEVEL_EPS = 1e-9;

// Node key packing: cell = (tz + OFFSET) * WIDTH + (tx + OFFSET); key = cell * 64 + level.
// Supports tile coordinates within roughly +/-1,048,576 tiles while staying a safe integer.
const TILE_CELL_WIDTH = 1 << 21;
const TILE_CELL_OFFSET = 1 << 20;
const MIN_TILE_COORD = -TILE_CELL_OFFSET;
const MAX_TILE_COORD = TILE_CELL_WIDTH - TILE_CELL_OFFSET - 1;

/** Reused scratch for tile-wide floor sorting (synchronous clustering only). */
const floorScratch = new Float64Array(MAX_TILE_SPANS);

// ---------------------------------------------------------------------------
// Tile level clustering
// ---------------------------------------------------------------------------

/**
 * Cluster every span floor in the tile into levels. Spans from different
 * columns at the same elevation land in the same tile-global cluster.
 */
function clusterSpans(tile: NavTile, tolerance: number): TileLevel[] {
  let n = 0;
  for (let col = 0; col < COLUMNS; col++) {
    const count = spanCount(tile, col);
    for (let i = 0; i < count; i++) {
      if (n >= MAX_TILE_SPANS) break;
      floorScratch[n++] = spanFloor(tile, col, i);
    }
  }
  if (n === 0) return [];
  const sorted = floorScratch.subarray(0, n);
  sorted.sort();

  const out: TileLevel[] = [];
  let minFloor = sorted[0];
  let maxFloor = sorted[0];
  let spans = 1;
  let prev = sorted[0];
  for (let i = 1; i < n; i++) {
    const floor = sorted[i];
    if (floor - prev > tolerance) {
      out.push({ floor: minFloor, minFloor, maxFloor, spans });
      minFloor = floor;
      maxFloor = floor;
      spans = 1;
    } else {
      if (floor > maxFloor) maxFloor = floor;
      spans++;
    }
    prev = floor;
  }
  out.push({ floor: minFloor, minFloor, maxFloor, spans });
  return out;
}

/** Index of the level cluster containing `floor`, or -1 when not found. */
function levelIndexForFloor(levels: TileLevel[], floor: number): number {
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    if (floor < level.minFloor) return -1;
    if (floor <= level.maxFloor) return i;
  }
  return -1;
}

function levelIndexAtHeight(levels: TileLevel[], y: number): number {
  // Prefer a level range containing y; otherwise the level range nearest to y.
  let best = -1;
  let bestRange = Infinity;
  let bestFloorDelta = Infinity;
  const limit = Math.min(levels.length, LEVEL_CAP);
  for (let i = 0; i < limit; i++) {
    const level = levels[i];
    let range = 0;
    if (y < level.minFloor) range = level.minFloor - y;
    else if (y > level.maxFloor) range = y - level.maxFloor;
    const floorDelta = Math.abs(level.floor - y);
    if (
      best < 0 ||
      range < bestRange - LEVEL_EPS ||
      (Math.abs(range - bestRange) <= LEVEL_EPS &&
        (floorDelta < bestFloorDelta - LEVEL_EPS ||
          (Math.abs(floorDelta - bestFloorDelta) <= LEVEL_EPS && i < best)))
    ) {
      best = i;
      bestRange = range;
      bestFloorDelta = floorDelta;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Profile validity / portal compatibility (mirrors query.ts A* edge rule)
// ---------------------------------------------------------------------------

/** Profile validity of a single span (same predicate as query.ts spanOk). */
function spanUsable(tile: NavTile, col: number, i: number, profile: MovementProfile): boolean {
  if (spanSlopeDeg(tile, col, i) > profile.maxSlope) return false;
  const floor = spanFloor(tile, col, i);
  const ceiling = spanCeiling(tile, col, i);
  if (ceiling - floor < profile.height) return false;
  if (spanClearanceAtHeight(tile, col, i, profile.height) < profile.radius) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Connectivity cache
// ---------------------------------------------------------------------------

type LevelEntry = { tile: NavTile; revision: number; levels: TileLevel[] };
type CrossingEntry = { a: NavTile; b: NavTile; revision: number; crossings: PortalCrossing[] };

export class ConnectivityCache {
  readonly profile: MovementProfile;
  readonly clusterTolerance: number;
  readonly maxExpansions: number;
  private readonly onCompute?: (kind: 'levels' | 'crossings') => void;
  private _revision = 0;
  private readonly levelEntries = new Map<string, LevelEntry>();
  private readonly crossingEntries = new Map<string, CrossingEntry>();

  constructor(profile: MovementProfile, options?: ConnectivityCacheOptions) {
    this.profile = profile;
    const tol = options?.clusterTolerance;
    this.clusterTolerance =
      tol !== undefined && Number.isFinite(tol) && tol >= 0 ? tol : DEFAULT_CLUSTER_TOLERANCE;
    const maxExp = options?.maxExpansions;
    this.maxExpansions =
      maxExp !== undefined && Number.isFinite(maxExp) && maxExp >= 0
        ? Math.floor(maxExp)
        : DEFAULT_MAX_EXPANSIONS;
    this.onCompute = options?.onCompute;
  }

  /** Geometry/blocker revision the cache is currently synchronised to. */
  get revision(): number {
    return this._revision;
  }

  /** Adopt a new service revision; invalidates all caches when it differs. */
  sync(revision: number): void {
    if (revision === this._revision) return;
    this._revision = revision;
    this.invalidate();
  }

  /** Invalidate all cached levels/crossings (called when geometry or blockers change). */
  invalidate(): void {
    this.levelEntries.clear();
    this.crossingEntries.clear();
  }

  /** Cluster a tile's spans into levels. Cached per (tileKey, revision). */
  levels(tile: NavTile): TileLevel[] {
    if (!tile) return [];
    const key = tile.tx + ',' + tile.tz;
    const hit = this.levelEntries.get(key);
    if (hit && hit.tile === tile && hit.revision === this._revision) return hit.levels;
    const levels = clusterSpans(tile, this.clusterTolerance);
    this.levelEntries.set(key, { tile, revision: this._revision, levels });
    this.onCompute?.('levels');
    return levels;
  }

  /** Compatible crossings between two orthogonally adjacent tiles. */
  crossings(a: NavTile, b: NavTile, axis: 'x' | 'z'): PortalCrossing[] {
    if (!a || !b) return [];
    const key = a.tx + ',' + a.tz + '|' + b.tx + ',' + b.tz + '|' + axis;
    const hit = this.crossingEntries.get(key);
    if (hit && hit.a === a && hit.b === b && hit.revision === this._revision) {
      return hit.crossings;
    }
    const crossings = this.computeCrossings(a, b, axis);
    this.crossingEntries.set(key, { a, b, revision: this._revision, crossings });
    this.onCompute?.('crossings');
    return crossings;
  }

  private computeCrossings(a: NavTile, b: NavTile, axis: 'x' | 'z'): PortalCrossing[] {
    // Validate orthogonal adjacency and resolve which side of A faces B.
    let step: number;
    if (axis === 'x') {
      if (b.tz !== a.tz || Math.abs(b.tx - a.tx) !== 1) return [];
      step = b.tx - a.tx;
    } else if (axis === 'z') {
      if (b.tx !== a.tx || Math.abs(b.tz - a.tz) !== 1) return [];
      step = b.tz - a.tz;
    } else {
      return [];
    }

    const levelsA = this.levels(a);
    const levelsB = this.levels(b);
    if (!levelsA.length || !levelsB.length) return [];

    const profile = this.profile;
    const edgeA = step > 0 ? TILE_COLUMNS - 1 : 0;
    const edgeB = step > 0 ? 0 : TILE_COLUMNS - 1;
    const out: PortalCrossing[] = [];
    const seen = new Set<number>();

    for (let line = 0; line < TILE_COLUMNS; line++) {
      const colA = axis === 'x' ? line * TILE_COLUMNS + edgeA : edgeA * TILE_COLUMNS + line;
      const colB = axis === 'x' ? line * TILE_COLUMNS + edgeB : edgeB * TILE_COLUMNS + line;
      const countA = spanCount(a, colA);
      const countB = spanCount(b, colB);
      if (!countA || !countB) continue;

      let ax: number | undefined;
      let az: number | undefined;
      let bx: number | undefined;
      let bz: number | undefined;

      for (let ia = 0; ia < countA; ia++) {
        if (!spanUsable(a, colA, ia, profile)) continue;
        const floorA = spanFloor(a, colA, ia);
        const ceilingA = spanCeiling(a, colA, ia);
        let levelA = -1;

        for (let ib = 0; ib < countB; ib++) {
          if (!spanUsable(b, colB, ib, profile)) continue;
          const floorB = spanFloor(b, colB, ib);
          const rise = floorB - floorA;
          if (rise > profile.stepUp + RISE_EPS || rise < -profile.stepDown - RISE_EPS) continue;
          const needHead = Math.max(floorA, floorB) + profile.height - HEADROOM_SLACK;
          if (ceilingA < needHead - RISE_EPS) continue;
          if (spanCeiling(b, colB, ib) < needHead - RISE_EPS) continue;

          if (levelA < 0) levelA = levelIndexForFloor(levelsA, floorA);
          const levelB = levelIndexForFloor(levelsB, floorB);
          if (levelA < 0 || levelB < 0) continue;

          const pairKey = levelA * 65536 + levelB;
          if (seen.has(pairKey)) continue;
          seen.add(pairKey);

          if (ax === undefined) {
            ax = columnX(a, colA);
            az = columnZ(a, colA);
            bx = columnX(b, colB);
            bz = columnZ(b, colB);
          }
          out.push({
            axis,
            a: { tx: a.tx, tz: a.tz, level: levelA },
            b: { tx: b.tx, tz: b.tz, level: levelB },
            sample: {
              x: (ax + bx!) * 0.5,
              y: Math.min(floorA, floorB),
              z: (az! + bz!) * 0.5,
            },
          });
        }
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Corridor search over (tile, level) nodes
// ---------------------------------------------------------------------------

type HeapEntry = { k: number; f: number };

/** Binary min-heap ordered by f, then node key for determinism. */
class NodeHeap {
  private data: HeapEntry[] = [];

  get size(): number {
    return this.data.length;
  }

  push(entry: HeapEntry): void {
    const d = this.data;
    let i = d.length;
    d.push(entry);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(entry, d[parent])) break;
      d[i] = d[parent];
      i = parent;
    }
    d[i] = entry;
  }

  pop(): HeapEntry | undefined {
    const d = this.data;
    if (!d.length) return undefined;
    const top = d[0];
    const last = d.pop()!;
    if (!d.length) return top;
    let i = 0;
    const n = d.length;
    while (true) {
      let child = i * 2 + 1;
      if (child >= n) break;
      if (child + 1 < n && this.less(d[child + 1], d[child])) child++;
      if (!this.less(d[child], last)) break;
      d[i] = d[child];
      i = child;
    }
    d[i] = last;
    return top;
  }

  private less(a: HeapEntry, b: HeapEntry): boolean {
    if (a.f !== b.f) return a.f < b.f;
    return a.k < b.k;
  }
}

function cellKey(tx: number, tz: number): number {
  return (tz + TILE_CELL_OFFSET) * TILE_CELL_WIDTH + (tx + TILE_CELL_OFFSET);
}

function inTileRange(tx: number, tz: number): boolean {
  return tx >= MIN_TILE_COORD && tx <= MAX_TILE_COORD && tz >= MIN_TILE_COORD && tz <= MAX_TILE_COORD;
}

function decodeNode(key: number): { cell: number; tx: number; tz: number; level: number } {
  const level = key % LEVEL_CAP;
  const cell = (key - level) / LEVEL_CAP;
  const tx = (cell % TILE_CELL_WIDTH) - TILE_CELL_OFFSET;
  const tz = Math.floor(cell / TILE_CELL_WIDTH) - TILE_CELL_OFFSET;
  return { cell, tx, tz, level };
}

function budgetOption(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * Hierarchical corridor search over (tile, level) nodes.
 *
 * The A* heuristic is the straight-line distance between tile centres in tile
 * units (admissible against the unit-cost orthogonal portal hops). Statuses
 * distinguish provable disconnection ('blocked', all reachable tiles built)
 * from incomplete information ('budget', budget exhausted or a needed tile
 * could not be built).
 */
export function findTileCorridor(
  accessor: TileAccessor,
  cache: ConnectivityCache,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  options?: TileCorridorOptions,
): CorridorResult {
  const maxExpansions = budgetOption(options?.maxExpansions, cache.maxExpansions);
  const maxTileBuilds = budgetOption(options?.maxTileBuilds, DEFAULT_MAX_TILE_BUILDS);
  // corridorPadding is accepted for contract compatibility; the corridor output
  // is fixed to the ordered tiles touched by the level route, so no padding is applied.
  void options?.corridorPadding;

  const startTx = Math.floor(from.x / NAV_TILE);
  const startTz = Math.floor(from.z / NAV_TILE);
  const goalTx = Math.floor(to.x / NAV_TILE);
  const goalTz = Math.floor(to.z / NAV_TILE);

  const localTiles = new Map<number, NavTile | null>();
  let buildsUsed = 0;

  const ensureTile = (tx: number, tz: number): NavTile | undefined => {
    if (!inTileRange(tx, tz)) return undefined;
    const cell = cellKey(tx, tz);
    const cached = localTiles.get(cell);
    if (cached !== undefined) return cached ?? undefined;
    let tile = accessor.getTile(tx, tz);
    if (!tile) {
      if (buildsUsed >= maxTileBuilds) return undefined;
      try {
        tile = accessor.buildTile(tx, tz);
      } catch {
        tile = undefined;
      }
      if (tile) buildsUsed++;
    }
    localTiles.set(cell, tile ?? null);
    return tile;
  };

  const startTile = ensureTile(startTx, startTz);
  if (!startTile) return { status: 'budget', corridor: [], levels: [] };
  const goalTile = ensureTile(goalTx, goalTz);
  if (!goalTile) return { status: 'budget', corridor: [], levels: [] };

  const startLevel = levelIndexAtHeight(cache.levels(startTile), from.y);
  const goalLevel = levelIndexAtHeight(cache.levels(goalTile), to.y);
  if (startLevel < 0 || goalLevel < 0) {
    // The tile is built but has no routable level at all: no path can exist.
    return { status: 'blocked', corridor: [], levels: [] };
  }

  const startCell = cellKey(startTx, startTz);
  const goalCell = cellKey(goalTx, goalTz);
  const startKey = startCell * LEVEL_CAP + startLevel;
  const goalKey = goalCell * LEVEL_CAP + goalLevel;

  if (startKey === goalKey) {
    return {
      status: 'found',
      corridor: [{ tx: startTx, tz: startTz }],
      levels: [{ tx: startTx, tz: startTz, level: startLevel }],
    };
  }

  const heuristic = (tx: number, tz: number): number => Math.hypot(tx - goalTx, tz - goalTz);
  const open = new NodeHeap();
  const bestG = new Map<number, number>();
  const prev = new Map<number, number>();
  const closed = new Set<number>();

  bestG.set(startKey, 0);
  open.push({ k: startKey, f: heuristic(startTx, startTz) });

  let expansions = 0;
  let incomplete = false;
  let hitCap = false;
  let goalReached = false;

  while (open.size > 0) {
    const entry = open.pop()!;
    const key = entry.k;
    if (closed.has(key)) continue;
    if (expansions >= maxExpansions) {
      hitCap = true;
      break;
    }
    closed.add(key);
    expansions++;
    if (key === goalKey) {
      goalReached = true;
      break;
    }

    const { cell, tx, tz, level } = decodeNode(key);
    const tile = localTiles.get(cell);
    if (!tile) continue;
    const curG = bestG.get(key) ?? 0;

    for (let dir = 0; dir < 4; dir++) {
      const ntx = dir === 0 ? tx + 1 : dir === 1 ? tx - 1 : tx;
      const ntz = dir === 2 ? tz + 1 : dir === 3 ? tz - 1 : tz;
      const axis: 'x' | 'z' = dir < 2 ? 'x' : 'z';
      const ntile = ensureTile(ntx, ntz);
      if (!ntile) {
        incomplete = true;
        continue;
      }
      const crossings = cache.crossings(tile, ntile, axis);
      if (!crossings.length) continue;

      const ncell = cellKey(ntx, ntz);
      const ng = curG + 1;
      for (let ci = 0; ci < crossings.length; ci++) {
        const crossing = crossings[ci];
        if (crossing.a.level !== level) continue;
        const nlevel = crossing.b.level;
        if (nlevel < 0 || nlevel >= LEVEL_CAP) continue;
        const nkey = ncell * LEVEL_CAP + nlevel;
        if (closed.has(nkey)) continue;
        const existing = bestG.get(nkey);
        if (existing !== undefined && ng >= existing - 1e-12) continue;
        bestG.set(nkey, ng);
        prev.set(nkey, key);
        open.push({ k: nkey, f: ng + heuristic(ntx, ntz) });
      }
    }
  }

  if (goalReached) {
    const keys: number[] = [];
    let cur = goalKey;
    let guard = 0;
    while (guard++ < 1_000_000) {
      keys.push(cur);
      if (cur === startKey) break;
      const p = prev.get(cur);
      if (p === undefined) break;
      cur = p;
    }
    keys.reverse();
    const levels: { tx: number; tz: number; level: number }[] = [];
    const corridor: { tx: number; tz: number }[] = [];
    for (const k of keys) {
      const dec = decodeNode(k);
      levels.push({ tx: dec.tx, tz: dec.tz, level: dec.level });
      const last = corridor[corridor.length - 1];
      if (!last || last.tx !== dec.tx || last.tz !== dec.tz) {
        corridor.push({ tx: dec.tx, tz: dec.tz });
      }
    }
    return { status: 'found', corridor, levels };
  }

  if (hitCap || incomplete) return { status: 'budget', corridor: [], levels: [] };
  return { status: 'blocked', corridor: [], levels: [] };
}
