import type { ResourceCapabilities, ResourceGltfMetadata } from '../../resources/catalog';
import { validModelLocator } from '../representation';
import {
  ANIMATION_MAX_BONE_NAME_LENGTH,
  ANIMATION_MAX_MAP_ENTRIES,
  ANIMATION_MAX_PELVIS_SCALE,
  ANIMATION_MAX_ROTATION_DEG,
  ANIMATION_MAX_TRANSLATION,
  ANIMATION_MIN_PELVIS_SCALE,
  ANIMATION_MIN_ROTATION_DEG,
  ANIMATION_MIN_TRANSLATION,
  validBoneName,
  validVec3,
  validateAnimationCalibration,
  type AnimationCalibration,
  type BoneRotationDegrees,
  type BoneTranslationOffset,
} from './calibration';

export {
  ANIMATION_MAX_BONE_NAME_LENGTH,
  ANIMATION_MAX_MAP_ENTRIES,
  ANIMATION_MAX_PELVIS_SCALE,
  ANIMATION_MAX_ROTATION_DEG,
  ANIMATION_MAX_TRANSLATION,
  ANIMATION_MIN_PELVIS_SCALE,
  ANIMATION_MIN_ROTATION_DEG,
  ANIMATION_MIN_TRANSLATION,
  validateAnimationCalibration,
  type AnimationCalibration,
  type BoneRotationDegrees,
  type BoneTranslationOffset,
};

export const ANIMATION_MIN_SPEED = 0.05;
export const ANIMATION_MAX_SPEED = 4;
export const ANIMATION_MIN_FADE = 0;
export const ANIMATION_MAX_FADE = 2;
export const ANIMATION_DEFAULT_FADE = 0.15;
export const ANIMATION_MAX_CLIPS = 256;
export const ANIMATION_MAX_ID_LENGTH = 64;
export const ANIMATION_MAX_CLIP_NAME_LENGTH = 128;
export const ANIMATION_MIN_MOTION_SCALE = 0;
export const ANIMATION_MAX_MOTION_SCALE = 2;

export const ANIMATION_BONE_GROUPS = [
  'fingers',
  'fingers_l',
  'fingers_r',
  'thumbs',
  'hands',
  'arms',
  'shoulders',
  'spine',
  'head',
  'legs',
  'feet',
] as const;

export type AnimationBoneGroup = (typeof ANIMATION_BONE_GROUPS)[number];

export interface BoneAdjustment {
  /** Additive local Euler rotation offset in degrees (XYZ). */
  rotation?: BoneRotationDegrees;
  /** Scales animated deviation from rest pose (0 = freeze at rest, 1 = full motion, up to 2). */
  motionScale?: number;
  /** When true, omits this bone's animated track completely. */
  mask?: boolean;
}

export interface AnimationAdjustments {
  groups?: Partial<Record<AnimationBoneGroup, BoneAdjustment>>;
  bones?: Record<string, BoneAdjustment>;
}

export type AnimationCompletionMode = 'return' | 'hold';

export interface AnimationProfileClip {
  /** Logical semantic state/action ID (e.g. 'idle', 'walk', 'open', 'close'). */
  id: string;
  /** Optional external model bank locator; omitted means use the entity's own base model. */
  bank?: string;
  /** Exact glTF animation clip name in the chosen bank or base model. */
  clip: string;
  /** Whether the clip loops continuously. Default false. */
  loop?: boolean;
  /** Playback speed multiplier in [0.05, 4]. Default 1. */
  speed?: number;
  /** Completion behaviour for non-looping clips. Default 'return'. */
  onComplete?: AnimationCompletionMode;
  /** Crossfade duration in seconds in [0, 2]. Default 0.15. */
  fadeIn?: number;
  /** Optional Layer 3 per-clip animation adjustments overriding profile defaults. */
  adjustments?: AnimationAdjustments;
}

export interface AnimationProfile {
  format: 1;
  /** Optional default/fallback semantic clip ID restored after a 'return' completion. */
  default?: string;
  /** Optional Layer 2 reusable character calibration for this profile. */
  calibration?: AnimationCalibration;
  /** Optional Layer 3 default animation adjustments applied to all clips in this profile. */
  adjustments?: AnimationAdjustments;
  clips: AnimationProfileClip[];
}

export interface ResolvedAnimationClipSpec {
  readonly stateId: string;
  readonly bank?: string;
  readonly clip: string;
  readonly loop: boolean;
  readonly speed: number;
  readonly onComplete: AnimationCompletionMode;
  readonly fadeIn: number;
  readonly fromProfile: boolean;
  readonly calibration?: AnimationCalibration;
  readonly adjustments?: AnimationAdjustments;
}

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SEMANTIC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;
const BONE_GROUP_SET = new Set<string>(ANIMATION_BONE_GROUPS);

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkKeys(record: Record<string, unknown>, allowed: readonly string[], label: string) {
  for (const key of Object.keys(record)) {
    if (BAD_KEYS.has(key) || !allowed.includes(key)) {
      throw Error(`Invalid ${label} field "${key}"`);
    }
  }
}

export function validSemanticAnimationId(value: unknown, label = 'animation id'): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > ANIMATION_MAX_ID_LENGTH ||
    BAD_KEYS.has(value) ||
    !SEMANTIC_ID.test(value)
  ) {
    throw Error(`Invalid ${label} "${String(value)}"`);
  }
  return value;
}

export function validClipName(value: unknown, label = 'clip name'): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > ANIMATION_MAX_CLIP_NAME_LENGTH ||
    value.includes('\0') ||
    BAD_KEYS.has(value)
  ) {
    throw Error(`Invalid ${label}`);
  }
  return value;
}

export function clampAnimationSpeed(speed: number | undefined): number {
  if (speed === undefined || !Number.isFinite(speed)) return 1;
  return Math.min(ANIMATION_MAX_SPEED, Math.max(ANIMATION_MIN_SPEED, speed));
}

export function clampAnimationFade(fadeIn: number | undefined): number {
  if (fadeIn === undefined || !Number.isFinite(fadeIn)) return ANIMATION_DEFAULT_FADE;
  return Math.min(ANIMATION_MAX_FADE, Math.max(ANIMATION_MIN_FADE, fadeIn));
}

function validBoneAdjustment(raw: unknown, label: string): BoneAdjustment | undefined {
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['rotation', 'motionScale', 'mask'], label);
  const out: BoneAdjustment = {};
  const rotation = validVec3(
    raw.rotation,
    `${label}.rotation`,
    ANIMATION_MIN_ROTATION_DEG,
    ANIMATION_MAX_ROTATION_DEG,
  );
  if (rotation) out.rotation = rotation;
  if (raw.motionScale !== undefined) {
    if (
      typeof raw.motionScale !== 'number' ||
      !Number.isFinite(raw.motionScale) ||
      raw.motionScale < ANIMATION_MIN_MOTION_SCALE ||
      raw.motionScale > ANIMATION_MAX_MOTION_SCALE
    ) {
      throw Error(
        `Invalid ${label}.motionScale: expected finite number in [${ANIMATION_MIN_MOTION_SCALE}, ${ANIMATION_MAX_MOTION_SCALE}]`,
      );
    }
    out.motionScale = raw.motionScale;
  }
  if (raw.mask !== undefined) {
    if (typeof raw.mask !== 'boolean') throw Error(`Invalid ${label}.mask`);
    if (raw.mask) out.mask = true;
  }
  return Object.keys(out).length ? out : undefined;
}

function validAnimationAdjustments(raw: unknown, label: string): AnimationAdjustments | undefined {
  if (raw === undefined) return undefined;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['groups', 'bones'], label);
  const out: AnimationAdjustments = {};
  if (raw.groups !== undefined) {
    if (!plainRecord(raw.groups)) throw Error(`Invalid ${label}.groups`);
    const keys = Object.keys(raw.groups);
    if (keys.length > ANIMATION_MAX_MAP_ENTRIES) {
      throw Error(`Invalid ${label}.groups: exceeds ${ANIMATION_MAX_MAP_ENTRIES} entries`);
    }
    const groups: Partial<Record<AnimationBoneGroup, BoneAdjustment>> = {};
    for (const key of keys) {
      if (BAD_KEYS.has(key) || !BONE_GROUP_SET.has(key)) {
        throw Error(`Invalid ${label}.groups key "${key}"`);
      }
      const adj = validBoneAdjustment(raw.groups[key], `${label}.groups.${key}`);
      if (adj) groups[key as AnimationBoneGroup] = adj;
    }
    if (Object.keys(groups).length) out.groups = groups;
  }
  if (raw.bones !== undefined) {
    if (!plainRecord(raw.bones)) throw Error(`Invalid ${label}.bones`);
    const keys = Object.keys(raw.bones);
    if (keys.length > ANIMATION_MAX_MAP_ENTRIES) {
      throw Error(`Invalid ${label}.bones: exceeds ${ANIMATION_MAX_MAP_ENTRIES} entries`);
    }
    const bones: Record<string, BoneAdjustment> = {};
    for (const key of keys) {
      const bone = validBoneName(key, `${label}.bones key "${key}"`);
      const adj = validBoneAdjustment(raw.bones[key], `${label}.bones.${bone}`);
      if (adj) bones[bone] = adj;
    }
    if (Object.keys(bones).length) out.bones = bones;
  }
  return Object.keys(out).length ? out : undefined;
}

function mergeSingleBoneAdjustment(
  base: BoneAdjustment | undefined,
  override: BoneAdjustment | undefined,
): BoneAdjustment | undefined {
  if (!base && !override) return undefined;
  const out: BoneAdjustment = {};
  const rotation: BoneRotationDegrees = {
    ...(base?.rotation ?? {}),
    ...(override?.rotation ?? {}),
  };
  if (Object.keys(rotation).length) out.rotation = rotation;
  const motionScale = override?.motionScale ?? base?.motionScale;
  if (motionScale !== undefined) out.motionScale = motionScale;
  const mask = override?.mask ?? base?.mask;
  if (mask !== undefined) out.mask = mask;
  return Object.keys(out).length ? out : undefined;
}

/** Merge profile-level and clip-level animation adjustments (override wins per group/bone). */
export function mergeAnimationAdjustments(
  base?: AnimationAdjustments,
  override?: AnimationAdjustments,
): AnimationAdjustments | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;
  const out: AnimationAdjustments = {};
  const groupKeys = new Set([
    ...Object.keys(base.groups ?? {}),
    ...Object.keys(override.groups ?? {}),
  ]);
  if (groupKeys.size) {
    const groups: Partial<Record<AnimationBoneGroup, BoneAdjustment>> = {};
    for (const key of groupKeys) {
      const merged = mergeSingleBoneAdjustment(
        base.groups?.[key as AnimationBoneGroup],
        override.groups?.[key as AnimationBoneGroup],
      );
      if (merged) groups[key as AnimationBoneGroup] = merged;
    }
    if (Object.keys(groups).length) out.groups = groups;
  }
  const boneKeys = new Set([
    ...Object.keys(base.bones ?? {}),
    ...Object.keys(override.bones ?? {}),
  ]);
  if (boneKeys.size) {
    const bones: Record<string, BoneAdjustment> = {};
    for (const key of boneKeys) {
      const merged = mergeSingleBoneAdjustment(base.bones?.[key], override.bones?.[key]);
      if (merged) bones[key] = merged;
    }
    if (Object.keys(bones).length) out.bones = bones;
  }
  return Object.keys(out).length ? out : undefined;
}

export function validateAnimationProfile(
  raw: unknown,
  label = 'animation profile',
): AnimationProfile {
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['format', 'default', 'calibration', 'adjustments', 'clips'], label);
  if (raw.format !== 1) throw Error(`Invalid ${label}.format: expected 1`);
  if (!Array.isArray(raw.clips) || raw.clips.length > ANIMATION_MAX_CLIPS) {
    throw Error(`Invalid ${label}.clips: expected array up to ${ANIMATION_MAX_CLIPS} entries`);
  }

  const seenIds = new Set<string>();
  const clips: AnimationProfileClip[] = raw.clips.map((entry, index) => {
    const field = `${label}.clips[${index}]`;
    if (!plainRecord(entry)) throw Error(`Invalid ${field}`);
    checkKeys(
      entry,
      ['id', 'bank', 'clip', 'loop', 'speed', 'onComplete', 'fadeIn', 'adjustments'],
      field,
    );
    const id = validSemanticAnimationId(entry.id, `${field}.id`);
    if (seenIds.has(id)) throw Error(`Duplicate ${label} clip id "${id}"`);
    seenIds.add(id);

    const clip = validClipName(entry.clip, `${field}.clip`);
    const out: AnimationProfileClip = { id, clip };
    if (entry.bank !== undefined) {
      out.bank = validModelLocator(entry.bank, `${field}.bank`);
    }
    if (entry.loop !== undefined) {
      if (typeof entry.loop !== 'boolean') throw Error(`Invalid ${field}.loop`);
      out.loop = entry.loop;
    }
    if (entry.speed !== undefined) {
      if (
        typeof entry.speed !== 'number' ||
        !Number.isFinite(entry.speed) ||
        entry.speed < ANIMATION_MIN_SPEED ||
        entry.speed > ANIMATION_MAX_SPEED
      ) {
        throw Error(
          `Invalid ${field}.speed: expected finite number in [${ANIMATION_MIN_SPEED}, ${ANIMATION_MAX_SPEED}]`,
        );
      }
      out.speed = entry.speed;
    }
    if (entry.onComplete !== undefined) {
      if (entry.onComplete !== 'return' && entry.onComplete !== 'hold') {
        throw Error(`Invalid ${field}.onComplete: expected "return" or "hold"`);
      }
      out.onComplete = entry.onComplete;
    }
    if (entry.fadeIn !== undefined) {
      if (
        typeof entry.fadeIn !== 'number' ||
        !Number.isFinite(entry.fadeIn) ||
        entry.fadeIn < ANIMATION_MIN_FADE ||
        entry.fadeIn > ANIMATION_MAX_FADE
      ) {
        throw Error(
          `Invalid ${field}.fadeIn: expected finite number in [${ANIMATION_MIN_FADE}, ${ANIMATION_MAX_FADE}]`,
        );
      }
      out.fadeIn = entry.fadeIn;
    }
    const adjustments = validAnimationAdjustments(entry.adjustments, `${field}.adjustments`);
    if (adjustments) out.adjustments = adjustments;
    return out;
  });

  const out: AnimationProfile = { format: 1, clips };
  if (raw.default !== undefined) {
    const def = validSemanticAnimationId(raw.default, `${label}.default`);
    if (!seenIds.has(def)) {
      throw Error(`Invalid ${label}.default "${def}": not defined in clips`);
    }
    out.default = def;
  }
  const calibration = validateAnimationCalibration(raw.calibration, `${label}.calibration`);
  if (calibration) out.calibration = calibration;
  const adjustments = validAnimationAdjustments(raw.adjustments, `${label}.adjustments`);
  if (adjustments) out.adjustments = adjustments;
  return out;
}

export function parseAnimationProfilePayload(
  source: string,
  label = 'animation profile',
): AnimationProfile {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw Error(`${label}: ${(error as Error).message}`);
  }
  return validateAnimationProfile(raw, label);
}

export function serializeAnimationProfile(profile: AnimationProfile): string {
  return JSON.stringify(validateAnimationProfile(profile), null, 2);
}

export function animationProfileBankReferences(profile: AnimationProfile): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const clip of profile.clips) {
    if (clip.bank && !seen.has(clip.bank)) {
      seen.add(clip.bank);
      out.push(clip.bank);
    }
  }
  return out;
}

/**
 * Resolve a semantic state or clip name against an optional authored profile.
 * Unprofiled glTF entities fall back to playing embedded clips on their own
 * base model directly by name.
 */
export function resolveAnimationClipSpec(
  profile: AnimationProfile | undefined,
  selector: string,
  overrides?: {
    loop?: boolean;
    speed?: number;
    onComplete?: AnimationCompletionMode;
    fadeIn?: number;
  },
): ResolvedAnimationClipSpec {
  const entry = profile?.clips.find((c) => c.id === selector);
  const adjustments = mergeAnimationAdjustments(profile?.adjustments, entry?.adjustments);
  const calibration = profile?.calibration;
  if (entry) {
    return {
      stateId: entry.id,
      ...(entry.bank ? { bank: entry.bank } : {}),
      clip: entry.clip,
      loop: overrides?.loop ?? entry.loop ?? false,
      speed: clampAnimationSpeed(overrides?.speed ?? entry.speed),
      onComplete: overrides?.onComplete ?? entry.onComplete ?? 'return',
      fadeIn: clampAnimationFade(overrides?.fadeIn ?? entry.fadeIn),
      fromProfile: true,
      ...(calibration ? { calibration } : {}),
      ...(adjustments ? { adjustments } : {}),
    };
  }
  return {
    stateId: selector,
    clip: selector,
    loop: overrides?.loop ?? false,
    speed: clampAnimationSpeed(overrides?.speed),
    onComplete: overrides?.onComplete ?? 'return',
    fadeIn: clampAnimationFade(overrides?.fadeIn),
    fromProfile: false,
    ...(calibration ? { calibration } : {}),
    ...(adjustments ? { adjustments } : {}),
  };
}

/**
 * Resolve intrinsic clip duration in seconds directly from headless glTF
 * resource metadata (no Three.js or full graphical asset loading required).
 */
export function resolveClipDurationFromMetadata(
  source: ResourceGltfMetadata | ResourceCapabilities | undefined,
  clipName: string,
): number | undefined {
  if (!source) return undefined;
  const gltf: ResourceGltfMetadata | undefined = 'clips' in source ? source : source.gltf;
  if (!gltf) return undefined;
  const match = gltf.clips.find((entry) => entry.name === clipName);
  if (!match || typeof match.duration !== 'number' || !Number.isFinite(match.duration)) {
    return undefined;
  }
  return match.duration >= 0 ? match.duration : undefined;
}

/**
 * Compute authoritative wall-clock duration for a playback request.
 * Explicit `durationSec > 0` specifies wall-clock duration directly and MUST
 * NOT be divided by playback speed a second time.
 */
export function computeAnimationWallDuration(params: {
  intrinsicDuration?: number;
  speed?: number;
  startPhase?: number;
  durationSec?: number;
}): number | undefined {
  if (
    typeof params.durationSec === 'number' &&
    Number.isFinite(params.durationSec) &&
    params.durationSec > 0
  ) {
    return params.durationSec;
  }
  if (
    typeof params.intrinsicDuration === 'number' &&
    Number.isFinite(params.intrinsicDuration) &&
    params.intrinsicDuration > 0
  ) {
    const speed = clampAnimationSpeed(params.speed);
    const startPhase =
      typeof params.startPhase === 'number' && Number.isFinite(params.startPhase) && params.startPhase > 0
        ? params.startPhase
        : 0;
    return Math.max(0, (params.intrinsicDuration - startPhase) / speed);
  }
  return undefined;
}
