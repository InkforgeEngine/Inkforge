import * as T from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import {
  rotationRadians,
  offsetVector,
  type ModelPart,
  type ModelRepresentation,
} from '../engine/representation';
import {
  checkModelSkeletonCompatibility,
  createModelInstance,
  type LoadedModelAsset,
  type ModelAssetCache,
  type ModelInstance,
  type ModelLease,
} from './modelCache';

export interface CharacterPartAttachment {
  readonly config: ModelPart;
  readonly root: T.Group;
  readonly meshes: readonly T.SkinnedMesh[];
  dispose(): void;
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

function findPrimarySkeleton(root: T.Object3D): T.Skeleton | undefined {
  let skeleton: T.Skeleton | undefined;
  root.traverse((object) => {
    if (!skeleton && object instanceof T.SkinnedMesh && object.skeleton) skeleton = object.skeleton;
  });
  return skeleton;
}

/**
 * Create a compatible modular skinned part bound to an existing character's
 * base skeleton. The part's duplicate armature is never added to the scene.
 */
export function assemblePart(
  baseAsset: LoadedModelAsset,
  baseSkeleton: T.Skeleton,
  partAsset: LoadedModelAsset,
  config: ModelPart,
  lease?: ModelLease,
): CharacterPartAttachment {
  const compatibility = checkModelSkeletonCompatibility(baseAsset, partAsset);
  if (!compatibility.compatible) {
    throw Error(`Incompatible modular part ${config.mesh}: ${compatibility.reason}`);
  }
  const partClone = SkeletonUtils.clone(partAsset.template);
  const clonedSkeletons = new Set<T.Skeleton>();
  partClone.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) clonedSkeletons.add(object.skeleton);
  });
  const materials = cloneMaterialTree(partClone);
  partClone.updateMatrixWorld(true);
  const rootInverse = new T.Matrix4().copy(partClone.matrixWorld).invert();

  let bindSkeleton = baseSkeleton;
  let temporarySkeleton: T.Skeleton | undefined;
  if (compatibility.orderMatches === false && compatibility.remap) {
    const bones = compatibility.remap.map((baseIndex) => baseSkeleton.bones[baseIndex]!);
    const inverses = compatibility.remap.map(
      (baseIndex) => baseSkeleton.boneInverses[baseIndex]!.clone(),
    );
    if (bones.some((bone) => !bone)) throw Error('Invalid skeleton remap');
    // Keep the bone objects shared; only the part-order skeleton view is
    // separate when source skin joint ordering differs from the base skeleton.
    temporarySkeleton = new T.Skeleton(bones, inverses);
    bindSkeleton = temporarySkeleton;
  }

  const partRoot = new T.Group();
  partRoot.name = `part:${config.id ?? config.mesh}`;
  const offset = offsetVector(config.offset);
  const rotation = rotationRadians(config.rotation);
  partRoot.position.set(offset[0], offset[1], offset[2]);
  partRoot.rotation.set(rotation[0], rotation[1], rotation[2]);
  partRoot.scale.setScalar(config.scale ?? 1);

  const meshes: T.SkinnedMesh[] = [];
  partClone.traverse((object) => {
    if (!(object instanceof T.SkinnedMesh)) return;
    meshes.push(object);
  });
  for (const mesh of meshes) {
    const world = mesh.matrixWorld.clone();
    const local = new T.Matrix4().multiplyMatrices(rootInverse, world);
    mesh.removeFromParent();
    local.decompose(mesh.position, mesh.quaternion, mesh.scale);
    mesh.matrixAutoUpdate = true;
    mesh.matrixWorldNeedsUpdate = true;
    const bindMatrix = mesh.bindMatrix.clone();
    mesh.skeleton = bindSkeleton;
    mesh.bind(bindSkeleton, bindMatrix);
    applyPartMaterial(config, mesh);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    partRoot.add(mesh);
  }
  if (!meshes.length) {
    for (const material of materials) material.dispose();
    temporarySkeleton?.dispose();
    throw Error(`Modular part ${config.mesh} contains no skinned meshes`);
  }
  for (const skeleton of clonedSkeletons) {
    if (skeleton !== temporarySkeleton) {
      (skeleton as T.Skeleton & { dispose?: () => void }).dispose?.();
    }
  }
  partClone.clear();
  let disposed = false;
  return {
    config,
    root: partRoot,
    meshes,
    dispose() {
      if (disposed) return;
      disposed = true;
      partRoot.removeFromParent();
      for (const material of materials) material.dispose();
      temporarySkeleton?.dispose();
      partRoot.clear();
      lease?.release();
    },
  };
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
  private generation = 0;
  private disposed = false;
  private representation?: ModelRepresentation;
  private base?: { lease: ModelLease; instance: ModelInstance };
  private parts = new Map<string, CharacterPartAttachment>();
  private partRequests = new Map<string, number>();

  constructor(
    private readonly cache: ModelAssetCache,
    private readonly log: (message: string) => void = () => {},
  ) {}

  get baseInstance(): ModelInstance | undefined {
    return this.base?.instance;
  }

  get baseAsset(): LoadedModelAsset | undefined {
    return this.base?.instance.asset;
  }

  get partCount(): number {
    return this.parts.size;
  }

  private partKey(part: ModelPart): string {
    return part.id ?? part.mesh;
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
  }

  private disposeBase(): void {
    if (!this.base) return;
    this.base.instance.dispose();
    this.base.lease.release();
    this.base = undefined;
  }

  private clearAll(): void {
    for (const key of [...this.parts.keys()]) this.disposePart(key);
    this.partRequests.clear();
    this.disposeBase();
    this.root.clear();
  }

  private currentPartConfigs(rep: ModelRepresentation | undefined): Map<string, ModelPart> {
    const out = new Map<string, ModelPart>();
    for (const part of rep?.parts ?? []) {
      if (part.visible === false) continue;
      out.set(this.partKey(part), part);
    }
    return out;
  }

  private startPartLoad(
    generation: number,
    part: ModelPart,
    base: { lease: ModelLease; instance: ModelInstance },
  ): void {
    const key = this.partKey(part);
    const request = (this.partRequests.get(key) ?? 0) + 1;
    this.partRequests.set(key, request);
    const config = JSON.stringify(part);
    void this.cache.acquire(part.mesh).then(
      (lease) => {
        if (
          this.disposed ||
          generation !== this.generation ||
          this.partRequests.get(key) !== request ||
          !this.representation ||
          JSON.stringify(this.currentPartConfigs(this.representation).get(key)) !== config
        ) {
          lease.release();
          return;
        }
        try {
          const baseSkeleton = findPrimarySkeleton(base.instance.root);
          if (!baseSkeleton) throw Error('base model has no editable skeleton');
          const attachment = assemblePart(
            base.instance.asset,
            baseSkeleton,
            lease.asset,
            part,
            lease,
          );
          this.parts.set(key, attachment);
          base.instance.root.add(attachment.root);
          this.partErrors = this.partErrors.filter((message) => !message.includes(part.mesh));
        } catch (error) {
          lease.release();
          const message = `part ${part.mesh}: ${(error as Error).message}`;
          this.partErrors.push(message);
          this.log(message);
        }
      },
      (error) => {
        if (
          this.disposed ||
          generation !== this.generation ||
          this.partRequests.get(key) !== request
        ) {
          return;
        }
        const message = `part ${part.mesh}: ${(error as Error).message}`;
        this.partErrors.push(message);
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
      if (!next || JSON.stringify(next) !== JSON.stringify(attachment.config)) {
        attachment.dispose();
        this.parts.delete(key);
      }
    }
    for (const part of wanted.values()) {
      const key = this.partKey(part);
      const existing = this.parts.get(key);
      if (existing && JSON.stringify(existing.config) === JSON.stringify(part)) continue;
      if (existing) {
        existing.dispose();
        this.parts.delete(key);
      }
      this.startPartLoad(generation, part, base);
    }
  }

  /**
   * Apply a representation. Same-base part changes preserve the loaded base
   * instance (and therefore its current skeleton pose); base changes replace
   * the complete representation.
   */
  async setRepresentation(rep: ModelRepresentation | undefined | null): Promise<CharacterVisualState> {
    if (this.disposed) return { state: 'failed', error: 'Character visual disposed', partErrors: [] };
    const generation = ++this.generation;
    if (!rep || (!rep.base && !(rep.parts?.length))) {
      this.representation = undefined;
      this.clearAll();
      this.state = 'idle';
      this.error = undefined;
      this.partErrors = [];
      return { state: 'idle', partErrors: [] };
    }
    const baseRef = rep.base;
    if (!baseRef) {
      this.representation = rep;
      this.clearAll();
      this.state = 'failed';
      this.error = 'Representation has no base model';
      return { state: 'failed', error: this.error, partErrors: [] };
    }
    const sameBase =
      this.representation?.base === baseRef &&
      this.base !== undefined &&
      !this.base.instance.disposed;
    this.representation = rep;
    this.setRootTransform(rep);
    if (sameBase && this.base) {
      this.state = 'ready';
      this.syncParts(generation, rep, this.base);
      return { state: 'ready', partErrors: [...this.partErrors] };
    }
    this.clearAll();
    this.representation = rep;
    this.setRootTransform(rep);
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
      this.log(`base ${baseRef}: ${this.error}`);
      return { state: 'failed', error: this.error, partErrors: [] };
    }
    this.base = { lease, instance };
    this.root.add(instance.root);
    this.state = 'ready';
    this.syncParts(generation, rep, this.base);
    return { state: this.state, partErrors: [...this.partErrors] };
  }

  update(dt: number): void {
    if (!this.disposed) this.base?.instance.update(dt);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.representation = undefined;
    this.clearAll();
    this.state = 'idle';
    this.error = undefined;
    this.partErrors = [];
    this.root.removeFromParent();
  }
}
