import type { MovementProfile } from './types';

/**
 * Reference movement profiles at Inkforge authoring scale (1 unit = 1 metre).
 *
 * The human profile is derived from the original `walk()` constants: body
 * radius ≈ 0.26–0.28 (horizontal ray extension + collider skin), head probe at
 * 1.68 → standing height 1.75, slope 46°. It is the default player profile and
 * preserves existing player movement behaviour.
 */
export const HUMAN_PROFILE: MovementProfile = {
  name: 'human',
  radius: 0.28,
  height: 1.75,
  stepUp: 0.4,
  stepDown: 1.1,
  maxSlope: 46,
};

export const CRITTER_PROFILE: MovementProfile = {
  name: 'critter',
  radius: 0.2,
  height: 0.8,
  stepUp: 0.35,
  stepDown: 0.7,
  maxSlope: 52,
};

export const LARGE_PROFILE: MovementProfile = {
  name: 'large',
  radius: 0.8,
  height: 2.4,
  stepUp: 0.5,
  stepDown: 0.9,
  maxSlope: 38,
};

export const PROFILES: Record<string, MovementProfile> = {
  human: HUMAN_PROFILE,
  critter: CRITTER_PROFILE,
  large: LARGE_PROFILE,
};

export const DEFAULT_PROFILE_NAME = 'human';

export function profile(name?: string): MovementProfile {
  return (name && PROFILES[name]) || HUMAN_PROFILE;
}
