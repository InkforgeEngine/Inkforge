import * as T from 'three';
import type {
  AnimationAdjustments,
  AnimationBoneGroup,
  AnimationCalibration,
  BoneAdjustment,
  BoneRotationDegrees,
} from '../engine/animation/profile';
import type { SkeletonSignature } from './skeletonAssembly';

export interface AdaptClipOptions {
  readonly calibration?: AnimationCalibration;
  readonly adjustments?: AnimationAdjustments;
}

export interface AnimationBankCompatibility {
  readonly compatible: boolean;
  readonly reason?: string;
  readonly exactRestMatch?: boolean;
  readonly unresolvedTracks?: readonly string[];
}

const DEG_TO_RAD = Math.PI / 180;

function close(a: number, b: number, tol = 1e-4): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

function closeVec(a: readonly number[], b: readonly number[], tol = 1e-4): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!close(a[i]!, b[i]!, tol)) return false;
  }
  return true;
}

function closeQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  tol = 1e-4,
): boolean {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return Math.abs(1 - Math.min(1, dot)) <= tol;
}

function trackTargetName(trackName: string): { node: string; property: string } | undefined {
  const idx = trackName.lastIndexOf('.');
  if (idx <= 0 || idx >= trackName.length - 1) return undefined;
  return { node: trackName.slice(0, idx), property: trackName.slice(idx + 1) };
}

function hasNonZeroRotation(rot?: BoneRotationDegrees): boolean {
  if (!rot) return false;
  return (
    (rot.x !== undefined && Math.abs(rot.x) > 1e-5) ||
    (rot.y !== undefined && Math.abs(rot.y) > 1e-5) ||
    (rot.z !== undefined && Math.abs(rot.z) > 1e-5)
  );
}

function eulerDegToQuat(rot: BoneRotationDegrees, target = new T.Quaternion()): T.Quaternion {
  const euler = new T.Euler(
    (rot.x ?? 0) * DEG_TO_RAD,
    (rot.y ?? 0) * DEG_TO_RAD,
    (rot.z ?? 0) * DEG_TO_RAD,
    'XYZ',
  );
  return target.setFromEuler(euler).normalize();
}

function hasActiveCalibration(calibration?: AnimationCalibration): boolean {
  if (!calibration) return false;
  if (calibration.boneMap && Object.keys(calibration.boneMap).length > 0) return true;
  if (calibration.restOffsets && Object.values(calibration.restOffsets).some(hasNonZeroRotation)) {
    return true;
  }
  if (calibration.pelvisScale !== undefined && Math.abs(calibration.pelvisScale - 1) > 1e-4) {
    return true;
  }
  if (
    calibration.pelvisOffset &&
    ((calibration.pelvisOffset.x !== undefined && Math.abs(calibration.pelvisOffset.x) > 1e-5) ||
      (calibration.pelvisOffset.y !== undefined && Math.abs(calibration.pelvisOffset.y) > 1e-5) ||
      (calibration.pelvisOffset.z !== undefined && Math.abs(calibration.pelvisOffset.z) > 1e-5))
  ) {
    return true;
  }
  return false;
}

function hasAnyAdjustments(adjustments?: AnimationAdjustments): boolean {
  if (!adjustments) return false;
  return (
    Object.keys(adjustments.groups ?? {}).length > 0 ||
    Object.keys(adjustments.bones ?? {}).length > 0
  );
}

function mapBoneName(name: string, calibration?: AnimationCalibration): string {
  return calibration?.boneMap?.[name] ?? name;
}

/**
 * Classify a bone name into semantic groups across common rig conventions
 * (UE/UAL, Mixamo, VRM, Blender).
 */
export function matchBoneGroups(boneName: string): AnimationBoneGroup[] {
  const n = boneName.toLowerCase();
  const groups: AnimationBoneGroup[] = [];
  const isThumb = /thumb/.test(n);
  const isFinger = !isThumb && /(?:index|middle|ring|pinky|little|finger)/.test(n);
  const isLeft = /(?:^|[_.:])l(?:$|[_.:])|left/.test(n);
  const isRight = /(?:^|[_.:])r(?:$|[_.:])|right/.test(n);

  if (isFinger) {
    groups.push('fingers');
    if (isLeft && !isRight) groups.push('fingers_l');
    else if (isRight && !isLeft) groups.push('fingers_r');
  }
  if (isThumb) groups.push('thumbs');
  if (!isFinger && !isThumb && /(?:hand|wrist)/.test(n)) groups.push('hands');
  if (/(?:clavicle|shoulder)/.test(n)) groups.push('shoulders');
  else if (
    !isFinger &&
    !isThumb &&
    !/(?:hand|wrist)/.test(n) &&
    /(?:upperarm|lowerarm|forearm|arm)/.test(n)
  ) {
    groups.push('arms');
  }
  if (/(?:spine|chest|pelvis|hips)/.test(n)) groups.push('spine');
  if (/(?:head|neck)/.test(n)) groups.push('head');
  if (/(?:thigh|calf|shin|leg|knee)/.test(n)) groups.push('legs');
  if (/(?:foot|ball|toe|ankle)/.test(n)) groups.push('feet');
  return groups;
}

/**
 * Resolve the effective Layer 3 adjustment for a target bone by applying
 * matching group rules (generic before side-specific) and then exact bone rules.
 */
export function resolveBoneAdjustment(
  boneName: string,
  adjustments?: AnimationAdjustments,
): BoneAdjustment | undefined {
  if (!adjustments) return undefined;
  let mask = false;
  let motionScale: number | undefined;
  let rx: number | undefined;
  let ry: number | undefined;
  let rz: number | undefined;

  const apply = (adj?: BoneAdjustment) => {
    if (!adj) return;
    if (adj.mask !== undefined) mask = adj.mask;
    if (adj.motionScale !== undefined) motionScale = adj.motionScale;
    if (adj.rotation) {
      if (adj.rotation.x !== undefined) rx = adj.rotation.x;
      if (adj.rotation.y !== undefined) ry = adj.rotation.y;
      if (adj.rotation.z !== undefined) rz = adj.rotation.z;
    }
  };

  if (adjustments.groups) {
    for (const group of matchBoneGroups(boneName)) {
      apply(adjustments.groups[group]);
    }
  }
  if (adjustments.bones) {
    apply(adjustments.bones[boneName]);
  }

  const rotation: BoneRotationDegrees = {};
  if (rx !== undefined && Math.abs(rx) > 1e-5) rotation.x = rx;
  if (ry !== undefined && Math.abs(ry) > 1e-5) rotation.y = ry;
  if (rz !== undefined && Math.abs(rz) > 1e-5) rotation.z = rz;
  const hasRot = Object.keys(rotation).length > 0;
  const hasScale = motionScale !== undefined && Math.abs(motionScale - 1) > 1e-4;
  if (!mask && !hasRot && !hasScale) return undefined;
  return {
    ...(mask ? { mask: true } : {}),
    ...(hasScale ? { motionScale } : {}),
    ...(hasRot ? { rotation } : {}),
  };
}

/**
 * Validate whether an external animation bank skeleton is compatible with a
 * target character skeleton for C4 clip adaptation.
 *
 * Unlike modular clothing assembly, animation banks may have differing bone
 * lengths and rest-pose joint rotations (as proven across UAL1/UAL2 vs bundled
 * Superhero/Peasant/Ranger characters), so compatibility requires matching
 * joint names (or calibration `boneMap` aliases), parent hierarchy, root
 * coordinate convention, and resolved clip track targets.
 */
export function checkAnimationBankCompatibility(
  target: SkeletonSignature,
  bank: SkeletonSignature,
  clip?: T.AnimationClip,
  calibration?: AnimationCalibration,
): AnimationBankCompatibility {
  if (!target.jointNames.length || !bank.jointNames.length) {
    return { compatible: false, reason: 'missing skeleton joint metadata' };
  }
  if (new Set(target.jointNames).size !== target.jointNames.length) {
    return { compatible: false, reason: 'target skeleton contains duplicate joint names' };
  }
  if (new Set(bank.jointNames).size !== bank.jointNames.length) {
    return { compatible: false, reason: 'bank skeleton contains duplicate joint names' };
  }
  const targetIndex = new Map(target.jointNames.map((name, i) => [name, i]));
  const mappedTargets = new Set<string>();
  let exactRestMatch =
    target.jointNames.length === bank.jointNames.length && !hasActiveCalibration(calibration);

  for (let bi = 0; bi < bank.jointNames.length; bi++) {
    const name = bank.jointNames[bi]!;
    const mappedName = mapBoneName(name, calibration);
    if (mappedTargets.has(mappedName)) {
      return {
        compatible: false,
        reason: `calibration boneMap maps multiple bank joints to target joint "${mappedName}"`,
      };
    }
    mappedTargets.add(mappedName);
    const ti = targetIndex.get(mappedName);
    if (ti === undefined) {
      return {
        compatible: false,
        reason: `target skeleton is missing bank joint "${name}"${mappedName !== name ? ` (mapped to "${mappedName}")` : ''}`,
      };
    }
    const rawBankParent = bank.parentNames[bi] ?? null;
    const bankParent = rawBankParent ? mapBoneName(rawBankParent, calibration) : null;
    const targetParent = target.parentNames[ti] ?? null;
    if (bankParent !== targetParent) {
      return {
        compatible: false,
        reason: `hierarchy mismatch at "${name}" (target parent ${targetParent ?? 'root'}, bank parent ${bankParent ?? 'root'})`,
      };
    }
    // Enforce matching root coordinate convention (e.g. Blender Z-up -> Y-up root rotation).
    if (bankParent === null && targetParent === null) {
      const br = bank.rest[bi];
      const tr = target.rest[ti];
      if (br && tr && !closeQuat(br.quaternion, tr.quaternion, 1e-2)) {
        return {
          compatible: false,
          reason: `root coordinate convention mismatch at "${name}"`,
        };
      }
    }
    if (exactRestMatch) {
      const br = bank.rest[bi];
      const tr = target.rest[ti];
      if (
        !br ||
        !tr ||
        !closeVec(br.position, tr.position, 1e-4) ||
        !closeQuat(br.quaternion, tr.quaternion, 1e-4) ||
        !closeVec(br.scale, tr.scale, 1e-4)
      ) {
        exactRestMatch = false;
      }
    }
  }

  if (clip) {
    const unresolved: string[] = [];
    for (const track of clip.tracks) {
      const parsed = trackTargetName(track.name);
      if (!parsed) continue;
      if (track.getInterpolation() === T.InterpolateSmooth) {
        return {
          compatible: false,
          reason: `clip "${clip.name}" uses unsupported CUBICSPLINE interpolation on track "${track.name}"`,
        };
      }
      const stride = parsed.property === 'quaternion' ? 4 : 3;
      if (
        (parsed.property === 'quaternion' || parsed.property === 'position') &&
        track.values.length !== track.times.length * stride
      ) {
        return {
          compatible: false,
          reason: `clip "${clip.name}" has mismatched keyframe count on track "${track.name}"`,
        };
      }
      const mappedNode = mapBoneName(parsed.node, calibration);
      if (
        (parsed.property === 'quaternion' ||
          (parsed.property === 'position' && (parsed.node === 'pelvis' || mappedNode === 'pelvis'))) &&
        !targetIndex.has(mappedNode)
      ) {
        unresolved.push(parsed.node);
      }
    }
    if (unresolved.length) {
      return {
        compatible: false,
        reason: `clip "${clip.name}" has unresolved track target(s): ${unresolved.slice(0, 5).join(', ')}`,
        unresolvedTracks: unresolved,
      };
    }
  }

  return { compatible: true, exactRestMatch };
}

function localRestQuat(
  sig: SkeletonSignature,
  index: number,
  restOffsets?: Record<string, BoneRotationDegrees>,
): T.Quaternion {
  const rest = sig.rest[index];
  const local = rest
    ? new T.Quaternion(
        rest.quaternion[0],
        rest.quaternion[1],
        rest.quaternion[2],
        rest.quaternion[3],
      ).normalize()
    : new T.Quaternion();
  const offset = restOffsets?.[sig.jointNames[index]!];
  if (hasNonZeroRotation(offset)) {
    local.multiply(eulerDegToQuat(offset!)).normalize();
  }
  return local;
}

function computeWorldRestQuats(
  sig: SkeletonSignature,
  restOffsets?: Record<string, BoneRotationDegrees>,
): Map<string, T.Quaternion> {
  const idx = new Map(sig.jointNames.map((name, i) => [name, i]));
  const memo = new Map<string, T.Quaternion>();
  const resolve = (name: string): T.Quaternion => {
    const hit = memo.get(name);
    if (hit) return hit;
    const i = idx.get(name);
    if (i === undefined) return new T.Quaternion();
    const local = localRestQuat(sig, i, restOffsets);
    const parent = sig.parentNames[i];
    const world = parent ? resolve(parent).clone().multiply(local).normalize() : local;
    memo.set(name, world);
    return world;
  };
  for (const name of sig.jointNames) resolve(name);
  return memo;
}

/**
 * Adapt an external (or embedded) AnimationClip to a compatible target skeleton
 * with optional Layer 2 character calibration (`boneMap`, `restOffsets`,
 * `pelvisScale`, `pelvisOffset`) and Layer 3 animation adjustments (`groups`,
 * `bones` motion scaling, additive rotations, and bone masks).
 *
 * - Returns the original clip unchanged when rest poses match exactly and no
 *   calibration or adjustments are active.
 * - Drops all `.scale` tracks and non-`pelvis` constant `.position` tracks so
 *   target bone lengths and proportions are preserved.
 * - Rebases and height-scales `pelvis` `.position` tracks relative to rest.
 * - Adapts `.quaternion` tracks through the rest-pose world-basis delta:
 *   `q_t(t) = (W_t(parent)^-1 * W_b(parent)) * q_b(t) * (W_b(joint)^-1 * W_t(joint))`.
 */
export function adaptClipForSkeleton(
  clip: T.AnimationClip,
  bankSig: SkeletonSignature,
  targetSig: SkeletonSignature,
  options?: AdaptClipOptions,
): T.AnimationClip {
  const calibration = options?.calibration;
  const adjustments = options?.adjustments;
  const compat = checkAnimationBankCompatibility(targetSig, bankSig, clip, calibration);
  if (!compat.compatible) {
    throw Error(compat.reason ?? `Incompatible animation bank for clip "${clip.name}"`);
  }
  const hasAdjustments = hasAnyAdjustments(adjustments);
  if (compat.exactRestMatch && !hasAdjustments) return clip;

  const bankIndex = new Map(bankSig.jointNames.map((n, i) => [n, i]));
  const targetIndex = new Map(targetSig.jointNames.map((n, i) => [n, i]));
  const bankWorld = computeWorldRestQuats(bankSig);
  const targetWorld = computeWorldRestQuats(targetSig, calibration?.restOffsets);
  const identity = new T.Quaternion();
  const pelvisScale = calibration?.pelvisScale ?? 1;
  const pelvisOffX = calibration?.pelvisOffset?.x ?? 0;
  const pelvisOffY = calibration?.pelvisOffset?.y ?? 0;
  const pelvisOffZ = calibration?.pelvisOffset?.z ?? 0;

  let sawValidTrack = false;
  const outTracks: T.KeyframeTrack[] = [];
  for (const track of clip.tracks) {
    const parsed = trackTargetName(track.name);
    if (!parsed) continue;
    const { node, property } = parsed;
    const targetNode = mapBoneName(node, calibration);
    const outTrackName = `${targetNode}.${property}`;

    // Never overwrite target bone scales with bank scale constants.
    if (property === 'scale') continue;

    if (property === 'position') {
      // Only adapt animated pelvis/root displacement; keep all other bone lengths intact.
      if (node !== 'pelvis' && targetNode !== 'pelvis') continue;
      sawValidTrack = true;
      const adj = resolveBoneAdjustment(targetNode, adjustments);
      if (adj?.mask) continue;
      const bi = bankIndex.get(node);
      const ti = targetIndex.get(targetNode);
      if (bi === undefined || ti === undefined) continue;
      const br = bankSig.rest[bi]?.position;
      const tr = targetSig.rest[ti]?.position;
      if (!br || !tr) continue;
      const bankLen = Math.hypot(br[0], br[1], br[2]);
      const targetLen = Math.hypot(tr[0], tr[1], tr[2]);
      const baseHeightRatio =
        bankLen > 1e-4 && targetLen > 1e-4
          ? Math.min(2, Math.max(0.5, targetLen / bankLen))
          : 1;
      const heightRatio = baseHeightRatio * pelvisScale;
      const parentName = targetSig.parentNames[ti] ?? null;
      const bankParentName = bankSig.parentNames[bi] ?? null;
      const wtParentInv = (parentName ? targetWorld.get(parentName) ?? identity : identity)
        .clone()
        .invert();
      const wbParent = bankParentName ? bankWorld.get(bankParentName) ?? identity : identity;
      const deltaBasis = wtParentInv.multiply(wbParent).normalize();
      const delta = new T.Vector3();
      const src = track.values;
      const dst = new Float32Array(src.length);
      for (let i = 0; i < src.length; i += 3) {
        delta
          .set(
            (src[i]! - br[0]) * heightRatio,
            (src[i + 1]! - br[1]) * heightRatio,
            (src[i + 2]! - br[2]) * heightRatio,
          )
          .applyQuaternion(deltaBasis);
        dst[i] = tr[0] + delta.x + pelvisOffX;
        dst[i + 1] = tr[1] + delta.y + pelvisOffY;
        dst[i + 2] = tr[2] + delta.z + pelvisOffZ;
      }
      const posTrack = new T.VectorKeyframeTrack(
        outTrackName,
        Float32Array.from(track.times),
        dst,
      );
      posTrack.setInterpolation(track.getInterpolation());
      outTracks.push(posTrack);
      continue;
    }

    if (property === 'quaternion') {
      const bi = bankIndex.get(node);
      const ti = targetIndex.get(targetNode);
      if (bi === undefined || ti === undefined) continue;
      sawValidTrack = true;
      const adj = resolveBoneAdjustment(targetNode, adjustments);
      if (adj?.mask) continue;

      const parentName = targetSig.parentNames[ti] ?? null;
      const bankParentName = bankSig.parentNames[bi] ?? null;
      const wtParentInv = (parentName ? targetWorld.get(parentName) ?? identity : identity)
        .clone()
        .invert();
      const wbParent = bankParentName ? bankWorld.get(bankParentName) ?? identity : identity;
      const left = wtParentInv.multiply(wbParent).normalize();
      const wbJointInv = (bankWorld.get(node) ?? identity).clone().invert();
      const wtJoint = targetWorld.get(targetNode) ?? identity;
      const right = wbJointInv.multiply(wtJoint).normalize();

      const hasMotionScale = adj?.motionScale !== undefined && Math.abs(adj.motionScale - 1) > 1e-4;
      const motionScale = adj?.motionScale ?? 1;
      const qRest = hasMotionScale ? localRestQuat(targetSig, ti, calibration?.restOffsets) : undefined;
      const qRestInv = qRest ? qRest.clone().invert() : undefined;
      const additiveQuat = adj?.rotation ? eulerDegToQuat(adj.rotation) : undefined;

      const src = track.values;
      const dst = new Float32Array(src.length);
      const q = new T.Quaternion();
      const localDelta = new T.Quaternion();
      const scaledDelta = new T.Quaternion();
      const axis = new T.Vector3();
      const prev = new T.Quaternion();
      for (let i = 0; i < src.length; i += 4) {
        q.set(src[i]!, src[i + 1]!, src[i + 2]!, src[i + 3]!).normalize();
        q.premultiply(left).multiply(right).normalize();
        if (hasMotionScale && qRest && qRestInv) {
          if (motionScale === 0) {
            q.copy(qRest);
          } else {
            localDelta.copy(qRestInv).multiply(q).normalize();
            if (localDelta.w < 0) {
              localDelta.set(-localDelta.x, -localDelta.y, -localDelta.z, -localDelta.w);
            }
            const angle = 2 * Math.acos(Math.min(1, Math.max(-1, localDelta.w)));
            if (angle > 1e-6) {
              const sinHalf = Math.sqrt(Math.max(1e-12, 1 - localDelta.w * localDelta.w));
              axis.set(localDelta.x / sinHalf, localDelta.y / sinHalf, localDelta.z / sinHalf);
              scaledDelta.setFromAxisAngle(axis, angle * motionScale);
              q.copy(qRest).multiply(scaledDelta).normalize();
            } else {
              q.copy(qRest);
            }
          }
        }
        if (additiveQuat) {
          q.multiply(additiveQuat).normalize();
        }
        // Keep consecutive quaternions in the same hemisphere for smooth slerp.
        if (i > 0 && q.dot(prev) < 0) {
          q.set(-q.x, -q.y, -q.z, -q.w);
        }
        prev.copy(q);
        dst[i] = q.x;
        dst[i + 1] = q.y;
        dst[i + 2] = q.z;
        dst[i + 3] = q.w;
      }
      const quatTrack = new T.QuaternionKeyframeTrack(
        outTrackName,
        Float32Array.from(track.times),
        dst,
      );
      quatTrack.setInterpolation(track.getInterpolation());
      outTracks.push(quatTrack);
    }
  }

  if (!outTracks.length && !sawValidTrack) {
    throw Error(`Adapted clip "${clip.name}" contains no compatible animation tracks`);
  }
  return new T.AnimationClip(clip.name, clip.duration, outTracks);
}
