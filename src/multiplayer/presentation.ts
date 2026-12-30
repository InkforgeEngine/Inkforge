import type { Point } from '../engine/terrain';
import { step as STEP } from '../../Server/packages/shared/protocol';

export type Pose = Point & { yaw: number };
export type PresentedPose = Pose & { speed: number };

type Snapshot = { tick: number; pose: Pose };
type Offset = { x: number; y: number; z: number };

const HISTORY_LIMIT = 12;
const MIN_BUFFER_MS = 100;
const MAX_BUFFER_MS = 400;
const MAX_INTERPOLATION_GAP = MAX_BUFFER_MS / 1000;
const DISCONTINUITY_DISTANCE = 5;
const CORRECTION_TAU = 0.12;
const MAX_CORRECTION = 4;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const wrapAngle = (n: number) => Math.atan2(Math.sin(n), Math.cos(n));
const lerpAngle = (a: number, b: number, t: number) => a + wrapAngle(b - a) * t;

/** Shared presentation timebase for remote snapshots and local prediction smoothing. */
export class Presentation {
  constructor(private readonly clock: () => number = () => performance.now()) {}
  private anchorTick?: number;
  private anchorAt = 0;
  private playout = 0;
  private frameAt = 0;
  private rtt = 0;
  private pongTick = 0;
  private jitter = 0;
  private cadenceMs = MIN_BUFFER_MS;
  private previousSpan = 0;
  private previousArrival?: { tick: number; at: number };
  private histories = new Map<string, Snapshot[]>();
  private correction: Offset = { x: 0, y: 0, z: 0 };
  private predictedDelta: Offset = { x: 0, y: 0, z: 0 };

  get diagnostics() {
    let trackedNpcs = 0,
      snapshotCount = 0;
    for (const [key, history] of this.histories) {
      snapshotCount += history.length;
      if (key.startsWith('n:')) trackedNpcs++;
    }
    return {
      serverTick: Math.max(this.pongTick, this.anchorTick ?? 0),
      trackedNpcs,
      rttMs: this.rtt,
      jitterMs: this.jitter,
      bufferMs: this.bufferMs,
      snapshotCount,
      extrapolatedMs: 0,
    };
  }

  reset(): void {
    this.anchorTick = undefined;
    this.anchorAt = this.playout = this.frameAt = 0;
    this.rtt = 0;
    this.pongTick = 0;
    this.jitter = 0;
    this.cadenceMs = MIN_BUFFER_MS;
    this.previousSpan = 0;
    this.previousArrival = undefined;
    this.histories.clear();
    this.correction = { x: 0, y: 0, z: 0 };
    this.predictedDelta = { x: 0, y: 0, z: 0 };
  }

  advance(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    if (this.anchorTick !== undefined) {
      // All actors sample one cursor per frame. Slew toward the adaptive delay
      // instead of rewinding on a late packet or skipping ahead on a burst.
      const now = this.clock();
      const elapsed = Math.max(0, now - this.frameAt) / 1000;
      this.frameAt = now;
      const newest = this.anchorTick * STEP;
      const desired = newest + (now - this.anchorAt - this.bufferMs) / 1000;
      const error = desired - (this.playout + elapsed);
      const next =
        error > HISTORY_LIMIT * STEP
          ? desired
          : this.playout + elapsed + clamp(error, -elapsed * 0.15, elapsed * 0.15);
      this.playout = Math.min(newest, next);
    }
    const decay = Math.exp(-dt / CORRECTION_TAU);
    this.correction.x *= decay;
    this.correction.y *= decay;
    this.correction.z *= decay;
  }

  /** Playback follows received server time. Stable transit latency needs no extra buffer. */
  pong(rttMs: number, tick: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0 || !Number.isFinite(tick)) return;
    this.rtt = this.rtt ? this.rtt * 0.8 + rttMs * 0.2 : rttMs;
    this.pongTick = Math.max(this.pongTick, tick);
    if (this.anchorTick === undefined) this.anchor(tick, this.clock());
  }

  /** Observe a server tick without adding a transform snapshot (for self acknowledgements). */
  observe(tick: number): void {
    if (!Number.isFinite(tick)) return;
    this.noteArrival(tick);
  }

  push(key: string, tick: number, pose: Pose, reset = false): void {
    if (!key || !Number.isFinite(tick) || !isPose(pose)) return;
    if (reset) this.histories.delete(key);
    this.noteArrival(tick);
    const history = this.histories.get(key) ?? [];
    const existing = history.findIndex((s) => s.tick === tick);
    const snapshot = { tick, pose: { ...pose } };
    if (existing >= 0) history[existing] = snapshot;
    else history.push(snapshot);
    history.sort((a, b) => a.tick - b.tick);
    for (let i = history.length - 1; i > 0; i--) {
      if (distance(history[i - 1].pose, history[i].pose) > DISCONTINUITY_DISTANCE) {
        history.splice(0, i);
        break;
      }
    }
    while (history.length > HISTORY_LIMIT) history.shift();
    this.histories.set(key, history);
  }

  remove(key: string): void {
    this.histories.delete(key);
  }

  /** Visit only replicated actors, even in zones with thousands of static nodes. */
  nodeSamples() {
    const samples = new Map<string, PresentedPose>();
    for (const key of this.histories.keys()) {
      if (key.startsWith('n:')) samples.set(key.slice(2), this.sample(key)!);
    }
    return samples;
  }

  sample(key: string): PresentedPose | undefined {
    const history = this.histories.get(key);
    if (!history?.length) return undefined;
    const target = this.playout;
    const first = history[0];
    const last = history[history.length - 1];
    if (target >= last.tick * STEP) return { ...last.pose, speed: 0 };
    let result: PresentedPose;
    const upperIndex = history.findIndex((s) => s.tick * STEP >= target);
    if (upperIndex === 0 || target <= first.tick * STEP) {
      result = { ...first.pose, speed: 0 };
    } else if (upperIndex > 0) {
      const a = history[upperIndex - 1];
      const b = history[upperIndex];
      const span = (b.tick - a.tick) * STEP;
      const t = span > 0 ? clamp((target - a.tick * STEP) / span, 0, 1) : 1;
      result =
        span > MAX_INTERPOLATION_GAP
          ? { ...(target >= b.tick * STEP ? b.pose : a.pose), speed: 0 }
          : interpolate(a, b, t);
    } else {
      result = { ...last.pose, speed: 0 };
    }
    return result;
  }

  /** Preserve the current rendered position across small authoritative corrections. */
  reconcile(before: Point, after: Point, reset: boolean): void {
    if (reset || !isPoint(before) || !isPoint(after) || distance(before, after) > MAX_CORRECTION) {
      this.correction = { x: 0, y: 0, z: 0 };
      this.predictedDelta = { x: 0, y: 0, z: 0 };
      return;
    }
    this.correction.x += before.x - after.x;
    this.correction.y += before.y - after.y;
    this.correction.z += before.z - after.z;
  }

  predicted(before: Point, after: Point): void {
    this.predictedDelta =
      isPoint(before) && isPoint(after)
        ? { x: after.x - before.x, y: after.y - before.y, z: after.z - before.z }
        : { x: 0, y: 0, z: 0 };
  }

  /** Render between fixed simulation steps, then apply the decaying reconciliation offset. */
  local(point: Point, alpha: number): Point {
    if (!isPoint(point)) return point;
    const remainder = 1 - clamp(Number.isFinite(alpha) ? alpha : 1, 0, 1);
    return {
      x: point.x - this.predictedDelta.x * remainder + this.correction.x,
      y: point.y - this.predictedDelta.y * remainder + this.correction.y,
      z: point.z - this.predictedDelta.z * remainder + this.correction.z,
    };
  }

  private noteArrival(tick: number): void {
    const now = this.clock();
    const prior = this.previousArrival;
    if (prior && tick <= prior.tick) return;
    if (prior && tick - prior.tick <= HISTORY_LIMIT) {
      const arrivalMs = now - prior.at;
      const serverMs = (tick - prior.tick) * STEP * 1000;
      const sample = Math.abs(arrivalMs - serverMs);
      this.jitter += (sample - this.jitter) * 0.2;
      // A quiet zone can emit only sparse NPC changes. Allow two consecutive
      // gaps to raise the buffer floor, without treating silence as jitter.
      const interval = Math.min(this.previousSpan, serverMs);
      const floor = interval > MIN_BUFFER_MS ? interval + STEP * 1000 : MIN_BUFFER_MS;
      this.cadenceMs = Math.max(floor, this.cadenceMs * 0.9);
      this.previousSpan = serverMs;
    } else {
      this.previousSpan = 0;
      this.cadenceMs = MIN_BUFFER_MS;
    }
    this.previousArrival = { tick, at: now };
    this.anchor(tick, now);
  }

  private anchor(tick: number, now: number) {
    if (this.anchorTick === undefined || tick - this.anchorTick > HISTORY_LIMIT) {
      this.frameAt = now;
      this.playout = tick * STEP - this.bufferMs / 1000;
    }
    if (this.anchorTick !== undefined && tick < this.anchorTick) return;
    this.anchorTick = tick;
    this.anchorAt = now;
  }

  private get bufferMs(): number {
    return clamp(this.cadenceMs + this.jitter * 2, MIN_BUFFER_MS, MAX_BUFFER_MS);
  }
}

function interpolate(a: Snapshot, b: Snapshot, t: number): PresentedPose {
  const span = (b.tick - a.tick) * STEP;
  return {
    x: a.pose.x + (b.pose.x - a.pose.x) * t,
    y: a.pose.y + (b.pose.y - a.pose.y) * t,
    z: a.pose.z + (b.pose.z - a.pose.z) * t,
    yaw: lerpAngle(a.pose.yaw, b.pose.yaw, t),
    speed: span > 0 ? distanceXZ(a.pose, b.pose) / span : 0,
  };
}
function isPoint(p: Point): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}
function isPose(p: Pose): boolean {
  return isPoint(p) && Number.isFinite(p.yaw);
}
function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
function distanceXZ(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}
