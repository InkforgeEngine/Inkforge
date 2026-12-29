import {
  clampAnimationFade,
  clampAnimationSpeed,
  computeAnimationWallDuration,
  resolveAnimationClipSpec,
  type AnimationCompletionMode,
  type AnimationProfile,
} from './profile';

export const DEFAULT_ANIMATION_LAYER = 'fullBody';

export type AnimationOwner =
  | 'default'
  | 'locomotion'
  | 'ambient'
  | 'ai'
  | 'script'
  | 'gameplay';

export const ANIMATION_OWNER_PRECEDENCE: Readonly<Record<AnimationOwner, number>> = {
  default: 0,
  locomotion: 10,
  ambient: 20,
  ai: 30,
  script: 40,
  gameplay: 50,
};

export type AnimationInterruptReason =
  | 'replace'
  | 'stop'
  | 'disable'
  | 'destroy'
  | 'timeout';

export interface AnimationMarker {
  time: number;
  name: string;
}

export interface PlayAnimationOptions {
  /** Semantic state ID (profile lookup) or direct clip name (unprofiled glTF fallback). */
  state?: string;
  /** Alias/direct clip name when `state` is omitted. */
  clip?: string;
  /** Future-proofing internal slot key. C4 exposes single-layer `'fullBody'` only. */
  layer?: string;
  loop?: boolean;
  durationSec?: number;
  speed?: number;
  startPhase?: number;
  fadeIn?: number;
  onComplete?: AnimationCompletionMode;
  markers?: readonly AnimationMarker[];
  owner?: AnimationOwner;
  token?: string;
  /** Force restart even if the same clip/state is already playing. Default true for explicit plays. */
  restart?: boolean;
}

export interface StopAnimationOptions {
  layer?: string;
  token?: string;
  owner?: AnimationOwner;
  reason?: AnimationInterruptReason;
}

export interface AnimationStateSnapshot {
  readonly entityId: string;
  readonly layer: string;
  readonly revision: number;
  readonly active: boolean;
  readonly stateId?: string;
  readonly clip?: string;
  readonly bank?: string;
  readonly loop: boolean;
  readonly playing: boolean;
  readonly hold: boolean;
  readonly speed: number;
  readonly fadeIn: number;
  readonly phase: number;
  /** True when the snapshot is a held final pose and callers should clamp to clip duration. */
  readonly phaseOmitted?: boolean;
  readonly duration?: number;
  readonly owner?: AnimationOwner;
  readonly token?: string;
}

interface InternalMarker extends AnimationMarker {
  fired: boolean;
}

interface ActiveSlot {
  layer: string;
  revision: number;
  stateId: string;
  clip: string;
  bank?: string;
  loop: boolean;
  playing: boolean;
  hold: boolean;
  onComplete: AnimationCompletionMode;
  completed: boolean;
  speed: number;
  fadeIn: number;
  elapsed: number;
  startPhase: number;
  /** Authoritative wall-clock duration in seconds, if known/bounded. */
  duration?: number;
  markers: InternalMarker[];
  owner: AnimationOwner;
  token?: string;
}

export interface AnimationControllerCallbacks {
  resolveProfile?: (entityId: string) => AnimationProfile | undefined;
  resolveClipDuration?: (
    entityId: string,
    spec: { bank?: string; clip: string },
  ) => number | undefined;
  onMarker?: (entityId: string, clip: string, name: string, slot: AnimationStateSnapshot) => void;
  onComplete?: (entityId: string, clip: string, slot: AnimationStateSnapshot) => void;
  onInterrupted?: (
    entityId: string,
    clip: string,
    reason: AnimationInterruptReason,
    slot: AnimationStateSnapshot,
  ) => void;
  onChanged?: (entityId: string, snapshot: AnimationStateSnapshot) => void;
}

function toSnapshot(entityId: string, layer: string, revision: number, slot?: ActiveSlot): AnimationStateSnapshot {
  if (!slot) {
    return {
      entityId,
      layer,
      revision,
      active: false,
      loop: false,
      playing: false,
      hold: false,
      speed: 1,
      fadeIn: 0,
      phase: 0,
    };
  }
  const clipPhase = slot.hold
    ? undefined
    : slot.startPhase + slot.elapsed * slot.speed;
  return {
    entityId,
    layer,
    revision: slot.revision,
    active: true,
    stateId: slot.stateId,
    clip: slot.clip,
    ...(slot.bank ? { bank: slot.bank } : {}),
    loop: slot.loop,
    playing: slot.playing,
    hold: slot.hold,
    speed: slot.speed,
    fadeIn: slot.fadeIn,
    phase: clipPhase ?? 0,
    ...(slot.hold ? { phaseOmitted: true } : {}),
    ...(slot.duration !== undefined ? { duration: slot.duration } : {}),
    owner: slot.owner,
    ...(slot.token ? { token: slot.token } : {}),
  };
}

/**
 * Authoritative, renderer-independent animation controller.
 *
 * Internally keyed by layer for future multi-layer expansion; C4 routes all
 * gameplay, script, AI, ambient, locomotion and default states through the
 * single `'fullBody'` slot.
 */
export class AnimationController {
  /** entityId -> (layer -> ActiveSlot) */
  private readonly slots = new Map<string, Map<string, ActiveSlot>>();
  /** entityId -> monotonic revision */
  private readonly revisions = new Map<string, number>();

  constructor(private readonly callbacks: AnimationControllerCallbacks = {}) {}

  private nextRevision(entityId: string): number {
    const next = (this.revisions.get(entityId) ?? 0) + 1;
    this.revisions.set(entityId, next);
    return next;
  }

  private getSlot(entityId: string, layer = DEFAULT_ANIMATION_LAYER): ActiveSlot | undefined {
    return this.slots.get(entityId)?.get(layer);
  }

  private setSlot(entityId: string, layer: string, slot: ActiveSlot): void {
    let map = this.slots.get(entityId);
    if (!map) {
      map = new Map();
      this.slots.set(entityId, map);
    }
    map.set(layer, slot);
  }

  private deleteSlot(entityId: string, layer: string): void {
    const map = this.slots.get(entityId);
    if (!map) return;
    map.delete(layer);
    if (!map.size) this.slots.delete(entityId);
  }

  exportRevisions(): Map<string, number> {
    return new Map(this.revisions);
  }

  seedRevisions(revisions: ReadonlyMap<string, number>): void {
    for (const [id, rev] of revisions) {
      const current = this.revisions.get(id) ?? 0;
      if (rev > current) this.revisions.set(id, rev);
    }
  }

  getRevision(entityId: string): number {
    return this.revisions.get(entityId) ?? 0;
  }

  getState(entityId: string, layer = DEFAULT_ANIMATION_LAYER): AnimationStateSnapshot | undefined {
    const slot = this.getSlot(entityId, layer);
    if (!slot) return undefined;
    return toSnapshot(entityId, layer, slot.revision, slot);
  }

  getAllActiveEntityIds(): string[] {
    return [...this.slots.keys()];
  }

  getActiveSnapshots(): AnimationStateSnapshot[] {
    const out: AnimationStateSnapshot[] = [];
    for (const [entityId, map] of this.slots) {
      for (const [layer, slot] of map) {
        out.push(toSnapshot(entityId, layer, slot.revision, slot));
      }
    }
    return out;
  }

  play(entityId: string, options: PlayAnimationOptions): boolean {
    const selector = (options.state ?? options.clip ?? '').trim();
    if (!selector) return false;
    const layer = options.layer ?? DEFAULT_ANIMATION_LAYER;
    const owner: AnimationOwner = options.owner ?? 'script';
    const current = this.getSlot(entityId, layer);

    if (current) {
      const incomingRank = ANIMATION_OWNER_PRECEDENCE[owner];
      const currentRank = ANIMATION_OWNER_PRECEDENCE[current.owner];
      if (incomingRank < currentRank) return false;

      // Never spam restart/revisions if automatic locomotion or default requests the same active clip.
      if (options.restart === false && current.stateId === selector && current.playing) {
        if (incomingRank > currentRank) current.owner = owner;
        return true;
      }
    }

    const profile = this.callbacks.resolveProfile?.(entityId);
    const resolved = resolveAnimationClipSpec(profile, selector, {
      ...(options.loop !== undefined ? { loop: options.loop } : {}),
      ...(options.speed !== undefined ? { speed: options.speed } : {}),
      ...(options.onComplete !== undefined ? { onComplete: options.onComplete } : {}),
      ...(options.fadeIn !== undefined ? { fadeIn: options.fadeIn } : {}),
    });

    const startPhase =
      typeof options.startPhase === 'number' &&
      Number.isFinite(options.startPhase) &&
      options.startPhase > 0
        ? options.startPhase
        : 0;

    const markers: InternalMarker[] = Array.isArray(options.markers)
      ? options.markers
          .filter((m) => m && Number.isFinite(m.time) && typeof m.name === 'string')
          .map((m) => ({ time: Math.max(0, m.time), name: m.name, fired: false }))
      : [];

    const intrinsicDuration = this.callbacks.resolveClipDuration?.(entityId, {
      bank: resolved.bank,
      clip: resolved.clip,
    });
    const wallDuration = computeAnimationWallDuration({
      intrinsicDuration,
      speed: resolved.speed,
      startPhase,
      durationSec: options.durationSec,
    });
    const maxMarkerTime = markers.length ? Math.max(...markers.map((m) => m.time)) : 0;
    const duration =
      wallDuration !== undefined
        ? wallDuration
        : !resolved.loop && markers.length > 0
          ? Math.max(0.05, maxMarkerTime) + 0.05
          : undefined;

    if (current) {
      const prevSnap = toSnapshot(entityId, layer, current.revision, current);
      if (!current.completed) {
        this.callbacks.onInterrupted?.(entityId, current.clip, 'replace', prevSnap);
      }
    }

    const revision = this.nextRevision(entityId);
    const slot: ActiveSlot = {
      layer,
      revision,
      stateId: resolved.stateId,
      clip: resolved.clip,
      ...(resolved.bank ? { bank: resolved.bank } : {}),
      loop: resolved.loop,
      playing: true,
      hold: false,
      onComplete: resolved.loop ? 'return' : resolved.onComplete,
      completed: false,
      speed: clampAnimationSpeed(resolved.speed),
      fadeIn: clampAnimationFade(resolved.fadeIn),
      elapsed: 0,
      startPhase,
      ...(duration !== undefined ? { duration } : {}),
      markers,
      owner,
      ...(options.token ? { token: options.token } : {}),
    };
    this.setSlot(entityId, layer, slot);
    this.callbacks.onChanged?.(entityId, toSnapshot(entityId, layer, revision, slot));
    return true;
  }

  stop(entityId: string, options: StopAnimationOptions = {}): boolean {
    const layer = options.layer ?? DEFAULT_ANIMATION_LAYER;
    const current = this.getSlot(entityId, layer);
    if (!current) return false;
    if (options.token !== undefined && current.token !== options.token) return false;
    if (
      options.owner !== undefined &&
      ANIMATION_OWNER_PRECEDENCE[options.owner] < ANIMATION_OWNER_PRECEDENCE[current.owner]
    ) {
      return false;
    }
    const reason: AnimationInterruptReason = options.reason ?? 'stop';
    const prevSnap = toSnapshot(entityId, layer, current.revision, current);
    this.deleteSlot(entityId, layer);
    const revision = this.nextRevision(entityId);
    if (!current.completed) {
      this.callbacks.onInterrupted?.(entityId, current.clip, reason, prevSnap);
    }
    this.callbacks.onChanged?.(entityId, toSnapshot(entityId, layer, revision));
    return true;
  }

  clearEntity(entityId: string, reason: AnimationInterruptReason = 'destroy'): void {
    const map = this.slots.get(entityId);
    if (!map) return;
    for (const [layer, slot] of [...map]) {
      const prevSnap = toSnapshot(entityId, layer, slot.revision, slot);
      map.delete(layer);
      const revision = this.nextRevision(entityId);
      if (!slot.completed) {
        this.callbacks.onInterrupted?.(entityId, slot.clip, reason, prevSnap);
      }
      this.callbacks.onChanged?.(entityId, toSnapshot(entityId, layer, revision));
    }
    this.slots.delete(entityId);
  }

  clearAll(): void {
    this.slots.clear();
    this.revisions.clear();
  }

  tick(dt: number, isValidEntity: (entityId: string) => boolean): void {
    if (!Number.isFinite(dt) || dt <= 0 || !this.slots.size) return;
    for (const entityId of [...this.slots.keys()]) {
      if (!isValidEntity(entityId)) {
        this.clearEntity(entityId, 'destroy');
        continue;
      }
      const map = this.slots.get(entityId);
      if (!map) continue;
      for (const [layer, slot] of [...map]) {
        if (!slot.playing) continue;
        // Authoritative wall-clock elapsed time (speed is already folded into derived duration).
        slot.elapsed += dt;
        const snap = toSnapshot(entityId, layer, slot.revision, slot);
        for (const marker of slot.markers) {
          if (!marker.fired && slot.elapsed >= marker.time) {
            marker.fired = true;
            this.callbacks.onMarker?.(entityId, slot.clip, marker.name, snap);
            // A marker listener might have replaced or stopped this slot.
            if (this.getSlot(entityId, layer)?.revision !== slot.revision) break;
          }
        }
        if (this.getSlot(entityId, layer)?.revision !== slot.revision) continue;
        if (slot.duration === undefined || slot.elapsed < slot.duration) continue;

        if (slot.loop) {
          if (slot.duration > 0) slot.elapsed %= slot.duration;
          else slot.elapsed = 0;
          for (const marker of slot.markers) marker.fired = false;
          continue;
        }

        // Non-loop natural completion: fire exactly once (including held poses).
        if (slot.completed) continue;
        slot.completed = true;
        slot.playing = false;
        slot.elapsed = slot.duration;

        if (slot.onComplete === 'hold') {
          slot.hold = true;
          const heldSnap = toSnapshot(entityId, layer, slot.revision, slot);
          this.callbacks.onComplete?.(entityId, slot.clip, heldSnap);
          // Re-check revision in case completion callback replaced/stopped the slot.
          if (this.getSlot(entityId, layer)?.revision === slot.revision) {
            this.callbacks.onChanged?.(entityId, heldSnap);
          }
        } else {
          const doneSnap = toSnapshot(entityId, layer, slot.revision, slot);
          this.deleteSlot(entityId, layer);
          this.callbacks.onComplete?.(entityId, slot.clip, doneSnap);
          // Only return to default/clear if the completion handler did not start something new.
          if (!this.getSlot(entityId, layer)) {
            const profile = this.callbacks.resolveProfile?.(entityId);
            const fallback = profile?.default;
            if (fallback && fallback !== slot.stateId) {
              this.play(entityId, {
                state: fallback,
                layer,
                owner: 'default',
                restart: false,
              });
            } else {
              const revision = this.nextRevision(entityId);
              this.callbacks.onChanged?.(entityId, toSnapshot(entityId, layer, revision));
            }
          }
        }
      }
    }
  }
}
