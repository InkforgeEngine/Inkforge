import {
  validateResourceCapabilities,
  type Descriptor,
  type Kind,
  type ResourceCapabilities,
} from './catalog';
import { inspectEngineContent } from './engineContent';

/** Resource kinds whose payloads have format-neutral headless capability metadata. */
export const CAPABILITY_KINDS: readonly Kind[] = ['model', 'texture', 'binary', 'content'];

/**
 * Inspect a resource payload with the same headless parsers used for bundled
 * engine content. This never imports rendering dependencies and is safe on
 * dedicated servers.
 */
export function capabilitiesForBytes(
  id: string,
  kind: Kind,
  bytes: Uint8Array,
): ResourceCapabilities | undefined {
  if (!CAPABILITY_KINDS.includes(kind)) return undefined;
  const relative = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
  let inspection = inspectEngineContent(relative, bytes);
  if (kind === 'model' && inspection.kind !== 'model') {
    const glbMagic =
      bytes.length >= 4 &&
      bytes[0] === 0x67 &&
      bytes[1] === 0x6c &&
      bytes[2] === 0x54 &&
      bytes[3] === 0x46;
    let offset = 0;
    while (offset < bytes.length && bytes[offset]! <= 0x20) offset++;
    if (glbMagic || bytes[offset] === 0x7b) {
      try {
        const detected = inspectEngineContent(relative + (glbMagic ? '.glb' : '.gltf'), bytes);
        if (detected.kind === 'model') inspection = detected;
      } catch {
        // Not a valid glTF/GLB payload; leave it unclassified so declared
        // capabilities fail closed below.
      }
    }
  }
  if (kind === 'model' && inspection.kind !== 'model') return undefined;
  return validateResourceCapabilities(
    {
      format: inspection.format,
      mediaType: inspection.mediaType,
      ...(inspection.gltf ? { gltf: inspection.gltf } : {}),
    },
    `capabilities for ${id}`,
  );
}

export async function capabilitiesForBlob(
  id: string,
  kind: Kind,
  data: Blob,
): Promise<ResourceCapabilities | undefined> {
  return capabilitiesForBytes(id, kind, new Uint8Array(await data.arrayBuffer()));
}

export function capabilitiesEqual(
  a: ResourceCapabilities | undefined,
  b: ResourceCapabilities | undefined,
): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Returns true when a descriptor advertises glTF/GLB capabilities that a verifier can bind to bytes. */
export function hasVerifiableCapabilities(descriptor: Descriptor): boolean {
  return (
    descriptor.capabilities !== undefined &&
    (descriptor.capabilities.format === 'gltf' || descriptor.capabilities.format === 'glb')
  );
}

/**
 * Recompute metadata from payload bytes. Publisher claims are never accepted
 * as authoritative validation: a mismatch is rejected.
 */
export async function verifyDescriptorCapabilities(
  descriptor: Pick<Descriptor, 'id' | 'kind' | 'capabilities'>,
  data: Blob,
): Promise<ResourceCapabilities | undefined> {
  const computed = await capabilitiesForBlob(descriptor.id, descriptor.kind, data);
  if (descriptor.capabilities !== undefined) {
    const declared = validateResourceCapabilities(
      descriptor.capabilities,
      `capabilities for ${descriptor.id}`,
    );
    if (!computed || !capabilitiesEqual(declared, computed)) {
      throw Error(`Capability metadata mismatch for ${descriptor.id}`);
    }
  }
  return computed ?? descriptor.capabilities;
}
