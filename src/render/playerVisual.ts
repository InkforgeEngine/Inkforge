import * as T from 'three';
import {
  DEFAULT_LOCOMOTION_THRESHOLDS,
  locomotionClip,
  VisualGait,
} from '../engine/animation/locomotion';
import type { ModelRepresentation } from '../engine/representation';
import type { ModelAssetCache } from './modelCache';
import {
  CharacterVisual,
  type CharacterAnimationDiagnostics,
  type CharacterAnimationRequest,
} from './characterVisual';

/**
 * Shared local/remote player representation view. The procedural/Yam avatar
 * remains the fallback when no authored representation is configured; an
 * authored representation uses the same CharacterVisual factory as entities.
 */
export class PlayerAvatarView {
  readonly root = new T.Group();
  readonly fallback: T.Group;
  private visual?: CharacterVisual;
  private key = '__unset__';
  private generation = 0;
  private gait = new VisualGait();
  private explicitAnimation = false;
  private dead = false;

  constructor(
    private readonly cache: ModelAssetCache,
    fallbackTemplate: T.Group,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.fallback = fallbackTemplate.clone(true) as T.Group;
    this.root.add(this.fallback);
  }

  setRepresentation(representation: ModelRepresentation | null | undefined): void {
    const key = representation ? JSON.stringify(representation) : '__fallback__';
    if (key === this.key) return;
    this.key = key;
    const generation = ++this.generation;
    if (!representation) {
      this.visual?.dispose();
      this.visual = undefined;
      this.fallback.visible = true;
      if (this.dead) this.applyDeathVisual();
      return;
    }
    if (!this.visual) {
      this.visual = new CharacterVisual(this.cache, (message) => this.log('player · ' + message));
      this.root.add(this.visual.root);
    }
    // A pending valid model may hide the fallback, but failed, invalid or
    // empty representations restore it as soon as their state is known.
    this.fallback.visible = false;
    void this.visual.setRepresentation(representation).then((result) => {
      if (generation !== this.generation) return;
      this.fallback.visible = result.state !== 'ready';
      if (this.dead) this.applyDeathVisual();
    });
  }

  private findDeathState(): string | undefined {
    const profileClips = this.visual?.profile?.clips ?? [];
    for (const entry of profileClips) {
      if (/^(death|die|dead)$/i.test(entry.id) || /\b(death|die|dead)\b/i.test(entry.clip)) {
        return entry.id;
      }
    }
    const baseClips = this.visual?.baseAsset?.clips;
    if (baseClips) {
      for (const name of baseClips.keys()) {
        if (/\b(death|die|dead)\b/i.test(name)) return name;
      }
    }
    return undefined;
  }

  private applyDeathVisual(): void {
    const deathState = this.findDeathState();
    const target = this.visual?.root ?? this.fallback;
    if (deathState && this.visual) {
      target.rotation.x = 0;
      target.position.y = 0;
      this.explicitAnimation = true;
      this.visual.applyAnimation({ state: deathState, loop: false, hold: true, restart: true });
      return;
    }
    // Fallback downed pose so every rig reads as dead in multiplayer even without a death clip.
    this.explicitAnimation = true;
    this.visual?.clearAnimation(false);
    target.rotation.x = -Math.PI / 2;
    target.position.y = 0.22;
  }

  setDead(dead: boolean): void {
    if (this.dead === dead) return;
    this.dead = dead;
    if (dead) {
      this.applyDeathVisual();
      return;
    }
    this.fallback.rotation.x = 0;
    this.fallback.position.y = 0;
    if (this.visual) {
      this.visual.root.rotation.x = 0;
      this.visual.root.position.y = 0;
    }
    this.explicitAnimation = false;
    this.visual?.clearAnimation(true);
  }

  get canPlayLocomotion(): boolean {
    return Boolean(this.visual?.hasAnimationProfile || (this.visual?.baseAsset?.clips.size ?? 0) > 0);
  }

  /** Network positions arrive in discrete ticks. Keep the gait between packets. */
  updateLocomotion(distance: number, dt: number, networkStep = 0, actualSpeed?: number): void {
    if (!(dt > 0) || this.dead) return;
    const teleported = distance > DEFAULT_LOCOMOTION_THRESHOLDS.teleportDistance;
    const speed = actualSpeed ?? distance / (networkStep || dt);
    const gait = teleported
      ? this.gait.update(0, dt, 0)
      : this.gait.update(speed, dt, networkStep * 3, actualSpeed !== undefined);
    if (!this.canPlayLocomotion) return;
    if (this.explicitAnimation) return;
    const profile = this.visual?.profile;
    const state = profile ? locomotionClip(profile, gait) : gait;
    if (state) this.visual?.applyAnimation({ state, loop: true, restart: false });
  }

  applyAnimation(request: CharacterAnimationRequest | undefined): void {
    this.explicitAnimation = Boolean(request);
    if (!request) {
      this.visual?.clearAnimation(true);
      return;
    }
    this.visual?.applyAnimation(request);
  }

  clearAnimation(): void {
    this.explicitAnimation = false;
    this.visual?.clearAnimation(true);
  }

  get modelState():
    | {
        state: 'fallback' | 'idle' | 'loading' | 'ready' | 'failed';
        key?: string;
        format?: string;
        parts?: number;
        meshes?: number;
        materials?: number;
        textureFingerprints?: readonly string[];
        animation?: CharacterAnimationDiagnostics;
        downedPose?: 'clip' | 'fallback';
      }
    | undefined {
    const target = this.visual?.root ?? this.fallback;
    const animation = this.visual?.animationDiagnostics;
    const downedPose = this.dead && target.rotation.x === -Math.PI / 2
      ? 'fallback' as const
      : this.dead && animation?.hold && animation.activeClip ? 'clip' as const : undefined;
    if (!this.visual) return { state: 'fallback', parts: 0, downedPose };
    return {
      state: this.visual.state,
      animation,
      downedPose,
      ...(this.visual.baseAsset
        ? {
            key: this.visual.baseAsset.key,
            format: this.visual.baseAsset.format,
            meshes: this.visual.baseAsset.meshCount,
            materials: this.visual.baseAsset.materialCount,
            ...(this.visual.baseAsset.textureFingerprints
              ? { textureFingerprints: this.visual.baseAsset.textureFingerprints }
              : {}),
          }
        : {}),
      parts: this.visual.partCount,
    };
  }

  update(dt: number): void {
    this.visual?.update(dt);
  }

  dispose(): void {
    this.generation++;
    this.visual?.dispose();
    this.visual = undefined;
    this.root.removeFromParent();
    this.root.clear();
  }
}
