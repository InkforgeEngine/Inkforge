export const ANIMATION_MAX_BONE_NAME_LENGTH = 128;
export const ANIMATION_MAX_MAP_ENTRIES = 256;
export const ANIMATION_MIN_ROTATION_DEG = -180;
export const ANIMATION_MAX_ROTATION_DEG = 180;
export const ANIMATION_MIN_PELVIS_SCALE = 0;
export const ANIMATION_MAX_PELVIS_SCALE = 3;
export const ANIMATION_MIN_TRANSLATION = -10;
export const ANIMATION_MAX_TRANSLATION = 10;
export const RIG_CALIBRATION_MAX_NAME_LENGTH = 128;

export interface BoneRotationDegrees {
  x?: number;
  y?: number;
  z?: number;
}

export interface BoneTranslationOffset {
  x?: number;
  y?: number;
  z?: number;
}

/**
 * Layer 2: Non-destructive character calibration applied when adapting clips
 * onto a target skeleton without modifying source glTF assets.
 */
export interface AnimationCalibration {
  /** Maps external bank bone names to target character bone names. */
  boneMap?: Record<string, string>;
  /** Rest-pose Euler rotation corrections (degrees) applied to target bones. */
  restOffsets?: Record<string, BoneRotationDegrees>;
  /** Multiplier for adapted pelvis displacement relative to rest (default 1). */
  pelvisScale?: number;
  /** Additive pelvis rest translation offset in meters. */
  pelvisOffset?: BoneTranslationOffset;
}

/**
 * Standalone reusable `rig-calibration` resource authored once per rig family
 * and assigned to any number of characters via `ModelRepresentation.rigCalibration`.
 */
export interface RigCalibration extends AnimationCalibration {
  format: 1;
  name?: string;
}

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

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

export function validBoneName(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > ANIMATION_MAX_BONE_NAME_LENGTH ||
    value.includes('\0') ||
    BAD_KEYS.has(value)
  ) {
    throw Error(`Invalid ${label}`);
  }
  return value;
}

export function validVec3(
  raw: unknown,
  label: string,
  min: number,
  max: number,
): { x?: number; y?: number; z?: number } | undefined {
  if (raw === undefined) return undefined;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['x', 'y', 'z'], label);
  const out: { x?: number; y?: number; z?: number } = {};
  for (const axis of ['x', 'y', 'z'] as const) {
    const val = raw[axis];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
      throw Error(`Invalid ${label}.${axis}: expected finite number in [${min}, ${max}]`);
    }
    out[axis] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function populateCalibrationFields(
  raw: Record<string, unknown>,
  out: AnimationCalibration,
  label: string,
): void {
  if (raw.boneMap !== undefined) {
    if (!plainRecord(raw.boneMap)) throw Error(`Invalid ${label}.boneMap`);
    const keys = Object.keys(raw.boneMap);
    if (keys.length > ANIMATION_MAX_MAP_ENTRIES) {
      throw Error(`Invalid ${label}.boneMap: exceeds ${ANIMATION_MAX_MAP_ENTRIES} entries`);
    }
    const boneMap: Record<string, string> = {};
    for (const key of keys) {
      const from = validBoneName(key, `${label}.boneMap key "${key}"`);
      const to = validBoneName(raw.boneMap[key], `${label}.boneMap.${from}`);
      boneMap[from] = to;
    }
    if (Object.keys(boneMap).length) out.boneMap = boneMap;
  }
  if (raw.restOffsets !== undefined) {
    if (!plainRecord(raw.restOffsets)) throw Error(`Invalid ${label}.restOffsets`);
    const keys = Object.keys(raw.restOffsets);
    if (keys.length > ANIMATION_MAX_MAP_ENTRIES) {
      throw Error(`Invalid ${label}.restOffsets: exceeds ${ANIMATION_MAX_MAP_ENTRIES} entries`);
    }
    const restOffsets: Record<string, BoneRotationDegrees> = {};
    for (const key of keys) {
      const bone = validBoneName(key, `${label}.restOffsets key "${key}"`);
      const rot = validVec3(
        raw.restOffsets[key],
        `${label}.restOffsets.${bone}`,
        ANIMATION_MIN_ROTATION_DEG,
        ANIMATION_MAX_ROTATION_DEG,
      );
      if (rot) restOffsets[bone] = rot;
    }
    if (Object.keys(restOffsets).length) out.restOffsets = restOffsets;
  }
  if (raw.pelvisScale !== undefined) {
    if (
      typeof raw.pelvisScale !== 'number' ||
      !Number.isFinite(raw.pelvisScale) ||
      raw.pelvisScale < ANIMATION_MIN_PELVIS_SCALE ||
      raw.pelvisScale > ANIMATION_MAX_PELVIS_SCALE
    ) {
      throw Error(
        `Invalid ${label}.pelvisScale: expected finite number in [${ANIMATION_MIN_PELVIS_SCALE}, ${ANIMATION_MAX_PELVIS_SCALE}]`,
      );
    }
    out.pelvisScale = raw.pelvisScale;
  }
  const pelvisOffset = validVec3(
    raw.pelvisOffset,
    `${label}.pelvisOffset`,
    ANIMATION_MIN_TRANSLATION,
    ANIMATION_MAX_TRANSLATION,
  );
  if (pelvisOffset) out.pelvisOffset = pelvisOffset;
}

export function validateAnimationCalibration(
  raw: unknown,
  label = 'animation calibration',
): AnimationCalibration | undefined {
  if (raw === undefined) return undefined;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['boneMap', 'restOffsets', 'pelvisScale', 'pelvisOffset'], label);
  const out: AnimationCalibration = {};
  populateCalibrationFields(raw, out, label);
  return Object.keys(out).length ? out : undefined;
}

export function validateRigCalibration(
  raw: unknown,
  label = 'rig calibration',
): RigCalibration {
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['format', 'name', 'boneMap', 'restOffsets', 'pelvisScale', 'pelvisOffset'], label);
  if (raw.format !== 1) throw Error(`Invalid ${label}.format: expected 1`);
  const out: RigCalibration = { format: 1 };
  if (raw.name !== undefined) {
    if (
      typeof raw.name !== 'string' ||
      !raw.name.trim() ||
      raw.name.length > RIG_CALIBRATION_MAX_NAME_LENGTH ||
      raw.name.includes('\0')
    ) {
      throw Error(`Invalid ${label}.name`);
    }
    out.name = raw.name;
  }
  populateCalibrationFields(raw, out, label);
  return out;
}

export function parseRigCalibrationPayload(
  source: string,
  label = 'rig calibration',
): RigCalibration {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw Error(`${label}: ${(error as Error).message}`);
  }
  return validateRigCalibration(raw, label);
}

export function serializeRigCalibration(calibration: RigCalibration): string {
  return JSON.stringify(validateRigCalibration(calibration), null, 2);
}

/**
 * Merge a reusable Layer 2 `rig-calibration` resource with an optional
 * per-profile `calibration` override (`override` wins per key/axis).
 */
export function mergeRigCalibration(
  base?: AnimationCalibration,
  override?: AnimationCalibration,
): AnimationCalibration | undefined {
  if (!base && !override) return undefined;
  const boneMap: Record<string, string> = {
    ...(base?.boneMap ?? {}),
    ...(override?.boneMap ?? {}),
  };
  const restKeys = new Set([
    ...Object.keys(base?.restOffsets ?? {}),
    ...Object.keys(override?.restOffsets ?? {}),
  ]);
  const restOffsets: Record<string, BoneRotationDegrees> = {};
  for (const key of restKeys) {
    const merged: BoneRotationDegrees = {
      ...(base?.restOffsets?.[key] ?? {}),
      ...(override?.restOffsets?.[key] ?? {}),
    };
    if (Object.keys(merged).length) restOffsets[key] = merged;
  }
  const pelvisScale = override?.pelvisScale ?? base?.pelvisScale;
  const pelvisOffset: BoneTranslationOffset = {
    ...(base?.pelvisOffset ?? {}),
    ...(override?.pelvisOffset ?? {}),
  };
  const out: AnimationCalibration = {};
  if (Object.keys(boneMap).length) out.boneMap = boneMap;
  if (Object.keys(restOffsets).length) out.restOffsets = restOffsets;
  if (pelvisScale !== undefined) out.pelvisScale = pelvisScale;
  if (Object.keys(pelvisOffset).length) out.pelvisOffset = pelvisOffset;
  return Object.keys(out).length ? out : undefined;
}
