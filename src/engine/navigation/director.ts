/**
 * Per-zone Navigation Director.
 *
 * Turns movement intentions (`moveToPoint` / `moveToEntity`) into budgeted
 * navigation work and waypoint following:
 *
 * - owned `Nav` with scheduled-only generation (`generation: 'auto'`,
 *   `maxBuildMsPerQuery: 0`): no query ever builds tiles synchronously;
 * - pooled worker lease (bounded across zones, see `worker-pool.ts`);
 * - shared cross-zone sliding-window work budget (`budget.ts`);
 * - request pipeline: bounded per-tick queries, bounded outstanding budgeted
 *   requests, one outstanding request per agent, backoff, partial-path
 *   following with bounded continuation;
 * - waypoint following with the same grounding / `advance()` / transform
 *   write-back semantics as the AI lane's `stepLocomotion()`;
 * - bounded replanning (stuck / displaced / entity target moved /
 *   invalidation) with cooldown and per-intent replan cap;
 * - lightweight separation between moving agents only;
 * - diagnostics and event callbacks.
 *
 * All timing is driven by the caller's `tick(dt)` (sim-time accumulation); no
 * timers are created. `follow()` is caller-driven and may be invoked for
 * entities whose AI lane does not use built-in locomotion.
 */
import { Vector3 } from 'three';
import type { Point } from '../terrain';
import type { Entity, SceneData } from '../scene';
import type { Zone } from '../world';
import { advance, walk } from '../movement';
import { clearSight, settle, support } from '../surfaces';
import { claimNavigationBudget, reconcileNavigationBudget } from './budget';
import { profile } from './profiles';
import { createNav, type GeometryBounds, type Nav } from './query';
import type { MovementProfile, NavStats, PathResult } from './types';
import { acquirePooledNavigationWorker } from './worker-pool';

export type NavIntentKind = 'point' | 'entity';
/** Who owns a navigation intent: the utility AI lane or Lua/plain callers. */
export type NavIntentOwner = 'ai' | 'lua';
export type NavAgentStatus = 'idle' | 'pending' | 'moving' | 'arrived' | 'failed' | 'cancelled';
export type NavFailureReason = 'unreachable' | 'obstructed' | 'displaced' | 'no-data' | 'budget';

export type NavAgentState = {
  entityId: string;
  status: NavAgentStatus;
  /** Owner of the current intent (AI-owned intents are never self-driven). */
  owner: NavIntentOwner;
  /** Optional caller-supplied execution identity echoed on events. */
  token?: string;
  intentKind?: NavIntentKind;
  /** Requested destination for points (caller level preserved); grounded live target for entities. */
  destination?: { x: number; y: number; z: number };
  targetEntityId?: string;
  profileName: string;
  /** Remaining/planned waypoints; `waypoint` is the active index. */
  path: { x: number; y: number; z: number }[];
  waypoint: number;
  stopDistance: number;
  failureReason?: NavFailureReason;
  /** Sim time at which the current pending status began. */
  pendingSince?: number;
  /** Replans performed for this intent (capped per intent). */
  replans: number;
  /** Lifetime findPath calls for this intent (diagnostics). */
  requests: number;
  /** Effective movement speed from the last follow/self-drive or intent opts (units/s). */
  lastSpeed?: number;
};

export type NavEventKind = 'arrived' | 'failed' | 'cancelled' | 'replanned';
export type NavEvent = {
  kind: NavEventKind;
  reason?: string;
  destination?: { x: number; y: number; z: number };
  /** Actual entity position at arrival (present only on 'arrived'). */
  arrival?: { x: number; y: number; z: number };
  /** Owner of the intent this event refers to. */
  owner?: NavIntentOwner;
  /** Optional caller-supplied execution identity for the intent. */
  token?: string;
};

export type NavDirectorOptions = {
  onNavEvent?: (entityId: string, event: NavEvent) => void;
  logger?: (message: string, error?: unknown) => void;
  /** New findPath calls started per tick across agents (default 4). */
  maxPathRequestsPerTick?: number;
  /** Max outstanding budgeted (waiting retry) requests across agents (default 8). */
  maxInFlightRequests?: number;
  /** Budget-result retry backoff when tiles are still pending (default 1000 ms). */
  requestBackoffMs?: number;
  /** Per-agent replan cooldown (default 2000 ms). */
  replanCooldownMs?: number;
  /** Max replans per intent before failure (default 3). */
  maxReplans?: number;
  /** Unreachable / no-data / obstructed failure cooldown (default 5000 ms). */
  unreachableCooldownMs?: number;
  /** Cooldown proximity radius (default 2 units). */
  unreachableDistance?: number;
  /**
   * Max consecutive retries of a constrained `budget` result (a `budget`
   * returned with no pending tiles: expansion cap, radius limit, etc.) before
   * failing with `failureReason: 'budget'`. Default 3 (initial request + 3 retries).
   */
  maxConstrainedRetries?: number;
  /**
   * Upper bound (ms) for the per-query time slice grown across time-limited
   * `budget` retries (a `budget` caused by the query's wall-clock deadline).
   * Slices start at `queryBudgetMs` and double per retry up to this cap.
   * Default 32.
   */
  queryMaxMs?: number;
  /**
   * Max consecutive time-limited `budget` retries before failing with
   * `failureReason: 'budget'`. Independent of `maxConstrainedRetries`, so a
   * time-limited intent makes at most `1 + maxTimeRetries` requests with
   * slices growing from `queryBudgetMs` (doubling) clamped by `queryMaxMs`
   * and the shared budget window (defaults: attempts 16 → 32 → 32 → fail).
   * Default 3 (up to 4 requests).
   */
  maxTimeRetries?: number;
  /** Entity-target drift from the last path waypoint that triggers a replan (default 2.0). */
  entityMoveReplanDistance?: number;
  /** Displacement from the active path segment that triggers a replan (default 1.5). */
  displacementDistance?: number;
  /** Default movement speed when neither a follow() override nor provider supplies one (default 3.6). */
  defaultSpeed?: number;
  /** Default movement profile name (default 'human'). */
  defaultProfile?: string;
  /** Optional speed hook consulted by follow(). */
  speedProvider?: (entityId: string, entity?: Entity) => number | undefined;
  /** Default point-intent stop distance (default 0.7). */
  defaultPointStopDistance?: number;
  /** Default entity-intent stop distance (default 1.8). */
  defaultEntityStopDistance?: number;
  /** Worker pool cap override for this director (default env `INK_NAV_WORKER_CAP` or 4). */
  workerCap?: number;
  /** Explicit worker factory override (diagnostics/tests). */
  workerFactory?: () => Worker | undefined;
  /** Nav limits (defaults: maxExpansions 12000, maxTilesPerQuery 64, tileRadius 64). */
  maxExpansions?: number;
  maxTilesPerQuery?: number;
  tileRadius?: number;
  /** Budget claimed per tick for draining pending tiles (default 4 ms). */
  maxTickNavMs?: number;
  /** Budget claimed per findPath call (initial slice; grows on time-limited budget retries) (default 16 ms). */
  queryBudgetMs?: number;
  /** Max moving neighbors considered per agent in separation (default 6). */
  separationNeighborLimit?: number;
};

export type DirectorStats = {
  agents: number;
  idleAgents: number;
  pendingAgents: number;
  movingAgents: number;
  arrivedAgents: number;
  failedAgents: number;
  cancelledAgents: number;
  requests: number;
  replans: number;
  navPending: number;
  nav: NavStats;
};

type Cooldown = { until: number; x: number; y: number; z: number; verticalTol: number };

type AgentRecord = {
  state: NavAgentState;
  /** Intent-declared movement speed (opts.speed), kept across replans. */
  intentSpeed?: number;
  /** A fresh request should be started when pipeline capacity allows. */
  wantRequest: boolean;
  /** A previous request returned `budget`; waiting for drain or backoff. */
  waiting: boolean;
  /** The waiting budget result had tiles pending (drain shortcut applies). */
  waitingTilesPending: boolean;
  /** Consecutive constrained budget results (no pending tiles) for this intent. */
  constrainedRetries: number;
  /** Per-request time slice (ms) claimed for this intent's next findPath call. */
  sliceMs: number;
  /** Consecutive time-limited budget results for this intent. */
  timeRetries: number;
  /** Consecutive time-limited budget results whose claim was truncated by the
   * shared window (granted < lastSliceAttempted); bounded separately so a
   * contended window waits/retries instead of consuming growth retries. */
  budgetWaits: number;
  /** Slice granted for the in-flight/last request. */
  lastGranted: number;
  /** Slice intended (rec.sliceMs) when the in-flight/last request was issued. */
  lastSliceAttempted: number;
  lastRequestAt: number;
  nextRequestAt: number;
  // Replanning
  lastReplanAt: number;
  pendingTrigger?: string;
  stuckTimer: number;
  // Partial-path continuation
  partialIncomplete: boolean;
  partialExhausted: boolean;
  /** Tick serial in which an external follow() call occurred (or will occur next). */
  externalDriveTick: number;
  /** Tick serial in which the movement routine already ran for this agent. */
  drivenTick: number;
};

const WAYPOINT_REACH_RADIUS = 0.35;
const STUCK_THRESHOLD_SEC = 1.5;
const STUCK_MOVE_FACTOR = 0.15;
const ARRIVAL_MIN_VERTICAL_TOLERANCE = 0.3;
const ARRIVAL_SIGHT_LIFT = 1;
const SEPARATION_MIN_RADIUS = 0.6;
const SEPARATION_FLOOR_TOLERANCE = 1.2;
const INVALIDATE_CLEARANCE_MARGIN = 0.1;
/** Consecutive truncated-claim time-limited budget waits before failing. */
const MAX_TRUNCATED_BUDGET_WAITS = 6;

function cloneDestination(d?: {
  x: number;
  y: number;
  z: number;
}): { x: number; y: number; z: number } | undefined {
  return d ? { x: d.x, y: d.y, z: d.z } : undefined;
}

function cloneState(state: NavAgentState): NavAgentState {
  const out: NavAgentState = {
    entityId: state.entityId,
    status: state.status,
    owner: state.owner,
    profileName: state.profileName,
    path: state.path.map((p) => ({ x: p.x, y: p.y, z: p.z })),
    waypoint: state.waypoint,
    stopDistance: state.stopDistance,
    replans: state.replans,
    requests: state.requests,
  };
  if (state.token !== undefined) out.token = state.token;
  if (state.intentKind !== undefined) out.intentKind = state.intentKind;
  if (state.destination !== undefined) out.destination = cloneDestination(state.destination)!;
  if (state.targetEntityId !== undefined) out.targetEntityId = state.targetEntityId;
  if (state.failureReason !== undefined) out.failureReason = state.failureReason;
  if (state.pendingSince !== undefined) out.pendingSince = state.pendingSince;
  if (state.lastSpeed !== undefined) out.lastSpeed = state.lastSpeed;
  return out;
}

function pointToSegmentDistance(
  p: { x: number; z: number },
  a: { x: number; z: number },
  b: { x: number; z: number },
): number {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const len2 = abx * abx + abz * abz;
  if (len2 < 1e-12) return Math.hypot(p.x - a.x, p.z - a.z);
  let t = ((p.x - a.x) * abx + (p.z - a.z) * abz) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(p.x - (a.x + abx * t), p.z - (a.z + abz * t));
}

function isFinitePoint(p: { x: number; y: number; z: number }): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

/** 2D segment vs axis-aligned rectangle intersection (Liang–Barsky slab clip). */
function segmentIntersectsRect(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dz = bz - az;
  if (Math.abs(dx) < 1e-12) {
    if (ax < minX || ax > maxX) return false;
  } else {
    let ta = (minX - ax) / dx;
    let tb = (maxX - ax) / dx;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }
  if (Math.abs(dz) < 1e-12) {
    if (az < minZ || az > maxZ) return false;
  } else {
    let ta = (minZ - az) / dz;
    let tb = (maxZ - az) / dz;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }
  return true;
}

export class NavDirector {
  private readonly source: { zone: Zone; scene: SceneData };
  private readonly zone: Zone;
  private scene: SceneData;
  private readonly navInstance: Nav;
  /** Optional event hook; may be assigned after construction. */
  onNavEvent?: (entityId: string, event: NavEvent) => void;
  private readonly agents = new Map<string, AgentRecord>();
  private readonly cooldowns = new Map<string, Cooldown>();
  private readonly options: NavDirectorOptions;
  private disposed = false;
  private simTime = 0;
  /**
   * Monotonically increasing tick serial. Incremented at the end of each
   * tick(dt); during a tick it identifies that tick's drive window. follow()
   * calls before tick(dt) (Simulation.step order) mark the same serial that the
   * following tick checks; calls after tick(dt) mark the next window.
   */
  private tickCounter = 0;
  private totalRequests = 0;
  private totalReplans = 0;

  private readonly maxPathRequestsPerTick: number;
  private readonly maxInFlightRequests: number;
  private readonly requestBackoffMs: number;
  private readonly replanCooldownMs: number;
  private readonly maxReplans: number;
  private readonly unreachableCooldownMs: number;
  private readonly unreachableDistance: number;
  private readonly maxConstrainedRetries: number;
  private readonly queryMaxMs: number;
  private readonly maxTimeRetries: number;
  private readonly entityMoveReplanDistance: number;
  private readonly displacementDistance: number;
  private readonly defaultSpeed: number;
  private readonly defaultProfile: string;
  private readonly defaultPointStopDistance: number;
  private readonly defaultEntityStopDistance: number;
  private readonly maxTickNavMs: number;
  private readonly queryBudgetMs: number;
  private readonly separationNeighborLimit: number;

  constructor(zone: Zone, scene: SceneData, options: NavDirectorOptions = {}) {
    this.options = options;
    this.onNavEvent = options.onNavEvent;
    this.zone = zone;
    this.source = { zone, scene };
    this.scene = scene;
    this.maxPathRequestsPerTick = Math.max(0, Math.floor(options.maxPathRequestsPerTick ?? 4));
    this.maxInFlightRequests = Math.max(0, Math.floor(options.maxInFlightRequests ?? 8));
    this.requestBackoffMs = Math.max(0, options.requestBackoffMs ?? 1000);
    this.replanCooldownMs = Math.max(0, options.replanCooldownMs ?? 2000);
    this.maxReplans = Math.max(0, Math.floor(options.maxReplans ?? 3));
    this.unreachableCooldownMs = Math.max(0, options.unreachableCooldownMs ?? 5000);
    this.unreachableDistance = Math.max(0, options.unreachableDistance ?? 2);
    this.maxConstrainedRetries = Math.max(0, Math.floor(options.maxConstrainedRetries ?? 3));
    this.queryMaxMs = Math.max(0, options.queryMaxMs ?? 32);
    this.maxTimeRetries = Math.max(0, Math.floor(options.maxTimeRetries ?? 3));
    this.entityMoveReplanDistance = Math.max(0, options.entityMoveReplanDistance ?? 2.0);
    this.displacementDistance = Math.max(0, options.displacementDistance ?? 1.5);
    this.defaultSpeed =
      options.defaultSpeed !== undefined && options.defaultSpeed > 0 ? options.defaultSpeed : 3.6;
    this.defaultProfile = options.defaultProfile ?? 'human';
    this.defaultPointStopDistance = Math.max(0, options.defaultPointStopDistance ?? 0.7);
    this.defaultEntityStopDistance = Math.max(0, options.defaultEntityStopDistance ?? 1.8);
    this.maxTickNavMs = Math.max(0, options.maxTickNavMs ?? 4);
    this.queryBudgetMs = Math.max(0, options.queryBudgetMs ?? 16);
    this.separationNeighborLimit = Math.max(0, Math.floor(options.separationNeighborLimit ?? 6));
    const workerFactory =
      options.workerFactory ?? (() => acquirePooledNavigationWorker(options.workerCap));
    this.navInstance = createNav(this.source, {
      generation: 'auto',
      maxBuildMsPerQuery: 0,
      maxExpansions: options.maxExpansions ?? 12000,
      maxTilesPerQuery: options.maxTilesPerQuery ?? 64,
      tileRadius: options.tileRadius ?? 64,
      workerFactory,
    });
  }

  /** Diagnostics access to the owned Nav. */
  get nav(): Nav {
    return this.navInstance;
  }

  // -------------------------------------------------------------------------
  // Intent API
  // -------------------------------------------------------------------------

  /**
   * Replace the agent's intent with walking to the point at the caller's exact
   * level (no destination floor substitution; the nav query's level-hint snap
   * validates it). Refused during an unreachable cooldown nearby and when an
   * AI intent would override an active Lua-owned intent.
   */
  moveToPoint(
    entityId: string,
    x: number,
    y: number,
    z: number,
    opts?: { profileName?: string; stopDistance?: number; speed?: number; owner?: NavIntentOwner; token?: string },
  ): boolean {
    if (this.disposed) return false;
    if (!entityId || !Number.isFinite(x + y + z)) return false;
    const owner: NavIntentOwner = opts?.owner ?? 'lua';
    if (!this.canOwnIntent(entityId, owner)) return false;
    const profileName =
      opts?.profileName?.trim() || this.entityProfileName(entityId) || this.defaultProfile;
    if (this.isCoolingDown(entityId, x, y, z, profile(profileName))) return false;
    const stopDistance =
      opts?.stopDistance !== undefined && Number.isFinite(opts.stopDistance)
        ? Math.max(0, opts.stopDistance)
        : this.defaultPointStopDistance;
    this.createIntent(
      entityId,
      'point',
      { x, y, z },
      undefined,
      profileName,
      stopDistance,
      owner,
      opts?.speed,
      opts?.token,
    );
    return true;
  }

  /** Replace the agent's intent with approaching a live entity target. */
  moveToEntity(
    entityId: string,
    targetEntityId: string,
    opts?: { profileName?: string; stopDistance?: number; speed?: number; owner?: NavIntentOwner; token?: string },
  ): boolean {
    if (this.disposed || !entityId || !targetEntityId) return false;
    const owner: NavIntentOwner = opts?.owner ?? 'lua';
    if (!this.canOwnIntent(entityId, owner)) return false;
    const rawTarget = this.entityPosition(targetEntityId);
    if (!rawTarget) return false;
    const target = this.groundPoint(rawTarget.x, rawTarget.z, rawTarget.y);
    const profileName =
      opts?.profileName?.trim() || this.entityProfileName(entityId) || this.defaultProfile;
    if (this.isCoolingDown(entityId, target.x, target.y, target.z, profile(profileName))) return false;
    const stopDistance =
      opts?.stopDistance !== undefined && Number.isFinite(opts.stopDistance)
        ? Math.max(0, opts.stopDistance)
        : this.defaultEntityStopDistance;
    this.createIntent(
      entityId,
      'entity',
      target,
      targetEntityId,
      profileName,
      stopDistance,
      owner,
      opts?.speed,
      opts?.token,
    );
    return true;
  }

  /**
   * Cancel a moving/pending intent; returns true when the status changed.
   * With `owner`, only cancels when the current intent is owned by that owner
   * (returns false otherwise); without it cancels any intent.
   */
  cancel(entityId: string, owner?: NavIntentOwner): boolean {
    if (this.disposed) return false;
    const rec = this.agents.get(entityId);
    if (!rec) return false;
    if (owner !== undefined && rec.state.owner !== owner) return false;
    const status = rec.state.status;
    if (status !== 'moving' && status !== 'pending') return false;
    const destination = cloneDestination(rec.state.destination);
    rec.state.status = 'cancelled';
    rec.state.path = [];
    rec.state.waypoint = 0;
    delete rec.state.pendingSince;
    rec.wantRequest = false;
    rec.waiting = false;
    rec.waitingTilesPending = false;
    rec.pendingTrigger = undefined;
    rec.stuckTimer = 0;
    rec.partialIncomplete = false;
    rec.partialExhausted = false;
    this.emitFor(rec, 'cancelled', destination);
    return true;
  }

  /** Snapshot of an agent's navigation state (undefined when no intent was ever set). */
  state(entityId: string): NavAgentState | undefined {
    const rec = this.agents.get(entityId);
    return rec ? cloneState(rec.state) : undefined;
  }

  /**
   * Resolve the standing floor at world (x, z) from a level hint. Probes only
   * at/below the hint (plus `support`'s small vertical skin): terrain floors
   * resolve through support()'s terrain branch regardless of probe height, and
   * stacked interior floors resolve at or below the hint. Falls back to the
   * hint (or 0) when no floor is found.
   */
  groundPoint(x: number, z: number, hintY = 0): { x: number; y: number; z: number } {
    const hint = Number.isFinite(hintY) ? hintY : 0;
    const floor = support(this.zone, this.scene, { x, y: hint, z }, 90);
    if (floor !== undefined && Number.isFinite(floor)) return { x, y: floor, z };
    return { x, y: hint, z };
  }

  /**
   * Cheap standable-point sample near (x, z) using the reachability-verified
   * `nav.randomReachablePointNear`. Charges the shared query budget and
   * reconciles the actual elapsed time. Never triggers synchronous tile
   * generation: returns undefined while the needed tiles are pending or the
   * candidate cannot be verified reachable (`complete`); pump `tick()` and
   * retry once tiles are ready.
   */
  samplePointNear(
    x: number,
    z: number,
    radius: number,
    profileName?: string,
    yHint?: number,
  ): { x: number; y: number; z: number } | undefined {
    if (this.disposed) return undefined;
    if (!Number.isFinite(x + z + radius) || radius < 0) return undefined;
    const origin = this.groundPoint(x, z, yHint ?? this.zone.terrain.sample(x, z)?.y ?? 0);
    const granted = claimNavigationBudget(this.queryBudgetMs);
    if (granted <= 0) return undefined;
    const t0 = performance.now();
    let result: ReturnType<Nav['randomReachablePointNear']> | undefined;
    try {
      result = this.navInstance.randomReachablePointNear(
        origin,
        radius,
        profileName ?? this.defaultProfile,
        { attempts: 4, timeLimitMs: granted },
      );
    } catch (error) {
      this.reportError('randomReachablePointNear', error);
    } finally {
      try {
        reconcileNavigationBudget(granted, performance.now() - t0);
      } catch (error) {
        this.reportError('reconcileBudget', error);
      }
    }
    if (!result || result.status !== 'complete' || !result.point) return undefined;
    return { x: result.point.x, y: result.point.y, z: result.point.z };
  }

  // -------------------------------------------------------------------------
  // Waypoint following (caller-driven per-agent movement)
  // -------------------------------------------------------------------------

  /**
   * Externally-driven movement call (AI lane / callers). Marks the intent as
   * externally driven for the current tick serial so the director's self-drive
   * skips it and a second call in the same tick is a no-op. Returns true when
   * the entity moved, false when it did not, or undefined when the entity has
   * no navigation state. Never throws.
   */
  follow(entityId: string, self: Entity, dt: number, speed?: number): boolean | undefined {
    if (this.disposed) return false;
    const rec = this.agents.get(entityId);
    if (!rec) return undefined;
    try {
      rec.externalDriveTick = this.tickCounter;
      return this.driveRecord(rec, self, dt, speed);
    } catch (error) {
      this.reportError(`follow(${entityId})`, error);
      return false;
    }
  }

  /**
   * Shared movement routine for external follow() calls and director
   * self-drive. The per-tick drive mark is checked at the START: whichever
   * caller reaches the routine first claims this tick and moves the entity;
   * any second call in the same tick is a no-op.
   */
  private driveRecord(rec: AgentRecord, self: Entity, dt: number, speed?: number): boolean | undefined {
    if (rec.drivenTick === this.tickCounter) return false;
    rec.drivenTick = this.tickCounter;
    const entityId = rec.state.entityId;
    try {
      if (!Number.isFinite(dt) || dt <= 0) return false;
      if (rec.state.status !== 'moving') return false;
      const scene = this.scene;
      const zone = this.zone;
      if (!scene.nodes.has(entityId)) return false;
      const entity = scene.nodes.get(entityId) ?? self;
      const p = profile(rec.state.profileName);

      // Live destination for entity targets.
      if (rec.state.intentKind === 'entity') {
        const targetId = rec.state.targetEntityId;
        if (!targetId || !scene.nodes.has(targetId)) {
          this.fail(rec, 'no-data');
          return false;
        }
        const live = scene.position(targetId);
        rec.state.destination = this.groundPoint(live.x, live.z, live.y);
      }

      let pos = scene.position(entityId);
      // Ground the body before moving (same semantics as stepLocomotion).
      const grounded = settle(zone, scene, pos, dt);
      if (grounded !== pos && !entity.parent) {
        Object.assign(entity.transform, grounded);
        scene.refresh(entityId);
        pos = grounded;
      }
      // The raw body y may not sit on its standing floor (e.g. an authored
      // y=1 on generated terrain at 6.67) and settle() does not lift a body on
      // pure terrain. Normalize to the floor at/below the body's own position
      // before comparing against waypoints or the destination, and write the
      // grounded transform back (level-correct: groundPoint never probes above
      // the hint). This never alters a caller's destination level.
      const floored = this.groundPoint(pos.x, pos.z, pos.y);
      if (Math.abs(floored.y - pos.y) > 1e-4) {
        this.writeTransform(scene, entity, floored);
        pos = { x: floored.x, y: floored.y, z: floored.z };
      }

      const destination = rec.state.destination;
      if (destination && this.atDestination(scene, pos, destination, rec.state.stopDistance, p)) {
        this.arrive(rec);
        return false;
      }

      if (!rec.state.path.length) {
        rec.pendingTrigger = rec.pendingTrigger ?? 'no-path';
        return false;
      }

      // Advance the active waypoint while within 0.35 horizontally and within
      // the profile's vertical tolerance, and only when aiming directly at the
      // next waypoint from here is physically clear (prevents cutting a
      // verified corner into an obstacle).
      let wi = Math.max(0, Math.min(rec.state.waypoint, rec.state.path.length - 1));
      const waypointVerticalTol = Math.max(WAYPOINT_REACH_RADIUS, p.stepUp);
      while (wi < rec.state.path.length - 1) {
        const wp = rec.state.path[wi];
        const wpDist = Math.hypot(wp.x - pos.x, wp.z - pos.z);
        if (wpDist > WAYPOINT_REACH_RADIUS) break;
        if (Math.abs(wp.y - pos.y) > waypointVerticalTol) break;
        const nextWp = rec.state.path[wi + 1];
        let clear = wpDist <= 0.05;
        if (!clear && walk(zone, scene, pos, nextWp.x, nextWp.z, p.maxSlope, p) !== undefined) {
          const ndx = nextWp.x - pos.x;
          const ndz = nextWp.z - pos.z;
          const nd = Math.hypot(ndx, ndz);
          const look = Math.min(nd, 2.0);
          if (look <= 0.2) clear = true;
          else {
            const probe = advance(zone, scene, pos, (ndx / nd) * look, (ndz / nd) * look, p.maxSlope, p);
            const progressed = Math.hypot(probe.x - pos.x, probe.z - pos.z);
            clear = progressed >= look * 0.9;
          }
        }
        if (!clear) break;
        wi++;
      }
      rec.state.waypoint = wi;
      const target = rec.state.path[Math.min(wi, rec.state.path.length - 1)];
      const dx = target.x - pos.x;
      const dz = target.z - pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= 1e-9) {
        const atPathEnd = wi >= rec.state.path.length - 1;
        if (atPathEnd && rec.partialIncomplete) {
          if (rec.partialExhausted || rec.state.replans >= this.maxReplans) {
            this.fail(rec, 'obstructed');
          } else if (!rec.wantRequest && !rec.waiting) {
            rec.pendingTrigger = rec.pendingTrigger ?? 'partial-end';
          }
        }
        // Not at the destination (checked above) yet no horizontal progress is
        // possible toward the target waypoint: accumulate stuck time so the
        // triggers pass replans (or fails) instead of spinning forever. A
        // partial continuation still in flight is not stuck.
        const partialPending =
          atPathEnd &&
          rec.partialIncomplete &&
          !rec.partialExhausted &&
          rec.state.replans < this.maxReplans;
        if (!partialPending && rec.state.status === 'moving') {
          rec.stuckTimer += dt;
        }
        return false;
      }

      const moveSpeed = this.resolveSpeed(entityId, entity, speed, rec.intentSpeed);
      rec.state.lastSpeed = moveSpeed;
      const stepLen = Math.min(dist, moveSpeed * dt);
      if (!(stepLen > 0)) return false;
      const next = advance(
        zone,
        scene,
        pos,
        (dx / dist) * stepLen,
        (dz / dist) * stepLen,
        p.maxSlope,
        p,
      );
      const moved = Math.hypot(next.x - pos.x, next.z - pos.z);
      if (moved < moveSpeed * dt * STUCK_MOVE_FACTOR) {
        rec.stuckTimer += dt;
        return false;
      }
      rec.stuckTimer = 0;
      const yaw = (Math.atan2(dx, dz) * 180) / Math.PI;
      this.writeTransform(scene, entity, next, yaw);
      if (destination && this.atDestination(scene, next, destination, rec.state.stopDistance, p)) {
        this.arrive(rec);
      }
      return true;
    } catch (error) {
      this.reportError(`follow(${entityId})`, error);
      return false;
    }
  }

  /**
   * Self-drive active intents whose entities were not externally followed this
   * tick.
   *
   * Ordering assumption: Simulation.step calls ai.tick (which invokes follow()
   * for every agent it drives) BEFORE navDirector.tick(dt). The external drive
   * marks are therefore fresh for this tick serial, so this pass only moves
   * entities the AI lane skipped (useBuiltInLocomotion === false, plain non-AI
   * entities, Lua-driven intents).
   */
  private selfDrive(dt: number): void {
    for (const rec of this.agents.values()) {
      try {
        const status = rec.state.status;
        if (status !== 'pending' && status !== 'moving') continue;
        // AI-owned intents are driven only by the AI lane's explicit follow();
        // skipping them here keeps useBuiltInLocomotion:false authoritative.
        if (rec.state.owner === 'ai') continue;
        if (rec.externalDriveTick === this.tickCounter) continue;
        const self = this.scene.nodes.get(rec.state.entityId);
        if (!self) continue;
        this.driveRecord(rec, self, dt, undefined);
      } catch (error) {
        this.reportError(`selfDrive(${rec.state.entityId})`, error);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Advance the director: timers, replan triggers, budgeted drain, requests, separation. */
  tick(dt: number): void {
    if (this.disposed) return;
    if (!Number.isFinite(dt) || dt <= 0) return;
    this.simTime += dt;
    try {
      this.pruneMissingEntities();
    } catch (error) {
      this.reportError('prune', error);
    }
    try {
      this.updateTriggers();
    } catch (error) {
      this.reportError('updateTriggers', error);
    }
    try {
      this.drainWithBudget();
    } catch (error) {
      this.reportError('drain', error);
    }
    try {
      this.processRequests();
    } catch (error) {
      this.reportError('requests', error);
    }
    // Self-drive AFTER request/replan processing. Ordering assumption:
    // Simulation.step calls ai.tick (external follow() for AI-driven agents)
    // BEFORE navDirector.tick(dt), so external marks are fresh and only
    // entities the AI lane did not drive this tick move here.
    try {
      this.selfDrive(dt);
    } catch (error) {
      this.reportError('selfDrive', error);
    }
    try {
      this.applySeparation(dt);
    } catch (error) {
      this.reportError('separation', error);
    }
    this.tickCounter++;
  }

  /**
   * Structural geometry changed: invalidate the owned Nav region and mark
   * moving agents whose remaining path touches the invalidated bounds for a
   * replan. With no bounds the whole geometry is invalidated and all moving
   * agents are marked.
   */
  invalidate(bounds?: GeometryBounds, previousBounds?: GeometryBounds): void {
    if (this.disposed) return;
    try {
      this.navInstance.invalidateGeometry(bounds, previousBounds);
    } catch (error) {
      this.reportError('invalidateGeometry', error);
    }
    const regions: { minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
    for (const b of [bounds, previousBounds]) {
      if (!b) continue;
      regions.push({
        minX: Math.min(b.minX, b.maxX),
        maxX: Math.max(b.minX, b.maxX),
        minZ: Math.min(b.minZ, b.maxZ),
        maxZ: Math.max(b.minZ, b.maxZ),
      });
    }
    const full = regions.length === 0;
    for (const rec of this.agents.values()) {
      try {
        if (rec.state.status !== 'moving') continue;
        if (full) {
          rec.pendingTrigger = rec.pendingTrigger ?? 'invalidated';
          continue;
        }
        const path = rec.state.path;
        if (!path.length) continue;
        const wi = Math.max(0, Math.min(rec.state.waypoint, path.length - 1));
        const pos = this.resolvedEntityPosition(rec.state.entityId);
        const margin = profile(rec.state.profileName).radius + INVALIDATE_CLEARANCE_MARGIN;
        let hit = false;
        for (const r of regions) {
          const minX = r.minX - margin;
          const maxX = r.maxX + margin;
          const minZ = r.minZ - margin;
          const maxZ = r.maxZ + margin;
          // Remaining route segments: current position -> active waypoint, then
          // consecutive waypoints from the active one to the path end.
          let ax = pos ? pos.x : path[wi].x;
          let az = pos ? pos.z : path[wi].z;
          for (let i = wi; i < path.length && !hit; i++) {
            const bx = path[i].x;
            const bz = path[i].z;
            if (segmentIntersectsRect(ax, az, bx, bz, minX, maxX, minZ, maxZ)) hit = true;
            ax = bx;
            az = bz;
          }
          if (hit) break;
        }
        if (hit) rec.pendingTrigger = rec.pendingTrigger ?? 'invalidated';
      } catch (error) {
        this.reportError(`invalidate(${rec.state.entityId})`, error);
      }
    }
  }

  /** Update the scene reference held by the owned Nav geometry source. */
  setScene(scene: SceneData): void {
    if (this.disposed) return;
    this.scene = scene;
    this.source.scene = scene;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.navInstance.dispose();
    } catch (error) {
      this.reportError('dispose', error);
    }
    this.agents.clear();
    this.cooldowns.clear();
  }

  /** Aggregate diagnostics. */
  stats(): DirectorStats {
    let idleAgents = 0;
    let pendingAgents = 0;
    let movingAgents = 0;
    let arrivedAgents = 0;
    let failedAgents = 0;
    let cancelledAgents = 0;
    for (const rec of this.agents.values()) {
      switch (rec.state.status) {
        case 'idle':
          idleAgents++;
          break;
        case 'pending':
          pendingAgents++;
          break;
        case 'moving':
          movingAgents++;
          break;
        case 'arrived':
          arrivedAgents++;
          break;
        case 'failed':
          failedAgents++;
          break;
        case 'cancelled':
          cancelledAgents++;
          break;
      }
    }
    let navPending = 0;
    try {
      navPending = this.navInstance.pending();
    } catch {
      navPending = 0;
    }
    return {
      agents: this.agents.size,
      idleAgents,
      pendingAgents,
      movingAgents,
      arrivedAgents,
      failedAgents,
      cancelledAgents,
      requests: this.totalRequests,
      replans: this.totalReplans,
      navPending,
      nav: this.navInstance.stats(),
    };
  }

  // -------------------------------------------------------------------------
  // Internal: intents, cooldowns, events
  // -------------------------------------------------------------------------

  private createIntent(
    entityId: string,
    kind: NavIntentKind,
    destination: { x: number; y: number; z: number },
    targetEntityId: string | undefined,
    profileName: string,
    stopDistance: number,
    owner: NavIntentOwner,
    speed?: number,
    token?: string,
  ): void {
    this.cooldowns.delete(entityId);
    const state: NavAgentState = {
      entityId,
      status: 'pending',
      owner,
      intentKind: kind,
      destination: { x: destination.x, y: destination.y, z: destination.z },
      profileName,
      path: [],
      waypoint: 0,
      stopDistance,
      pendingSince: this.simTime,
      replans: 0,
      requests: 0,
    };
    if (token) state.token = token;
    const intentSpeed = speed !== undefined && Number.isFinite(speed) && speed > 0 ? speed : undefined;
    if (intentSpeed !== undefined) state.lastSpeed = intentSpeed;
    if (targetEntityId !== undefined) state.targetEntityId = targetEntityId;
    const rec: AgentRecord = {
      state,
      wantRequest: true,
      waiting: false,
      waitingTilesPending: false,
      constrainedRetries: 0,
      sliceMs: this.queryBudgetMs,
      timeRetries: 0,
      budgetWaits: 0,
      lastGranted: 0,
      lastSliceAttempted: 0,
      lastRequestAt: -Infinity,
      nextRequestAt: this.simTime,
      lastReplanAt: -Infinity,
      pendingTrigger: undefined,
      stuckTimer: 0,
      partialIncomplete: false,
      partialExhausted: false,
      externalDriveTick: -1,
      drivenTick: -1,
    };
    if (intentSpeed !== undefined) rec.intentSpeed = intentSpeed;
    this.agents.set(entityId, rec);
  }

  /**
   * Ownership rule: an incoming AI intent is refused while a Lua-owned intent
   * is active (pending/moving); Lua intents replace AI intents, and an owner
   * replacing its own intent is a normal AI re-decide.
   */
  private canOwnIntent(entityId: string, incoming: NavIntentOwner): boolean {
    if (incoming !== 'ai') return true;
    const current = this.agents.get(entityId);
    if (!current) return true;
    const status = current.state.status;
    if (status !== 'pending' && status !== 'moving') return true;
    return current.state.owner !== 'lua';
  }

  /** The entity's configured movement profile from its AI spec, if any. */
  private entityProfileName(entityId: string): string | undefined {
    const fromNode = this.scene.nodes.get(entityId)?.ai?.movementProfile?.trim();
    if (fromNode) return fromNode;
    const fromZone = this.zone.entities.find((e) => e.id === entityId)?.ai?.movementProfile?.trim();
    return fromZone || undefined;
  }

  private isCoolingDown(entityId: string, x: number, y: number, z: number, p: MovementProfile): boolean {
    const cd = this.cooldowns.get(entityId);
    if (!cd) return false;
    if (this.simTime >= cd.until) {
      this.cooldowns.delete(entityId);
      return false;
    }
    if (Math.hypot(x - cd.x, z - cd.z) > this.unreachableDistance) return false;
    const verticalTol = Number.isFinite(cd.verticalTol)
      ? cd.verticalTol
      : Math.max(ARRIVAL_MIN_VERTICAL_TOLERANCE, p.stepUp);
    return Math.abs(y - cd.y) <= verticalTol;
  }

  /** Delete records and cooldowns for entities that no longer exist. */
  private pruneMissingEntities(): void {
    const exists = (id: string): boolean =>
      this.scene.nodes.has(id) || this.zone.entities.some((e) => e.id === id);
    for (const id of this.agents.keys()) {
      if (!exists(id)) this.agents.delete(id);
    }
    for (const id of this.cooldowns.keys()) {
      if (!exists(id)) this.cooldowns.delete(id);
    }
  }

  private emit(entityId: string, event: NavEvent): void {
    const cb = this.onNavEvent;
    if (!cb) return;
    try {
      cb(entityId, event);
    } catch (error) {
      this.reportError('onNavEvent', error);
    }
  }

  /** Emit an intent event carrying its owner (all events do). */
  private emitFor(
    rec: AgentRecord,
    kind: NavEventKind,
    destination?: { x: number; y: number; z: number },
    extra?: { reason?: string; arrival?: { x: number; y: number; z: number } },
  ): void {
    const event: NavEvent = { kind, owner: rec.state.owner };
    if (rec.state.token) event.token = rec.state.token;
    if (extra?.reason !== undefined) event.reason = extra.reason;
    if (destination) event.destination = destination;
    if (extra?.arrival) event.arrival = extra.arrival;
    this.emit(rec.state.entityId, event);
  }

  private reportError(context: string, error: unknown): void {
    const log = this.options.logger;
    if (!log) return;
    try {
      log(`NavDirector: ${context}: ${error instanceof Error ? error.message : String(error)}`, error);
    } catch {
      // Never let a logger throw into tick/follow.
    }
  }

  private entityPosition(entityId: string): Point | undefined {
    if (this.scene.nodes.has(entityId)) return this.scene.position(entityId);
    const e = this.zone.entities.find((n) => n.id === entityId);
    if (!e) return undefined;
    return { x: e.transform.x, y: e.transform.y, z: e.transform.z };
  }

  /** Entity position with its y resolved to the standing floor at/below its hint. */
  private resolvedEntityPosition(entityId: string): Point | undefined {
    const raw = this.entityPosition(entityId);
    if (!raw) return undefined;
    return this.groundPoint(raw.x, raw.z, raw.y);
  }

  private atDestination(
    scene: SceneData,
    pos: Point,
    destination: { x: number; y: number; z: number },
    stopDistance: number,
    p: MovementProfile,
  ): boolean {
    if (Math.hypot(destination.x - pos.x, destination.z - pos.z) > stopDistance) return false;
    if (Math.abs(destination.y - pos.y) > Math.max(ARRIVAL_MIN_VERTICAL_TOLERANCE, p.stepUp))
      return false;
    return clearSight(scene, pos, destination, ARRIVAL_SIGHT_LIFT);
  }

  private resolveSpeed(
    entityId: string,
    entity: Entity,
    override?: number,
    intentSpeed?: number,
  ): number {
    if (override !== undefined && Number.isFinite(override) && override > 0) return override;
    if (intentSpeed !== undefined && Number.isFinite(intentSpeed) && intentSpeed > 0) return intentSpeed;
    const provider = this.options.speedProvider;
    if (provider) {
      try {
        const value = provider(entityId, entity);
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
      } catch (error) {
        this.reportError('speedProvider', error);
      }
    }
    const fromEntity = entity.ai?.moveSpeed;
    if (typeof fromEntity === 'number' && Number.isFinite(fromEntity) && fromEntity > 0)
      return fromEntity;
    return this.defaultSpeed;
  }

  private writeTransform(scene: SceneData, self: Entity, pos: Point, yawDeg?: number): void {
    const v = new Vector3(pos.x, pos.y, pos.z);
    if (self.parent) {
      const parentWorld = scene.world.get(self.parent);
      if (parentWorld) v.applyMatrix4(parentWorld.clone().invert());
    }
    self.transform.x = v.x;
    self.transform.y = v.y;
    self.transform.z = v.z;
    if (yawDeg !== undefined) self.transform.yaw = yawDeg;
    scene.refresh(self.id);
  }

  private arrive(rec: AgentRecord): void {
    const destination = cloneDestination(rec.state.destination);
    let arrival: { x: number; y: number; z: number } | undefined;
    try {
      if (this.scene.nodes.has(rec.state.entityId)) {
        const pos = this.scene.position(rec.state.entityId);
        arrival = { x: pos.x, y: pos.y, z: pos.z };
      }
    } catch (error) {
      this.reportError(`arrival(${rec.state.entityId})`, error);
    }
    rec.state.status = 'arrived';
    rec.state.path = [];
    rec.state.waypoint = 0;
    delete rec.state.pendingSince;
    rec.wantRequest = false;
    rec.waiting = false;
    rec.waitingTilesPending = false;
    rec.pendingTrigger = undefined;
    rec.stuckTimer = 0;
    rec.partialIncomplete = false;
    rec.partialExhausted = false;
    this.emitFor(rec, 'arrived', destination, arrival ? { arrival } : undefined);
  }

  private fail(rec: AgentRecord, reason: NavFailureReason): void {
    if (rec.state.status === 'failed') return;
    const destination = cloneDestination(rec.state.destination);
    rec.state.status = 'failed';
    rec.state.failureReason = reason;
    rec.state.path = [];
    rec.state.waypoint = 0;
    delete rec.state.pendingSince;
    rec.wantRequest = false;
    rec.waiting = false;
    rec.waitingTilesPending = false;
    rec.pendingTrigger = undefined;
    rec.stuckTimer = 0;
    rec.partialIncomplete = false;
    rec.partialExhausted = false;
    let fx = destination?.x;
    let fy = destination?.y;
    let fz = destination?.z;
    if (fx === undefined || fy === undefined || fz === undefined) {
      const pos = this.resolvedEntityPosition(rec.state.entityId);
      if (pos) {
        fx = pos.x;
        fy = pos.y;
        fz = pos.z;
      }
    }
    if (fx !== undefined && fy !== undefined && fz !== undefined) {
      const verticalTol = Math.max(
        ARRIVAL_MIN_VERTICAL_TOLERANCE,
        profile(rec.state.profileName).stepUp,
      );
      this.cooldowns.set(rec.state.entityId, {
        until: this.simTime + this.unreachableCooldownMs / 1000,
        x: fx,
        y: fy,
        z: fz,
        verticalTol,
      });
    }
    this.emitFor(rec, 'failed', destination, { reason });
  }

  // -------------------------------------------------------------------------
  // Internal: replanning
  // -------------------------------------------------------------------------

  private triggerReplan(rec: AgentRecord, reason: string): void {
    const st = rec.state;
    if (st.status !== 'moving' && st.status !== 'pending') return;
    const cooldownSec = this.replanCooldownMs / 1000;
    if (this.simTime - rec.lastReplanAt < cooldownSec) {
      if (reason === 'invalidated' || reason === 'partial-end' || reason === 'no-path') {
        rec.pendingTrigger = reason;
      }
      return;
    }
    if (st.replans >= this.maxReplans) {
      this.fail(rec, 'obstructed');
      return;
    }
    st.replans++;
    this.totalReplans++;
    rec.lastReplanAt = this.simTime;
    rec.pendingTrigger = undefined;
    rec.stuckTimer = 0;
    rec.partialIncomplete = false;
    rec.partialExhausted = false;
    rec.waiting = false;
    rec.waitingTilesPending = false;
    st.path = [];
    st.waypoint = 0;
    st.status = 'pending';
    st.pendingSince = this.simTime;
    rec.wantRequest = true;
    rec.nextRequestAt = this.simTime;
    const destination = cloneDestination(st.destination);
    this.emitFor(rec, 'replanned', destination, { reason });
  }

  private updateTriggers(): void {
    for (const rec of this.agents.values()) {
      try {
        this.updateAgentTriggers(rec);
      } catch (error) {
        this.reportError(`triggers(${rec.state.entityId})`, error);
      }
    }
  }

  private updateAgentTriggers(rec: AgentRecord): void {
    const st = rec.state;
    // Entity targets: keep the resolved destination live, or fail when gone.
    if ((st.status === 'pending' || st.status === 'moving') && st.intentKind === 'entity') {
      const targetId = st.targetEntityId;
      if (!targetId || !this.scene.nodes.has(targetId)) {
        this.fail(rec, 'no-data');
        return;
      }
      const live = this.scene.position(targetId);
      st.destination = this.groundPoint(live.x, live.z, live.y);
    }
    if (st.status !== 'moving') return;

    // (d) invalidation mark
    if (rec.pendingTrigger === 'invalidated') {
      this.triggerReplan(rec, 'invalidated');
      if (rec.state.status !== 'moving') return;
    }

    // (c) entity target moved away from the path's final waypoint
    if (st.intentKind === 'entity' && st.targetEntityId && st.path.length) {
      const last = st.path[st.path.length - 1];
      const live = this.scene.nodes.has(st.targetEntityId)
        ? this.scene.position(st.targetEntityId)
        : undefined;
      if (live && Math.hypot(live.x - last.x, live.z - last.z) > this.entityMoveReplanDistance) {
        this.triggerReplan(rec, 'target-moved');
        if (rec.state.status !== 'moving') return;
      }
    }

    // (b) displacement from the active path segment
    if (st.path.length) {
      const pos = this.resolvedEntityPosition(st.entityId);
      if (pos) {
        const wi = Math.max(0, Math.min(st.waypoint, st.path.length - 1));
        const active = st.path[wi];
        const prev = wi > 0 ? st.path[wi - 1] : st.path[0];
        const distance = pointToSegmentDistance(pos, prev, active);
        if (distance > this.displacementDistance) {
          this.triggerReplan(rec, 'displaced');
          if (rec.state.status !== 'moving') return;
        }
      }
    }

    // (a) stuck timer
    if (rec.stuckTimer >= STUCK_THRESHOLD_SEC) {
      this.triggerReplan(rec, 'stuck');
      if (rec.state.status !== 'moving') return;
    }

    // Other deferred triggers (partial path end / no-path).
    if (rec.pendingTrigger) {
      const reason = rec.pendingTrigger;
      this.triggerReplan(rec, reason);
      if (rec.state.status !== 'moving') return;
    }

    // Partial path consumed with no continuation budget left.
    if (rec.partialExhausted && rec.partialIncomplete && st.path.length) {
      const pos = this.resolvedEntityPosition(st.entityId);
      const last = st.path[st.path.length - 1];
      if (
        pos &&
        Math.hypot(last.x - pos.x, last.z - pos.z) <= WAYPOINT_REACH_RADIUS &&
        !(
          st.destination &&
          this.atDestination(this.scene, pos, st.destination, st.stopDistance, profile(st.profileName))
        )
      ) {
        this.fail(rec, 'obstructed');
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal: budgeted drain, request pipeline, result handling
  // -------------------------------------------------------------------------

  private drainWithBudget(): void {
    if (this.navInstance.pending() <= 0) return;
    if (this.maxTickNavMs <= 0) return;
    const granted = claimNavigationBudget(this.maxTickNavMs);
    if (granted <= 0) return;
    const t0 = performance.now();
    try {
      this.navInstance.tick(Math.min(granted, 16));
    } catch (error) {
      this.reportError('nav.tick', error);
    } finally {
      try {
        reconcileNavigationBudget(granted, performance.now() - t0);
      } catch (error) {
        this.reportError('reconcileBudget', error);
      }
    }
  }

  private processRequests(): void {
    const pendingNow = this.navInstance.pending();
    const backoffSec = this.requestBackoffMs / 1000;
    let outstanding = 0;
    for (const rec of this.agents.values()) {
      try {
        if (!rec.waiting) continue;
        const backoffElapsed = this.simTime - rec.lastRequestAt >= backoffSec;
        const pendingDrained = rec.waitingTilesPending && pendingNow === 0;
        const due = backoffElapsed || pendingDrained;
        if (due) {
          rec.waiting = false;
          rec.waitingTilesPending = false;
          rec.wantRequest = true;
        } else {
          outstanding++;
        }
      } catch (error) {
        this.reportError(`retry(${rec.state.entityId})`, error);
      }
    }
    let issued = 0;
    for (const rec of this.agents.values()) {
      try {
        if (issued >= this.maxPathRequestsPerTick) break;
        if (outstanding >= this.maxInFlightRequests) break;
        if (!rec.wantRequest || rec.waiting) continue;
        const st = rec.state;
        if (st.status !== 'pending' && st.status !== 'moving') continue;
        if (this.simTime < rec.nextRequestAt) continue;
        if (this.queryBudgetMs <= 0 || rec.sliceMs <= 0) break;
        const granted = claimNavigationBudget(rec.sliceMs);
        if (granted <= 0) break; // global window spent: coast this tick
        rec.wantRequest = false;
        issued++;
        this.issueRequest(rec, granted);
        if (rec.waiting) outstanding++;
      } catch (error) {
        this.reportError(`request(${rec.state.entityId})`, error);
      }
    }
  }

  private issueRequest(rec: AgentRecord, granted: number): void {
    const st = rec.state;
    const t0 = performance.now();
    try {
      const from = this.resolvedEntityPosition(st.entityId);
      if (!from) {
        this.fail(rec, 'no-data');
        return;
      }
      let target: Point | undefined;
      if (st.intentKind === 'entity') {
        const targetId = st.targetEntityId;
        if (!targetId || !this.scene.nodes.has(targetId)) {
          this.fail(rec, 'no-data');
          return;
        }
        const rawTarget = this.scene.position(targetId);
        target = this.groundPoint(rawTarget.x, rawTarget.z, rawTarget.y);
        st.destination = { x: target.x, y: target.y, z: target.z };
      } else {
        target = st.destination;
      }
      if (!target || !isFinitePoint(target)) {
        this.fail(rec, 'no-data');
        return;
      }
      st.requests++;
      this.totalRequests++;
      rec.lastRequestAt = this.simTime;
      rec.lastGranted = granted;
      rec.lastSliceAttempted = rec.sliceMs;
      const to: Point = { x: target.x, y: target.y, z: target.z };
      let result: PathResult;
      try {
        result = this.navInstance.findPath(from, to, st.profileName, { timeLimitMs: granted });
      } catch (error) {
        this.reportError(`findPath(${st.entityId})`, error);
        this.fail(rec, 'no-data');
        return;
      }
      this.handleResult(rec, result, from, to);
    } finally {
      try {
        reconcileNavigationBudget(granted, performance.now() - t0);
      } catch (error) {
        this.reportError('reconcileBudget', error);
      }
    }
  }

  private handleResult(rec: AgentRecord, result: PathResult, _from: Point, to: Point): void {
    const st = rec.state;
    // A claim materially smaller than the intended slice means the shared
    // window was contended by other zones; such an attempt is "truncated".
    const truncated = rec.lastGranted < rec.lastSliceAttempted * 0.75;
    if (result.status !== 'budget') {
      // Any non-budget result breaks the consecutive constrained-retry run,
      // ends any time-slice growth episode and clears truncated-budget waits.
      rec.constrainedRetries = 0;
      rec.waitingTilesPending = false;
      rec.sliceMs = this.queryBudgetMs;
      rec.timeRetries = 0;
      rec.budgetWaits = 0;
    } else if (!truncated) {
      // Any non-truncated attempt resets the truncated-budget wait run.
      rec.budgetWaits = 0;
    }
    switch (result.status) {
      case 'complete': {
        rec.waiting = false;
        const points =
          result.points.length > 0
            ? result.points.map((p) => ({ x: p.x, y: p.y, z: p.z }))
            : [{ x: to.x, y: to.y, z: to.z }];
        st.path = points;
        st.waypoint = 0;
        st.status = 'moving';
        delete st.pendingSince;
        delete st.failureReason;
        if (st.intentKind === 'point') {
          const last = points[points.length - 1];
          st.destination = { x: last.x, y: last.y, z: last.z };
        } else {
          st.destination = { x: to.x, y: to.y, z: to.z };
        }
        rec.partialIncomplete = false;
        rec.partialExhausted = false;
        rec.pendingTrigger = undefined;
        rec.stuckTimer = 0;
        rec.wantRequest = false;
        break;
      }
      case 'partial': {
        rec.waiting = false;
        const points = result.points.map((p) => ({ x: p.x, y: p.y, z: p.z }));
        if (points.length > 0) {
          st.path = points;
          st.waypoint = 0;
          st.status = 'moving';
          delete st.pendingSince;
          delete st.failureReason;
          rec.partialIncomplete = true;
          rec.stuckTimer = 0;
          if (st.replans < this.maxReplans) {
            st.replans++;
            this.totalReplans++;
            rec.lastReplanAt = this.simTime;
            rec.wantRequest = true;
            rec.nextRequestAt = this.simTime + this.replanCooldownMs / 1000;
            rec.partialExhausted = false;
            const destination = cloneDestination(st.destination);
            this.emitFor(rec, 'replanned', destination, { reason: 'partial' });
          } else {
            rec.partialExhausted = true;
            rec.wantRequest = false;
          }
        } else {
          if (st.replans >= this.maxReplans) {
            this.fail(rec, 'obstructed');
            break;
          }
          st.replans++;
          this.totalReplans++;
          rec.lastReplanAt = this.simTime;
          st.status = 'pending';
          st.pendingSince = this.simTime;
          st.path = [];
          st.waypoint = 0;
          rec.partialIncomplete = true;
          rec.wantRequest = true;
          rec.nextRequestAt = this.simTime + this.replanCooldownMs / 1000;
          const destination = cloneDestination(st.destination);
          this.emitFor(rec, 'replanned', destination, { reason: 'partial' });
        }
        break;
      }
      case 'unreachable': {
        rec.waiting = false;
        this.fail(rec, 'unreachable');
        break;
      }
      case 'unavailable': {
        rec.waiting = false;
        this.fail(rec, 'no-data');
        break;
      }
      case 'budget':
      default: {
        const tilesPending = this.navInstance.pending() > 0;
        // Tiles-pending budget: retry as soon as the queue drains (or after
        // backoff if it has not). This path is unchanged.
        if (tilesPending) {
          rec.constrainedRetries = 0;
          rec.waiting = true;
          rec.waitingTilesPending = true;
          rec.lastRequestAt = this.simTime;
          rec.wantRequest = false;
          if (st.status === 'pending' && st.pendingSince === undefined) {
            st.pendingSince = this.simTime;
          }
          break;
        }
        // Time-limited budget: the query's wall-clock slice, not the search
        // space, ran out. Two distinct causes:
        // - Truncated claim (the shared window granted materially less than
        //   the intended slice because other zones used it): wait and retry
        //   the same slice on the existing backoff; bounded by consecutive
        //   waits so growth retries are not consumed by contention.
        // - Fair claim: the slice itself is too small. Grow the slice for the
        //   next attempt (bounded independently of the expansion-cap retry
        //   policy). The existing request backoff spaces these retries; the
        //   claimed slice is capped by the shared window's remaining budget
        //   in processRequests.
        if (result.timeLimited === true) {
          if (truncated) {
            rec.budgetWaits++;
            if (rec.budgetWaits >= MAX_TRUNCATED_BUDGET_WAITS) {
              this.fail(rec, 'budget');
              break;
            }
            rec.waiting = true;
            rec.waitingTilesPending = false;
            rec.lastRequestAt = this.simTime;
            rec.wantRequest = false;
            if (st.status === 'pending' && st.pendingSince === undefined) {
              st.pendingSince = this.simTime;
            }
            break;
          }
          if (rec.timeRetries >= this.maxTimeRetries) {
            this.fail(rec, 'budget');
            break;
          }
          rec.timeRetries++;
          rec.sliceMs = Math.min(this.queryMaxMs, Math.max(rec.sliceMs * 2, rec.sliceMs + 1));
          rec.waiting = true;
          rec.waitingTilesPending = false;
          rec.lastRequestAt = this.simTime;
          rec.wantRequest = false;
          if (st.status === 'pending' && st.pendingSince === undefined) {
            st.pendingSince = this.simTime;
          }
          break;
        }
        // Constrained budget (expansion cap / radius limit / no tiles needed):
        // never use the pending-drain shortcut; only the backoff re-issues it.
        // Bound consecutive constrained retries and fail honestly with 'budget'.
        if (rec.constrainedRetries >= this.maxConstrainedRetries) {
          this.fail(rec, 'budget');
          break;
        }
        rec.constrainedRetries++;
        rec.waiting = true;
        rec.waitingTilesPending = false;
        rec.lastRequestAt = this.simTime;
        rec.wantRequest = false;
        if (st.status === 'pending' && st.pendingSince === undefined) {
          st.pendingSince = this.simTime;
        }
        break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal: local avoidance between moving agents
  // -------------------------------------------------------------------------

  private applySeparation(dt: number): void {
    if (this.separationNeighborLimit <= 0) return;
    const scene = this.scene;
    const zone = this.zone;
    const movers: {
      id: string;
      rec: AgentRecord;
      pos: Point;
      radius: number;
      height: number;
      profileName: string;
    }[] = [];
    for (const rec of this.agents.values()) {
      if (rec.state.status !== 'moving') continue;
      const id = rec.state.entityId;
      if (!scene.nodes.has(id)) continue;
      const p = profile(rec.state.profileName);
      movers.push({
        id,
        rec,
        pos: scene.position(id),
        radius: Math.max(SEPARATION_MIN_RADIUS, 2 * p.radius),
        height: p.height,
        profileName: rec.state.profileName,
      });
    }
    if (movers.length < 2) return;
    const byId = new Map(movers.map((m) => [m.id, m]));
    const pushes = new Map<string, { x: number; z: number }>();
    for (const a of movers) {
      const neighbors: { id: string; x: number; z: number; d: number; pairRadius: number }[] = [];
      for (const otherId of scene.spatial.near(a.pos.x, a.pos.z, a.radius)) {
        if (otherId === a.id) continue;
        const b = byId.get(otherId);
        if (!b) continue;
        // Actors on different storeys/levels do not push each other.
        if (Math.abs(a.pos.y - b.pos.y) > Math.max(SEPARATION_FLOOR_TOLERANCE, a.height, b.height))
          continue;
        const dx = a.pos.x - b.pos.x;
        const dz = a.pos.z - b.pos.z;
        const d = Math.hypot(dx, dz);
        const pairRadius = Math.max(a.radius, b.radius);
        if (d >= pairRadius) continue;
        neighbors.push({ id: b.id, x: b.pos.x, z: b.pos.z, d, pairRadius });
      }
      if (!neighbors.length) continue;
      neighbors.sort((l, r) => l.d - r.d || (l.id < r.id ? -1 : l.id > r.id ? 1 : 0));
      const limit = Math.min(neighbors.length, this.separationNeighborLimit);
      let px = 0;
      let pz = 0;
      for (let i = 0; i < limit; i++) {
        const n = neighbors[i];
        const overlap = n.pairRadius - n.d;
        if (overlap <= 0) continue;
        const dx = a.pos.x - n.x;
        const dz = a.pos.z - n.z;
        if (n.d > 1e-6) {
          const ux = dx / n.d;
          const uz = dz / n.d;
          // Rotate the away vector slightly so crossing agents slide past each
          // other instead of locking head-on; pair pushes stay opposite.
          const sideBias = -0.5;
          let dirX = ux - sideBias * uz;
          let dirZ = uz + sideBias * ux;
          const dirLen = Math.hypot(dirX, dirZ) || 1;
          dirX /= dirLen;
          dirZ /= dirLen;
          const half = overlap * 0.5;
          px += dirX * half;
          pz += dirZ * half;
        } else {
          // Deterministic fallback direction for exactly coincident agents.
          const pairKey = a.id < n.id ? a.id + '|' + n.id : n.id + '|' + a.id;
          let hash = 0;
          for (let k = 0; k < pairKey.length; k++) hash = (hash * 31 + pairKey.charCodeAt(k)) | 0;
          const angle = ((hash >>> 0) % 360) * (Math.PI / 180);
          const half = overlap * 0.5;
          const sign = a.id < n.id ? 1 : -1;
          px += Math.cos(angle) * half * sign;
          pz += Math.sin(angle) * half * sign;
        }
      }
      if (px !== 0 || pz !== 0) pushes.set(a.id, { x: px, z: pz });
    }
    for (const [id, push] of pushes) {
      try {
        const mover = byId.get(id);
        if (!mover) continue;
        const entity = scene.nodes.get(id);
        if (!entity) continue;
        const p = profile(mover.profileName);
        const pos = scene.position(id);
        const advanced = advance(zone, scene, pos, push.x, push.z, p.maxSlope, p);
        const grounded = settle(zone, scene, advanced, dt);
        if (grounded.x === pos.x && grounded.y === pos.y && grounded.z === pos.z) {
          continue;
        }
        this.writeTransform(scene, entity, grounded);
      } catch (error) {
        this.reportError(`separation(${id})`, error);
      }
    }
  }
}
