import type { Point } from '../terrain';
import type { AnimationProfile } from './profile';
import type { AnimationController } from './controller';

export type LocomotionState = 'idle' | 'walk' | 'run';

export interface LocomotionThresholds {
  readonly walkEnter: number;
  readonly walkExit: number;
  readonly runEnter: number;
  readonly runExit: number;
  /** Ignore single-tick teleports larger than this distance (meters). */
  readonly teleportDistance: number;
}

export const DEFAULT_LOCOMOTION_THRESHOLDS: LocomotionThresholds = {
  walkEnter: 0.15,
  walkExit: 0.08,
  runEnter: 4.2,
  runExit: 3.6,
  teleportDistance: 5,
};

export function locomotionState(
  previous: LocomotionState,
  speed: number,
  thresholds = DEFAULT_LOCOMOTION_THRESHOLDS,
): LocomotionState {
  if (speed >= thresholds.runEnter || (previous === 'run' && speed > thresholds.runExit)) return 'run';
  if (speed >= thresholds.walkEnter || (previous !== 'idle' && speed > thresholds.walkExit)) return 'walk';
  return 'idle';
}

export function locomotionClip(profile: AnimationProfile, state: LocomotionState) {
  const match = profile.clips.find((clip) => clip.id === state);
  if (match) return match.id;
  if (state === 'run' && profile.clips.some((clip) => clip.id === 'walk')) return 'walk';
  return profile.default;
}

/** Render-only velocity filter shared by player avatars and unowned NPC visuals. */
export class VisualGait {
  private state: LocomotionState = 'idle';
  private speed = 0;
  private stopped = 0;

  update(speed: number, dt: number, idleGrace: number, smooth = true): LocomotionState {
    if (speed <= DEFAULT_LOCOMOTION_THRESHOLDS.walkExit) {
      // A short gap should not produce a run -> walk -> idle sequence.
      this.stopped += dt;
      if (this.stopped >= idleGrace) {
        this.speed = 0;
        this.state = 'idle';
      }
    } else {
      this.stopped = 0;
      const alpha = smooth && this.speed > 0 ? 1 - Math.exp(-dt / 0.07) : 1;
      this.speed += (speed - this.speed) * alpha;
      this.state = locomotionState(this.state, this.speed);
    }
    return this.state;
  }
}

interface EntityTrack {
  lastPos: Point;
  state: LocomotionState;
  speed: number;
}

/**
 * Derives automatic idle/walk/run locomotion strictly from actual physical
 * movement displacement (never navigation intent or pathfinding goals).
 * Only drives the `'locomotion'` ownership tier, so AI/script/gameplay actions
 * are never overwritten.
 */
export class LocomotionTracker {
  private readonly tracks = new Map<string, EntityTrack>();

  constructor(private readonly thresholds: LocomotionThresholds = DEFAULT_LOCOMOTION_THRESHOLDS) {}

  clearEntity(entityId: string): void {
    this.tracks.delete(entityId);
  }

  clearAll(): void {
    this.tracks.clear();
  }

  getState(entityId: string): { state: LocomotionState; speed: number } | undefined {
    const track = this.tracks.get(entityId);
    return track ? { state: track.state, speed: track.speed } : undefined;
  }

  update(
    entityId: string,
    position: Point,
    dt: number,
    profile: AnimationProfile | undefined,
    controller: AnimationController,
  ): void {
    if (!profile) {
      this.tracks.delete(entityId);
      return;
    }
    const prev = this.tracks.get(entityId);
    if (!prev || !Number.isFinite(dt) || dt <= 0) {
      this.tracks.set(entityId, { lastPos: { ...position }, state: 'idle', speed: 0 });
      return;
    }
    const dist = Math.hypot(position.x - prev.lastPos.x, position.z - prev.lastPos.z);
    prev.lastPos = { ...position };
    const speed = dist > this.thresholds.teleportDistance ? 0 : dist / dt;
    prev.speed = speed;

    prev.state = locomotionState(prev.state, speed, this.thresholds);
    const chosen = locomotionClip(profile, prev.state);
    if (!chosen) return;

    const current = controller.getState(entityId);
    if (
      current &&
      current.owner !== 'default' &&
      current.owner !== 'locomotion'
    ) {
      return;
    }
    const entry = profile.clips.find((c) => c.id === chosen);
    controller.play(entityId, {
      state: chosen,
      owner: 'locomotion',
      ...(entry?.loop !== undefined ? {} : { loop: true }),
      restart: false,
    });
  }
}
