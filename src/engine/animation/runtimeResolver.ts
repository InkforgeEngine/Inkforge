import type { Descriptor } from '../../resources/catalog';
import { resolveEntityRepresentation } from '../representation';
import type { SceneData } from '../scene';
import {
  parseAnimationProfilePayload,
  resolveClipDurationFromMetadata,
  type AnimationProfile,
} from './profile';

export interface HeadlessResourceSource {
  describe(ref: string): Descriptor;
  readSync?(descriptor: Descriptor): Uint8Array | string | undefined;
}

export interface RuntimeAnimationResolver {
  resolveProfile(entityId: string): AnimationProfile | undefined;
  resolveClipDuration(entityId: string, spec: { bank?: string; clip: string }): number | undefined;
  /** Preload and cache parsed animation profiles from an async resource source. */
  preloadProfile(ref: string, profile: AnimationProfile): void;
  clear(): void;
}

/**
 * Creates a renderer-independent animation profile & glTF metadata duration
 * resolver for Simulation (standalone or dedicated server).
 *
 * Uses exact descriptor capabilities (`gltf.clips`) to resolve intrinsic clip
 * durations without loading Three.js or full graphical assets.
 */
export function createRuntimeAnimationResolver(
  getScene: () => SceneData | undefined,
  getResources: () => HeadlessResourceSource | undefined,
  initialProfiles?: ReadonlyMap<string, AnimationProfile>,
): RuntimeAnimationResolver {
  const profilesByRef = new Map<string, AnimationProfile>();
  if (initialProfiles) {
    for (const [k, v] of initialProfiles) profilesByRef.set(k, v);
  }

  const descriptorFor = (locator: string): Descriptor | undefined => {
    const resources = getResources();
    if (!resources) return undefined;
    try {
      return resources.describe(locator);
    } catch {
      return undefined;
    }
  };

  const resolveProfile = (entityId: string): AnimationProfile | undefined => {
    const scene = getScene();
    const node = scene?.nodes.get(entityId);
    if (!node) return undefined;
    const rep = resolveEntityRepresentation(node);
    const ref = rep?.animationProfile;
    if (!ref) return undefined;

    const cached = profilesByRef.get(ref);
    if (cached) return cached;

    const desc = descriptorFor(ref);
    if (!desc) return undefined;
    const exactKey = `${desc.id}@${desc.revision}`;
    const exactCached = profilesByRef.get(exactKey) ?? profilesByRef.get(desc.id);
    if (exactCached) {
      profilesByRef.set(ref, exactCached);
      return exactCached;
    }
    const readSync = getResources()?.readSync;
    if (readSync) {
      try {
        const raw = readSync(desc);
        if (raw !== undefined) {
          const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8').decode(raw);
          const parsed = parseAnimationProfilePayload(text, desc.id);
          profilesByRef.set(exactKey, parsed);
          profilesByRef.set(ref, parsed);
          return parsed;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const resolveClipDuration = (
    entityId: string,
    spec: { bank?: string; clip: string },
  ): number | undefined => {
    const scene = getScene();
    const node = scene?.nodes.get(entityId);
    if (!node) return undefined;
    const rep = resolveEntityRepresentation(node);
    const locator = spec.bank ?? rep?.base ?? node.mesh;
    if (!locator) return undefined;
    const desc = descriptorFor(locator);
    if (!desc) return undefined;
    return resolveClipDurationFromMetadata(desc.capabilities, spec.clip);
  };

  return {
    resolveProfile,
    resolveClipDuration,
    preloadProfile(ref: string, profile: AnimationProfile) {
      profilesByRef.set(ref, profile);
    },
    clear() {
      profilesByRef.clear();
    },
  };
}
