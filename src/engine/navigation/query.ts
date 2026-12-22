/**
 * World-scoped navigation service: caches multi-span NavTiles built from the
 * shared geometry source and answers snapping / pathfinding / reachability /
 * random sampling queries against them.
 *
 * A* runs over span nodes keyed by global column + span index, then every grid
 * path is smoothed with the real `walk()` movement primitive and verified a
 * second time before it may be reported as `complete`.
 */
import { walk } from '../movement';
import type { Point } from '../terrain';
import { profile } from './profiles';
import type { MovementProfile, NavStats, PathResult, PathStatus } from './types';
import {
  MAX_COLUMN_SPANS,
  NAV_CELL,
  NAV_TILE,
  TILE_COLUMNS,
  columnX,
  columnZ,
  disposeTile,
  spanCeiling,
  spanClearanceM,
  spanCount,
  spanFloor,
  spanSlopeDeg,
  tileBytes,
  tileKey,
  type NavTile,
} from './tile';
import { buildNavTile, type NavGeometrySource } from './geometry';

export type NavOptions = {
  /** Expansion cap for A* (default 8000). */
  maxExpansions?: number;
  /** Tile BUILDS allowed per findPath call (default 48). */
  maxTilesPerQuery?: number;
  /** Max distance around start/goal where tiles may be generated (default 64). */
  tileRadius?: number;
};

const WORLD_COLUMNS = 8192; // 4096 world units / 0.5 unit cells
const CLOSE_ENOUGH = 0.6;
const GOAL_FLOOR_TOLERANCE = 0.75;
const ARRIVAL_TOLERANCE = 0.15;
const ARRIVAL_TOLERANCE_SQ = ARRIVAL_TOLERANCE * ARRIVAL_TOLERANCE;
const SUBSTEP = 0.1;
const WALK_STEP_CAP = 6000;
const CLOSEST_BUILD_BUDGET = 16;
const CLOSEST_MAX_RING = 16; // 8 world units / 0.5 unit columns
const EPS = 1e-9;

const DIRS = [
  { dx: 1, dz: 0, dist: NAV_CELL },
  { dx: -1, dz: 0, dist: NAV_CELL },
  { dx: 0, dz: 1, dist: NAV_CELL },
  { dx: 0, dz: -1, dist: NAV_CELL },
  { dx: 1, dz: 1, dist: NAV_CELL * Math.SQRT2 },
  { dx: 1, dz: -1, dist: NAV_CELL * Math.SQRT2 },
  { dx: -1, dz: 1, dist: NAV_CELL * Math.SQRT2 },
  { dx: -1, dz: -1, dist: NAV_CELL * Math.SQRT2 },
] as const;

/** Profile validity of a single span. */
function spanOk(tile: NavTile, col: number, i: number, p: MovementProfile): boolean {
  if (spanSlopeDeg(tile, col, i) > p.maxSlope) return false;
  const floor = spanFloor(tile, col, i);
  const ceiling = spanCeiling(tile, col, i);
  if (ceiling - floor < p.height) return false;
  if (spanClearanceM(tile, col, i) < p.radius) return false;
  return true;
}

function nodeKey(gx: number, gz: number, span: number): number {
  return (gz * WORLD_COLUMNS + gx) * MAX_COLUMN_SPANS + span;
}

function decodeKey(key: number): { gx: number; gz: number; span: number } {
  const span = key % MAX_COLUMN_SPANS;
  const wc = (key - span) / MAX_COLUMN_SPANS;
  const gx = wc % WORLD_COLUMNS;
  const gz = (wc - gx) / WORLD_COLUMNS;
  return { gx, gz, span };
}

type HeapEntry = { k: number; f: number };

/** Binary min-heap over f-score. */
class MinHeap {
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
      if (d[parent].f <= entry.f) break;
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
      if (child + 1 < n && d[child + 1].f < d[child].f) child++;
      if (d[child].f >= last.f) break;
      d[i] = d[child];
      i = child;
    }
    d[i] = last;
    return top;
  }
}

type WalkBudget = { used: number; cap: number };
type SegmentOutcome = { status: 'ok' | 'fail' | 'cap'; end: Point };

export class Nav {
  private readonly source: NavGeometrySource;
  private readonly maxExpansions: number;
  private readonly maxTilesPerQuery: number;
  private readonly tileRadius: number;
  private readonly tiles = new Map<string, NavTile>();
  private buildMs = 0;
  /** Total tiles built over the lifetime of this Nav (internal budget accounting). */
  private buildCount = 0;

  constructor(source: NavGeometrySource, options?: NavOptions) {
    this.source = source;
    this.maxExpansions = options?.maxExpansions ?? 8000;
    this.maxTilesPerQuery = options?.maxTilesPerQuery ?? 48;
    this.tileRadius = options?.tileRadius ?? 64;
  }

  private buildTile(tx: number, tz: number): NavTile {
    const key = tileKey(tx, tz);
    const existing = this.tiles.get(key);
    if (existing) return existing;
    const t0 = performance.now();
    const tile = buildNavTile(this.source, tx, tz);
    this.buildMs += performance.now() - t0;
    this.tiles.set(key, tile);
    this.buildCount++;
    return tile;
  }

  /** Build + cache the tile if missing. */
  ensureTile(tx: number, tz: number): NavTile {
    return this.buildTile(tx, tz);
  }

  /**
   * Ensure tiles intersecting the disc around (x, z), building at most `budget`
   * missing tiles (nearest first). Returns the number built in this call.
   */
  ensureAround(x: number, z: number, radiusUnits: number, budget = 8): number {
    if (!(budget > 0) || !(radiusUnits >= 0)) return 0;
    const r = radiusUnits;
    const r2 = r * r + EPS;
    const minTx = Math.floor((x - r) / NAV_TILE);
    const maxTx = Math.floor((x + r) / NAV_TILE);
    const minTz = Math.floor((z - r) / NAV_TILE);
    const maxTz = Math.floor((z + r) / NAV_TILE);
    const candidates: { tx: number; tz: number; d2: number; contains: boolean }[] = [];
    for (let tz = minTz; tz <= maxTz; tz++) {
      const zMin = tz * NAV_TILE;
      const zMax = zMin + NAV_TILE;
      const cz = z < zMin ? zMin : z > zMax ? zMax : z;
      const dz = z - cz;
      for (let tx = minTx; tx <= maxTx; tx++) {
        if (this.tiles.has(tileKey(tx, tz))) continue;
        const xMin = tx * NAV_TILE;
        const xMax = xMin + NAV_TILE;
        const cx = x < xMin ? xMin : x > xMax ? xMax : x;
        const dx = x - cx;
        const d2 = dx * dx + dz * dz;
        if (d2 > r2) continue;
        // Prefer the tile that actually contains (x, z) when a boundary tie occurs.
        const contains = x >= xMin && x < xMax && z >= zMin && z < zMax;
        candidates.push({ tx, tz, d2, contains });
      }
    }
    candidates.sort(
      (a, b) =>
        a.d2 - b.d2 ||
        Number(b.contains) - Number(a.contains) ||
        Math.hypot(a.tx * NAV_TILE + NAV_TILE / 2 - x, a.tz * NAV_TILE + NAV_TILE / 2 - z) -
          Math.hypot(b.tx * NAV_TILE + NAV_TILE / 2 - x, b.tz * NAV_TILE + NAV_TILE / 2 - z) ||
        a.tx - b.tx ||
        a.tz - b.tz,
    );
    let built = 0;
    for (const c of candidates) {
      if (built >= budget) break;
      if (this.tiles.has(tileKey(c.tx, c.tz))) continue;
      this.buildTile(c.tx, c.tz);
      built++;
    }
    return built;
  }

  tileAt(x: number, z: number): NavTile | undefined {
    const tx = Math.floor(x / NAV_TILE);
    const tz = Math.floor(z / NAV_TILE);
    return this.tiles.get(tileKey(tx, tz));
  }

  /** Internal snapping search with a bounded number of tile builds. */
  private snap(point: Point, p: MovementProfile, buildBudget: number): Point | undefined {
    let remaining = Math.max(0, buildBudget);
    const gx0 = Math.floor(point.x / NAV_CELL);
    const gz0 = Math.floor(point.z / NAV_CELL);
    let best: Point | undefined;
    let bestDist = Infinity;
    let bestDy = Infinity;

    const visit = (gx: number, gz: number) => {
      const tx = Math.floor(gx / TILE_COLUMNS);
      const tz = Math.floor(gz / TILE_COLUMNS);
      const tile = this.tiles.get(tileKey(tx, tz));
      if (!tile) return;
      const lx = gx - tx * TILE_COLUMNS;
      const lz = gz - tz * TILE_COLUMNS;
      const col = lz * TILE_COLUMNS + lx;
      const n = spanCount(tile, col);
      if (!n) return;
      const cx = columnX(tile, col);
      const cz = columnZ(tile, col);
      const dh = Math.hypot(cx - point.x, cz - point.z);
      if (best && dh > bestDist + EPS) return;
      for (let i = 0; i < n; i++) {
        if (!spanOk(tile, col, i, p)) continue;
        const floor = spanFloor(tile, col, i);
        const dy = Math.abs(floor - point.y);
        if (
          !best ||
          dh < bestDist - EPS ||
          (Math.abs(dh - bestDist) <= EPS &&
            (dy < bestDy - EPS || (Math.abs(dy - bestDy) <= EPS && floor < best.y - EPS)))
        ) {
          best = { x: cx, y: floor, z: cz };
          bestDist = dh;
          bestDy = dy;
        }
      }
    };

    for (let r = 0; r <= CLOSEST_MAX_RING; r++) {
      if (best) {
        // Lower bound on horizontal distance for any column in ring r or beyond.
        const lb = (r - 0.5) * NAV_CELL;
        if (bestDist < lb - EPS) break;
      }
      if (remaining > 0) {
        const built = this.ensureAround(point.x, point.z, r * NAV_CELL + NAV_TILE, remaining);
        remaining -= built;
      }
      if (r === 0) {
        visit(gx0, gz0);
        continue;
      }
      for (let dx = -r; dx <= r; dx++) {
        visit(gx0 + dx, gz0 - r);
        visit(gx0 + dx, gz0 + r);
      }
      for (let dz = -r + 1; dz <= r - 1; dz++) {
        visit(gx0 - r, gz0 + dz);
        visit(gx0 + r, gz0 + dz);
      }
    }
    return best;
  }

  closestPoint(point: Point, profileName?: string): Point | undefined {
    return this.snap(point, profile(profileName), CLOSEST_BUILD_BUDGET);
  }

  /**
   * A tile's bounds lie within `tileRadius` of start or goal. Uses distance to
   * the tile square (so tiles intersecting the radius disc qualify).
   */
  private tileAllowed(tx: number, tz: number, startPt: Point, goalPt: Point): boolean {
    const r = this.tileRadius;
    const r2 = r * r + EPS;
    const minX = tx * NAV_TILE;
    const maxX = minX + NAV_TILE;
    const minZ = tz * NAV_TILE;
    const maxZ = minZ + NAV_TILE;
    const dist2 = (p: Point) => {
      const dx = p.x < minX ? minX - p.x : p.x > maxX ? p.x - maxX : 0;
      const dz = p.z < minZ ? minZ - p.z : p.z > maxZ ? p.z - maxZ : 0;
      return dx * dx + dz * dz;
    };
    return dist2(startPt) <= r2 || dist2(goalPt) <= r2;
  }

  private keyToPoint(key: number): Point | undefined {
    const { gx, gz, span } = decodeKey(key);
    const tx = Math.floor(gx / TILE_COLUMNS);
    const tz = Math.floor(gz / TILE_COLUMNS);
    const tile = this.tiles.get(tileKey(tx, tz));
    if (!tile) return undefined;
    const col = (gz - tz * TILE_COLUMNS) * TILE_COLUMNS + (gx - tx * TILE_COLUMNS);
    return { x: columnX(tile, col), y: spanFloor(tile, col, span), z: columnZ(tile, col) };
  }

  private chainTo(key: number, prev: Map<number, number>, startKey: number): number[] {
    const keys: number[] = [];
    let k = key;
    let guard = 0;
    while (guard++ < 1_000_000) {
      keys.push(k);
      if (k === startKey) break;
      const pv = prev.get(k);
      if (pv === undefined) break;
      k = pv;
    }
    keys.reverse();
    return keys;
  }

  private chainPoints(keys: number[]): Point[] {
    const out: Point[] = [];
    for (const key of keys) {
      const pt = this.keyToPoint(key);
      if (pt) out.push(pt);
    }
    return out;
  }

  /**
   * Walk a straight segment with the real movement primitive. Arrival requires
   * both horizontal proximity and vertical agreement with the target waypoint
   * (Y follows whatever `walk()` actually returns along the way).
   */
  private segmentWalkable(a: Point, b: Point, p: MovementProfile, budget: WalkBudget): SegmentOutcome {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const dist = Math.hypot(dx, dz);
    const verticalTolerance = Math.max(0.3, p.stepUp);
    const cur = { x: a.x, y: a.y, z: a.z };
    const arrived = () => {
      const ax = cur.x - b.x;
      const az = cur.z - b.z;
      if (ax * ax + az * az > ARRIVAL_TOLERANCE_SQ) return false;
      return Math.abs(cur.y - b.y) <= verticalTolerance;
    };
    if (dist <= ARRIVAL_TOLERANCE) {
      return { status: arrived() ? 'ok' : 'fail', end: cur };
    }
    const steps = Math.max(1, Math.ceil(dist / SUBSTEP));
    const zone = this.source.zone;
    const scene = this.source.scene;
    for (let k = 1; k <= steps; k++) {
      if (budget.used >= budget.cap) return { status: 'cap', end: cur };
      const t = k / steps;
      const nx = a.x + dx * t;
      const nz = a.z + dz * t;
      const prevX = cur.x;
      const prevZ = cur.z;
      const next = walk(zone, scene, cur, nx, nz, p.maxSlope, p);
      budget.used++;
      if (!next) return { status: 'fail', end: cur };
      if (Math.abs(next.x - prevX) < EPS && Math.abs(next.z - prevZ) < EPS) {
        return { status: 'fail', end: cur };
      }
      cur.x = next.x;
      cur.y = next.y;
      cur.z = next.z;
      const ax = cur.x - b.x;
      const az = cur.z - b.z;
      if (ax * ax + az * az <= ARRIVAL_TOLERANCE_SQ) {
        return { status: Math.abs(cur.y - b.y) <= verticalTolerance ? 'ok' : 'fail', end: cur };
      }
    }
    return { status: arrived() ? 'ok' : 'fail', end: cur };
  }

  private smoothAndVerify(
    gridPts: Point[],
    goalPt: Point,
    p: MovementProfile,
    startPt: Point,
  ): {
    status: PathStatus;
    points: Point[];
  } {
    // Greedy shortcut.
    const smoothBudget: WalkBudget = { used: 0, cap: WALK_STEP_CAP };
    const smoothed: Point[] = [];
    let capHit = false;
    for (let i = 0; i < gridPts.length;) {
      smoothed.push(gridPts[i]);
      if (i === gridPts.length - 1) break;
      let next = i + 1;
      for (let j = gridPts.length - 1; j >= i + 2; j--) {
        const r = this.segmentWalkable(gridPts[i], gridPts[j], p, smoothBudget);
        if (r.status === 'cap') {
          capHit = true;
          break;
        }
        if (r.status === 'ok') {
          next = j;
          break;
        }
      }
      if (capHit) {
        for (let k = i + 1; k < gridPts.length; k++) smoothed.push(gridPts[k]);
        break;
      }
      i = next;
    }

    // Drop consecutive duplicates, preserving the exact final point.
    const deduped: Point[] = [];
    for (let i = 0; i < smoothed.length; i++) {
      const cur = smoothed[i];
      const last = deduped[deduped.length - 1];
      if (
        last &&
        Math.abs(cur.x - last.x) < EPS &&
        Math.abs(cur.y - last.y) < EPS &&
        Math.abs(cur.z - last.z) < EPS
      ) {
        if (i === smoothed.length - 1) deduped[deduped.length - 1] = cur;
        continue;
      }
      deduped.push(cur);
    }
    if (!deduped.length) deduped.push(startPt);

    // Final verification pass over the smoothed path.
    let status: PathStatus = 'complete';
    let points = deduped;
    const verifyBudget: WalkBudget = { used: 0, cap: WALK_STEP_CAP };
    // Thread the actual simulated state across segments instead of restarting
    // each segment at the declared waypoint Y.
    let simulated: Point = { ...points[0] };
    for (let i = 0; i + 1 < points.length; i++) {
      const r = this.segmentWalkable(simulated, points[i + 1], p, verifyBudget);
      if (r.status !== 'ok') {
        status = 'partial';
        points = points.slice(0, i + 1);
        if (!points.length) points = [startPt];
        break;
      }
      simulated = r.end;
    }
    if (status === 'complete') {
      const last = points[points.length - 1];
      const dx = last.x - goalPt.x;
      const dz = last.z - goalPt.z;
      if (dx * dx + dz * dz > CLOSE_ENOUGH * CLOSE_ENOUGH) {
        status = 'partial';
      }
    }
    return { status, points };
  }

  findPath(from: Point, to: Point, profileName?: string, opts?: { maxExpansions?: number }): PathResult {
    const p = profile(profileName);
    const buildsStart = this.buildCount;
    const maxTiles = Math.max(0, this.maxTilesPerQuery);
    const tilesUsed = () => this.buildCount - buildsStart;

    const startPt = this.snap(from, p, Math.min(CLOSEST_BUILD_BUDGET, maxTiles));
    if (!startPt) return { status: 'unavailable', points: [], expansions: 0, tiles: 0 };
    const usedByStart = this.buildCount - buildsStart;
    const goalPt = this.snap(to, p, Math.min(CLOSEST_BUILD_BUDGET, Math.max(0, maxTiles - usedByStart)));
    if (!goalPt) {
      if (maxTiles > 0 && this.buildCount - buildsStart >= maxTiles) {
        return { status: 'budget', points: [startPt], expansions: 0, tiles: tilesUsed() };
      }
      return { status: 'unavailable', points: [], expansions: 0, tiles: 0 };
    }

    const directDx = goalPt.x - startPt.x;
    const directDz = goalPt.z - startPt.z;
    if (Math.hypot(directDx, directDz) <= CLOSE_ENOUGH) {
      return { status: 'complete', points: [startPt], expansions: 0, tiles: tilesUsed() };
    }

    const startGx = Math.floor(startPt.x / NAV_CELL);
    const startGz = Math.floor(startPt.z / NAV_CELL);
    const startTx = Math.floor(startGx / TILE_COLUMNS);
    const startTz = Math.floor(startGz / TILE_COLUMNS);
    const startTile = this.tiles.get(tileKey(startTx, startTz));
    if (!startTile) return { status: 'unavailable', points: [], expansions: 0, tiles: 0 };
    const startCol =
      (startGz - startTz * TILE_COLUMNS) * TILE_COLUMNS + (startGx - startTx * TILE_COLUMNS);
    let startSpan = -1;
    let startBestDy = Infinity;
    let startBestFloor = Infinity;
    const startCount = spanCount(startTile, startCol);
    for (let i = 0; i < startCount; i++) {
      if (!spanOk(startTile, startCol, i, p)) continue;
      const floor = spanFloor(startTile, startCol, i);
      const dy = Math.abs(floor - startPt.y);
      if (
        dy < startBestDy - EPS ||
        (Math.abs(dy - startBestDy) <= EPS && floor < startBestFloor - EPS)
      ) {
        startBestDy = dy;
        startBestFloor = floor;
        startSpan = i;
      }
    }
    if (startSpan < 0) return { status: 'unavailable', points: [], expansions: 0, tiles: 0 };

    const goalGx = Math.floor(goalPt.x / NAV_CELL);
    const goalGz = Math.floor(goalPt.z / NAV_CELL);
    const startKey = nodeKey(startGx, startGz, startSpan);
    const goalH = Math.hypot(startPt.x - goalPt.x, startPt.z - goalPt.z);
    const maxExpansions = Math.max(0, opts?.maxExpansions ?? this.maxExpansions);
    const costMult = p.cost ?? 1;

    const open = new MinHeap();
    const closed = new Set<number>();
    const bestG = new Map<number, number>();
    const prev = new Map<number, number>();
    bestG.set(startKey, 0);
    open.push({ k: startKey, f: goalH });

    let frontierKey = startKey;
    let frontierH = goalH;
    let expansions = 0;
    let tileLimited = false;
    let capHit = false;
    let goalKey = -1;

    while (true) {
      if (open.size === 0) break;
      const entry = open.pop()!;
      const key = entry.k;
      if (closed.has(key)) continue;
      if (expansions >= maxExpansions) {
        capHit = true;
        break;
      }
      closed.add(key);
      expansions++;

      const { gx, gz, span } = decodeKey(key);
      const tx = Math.floor(gx / TILE_COLUMNS);
      const tz = Math.floor(gz / TILE_COLUMNS);
      const tile = this.tiles.get(tileKey(tx, tz));
      if (!tile) continue;
      const col = (gz - tz * TILE_COLUMNS) * TILE_COLUMNS + (gx - tx * TILE_COLUMNS);
      const curFloor = spanFloor(tile, col, span);
      const curCeiling = spanCeiling(tile, col, span);
      if (gx === goalGx && gz === goalGz && Math.abs(curFloor - goalPt.y) <= GOAL_FLOOR_TOLERANCE) {
        goalKey = key;
        break;
      }
      const curG = bestG.get(key) ?? 0;

      for (const dir of DIRS) {
        const ngx = gx + dir.dx;
        const ngz = gz + dir.dz;
        if (ngx < 0 || ngz < 0 || ngx >= WORLD_COLUMNS || ngz >= WORLD_COLUMNS) continue;
        const ntx = Math.floor(ngx / TILE_COLUMNS);
        const ntz = Math.floor(ngz / TILE_COLUMNS);
        if (!this.tileAllowed(ntx, ntz, startPt, goalPt)) continue;
        const nKeyStr = tileKey(ntx, ntz);
        let ntile = this.tiles.get(nKeyStr);
        if (!ntile) {
          if (this.buildCount - buildsStart >= maxTiles) {
            tileLimited = true;
            continue;
          }
          ntile = this.buildTile(ntx, ntz);
        }
        const ncol = (ngz - ntz * TILE_COLUMNS) * TILE_COLUMNS + (ngx - ntx * TILE_COLUMNS);
        const ncount = spanCount(ntile, ncol);
        if (!ncount) continue;
        const nWorldX = (ngx + 0.5) * NAV_CELL;
        const nWorldZ = (ngz + 0.5) * NAV_CELL;
        const h = Math.hypot(nWorldX - goalPt.x, nWorldZ - goalPt.z);
        for (let si = 0; si < ncount; si++) {
          if (!spanOk(ntile, ncol, si, p)) continue;
          const nFloor = spanFloor(ntile, ncol, si);
          const rise = nFloor - curFloor;
          if (rise > p.stepUp + 1e-6 || rise < -p.stepDown - 1e-6) continue;
          const needHead = Math.max(curFloor, nFloor) + p.height - 0.01;
          if (curCeiling < needHead - 1e-6) continue;
          if (spanCeiling(ntile, ncol, si) < needHead - 1e-6) continue;
          const nkey = nodeKey(ngx, ngz, si);
          const ng = curG + dir.dist * costMult;
          const existing = bestG.get(nkey);
          if (existing !== undefined && ng >= existing - 1e-12) continue;
          bestG.set(nkey, ng);
          prev.set(nkey, key);
          if (h < frontierH - EPS) {
            frontierH = h;
            frontierKey = nkey;
          }
          open.push({ k: nkey, f: ng + h });
        }
      }
    }

    if (goalKey >= 0) {
      const keys = this.chainTo(goalKey, prev, startKey);
      const gridPts = this.chainPoints(keys);
      if (!gridPts.length) gridPts.push(startPt);
      gridPts.push(goalPt);
      const verified = this.smoothAndVerify(gridPts, goalPt, p, startPt);
      return {
        status: verified.status,
        points: verified.points,
        expansions,
        tiles: tilesUsed(),
      };
    }

    if (capHit || tileLimited) {
      const keys = this.chainTo(frontierKey, prev, startKey);
      let pts = this.chainPoints(keys);
      if (!pts.length) pts = [startPt];
      return { status: 'budget', points: pts, expansions, tiles: tilesUsed() };
    }

    return { status: 'unreachable', points: [], expansions, tiles: tilesUsed() };
  }

  isReachable(from: Point, to: Point, profileName?: string): boolean {
    return this.findPath(from, to, profileName).status === 'complete';
  }

  randomPointNear(point: Point, radius: number, profileName?: string): Point | undefined {
    const p = profile(profileName);
    const r = Math.max(0, radius);
    for (let attempt = 0; attempt < 24; attempt++) {
      const angle = Math.random() * Math.PI * 2;
      const dist = r * Math.sqrt(Math.random());
      const target = {
        x: point.x + Math.cos(angle) * dist,
        y: point.y,
        z: point.z + Math.sin(angle) * dist,
      };
      const snapped = this.snap(target, p, CLOSEST_BUILD_BUDGET);
      if (snapped) return snapped;
    }
    return undefined;
  }

  stats(): NavStats {
    let spans = 0;
    let bytes = 0;
    for (const tile of this.tiles.values()) {
      spans += tile.spans;
      bytes += tileBytes(tile);
    }
    return { tiles: this.tiles.size, spans, buildMs: this.buildMs, bytes };
  }

  dispose(): void {
    for (const tile of this.tiles.values()) disposeTile(tile);
    this.tiles.clear();
    this.buildMs = 0;
    this.buildCount = 0;
  }
}

export function createNav(source: NavGeometrySource, options?: NavOptions): Nav {
  return new Nav(source, options);
}
