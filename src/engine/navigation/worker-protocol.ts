/**
 * Worker protocol for off-thread navigation tile generation.
 *
 * The main thread owns the World/SceneData and extracts two transferable raw
 * inputs from it:
 * - a geometry snapshot (flat triangle soup of the structural `Surfaces` faces
 *   plus the water level), sent once per geometry revision;
 * - a per-tile terrain slice (heights + hole mask) covering every terrain read
 *   the generation pipeline performs for that tile.
 *
 * The worker rebuilds a `Surfaces` structure (and its BVH) from the face soup
 * once per snapshot and runs the raw generation core in `geometry.ts` against
 * the slice. Results carry the requested revision so a stale in-flight tile can
 * be discarded by the caller.
 */
import type { SceneData } from '../scene';
import { surfaces } from '../surfaces';
import { HOLE, type Grid } from '../terrain';
import type { Zone } from '../world';
import { CLEARANCE_LIMIT, NAV_TILE, type NavTile } from './tile';

export type TerrainDiagonal = Grid['diagonal'];

export type GeometrySnapshot = {
  revision: number;
  faces: Float32Array;
  water: number;
};

export type TileRequest = {
  tx: number;
  tz: number;
  heights: Float32Array;
  heightWidth: number;
  heightDepth: number;
  cell: number;
  gridWidth: number;
  gridDepth: number;
  originX: number;
  originZ: number;
  /** Per-cell HOLE mask (1 = empty cutout), length heightWidth * heightDepth. */
  holes?: Uint8Array;
  /** Terrain diagonal mode (defaults to alternating when omitted). */
  diagonal?: TerrainDiagonal;
  /** True when the source Terrain grid is explicitly empty. */
  gridEmpty?: boolean;
};

export type TileResult = {
  tx: number;
  tz: number;
  revision: number;
  counts: Uint8Array;
  floors: Float32Array;
  ceilings: Float32Array;
  clearance: Uint8Array;
  slopes: Uint8Array;
  spans: number;
};

/** Full terrain slice extracted from a Zone for one tile. */
export type TerrainSlice = {
  heights: Float32Array;
  /** Slice terrain-grid width in CELLS (heights stride is heightWidth + 1). */
  heightWidth: number;
  heightDepth: number;
  /** Slice origin in global terrain-grid CELLS. */
  originX: number;
  originZ: number;
  holes: Uint8Array;
  diagonal: TerrainDiagonal;
  gridWidth: number;
  gridDepth: number;
  gridEmpty: boolean;
  cell: number;
};

// --- worker message envelopes (local to the navigation worker) ---

export type WorkerSnapshotMessage = {
  type: 'snapshot';
  snapshot: GeometrySnapshot;
};

export type WorkerTileMessage = {
  type: 'tile';
  revision: number;
  request: TileRequest;
};

export type WorkerInboundMessage = WorkerSnapshotMessage | WorkerTileMessage;

export type WorkerSnapshotAck = {
  type: 'snapshot-ack';
  revision: number;
  triangles: number;
  faces: number;
  /** Surfaces creation + triangle soup ingestion time in the worker. */
  buildMs: number;
  /** First-query lazy BVH (tree) construction time in the worker. */
  bvhBuildMs: number;
};

export type WorkerTileResponse = {
  type: 'tile';
  revision: number;
  result: TileResult;
  /** Worker-side generation time for this tile. */
  workerMs: number;
};

export type WorkerErrorMessage = {
  type: 'error';
  /**
   * Which inbound message kind failed. Snapshot errors mean the worker cannot
   * generate geometry at all (fatal); tile errors carry the failing request
   * identity (tx, tz) so the Nav can resolve the queue entry.
   */
  kind: 'snapshot' | 'tile';
  tx?: number;
  tz?: number;
  revision: number;
  message: string;
};

export type WorkerOutboundMessage = WorkerSnapshotAck | WorkerTileResponse | WorkerErrorMessage;

type SoupFace = {
  tri: {
    a: { x: number; y: number; z: number };
    b: { x: number; y: number; z: number };
    c: { x: number; y: number; z: number };
  };
};

/**
 * Flatten `surfaces(scene).faces` into a non-indexed triangle soup
 * (x, y, z per vertex) suitable for `postMessage` transfer / worker rebuild.
 */
export function extractFacesSnapshot(scene: SceneData): { faces: Float32Array; count: number } {
  const list = (surfaces(scene) as unknown as { faces: SoupFace[] }).faces;
  const faces = new Float32Array(list.length * 9);
  for (let f = 0; f < list.length; f++) {
    const { tri } = list[f];
    const o = f * 9;
    faces[o] = tri.a.x;
    faces[o + 1] = tri.a.y;
    faces[o + 2] = tri.a.z;
    faces[o + 3] = tri.b.x;
    faces[o + 4] = tri.b.y;
    faces[o + 5] = tri.b.z;
    faces[o + 6] = tri.c.x;
    faces[o + 7] = tri.c.y;
    faces[o + 8] = tri.c.z;
  }
  return { faces, count: list.length };
}

/**
 * Extract the terrain slice for tile (tx, tz). The slice covers the tile
 * bounds expanded by CLEARANCE_LIMIT + 2*cell (the cliff-gate radius) plus one
 * more cell of slack, clamped to the global grid. This covers:
 * - column terrain samples at tile column centres (inside the tile bounds),
 * - clearance cliff probes up to CLEARANCE_LIMIT from column centres,
 * - `maxTerrainY` (tile vertex range),
 * - `terrainMaxNear` vertex scans (radius CLEARANCE_LIMIT + 2*cell).
 */
export function extractTerrainSlice(zone: Zone, tx: number, tz: number): TerrainSlice {
  const terrain = zone.terrain;
  const grid = terrain.grid;
  const { cell, diagonal } = grid;
  const gridWidth = grid.width;
  const gridDepth = grid.depth;
  if (grid.empty) {
    return {
      heights: new Float32Array(0),
      heightWidth: 0,
      heightDepth: 0,
      originX: 0,
      originZ: 0,
      holes: new Uint8Array(0),
      diagonal,
      gridWidth,
      gridDepth,
      gridEmpty: true,
      cell,
    };
  }
  const ox = tx * NAV_TILE;
  const oz = tz * NAV_TILE;
  const margin = CLEARANCE_LIMIT + 2 * cell + cell;
  const gx0 = Math.min(gridWidth, Math.max(0, Math.floor((ox - margin) / cell)));
  let gx1 = Math.min(gridWidth, Math.ceil((ox + NAV_TILE + margin) / cell));
  if (gx1 < gx0) gx1 = gx0;
  const gz0 = Math.min(gridDepth, Math.max(0, Math.floor((oz - margin) / cell)));
  let gz1 = Math.min(gridDepth, Math.ceil((oz + NAV_TILE + margin) / cell));
  if (gz1 < gz0) gz1 = gz0;
  const sw = gx1 - gx0;
  const sd = gz1 - gz0;
  if (sw <= 0 || sd <= 0) {
    return {
      heights: new Float32Array(0),
      heightWidth: 0,
      heightDepth: 0,
      originX: gx0,
      originZ: gz0,
      holes: new Uint8Array(0),
      diagonal,
      gridWidth,
      gridDepth,
      gridEmpty: false,
      cell,
    };
  }
  const stride = sw + 1;
  const heights = new Float32Array(stride * (sd + 1));
  const gStride = gridWidth + 1;
  const srcHeights = terrain.heights;
  for (let lz = 0; lz <= sd; lz++) {
    const src = (gz0 + lz) * gStride + gx0;
    heights.set(srcHeights.subarray(src, src + stride), lz * stride);
  }
  const holes = new Uint8Array(sw * sd);
  const mats = terrain.materials;
  for (let lz = 0; lz < sd; lz++) {
    const src = (gz0 + lz) * gridWidth + gx0;
    const dst = lz * sw;
    for (let lx = 0; lx < sw; lx++) holes[dst + lx] = mats[src + lx] === HOLE ? 1 : 0;
  }
  return {
    heights,
    heightWidth: sw,
    heightDepth: sd,
    originX: gx0,
    originZ: gz0,
    holes,
    diagonal,
    gridWidth,
    gridDepth,
    gridEmpty: false,
    cell,
  };
}

/** Build a worker TileRequest from an extracted slice. */
export function makeTileRequest(zone: Zone, slice: TerrainSlice, tx: number, tz: number): TileRequest {
  return {
    tx,
    tz,
    heights: slice.heights,
    heightWidth: slice.heightWidth,
    heightDepth: slice.heightDepth,
    cell: slice.cell,
    gridWidth: slice.gridWidth,
    gridDepth: slice.gridDepth,
    originX: slice.originX,
    originZ: slice.originZ,
    holes: slice.holes,
    diagonal: slice.diagonal,
    gridEmpty: slice.gridEmpty,
  };
}

/** Repack a worker TileResult into a NavTile (computes the offset prefix sum). */
export function integrateTileResult(result: TileResult): NavTile {
  const offsets = new Uint32Array(result.counts.length + 1);
  let total = 0;
  for (let c = 0; c < result.counts.length; c++) {
    offsets[c] = total;
    total += result.counts[c];
  }
  offsets[result.counts.length] = total;
  return {
    tx: result.tx,
    tz: result.tz,
    originX: result.tx * NAV_TILE,
    originZ: result.tz * NAV_TILE,
    spans: result.spans,
    floors: result.floors,
    ceilings: result.ceilings,
    clearance: result.clearance,
    slopes: result.slopes,
    counts: result.counts,
    offsets,
  };
}

// --- worker factory ---

type BunProcessShape = {
  versions?: { bun?: string };
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
};

/**
 * Create a navigation generation worker, or return undefined when none can be
 * created (e.g. no Worker global, bundle path unavailable). Never throws.
 *
 * - Browser/Vite: `new Worker(new URL('./nav-worker.ts', import.meta.url))` is
 *   statically analyzable so Vite emits the worker chunk (same convention as
 *   src/editor/generate.ts / src/engine/generate.worker.ts).
 * - Bun compiled server: the server build bundles the worker to
 *   `runtime/nav-worker.js` beside `glue.wasm`; `INK_RUNTIME_DIR` locates that
 *   directory at runtime.
 * - Bun dev: the TypeScript worker is loaded directly through its file URL.
 */
export function createNavigationWorker(): Worker | undefined {
  const proc = (globalThis as { process?: BunProcessShape }).process;
  const isBun = typeof proc?.versions?.bun === 'string';
  if (isBun) {
    if (typeof Worker === 'undefined') return undefined;
    const runtimeDir = proc?.env?.INK_RUNTIME_DIR;
    if (runtimeDir) {
      try {
        const fs = proc?.getBuiltinModule?.('node:fs') as
          { existsSync?: (path: string) => boolean } | undefined;
        const pathMod = proc?.getBuiltinModule?.('node:path') as
          { join?: (...parts: string[]) => string } | undefined;
        const file = pathMod?.join
          ? pathMod.join(runtimeDir, 'nav-worker.js')
          : runtimeDir.replace(/[\\/]+$/, '') + '/nav-worker.js';
        if (fs?.existsSync?.(file)) return new Worker(file, { type: 'module' });
      } catch {
        // Fall through to the dev file-URL worker.
      }
    }
    try {
      return new Worker(new URL('./nav-worker.ts', import.meta.url), { type: 'module' });
    } catch {
      return undefined;
    }
  }
  try {
    if (typeof Worker === 'undefined') return undefined;
    return new Worker(new URL('./nav-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }
}
