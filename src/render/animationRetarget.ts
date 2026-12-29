import * as T from 'three';
import type { SkeletonSignature } from './skeletonAssembly';

export interface AnimationBankCompatibility {
  readonly compatible: boolean;
  readonly reason?: string;
  readonly exactRestMatch?: boolean;
  readonly unresolvedTracks?: readonly string[];
}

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

/**
 * Validate whether an external animation bank skeleton is compatible with a
 * target character skeleton for C4 clip adaptation.
 *
 * Unlike modular clothing assembly, animation banks may have differing bone
 * lengths and rest-pose joint rotations (as proven across UAL1/UAL2 vs bundled
 * Superhero/Peasant/Ranger characters), so compatibility requires matching
 * joint names, parent hierarchy, root coordinate convention, and resolved
 * clip track targets.
 */
export function checkAnimationBankCompatibility(
  target: SkeletonSignature,
  bank: SkeletonSignature,
  clip?: T.AnimationClip,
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
  let exactRestMatch = target.jointNames.length === bank.jointNames.length;

  for (let bi = 0; bi < bank.jointNames.length; bi++) {
    const name = bank.jointNames[bi]!;
    const ti = targetIndex.get(name);
    if (ti === undefined) {
      return { compatible: false, reason: `target skeleton is missing bank joint "${name}"` };
    }
    const bankParent = bank.parentNames[bi] ?? null;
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
      if (
        (parsed.property === 'quaternion' ||
          (parsed.property === 'position' && parsed.node === 'pelvis')) &&
        !targetIndex.has(parsed.node)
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

function computeWorldRestQuats(sig: SkeletonSignature): Map<string, T.Quaternion> {
  const idx = new Map(sig.jointNames.map((name, i) => [name, i]));
  const memo = new Map<string, T.Quaternion>();
  const resolve = (name: string): T.Quaternion => {
    const hit = memo.get(name);
    if (hit) return hit;
    const i = idx.get(name);
    if (i === undefined) return new T.Quaternion();
    const rest = sig.rest[i];
    const local = rest
      ? new T.Quaternion(
          rest.quaternion[0],
          rest.quaternion[1],
          rest.quaternion[2],
          rest.quaternion[3],
        ).normalize()
      : new T.Quaternion();
    const parent = sig.parentNames[i];
    const world = parent ? resolve(parent).clone().multiply(local).normalize() : local;
    memo.set(name, world);
    return world;
  };
  for (const name of sig.jointNames) resolve(name);
  return memo;
}

/**
 * Adapt an external bank AnimationClip to a compatible target skeleton whose
 * rest bone lengths or joint orientations differ (such as UAL1/UAL2 banks on
 * bundled Superhero/Peasant/Ranger characters).
 *
 * - Returns the original clip unchanged when rest poses already match exactly.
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
): T.AnimationClip {
  const compat = checkAnimationBankCompatibility(targetSig, bankSig, clip);
  if (!compat.compatible) {
    throw Error(compat.reason ?? `Incompatible animation bank for clip "${clip.name}"`);
  }
  if (compat.exactRestMatch) return clip;

  const bankIndex = new Map(bankSig.jointNames.map((n, i) => [n, i]));
  const targetIndex = new Map(targetSig.jointNames.map((n, i) => [n, i]));
  const bankWorld = computeWorldRestQuats(bankSig);
  const targetWorld = computeWorldRestQuats(targetSig);
  const identity = new T.Quaternion();

  const outTracks: T.KeyframeTrack[] = [];
  for (const track of clip.tracks) {
    const parsed = trackTargetName(track.name);
    if (!parsed) continue;
    const { node, property } = parsed;

    // Never overwrite target bone scales with bank scale constants.
    if (property === 'scale') continue;

    if (property === 'position') {
      // Only adapt animated pelvis/root displacement; keep all other bone lengths intact.
      if (node !== 'pelvis') continue;
      const bi = bankIndex.get(node);
      const ti = targetIndex.get(node);
      if (bi === undefined || ti === undefined) continue;
      const br = bankSig.rest[bi]?.position;
      const tr = targetSig.rest[ti]?.position;
      if (!br || !tr) continue;
      const bankLen = Math.hypot(br[0], br[1], br[2]);
      const targetLen = Math.hypot(tr[0], tr[1], tr[2]);
      const heightRatio =
        bankLen > 1e-4 && targetLen > 1e-4
          ? Math.min(2, Math.max(0.5, targetLen / bankLen))
          : 1;
      const parentName = targetSig.parentNames[ti] ?? null;
      const wtParentInv = (parentName ? targetWorld.get(parentName) ?? identity : identity)
        .clone()
        .invert();
      const wbParent = parentName ? bankWorld.get(parentName) ?? identity : identity;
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
        dst[i] = tr[0] + delta.x;
        dst[i + 1] = tr[1] + delta.y;
        dst[i + 2] = tr[2] + delta.z;
      }
      const posTrack = new T.VectorKeyframeTrack(
        track.name,
        Float32Array.from(track.times),
        dst,
      );
      posTrack.setInterpolation(track.getInterpolation());
      outTracks.push(posTrack);
      continue;
    }

    if (property === 'quaternion') {
      const bi = bankIndex.get(node);
      const ti = targetIndex.get(node);
      if (bi === undefined || ti === undefined) continue;
      const parentName = targetSig.parentNames[ti] ?? null;
      const wtParentInv = (parentName ? targetWorld.get(parentName) ?? identity : identity)
        .clone()
        .invert();
      const wbParent = parentName ? bankWorld.get(parentName) ?? identity : identity;
      const left = wtParentInv.multiply(wbParent).normalize();
      const wbJointInv = (bankWorld.get(node) ?? identity).clone().invert();
      const wtJoint = targetWorld.get(node) ?? identity;
      const right = wbJointInv.multiply(wtJoint).normalize();

      const src = track.values;
      const dst = new Float32Array(src.length);
      const q = new T.Quaternion();
      const prev = new T.Quaternion();
      for (let i = 0; i < src.length; i += 4) {
        q.set(src[i]!, src[i + 1]!, src[i + 2]!, src[i + 3]!).normalize();
        q.premultiply(left).multiply(right).normalize();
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
        track.name,
        Float32Array.from(track.times),
        dst,
      );
      quatTrack.setInterpolation(track.getInterpolation());
      outTracks.push(quatTrack);
    }
  }

  if (!outTracks.length) {
    throw Error(`Adapted clip "${clip.name}" contains no compatible animation tracks`);
  }
  return new T.AnimationClip(clip.name, clip.duration, outTracks);
}
