import * as T from 'three';

export interface SkeletonRestTransform {
  readonly position: readonly [number, number, number];
  readonly quaternion: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
}

export interface SkeletonSignature {
  readonly jointNames: readonly string[];
  readonly parentNames: readonly (string | null)[];
  /** Inverse bind matrices in skeleton joint order (16 column-major values each). */
  readonly boneInverses: readonly (readonly number[])[];
  /** Rest-pose local transforms in skeleton joint order. */
  readonly rest: readonly SkeletonRestTransform[];
  /** Joints actually referenced by this asset's skin weights. */
  readonly weightedJoints?: readonly string[];
}

export interface SkeletonCompatibility {
  readonly compatible: boolean;
  readonly reason?: string;
  /** Part joint index → base joint index; identity when orders already match. */
  readonly remap?: readonly number[];
  readonly orderMatches?: boolean;
  /** Index of the matched base asset skeleton when resolved through a LoadedModelAsset. */
  readonly baseSkeletonIndex?: number;
  /** Index of the matched part asset skeleton (currently only one skeleton is supported). */
  readonly partSkeletonIndex?: number;
}

function matrixValues(matrix: T.Matrix4): number[] {
  return matrix.elements.map((value) => (Object.is(value, -0) ? 0 : value));
}

function close(a: number, b: number, tolerance = 1e-4): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tolerance;
}

function closeValues(a: readonly number[], b: readonly number[], tolerance = 1e-4): boolean {
  return a.length === b.length && a.every((value, index) => close(value, b[index]!, tolerance));
}

function closeQuaternion(
  a: readonly number[],
  b: readonly number[],
  tolerance = 1e-4,
): boolean {
  if (a.length !== 4 || b.length !== 4) return false;
  const same = a.every((value, index) => close(value, b[index]!, tolerance));
  const opposite = a.every((value, index) => close(value, -b[index]!, tolerance));
  return same || opposite;
}

function weightedJointNames(mesh: T.SkinnedMesh, skeleton: T.Skeleton, signature: SkeletonSignature): string[] {
  const out = new Set<string>();
  const index = mesh.geometry.getAttribute('skinIndex');
  const weight = mesh.geometry.getAttribute('skinWeight');
  if (!index || !weight) return [...signature.jointNames];
  const count = Math.min(index.count, weight.count);
  const indexArray = index.array as ArrayLike<number> | undefined;
  const weightArray = weight.array as ArrayLike<number> | undefined;
  if (!indexArray || !weightArray) return [...signature.jointNames];
  for (let i = 0; i < count; i++) {
    for (let component = 0; component < 4; component++) {
      const w = weightArray[i * 4 + component] ?? 0;
      if (!(w > 1e-6)) continue;
      const joint = indexArray[i * 4 + component] ?? 0;
      const name = signature.jointNames[joint] ?? skeleton.bones[joint]?.name;
      if (name) out.add(name);
    }
  }
  return [...out].sort();
}

function sameSignatureStructure(a: SkeletonSignature, b: SkeletonSignature): boolean {
  if (a.jointNames.length !== b.jointNames.length) return false;
  if (!a.jointNames.every((name, i) => name === b.jointNames[i])) return false;
  if (!a.parentNames.every((name, i) => name === (b.parentNames[i] ?? null))) return false;
  if (!a.boneInverses.every((matrix, i) => closeValues(matrix, b.boneInverses[i] ?? []))) return false;
  if (
    !a.rest.every(
      (rest, i) =>
        closeValues(rest.position, b.rest[i]?.position ?? []) &&
        closeQuaternion(rest.quaternion, b.rest[i]?.quaternion ?? []) &&
        closeValues(rest.scale, b.rest[i]?.scale ?? []),
    )
  ) {
    return false;
  }
  return true;
}

function freezeSignature(signature: SkeletonSignature): SkeletonSignature {
  const jointNames = Object.freeze([...signature.jointNames]);
  const parentNames = Object.freeze([...signature.parentNames]);
  const boneInverses = Object.freeze(
    signature.boneInverses.map((matrix) => Object.freeze([...matrix])),
  );
  const rest = Object.freeze(
    signature.rest.map((transform) =>
      Object.freeze({
        position: Object.freeze([...transform.position]) as readonly [number, number, number],
        quaternion: Object.freeze([...transform.quaternion]) as readonly [
          number,
          number,
          number,
          number,
        ],
        scale: Object.freeze([...transform.scale]) as readonly [number, number, number],
      }),
    ),
  );
  const weightedJoints = signature.weightedJoints
    ? Object.freeze([...signature.weightedJoints])
    : undefined;
  return Object.freeze({
    jointNames,
    parentNames,
    boneInverses,
    rest,
    ...(weightedJoints ? { weightedJoints } : {}),
  });
}

/**
 * Derive rest local transforms from the immutable inverse bind matrices rather
 * than current bone local transforms. This keeps compatibility independent of
 * any animation pose already applied to the live skeleton.
 */
function restTransformsFromBind(skeleton: T.Skeleton): SkeletonRestTransform[] {
  const world = skeleton.bones.map((_, index) => {
    const inverse = skeleton.boneInverses[index];
    return inverse ? inverse.clone().invert() : new T.Matrix4();
  });
  const boneIndices = new Map<T.Object3D, number>();
  skeleton.bones.forEach((bone, index) => boneIndices.set(bone, index));
  const position = new T.Vector3();
  const quaternion = new T.Quaternion();
  const scale = new T.Vector3();
  return skeleton.bones.map((bone, index) => {
    const local = world[index]!.clone();
    const parent = bone.parent;
    const parentIndex = parent ? boneIndices.get(parent) : undefined;
    if (parentIndex !== undefined) {
      local.premultiply(world[parentIndex]!.clone().invert());
    }
    local.decompose(position, quaternion, scale);
    return {
      position: [position.x, position.y, position.z],
      quaternion: [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
      scale: [scale.x, scale.y, scale.z],
    };
  });
}

export function skeletonSignature(skeleton: T.Skeleton): SkeletonSignature {
  const jointNames: string[] = [];
  const parentNames: (string | null)[] = [];
  const boneInverses: number[][] = [];
  const rest = restTransformsFromBind(skeleton);
  skeleton.bones.forEach((bone, index) => {
    const name = bone.name || `joint_${index}`;
    jointNames.push(name);
    parentNames.push(
      bone.parent && bone.parent instanceof T.Bone ? bone.parent.name || null : null,
    );
    boneInverses.push(matrixValues(skeleton.boneInverses[index] ?? new T.Matrix4()));
  });
  return freezeSignature({ jointNames, parentNames, boneInverses, rest });
}

/** Extract the distinct skeleton bind/rest signatures from a model scene graph. */
export function analyzeModelSkeletons(root: T.Object3D): SkeletonSignature[] {
  const out: SkeletonSignature[] = [];
  root.traverse((object) => {
    if (!(object instanceof T.SkinnedMesh) || !object.skeleton) return;
    const base = skeletonSignature(object.skeleton);
    const weighted = weightedJointNames(object, object.skeleton, base);
    const signature = freezeSignature({ ...base, weightedJoints: weighted });
    const duplicate = out.find((existing) => sameSignatureStructure(existing, signature));
    if (!duplicate) {
      out.push(signature);
      return;
    }
    const merged = new Set([...(duplicate.weightedJoints ?? []), ...weighted]);
    const index = out.indexOf(duplicate);
    out[index] = freezeSignature({ ...duplicate, weightedJoints: [...merged].sort() });
  });
  return out;
}

function skeletonBindingMatches(signature: SkeletonSignature, skeleton: T.Skeleton): boolean {
  if (skeleton.bones.length !== signature.jointNames.length) return false;
  for (let index = 0; index < signature.jointNames.length; index++) {
    const bone = skeleton.bones[index];
    if (!bone) return false;
    const name = bone.name || `joint_${index}`;
    if (name !== signature.jointNames[index]) return false;
    const parent =
      bone.parent && bone.parent instanceof T.Bone ? bone.parent.name || null : null;
    if (parent !== (signature.parentNames[index] ?? null)) return false;
    const inverse = skeleton.boneInverses[index];
    if (!inverse || !closeValues(matrixValues(inverse), signature.boneInverses[index] ?? [])) {
      return false;
    }
  }
  return true;
}

/**
 * Compare a part skeleton against the base character skeleton.
 * Joint count alone is never sufficient: ordered names, hierarchy, inverse bind
 * matrices and rest transforms must agree. Different joint ordering is allowed
 * only when every joint matches by name and a remap can be constructed.
 */
export function checkSkeletonCompatibility(
  base: SkeletonSignature,
  part: SkeletonSignature,
  tolerance = 1e-4,
  options: { allowBindPoseDifference?: boolean } = {},
): SkeletonCompatibility {
  if (base.jointNames.length !== part.jointNames.length) {
    return {
      compatible: false,
      reason: `joint count mismatch (base ${base.jointNames.length}, part ${part.jointNames.length})`,
    };
  }
  if (new Set(part.jointNames).size !== part.jointNames.length) {
    return { compatible: false, reason: 'part skeleton contains duplicate joint names' };
  }
  const baseIndex = new Map(base.jointNames.map((name, index) => [name, index]));
  if (baseIndex.size !== base.jointNames.length) {
    return { compatible: false, reason: 'base skeleton contains duplicate joint names' };
  }
  const remap: number[] = [];
  for (let partIndex = 0; partIndex < part.jointNames.length; partIndex++) {
    const name = part.jointNames[partIndex]!;
    const target = baseIndex.get(name);
    if (target === undefined) {
      return { compatible: false, reason: `missing base joint "${name}"` };
    }
    remap.push(target);
    const baseParent = base.parentNames[target] ?? null;
    const partParent = part.parentNames[partIndex] ?? null;
    if (baseParent !== partParent) {
      return {
        compatible: false,
        reason: `joint hierarchy mismatch at "${name}" (base parent ${baseParent ?? 'root'}, part parent ${partParent ?? 'root'})`,
      };
    }
  }
  const used = new Set(part.weightedJoints?.length ? part.weightedJoints : part.jointNames);
  for (const name of used) {
    if (!part.jointNames.includes(name)) {
      return { compatible: false, reason: `weighted joint "${name}" is not present in part skeleton` };
    }
  }
  if (options.allowBindPoseDifference) {
    return {
      compatible: true,
      remap,
      orderMatches: remap.every((value, index) => value === index),
    };
  }
  for (let partIndex = 0; partIndex < part.jointNames.length; partIndex++) {
    const name = part.jointNames[partIndex]!;
    if (!used.has(name)) continue;
    const target = remap[partIndex]!;
    const inverseMatch = closeValues(
      base.boneInverses[target] ?? [],
      part.boneInverses[partIndex] ?? [],
      tolerance,
    );
    if (!inverseMatch) {
      return { compatible: false, reason: `inverse bind matrix mismatch at weighted joint "${name}"` };
    }
    const baseRest = base.rest[target];
    const partRest = part.rest[partIndex];
    if (
      !baseRest ||
      !partRest ||
      !closeValues(baseRest.position, partRest.position, tolerance) ||
      !closeQuaternion(baseRest.quaternion, partRest.quaternion, tolerance) ||
      !closeValues(baseRest.scale, partRest.scale, tolerance)
    ) {
      return { compatible: false, reason: `rest transform mismatch at weighted joint "${name}"` };
    }
  }
  const orderMatches = remap.every((value, index) => value === index);
  return { compatible: true, remap, orderMatches };
}

function sameRuntimeSkeleton(a: T.Skeleton, b: T.Skeleton): boolean {
  if (a === b) return true;
  if (a.bones.length !== b.bones.length || a.boneInverses.length !== b.boneInverses.length) {
    return false;
  }
  for (let i = 0; i < a.bones.length; i++) {
    if (a.bones[i] !== b.bones[i]) return false;
  }
  for (let i = 0; i < a.boneInverses.length; i++) {
    if (!closeValues(matrixValues(a.boneInverses[i]!), matrixValues(b.boneInverses[i]!))) {
      return false;
    }
  }
  return true;
}

function disposeSkeletonOnce(skeleton: T.Skeleton): void {
  const disposable = skeleton as T.Skeleton & { dispose?: () => void };
  disposable.dispose?.();
}

/**
 * Consolidate skinned meshes in one instance when they reference identical
 * bones and bind matrices. Deliberately does not merge different skeletons.
 */
export function consolidateInstanceSkeletons(root: T.Object3D): number {
  const canonical: T.Skeleton[] = [];
  const redundant = new Set<T.Skeleton>();
  root.traverse((object) => {
    if (!(object instanceof T.SkinnedMesh) || !object.skeleton) return;
    const existing = canonical.find((skeleton) => sameRuntimeSkeleton(skeleton, object.skeleton));
    if (existing) {
      if (object.skeleton !== existing) {
        redundant.add(object.skeleton);
        object.skeleton = existing;
      }
      return;
    }
    canonical.push(object.skeleton);
  });
  for (const skeleton of redundant) disposeSkeletonOnce(skeleton);
  return canonical.length;
}

 /** True when an instantiated skeleton has the same immutable bind structure as an asset signature. */
export function skeletonMatchesSignature(skeleton: T.Skeleton, signature: SkeletonSignature): boolean {
  return skeletonBindingMatches(signature, skeleton);
}

export function disposeSkinnedSkeletonResources(root: T.Object3D): void {
  const skeletons = new Set<T.Skeleton>();
  root.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) skeletons.add(object.skeleton);
  });
  for (const skeleton of skeletons) disposeSkeletonOnce(skeleton);
}

export function countModelSkeletons(root: T.Object3D): {
  skinnedMeshes: number;
  skeletonInstances: number;
  boneCount: number;
} {
  let skinnedMeshes = 0;
  const skeletons = new Set<T.Skeleton>();
  root.traverse((object) => {
    if (!(object instanceof T.SkinnedMesh)) return;
    skinnedMeshes++;
    if (object.skeleton) skeletons.add(object.skeleton);
  });
  let boneCount = 0;
  for (const skeleton of skeletons) boneCount += skeleton.bones.length;
  return { skinnedMeshes, skeletonInstances: skeletons.size, boneCount };
}
