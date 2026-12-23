import type { Point } from '../terrain';

/**
 * Engine-level movement capability set.
 *
 * Profiles are reusable movement configurations referenced by NPC archetypes,
 * navigation queries and the generalized movement primitives. They replace the
 * hardcoded actor dimensions that used to live inside `walk()` (radius skin
 * 0.26/0.28, head probe at 1.68, 46° slope).
 *
 * Note on inherited constants: `walk()`'s `from.y - 0.14` limits downward
 * displacement *per substep* of continuous movement — it is not the maximum
 * traversable drop. `stepDown` below is the navigation-side equivalent and must
 * stay consistent with what the physical movement functions accept.
 */
export type MovementProfile = {
  name: string;
  /** Body radius in units (1 unit = 1 metre) used for horizontal clearance. */
  radius: number;
  /** Standing height; vertical clearance requirement. */
  height: number;
  /** Maximum upward step between connected floors. */
  stepUp: number;
  /** Maximum controlled downward step between connected floors (not a fall). */
  stepDown: number;
  /** Maximum walkable ground slope in degrees. */
  maxSlope: number;
  /** Optional path cost multiplier (higher = avoided). Defaults to 1. */
  cost?: number;
};

/** Query outcome discriminators. Only `complete` confirms arrival; `partial` and `budget` do not. */
export type PathStatus = 'complete' | 'partial' | 'unreachable' | 'budget' | 'unavailable';

export type PathResult = {
  status: PathStatus;
  /** Movement-verified waypoints; empty unless status is `complete` or `partial`. */
  points: Point[];
  /** A* node expansions consumed by the search. */
  expansions: number;
  /** Number of tiles generated or consulted during the query. */
  tiles: number;
  /**
   * True when a `budget` status was caused (solely or partly) by the
   * wall-clock deadline (`timeLimitMs`) rather than only by expansion caps,
   * radius/corridor limits or tile budgets. A larger time slice can make
   * progress on such a query; omitted or false otherwise.
   */
  timeLimited?: boolean;
};

/** Detailed reachability outcome preserving why a path was or was not found. */
export type ReachabilityResult = {
  /** True only when the path status is `complete`. */
  reachable: boolean;
  status: PathStatus;
  path: PathResult;
};

export type NavStats = {
  tiles: number;
  spans: number;
  buildMs: number;
  /** Approximate bytes held by typed-array tile data. */
  bytes: number;
  /**
   * Approximate bytes held by hierarchical routing caches: per-profile
   * connectivity level/crossing entries plus corridor LRU entries. Diagnostic
   * estimate only (not an exact heap measurement).
   */
  hierarchyBytes: number;
  /** Tile generation path in use: 'inline' (main-thread drafts) or 'worker' (async off-thread jobs). */
  mode: 'inline' | 'worker';
  /** Worker-mode requests currently in flight (awaiting results); always 0 in inline mode. */
  inFlight: number;
  /**
   * Terminal worker failure reason (retries exhausted). Present on the stats
   * after generation fell back inline ('auto') or became unavailable ('worker');
   * absent while the worker lifecycle is healthy.
   */
  workerError?: string;
  /** Worker-mode tile entries dropped after their single retry also errored. */
  workerTileErrors?: number;
};
