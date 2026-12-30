import * as T from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import {
  rotationRadians,
  offsetVector,
  validateModelRepresentation,
  type ModelPart,
  type ModelRepresentation,
  type ModelRegion,
} from '../engine/representation';
import {
  mergeRigCalibration,
  type RigCalibration,
} from '../engine/animation/calibration';
import {
  resolveAnimationClipSpec,
  type AnimationProfile,
} from '../engine/animation/profile';
import type { Ref } from '../resources/catalog';
import {
  checkModelSkeletonCompatibility,
  createModelInstance,
  type LoadedModelAsset,
  type ModelAssetCache,
  type ModelInstance,
  type ModelLease,
} from './modelCache';
import {
  skeletonMatchesSignature,
  type SkeletonCompatibility,
} from './skeletonAssembly';

import { ModelComposition } from './modelComposition';

export interface CharacterPartAttachment {
  readonly config: ModelPart;
  readonly root: T.Group;
  readonly meshes: readonly T.SkinnedMesh[];
  dispose(): void;
}

interface PartShaderUniform {
  value: T.Matrix4;
}

function cloneMaterialTree(root: T.Object3D): T.Material[] {
  const cloned: T.Material[] = [];
  root.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    const copy = (material: T.Material) => {
      const next = material.clone();
      cloned.push(next);
      return next;
    };
    object.material = Array.isArray(object.material)
      ? object.material.map(copy)
      : copy(object.material);
  });
  return cloned;
}

function applyPartMaterial(part: ModelPart, mesh: T.Mesh): void {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const material of materials) {
    if (!(material instanceof T.MeshStandardMaterial)) {
      if (part.opacity !== undefined) {
        material.transparent = part.opacity < 1;
        material.opacity = part.opacity;
        material.needsUpdate = true;
      }
      continue;
    }
    if (part.color !== undefined) material.color.set(part.color);
    if (part.opacity !== undefined) {
      material.transparent = part.opacity < 1;
      material.opacity = part.opacity;
    }
    if (part.roughness !== undefined) material.roughness = part.roughness;
    if (part.metalness !== undefined) material.metalness = part.metalness;
    material.needsUpdate = true;
  }
}

/**
 * Three attached SkinnedMesh skinning cancels the mesh's ancestor transform,
 * which makes modular part offsets/rotations/scales ineffective. Apply the same
 * part transform after skinning in the cloned part material shader; this works
 * with skinned deformation and shared geometry without mutating either.
 */
function applyPartTransformShader(material: T.Material, transform: PartShaderUniform): void {
  const previous = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    previous?.call(material, shader, renderer);
    shader.uniforms.inkforgePartTransform = transform;
    shader.vertexShader = `uniform mat4 inkforgePartTransform;\n${shader.vertexShader}`;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <skinning_vertex>',
      `#include <skinning_vertex>\n  transformed = ( inkforgePartTransform * vec4( transformed, 1.0 ) ).xyz;`,
    );
    shader.vertexShader = shader.vertexShader.replace(
      '#include <skinnormal_vertex>',
      `#include <skinnormal_vertex>\n  objectNormal = mat3( inkforgePartTransform ) * objectNormal;`,
    );
  };
  material.customProgramCacheKey = () => 'inkforge-part-transform-v1';
}

function staticMeshBounds(root: T.Object3D, target: T.Box3): T.Box3 {
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    const geometry = object.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) {
      const bindMatrix = object.userData.partBindMatrix as T.Matrix4 | undefined;
      const matrix = bindMatrix
        ? object.matrixWorld.clone().multiply(bindMatrix)
        : object.matrixWorld;
      target.union(geometry.boundingBox.clone().applyMatrix4(matrix));
    }
  });
  return target;
}

function baseSkeletonForPart(
  baseTarget: T.Object3D | T.Skeleton,
  baseAsset: LoadedModelAsset,
  compatibility: SkeletonCompatibility,
): T.Skeleton {
  if (!compatibility.compatible) {
    throw Error(compatibility.reason ?? 'Incompatible skeleton');
  }
  const index = compatibility.baseSkeletonIndex ?? 0;
  const signature = baseAsset.skeletons[index];
  if (!signature) throw Error('Matched base skeleton signature is unavailable');
  if (baseTarget instanceof T.Skeleton) {
    if (!skeletonMatchesSignature(baseTarget, signature)) {
      throw Error('Selected base skeleton does not match the compatibility result');
    }
    return baseTarget;
  }
  const candidates = new Set<T.Skeleton>();
  baseTarget.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) candidates.add(object.skeleton);
  });
  const matches = [...candidates].filter((skeleton) => skeletonMatchesSignature(skeleton, signature));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw Error('Base model has ambiguous matching skeletons');
  throw Error('Matched base skeleton is unavailable in the model instance');
}

function boneInversesMatch(
  partInverses: readonly T.Matrix4[],
  baseInverses: readonly T.Matrix4[],
  remap: readonly number[],
  tolerance = 1e-4,
): boolean {
  if (partInverses.length !== remap.length) return false;
  for (let i = 0; i < remap.length; i++) {
    const partMatrix = partInverses[i];
    const baseMatrix = baseInverses[remap[i]!];
    if (!partMatrix || !baseMatrix) return false;
    for (let e = 0; e < 16; e++) {
      if (Math.abs(partMatrix.elements[e]! - baseMatrix.elements[e]!) > tolerance) return false;
    }
  }
  return true;
}

/**
 * Create a compatible modular skinned part bound to the character's actual
 * matched base skeleton. The part's duplicate armature is never added to the
 * scene. Unsupported multi-skeleton parts are rejected by compatibility.
 *
 * When a part's joint order or inverse bind matrices differ from the base
 * skeleton (such as clothing authored in a slightly shifted bind pose), a
 * lightweight Skeleton view is created that shares the live base bones while
 * preserving the part's own boneInverses.
 */
export function assemblePart(
  baseAsset: LoadedModelAsset,
  baseTarget: T.Object3D | T.Skeleton,
  partAsset: LoadedModelAsset,
  config: ModelPart,
  lease?: ModelLease,
): CharacterPartAttachment {
  const compatibility = checkModelSkeletonCompatibility(baseAsset, partAsset, {
    allowBindPoseDifference: true,
  });
  if (!compatibility.compatible) {
    throw Error(`Incompatible modular part ${config.mesh}: ${compatibility.reason}`);
  }
  const baseSkeleton = baseSkeletonForPart(baseTarget, baseAsset, compatibility);
  const partClone = SkeletonUtils.clone(partAsset.template);
  const clonedSkeletons = new Set<T.Skeleton>();
  partClone.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) clonedSkeletons.add(object.skeleton);
  });
  const materials: T.Material[] = [];
  const temporarySkeletons: T.Skeleton[] = [];
  const boundSkeletons = new Map<T.Skeleton, T.Skeleton>();
  let partRoot: T.Group | undefined;
  const disposeClonedSkeletons = () => {
    for (const skeleton of clonedSkeletons) {
      (skeleton as T.Skeleton & { dispose?: () => void }).dispose?.();
    }
    clonedSkeletons.clear();
  };
  try {
    materials.push(...cloneMaterialTree(partClone));
    partClone.updateMatrixWorld(true);

    const offset = offsetVector(config.offset);
    const rotation = rotationRadians(config.rotation);
    const scale = config.scale ?? 1;
    const transform = new T.Matrix4().compose(
      new T.Vector3(offset[0], offset[1], offset[2]),
      new T.Quaternion().setFromEuler(new T.Euler(rotation[0], rotation[1], rotation[2])),
      new T.Vector3(scale, scale, scale),
    );
    const shaderTransform: PartShaderUniform = { value: transform };
    partRoot = new T.Group();
    partRoot.name = `part:${config.id ?? config.mesh}`;
    partRoot.position.set(offset[0], offset[1], offset[2]);
    partRoot.rotation.set(rotation[0], rotation[1], rotation[2]);
    partRoot.scale.setScalar(scale);

    const meshes: T.SkinnedMesh[] = [];
    partClone.traverse((object) => {
      if (!(object instanceof T.SkinnedMesh)) return;
      meshes.push(object);
    });
    for (const material of materials) {
      applyPartTransformShader(material, shaderTransform);
    }
    const remap = compatibility.remap;
    const effectiveRemap =
      remap ?? Array.from({ length: baseSkeleton.bones.length }, (_, index) => index);
    for (const mesh of meshes) {
      const sourceSkeleton = mesh.skeleton;
      let bindSkeleton = baseSkeleton;
      const bindPoseMatches =
        compatibility.orderMatches !== false &&
        !!sourceSkeleton &&
        boneInversesMatch(sourceSkeleton.boneInverses, baseSkeleton.boneInverses, effectiveRemap);
      if (!bindPoseMatches) {
        let partSkeleton = sourceSkeleton ? boundSkeletons.get(sourceSkeleton) : undefined;
        if (!partSkeleton) {
          // Keep the bone objects shared; create a per-part skeleton view when
          // source joint ordering or inverse bind matrices differ from base.
          const bones = remap
            ? remap.map((baseIndex) => baseSkeleton.bones[baseIndex]!)
            : [...baseSkeleton.bones];
          if (bones.some((bone) => !bone)) throw Error('Invalid skeleton remap');
          const inverses =
            sourceSkeleton && sourceSkeleton.boneInverses.length === bones.length
              ? sourceSkeleton.boneInverses.map((matrix) => matrix.clone())
              : remap
                ? remap.map((baseIndex) => baseSkeleton.boneInverses[baseIndex]!.clone())
                : baseSkeleton.boneInverses.map((matrix) => matrix.clone());
          partSkeleton = new T.Skeleton(bones, inverses);
          temporarySkeletons.push(partSkeleton);
          if (sourceSkeleton) boundSkeletons.set(sourceSkeleton, partSkeleton);
        }
        bindSkeleton = partSkeleton;
      }

      // The source bind matrix maps raw part vertices into the source model
      // space. Mesh local transforms are intentionally identity: attached
      // skinning cancels them, and the part shader applies the authored
      // transform after skinning in character-root model space.
      const bindMatrix = mesh.bindMatrix.clone();
      mesh.removeFromParent();
      mesh.position.set(0, 0, 0);
      mesh.quaternion.identity();
      mesh.scale.set(1, 1, 1);
      mesh.matrixAutoUpdate = true;
      mesh.matrixWorldNeedsUpdate = true;
      mesh.frustumCulled = false;
      mesh.userData.partTransform = transform.clone();
      mesh.userData.partBindMatrix = bindMatrix.clone();
      mesh.skeleton = bindSkeleton;
      mesh.bind(bindSkeleton, bindMatrix);
      applyPartMaterial(config, mesh);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      partRoot.add(mesh);
    }
    if (!meshes.length) throw Error(`Modular part ${config.mesh} contains no skinned meshes`);
    disposeClonedSkeletons();
    partClone.clear();
    const attachedRoot = partRoot;
    let disposed = false;
    return {
      config,
      root: attachedRoot,
      meshes,
      dispose() {
        if (disposed) return;
        disposed = true;
        attachedRoot.removeFromParent();
        for (const material of materials) material.dispose();
        for (const skeleton of temporarySkeletons) skeleton.dispose();
        temporarySkeletons.length = 0;
        attachedRoot.clear();
        lease?.release();
      },
    };
  } catch (error) {
    disposeClonedSkeletons();
    for (const material of materials) material.dispose();
    for (const skeleton of temporarySkeletons) skeleton.dispose();
    temporarySkeletons.length = 0;
    partRoot?.removeFromParent();
    partClone.clear();
    throw error;
  }
}

export interface CharacterAnimationRequest {
  readonly state: string;
  readonly revision?: number;
  readonly loop?: boolean;
  readonly speed?: number;
  readonly phase?: number;
  readonly hold?: boolean;
  readonly fadeIn?: number;
  readonly playing?: boolean;
  readonly restart?: boolean;
}

export interface CharacterAnimationDiagnostics {
  readonly profileId?: string;
  readonly activeState?: string;
  readonly activeClip?: string;
  readonly playing: boolean;
  readonly hold: boolean;
  readonly loop: boolean;
  readonly speed: number;
  readonly elapsed: number;
  readonly duration?: number;
  readonly error?: string;
}

export interface CharacterVisualState {
  readonly state: 'idle' | 'loading' | 'ready' | 'failed';
  readonly error?: string;
  readonly partErrors: readonly string[];
}

/**
 * Shared asynchronous representation instance for entities, NPCs and players.
 * Loading is generation-guarded; optional parts attach independently so a bad
 * part does not prevent a valid base from rendering.
 */
export class CharacterVisual {
  readonly root = new T.Group();
  state: CharacterVisualState['state'] = 'idle';
  error: string | undefined;
  partErrors: string[] = [];
  private revision = 0;
  private generation = 0;
  private disposed = false;
  private representation?: ModelRepresentation;
  private base?: { lease: ModelLease; instance: ModelInstance };
  private parts = new Map<string, CharacterPartAttachment>();
  private partRequests = new Map<string, number>();
  private partErrorsByKey = new Map<string, string>();
  private composition?: ModelComposition;
  private compositionErrors: string[] = [];
  private regions: readonly ModelRegion[] = [];
  private rigCalibration?: RigCalibration;
  private rigCalibrationRef?: string;
  private animationProfile?: AnimationProfile;
  private animationProfileRef?: string;
  private animationBankRefs: ReadonlyMap<string, Ref> = new Map();
  private desiredAnimation?: CharacterAnimationRequest;
  private animSerial = 0;
  private bankLeases = new Map<string, ModelLease>();
  private lastAppliedAnimKey?: string;
  private isDefaultAnim = false;
  private activeAnimState?: {
    state: string;
    clip: string;
    playing: boolean;
    hold: boolean;
    loop: boolean;
    speed: number;
    elapsed: number;
    duration?: number;
  };
  private animError?: string;

  constructor(
    private readonly cache: ModelAssetCache,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Monotonic version used by outline caches to detect structural visual changes. */
  get version(): number {
    return this.revision;
  }

  get baseInstance(): ModelInstance | undefined {
    return this.base?.instance;
  }

  get baseAsset(): LoadedModelAsset | undefined {
    return this.base?.instance.asset;
  }

  get profile(): AnimationProfile | undefined {
    return this.animationProfile;
  }

  get hasAnimationProfile(): boolean {
    return this.animationProfile !== undefined;
  }

  get partCount(): number {
    return this.parts.size;
  }

  get animationDiagnostics(): CharacterAnimationDiagnostics {
    return {
      ...(this.animationProfileRef ? { profileId: this.animationProfileRef } : {}),
      ...(this.activeAnimState
        ? {
            activeState: this.activeAnimState.state,
            activeClip: this.activeAnimState.clip,
            playing: this.activeAnimState.playing,
            hold: this.activeAnimState.hold,
            loop: this.activeAnimState.loop,
            speed: this.activeAnimState.speed,
            elapsed: this.activeAnimState.elapsed,
            ...(this.activeAnimState.duration !== undefined
              ? { duration: this.activeAnimState.duration }
              : {}),
          }
        : { playing: false, hold: false, loop: false, speed: 1, elapsed: 0 }),
      ...(this.animError ? { error: this.animError } : {}),
    };
  }

  applyAnimation(request: CharacterAnimationRequest | undefined): void {
    if (!request || !request.state) {
      this.clearAnimation();
      return;
    }
    if (
      this.desiredAnimation?.revision !== undefined &&
      request.revision !== undefined &&
      request.revision < this.desiredAnimation.revision
    ) {
      return;
    }
    const animKey =
      request.revision !== undefined
        ? `${request.revision}:${request.state}:${request.playing !== false}:${request.hold === true}`
        : `${request.state}:${request.loop === true}:${request.playing !== false}:${request.hold === true}`;
    // Deduplicate unconditionally on animKey so pending async bank loads or
    // failed clips never livelock or spam errors every render frame.
    if (this.base && !this.base.instance.disposed && animKey === this.lastAppliedAnimKey) return;
    this.isDefaultAnim = false;
    this.desiredAnimation = request;
    if (!this.base || this.base.instance.disposed || this.disposed) return;
    // Semantic states need their profile even when the base mesh has already loaded.
    // syncAnimationProfile replays the latest request once the bank mapping is ready.
    if (this.animationProfileRef && !this.animationProfile) return;
    this.lastAppliedAnimKey = animKey;
    const serial = ++this.animSerial;
    void this.resolveAndPlayAnimation(serial, request);
  }

  clearAnimation(restoreDefault = false): void {
    this.animSerial++;
    this.desiredAnimation = undefined;
    this.lastAppliedAnimKey = undefined;
    this.activeAnimState = undefined;
    this.animError = undefined;
    this.isDefaultAnim = false;
    this.base?.instance.stopClip();
    if (restoreDefault && this.animationProfile?.default && this.base && !this.base.instance.disposed) {
      this.isDefaultAnim = true;
      const serial = ++this.animSerial;
      void this.resolveAndPlayAnimation(serial, {
        state: this.animationProfile.default,
        loop: true,
        restart: false,
      });
    }
  }

  get hasDefaultAnimation(): boolean {
    return this.isDefaultAnim;
  }

  private async resolveAndPlayAnimation(
    serial: number,
    request: CharacterAnimationRequest,
  ): Promise<void> {
    const base = this.base;
    if (!base || base.instance.disposed || this.disposed || serial !== this.animSerial) return;
    const resolved = resolveAnimationClipSpec(this.animationProfile, request.state, {
      ...(request.loop !== undefined ? { loop: request.loop } : {}),
      ...(request.speed !== undefined ? { speed: request.speed } : {}),
      ...(request.fadeIn !== undefined ? { fadeIn: request.fadeIn } : {}),
      ...(request.hold ? { onComplete: 'hold' as const } : {}),
    });
    const hold = request.hold === true || request.playing === false;
    try {
      const effectiveCalibration = mergeRigCalibration(
        this.rigCalibration,
        resolved.calibration,
      );
      const adaptOptions =
        effectiveCalibration || resolved.adjustments
          ? {
              ...(effectiveCalibration ? { calibration: effectiveCalibration } : {}),
              ...(resolved.adjustments ? { adjustments: resolved.adjustments } : {}),
            }
          : undefined;
      let clipAsset: T.AnimationClip;
      if (!resolved.bank || resolved.bank === base.lease.asset.ref.id) {
        const entry = base.lease.asset.clips.get(resolved.clip);
        if (!entry) {
          throw Error(
            `Animation clip "${resolved.clip}" is missing from base model ${base.lease.asset.ref.id}`,
          );
        }
        clipAsset =
          adaptOptions && base.lease.asset.skeletons.length === 1
            ? this.cache.getAdaptedClip(
                base.lease.asset,
                base.lease.asset,
                resolved.clip,
                adaptOptions,
              )
            : entry.clip;
      } else {
        let lease = this.bankLeases.get(resolved.bank);
        if (!lease) {
          const bankTarget = this.animationBankRefs.get(resolved.bank) ?? resolved.bank;
          const acquired = await this.cache.acquire(bankTarget);
          if (this.disposed || serial !== this.animSerial || this.base !== base) {
            acquired.release();
            return;
          }
          lease = acquired;
          this.bankLeases.set(resolved.bank, lease);
        }
        clipAsset = this.cache.getAdaptedClip(
          lease.asset,
          base.lease.asset,
          resolved.clip,
          adaptOptions,
        );
      }
      if (this.disposed || serial !== this.animSerial || this.base !== base) return;
      base.instance.playClipAsset(clipAsset, {
        loop: hold ? false : resolved.loop,
        speed: resolved.speed,
        phase: request.phase,
        hold,
        fadeIn: resolved.fadeIn,
        restart: request.restart,
      });
      this.animError = undefined;
      this.activeAnimState = {
        state: resolved.stateId,
        clip: resolved.clip,
        playing: !hold,
        hold,
        loop: hold ? false : resolved.loop,
        speed: resolved.speed,
        elapsed:
          typeof request.phase === 'number' && Number.isFinite(request.phase)
            ? Math.max(0, request.phase)
            : hold
              ? clipAsset.duration
              : 0,
        duration: clipAsset.duration,
      };
    } catch (error) {
      if (this.disposed || serial !== this.animSerial) return;
      this.animError = (error as Error).message;
      this.activeAnimState = undefined;
      this.base?.instance.stopClip();
      this.log(`animation ${request.state}: ${this.animError}`);
    }
  }

  private bumpRevision(): void {
    this.revision++;
  }

  private refreshPartErrors(): void {
    this.partErrors = [...this.partErrorsByKey.values(), ...this.compositionErrors];
  }

  private partKey(part: ModelPart): string {
    return part.id ?? part.mesh;
  }

  private partSignature(part: ModelPart): string {
    return JSON.stringify(part);
  }

  private setRootTransform(representation: ModelRepresentation): void {
    const offset = offsetVector(representation.offset);
    const rotation = rotationRadians(representation.rotation);
    this.root.position.set(offset[0], offset[1], offset[2]);
    this.root.rotation.set(rotation[0], rotation[1], rotation[2]);
    this.root.scale.setScalar(representation.scale ?? 1);
  }

  private disposePart(key: string): void {
    const part = this.parts.get(key);
    if (!part) return;
    part.dispose();
    this.parts.delete(key);
    this.partErrorsByKey.delete(key);
    this.refreshPartErrors();
    this.bumpRevision();
  }

  private syncComposition(): void {
    if (!this.composition) return;
    this.compositionErrors = this.composition.sync(this.regions, this.parts.values());
    this.refreshPartErrors();
  }

  private disposeBase(): void {
    if (!this.base) return;
    this.composition?.sync([], []);
    this.composition = undefined;
    this.compositionErrors = [];
    this.refreshPartErrors();
    this.base.instance.dispose();
    this.base.lease.release();
    this.base = undefined;
  }

  private clearAll(): void {
    this.animSerial++;
    for (const lease of this.bankLeases.values()) lease.release();
    this.bankLeases.clear();
    this.rigCalibration = undefined;
    this.rigCalibrationRef = undefined;
    this.animationProfile = undefined;
    this.animationProfileRef = undefined;
    this.animationBankRefs = new Map();
    this.activeAnimState = undefined;
    this.lastAppliedAnimKey = undefined;
    this.animError = undefined;
    this.isDefaultAnim = false;
    for (const key of [...this.parts.keys()]) this.disposePart(key);
    this.partRequests.clear();
    this.partErrorsByKey.clear();
    this.refreshPartErrors();
    this.disposeBase();
    this.regions = [];
    this.root.clear();
    this.bumpRevision();
  }

  /** Retry a previously failed profile load once authoring hydration mounts the resource. */
  retryFailedAnimationProfile(): void {
    if (this.disposed || !this.base || !this.animError || !this.animationProfileRef) return;
    if (this.animationProfileRef === '__inline_preview__') return;
    const ref = this.animationProfileRef;
    this.animationProfileRef = undefined;
    this.animError = undefined;
    this.syncAnimationProfile(this.generation, ref);
  }

  /** Apply an unsaved/in-memory rig calibration directly (used by Studio's live calibration preview). */
  setInlineRigCalibration(calibration: RigCalibration | undefined): void {
    this.rigCalibration = calibration;
    this.rigCalibrationRef = calibration ? '__inline_preview__' : undefined;
    this.lastAppliedAnimKey = undefined;
  }

  private syncRigCalibration(generation: number, ref: string | undefined): void {
    if (ref === this.rigCalibrationRef && (!ref || this.rigCalibration)) return;
    this.rigCalibration = undefined;
    this.lastAppliedAnimKey = undefined;
    if (!ref) {
      this.rigCalibrationRef = undefined;
      if (this.desiredAnimation) this.applyAnimation(this.desiredAnimation);
      else if (this.isDefaultAnim && this.animationProfile?.default) {
        const serial = ++this.animSerial;
        void this.resolveAndPlayAnimation(serial, {
          state: this.animationProfile.default,
          loop: true,
          restart: false,
        });
      }
      return;
    }
    this.rigCalibrationRef = ref;
    void this.cache
      .loadRigCalibration(ref)
      .then((calibration) => {
        if (this.disposed || generation !== this.generation || this.rigCalibrationRef !== ref) return;
        this.rigCalibration = calibration;
        this.lastAppliedAnimKey = undefined;
        if (this.desiredAnimation) {
          this.applyAnimation(this.desiredAnimation);
        } else if (this.isDefaultAnim && this.animationProfile?.default) {
          const serial = ++this.animSerial;
          void this.resolveAndPlayAnimation(serial, {
            state: this.animationProfile.default,
            loop: true,
            restart: false,
          });
        }
      })
      .catch((error) => {
        if (this.disposed || generation !== this.generation || this.rigCalibrationRef !== ref) return;
        this.log(`rig calibration ${ref}: ${(error as Error).message}`);
      });
  }

  /** Apply an unsaved/in-memory animation profile directly (used by Studio's live profile preview). */
  setInlineAnimationProfile(profile: AnimationProfile | undefined, bankRefs: ReadonlyMap<string, Ref> = new Map()): void {
    for (const lease of this.bankLeases.values()) lease.release();
    this.bankLeases.clear();
    this.animationProfile = profile;
    this.animationProfileRef = profile ? '__inline_preview__' : undefined;
    this.animationBankRefs = bankRefs;
    this.lastAppliedAnimKey = undefined;
    this.animError = undefined;
  }

  private syncAnimationProfile(generation: number, ref: string | undefined): void {
    // A same-base outfit edit invalidates the previous generation's pending callback.
    if (ref === this.animationProfileRef && (!ref || this.animationProfile)) return;
    this.animSerial++;
    this.animationProfile = undefined;
    this.animError = undefined;
    for (const lease of this.bankLeases.values()) lease.release();
    this.bankLeases.clear();
    this.animationBankRefs = new Map();
    this.lastAppliedAnimKey = undefined;
    if (!ref) {
      this.animationProfile = undefined;
      this.animationProfileRef = undefined;
      if (this.desiredAnimation) this.applyAnimation(this.desiredAnimation);
      else this.clearAnimation();
      return;
    }
    this.animationProfileRef = ref;
    void this.cache
      .loadAnimationProfile(ref)
      .then(({ profile, bankRefs }) => {
        if (this.disposed || generation !== this.generation || this.animationProfileRef !== ref) return;
        this.animationProfile = profile;
        this.animationBankRefs = bankRefs;
        this.lastAppliedAnimKey = undefined;
        if (this.desiredAnimation) {
          this.applyAnimation(this.desiredAnimation);
        } else if (profile.default) {
          this.isDefaultAnim = true;
          const serial = ++this.animSerial;
          void this.resolveAndPlayAnimation(serial, {
            state: profile.default,
            loop: true,
            restart: false,
          });
        }
      })
      .catch((error) => {
        if (this.disposed || generation !== this.generation || this.animationProfileRef !== ref) return;
        this.animError = `animation profile ${ref}: ${(error as Error).message}`;
        this.log(this.animError);
        this.lastAppliedAnimKey = undefined;
        if (this.desiredAnimation) this.applyAnimation(this.desiredAnimation);
      });
  }

  private currentPartConfigs(rep: ModelRepresentation | undefined): Map<string, ModelPart> {
    const out = new Map<string, ModelPart>();
    for (const part of rep?.parts ?? []) {
      if (part.visible === false) continue;
      out.set(this.partKey(part), part);
    }
    return out;
  }

  private isCurrentPartRequest(
    generation: number,
    key: string,
    request: number,
    config: string,
  ): boolean {
    if (
      this.disposed ||
      generation !== this.generation ||
      this.partRequests.get(key) !== request ||
      !this.representation
    ) {
      return false;
    }
    const current = this.currentPartConfigs(this.representation).get(key);
    return !!current && this.partSignature(current) === config;
  }

  private startPartLoad(
    generation: number,
    part: ModelPart,
    base: { lease: ModelLease; instance: ModelInstance },
  ): void {
    const key = this.partKey(part);
    const request = (this.partRequests.get(key) ?? 0) + 1;
    this.partRequests.set(key, request);
    const config = this.partSignature(part);
    this.partErrorsByKey.delete(key);
    this.refreshPartErrors();
    void this.cache.acquire(part.mesh).then(
      (lease) => {
        if (!this.isCurrentPartRequest(generation, key, request, config)) {
          lease.release();
          return;
        }
        try {
          const attachment = assemblePart(base.instance.asset, base.instance.root, lease.asset, part, lease);
          this.parts.set(key, attachment);
          this.partErrorsByKey.delete(key);
          this.refreshPartErrors();
          base.instance.root.add(attachment.root);
          if (part.mode === 'replace') this.syncComposition();
          this.bumpRevision();
        } catch (error) {
          lease.release();
          if (!this.isCurrentPartRequest(generation, key, request, config)) return;
          const message = `part ${part.mesh}: ${(error as Error).message}`;
          this.partErrorsByKey.set(key, message);
          this.refreshPartErrors();
          this.bumpRevision();
          this.log(message);
        }
      },
      (error) => {
        if (!this.isCurrentPartRequest(generation, key, request, config)) return;
        const message = `part ${part.mesh}: ${(error as Error).message}`;
        this.partErrorsByKey.set(key, message);
        this.refreshPartErrors();
        this.bumpRevision();
        this.log(message);
      },
    );
  }

  private syncParts(
    generation: number,
    rep: ModelRepresentation | undefined,
    base: { lease: ModelLease; instance: ModelInstance },
  ): void {
    const wanted = this.currentPartConfigs(rep);
    for (const [key, attachment] of [...this.parts.entries()]) {
      const next = wanted.get(key);
      if (!next || this.partSignature(next) !== this.partSignature(attachment.config)) {
        attachment.dispose();
        this.parts.delete(key);
        this.partErrorsByKey.delete(key);
        this.partRequests.delete(key);
        this.refreshPartErrors();
        this.bumpRevision();
      }
    }
    for (const key of [...this.partErrorsByKey.keys()]) {
      if (!wanted.has(key)) {
        this.partErrorsByKey.delete(key);
        this.refreshPartErrors();
      }
    }
    for (const part of wanted.values()) {
      const key = this.partKey(part);
      const existing = this.parts.get(key);
      if (existing && this.partSignature(existing.config) === this.partSignature(part)) continue;
      if (existing) {
        existing.dispose();
        this.parts.delete(key);
      }
      this.startPartLoad(generation, part, base);
    }
    // A same-base edit may introduce the first replacement after overlays have loaded.
    if (!this.composition && rep?.parts?.some((p) => p.visible !== false && p.mode === 'replace')) {
      const attached = new Set<T.Mesh>();
      for (const part of this.parts.values()) for (const mesh of part.meshes) attached.add(mesh);
      this.composition = new ModelComposition(base.instance.root, attached);
    }
    this.syncComposition();
  }

  /**
   * Apply a representation. Same-base part changes preserve the loaded base
   * instance (and therefore its current skeleton pose); base changes replace
   * the complete representation.
   */
  async setRepresentation(rep: ModelRepresentation | undefined | null): Promise<CharacterVisualState> {
    if (this.disposed) return { state: 'failed', error: 'Character visual disposed', partErrors: [] };
    const generation = ++this.generation;
    if (rep === undefined || rep === null) {
      this.representation = undefined;
      this.clearAll();
      this.state = 'idle';
      this.error = undefined;
      this.partErrors = [];
      return { state: 'idle', partErrors: [] };
    }
    let normalized: ModelRepresentation | null;
    try {
      normalized = validateModelRepresentation(rep);
    } catch (error) {
      this.representation = undefined;
      this.clearAll();
      this.state = 'failed';
      this.error = (error as Error).message;
      this.log(this.error);
      return { state: 'failed', error: this.error, partErrors: [] };
    }
    if (!normalized) {
      this.representation = undefined;
      this.clearAll();
      this.state = 'idle';
      this.error = undefined;
      this.partErrors = [];
      return { state: 'idle', partErrors: [] };
    }
    const baseRef = normalized.base;
    if (!baseRef) {
      this.representation = undefined;
      this.clearAll();
      this.state = 'failed';
      this.error = 'Representation has no base model';
      this.log(this.error);
      return { state: 'failed', error: this.error, partErrors: [] };
    }
    let regions: readonly ModelRegion[] = [];
    if (normalized.regionSet) {
      try {
        regions = (await this.cache.loadRegionSet(normalized.regionSet, baseRef)).regions;
      } catch (error) {
        if (this.disposed || generation !== this.generation) {
          return { state: this.state, ...(this.error ? { error: this.error } : {}), partErrors: [] };
        }
        this.representation = undefined;
        this.clearAll();
        this.state = 'failed';
        this.error = `region set ${normalized.regionSet}: ${(error as Error).message}`;
        this.log(this.error);
        return { state: 'failed', error: this.error, partErrors: [] };
      }
      if (this.disposed || generation !== this.generation) {
        return { state: this.state, ...(this.error ? { error: this.error } : {}), partErrors: [] };
      }
    }
    const sameBase =
      this.representation?.base === baseRef &&
      this.base !== undefined &&
      !this.base.instance.disposed;
    this.representation = normalized;
    this.setRootTransform(normalized);
    if (sameBase && this.base) {
      this.regions = regions;
      this.state = 'ready';
      this.error = undefined;
      this.syncParts(generation, normalized, this.base);
      this.syncRigCalibration(generation, normalized.rigCalibration);
      this.syncAnimationProfile(generation, normalized.animationProfile);
      this.bumpRevision();
      return { state: 'ready', partErrors: [...this.partErrors] };
    }
    this.clearAll();
    this.regions = regions;
    this.representation = normalized;
    this.setRootTransform(normalized);
    this.state = 'loading';
    this.error = undefined;
    this.partErrors = [];
    let lease: ModelLease;
    try {
      lease = await this.cache.acquire(baseRef);
    } catch (error) {
      if (generation === this.generation && !this.disposed) {
        this.state = 'failed';
        this.error = (error as Error).message;
        this.bumpRevision();
        this.log(`base ${baseRef}: ${this.error}`);
      }
      return { state: this.state, ...(this.error ? { error: this.error } : {}), partErrors: [] };
    }
    if (this.disposed || generation !== this.generation) {
      lease.release();
      return { state: this.state, ...(this.error ? { error: this.error } : {}), partErrors: [] };
    }
    let instance: ModelInstance;
    try {
      instance = createModelInstance(lease.asset);
    } catch (error) {
      lease.release();
      this.state = 'failed';
      this.error = (error as Error).message;
      this.bumpRevision();
      this.log(`base ${baseRef}: ${this.error}`);
      return { state: 'failed', error: this.error, partErrors: [] };
    }
    this.base = { lease, instance };
    this.root.add(instance.root);
    this.state = 'ready';
    this.syncParts(generation, normalized, this.base);
    this.syncRigCalibration(generation, normalized.rigCalibration);
    this.syncAnimationProfile(generation, normalized.animationProfile);
    if (!normalized.animationProfile && this.desiredAnimation) {
      this.applyAnimation(this.desiredAnimation);
    }
    this.bumpRevision();
    return { state: this.state, partErrors: [...this.partErrors] };
  }

  /**
   * Conservative world-space bounds including representation transforms and
   * optional parts. Animated limbs are covered by the asset's static envelope;
   * C4 refines clip/root-motion bounds through the animation controller.
   */
  bounds(): T.Box3 | undefined {
    const asset = this.baseAsset;
    if (!asset) return undefined;
    this.root.updateWorldMatrix(true, true);
    const source = asset.animatedBounds ?? asset.bounds;
    const box =
      source && !source.isEmpty()
        ? source.clone().applyMatrix4(this.root.matrixWorld)
        : new T.Box3();
    // SkinnedMesh.computeBoundingBox already applies bone world transforms in
    // attached bind mode; Box3.setFromObject would double-transform the entity
    // matrix. Project immutable geometry boxes by mesh matrices instead.
    staticMeshBounds(this.root, box);
    for (const part of this.parts.values()) staticMeshBounds(part.root, box);
    return box.isEmpty() ? undefined : box;
  }

  update(dt: number): void {
    if (this.disposed) return;
    this.base?.instance.update(dt);
    if (this.activeAnimState && this.activeAnimState.playing && Number.isFinite(dt) && dt > 0) {
      this.activeAnimState.elapsed += dt * this.activeAnimState.speed;
      if (
        this.activeAnimState.loop &&
        this.activeAnimState.duration &&
        this.activeAnimState.duration > 0
      ) {
        this.activeAnimState.elapsed %= this.activeAnimState.duration;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.animSerial++;
    for (const lease of this.bankLeases.values()) lease.release();
    this.bankLeases.clear();
    this.representation = undefined;
    this.clearAll();
    this.state = 'idle';
    this.error = undefined;
    this.animError = undefined;
    this.partErrors = [];
    this.root.removeFromParent();
    this.bumpRevision();
  }
}
