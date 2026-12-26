import {
  reference,
  resolveResourceId,
  resourceId,
  type Descriptor,
  type Kind,
  type Ref,
} from '../../../src/resources/catalog';
import { parseRepresentationPayload } from '../../../src/resources/authoringSchemas';
import {
  validateModelRepresentation,
  type ModelRepresentation,
} from '../../../src/engine/representation';
import type { AppearanceSnapshot } from '../shared/appearance';
import type { ContentActor, ContentRepository } from './content';
import { validateModularAppearance } from './appearanceSkeleton';
import { badRequest, forbidden, notFound } from './errors';

const APPEARANCE_KINDS = new Set<Kind>(['model', 'texture', 'material', 'binary', 'content']);
const MAX_APPEARANCE_RESOURCES = 256;

function text(bytes: Uint8Array<ArrayBuffer>, id: string) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw badRequest(`Appearance resource ${id} is not valid UTF-8 text`, 'invalid_appearance');
  }
}

function exactRef(raw: Ref): Ref {
  return reference(raw);
}

function validateRepresentationLocators(representation: ModelRepresentation, dependencies: readonly Ref[]) {
  const refs = dependencies.map(exactRef);
  const byId = new Map<string, Ref>();
  for (const ref of refs) {
    if (ref.id.startsWith('engine:')) continue;
    const existing = byId.get(ref.id);
    if (existing && existing.revision !== ref.revision) {
      throw badRequest(
        `Appearance pins multiple revisions of ${ref.id}; a representation can reference only one`,
        'ambiguous_appearance_dependency',
      );
    }
    byId.set(ref.id, ref);
  }
  const referenced = new Set<string>();
  for (const locator of [
    representation.base,
    ...(representation.parts ?? []).map((part) => part.mesh),
  ]) {
    if (!locator || locator.startsWith('engine:')) continue;
    let id: string;
    try {
      id = resolveResourceId(locator);
    } catch {
      throw badRequest(
        `Appearance model reference "${locator}" is not a namespace resource`,
        'invalid_appearance_locator',
      );
    }
    referenced.add(id);
    if (!byId.has(id)) {
      throw badRequest(
        `Appearance model reference ${id} is not pinned by an exact dependency`,
        'missing_appearance_dependency',
      );
    }
  }
  // Only exact model dependencies actually referenced by the representation
  // enter the runtime closure; arbitrary extra private roots are rejected.
  return [...new Map(
    refs
      .filter((ref) => referenced.has(ref.id))
      .map((ref) => [`${ref.id}@${ref.revision}`, ref]),
  ).values()];
}

function clientClosure(
  content: ContentRepository,
  roots: readonly Ref[],
): Descriptor[] {
  const out = new Map<string, Descriptor>();
  const visiting = new Set<string>();
  const visit = (raw: Ref, depth = 0) => {
    const ref = exactRef(raw);
    if (ref.id.startsWith('engine:')) return;
    if (depth > 32) throw badRequest('Appearance dependency closure is too deep', 'invalid_appearance');
    const key = `${ref.id}@${ref.revision}`;
    if (out.has(key)) return;
    if (visiting.has(key)) throw badRequest('Cyclic appearance dependency closure', 'invalid_appearance');
    visiting.add(key);
    let descriptor: Descriptor;
    try {
      descriptor = content.exactPublishedDescriptor(undefined, ref.id, ref.revision);
    } catch {
      throw badRequest(
        `Appearance dependency ${ref.id}@${ref.revision} is unavailable or not published`,
        'invalid_appearance',
      );
    }
    if (ref.sha256 && descriptor.sha256 !== ref.sha256) {
      throw badRequest(`Appearance dependency digest mismatch for ${ref.id}@${ref.revision}`, 'invalid_appearance');
    }
    if (descriptor.audience !== 'client') {
      throw badRequest(
        `Appearance may not reference server-private resource ${descriptor.id}@${descriptor.revision}`,
        'server_private_appearance',
      );
    }
    if (!APPEARANCE_KINDS.has(descriptor.kind)) {
      throw badRequest(
        `Resource kind ${descriptor.kind} (${descriptor.id}@${descriptor.revision}) cannot be part of an appearance`,
        'invalid_appearance_kind',
      );
    }
    for (const dependency of descriptor.dependencies) visit(dependency, depth + 1);
    visiting.delete(key);
    out.set(key, descriptor);
    if (out.size > MAX_APPEARANCE_RESOURCES) {
      throw badRequest('Appearance dependency closure exceeds the resource limit', 'invalid_appearance');
    }
  };
  for (const root of roots) visit(root);
  return [...out.values()].sort((a, b) =>
    a.id === b.id ? a.revision.localeCompare(b.revision) : a.id.localeCompare(b.id),
  );
}

/** Validate a gateway `representation` resource revision for character assignment. */
export function resolveRepresentationAssignment(
  content: ContentRepository,
  actor: ContentActor | undefined,
  input: { id: string; revision?: string; sha256?: string },
): AppearanceSnapshot & { source: Ref } {
  let id;
  try {
    id = resourceId(input.id);
  } catch {
    throw badRequest('Invalid representation resource ID');
  }
  let descriptor: Descriptor;
  try {
    descriptor = content.exactPublishedDescriptor(actor, id, input.revision);
  } catch (error) {
    const message = (error as Error).message || 'Representation resource unavailable';
    if (/Access denied/.test(message)) throw forbidden(message);
    if (/not found|no published revision/i.test(message)) throw notFound(message);
    throw badRequest(message);
  }
  if (descriptor.kind !== 'representation') {
    throw badRequest(`Resource ${descriptor.id} is a ${descriptor.kind}, not a representation`);
  }
  if (descriptor.audience !== 'client') {
    throw badRequest('Appearance representation must be client-visible');
  }
  if (input.sha256 && input.sha256 !== descriptor.sha256) {
    throw badRequest('Representation digest mismatch');
  }
  const bytes = content.readRevisionSystem(descriptor.id, descriptor.revision).bytes;
  let representation: ModelRepresentation;
  try {
    representation = parseRepresentationPayload(text(bytes, descriptor.id), descriptor.id);
  } catch (error) {
    throw badRequest(`Invalid representation payload: ${(error as Error).message}`);
  }
  const dependencies = validateRepresentationLocators(
    representation,
    descriptor.dependencies,
  ).filter((ref) => !ref.id.startsWith('engine:'));
  const canonical: Ref[] = [];
  for (const ref of dependencies) {
    let dep: Descriptor;
    try {
      dep = content.exactPublishedDescriptor(undefined, ref.id, ref.revision);
    } catch {
      throw badRequest(`Representation dependency ${ref.id}@${ref.revision} is not published`);
    }
    if (dep.kind !== 'model' || dep.audience !== 'client') {
      throw badRequest(
        `Representation dependency ${ref.id}@${ref.revision} must be a client-visible model`,
      );
    }
    canonical.push(
      reference({
        id: dep.id,
        revision: dep.revision,
        ...(dep.sha256 ? { sha256: dep.sha256 } : {}),
      }),
    );
  }
  validateModularAppearance(content, representation, canonical);
  return {
    representation,
    dependencies: canonical,
    client: clientClosure(content, canonical),
    source: reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    }),
  };
}

/** Validate an inline zone-default representation established by an admitted game server. */
export function resolveInlineAppearance(
  content: ContentRepository,
  rawRepresentation: unknown,
  rawDependencies: unknown,
): AppearanceSnapshot {
  let representation: ModelRepresentation | null;
  try {
    representation = validateModelRepresentation(rawRepresentation, 'character appearance');
  } catch (error) {
    throw badRequest(`Invalid character appearance: ${(error as Error).message}`);
  }
  if (!representation) throw badRequest('Character appearance representation cannot be null');
  if (!Array.isArray(rawDependencies)) {
    throw badRequest('Character appearance dependencies must be an array');
  }
  let dependencies: Ref[];
  try {
    dependencies = validateRepresentationLocators(
      representation,
      rawDependencies as Ref[],
    ).filter((ref) => !ref.id.startsWith('engine:'));
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error;
    throw badRequest(`Invalid character appearance dependency: ${(error as Error).message}`);
  }
  const canonical: Ref[] = [];
  for (const ref of dependencies) {
    let dep: Descriptor;
    try {
      dep = content.exactPublishedDescriptor(undefined, ref.id, ref.revision);
    } catch {
      throw badRequest(`Appearance dependency ${ref.id}@${ref.revision} is not published`);
    }
    if (dep.kind !== 'model' || dep.audience !== 'client') {
      throw badRequest(
        `Appearance dependency ${ref.id}@${ref.revision} must be a client-visible model`,
      );
    }
    if (ref.sha256 && dep.sha256 !== ref.sha256) {
      throw badRequest(`Appearance dependency digest mismatch for ${ref.id}@${ref.revision}`);
    }
    canonical.push(
      reference({
        id: dep.id,
        revision: dep.revision,
        ...(dep.sha256 ? { sha256: dep.sha256 } : {}),
      }),
    );
  }
  // Bundled defaults are supplied by the trusted node. The gateway only holds
  // the engine index, so it can inspect bytes for gateway models only.
  if (canonical.length) validateModularAppearance(content, representation, canonical);
  return {
    representation,
    dependencies: canonical,
    client: clientClosure(content, canonical),
  };
}
