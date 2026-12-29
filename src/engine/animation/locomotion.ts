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

    let next: LocomotionState = prev.state;
    if (prev.state === 'idle') {
      if (speed >= this.thresholds.runEnter) next = 'run';
      else if (speed >= this.thresholds.walkEnter) next = 'walk';
    } else if (prev.state === 'walk') {
      if (speed >= this.thresholds.runEnter) next = 'run';
      else if (speed <= this.thresholds.walkExit) next = 'idle';
    } else {
      if (speed <= this.thresholds.walkExit) next = 'idle';
      else if (speed <= this.thresholds.runExit) next = 'walk';
    }
    prev.state = next;

    // Resolve the best matching semantic state available in the entity's profile.
    const available = new Set(profile.clips.map((c) => c.id));
    const chosen =
      next === 'run'
        ? available.has('run')
          ? 'run'
          : available.has('walk')
            ? 'walk'
            : profile.default
        : next === 'walk'
          ? available.has('walk')
            ? 'walk'
            : profile.default
          : available.has('idle')
            ? 'idle'
            : profile.default;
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
