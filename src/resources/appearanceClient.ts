import {
  validateModelRepresentation,
  type ModelRepresentation,
} from '../engine/representation';
import type { RuntimeAppearanceResponse } from '../../Server/packages/shared/appearance';
import {
  reference,
  resolveResourceId,
  type Descriptor,
  type Kind,
  type Ref,
} from './catalog';

const APPEARANCE_KINDS = new Set<Kind>([
  'model',
  'model-regions',
  'rig-calibration',
  'animation-profile',
  'texture',
  'material',
  'binary',
  'content',
]);
const refKey = (ref: Pick<Ref, 'id' | 'revision'>) => `${ref.id}@${ref.revision}`;

/** Validate an authoritative gateway appearance snapshot before mounting or using it. */
export function validateRuntimeAppearance(
  raw: unknown,
  expectedId: string,
): RuntimeAppearanceResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('Invalid runtime appearance response');
  }
  const value = raw as Partial<RuntimeAppearanceResponse>;
  if (
    value.format !== 1 ||
    value.appearanceId !== expectedId ||
    !Array.isArray(value.dependencies) ||
    !Array.isArray(value.client)
  ) {
    throw Error('Invalid runtime appearance response');
  }
  const representation = validateModelRepresentation(
    value.representation,
    'runtime appearance representation',
  );
  if (!representation) throw Error('Runtime appearance representation cannot be null');

  const dependencies = value.dependencies.map((entry) => reference(entry));
  const depById = new Map<string, Ref>();
  for (const dep of dependencies) {
    if (dep.id.startsWith('engine:')) {
      throw Error('Runtime appearance dependencies may not contain engine resources');
    }
    if (depById.has(dep.id)) {
      throw Error(`Runtime appearance pins multiple revisions of ${dep.id}`);
    }
    if (!dep.sha256) throw Error(`Runtime appearance dependency ${dep.id} lacks a digest`);
    depById.set(dep.id, dep);
  }
  for (const locator of [
    representation.base,
    representation.regionSet,
    representation.rigCalibration,
    representation.animationProfile,
    ...(representation.parts ?? []).map((part) => part.mesh),
  ]) {
    if (!locator || locator.startsWith('engine:')) continue;
    const id = resolveResourceId(locator);
    if (!depById.has(id)) {
      throw Error(`Runtime appearance reference ${id} is not pinned by a dependency`);
    }
  }

  const client: Descriptor[] = [];
  const clientByKey = new Map<string, Descriptor>();
  for (const rawDescriptor of value.client) {
    const descriptor = { ...rawDescriptor } as Descriptor;
    if (
      !descriptor ||
      typeof descriptor.id !== 'string' ||
      typeof descriptor.revision !== 'string' ||
      typeof descriptor.sha256 !== 'string' ||
      typeof descriptor.size !== 'number' ||
      !Array.isArray(descriptor.dependencies)
    ) {
      throw Error('Invalid runtime appearance resource descriptor');
    }
    if (descriptor.audience !== 'client') {
      throw Error(
        `Server-private resource ${descriptor.id} in runtime appearance closure`,
      );
    }
    if (!APPEARANCE_KINDS.has(descriptor.kind)) {
      throw Error(
        `Resource kind ${descriptor.kind} (${descriptor.id}) is not allowed in an appearance`,
      );
    }
    const key = refKey(descriptor);
    if (clientByKey.has(key)) throw Error(`Duplicate runtime appearance resource ${key}`);
    const normalized: Descriptor = {
      ...descriptor,
      dependencies: descriptor.dependencies.map((dep) => reference(dep)),
    };
    client.push(normalized);
    clientByKey.set(key, normalized);
  }
  for (const descriptor of client) {
    for (const dependency of descriptor.dependencies) {
      if (dependency.id.startsWith('engine:')) continue;
      const target = clientByKey.get(refKey(dependency));
      if (!target) {
        throw Error(
          `Runtime appearance closure for ${descriptor.id}@${descriptor.revision} is missing ${dependency.id}@${dependency.revision}`,
        );
      }
      if (dependency.sha256 && dependency.sha256 !== target.sha256) {
        throw Error(
          `Runtime appearance dependency digest mismatch for ${dependency.id}@${dependency.revision}`,
        );
      }
    }
  }
  for (const dep of dependencies) {
    const target = clientByKey.get(refKey(dep));
    if (!target || target.sha256 !== dep.sha256) {
      throw Error(`Runtime appearance dependency ${dep.id}@${dep.revision} is not in its client closure`);
    }
    const regionId = representation.regionSet ? resolveResourceId(representation.regionSet) : undefined;
    const rigCalibrationId = representation.rigCalibration
      ? resolveResourceId(representation.rigCalibration)
      : undefined;
    const animationProfileId = representation.animationProfile
      ? resolveResourceId(representation.animationProfile)
      : undefined;
    const expectedKind =
      dep.id === regionId
        ? 'model-regions'
        : dep.id === rigCalibrationId
          ? 'rig-calibration'
          : dep.id === animationProfileId
            ? 'animation-profile'
            : 'model';
    if (target.kind !== expectedKind) {
      throw Error(`Runtime appearance dependency ${dep.id}@${dep.revision} is not a ${expectedKind}`);
    }
  }
  return {
    format: 1,
    appearanceId: value.appearanceId,
    representation,
    dependencies,
    client,
  };
}

/** Rewrite a validated representation's gateway locators to exact runtime handles. */
export function rewriteAppearanceRepresentation(
  metadata: RuntimeAppearanceResponse,
  handlesById: ReadonlyMap<string, string>,
): ModelRepresentation {
  const rewrite = (locator: string) => {
    if (locator.startsWith('engine:')) return locator;
    const id = resolveResourceId(locator);
    const handle = handlesById.get(id);
    if (!handle) throw Error(`Runtime appearance reference ${id} has no mounted exact resource`);
    return handle;
  };
  const base = metadata.representation.base
    ? rewrite(metadata.representation.base)
    : undefined;
  const parts = metadata.representation.parts?.map((part) => ({
    ...part,
    mesh: rewrite(part.mesh),
  }));
  const rewritten = validateModelRepresentation(
    {
      ...metadata.representation,
      ...(base ? { base } : {}),
      ...(metadata.representation.regionSet ? { regionSet: rewrite(metadata.representation.regionSet) } : {}),
      ...(metadata.representation.rigCalibration
        ? { rigCalibration: rewrite(metadata.representation.rigCalibration) }
        : {}),
      ...(metadata.representation.animationProfile
        ? { animationProfile: rewrite(metadata.representation.animationProfile) }
        : {}),
      ...(parts ? { parts } : {}),
    },
    'hydrated runtime appearance',
  );
  if (!rewritten) throw Error('Hydrated runtime appearance representation cannot be null');
  return rewritten;
}
