/**
 * World-scoped navigation service: caches multi-span NavTiles built from the
 * shared geometry source and answers snapping / pathfinding / reachability /
 * random sampling queries against them.
 *
 * A* runs over span nodes keyed by global column + span index, then every grid
 * path is smoothed with the real `walk()` movement primitive and verified a
 * second time before it may be reported as `complete`.
 *
 * Worker-mode generation leases a worker per ACTIVE Nav: a Nav with queued or
 * in-flight work holds one pooled worker, releases it back to the shared pool
 * after `workerIdleReleaseMs` with no outstanding work, and lazily re-acquires
 * on the next work through the same factory. Worker availability is therefore
 * tied to outstanding work rather than to the Nav/zone lifetime.
 */
import { walk } from '../movement';
import type { Point } from '../terrain';
import { profile } from './profiles';
import type { MovementProfile, NavStats, PathResult, PathStatus, ReachabilityResult } from './types';
import {
  CLEARANCE_LIMIT,
  CLEARANCE_QUANTUM,
  MAX_COLUMN_SPANS,
  NAV_CELL,
  NAV_TILE,
  TILE_COLUMNS,
  columnX,
  columnZ,
  disposeTile,
  spanCeiling,
  spanClearanceAtHeight,
  spanCount,
  spanFloor,
  spanSlopeDeg,
  tileBytes,
  tileKey,
  type NavTile,
} from './tile';
import {
  beginNavTile,
  buildNavTile,
  draftDone,
  finishNavTile,
  stepNavTile,
  type NavGeometrySource,
  type NavTileDraft,
} from './geometry';
import {
  ConnectivityCache,
  crossingsBytes,
  findTileCorridor,
  type CorridorResult,
  type PortalCrossing,
  type TileAccessor,
} from './portals';
import {
  createNavigationWorker,
  extractFacesSnapshot,
  extractTerrainSlice,
  integrateTileResult,
  makeTileRequest,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from './worker-protocol';

export type NavOptions = {
  /** Expansion cap for A* (default 8000). */
  maxExpansions?: number;
  /** Tile BUILDS allowed per findPath call (default 48). */
  maxTilesPerQuery?: number;
  /** Max distance around start/goal where tiles may be generated (default 64). */
  tileRadius?: number;
  /**
   * Wall-clock tile-build budget per findPath call in ms (default 24). Cold
   * queries over unbuilt structural tiles return 'budget' once the budget is
   * spent (needed tiles are queued at high priority); callers drain the queue
   * with `tick()` and retry to complete synchronously-bounded generation.
   */
  maxBuildMsPerQuery?: number;
  /** Straight-line tile distance above which the corridor hierarchy runs (default 2 tiles). */
  corridorThreshold?: number;
  /** Tile builds allowed for one corridor search (default 24). */
  maxTileBuilds?: number;
  /**
   * Tile generation path (default 'inline'). 'inline' builds draft tiles
   * incrementally on the calling thread (synchronous bounded generation);
   * 'worker' runs each queued tile build asynchronously in the navigation
   * worker and throws at construction when no worker can be created; 'auto'
   * uses the worker when available and silently falls back to inline.
   */
  generation?: 'inline' | 'worker' | 'auto';
  /**
   * Constructs the navigation worker (default `createNavigationWorker`).
   * Injectable for tests/diagnostics; returning undefined (or throwing) means
   * no worker is available.
   */
  workerFactory?: () => Worker | undefined;
  /**
   * Worker liveness window in ms (default 10000): when outstanding snapshot
   * acks or in-flight tile requests go unanswered longer than this, the worker
   * is declared failed on the next lazy check (tick / query entry).
   */
  workerLivenessMs?: number;
  /** Worker reconstruction attempts after a failure (default 2). */
  workerRetries?: number;
  /**
   * Wall-clock idle window in ms (default 3000) after which a worker-mode Nav
   * with no queued or in-flight work RELEASES its leased worker back to the
   * shared pool. The next work lazily re-acquires a worker through the factory
   * (availability is tied to outstanding work, not the Nav/zone lifetime).
   */
  workerIdleReleaseMs?: number;
};

/** Query-time axis-aligned obstruction. */
export type BlockerBounds = {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  minY: number;
  maxY: number;
};

/** Bounds for invalidating a region of cached geometry. */
export type GeometryBounds = { minX: number; minZ: number; maxX: number; maxZ: number };

type QueueEntry = {
  tx: number;
  tz: number;
  priority: number;
  /**
   * In-flight incremental generation draft, if begun. Drafts are owned per
   * entry; a query or tick steps them in bounded column slices.
   */
  draft?: NavTileDraft;
  /** Geometry revision at which `draft` was begun (current revision while none). */
  revision: number;
  /** Worker mode: true while a tile request for this entry is in flight. */
  dispatched?: boolean;
  /** Worker mode: true after this entry consumed its single tile-error retry. */
  errorRetried?: boolean;
};

type BuildGate = {
  maxMs: number;
  usedMs: number;
  builds: number;
  maxTiles: number;
  timeLimited: boolean;
  tileLimited: boolean;
  /**
   * True when `timeLimited` was caused (solely or partly) by the query's
   * wall-clock `deadline` rather than by the per-query build-time allowance or
   * a worker/pending tile. Distinguishes a deadline cut (grow the slice) from
   * tile-pending / build-budget limits for callers.
   */
  deadlineLimited: boolean;
  /** Optional wall-clock deadline for the enclosing query (undefined = no time limit). */
  deadline?: number;
};

const QUERY_PRIORITY = 1000;
/**
 * Columns processed per synchronous draft slice. Chosen from heavy-fixture
 * measurements (.local/nav-exp/incremental-scratch.ts) so the worst-case
 * overshoot past a budget is one slice (plus the begin unit); never a whole
 * heavy tile.
 */
const BUILD_SLICE_COLUMNS = 8;
/**
 * At most this many tile drafts may be in flight. When a third draft would
 * begin, the LOWEST-priority in-flight draft (ties: farthest from focus) is
 * discarded to make room: partial work is lost, but drafts carry no published
 * state, the queue entry stays pending and generation resumes fresh later, so
 * correctness is unaffected.
 */
const MAX_INFLIGHT_DRAFTS = 2;
/**
 * Worker mode: at most this many tile requests may be in flight at once.
 * Results are small (~17 KB per tile), so 16 keeps the off-thread pipeline fed
 * while bounding memory; entries beyond the cap wait in the queue.
 */
const MAX_INFLIGHT_WORKER = 16;
/**
 * Legacy sub-millisecond tick budgets: old tick() always completed at least
 * the highest-priority tile for any positive budget, and callers/tests pass a
 * tiny budget (e.g. 0.001 ms) to mean "build exactly one tile". Budgets below
 * this threshold keep that one-tile semantics; normal budgets are sliced.
 */
const LEGACY_SUB_MS_TICK = 1;
const CORRIDOR_CACHE_SIZE = 16;
const CORRIDOR_PADDING_TILES = 1;
/** Invalidation must also dispose tiles whose clearance sampling reaches into the changed bounds. */
const INVALIDATE_REACH = CLEARANCE_LIMIT + 0.01;
const CORRIDOR_LEVEL_CAP = 64;

const WORLD_COLUMNS = 8192; // 4096 world units / 0.5 unit cells
const CLOSE_ENOUGH = 0.6;
const GOAL_FLOOR_TOLERANCE = 0.75;
/** Endpoint level hint: floor may sit this far below the requested Y (head height). */
const SNAP_MAX_ABOVE = 1.75;
/** Endpoint level hint: floor may sit this far above the requested Y (jitter). */
const SNAP_MAX_BELOW = 0.75;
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

/** Profile validity of a single span (geometry only; blockers are applied by Nav). */
function geometrySpanOk(tile: NavTile, col: number, i: number, p: MovementProfile): boolean {
  if (spanSlopeDeg(tile, col, i) > p.maxSlope) return false;
  const floor = spanFloor(tile, col, i);
  const ceiling = spanCeiling(tile, col, i);
  if (ceiling - floor < p.height) return false;
  if (spanClearanceAtHeight(tile, col, i, p.height) < p.radius) return false;
  return true;
}

/**
 * Connectivity cache that filters portal crossings through a live blocker
 * predicate. Base cache entries stay geometry-only, so adding/removing a
 * blocker takes effect immediately without rebuilding tile data.
 */
class BlockerFilteredCache extends ConnectivityCache {
  constructor(
    profile: MovementProfile,
    private readonly hasBlockers: () => boolean,
    private readonly endpointBlocked: (
      endpoint: { x: number; z: number; floor: number },
      height: number,
    ) => boolean,
  ) {
    super(profile);
  }

  override crossings(a: NavTile, b: NavTile, axis: 'x' | 'z'): PortalCrossing[] {
    const all = super.crossings(a, b, axis);
    if (!all.length || !this.hasBlockers()) return all;
    const out: PortalCrossing[] = [];
    const height = this.profile.height;
    for (let i = 0; i < all.length; i++) {
      const crossing = all[i];
      const endpoints = crossing.endpoints;
      let blocked = false;
      if (!endpoints || endpoints.length === 0) {
        // Defensive fallback for a malformed crossing: same span predicate on the sample point.
        blocked = this.endpointBlocked(
          { x: crossing.sample.x, z: crossing.sample.z, floor: crossing.sample.y },
          height,
        );
      } else {
        for (let e = 0; e < endpoints.length; e++) {
          if (this.endpointBlocked(endpoints[e], height)) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked) out.push(crossing);
    }
    return out;
  }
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
type SegmentOutcome = { status: 'ok' | 'fail' | 'cap' | 'time'; end: Point };

/** True when a query deadline has passed (no deadline = never reached). */
function timeLimitReached(deadline: number | undefined): boolean {
  return deadline !== undefined && performance.now() >= deadline;
}

/** Best-effort text for an error/message event or thrown value. */
function describeErrorEvent(event: unknown): string {
  if (event instanceof Error) return event.message;
  if (event && typeof event === 'object') {
    const e = event as { message?: unknown; error?: unknown; type?: unknown };
    if (typeof e.message === 'string' && e.message.length > 0) return e.message;
    if (e.error !== undefined) {
      return e.error instanceof Error ? e.error.message : String(e.error);
    }
    if (typeof e.type === 'string' && e.type.length > 0) return e.type;
  }
  return String(event);
}

export class Nav {
  private readonly source: NavGeometrySource;
  private readonly maxExpansions: number;
  private readonly maxTilesPerQuery: number;
  private readonly tileRadius: number;
  private readonly maxBuildMsPerQuery: number;
  private readonly corridorThreshold: number;
  private readonly maxTileBuilds: number;
  private mode: 'inline' | 'worker';
  private readonly generation: 'inline' | 'worker' | 'auto';
  private readonly workerFactory: () => Worker | undefined;
  private readonly workerLivenessMs: number;
  private readonly maxWorkerRetries: number;
  private readonly workerIdleReleaseMs: number;
  private worker: Worker | undefined;
  /** Worker lifecycle state: 'starting' until the snapshot ack, 'ready' after, 'failed' terminal. */
  private workerState: 'starting' | 'ready' | 'failed' = 'failed';
  /** Reconstructions performed so far (against maxWorkerRetries). */
  private workerRetryCount = 0;
  /** Time of the last worker activity (construction, post, or any message). */
  private lastWorkerMessageAt = 0;
  /** Time this Nav last had worker work (queued entries, dispatch, or message). */
  private lastWorkAt = 0;
  /** Geometry revision whose snapshot was last posted to the worker (-1 = none). */
  private workerSnapshotRevision = -1;
  /** Highest snapshot revision the current worker acknowledged (-1 = none). */
  private snapshotAckedRevision = -1;
  /** True after recovery: entries only re-dispatch once the new snapshot is acked. */
  private recoveryAwaitingSnapshotAck = false;
  /** Terminal worker failure reason exposed on stats().workerError. */
  private workerError: string | undefined;
  /** Tile entries dropped after their single retry also errored. */
  private workerTileErrors = 0;
  /** Every tile error envelope received (systemic escalation threshold). */
  private workerTileErrorTotal = 0;
  /** Set by dispose(): late worker messages must never publish. */
  private disposed = false;
  /** Worker-mode tile requests currently in flight (awaiting results). */
  private inFlight = 0;
  private readonly tiles = new Map<string, NavTile>();
  private buildMs = 0;
  /** Total tiles built over the lifetime of this Nav (internal budget accounting). */
  private buildCount = 0;

  // Scheduled generation queue (deduplicated by tile key; higher priority first).
  private readonly queue = new Map<string, QueueEntry>();
  private focusX = 0;
  private focusZ = 0;

  // Dynamic query-time blockers.
  private readonly blockerMap = new Map<number, BlockerBounds>();
  private blockerList: BlockerBounds[] = [];
  private nextBlockerRef = 1;
  private _blockerRevision = 0;

  // Geometry revision + hierarchical routing state.
  private _revision = 0;
  private readonly connectivity = new Map<string, BlockerFilteredCache>();
  private readonly corridorLru = new Map<string, CorridorResult>();

  constructor(source: NavGeometrySource, options?: NavOptions) {
    this.source = source;
    this.maxExpansions = options?.maxExpansions ?? 8000;
    this.maxTilesPerQuery = options?.maxTilesPerQuery ?? 48;
    this.tileRadius = options?.tileRadius ?? 64;
    // Bounded incremental generation: at most 24 ms of synchronous tile builds
    // per query. Cold structural queries over unbuilt tiles stop at the budget
    // and return 'budget'; callers drain `tick()` and retry.
    this.maxBuildMsPerQuery = Math.max(0, options?.maxBuildMsPerQuery ?? 24);
    this.corridorThreshold = Math.max(0, options?.corridorThreshold ?? 2);
    this.maxTileBuilds = Math.max(0, Math.floor(options?.maxTileBuilds ?? 24));
    const generation = options?.generation ?? 'inline';
    this.generation = generation;
    this.workerFactory = options?.workerFactory ?? createNavigationWorker;
    this.workerLivenessMs = Math.max(0, options?.workerLivenessMs ?? 10_000);
    this.maxWorkerRetries = Math.max(0, Math.floor(options?.workerRetries ?? 2));
    const idleRelease = options?.workerIdleReleaseMs ?? 3000;
    this.workerIdleReleaseMs = Number.isFinite(idleRelease) && idleRelease >= 0 ? idleRelease : 3000;
    if (generation === 'inline') {
      this.mode = 'inline';
      this.workerState = 'failed';
    } else {
      const worker = this.createWorkerViaFactory();
      if (worker) {
        this.mode = 'worker';
        this.attachWorker(worker);
      } else if (generation === 'worker') {
        throw new Error('Nav: worker generation requested but no navigation worker could be created');
      } else {
        // 'auto' with no constructible worker is indistinguishable from 'inline'.
        this.mode = 'inline';
        this.workerState = 'failed';
      }
    }
  }

  /** Geometry revision (bumped by invalidateGeometry). */
  get revision(): number {
    return this._revision;
  }

  /** Blocker revision (bumped on every add/removeBlocker). */
  get blockerRevision(): number {
    return this._blockerRevision;
  }

  private buildTile(tx: number, tz: number): NavTile {
    const key = tileKey(tx, tz);
    const existing = this.tiles.get(key);
    if (existing) return existing;
    const t0 = performance.now();
    const tile = buildNavTile(this.source, tx, tz);
    this.buildMs += performance.now() - t0;
    this.tiles.set(key, tile);
    this.queue.delete(key);
    this.buildCount++;
    return tile;
  }

  /**
   * Synchronous build primitive: builds and caches the tile immediately,
   * ignoring query build-time budgets. This is not a query path; callers that
   * need bounded generation should use `requestTilesAround` + `tick` (or a
   * query entry point, which applies a BuildGate).
   */
  ensureTile(tx: number, tz: number): NavTile {
    return this.buildTile(tx, tz);
  }

  // -------------------------------------------------------------------------
  // Worker-mode generation (async jobs driven by the same queue, with a
  // lifecycle: 'starting' until the snapshot ack, 'ready' after, and a
  // terminal 'failed' state that either falls back inline ('auto') or exposes
  // unavailability ('worker')). A healthy worker is leased while this Nav has
  // outstanding work; when idle for `workerIdleReleaseMs` (no queued or
  // in-flight entries) the lease is released back to the pool while the active
  // mode stays 'worker', and the next work lazily re-acquires through the
  // factory.
  // -------------------------------------------------------------------------

  /** Construct a worker through the injected factory; never throws. */
  private createWorkerViaFactory(): Worker | undefined {
    try {
      const worker = this.workerFactory();
      return worker ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Attach a freshly constructed worker and install its lifecycle handlers. */
  private attachWorker(worker: Worker): void {
    this.worker = worker;
    this.workerState = 'starting';
    this.workerSnapshotRevision = -1;
    this.snapshotAckedRevision = -1;
    this.lastWorkerMessageAt = performance.now();
    this.lastWorkAt = this.lastWorkerMessageAt;
    worker.onmessage = (event) => {
      this.handleWorkerMessageFrom(worker, event.data as WorkerOutboundMessage);
    };
    worker.onerror = (event) => {
      this.handleWorkerTransportFailure(worker, `worker error: ${describeErrorEvent(event)}`);
    };
    worker.onmessageerror = (event) => {
      this.handleWorkerTransportFailure(worker, `worker messageerror: ${describeErrorEvent(event)}`);
    };
  }

  /** Detach and terminate the current worker, releasing in-flight capacity. */
  private terminateWorker(): void {
    const worker = this.worker;
    this.worker = undefined;
    this.inFlight = 0;
    if (!worker) return;
    try {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
    } catch {
      // Detaching handlers must not prevent termination.
    }
    try {
      worker.terminate();
    } catch {
      // Termination must not fail disposal/recovery.
    }
  }

  /**
   * Lazily reconstruct a worker lease when the Nav has work again after an
   * idle release. Returns false when the factory cannot provide a worker: in
   * 'auto' mode this settles into inline generation permanently, while in
   * explicit 'worker' mode the failure is exposed through workerUnavailable()
   * and stats().workerError (same semantics as construction failure).
   */
  private ensureWorkerForWork(): boolean {
    if (this.mode !== 'worker') return false;
    if (this.worker && this.workerState !== 'failed') return true;
    if (this.workerState === 'failed') return false;
    const next = this.createWorkerViaFactory();
    if (!next) {
      this.finalizeWorkerFailure(
        'worker unavailable on re-acquire: factory returned no worker (pool exhausted)',
      );
      return false;
    }
    this.attachWorker(next);
    this.recoveryAwaitingSnapshotAck = false;
    return true;
  }

  /**
   * Release a worker lease when this Nav has been idle (no queued or in-flight
   * work) for at least workerIdleReleaseMs. The wrapper's terminate() returns
   * a pooled worker to the shared pool; mode stays 'worker' and the next work
   * lazily re-acquires through the factory.
   */
  private maybeReleaseIdleWorker(): void {
    if (this.disposed || this.mode !== 'worker') return;
    if (!this.worker || this.workerState === 'failed') return;
    if (this.queue.size > 0 || this.inFlight > 0) return;
    const now = performance.now();
    if (now - this.lastWorkAt < this.workerIdleReleaseMs) return;
    this.terminateWorker();
    this.workerState = 'starting';
    this.workerSnapshotRevision = -1;
    this.snapshotAckedRevision = -1;
    this.recoveryAwaitingSnapshotAck = false;
    this.lastWorkAt = now;
  }

  /**
   * True when generation was 'worker' and retries are exhausted: the worker is
   * permanently unavailable and queries must short-circuit honestly instead of
   * queueing or stalling.
   */
  private workerUnavailable(): boolean {
    return this.mode === 'worker' && this.generation === 'worker' && this.workerState === 'failed';
  }

  /**
   * Recovery dispatch gate: after a worker reconstruction, requeued entries
   * only go out once the snapshot for the current revision is acknowledged by
   * the new worker (no cross-worker message interleaving; stale results were
   * discarded by the old worker's termination and stay discarded by revision).
   */
  private workerDispatchBlocked(): boolean {
    if (!this.recoveryAwaitingSnapshotAck) return false;
    if (this.workerSnapshotRevision !== this._revision) return true;
    return this.snapshotAckedRevision < this.workerSnapshotRevision;
  }

  private handleWorkerTransportFailure(worker: Worker, reason: string): void {
    if (this.disposed || this.worker !== worker) return;
    this.handleWorkerFailure(reason, true);
  }

  /**
   * Lazy liveness watchdog (no timers): when outstanding snapshot acks or
   * in-flight tile requests have gone unanswered longer than `workerLivenessMs`
   * since the last worker activity, declare the worker failed. Evaluated on
   * tick() and when a query enters gatedDispatch/corridorFor so a host that
   * pumps ticks or queries never strands permanently.
   */
  private checkWorkerLiveness(allowSyncSnapshot = true): void {
    if (this.disposed || this.mode !== 'worker') return;
    if (!this.worker || this.workerState === 'failed') return;
    const outstandingAck = this.workerSnapshotRevision > this.snapshotAckedRevision;
    if (!outstandingAck && this.inFlight <= 0) return;
    const now = performance.now();
    if (now - this.lastWorkerMessageAt <= this.workerLivenessMs) return;
    this.handleWorkerFailure(
      `worker unresponsive for ${Math.round(now - this.lastWorkerMessageAt)} ms`,
      allowSyncSnapshot,
    );
  }

  /**
   * Worker failure entry point. Terminates the worker, releases in-flight
   * capacity and requeues dispatched entries; retries reconstruction through
   * the factory while retries remain; otherwise enters the terminal state:
   * 'auto' switches the ACTIVE mode to inline permanently, 'worker' drops the
   * stranded queue and exposes the failure on stats().workerError.
   */
  private handleWorkerFailure(reason: string, allowSyncSnapshot = true): void {
    if (this.disposed || this.mode !== 'worker') return;
    if (this.workerState === 'failed' && !this.worker) return;
    this.terminateWorker();
    this.workerSnapshotRevision = -1;
    this.snapshotAckedRevision = -1;
    for (const entry of this.queue.values()) entry.dispatched = false;
    if (this.workerRetryCount < this.maxWorkerRetries) {
      this.workerRetryCount++;
      const next = this.createWorkerViaFactory();
      if (next) {
        this.attachWorker(next);
        this.recoveryAwaitingSnapshotAck = true;
        if (allowSyncSnapshot) {
          try {
            const t0 = performance.now();
            this.postWorkerSnapshot();
            this.buildMs += performance.now() - t0;
          } catch {
            this.terminateWorker();
            this.finalizeWorkerFailure(`${reason}; failed to post recovery snapshot`);
          }
        }
        return;
      }
      // Construction failure during a retry counts as retry exhaustion.
      this.finalizeWorkerFailure(`${reason}; worker reconstruction failed`);
      return;
    }
    this.finalizeWorkerFailure(reason);
  }

  /** Terminal worker failure: expose the reason and settle the active mode. */
  private finalizeWorkerFailure(reason: string): void {
    this.workerState = 'failed';
    this.workerError = reason;
    this.recoveryAwaitingSnapshotAck = false;
    this.workerSnapshotRevision = -1;
    this.snapshotAckedRevision = -1;
    this.inFlight = 0;
    if (this.generation === 'worker') {
      // Stop dispatching and drop stranded entries: nothing can strand.
      this.queue.clear();
      return;
    }
    // 'auto': switch the active generation to inline permanently (no flapping).
    // Queue entries stay pending and drain through the incremental draft path.
    this.mode = 'inline';
    for (const entry of this.queue.values()) {
      entry.dispatched = false;
      entry.draft = undefined;
    }
  }

  /**
   * Extract and post the geometry snapshot for the current revision, ONCE per
   * geometry revision (lazily on the first dispatch after construction or an
   * invalidation). Cold cost includes `surfaces(scene)` construction (~15 ms)
   * which the inline path also pays on its first tile; warm cost is ~0.16 ms.
   * The worker replaces its geometry on receipt (message order guarantees the
   * snapshot precedes any tile dispatched at the same revision).
   */
  private postWorkerSnapshot(): void {
    const worker = this.worker;
    if (!worker) return;
    const snap = extractFacesSnapshot(this.source.scene);
    const msg: WorkerInboundMessage = {
      type: 'snapshot',
      snapshot: {
        revision: this._revision,
        faces: snap.faces,
        water: this.source.zone.environment.water,
      },
    };
    worker.postMessage(msg, { transfer: [snap.faces.buffer as ArrayBuffer] });
    this.workerSnapshotRevision = this._revision;
    this.lastWorkerMessageAt = performance.now();
  }

  /** Post one queued tile to the worker (terrain slice extracted and transferred). */
  private dispatchWorkerEntry(entry: QueueEntry): void {
    const worker = this.worker;
    if (!worker || entry.dispatched) return;
    const slice = extractTerrainSlice(this.source.zone, entry.tx, entry.tz);
    const request = makeTileRequest(this.source.zone, slice, entry.tx, entry.tz);
    const msg: WorkerInboundMessage = { type: 'tile', revision: this._revision, request };
    const transfer: ArrayBuffer[] = [request.heights.buffer as ArrayBuffer];
    if (request.holes) transfer.push(request.holes.buffer as ArrayBuffer);
    worker.postMessage(msg, { transfer });
    entry.dispatched = true;
    entry.revision = this._revision;
    this.inFlight++;
    this.lastWorkAt = performance.now();
    this.lastWorkerMessageAt = this.lastWorkAt;
  }

  /**
   * Worker message integration entry point. Guards on disposal and worker
   * identity so a late message from a terminated/old worker can never publish.
   * Every message (ack, tile result, error envelope) refreshes the liveness
   * clock.
   */
  private handleWorkerMessageFrom(worker: Worker, msg: WorkerOutboundMessage): void {
    if (this.disposed || this.worker !== worker || !msg) return;
    this.lastWorkerMessageAt = performance.now();
    this.lastWorkAt = this.lastWorkerMessageAt;
    try {
      if (msg.type === 'snapshot-ack') {
        this.handleWorkerSnapshotAck(msg.revision);
        return;
      }
      if (msg.type === 'error') {
        this.handleWorkerError(msg);
        return;
      }
      if (msg.type === 'tile') {
        this.handleWorkerTileResult(msg);
      }
    } catch (error) {
      this.handleWorkerFailure(`worker message handling failed: ${describeErrorEvent(error)}`, true);
    }
  }

  private handleWorkerSnapshotAck(revision: number): void {
    if (revision > this.snapshotAckedRevision) this.snapshotAckedRevision = revision;
    if (this.workerState === 'starting') this.workerState = 'ready';
    if (
      this.recoveryAwaitingSnapshotAck &&
      this.workerSnapshotRevision !== -1 &&
      this.snapshotAckedRevision >= this.workerSnapshotRevision
    ) {
      this.recoveryAwaitingSnapshotAck = false;
    }
  }

  /**
   * Worker result integration. A result whose echoed revision is not the
   * current geometry revision is STALE (geometry was invalidated while the
   * worker built it): it is discarded and never published; the entry stays
   * pending and will be re-dispatched against the new snapshot. A current
   * revision result is repacked via `integrateTileResult`, published to the
   * tile cache and its entry cleared.
   */
  private handleWorkerTileResult(msg: Extract<WorkerOutboundMessage, { type: 'tile' }>): void {
    if (!this.worker) return;
    const result = msg.result;
    const key = tileKey(result.tx, result.tz);
    if (this.inFlight > 0) this.inFlight--;
    const entry = this.queue.get(key);
    if (msg.revision !== this._revision) {
      if (entry && entry.dispatched && entry.revision === msg.revision) entry.dispatched = false;
      return;
    }
    if (!entry || !entry.dispatched || entry.revision !== msg.revision) return;
    entry.dispatched = false;
    if (this.tiles.has(key)) {
      this.queue.delete(key);
      return;
    }
    this.tiles.set(key, integrateTileResult(result));
    this.queue.delete(key);
    this.buildCount++;
  }

  /** Handle a structured worker error envelope (snapshot fatal, tile scoped). */
  private handleWorkerError(msg: Extract<WorkerOutboundMessage, { type: 'error' }>): void {
    if (msg.kind === 'snapshot') {
      // The worker cannot generate geometry without a snapshot.
      this.handleWorkerFailure(`snapshot error: ${msg.message}`, true);
      return;
    }
    if (msg.kind !== 'tile') {
      this.handleWorkerFailure(`worker error: ${msg.message}`, true);
      return;
    }
    if (msg.tx === undefined || msg.tz === undefined) {
      this.workerTileErrorTotal++;
      this.handleWorkerFailure(`tile error without identity: ${msg.message}`, true);
      return;
    }
    this.handleWorkerTileError(msg.tx, msg.tz, msg.revision, msg.message);
  }

  /**
   * Tile-level error: resolve the failed entry by identity (tx, tz), release
   * its capacity and retry that entry ONCE; a second error drops it and counts
   * it in `workerTileErrors`. Other entries are unaffected. Exceeding 4 total
   * tile errors is escalated as a systemic worker problem.
   */
  private handleWorkerTileError(tx: number, tz: number, revision: number, _message: string): void {
    this.workerTileErrorTotal++;
    if (this.inFlight > 0) this.inFlight--;
    const key = tileKey(tx, tz);
    const entry = this.queue.get(key);
    if (revision !== this._revision) {
      if (entry && entry.dispatched && entry.revision === revision) entry.dispatched = false;
      this.escalateTileErrors();
      return;
    }
    if (!entry || !entry.dispatched || entry.revision !== revision) {
      this.escalateTileErrors();
      return;
    }
    entry.dispatched = false;
    if (this.tiles.has(key)) {
      this.queue.delete(key);
      this.escalateTileErrors();
      return;
    }
    if (!entry.errorRetried) {
      entry.errorRetried = true;
      this.escalateTileErrors();
      return;
    }
    this.queue.delete(key);
    this.workerTileErrors++;
    this.escalateTileErrors();
  }

  private escalateTileErrors(): void {
    if (this.workerTileErrorTotal > 4) {
      this.handleWorkerFailure(`systemic worker tile errors (${this.workerTileErrorTotal})`, true);
    }
  }

  /**
   * Worker-mode scheduler step: post the due geometry snapshot (once per
   * revision) and dispatch pending entries in priority order (ties nearest
   * the latest query focus) up to the in-flight cap. Dispatching itself is
   * not budget-bound (~0.05 ms per post), so `budgetMs` only guards the
   * one-time snapshot extraction; a tick with a due snapshot may therefore
   * overshoot by that snapshot cost (cold ~15 ms, warm ~0.16 ms). Budget <= 0
   * suppresses a due snapshot (and therefore dispatch) so a zero-budget tick
   * stays free. Returns the number of entries advanced (snapshot posted +
   * tiles dispatched). Never throws.
   */
  private tickWorker(budgetMs: number): number {
    if (this.workerState === 'failed' || this.queue.size === 0) return 0;
    if (!this.worker) {
      // Idle-released lease: lazily re-acquire on demand before dispatching.
      if (this.workerState !== 'starting' || !this.ensureWorkerForWork()) return 0;
      if (!this.worker) return 0;
    }
    const budget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0;
    let advanced = 0;
    if (this.workerSnapshotRevision !== this._revision) {
      if (budget <= 0) return 0;
      try {
        const t0 = performance.now();
        this.postWorkerSnapshot();
        this.buildMs += performance.now() - t0;
      } catch {
        return 0;
      }
      advanced++;
    }
    if (this.workerDispatchBlocked()) return advanced;
    if (this.inFlight >= MAX_INFLIGHT_WORKER) return advanced;
    const entries = [...this.queue.values()];
    const dist = new Map<QueueEntry, number>();
    for (const e of entries) dist.set(e, this.queueDistance(e));
    entries.sort(
      (a, b) => b.priority - a.priority || dist.get(a)! - dist.get(b)! || a.tx - b.tx || a.tz - b.tz,
    );
    for (const e of entries) {
      if (this.inFlight >= MAX_INFLIGHT_WORKER) break;
      if (e.dispatched) continue;
      const key = tileKey(e.tx, e.tz);
      const entry = this.queue.get(key);
      if (!entry || entry.dispatched) continue;
      try {
        this.dispatchWorkerEntry(entry);
        advanced++;
      } catch {
        // Never throw from the frame-loop scheduler: drop the failing entry.
        this.queue.delete(key);
      }
    }
    return advanced;
  }

  /**
   * Worker-mode gated dispatch: queue the missing tile and post it to the
   * worker (cheap). The tile is never available synchronously, so the caller
   * treats it as unavailable exactly like an unfinished inline draft and hits
   * the budget path; it integrates later through the event loop and the next
   * query finds it cached. The one-time snapshot extraction goes through the
   * gate budget: with no remaining budget neither snapshot nor dispatch is
   * performed here (the zero-budget query does ZERO synchronous generation),
   * leaving the entry for tick() to dispatch.
   */
  private gatedDispatch(tx: number, tz: number, gate: BuildGate): NavTile | undefined {
    this.checkWorkerLiveness(gate.usedMs < gate.maxMs);
    if (this.mode !== 'worker') return undefined;
    // Terminal worker failure ('worker' generation): short-circuit without
    // queueing or marking the gate limited, so queries report 'unavailable'
    // rather than stalling on 'budget'.
    if (this.workerState === 'failed') return undefined;
    if (!this.worker) {
      if (this.workerState !== 'starting') return undefined;
      if (!this.ensureWorkerForWork()) {
        // 'auto' recovered inline inside ensureWorkerForWork: continue inline.
        // Explicit 'worker' mode is now terminally failed; mark the gate limited
        // so the in-progress query reports a bounded 'budget' result instead of
        // stalling (workerError carries the reason).
        if (this.mode === 'worker') gate.timeLimited = true;
        return undefined;
      }
      if (!this.worker) return undefined;
    }
    if (gate.builds >= gate.maxTiles) {
      gate.tileLimited = true;
      return undefined;
    }
    const entry = this.queueEntry(tx, tz, QUERY_PRIORITY);
    if (timeLimitReached(gate.deadline)) {
      gate.timeLimited = true;
      gate.deadlineLimited = true;
      return undefined;
    }
    if (this.workerSnapshotRevision !== this._revision) {
      if (gate.usedMs >= gate.maxMs) {
        gate.timeLimited = true;
        return undefined;
      }
      const t0 = performance.now();
      try {
        this.postWorkerSnapshot();
      } catch {
        gate.timeLimited = true;
        return undefined;
      }
      const spent = performance.now() - t0;
      gate.usedMs += spent;
      this.buildMs += spent;
    }
    if (!entry.dispatched) {
      if (this.workerDispatchBlocked()) {
        gate.builds++;
        gate.timeLimited = true;
        return undefined;
      }
      try {
        this.dispatchWorkerEntry(entry);
      } catch {
        gate.timeLimited = true;
        return undefined;
      }
    }
    gate.builds++;
    gate.timeLimited = true;
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Scheduled generation
  // -------------------------------------------------------------------------

  /** Find or create the deduplicated queue entry, raising its priority if needed. */
  private queueEntry(tx: number, tz: number, priority: number): QueueEntry {
    this.lastWorkAt = performance.now();
    const key = tileKey(tx, tz);
    const existing = this.queue.get(key);
    if (existing) {
      if (priority > existing.priority) existing.priority = priority;
      return existing;
    }
    const entry: QueueEntry = { tx, tz, priority, revision: this._revision };
    this.queue.set(key, entry);
    return entry;
  }

  private enqueue(tx: number, tz: number, priority: number): void {
    if (this.workerUnavailable()) return;
    const key = tileKey(tx, tz);
    if (this.tiles.has(key)) return;
    this.queueEntry(tx, tz, priority);
  }

  /**
   * Begin the entry's draft if it has none, enforcing the in-flight cap: when
   * a new draft would exceed MAX_INFLIGHT_DRAFTS, the lowest-priority in-flight
   * draft (ties: farthest from focus) is discarded. Correctness is unaffected
   * because drafts publish nothing; the evicted entry stays pending and
   * rebuilds from current geometry when scheduled again.
   */
  private beginEntryDraft(entry: QueueEntry): void {
    if (entry.draft) return;
    let inflight = 0;
    for (const e of this.queue.values()) if (e.draft) inflight++;
    while (inflight >= MAX_INFLIGHT_DRAFTS) {
      let victim: QueueEntry | undefined;
      let victimDist = -Infinity;
      for (const e of this.queue.values()) {
        if (!e.draft || e === entry) continue;
        const dist = this.queueDistance(e);
        if (
          !victim ||
          e.priority < victim.priority ||
          (e.priority === victim.priority &&
            (dist > victimDist ||
              (dist === victimDist && (e.tx < victim.tx || (e.tx === victim.tx && e.tz < victim.tz)))))
        ) {
          victim = e;
          victimDist = dist;
        }
      }
      if (!victim) break;
      victim.draft = undefined;
      inflight--;
    }
    entry.draft = beginNavTile(this.source, entry.tx, entry.tz);
    entry.revision = this._revision;
  }

  /**
   * Publish a completed draft. Defensive final staleness guard: if the draft
   * was begun at a different geometry revision than the current one, discard
   * its result instead of publishing; the entry remains queued without a draft
   * and will rebuild from current geometry later.
   */
  private finishEntryDraft(entry: QueueEntry): NavTile | undefined {
    const draft = entry.draft;
    if (!draft) return undefined;
    if (entry.revision !== this._revision) {
      entry.draft = undefined;
      return undefined;
    }
    const key = tileKey(entry.tx, entry.tz);
    const tile = finishNavTile(draft);
    this.tiles.set(key, tile);
    this.queue.delete(key);
    this.buildCount++;
    return tile;
  }

  /** Number of tiles waiting for scheduled generation. */
  pending(): number {
    return this.queue.size;
  }

  private queueDistance(entry: { tx: number; tz: number }): number {
    const cx = entry.tx * NAV_TILE + NAV_TILE / 2;
    const cz = entry.tz * NAV_TILE + NAV_TILE / 2;
    return Math.hypot(cx - this.focusX, cz - this.focusZ);
  }

  /**
   * Advance queued tile generation (highest priority first, then nearest to
   * the latest query focus) within the time budget. Each value is generated as
   * an incremental draft stepped in column slices with the elapsed time checked
   * after every slice, so a heavy tile never builds atomically here: the tick
   * returns when the budget is spent, leaving the draft queued (it resumes on
   * the next tick or query). If a tile completes with budget remaining, the
   * next entry is started. Never throws. Returns the number of queue entries
   * advanced (completed tiles plus drafts progressed), which is at least 1 for
   * a non-empty queue and a positive budget.
   *
   * Sub-millisecond budgets (< 1 ms) preserve the legacy single-tile semantics:
   * the highest-priority entry is completed (old tick always built at least one
   * tile for any positive budget) and returned as 1. Budget <= 0 does nothing.
   */
  tick(budgetMs = 4): number {
    this.checkWorkerLiveness(Number.isFinite(budgetMs) && budgetMs > 0);
    if (this.mode === 'worker') {
      this.maybeReleaseIdleWorker();
      return this.tickWorker(budgetMs);
    }
    if (this.queue.size === 0) return 0;
    const budget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0;
    if (budget <= 0) return 0;
    const t0 = performance.now();
    const entries = [...this.queue.values()];
    const dist = new Map<QueueEntry, number>();
    for (const e of entries) dist.set(e, this.queueDistance(e));
    entries.sort(
      (a, b) => b.priority - a.priority || dist.get(a)! - dist.get(b)! || a.tx - b.tx || a.tz - b.tz,
    );
    if (budget < LEGACY_SUB_MS_TICK) {
      const e = entries[0];
      const key = tileKey(e.tx, e.tz);
      try {
        const entry = this.queue.get(key);
        if (!entry) return 0;
        if (!entry.draft) this.beginEntryDraft(entry);
        while (entry.draft && !draftDone(entry.draft)) {
          stepNavTile(entry.draft, this.source, BUILD_SLICE_COLUMNS);
        }
        const tile = entry.draft ? this.finishEntryDraft(entry) : undefined;
        this.buildMs += performance.now() - t0;
        return tile ? 1 : 0;
      } catch {
        // Never throw from the frame-loop scheduler: drop the failing entry.
        this.queue.delete(key);
        return 0;
      }
    }
    const deadline = t0 + budget;
    let advanced = 0;
    for (const e of entries) {
      const key = tileKey(e.tx, e.tz);
      if (!this.queue.has(key)) continue;
      if (performance.now() >= deadline) break;
      try {
        const entry = this.queue.get(key);
        if (!entry) continue;
        if (!entry.draft) {
          const b0 = performance.now();
          this.beginEntryDraft(entry);
          this.buildMs += performance.now() - b0;
        }
        let touched = true;
        while (entry.draft && !draftDone(entry.draft) && performance.now() < deadline) {
          const s0 = performance.now();
          const n = stepNavTile(entry.draft, this.source, BUILD_SLICE_COLUMNS);
          this.buildMs += performance.now() - s0;
          if (n === 0) break;
        }
        if (entry.draft && draftDone(entry.draft)) {
          const f0 = performance.now();
          const tile = this.finishEntryDraft(entry);
          this.buildMs += performance.now() - f0;
          if (tile) touched = true;
        }
        if (touched) advanced++;
      } catch {
        // Never throw from the frame-loop scheduler: drop the failing entry.
        this.queue.delete(key);
      }
    }
    return advanced;
  }

  /** Enqueue missing tiles intersecting the disc around (x, z). */
  requestTilesAround(x: number, z: number, radiusUnits: number, priority = 0): void {
    if (!Number.isFinite(x + z + radiusUnits) || !(radiusUnits >= 0)) return;
    this.focusX = x;
    this.focusZ = z;
    const candidates = this.discTiles(x, z, radiusUnits);
    for (const c of candidates) this.enqueue(c.tx, c.tz, priority);
  }

  private makeGate(maxTiles: number, deadline?: number): BuildGate {
    return {
      maxMs: this.maxBuildMsPerQuery,
      usedMs: 0,
      builds: 0,
      maxTiles: Math.max(0, maxTiles),
      timeLimited: false,
      tileLimited: false,
      deadlineLimited: false,
      ...(deadline !== undefined ? { deadline } : {}),
    };
  }

  /**
   * Build a tile inside a query gate: respects the per-query tile count cap and
   * the build-time budget. Generation is incremental: a missing tile's queued
   * entry gets a draft (begun only when some budget remains) which is stepped
   * in column slices until either the draft completes or the gate's remaining
   * synchronous budget is spent. A completed tile is published and returned; an
   * incomplete draft returns undefined (the query treats the tile as
   * unavailable and hits its budget path) while the draft stays queued and
   * progresses via tick or later queries. With a zero budget no draft is begun.
   */
  private gatedBuild(tx: number, tz: number, gate: BuildGate): NavTile | undefined {
    const key = tileKey(tx, tz);
    const existing = this.tiles.get(key);
    if (existing) return existing;
    if (timeLimitReached(gate.deadline)) {
      gate.timeLimited = true;
      gate.deadlineLimited = true;
      this.queueEntry(tx, tz, QUERY_PRIORITY);
      return undefined;
    }
    if (this.mode === 'worker') {
      const dispatched = this.gatedDispatch(tx, tz, gate);
      if (this.mode === 'worker') return dispatched;
      // 'auto' recovered to inline inside gatedDispatch: continue inline below.
    }
    if (gate.builds >= gate.maxTiles) {
      gate.tileLimited = true;
      return undefined;
    }
    if (gate.usedMs >= gate.maxMs) {
      gate.timeLimited = true;
      this.queueEntry(tx, tz, QUERY_PRIORITY);
      return undefined;
    }
    const entry = this.queueEntry(tx, tz, QUERY_PRIORITY);
    const t0 = performance.now();
    const deadline = t0 + (gate.maxMs - gate.usedMs);
    if (!entry.draft) this.beginEntryDraft(entry);
    while (
      entry.draft &&
      !draftDone(entry.draft) &&
      performance.now() < deadline &&
      !timeLimitReached(gate.deadline)
    ) {
      stepNavTile(entry.draft, this.source, BUILD_SLICE_COLUMNS);
    }
    let tile: NavTile | undefined;
    if (entry.draft && draftDone(entry.draft)) tile = this.finishEntryDraft(entry);
    const spent = performance.now() - t0;
    gate.usedMs += spent;
    this.buildMs += spent;
    if (tile) {
      gate.builds++;
      return tile;
    }
    gate.timeLimited = true;
    if (timeLimitReached(gate.deadline)) gate.deadlineLimited = true;
    return undefined;
  }

  /** Missing tiles intersecting a disc, nearest to the centre first. */
  private discTiles(
    x: number,
    z: number,
    radiusUnits: number,
  ): { tx: number; tz: number; d2: number; contains: boolean }[] {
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
        const xMin = tx * NAV_TILE;
        const xMax = xMin + NAV_TILE;
        const cx = x < xMin ? xMin : x > xMax ? xMax : x;
        const dx = x - cx;
        const d2 = dx * dx + dz * dz;
        if (d2 > r2) continue;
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
    return candidates;
  }

  /**
   * Synchronous build primitive: ensure tiles intersecting the disc around
   * (x, z), building at most `budget` missing tiles immediately (nearest
   * first), ignoring query build-time budgets. Returns the number built in this
   * call. Callers who need bounded generation use `requestTilesAround` + `tick`
   * (or a query entry point, which applies a BuildGate).
   */
  ensureAround(x: number, z: number, radiusUnits: number, budget = 8): number {
    if (!(budget > 0) || !(radiusUnits >= 0)) return 0;
    const candidates = this.discTiles(x, z, radiusUnits);
    let built = 0;
    for (const c of candidates) {
      if (built >= budget) break;
      if (this.tiles.has(tileKey(c.tx, c.tz))) continue;
      this.buildTile(c.tx, c.tz);
      built++;
    }
    return built;
  }

  /** Gated variant of ensureAround used during findPath. */
  private ensureAroundGated(
    x: number,
    z: number,
    radiusUnits: number,
    budget: number,
    gate: BuildGate,
  ): number {
    if (!(budget > 0) || !(radiusUnits >= 0)) return 0;
    const candidates = this.discTiles(x, z, radiusUnits);
    let built = 0;
    for (const c of candidates) {
      if (built >= budget) break;
      if (timeLimitReached(gate.deadline)) {
        gate.timeLimited = true;
        gate.deadlineLimited = true;
        break;
      }
      if (this.tiles.has(tileKey(c.tx, c.tz))) continue;
      if (gate.builds >= gate.maxTiles) {
        gate.tileLimited = true;
        continue;
      }
      if (gate.usedMs >= gate.maxMs) {
        gate.timeLimited = true;
        this.enqueue(c.tx, c.tz, QUERY_PRIORITY);
        continue;
      }
      if (this.gatedBuild(c.tx, c.tz, gate)) built++;
    }
    return built;
  }

  tileAt(x: number, z: number): NavTile | undefined {
    const tx = Math.floor(x / NAV_TILE);
    const tz = Math.floor(z / NAV_TILE);
    return this.tiles.get(tileKey(tx, tz));
  }

  // -------------------------------------------------------------------------
  // Dynamic blockers and geometry invalidation
  // -------------------------------------------------------------------------

  /** Add a query-time blocker; returns its reference id. */
  addBlocker(bounds: BlockerBounds): number {
    const ref = this.nextBlockerRef++;
    this.blockerMap.set(ref, {
      minX: bounds.minX,
      maxX: bounds.maxX,
      minZ: bounds.minZ,
      maxZ: bounds.maxZ,
      minY: bounds.minY,
      maxY: bounds.maxY,
    });
    this.rebuildBlockerList();
    this._blockerRevision++;
    return ref;
  }

  /** Remove a blocker by reference id; returns true when it existed. */
  removeBlocker(ref: number): boolean {
    if (!this.blockerMap.delete(ref)) return false;
    this.rebuildBlockerList();
    this._blockerRevision++;
    return true;
  }

  /** Live blocker bounds (diagnostics). */
  blockers(): BlockerBounds[] {
    return this.blockerList.map((b) => ({ ...b }));
  }

  private rebuildBlockerList(): void {
    this.blockerList = [...this.blockerMap.values()];
  }

  /**
   * True when a column-centre floor span conflicts with a live blocker: the
   * column centre XZ lies inside the blocker rect and the span
   * [floor, floor + height) overlaps the blocker Y range [minY, maxY).
   */
  private spanHitsBlocker(cx: number, cz: number, floor: number, height: number): boolean {
    const list = this.blockerList;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (cx < b.minX || cx > b.maxX || cz < b.minZ || cz > b.maxZ) continue;
      if (floor < b.maxY && floor + height > b.minY) return true;
    }
    return false;
  }

  /**
   * Profile validity of a span including live blockers (query-time truth). The
   * blocker predicate is the column centre XZ inside the blocker rect and
   * [floor, floor + height) overlapping [minY, maxY); portal endpoint filtering
   * uses this exact same predicate.
   */
  private spanOk(tile: NavTile, col: number, i: number, p: MovementProfile): boolean {
    if (!geometrySpanOk(tile, col, i, p)) return false;
    if (this.blockerList.length === 0) return true;
    const floor = spanFloor(tile, col, i);
    return !this.spanHitsBlocker(columnX(tile, col), columnZ(tile, col), floor, p.height);
  }

  /** Blocker test for one portal endpoint span (same predicate as spanOk). */
  private endpointBlocked(endpoint: { x: number; z: number; floor: number }, height: number): boolean {
    return this.spanHitsBlocker(endpoint.x, endpoint.z, endpoint.floor, height);
  }

  /**
   * True when the straight XZ segment a→b intersects a live blocker's XZ rect
   * at an overlapping height range. Used so smoothing / verification never
   * shortcuts a verified path through a query-time blocker.
   */
  private segmentHitsBlocker(a: Point, b: Point, p: MovementProfile): boolean {
    const list = this.blockerList;
    if (list.length === 0) return false;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lowY = Math.min(a.y, b.y);
    const highY = Math.max(a.y, b.y) + p.height;
    for (let i = 0; i < list.length; i++) {
      const blk = list[i];
      if (!(lowY < blk.maxY && highY > blk.minY)) continue;
      let t0 = 0;
      let t1 = 1;
      if (Math.abs(dx) < 1e-12) {
        if (a.x < blk.minX || a.x > blk.maxX) continue;
      } else {
        let ta = (blk.minX - a.x) / dx;
        let tb = (blk.maxX - a.x) / dx;
        if (ta > tb) {
          const tmp = ta;
          ta = tb;
          tb = tmp;
        }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) continue;
      }
      if (Math.abs(dz) < 1e-12) {
        if (a.z < blk.minZ || a.z > blk.maxZ) continue;
      } else {
        let ta = (blk.minZ - a.z) / dz;
        let tb = (blk.maxZ - a.z) / dz;
        if (ta > tb) {
          const tmp = ta;
          ta = tb;
          tb = tmp;
        }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Drop cached tiles whose CLEARANCE-expanded rectangle intersects the changed
   * bounds (all tiles when `bounds` is omitted), bump the geometry revision, and
   * invalidate portal caches + corridor LRU. Tiles rebuild lazily on demand.
   *
   * `prepareColumnMasks` and clearance rays sample faces up to CLEARANCE_LIMIT
   * outside a tile's own bounds, so a geometry change just outside a tile can
   * still alter that tile's data; disposal is therefore expanded by the
   * clearance reach (+0.01 safety) on each side. For a moving/edited solid pass
   * both its previous and new bounds: the union of both affected regions is
   * disposed.
   */
  invalidateGeometry(bounds?: GeometryBounds, previousBounds?: GeometryBounds): void {
    if (!bounds) {
      for (const tile of this.tiles.values()) disposeTile(tile);
      this.tiles.clear();
    } else {
      const regions: GeometryBounds[] = [bounds];
      if (previousBounds) regions.push(previousBounds);
      const normalized = regions.map((b) => ({
        minX: Math.min(b.minX, b.maxX),
        maxX: Math.max(b.minX, b.maxX),
        minZ: Math.min(b.minZ, b.maxZ),
        maxZ: Math.max(b.minZ, b.maxZ),
      }));
      for (const [key, tile] of [...this.tiles]) {
        const tileMinX = tile.originX - INVALIDATE_REACH;
        const tileMaxX = tile.originX + NAV_TILE + INVALIDATE_REACH;
        const tileMinZ = tile.originZ - INVALIDATE_REACH;
        const tileMaxZ = tile.originZ + NAV_TILE + INVALIDATE_REACH;
        let hit = false;
        for (const b of normalized) {
          if (tileMaxX < b.minX || tileMinX > b.maxX || tileMaxZ < b.minZ || tileMinZ > b.maxZ) {
            continue;
          }
          hit = true;
          break;
        }
        if (!hit) continue;
        disposeTile(tile);
        this.tiles.delete(key);
      }
    }
    this._revision++;
    // Never publish stale geometry: every in-flight draft begun at an older
    // revision is discarded. Its queue entry remains pending and rebuilds
    // fresh from the current geometry when scheduled again.
    for (const entry of this.queue.values()) {
      if (entry.draft && entry.revision !== this._revision) entry.draft = undefined;
      // Worker mode: in-flight results echo their request revision and
      // self-discard on arrival; entries become dispatchable against the new
      // revision's snapshot. A new geometry revision also resets the per-entry
      // tile-error retry allowance.
      if (entry.dispatched) entry.dispatched = false;
      entry.errorRetried = false;
    }
    for (const cache of this.connectivity.values()) cache.sync(this._revision);
    this.corridorLru.clear();
  }

  // -------------------------------------------------------------------------
  // Hierarchical corridor routing
  // -------------------------------------------------------------------------

  private cacheFor(p: MovementProfile): BlockerFilteredCache {
    const key = p.name;
    let cache = this.connectivity.get(key);
    if (!cache) {
      cache = new BlockerFilteredCache(
        p,
        () => this.blockerList.length > 0,
        (endpoint, height) => this.endpointBlocked(endpoint, height),
      );
      cache.sync(this._revision);
      this.connectivity.set(key, cache);
    }
    return cache;
  }

  /**
   * Resolve an endpoint's level identity inside the connectivity cache for its
   * tile: the level whose [minFloor, maxFloor] range contains `y`, else the
   * nearest level (same rule as the corridor search). When the tile is not yet
   * built the level is unresolvable, so the snapped endpoint y quantized to
   * 0.25 units is used instead — corridor cache entries are never shared across
   * different endpoint elevations.
   */
  private endpointLevelTag(p: MovementProfile, tile: NavTile | undefined, y: number): string {
    if (!tile) return 'y' + Math.round(y * 4);
    const levels = this.cacheFor(p).levels(tile);
    const limit = Math.min(levels.length, CORRIDOR_LEVEL_CAP);
    let best = -1;
    let bestRange = Infinity;
    let bestFloorDelta = Infinity;
    for (let i = 0; i < limit; i++) {
      const level = levels[i];
      let range = 0;
      if (y < level.minFloor) range = level.minFloor - y;
      else if (y > level.maxFloor) range = y - level.maxFloor;
      const floorDelta = Math.abs(level.floor - y);
      if (
        best < 0 ||
        range < bestRange - EPS ||
        (Math.abs(range - bestRange) <= EPS &&
          (floorDelta < bestFloorDelta - EPS ||
            (Math.abs(floorDelta - bestFloorDelta) <= EPS && i < best)))
      ) {
        best = i;
        bestRange = range;
        bestFloorDelta = floorDelta;
      }
    }
    return best >= 0 ? 'l' + best : 'y' + Math.round(y * 4);
  }

  private corridorKey(p: MovementProfile, from: Point, to: Point): string {
    const startTx = Math.floor(from.x / NAV_TILE);
    const startTz = Math.floor(from.z / NAV_TILE);
    const goalTx = Math.floor(to.x / NAV_TILE);
    const goalTz = Math.floor(to.z / NAV_TILE);
    const startTag = this.endpointLevelTag(p, this.tiles.get(tileKey(startTx, startTz)), from.y);
    const goalTag = this.endpointLevelTag(p, this.tiles.get(tileKey(goalTx, goalTz)), to.y);
    return `${p.name}|${this._revision}|${this._blockerRevision}|${startTx},${startTz},${startTag}|${goalTx},${goalTz},${goalTag}`;
  }

  private corridorLruGet(key: string): CorridorResult | undefined {
    const hit = this.corridorLru.get(key);
    if (!hit) return undefined;
    this.corridorLru.delete(key);
    this.corridorLru.set(key, hit);
    return hit;
  }

  private corridorLruSet(key: string, result: CorridorResult): void {
    this.corridorLru.delete(key);
    this.corridorLru.set(key, result);
    while (this.corridorLru.size > CORRIDOR_CACHE_SIZE) {
      const oldest = this.corridorLru.keys().next().value;
      if (oldest === undefined) break;
      this.corridorLru.delete(oldest);
    }
  }

  private runCorridorSearch(
    fromPt: Point,
    toPt: Point,
    p: MovementProfile,
    gate: BuildGate,
    maxExpansions?: number,
  ): CorridorResult {
    const cache = this.cacheFor(p);
    const accessor: TileAccessor = {
      getTile: (tx, tz) => this.tiles.get(tileKey(tx, tz)),
      buildTile: (tx, tz) => this.gatedBuild(tx, tz, gate),
    };
    return findTileCorridor(accessor, cache, fromPt, toPt, {
      maxTileBuilds: this.maxTileBuilds,
      ...(maxExpansions !== undefined ? { maxExpansions } : {}),
    });
  }

  /**
   * Diagnostic corridor lookup for the overlay: runs (or reuses) the same
   * corridor search findPath uses. Goes through the same BuildGate / per-query
   * build-time budget as findPath: builds are bounded synchronously, and beyond
   * the budget missing tiles are enqueued and the result is `budget`. Only
   * successful (`found`) corridors are cached, keyed by endpoint levels.
   */
  corridorFor(
    from: Point,
    to: Point,
    profileName?: string,
    opts?: { maxExpansions?: number; timeLimitMs?: number },
  ): CorridorResult {
    const p = profile(profileName);
    const deadline =
      opts?.timeLimitMs !== undefined && opts.timeLimitMs >= 0
        ? performance.now() + opts.timeLimitMs
        : undefined;
    const gate = this.makeGate(this.maxTilesPerQuery, deadline);
    this.focusX = from.x;
    this.focusZ = from.z;
    this.checkWorkerLiveness(gate.usedMs < gate.maxMs);
    if (this.workerUnavailable()) return { status: 'budget', corridor: [], levels: [] };
    if (timeLimitReached(deadline)) return { status: 'budget', corridor: [], levels: [] };
    const limited = () => gate.timeLimited || gate.tileLimited || gate.builds >= gate.maxTiles;
    const snapBudget = () => Math.min(CLOSEST_BUILD_BUDGET, Math.max(0, gate.maxTiles - gate.builds));
    const fromPt = this.snap(from, p, snapBudget(), gate);
    if (!fromPt && (limited() || timeLimitReached(deadline))) {
      return { status: 'budget', corridor: [], levels: [] };
    }
    const toPt = fromPt ? this.snap(to, p, snapBudget(), gate) : undefined;
    if (!toPt && (limited() || timeLimitReached(deadline))) {
      return { status: 'budget', corridor: [], levels: [] };
    }
    const startPt = fromPt ?? from;
    const goalPt = toPt ?? to;
    const key = this.corridorKey(p, startPt, goalPt);
    const cached = this.corridorLruGet(key);
    if (cached) return cached;
    if (timeLimitReached(deadline)) return { status: 'budget', corridor: [], levels: [] };
    const result = this.runCorridorSearch(startPt, goalPt, p, gate, opts?.maxExpansions);
    if (timeLimitReached(deadline)) return { status: 'budget', corridor: [], levels: [] };
    if (result.status === 'found') this.corridorLruSet(key, result);
    return result;
  }

  /** Internal snapping search with a bounded number of tile builds. */
  private snap(
    point: Point,
    p: MovementProfile,
    buildBudget: number,
    gate: BuildGate,
    opts?: {
      strictElevation?: boolean;
      maxHorizontal?: number;
      maxAbove?: number;
      maxBelow?: number;
    },
  ): Point | undefined {
    let remaining = Math.max(0, buildBudget);
    const strict = opts?.strictElevation === true;
    const maxHorizontal = opts?.maxHorizontal ?? (strict ? 2.0 : Infinity);
    const maxAbove = opts?.maxAbove ?? (strict ? SNAP_MAX_ABOVE : Infinity);
    const maxBelow = opts?.maxBelow ?? (strict ? SNAP_MAX_BELOW : Infinity);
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
      if (strict && dh > maxHorizontal + EPS) return;
      if (best && dh > bestDist + EPS) return;
      for (let i = 0; i < n; i++) {
        if (!this.spanOk(tile, col, i, p)) continue;
        const floor = spanFloor(tile, col, i);
        const floorDelta = floor - point.y;
        if (strict && (floorDelta < -maxAbove - EPS || floorDelta > maxBelow + EPS)) continue;
        const dy = Math.abs(floorDelta);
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
      if (timeLimitReached(gate.deadline)) {
        gate.timeLimited = true;
        gate.deadlineLimited = true;
        break;
      }
      // Lower bound on horizontal distance for any column in ring r or beyond.
      const lb = (r - 0.5) * NAV_CELL;
      if (best && bestDist < lb - EPS) break;
      if (strict && lb > maxHorizontal + EPS) break;
      if (remaining > 0) {
        const built = this.ensureAroundGated(point.x, point.z, r * NAV_CELL + NAV_TILE, remaining, gate);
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
    if (best && strict && bestDist > maxHorizontal + EPS) return undefined;
    return best;
  }

  /**
   * Cheap standable-point sampling. Tolerant of elevation (may return a span at
   * a different level) but keeps the horizontal search bounded and never throws.
   * Generated tiles are bounded by a per-query BuildGate (same budget semantics
   * as findPath); tiles beyond the budget are queued and snapping returns
   * undefined.
   */
  closestPoint(point: Point, profileName?: string): Point | undefined {
    this.checkWorkerLiveness(false);
    if (this.workerUnavailable()) return undefined;
    const gate = this.makeGate(this.maxTilesPerQuery);
    return this.snap(point, profile(profileName), CLOSEST_BUILD_BUDGET, gate);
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
   * Walk a straight segment with the real movement primitive. Every segment
   * must end essentially on the target point (horizontal residual <= 1e-6,
   * closed with a few extra substeps if needed) and with vertical agreement
   * with the target waypoint; Y follows whatever `walk()` actually returns.
   */
  private segmentWalkable(
    a: Point,
    b: Point,
    p: MovementProfile,
    budget: WalkBudget,
    deadline?: number,
  ): SegmentOutcome {
    if (timeLimitReached(deadline)) {
      return { status: 'time', end: { x: a.x, y: a.y, z: a.z } };
    }
    if (this.blockerList.length > 0 && this.segmentHitsBlocker(a, b, p)) {
      return { status: 'fail', end: { x: a.x, y: a.y, z: a.z } };
    }
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const dist = Math.hypot(dx, dz);
    const verticalTolerance = Math.max(0.3, p.stepUp);
    const cur = { x: a.x, y: a.y, z: a.z };
    const zone = this.source.zone;
    const scene = this.source.scene;

    if (dist > 1e-6) {
      const steps = Math.max(1, Math.ceil(dist / SUBSTEP));
      for (let k = 1; k <= steps; k++) {
        if (budget.used >= budget.cap) return { status: 'cap', end: cur };
        if ((k & 15) === 0 && timeLimitReached(deadline)) return { status: 'time', end: cur };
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
      }
    }

    // Close any remaining horizontal residual honestly instead of accepting a
    // loose arrival tolerance; a collider the tile grid cannot see must fail.
    let residual = Math.hypot(b.x - cur.x, b.z - cur.z);
    if (residual > 1e-6) {
      if (residual > ARRIVAL_TOLERANCE + EPS) return { status: 'fail', end: cur };
      const sx = cur.x;
      const sz = cur.z;
      const rdx = b.x - sx;
      const rdz = b.z - sz;
      const extra = Math.min(4, Math.max(1, Math.ceil(residual / SUBSTEP)));
      for (let k = 1; k <= extra; k++) {
        if (budget.used >= budget.cap) return { status: 'cap', end: cur };
        if (timeLimitReached(deadline)) return { status: 'time', end: cur };
        const t = k / extra;
        const nx = sx + rdx * t;
        const nz = sz + rdz * t;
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
      }
      residual = Math.hypot(b.x - cur.x, b.z - cur.z);
    }
    if (residual > 1e-6) return { status: 'fail', end: cur };
    return {
      status: Math.abs(cur.y - b.y) <= verticalTolerance ? 'ok' : 'fail',
      end: cur,
    };
  }

  private smoothAndVerify(
    gridPts: Point[],
    p: MovementProfile,
    startPt: Point,
    deadline?: number,
  ): {
    status: PathStatus;
    points: Point[];
    /** True when a `budget` status was caused by the query deadline cutting this pass. */
    timeLimited: boolean;
  } {
    let deadlineCut = false;
    if (timeLimitReached(deadline)) {
      const first = gridPts.length ? gridPts[0] : startPt;
      return { status: 'budget', points: [first], timeLimited: true };
    }
    // Greedy shortcut.
    const smoothBudget: WalkBudget = { used: 0, cap: WALK_STEP_CAP };
    const smoothed: Point[] = [];
    let capHit = false;
    let timeHit = false;
    for (let i = 0; i < gridPts.length;) {
      if (timeLimitReached(deadline)) {
        timeHit = true;
        deadlineCut = true;
        break;
      }
      smoothed.push(gridPts[i]);
      if (i === gridPts.length - 1) break;
      let next = i + 1;
      for (let j = gridPts.length - 1; j >= i + 2; j--) {
        const r = this.segmentWalkable(gridPts[i], gridPts[j], p, smoothBudget, deadline);
        if (r.status === 'time') {
          timeHit = true;
          deadlineCut = true;
          break;
        }
        if (r.status === 'cap') {
          capHit = true;
          break;
        }
        if (r.status === 'ok') {
          next = j;
          break;
        }
      }
      if (timeHit) break;
      if (capHit) {
        for (let k = i + 1; k < gridPts.length; k++) smoothed.push(gridPts[k]);
        break;
      }
      i = next;
    }
    if (!smoothed.length) smoothed.push(gridPts.length ? gridPts[0] : startPt);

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
    // Thread the actual simulated position across segments (including observed
    // height); segmentWalkable closes residuals so the walker really lands on
    // the declared waypoint rather than having it overwritten.
    let simulated: Point = { ...points[0] };
    for (let i = 0; i + 1 < points.length; i++) {
      if (timeLimitReached(deadline)) {
        status = 'budget';
        deadlineCut = true;
        points = points.slice(0, i + 1);
        break;
      }
      const r = this.segmentWalkable(simulated, points[i + 1], p, verifyBudget, deadline);
      if (r.status === 'time') {
        status = 'budget';
        deadlineCut = true;
        points = points.slice(0, i + 1);
        break;
      }
      if (r.status !== 'ok') {
        status = 'partial';
        points = points.slice(0, i + 1);
        if (!points.length) points = [startPt];
        break;
      }
      simulated = r.end;
    }
    if (!points.length) points = [startPt];
    // A deadline that cut smoothing/verification can never report arrival as
    // proven; the verified prefix stays a bounded 'budget' result.
    if (timeHit && status === 'complete') {
      status = 'budget';
      deadlineCut = true;
      points = points.slice(0, 1);
    }
    return { status, points, timeLimited: deadlineCut };
  }

  findPath(
    from: Point,
    to: Point,
    profileName?: string,
    opts?: { maxExpansions?: number; timeLimitMs?: number },
  ): PathResult {
    // Lazy liveness check on query entry (deferred snapshot sync: a query
    // never does synchronous generation work just because a worker died).
    this.checkWorkerLiveness(false);
    if (this.workerUnavailable()) {
      return { status: 'unavailable', points: [], expansions: 0, tiles: 0 };
    }
    const p = profile(profileName);
    const buildsStart = this.buildCount;
    const maxTiles = Math.max(0, this.maxTilesPerQuery);
    const deadline =
      opts?.timeLimitMs !== undefined && opts.timeLimitMs >= 0
        ? performance.now() + opts.timeLimitMs
        : undefined;
    const gate = this.makeGate(maxTiles, deadline);
    this.focusX = from.x;
    this.focusZ = from.z;
    const tilesUsed = () => this.buildCount - buildsStart;
    /**
     * The query's wall-clock deadline fired (now or earlier through the build
     * gate). Budget results caused by a deadline cut report `timeLimited: true`
     * so callers can grow the time slice; expansion/radius/tile limits alone do
     * not.
     */
    const deadlineCut = () => timeLimitReached(deadline) || gate.deadlineLimited;
    const timeLimitedFlag = (): { timeLimited?: boolean } =>
      deadlineCut() ? { timeLimited: true } : {};
    if (timeLimitReached(deadline)) {
      return {
        status: 'budget',
        points: [from],
        expansions: 0,
        tiles: tilesUsed(),
        timeLimited: true,
      };
    }
    const limitedByResources = () =>
      gate.timeLimited || gate.tileLimited || gate.builds >= gate.maxTiles;
    const horizontalArrivalTol = Math.max(CLOSE_ENOUGH, 0.75);
    const verticalArrivalTol = Math.max(0.3, p.stepUp);
    const arrivedAtOriginal = (last: Point): boolean => {
      const dx = last.x - to.x;
      const dz = last.z - to.z;
      // Level hint: the requested Y may be at eye height above the floor.
      const floorDelta = last.y - to.y;
      return (
        dx * dx + dz * dz <= horizontalArrivalTol * horizontalArrivalTol &&
        floorDelta >= -SNAP_MAX_ABOVE - EPS &&
        floorDelta <= SNAP_MAX_BELOW + EPS
      );
    };

    const startPt = this.snap(from, p, Math.min(CLOSEST_BUILD_BUDGET, maxTiles), gate, {
      strictElevation: true,
    });
    if (!startPt) {
      if (timeLimitReached(deadline) || limitedByResources()) {
        return {
          status: 'budget',
          points: [],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      return { status: 'unavailable', points: [], expansions: 0, tiles: tilesUsed() };
    }
    if (timeLimitReached(deadline)) {
      return {
        status: 'budget',
        points: [from],
        expansions: 0,
        tiles: tilesUsed(),
        ...timeLimitedFlag(),
      };
    }
    // The snapped start must be physically connected to the ORIGINAL `from`;
    // never teleport across an obstruction between them.
    const startBudget: WalkBudget = { used: 0, cap: WALK_STEP_CAP };
    let startConnection = this.segmentWalkable(from, startPt, p, startBudget, deadline);
    if (startConnection.status !== 'ok' && Math.abs(from.y - startPt.y) > 1e-6) {
      // `from.y` may be a level hint (eye height); verify the horizontal
      // connection on the resolved start floor.
      const levelBudget: WalkBudget = { used: 0, cap: WALK_STEP_CAP };
      startConnection = this.segmentWalkable(
        { x: from.x, y: startPt.y, z: from.z },
        startPt,
        p,
        levelBudget,
        deadline,
      );
    }
    if (startConnection.status !== 'ok') {
      if (startConnection.status === 'time' || timeLimitReached(deadline)) {
        return {
          status: 'budget',
          points: [from],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      if (gate.timeLimited || gate.tileLimited) {
        return {
          status: 'budget',
          points: [],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      return { status: 'partial', points: [], expansions: 0, tiles: tilesUsed() };
    }
    const usedByStart = gate.builds;
    const goalPt = this.snap(
      to,
      p,
      Math.min(CLOSEST_BUILD_BUDGET, Math.max(0, maxTiles - usedByStart)),
      gate,
      { strictElevation: true },
    );
    if (!goalPt) {
      if (timeLimitReached(deadline) || limitedByResources()) {
        return {
          status: 'budget',
          points: [from],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      return { status: 'unavailable', points: [], expansions: 0, tiles: tilesUsed() };
    }
    if (timeLimitReached(deadline)) {
      return {
        status: 'budget',
        points: [from],
        expansions: 0,
        tiles: tilesUsed(),
        ...timeLimitedFlag(),
      };
    }

    const directDx = goalPt.x - startPt.x;
    const directDz = goalPt.z - startPt.z;
    if (Math.hypot(directDx, directDz) <= CLOSE_ENOUGH) {
      if (Math.abs(startPt.y - goalPt.y) <= verticalArrivalTol) {
        const directBudget: WalkBudget = { used: 0, cap: WALK_STEP_CAP };
        const direct = this.segmentWalkable(startPt, goalPt, p, directBudget, deadline);
        if (direct.status === 'time') {
          return {
            status: 'budget',
            points: [from],
            expansions: 0,
            tiles: tilesUsed(),
            ...timeLimitedFlag(),
          };
        }
        if (direct.status === 'ok') {
          const coincide =
            Math.abs(startPt.x - goalPt.x) < EPS &&
            Math.abs(startPt.y - goalPt.y) < EPS &&
            Math.abs(startPt.z - goalPt.z) < EPS;
          const points = coincide ? [from, startPt] : [from, startPt, goalPt];
          const lastPt = coincide ? startPt : goalPt;
          return {
            status: arrivedAtOriginal(lastPt) ? 'complete' : 'partial',
            points,
            expansions: 0,
            tiles: tilesUsed(),
          };
        }
      }
    }

    // Hierarchical corridor routing for long queries: constrain the local A*
    // to the tile corridor (+ one-tile padding ring) found at tile level. The
    // hierarchy is an OPTIMISATION, not a reachability proof: a 'blocked' or
    // 'budget' corridor falls through to an unconstrained local search within
    // the remaining query budget, so only an exhaustive unconstrained local
    // search can conclude 'unreachable'. Only successful ('found') corridors are
    // cached, and the key includes endpoint levels.
    let corridorSet: Set<string> | null = null;
    if (Math.hypot(goalPt.x - startPt.x, goalPt.z - startPt.z) > this.corridorThreshold * NAV_TILE) {
      if (timeLimitReached(deadline)) {
        return {
          status: 'budget',
          points: [from],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      const ckey = this.corridorKey(p, startPt, goalPt);
      let corridor = this.corridorLruGet(ckey);
      if (!corridor) {
        corridor = this.runCorridorSearch(startPt, goalPt, p, gate);
        if (corridor.status === 'found') this.corridorLruSet(ckey, corridor);
        if (timeLimitReached(deadline)) {
          return {
            status: 'budget',
            points: [from],
            expansions: 0,
            tiles: tilesUsed(),
            ...timeLimitedFlag(),
          };
        }
      }
      if (corridor.status === 'found') {
        corridorSet = new Set<string>();
        for (const t of corridor.corridor) {
          for (let dz = -CORRIDOR_PADDING_TILES; dz <= CORRIDOR_PADDING_TILES; dz++)
            for (let dx = -CORRIDOR_PADDING_TILES; dx <= CORRIDOR_PADDING_TILES; dx++)
              corridorSet.add(tileKey(t.tx + dx, t.tz + dz));
        }
      }
      // 'blocked' / 'budget': leave corridorSet null so the unconstrained
      // local search decides.
    }

    const startGx = Math.floor(startPt.x / NAV_CELL);
    const startGz = Math.floor(startPt.z / NAV_CELL);
    const startTx = Math.floor(startGx / TILE_COLUMNS);
    const startTz = Math.floor(startGz / TILE_COLUMNS);
    const startTile = this.tiles.get(tileKey(startTx, startTz));
    if (!startTile) {
      if (timeLimitReached(deadline) || limitedByResources()) {
        return {
          status: 'budget',
          points: [from],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      return { status: 'unavailable', points: [], expansions: 0, tiles: tilesUsed() };
    }
    const startCol =
      (startGz - startTz * TILE_COLUMNS) * TILE_COLUMNS + (startGx - startTx * TILE_COLUMNS);
    let startSpan = -1;
    let startBestDy = Infinity;
    let startBestFloor = Infinity;
    const startCount = spanCount(startTile, startCol);
    for (let i = 0; i < startCount; i++) {
      if (!this.spanOk(startTile, startCol, i, p)) continue;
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
    if (startSpan < 0) return { status: 'unavailable', points: [], expansions: 0, tiles: tilesUsed() };

    const goalGx = Math.floor(goalPt.x / NAV_CELL);
    const goalGz = Math.floor(goalPt.z / NAV_CELL);
    const goalTx = Math.floor(goalGx / TILE_COLUMNS);
    const goalTz = Math.floor(goalGz / TILE_COLUMNS);
    const goalTile = this.tiles.get(tileKey(goalTx, goalTz));
    if (!goalTile) {
      if (timeLimitReached(deadline) || limitedByResources()) {
        return {
          status: 'budget',
          points: [from],
          expansions: 0,
          tiles: tilesUsed(),
          ...timeLimitedFlag(),
        };
      }
      return { status: 'unavailable', points: [], expansions: 0, tiles: tilesUsed() };
    }
    const goalCol = (goalGz - goalTz * TILE_COLUMNS) * TILE_COLUMNS + (goalGx - goalTx * TILE_COLUMNS);
    let goalSpan = -1;
    let goalBestDy = Infinity;
    let goalBestFloor = Infinity;
    const goalCount = spanCount(goalTile, goalCol);
    for (let i = 0; i < goalCount; i++) {
      if (!this.spanOk(goalTile, goalCol, i, p)) continue;
      const floor = spanFloor(goalTile, goalCol, i);
      const dy = Math.abs(floor - goalPt.y);
      if (dy > GOAL_FLOOR_TOLERANCE + EPS) continue;
      if (dy < goalBestDy - EPS || (Math.abs(dy - goalBestDy) <= EPS && floor < goalBestFloor - EPS)) {
        goalBestDy = dy;
        goalBestFloor = floor;
        goalSpan = i;
      }
    }
    if (goalSpan < 0) {
      return { status: 'unavailable', points: [], expansions: 0, tiles: tilesUsed() };
    }
    const maxExpansions = Math.max(0, opts?.maxExpansions ?? this.maxExpansions);
    const costMult = p.cost ?? 1;
    let totalExpansions = 0;

    type LocalOutcome = {
      result: PathResult;
      reachedGoal: boolean;
      limited: boolean;
      /** True when a `budget` outcome was caused (solely or partly) by the deadline. */
      timeLimited: boolean;
    };

    /** One A* search over the local grid, optionally constrained to a tile corridor. */
    const runLocal = (corridor: Set<string> | null, expansionsLeft: number): LocalOutcome => {
      const goalNodeKey = nodeKey(goalGx, goalGz, goalSpan);
      const startKey = nodeKey(startGx, startGz, startSpan);
      const goalH = Math.hypot(startPt.x - goalPt.x, startPt.z - goalPt.z);

      const open = new MinHeap();
      const closed = new Set<number>();
      const bestG = new Map<number, number>();
      const prev = new Map<number, number>();
      bestG.set(startKey, 0);
      open.push({ k: startKey, f: goalH });

      let frontierKey = startKey;
      let frontierH = goalH;
      let expansions = 0;
      let radiusLimited = false;
      let corridorLimited = false;
      let capHit = false;
      let timeHit = false;
      let goalKey = -1;

      // Corner check is a navigation-data optimisation to avoid obvious diagonal
      // squeezing; the physical authority is walk()/advance() verification with
      // lateral clearance probes. So only positive evidence blocks a diagonal:
      // an unavailable orthogonal tile (outside radius / no tile budget) is
      // UNKNOWN and must fail open, never block the edge.
      type OrthoOutcome = 'passable' | 'blocked' | 'unknown';
      const orthoColumnOk = (
        ogx: number,
        ogz: number,
        curFloor: number,
        curCeiling: number,
      ): OrthoOutcome => {
        if (ogx < 0 || ogz < 0 || ogx >= WORLD_COLUMNS || ogz >= WORLD_COLUMNS) return 'blocked';
        const otx = Math.floor(ogx / TILE_COLUMNS);
        const otz = Math.floor(ogz / TILE_COLUMNS);
        if (!this.tileAllowed(otx, otz, startPt, goalPt)) {
          radiusLimited = true;
          return 'unknown';
        }
        const otile = this.tiles.get(tileKey(otx, otz)) ?? this.gatedBuild(otx, otz, gate);
        if (!otile) return 'unknown';
        const ocol = (ogz - otz * TILE_COLUMNS) * TILE_COLUMNS + (ogx - otx * TILE_COLUMNS);
        const ocount = spanCount(otile, ocol);
        for (let oi = 0; oi < ocount; oi++) {
          if (!this.spanOk(otile, ocol, oi, p)) continue;
          const oFloor = spanFloor(otile, ocol, oi);
          const rise = oFloor - curFloor;
          if (rise > p.stepUp + 1e-6 || rise < -p.stepDown - 1e-6) continue;
          const needHead = Math.max(curFloor, oFloor) + p.height - 0.01;
          if (curCeiling < needHead - 1e-6) continue;
          if (spanCeiling(otile, ocol, oi) < needHead - 1e-6) continue;
          return 'passable';
        }
        return 'blocked';
      };

      // A column right in front of a climbable step can have its clearance probe
      // dominated by that low riser. Allow a borderline clearance deficit (within
      // one quantisation step) only when the column borders a compatible step-up
      // span; a real wall has no such rising neighbour and stays blocked.
      const clearanceBorderline = (tile: NavTile, col: number, i: number): boolean => {
        if (spanSlopeDeg(tile, col, i) > p.maxSlope) return false;
        const floor = spanFloor(tile, col, i);
        const ceiling = spanCeiling(tile, col, i);
        if (ceiling - floor < p.height) return false;
        const clearance = spanClearanceAtHeight(tile, col, i, p.height);
        return clearance < p.radius && clearance + CLEARANCE_QUANTUM >= p.radius;
      };
      const hasStepUpNeighbor = (gx: number, gz: number, floor: number): boolean => {
        for (const dir of DIRS) {
          const bx = gx + dir.dx;
          const bz = gz + dir.dz;
          if (bx < 0 || bz < 0 || bx >= WORLD_COLUMNS || bz >= WORLD_COLUMNS) continue;
          const btx = Math.floor(bx / TILE_COLUMNS);
          const btz = Math.floor(bz / TILE_COLUMNS);
          const btile = this.tiles.get(tileKey(btx, btz));
          if (!btile) continue;
          const bcol = (bz - btz * TILE_COLUMNS) * TILE_COLUMNS + (bx - btx * TILE_COLUMNS);
          const bcount = spanCount(btile, bcol);
          for (let bi = 0; bi < bcount; bi++) {
            if (!this.spanOk(btile, bcol, bi, p)) continue;
            const bFloor = spanFloor(btile, bcol, bi);
            const rise = bFloor - floor;
            if (rise > 1e-6 && rise <= p.stepUp + 1e-6) return true;
          }
        }
        return false;
      };

      while (true) {
        if (open.size === 0) break;
        if ((expansions & 15) === 0 && timeLimitReached(deadline)) {
          timeHit = true;
          break;
        }
        const entry = open.pop()!;
        const key = entry.k;
        if (closed.has(key)) continue;
        if (expansions >= expansionsLeft) {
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
        if (key === goalNodeKey) {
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
          if (!this.tileAllowed(ntx, ntz, startPt, goalPt)) {
            radiusLimited = true;
            continue;
          }
          const nKeyStr = tileKey(ntx, ntz);
          if (corridor && !corridor.has(nKeyStr)) {
            corridorLimited = true;
            continue;
          }
          if (dir.dx !== 0 && dir.dz !== 0) {
            if (orthoColumnOk(gx + dir.dx, gz, curFloor, curCeiling) === 'blocked') continue;
            if (orthoColumnOk(gx, gz + dir.dz, curFloor, curCeiling) === 'blocked') continue;
          }
          const ntile = this.tiles.get(nKeyStr) ?? this.gatedBuild(ntx, ntz, gate);
          if (!ntile) continue;
          const ncol = (ngz - ntz * TILE_COLUMNS) * TILE_COLUMNS + (ngx - ntx * TILE_COLUMNS);
          const ncount = spanCount(ntile, ncol);
          if (!ncount) continue;
          const nWorldX = (ngx + 0.5) * NAV_CELL;
          const nWorldZ = (ngz + 0.5) * NAV_CELL;
          const h = Math.hypot(nWorldX - goalPt.x, nWorldZ - goalPt.z);
          for (let si = 0; si < ncount; si++) {
            const targetFloor = spanFloor(ntile, ncol, si);
            if (!this.spanOk(ntile, ncol, si, p)) {
              // A live blocker is definitive: never exempt a blocked span.
              if (
                this.blockerList.length > 0 &&
                this.spanHitsBlocker(columnX(ntile, ncol), columnZ(ntile, ncol), targetFloor, p.height)
              ) {
                continue;
              }
              if (!clearanceBorderline(ntile, ncol, si)) continue;
              if (!hasStepUpNeighbor(ngx, ngz, targetFloor)) continue;
            }
            const nFloor = targetFloor;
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
        gridPts.unshift(from);
        gridPts.push(goalPt);
        const verified = this.smoothAndVerify(gridPts, p, startPt, deadline);
        let status: PathStatus = verified.status;
        if (status === 'complete' && !arrivedAtOriginal(verified.points[verified.points.length - 1])) {
          status = 'partial';
        }
        const timeLimited = status === 'budget' && (verified.timeLimited || timeHit || deadlineCut());
        const result: PathResult = {
          status,
          points: verified.points,
          expansions,
          tiles: tilesUsed(),
          ...(timeLimited ? { timeLimited: true } : {}),
        };
        return {
          result,
          reachedGoal: true,
          limited: false,
          timeLimited,
        };
      }

      if (
        capHit ||
        timeHit ||
        radiusLimited ||
        corridorLimited ||
        gate.tileLimited ||
        gate.timeLimited
      ) {
        const keys = this.chainTo(frontierKey, prev, startKey);
        let pts = this.chainPoints(keys);
        if (!pts.length) pts = [startPt];
        pts.unshift(from);
        const verified = this.smoothAndVerify(pts, p, startPt, deadline);
        const outPts = verified.points.length ? verified.points : [from];
        // A deadline cut is what the caller must grow for; expansion-cap /
        // radius / corridor / tile-pending limits alone are not time-limited.
        const timeLimited = timeHit || verified.timeLimited || deadlineCut();
        return {
          result: {
            status: 'budget',
            points: outPts,
            expansions,
            tiles: tilesUsed(),
            ...(timeLimited ? { timeLimited: true } : {}),
          },
          reachedGoal: false,
          limited: true,
          timeLimited,
        };
      }

      return {
        result: { status: 'unreachable', points: [], expansions, tiles: tilesUsed() },
        reachedGoal: false,
        limited: false,
        timeLimited: false,
      };
    };

    const withTotals = (outcome: LocalOutcome): PathResult => ({
      ...outcome.result,
      expansions: totalExpansions,
      tiles: tilesUsed(),
    });
    const lastHorizontalDistance = (points: Point[]): number => {
      if (!points.length) return Infinity;
      const last = points[points.length - 1];
      return Math.hypot(last.x - to.x, last.z - to.z);
    };

    if (corridorSet) {
      const constrained = runLocal(corridorSet, Math.max(0, maxExpansions - totalExpansions));
      totalExpansions += constrained.result.expansions;
      if (constrained.reachedGoal) return withTotals(constrained);
      // The constrained search did not reach the goal (corridorLimited or
      // resource limits). Make one unconstrained local-search attempt within
      // the remaining query budget before concluding anything.
      const fallback = runLocal(null, Math.max(0, maxExpansions - totalExpansions));
      totalExpansions += fallback.result.expansions;
      if (fallback.reachedGoal) return withTotals(fallback);
      if (!fallback.limited) return withTotals(fallback);
      // Both searches hit limits: report 'budget' with the frontier that got
      // closest to the goal.
      const chosen =
        lastHorizontalDistance(fallback.result.points) <
        lastHorizontalDistance(constrained.result.points)
          ? fallback
          : constrained;
      // Carry whether either search hit the wall-clock deadline (time-limited
      // when a deadline cut contributed; purely expansion/radius limits are not).
      const timeLimited = constrained.timeLimited || fallback.timeLimited || deadlineCut();
      return {
        status: 'budget',
        points: chosen.result.points,
        expansions: totalExpansions,
        tiles: tilesUsed(),
        ...(timeLimited ? { timeLimited: true } : {}),
      };
    }

    const unconstrained = runLocal(null, Math.max(0, maxExpansions - totalExpansions));
    totalExpansions += unconstrained.result.expansions;
    return withTotals(unconstrained);
  }

  checkReachability(
    from: Point,
    to: Point,
    profileName?: string,
    opts?: { maxExpansions?: number; timeLimitMs?: number },
  ): ReachabilityResult {
    const path = this.findPath(from, to, profileName, opts);
    return { reachable: path.status === 'complete', status: path.status, path };
  }

  isReachable(from: Point, to: Point, profileName?: string): boolean {
    return this.checkReachability(from, to, profileName).reachable;
  }

  /** One sampling attempt inside `r` around `point`; enforces the radius after snapping. */
  private sampleCandidate(
    point: Point,
    r: number,
    p: MovementProfile,
    gate: BuildGate,
  ): Point | undefined {
    const angle = Math.random() * Math.PI * 2;
    const dist = r * Math.sqrt(Math.random());
    const target = {
      x: point.x + Math.cos(angle) * dist,
      y: point.y,
      z: point.z + Math.sin(angle) * dist,
    };
    const snapped = this.snap(target, p, CLOSEST_BUILD_BUDGET, gate);
    if (!snapped) return undefined;
    if (Math.hypot(snapped.x - point.x, snapped.z - point.z) > r + EPS) return undefined;
    return snapped;
  }

  randomPointNear(point: Point, radius: number, profileName?: string): Point | undefined {
    this.checkWorkerLiveness(false);
    if (this.workerUnavailable()) return undefined;
    const p = profile(profileName);
    const r = Math.max(0, radius);
    const gate = this.makeGate(this.maxTilesPerQuery);
    for (let attempt = 0; attempt < 24; attempt++) {
      const snapped = this.sampleCandidate(point, r, p, gate);
      if (snapped) return snapped;
    }
    return undefined;
  }

  /**
   * Sample a point near `origin` whose connectivity from `origin` is verified
   * with `findPath` (`complete` only). Exhausting the finite sampling attempt
   * budget does NOT prove the area is unreachable: when no candidate verifies
   * complete, this returns an inconclusive non-complete status (an individual
   * 'budget'/'unavailable' path status when seen, otherwise 'budget'), never
   * 'unreachable'.
   */
  randomReachablePointNear(
    origin: Point,
    radius: number,
    profileName?: string,
    opts?: { attempts?: number; timeLimitMs?: number },
  ): { point?: Point; status: PathStatus; timeLimited?: boolean } {
    const p = profile(profileName);
    const r = Math.max(0, radius);
    const attempts = Math.max(0, opts?.attempts ?? 24);
    const timeLimitMs = opts?.timeLimitMs;
    const deadline =
      timeLimitMs !== undefined && timeLimitMs >= 0 ? performance.now() + timeLimitMs : undefined;
    this.checkWorkerLiveness(false);
    if (this.workerUnavailable()) return { status: 'unavailable' };
    const gate = this.makeGate(this.maxTilesPerQuery, deadline);
    let sawCandidate = false;
    let inconclusive: PathStatus | undefined;
    let inconclusiveTimeLimited = false;
    let cut = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (deadline !== undefined) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          cut = true;
          break;
        }
      }
      const point = this.sampleCandidate(origin, r, p, gate);
      if (!point) {
        if (timeLimitReached(deadline)) {
          cut = true;
          break;
        }
        continue;
      }
      sawCandidate = true;
      let path: PathResult;
      if (deadline !== undefined && timeLimitMs !== undefined) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          cut = true;
          break;
        }
        path = this.findPath(origin, point, profileName, {
          timeLimitMs: Math.min(remaining, timeLimitMs),
        });
      } else {
        path = this.findPath(origin, point, profileName);
      }
      if (path.status === 'complete') return { point, status: 'complete' };
      if (path.status === 'budget' || path.status === 'partial') {
        inconclusive = 'budget';
        if (path.timeLimited === true) inconclusiveTimeLimited = true;
      } else if (path.status === 'unavailable' && inconclusive === undefined) {
        inconclusive = 'unavailable';
      }
      if (timeLimitReached(deadline)) {
        cut = true;
        break;
      }
    }
    if (cut) return { status: 'budget', timeLimited: true };
    if (inconclusive !== undefined) {
      return {
        status: inconclusive,
        ...(inconclusive === 'budget' && inconclusiveTimeLimited ? { timeLimited: true } : {}),
      };
    }
    if (!sawCandidate) {
      const limited = gate.timeLimited || gate.tileLimited || gate.builds >= gate.maxTiles;
      const deadlineLimited = timeLimitReached(deadline) || gate.deadlineLimited;
      return {
        status: limited || deadlineLimited ? 'budget' : 'unavailable',
        ...(deadlineLimited ? { timeLimited: true } : {}),
      };
    }
    // Finite sampling cannot prove there is no reachable point in the disc.
    return { status: 'budget' };
  }

  /**
   * Approximate resident bytes held by hierarchical routing caches: every
   * per-profile ConnectivityCache's level and crossing entries (crossing cost
   * via `crossingsBytes`, level records estimated at ~32 B each) plus the
   * corridor LRU entries (corridor tile steps at ~32 B each). Diagnostic
   * estimate only, not an exact heap measurement.
   */
  hierarchyBytes(): number {
    let bytes = 0;
    for (const cache of this.connectivity.values()) {
      // ConnectivityCache does not expose its entry tables; read the runtime
      // maps defensively so the estimate degrades gracefully if they change.
      const internals = cache as unknown as {
        levelEntries?: Map<string, { levels?: unknown[] }>;
        crossingEntries?: Map<string, { crossings?: PortalCrossing[] }>;
      };
      const levelEntries = internals.levelEntries;
      if (levelEntries && typeof levelEntries.values === 'function') {
        for (const entry of levelEntries.values()) {
          bytes += 64 + (entry?.levels?.length ?? 0) * 32;
        }
      }
      const crossingEntries = internals.crossingEntries;
      if (crossingEntries && typeof crossingEntries.values === 'function') {
        for (const entry of crossingEntries.values()) {
          bytes += 64 + crossingsBytes(entry?.crossings ?? []);
        }
      }
    }
    for (const corridor of this.corridorLru.values()) {
      bytes += 64 + corridor.corridor.length * 32;
    }
    return bytes;
  }

  stats(): NavStats {
    let spans = 0;
    let bytes = 0;
    for (const tile of this.tiles.values()) {
      spans += tile.spans;
      bytes += tileBytes(tile);
    }
    const stats: NavStats = {
      tiles: this.tiles.size,
      spans,
      buildMs: this.buildMs,
      bytes,
      hierarchyBytes: this.hierarchyBytes(),
      mode: this.mode,
      inFlight: this.inFlight,
    };
    if (this.workerError !== undefined) stats.workerError = this.workerError;
    if (this.workerTileErrors > 0) stats.workerTileErrors = this.workerTileErrors;
    return stats;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminateWorker();
    this.workerState = 'failed';
    this.workerError = undefined;
    this.workerTileErrors = 0;
    this.workerTileErrorTotal = 0;
    this.workerRetryCount = 0;
    this.recoveryAwaitingSnapshotAck = false;
    this.workerSnapshotRevision = -1;
    this.snapshotAckedRevision = -1;
    this.lastWorkerMessageAt = 0;
    this.inFlight = 0;
    for (const tile of this.tiles.values()) disposeTile(tile);
    this.tiles.clear();
    // Discard all in-flight generation drafts and queued entries.
    for (const entry of this.queue.values()) entry.draft = undefined;
    this.queue.clear();
    this.blockerMap.clear();
    this.blockerList = [];
    this.connectivity.clear();
    this.corridorLru.clear();
    this.buildMs = 0;
    this.buildCount = 0;
  }
}

export function createNav(source: NavGeometrySource, options?: NavOptions): Nav {
  return new Nav(source, options);
}
