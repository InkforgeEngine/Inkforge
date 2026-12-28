import type { Resources } from '../resources/resolver';
import {
  checkModelSkeletonCompatibility,
  ModelAssetCache,
} from '../render/modelCache';
import type { SkeletonCompatibility } from '../render/skeletonAssembly';

/**
 * Studio preflight validation for modular parts. Loads resources through the
 * normal resource resolver so the same bind/rest compatibility checks as the
 * runtime reject incompatible parts before they are saved.
 */
export async function checkResourcePartsCompatibility(
  resources: Pick<Resources, 'describe' | 'read'>,
  base: string,
  parts: readonly string[],
): Promise<Map<string, SkeletonCompatibility>> {
  const results = new Map<string, SkeletonCompatibility>();
  const unique = [...new Set(parts)];
  if (!unique.length) return results;
  const cache = new ModelAssetCache(resources);
  let baseLease;
  try {
    baseLease = await cache.acquire(base);
  } catch (error) {
    const failure: SkeletonCompatibility = {
      compatible: false,
      reason: (error as Error).message,
    };
    for (const part of unique) results.set(part, failure);
    cache.dispose();
    return results;
  }
  try {
    for (const part of unique) {
      let partLease;
      try {
        partLease = await cache.acquire(part);
        results.set(
          part,
          checkModelSkeletonCompatibility(baseLease.asset, partLease.asset, {
            allowBindPoseDifference: true,
          }),
        );
      } catch (error) {
        results.set(part, { compatible: false, reason: (error as Error).message });
      } finally {
        partLease?.release();
      }
    }
  } finally {
    baseLease?.release();
    cache.dispose();
  }
  return results;
}

export async function checkResourcePartCompatibility(
  resources: Pick<Resources, 'describe' | 'read'>,
  base: string,
  part: string,
): Promise<SkeletonCompatibility> {
  const results = await checkResourcePartsCompatibility(resources, base, [part]);
  return results.get(part) ?? { compatible: false, reason: 'Unknown model part' };
}
