import { sha256, type Ref } from './catalog';

const RUNTIME_NAMESPACE = 'runtime:';

/**
 * Deterministic internal handle for an exact resource reference.
 *
 * Runtime hydration may need multiple revisions of one logical resource in a
 * single environment. Existing entities and renderer factories identify models,
 * materials and scripts by string locator, so hydrated definitions carry this
 * handle instead of inventing world-specific replacement identities. The handle
 * is derived from the exact identity, revision and digest and is never written
 * to authored documents.
 */
export async function runtimeResourceHandle(ref: Ref): Promise<string> {
  const canonical = `${ref.id}\u0000${ref.revision}\u0000${ref.sha256 ?? ''}`;
  const digest = await sha256(new Blob([canonical]));
  return RUNTIME_NAMESPACE + digest;
}

export function isRuntimeResourceHandle(value: unknown): value is string {
  return typeof value === 'string' && /^runtime:[0-9a-f]{64}$/.test(value);
}
