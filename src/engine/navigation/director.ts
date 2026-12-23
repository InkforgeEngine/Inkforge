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
import { claimNavigationBudget } from './budget';
import { profile } from './profiles';
import { createNav, type GeometryBounds, type Nav } from './query';
import type { NavStats, PathResult } from './types';
import { acquirePooledNavigationWorker } from './worker-pool';

export type NavIntentKind = 'point' | 'entity';
export type NavAgentStatus = 'idle' | 'pending' | 'moving' | 'arrived' | 'failed' | 'cancelled';
export type NavFailureReason = 'unreachable' | 'obstructed' | 'displaced' | 'no-data' | 'budget';

export type NavAgentState = {
  entityId: string;
  status: NavAgentStatus;
  intentKind?: NavIntentKind;
  /** Resolved live target (floor-resolved destination for points; live target XZ/floor for entities). */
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
  /** Budget claimed per findPath call (default 2 ms). */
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

type Cooldown = { until: number; x: number; z: number };

type AgentRecord = {
  state: NavAgentState;
  /** A fresh request should be started when pipeline capacity allows. */
  wantRequest: boolean;
  /** A previous request returned `budget`; waiting for drain or backoff. */
  waiting: boolean;
  /** The waiting budget result had tiles pending (drain shortcut applies). */
  waitingTilesPending: boolean;
  /** Consecutive constrained budget results (no pending tiles) for this intent. */
  constrainedRetries: number;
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
const ARRIVAL_VERTICAL_TOLERANCE = 1.8;
const ARRIVAL_SIGHT_LIFT = 1;
const SEPARATION_MIN_RADIUS = 0.6;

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
    profileName: state.profileName,
    path: state.path.map((p) => ({ x: p.x, y: p.y, z: p.z })),
    waypoint: state.waypoint,
    stopDistance: state.stopDistance,
    replans: state.replans,
    requests: state.requests,
  };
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
    this.entityMoveReplanDistance = Math.max(0, options.entityMoveReplanDistance ?? 2.0);
    this.displacementDistance = Math.max(0, options.displacementDistance ?? 1.5);
    this.defaultSpeed =
      options.defaultSpeed !== undefined && options.defaultSpeed > 0 ? options.defaultSpeed : 3.6;
    this.defaultProfile = options.defaultProfile ?? 'human';
    this.defaultPointStopDistance = Math.max(0, options.defaultPointStopDistance ?? 0.7);
    this.defaultEntityStopDistance = Math.max(0, options.defaultEntityStopDistance ?? 1.8);
    this.maxTickNavMs = Math.max(0, options.maxTickNavMs ?? 4);
    this.queryBudgetMs = Math.max(0, options.queryBudgetMs ?? 2);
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

  /** Replace the agent's intent with walking to a point. Refused during an unreachable cooldown nearby. */
  moveToPoint(
    entityId: string,
    x: number,
    y: number,
    z: number,
    opts?: { profileName?: string; stopDistance?: number; speed?: number },
  ): boolean {
    if (this.disposed) return false;
    if (!entityId || !Number.isFinite(x + y + z)) return false;
    if (this.isCoolingDown(entityId, x, z)) return false;
    const profileName = opts?.profileName?.trim() || this.defaultProfile;
    const stopDistance =
      opts?.stopDistance !== undefined && Number.isFinite(opts.stopDistance)
        ? Math.max(0, opts.stopDistance)
        : this.defaultPointStopDistance;
    const resolvedY = this.resolveFloor(x, z, y);
    this.createIntent(
      entityId,
      'point',
      { x, y: resolvedY, z },
      undefined,
      profileName,
      stopDistance,
      opts?.speed,
    );
    return true;
  }

  /** Replace the agent's intent with approaching a live entity target. */
  moveToEntity(
    entityId: string,
    targetEntityId: string,
    opts?: { profileName?: string; stopDistance?: number; speed?: number },
  ): boolean {
    if (this.disposed || !entityId || !targetEntityId) return false;
    const rawTarget = this.entityPosition(targetEntityId);
    if (!rawTarget) return false;
    const target = {
      x: rawTarget.x,
      y: this.resolveFloor(rawTarget.x, rawTarget.z, rawTarget.y),
      z: rawTarget.z,
    };
    if (this.isCoolingDown(entityId, target.x, target.z)) return false;
    const profileName = opts?.profileName?.trim() || this.defaultProfile;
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
      opts?.speed,
    );
    return true;
  }

  /** Cancel a moving/pending intent; returns true when the status changed. */
  cancel(entityId: string): boolean {
    if (this.disposed) return false;
    const rec = this.agents.get(entityId);
    if (!rec) return false;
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
    this.emit(entityId, destination ? { kind: 'cancelled', destination } : { kind: 'cancelled' });
    return true;
  }

  /** Snapshot of an agent's navigation state (undefined when no intent was ever set). */
  state(entityId: string): NavAgentState | undefined {
    const rec = this.agents.get(entityId);
    return rec ? cloneState(rec.state) : undefined;
  }

  /**
   * Cheap standable-point sample near (x, z) using `nav.randomPointNear`.
   * Never triggers synchronous tile generation: returns undefined while the
   * needed tiles are still pending (see `nav.pending()` / `tick()`).
   */
  samplePointNear(
    x: number,
    z: number,
    radius: number,
    profileName?: string,
  ): { x: number; y: number; z: number } | undefined {
    if (this.disposed) return undefined;
    if (!Number.isFinite(x + z + radius) || radius < 0) return undefined;
    const land = this.zone.terrain.sample(x, z)?.y;
    const y = land ?? this.zone.spawns?.start?.y ?? 0;
    const point = this.navInstance.randomPointNear(
      { x, y, z },
      radius,
      profileName ?? this.defaultProfile,
    );
    return point ? { x: point.x, y: point.y, z: point.z } : undefined;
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
      if (speed !== undefined && Number.isFinite(speed) && speed > 0) {
        rec.state.lastSpeed = speed;
      }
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
        rec.state.destination = {
          x: live.x,
          y: this.resolveFloor(live.x, live.z, live.y),
          z: live.z,
        };
      }

      let pos = scene.position(entityId);
      // Ground the body before moving (same semantics as stepLocomotion).
      const grounded = settle(zone, scene, pos, dt);
      if (grounded !== pos && !entity.parent) {
        Object.assign(entity.transform, grounded);
        scene.refresh(entityId);
        pos = grounded;
      }

      const destination = rec.state.destination;
      if (destination && this.atDestination(scene, pos, destination, rec.state.stopDistance)) {
        this.arrive(rec);
        return false;
      }

      if (!rec.state.path.length) {
        rec.pendingTrigger = rec.pendingTrigger ?? 'no-path';
        return false;
      }

      // Advance the active waypoint while within 0.35 horizontally, but only
      // when aiming directly at the next waypoint from here is physically clear
      // (prevents cutting a verified corner into an obstacle).
      let wi = Math.max(0, Math.min(rec.state.waypoint, rec.state.path.length - 1));
      while (wi < rec.state.path.length - 1) {
        const wp = rec.state.path[wi];
        const wpDist = Math.hypot(wp.x - pos.x, wp.z - pos.z);
        if (wpDist > WAYPOINT_REACH_RADIUS) break;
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
        return false;
      }

      const moveSpeed = this.resolveSpeed(entityId, entity, speed);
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
      if (destination && this.atDestination(scene, next, destination, rec.state.stopDistance)) {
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
        if (rec.externalDriveTick === this.tickCounter) continue;
        const self = this.scene.nodes.get(rec.state.entityId);
        if (!self) continue;
        const speed = rec.state.lastSpeed ?? this.defaultSpeed;
        this.driveRecord(rec, self, dt, speed);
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
    const eps = 1e-6;
    for (const rec of this.agents.values()) {
      if (rec.state.status !== 'moving') continue;
      if (full) {
        rec.pendingTrigger = rec.pendingTrigger ?? 'invalidated';
        continue;
      }
      let hit = false;
      for (let i = Math.max(0, rec.state.waypoint); i < rec.state.path.length && !hit; i++) {
        const p = rec.state.path[i];
        for (const r of regions) {
          if (p.x >= r.minX - eps && p.x <= r.maxX + eps && p.z >= r.minZ - eps && p.z <= r.maxZ + eps) {
            hit = true;
            break;
          }
        }
      }
      if (hit) rec.pendingTrigger = rec.pendingTrigger ?? 'invalidated';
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
    speed?: number,
  ): void {
    this.cooldowns.delete(entityId);
    const state: NavAgentState = {
      entityId,
      status: 'pending',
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
    if (speed !== undefined && Number.isFinite(speed) && speed > 0) state.lastSpeed = speed;
    if (targetEntityId !== undefined) state.targetEntityId = targetEntityId;
    const rec: AgentRecord = {
      state,
      wantRequest: true,
      waiting: false,
      waitingTilesPending: false,
      constrainedRetries: 0,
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
    this.agents.set(entityId, rec);
  }

  private isCoolingDown(entityId: string, x: number, z: number): boolean {
    const cd = this.cooldowns.get(entityId);
    if (!cd) return false;
    if (this.simTime >= cd.until) {
      this.cooldowns.delete(entityId);
      return false;
    }
    return Math.hypot(x - cd.x, z - cd.z) <= this.unreachableDistance;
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

  /**
   * Resolve the actual standing floor at a world XZ. Authored entity
   * transforms may carry a y hint that does not sit on generated terrain, so
   * probe from slightly above the hint with a permissive slope (profile
   * filtering stays in the nav query). Falls back to the hint when support
   * has no floor (e.g. empty interior cells).
   */
  private resolveFloor(x: number, z: number, hintY: number): number {
    const base = Number.isFinite(hintY) ? hintY : 0;
    const floor = support(this.zone, this.scene, { x, y: base + 2, z }, 90);
    return floor !== undefined && Number.isFinite(floor) ? floor : hintY;
  }

  /** Entity position with its y resolved to the actual standing floor. */
  private resolvedEntityPosition(entityId: string): Point | undefined {
    const raw = this.entityPosition(entityId);
    if (!raw) return undefined;
    return { x: raw.x, y: this.resolveFloor(raw.x, raw.z, raw.y), z: raw.z };
  }

  private atDestination(
    scene: SceneData,
    pos: Point,
    destination: { x: number; y: number; z: number },
    stopDistance: number,
  ): boolean {
    if (Math.hypot(destination.x - pos.x, destination.z - pos.z) > stopDistance) return false;
    if (Math.abs(destination.y - pos.y) >= ARRIVAL_VERTICAL_TOLERANCE) return false;
    return clearSight(scene, pos, destination, ARRIVAL_SIGHT_LIFT);
  }

  private resolveSpeed(entityId: string, entity: Entity, override?: number): number {
    if (override !== undefined && Number.isFinite(override) && override > 0) return override;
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
    this.emit(rec.state.entityId, destination ? { kind: 'arrived', destination } : { kind: 'arrived' });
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
    let fz = destination?.z;
    if (fx === undefined || fz === undefined) {
      const pos = this.resolvedEntityPosition(rec.state.entityId);
      if (pos) {
        fx = pos.x;
        fz = pos.z;
      }
    }
    if (fx !== undefined && fz !== undefined) {
      this.cooldowns.set(rec.state.entityId, {
        until: this.simTime + this.unreachableCooldownMs / 1000,
        x: fx,
        z: fz,
      });
    }
    this.emit(
      rec.state.entityId,
      destination ? { kind: 'failed', reason, destination } : { kind: 'failed', reason },
    );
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
    this.emit(
      st.entityId,
      destination ? { kind: 'replanned', reason, destination } : { kind: 'replanned', reason },
    );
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
      st.destination = {
        x: live.x,
        y: this.resolveFloor(live.x, live.z, live.y),
        z: live.z,
      };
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
        !(st.destination && this.atDestination(this.scene, pos, st.destination, st.stopDistance))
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
    try {
      this.navInstance.tick(Math.min(granted, 16));
    } catch (error) {
      this.reportError('nav.tick', error);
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
        if (this.queryBudgetMs <= 0) break;
        const granted = claimNavigationBudget(this.queryBudgetMs);
        if (granted <= 0) break; // global window spent: coast this tick
        rec.wantRequest = false;
        issued++;
        this.issueRequest(rec);
        if (rec.waiting) outstanding++;
      } catch (error) {
        this.reportError(`request(${rec.state.entityId})`, error);
      }
    }
  }

  private issueRequest(rec: AgentRecord): void {
    const st = rec.state;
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
      target = {
        x: rawTarget.x,
        y: this.resolveFloor(rawTarget.x, rawTarget.z, rawTarget.y),
        z: rawTarget.z,
      };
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
    const to: Point = { x: target.x, y: target.y, z: target.z };
    let result: PathResult;
    try {
      result = this.navInstance.findPath(from, to, st.profileName);
    } catch (error) {
      this.reportError(`findPath(${st.entityId})`, error);
      this.fail(rec, 'no-data');
      return;
    }
    this.handleResult(rec, result, from, to);
  }

  private handleResult(rec: AgentRecord, result: PathResult, _from: Point, to: Point): void {
    const st = rec.state;
    if (result.status !== 'budget') {
      // Any non-budget result breaks the consecutive constrained-retry run.
      rec.constrainedRetries = 0;
      rec.waitingTilesPending = false;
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
            this.emit(
              st.entityId,
              destination
                ? { kind: 'replanned', reason: 'partial', destination }
                : { kind: 'replanned', reason: 'partial' },
            );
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
          this.emit(
            st.entityId,
            destination
              ? { kind: 'replanned', reason: 'partial', destination }
              : { kind: 'replanned', reason: 'partial' },
          );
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
