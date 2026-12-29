import type { ResourceCapabilities, ResourceGltfMetadata } from '../../resources/catalog';
import { validModelLocator } from '../representation';

export const ANIMATION_MIN_SPEED = 0.05;
export const ANIMATION_MAX_SPEED = 4;
export const ANIMATION_MIN_FADE = 0;
export const ANIMATION_MAX_FADE = 2;
export const ANIMATION_DEFAULT_FADE = 0.15;
export const ANIMATION_MAX_CLIPS = 256;
export const ANIMATION_MAX_ID_LENGTH = 64;
export const ANIMATION_MAX_CLIP_NAME_LENGTH = 128;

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
}

export interface AnimationProfile {
  format: 1;
  /** Optional default/fallback semantic clip ID restored after a 'return' completion. */
  default?: string;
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
}

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SEMANTIC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;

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

export function validateAnimationProfile(
  raw: unknown,
  label = 'animation profile',
): AnimationProfile {
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['format', 'default', 'clips'], label);
  if (raw.format !== 1) throw Error(`Invalid ${label}.format: expected 1`);
  if (!Array.isArray(raw.clips) || raw.clips.length > ANIMATION_MAX_CLIPS) {
    throw Error(`Invalid ${label}.clips: expected array up to ${ANIMATION_MAX_CLIPS} entries`);
  }

  const seenIds = new Set<string>();
  const clips: AnimationProfileClip[] = raw.clips.map((entry, index) => {
    const field = `${label}.clips[${index}]`;
    if (!plainRecord(entry)) throw Error(`Invalid ${field}`);
    checkKeys(entry, ['id', 'bank', 'clip', 'loop', 'speed', 'onComplete', 'fadeIn'], field);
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
