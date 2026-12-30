import * as T from 'three';
import {
  DEFAULT_LOCOMOTION_THRESHOLDS,
  locomotionClip,
  locomotionState,
  type LocomotionState,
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
  private gait: LocomotionState = 'idle';
  private sinceMove = 0;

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
      return;
    }
    if (!this.visual) {
      this.visual = new CharacterVisual(this.cache, (message) =>
        this.log('player · ' + message),
      );
      this.root.add(this.visual.root);
    }
    // A pending valid model may hide the fallback, but failed, invalid or
    // empty representations restore it as soon as their state is known.
    this.fallback.visible = false;
    void this.visual.setRepresentation(representation).then((result) => {
      if (generation !== this.generation) return;
      this.fallback.visible = result.state !== 'ready';
    });
  }

  get canPlayLocomotion(): boolean {
    return Boolean(this.visual?.hasAnimationProfile || (this.visual?.baseAsset?.clips.size ?? 0) > 0);
  }

  /** Network positions arrive in discrete ticks. Keep the gait between packets. */
  updateLocomotion(distance: number, dt: number, networkStep = 0): void {
    if (!(dt > 0)) return;
    this.sinceMove += dt;
    if (distance > DEFAULT_LOCOMOTION_THRESHOLDS.teleportDistance) {
      this.gait = 'idle';
      this.sinceMove = 0;
    } else if (distance > 0 || this.sinceMove >= networkStep * 2) {
      const interval = networkStep ? Math.max(networkStep, this.sinceMove) : dt;
      this.gait = locomotionState(this.gait, distance / interval);
      this.sinceMove = 0;
    }
    if (!this.canPlayLocomotion) return;
    const profile = this.visual?.profile;
    const state = profile ? locomotionClip(profile, this.gait) : this.gait;
    if (state) this.applyAnimation({ state, loop: true, restart: false });
  }

  applyAnimation(request: CharacterAnimationRequest | undefined): void {
    if (!request) {
      this.visual?.clearAnimation(true);
      return;
    }
    this.visual?.applyAnimation(request);
  }

  clearAnimation(): void {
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
      }
    | undefined {
    if (!this.visual) return { state: 'fallback', parts: 0 };
    return {
      state: this.visual.state,
      animation: this.visual.animationDiagnostics,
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
