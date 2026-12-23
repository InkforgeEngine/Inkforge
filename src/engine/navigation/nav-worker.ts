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
 * Both message kinds are wrapped in try/catch and report structured `error`
 * envelopes (`kind`, `revision`; tile errors also carry the failing request's
 * `tx`/`tz`) so the main thread can resolve the failed queue entry or react to
 * a worker that cannot generate geometry at all.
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

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function post(message: WorkerOutboundMessage, transfer?: ArrayBufferLike[]): void {
  if (transfer && transfer.length) scope.postMessage(message, { transfer });
  else scope.postMessage(message);
}

function postError(
  kind: 'snapshot' | 'tile',
  revision: number,
  message: string,
  tx?: number,
  tz?: number,
): void {
  const envelope: WorkerOutboundMessage =
    tx !== undefined && tz !== undefined
      ? { type: 'error', kind, tx, tz, revision, message }
      : { type: 'error', kind, revision, message };
  try {
    post(envelope);
  } catch {
    // Posting the error envelope itself failed; nothing left to report.
  }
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

function handleSnapshotMessage(snap: GeometrySnapshot): void {
  try {
    handleSnapshot(snap);
  } catch (error) {
    postError('snapshot', snap?.revision ?? -1, errorText(error));
  }
}

function handleTile(revision: number, req: TileRequest): void {
  if (!snapshot) {
    postError('tile', revision, 'tile requested before geometry snapshot', req.tx, req.tz);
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
  const tile = buildRawNavTile(raw, req.tx, req.tz);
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

function handleTileMessage(revision: number, req: TileRequest | undefined): void {
  if (!req) {
    postError('tile', revision, 'tile message without request');
    return;
  }
  try {
    handleTile(revision, req);
  } catch (error) {
    postError('tile', revision, errorText(error), req.tx, req.tz);
  }
}

scope.onmessage = (event) => {
  const msg = event?.data;
  if (!msg) return;
  try {
    if (msg.type === 'snapshot') handleSnapshotMessage(msg.snapshot);
    else if (msg.type === 'tile') handleTileMessage(msg.revision, msg.request);
  } catch (error) {
    // Last-resort envelope guard: both handlers catch internally, so reaching
    // here means a malformed message. Report a snapshot-kind error (fatal to
    // the geometry source) best-effort.
    postError('snapshot', -1, errorText(error));
  }
};
