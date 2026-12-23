/**
 * Navigation tile generation worker.
 *
 * Runs the raw generation core from `geometry.ts` off the main thread:
 * - a `snapshot` message stores the flat structural face soup + water level,
 *   rebuilds the worker-side `Surfaces` structure and warms (builds) its BVH,
 *   then acks with the measured build times;
 * - `tile` messages run a full tile build against the latest snapshot and the
 *   requested terrain slice, posting the packed typed arrays back transferred.
 *
 * The revision sent with each tile request is echoed on the result so callers
 * can discard stale work; the worker does not retain per-request state.
 */
import { buildRawNavTile, surfacesFromFaceSoup, type RawGeometrySource } from './geometry';
import type { Surfaces } from '../surfaces';
import type {
  GeometrySnapshot,
  TileRequest,
  TileResult,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './worker-protocol';

type WorkerScope = {
  onmessage: ((event: MessageEvent<WorkerInboundMessage>) => void) | null;
  postMessage(message: WorkerOutboundMessage, options?: { transfer?: ArrayBufferLike[] }): void;
};

const scope = globalThis as unknown as WorkerScope;

type SnapshotState = {
  revision: number;
  faces: Float32Array;
  water: number;
  surfaces: Surfaces;
};

let snapshot: SnapshotState | undefined;

function post(message: WorkerOutboundMessage, transfer?: ArrayBufferLike[]): void {
  if (transfer && transfer.length) scope.postMessage(message, { transfer });
  else scope.postMessage(message);
}

function handleSnapshot(snap: GeometrySnapshot): void {
  const t0 = performance.now();
  const srf = surfacesFromFaceSoup(snap.faces);
  const buildMs = performance.now() - t0;
  let bvhBuildMs = 0;
  if (snap.faces.length > 0) {
    const b0 = performance.now();
    // Force the lazy BVH (tree) construction; the ray misses instantly so the
    // measurement is dominated by the tree build.
    srf.hit({ x: 1e12, y: 1e12, z: 1e12 }, { x: 0, y: 1, z: 0 }, 1);
    bvhBuildMs = performance.now() - b0;
  }
  snapshot = {
    revision: snap.revision,
    faces: snap.faces,
    water: snap.water,
    surfaces: srf,
  };
  post({
    type: 'snapshot-ack',
    revision: snap.revision,
    triangles: snap.faces.length / 9,
    faces: srf.faces.length,
    buildMs,
    bvhBuildMs,
  });
}

function handleTile(revision: number, req: TileRequest): void {
  if (!snapshot) {
    post({ type: 'error', revision, message: 'tile requested before geometry snapshot' });
    return;
  }
  const raw: RawGeometrySource = {
    terrain: {
      heights: req.heights,
      width: req.heightWidth,
      depth: req.heightDepth,
      cell: req.cell,
      originX: req.originX,
      originZ: req.originZ,
      water: snapshot.water,
      holes: req.holes,
      diagonal: req.diagonal,
      gridWidth: req.gridWidth,
      gridDepth: req.gridDepth,
      gridEmpty: req.gridEmpty,
    },
    faces: snapshot.faces,
    surfaces: snapshot.surfaces,
  };
  const t0 = performance.now();
  let tile;
  try {
    tile = buildRawNavTile(raw, req.tx, req.tz);
  } catch (error) {
    post({ type: 'error', revision, message: String(error) });
    return;
  }
  const workerMs = performance.now() - t0;
  const result: TileResult = {
    tx: tile.tx,
    tz: tile.tz,
    revision,
    counts: tile.counts,
    floors: tile.floors,
    ceilings: tile.ceilings,
    clearance: tile.clearance,
    slopes: tile.slopes,
    spans: tile.spans,
  };
  post({ type: 'tile', revision, result, workerMs }, [
    result.counts.buffer,
    result.floors.buffer,
    result.ceilings.buffer,
    result.clearance.buffer,
    result.slopes.buffer,
  ]);
}

scope.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'snapshot') handleSnapshot(msg.snapshot);
  else if (msg.type === 'tile') handleTile(msg.revision, msg.request);
};
