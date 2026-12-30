import { parse } from 'yaml';
import { parseModel } from '../vendor/yam';
import { hasAuthoritativeAiFields, stripAuthoritativeAiFields, validateAiEntityFields } from '../engine/ai/definitions';
import { syncAllPrefabInstances } from '../engine/prefab';
import {
  validateModelRepresentation,
  validateModelRegionSet,
  type ModelRepresentation,
  type ModelRegionSet,
} from '../engine/representation';
import { readMaterials, rectangle, type Surface } from '../engine/materials';
import { SceneData, type Prefab, type Script } from '../engine/scene';
import {
  decode,
  encode,
  type Zone,
  type Asset,
  type LocalRigCalibration,
  type LocalAnimationProfile,
  type LocalModelRegions,
  type LocalRepresentation,
  type LocalUiResource,
} from '../engine/world';
import { extractUiDocumentDependencies } from '../ui/declarative/compiler';
import {
  validateRigCalibration,
  type RigCalibration,
} from '../engine/animation/calibration';
import {
  validateAnimationProfile,
  type AnimationProfile,
} from '../engine/animation/profile';
import {
  librariesFor,
  loadLibraryRefs,
  parseLibrary,
  rememberLibraries,
  resolvePackLibrary,
  type GameLibrary,
} from '../engine/gameplay/library';
import {
  collection,
  mergeResourceRestrictions,
  normalizeResourceRestrictions,
  resourceId,
  reference,
  sha256,
  validateCatalog,
  type Audience,
  type CollectionAccess,
  type Ref,
  type ResourceId,
  type Descriptor,
  type Kind,
  type ResourceRestrictionProvenance,
} from './catalog';
import { verifyDescriptorCapabilities } from './capabilities';
import { Resources, type Resolved } from './resolver';

const localRegions = new WeakMap<Resources, Map<string, LocalModelRegions>>();
const localRepresentations = new WeakMap<Resources, Map<string, LocalRepresentation>>();

/** Mount portable project region resources with their exact model dependency. */
export function mountLocalModelRegions(
  resources: Resources,
  records: readonly LocalModelRegions[],
  replaceExisting = false,
) {
  let known = localRegions.get(resources);
  if (!known) localRegions.set(resources, (known = new Map()));
  for (const raw of records) {
    const id = resourceId(raw.id);
    if (!/^project:model-regions\/[A-Za-z0-9_-]{1,128}$/.test(id)) throw Error('Invalid local model regions ID');
    if (known.has(id) && !replaceExisting) continue;
    const value = validateModelRegionSet(raw.value);
    const baseRef = reference(raw.baseRef);
    const base = resources.describe(baseRef);
    if (base.kind !== 'model' || resources.describe(value.base).id !== base.id) {
      throw Error('Model regions base does not match its dependency');
    }
    const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
    const descriptor: Descriptor = {
      id, revision: raw.revision, sha256: raw.sha256, size: blob.size,
      kind: 'model-regions', audience: 'client', dependencies: [baseRef],
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    };
    const catalogId = resourceId('project:region-sets/' + id.slice('project:model-regions/'.length));
    const owner = resources.catalogFor(baseRef);
    if (!owner) throw Error('Model regions base collection is unavailable');
    const source = collection({
      format: 1, id: catalogId, revision: raw.revision,
      requires: [reference({ id: owner.id, revision: owner.revision })],
      resources: [descriptor],
    }, async () => blob);
    if (resources.catalog(catalogId)) resources.replace(source);
    else resources.mount(source);
    known.set(id, {
      id, revision: raw.revision, sha256: raw.sha256, baseRef, value,
      ...(raw.baseCatalog ? { baseCatalog: reference(raw.baseCatalog) } : {}),
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    });
  }
}

export function localModelRegionSnapshot(resources: Resources): LocalModelRegions[] {
  return [...(localRegions.get(resources)?.values() ?? [])];
}

export function removeLocalModelRegions(resources: Resources, id: string) {
  resources.unmount(resourceId('project:region-sets/' + id.slice('project:model-regions/'.length)));
  localRegions.get(resources)?.delete(id);
}

const localRigCalibrations = new WeakMap<Resources, Map<string, LocalRigCalibration>>();
const localAnimationProfiles = new WeakMap<Resources, Map<string, LocalAnimationProfile>>();
const localUiResources = new WeakMap<Resources, Map<string, LocalUiResource>>();

/** Mount portable local declarative UI resources with exact dependency pins. */
export function mountLocalUiResources(
  resources: Resources,
  records: readonly LocalUiResource[],
  replaceExisting = false,
) {
  let known = localUiResources.get(resources);
  if (!known) localUiResources.set(resources, (known = new Map()));
  for (const raw of records) {
    const id = resourceId(raw.id);
    if (!/^project:ui\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local UI resource ID');
    }
    if (known.has(id) && !replaceExisting) continue;
    extractUiDocumentDependencies(raw.value, id);
    const dependencies = raw.dependencies.map(reference);
    const requires = new Map<string, Ref>();
    for (const dep of dependencies) {
      const target = resources.describe(dep);
      const owner = resources.catalogFor(target);
      if (!owner) throw Error(`UI dependency collection unavailable for ${dep.id}`);
      requires.set(owner.id, reference({ id: owner.id, revision: owner.revision }));
    }
    const blob = new Blob([raw.value], { type: 'text/yaml' });
    const descriptor: Descriptor = {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      size: blob.size,
      kind: 'ui',
      audience: 'client',
      dependencies,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    };
    const catalogId = resourceId('project:ui-catalog/' + id.slice('project:ui/'.length));
    const source = collection(
      {
        format: 1,
        id: catalogId,
        revision: raw.revision,
        requires: [...requires.values()],
        resources: [descriptor],
      },
      async () => blob,
    );
    if (resources.catalog(catalogId)) resources.replace(source);
    else resources.mount(source);
    known.set(id, {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      title: raw.title,
      dependencies,
      value: raw.value,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    });
  }
}

export function localUiResourceSnapshot(resources: Resources): LocalUiResource[] {
  return [...(localUiResources.get(resources)?.values() ?? [])];
}

export function removeLocalUiResource(resources: Resources, id: string) {
  resources.unmount(resourceId('project:ui-catalog/' + id.slice('project:ui/'.length)));
  localUiResources.get(resources)?.delete(id);
}

/** Mount portable local rig-calibration resources reusable across characters and profiles. */
export function mountLocalRigCalibrations(
  resources: Resources,
  records: readonly LocalRigCalibration[],
  replaceExisting = false,
) {
  let known = localRigCalibrations.get(resources);
  if (!known) localRigCalibrations.set(resources, (known = new Map()));
  for (const raw of records) {
    const id = resourceId(raw.id);
    if (!/^project:rig-calibrations\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local rig calibration ID');
    }
    if (known.has(id) && !replaceExisting) continue;
    const value = validateRigCalibration(raw.value, id);
    const dependencies = raw.dependencies.map(reference);
    const requires = new Map<string, Ref>();
    for (const dep of dependencies) {
      const target = resources.describe(dep);
      const owner = resources.catalogFor(target);
      if (!owner) throw Error(`Rig calibration dependency collection unavailable for ${dep.id}`);
      requires.set(owner.id, reference({ id: owner.id, revision: owner.revision }));
    }
    const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
    const descriptor: Descriptor = {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      size: blob.size,
      kind: 'rig-calibration',
      audience: 'client',
      dependencies,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    };
    const catalogId = resourceId('project:rig-cals/' + id.slice('project:rig-calibrations/'.length));
    const source = collection(
      {
        format: 1,
        id: catalogId,
        revision: raw.revision,
        requires: [...requires.values()],
        resources: [descriptor],
      },
      async () => blob,
    );
    if (resources.catalog(catalogId)) resources.replace(source);
    else resources.mount(source);
    known.set(id, {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      title: raw.title,
      dependencies,
      value,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    });
  }
}

export function localRigCalibrationSnapshot(resources: Resources): LocalRigCalibration[] {
  return [...(localRigCalibrations.get(resources)?.values() ?? [])];
}

export function removeLocalRigCalibration(resources: Resources, id: string) {
  resources.unmount(resourceId('project:rig-cals/' + id.slice('project:rig-calibrations/'.length)));
  localRigCalibrations.get(resources)?.delete(id);
}

/** Mount portable local animation-profile resources with exact bank dependency pins. */
export function mountLocalAnimationProfiles(
  resources: Resources,
  records: readonly LocalAnimationProfile[],
  replaceExisting = false,
) {
  let known = localAnimationProfiles.get(resources);
  if (!known) localAnimationProfiles.set(resources, (known = new Map()));
  for (const raw of records) {
    const id = resourceId(raw.id);
    if (!/^project:animation-profiles\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local animation profile ID');
    }
    if (known.has(id) && !replaceExisting) continue;
    const value = validateAnimationProfile(raw.value, id);
    const dependencies = raw.dependencies.map(reference);
    const requires = new Map<string, Ref>();
    for (const dep of dependencies) {
      const target = resources.describe(dep);
      const owner = resources.catalogFor(target);
      if (!owner) throw Error(`Animation profile dependency collection unavailable for ${dep.id}`);
      requires.set(owner.id, reference({ id: owner.id, revision: owner.revision }));
    }
    const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
    const descriptor: Descriptor = {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      size: blob.size,
      kind: 'animation-profile',
      audience: 'client',
      dependencies,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    };
    const catalogId = resourceId('project:anim-profiles/' + id.slice('project:animation-profiles/'.length));
    const source = collection(
      {
        format: 1,
        id: catalogId,
        revision: raw.revision,
        requires: [...requires.values()],
        resources: [descriptor],
      },
      async () => blob,
    );
    if (resources.catalog(catalogId)) resources.replace(source);
    else resources.mount(source);
    known.set(id, {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      title: raw.title,
      dependencies,
      value,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    });
  }
}

export function localAnimationProfileSnapshot(resources: Resources): LocalAnimationProfile[] {
  return [...(localAnimationProfiles.get(resources)?.values() ?? [])];
}

export function removeLocalAnimationProfile(resources: Resources, id: string) {
  resources.unmount(resourceId('project:anim-profiles/' + id.slice('project:animation-profiles/'.length)));
  localAnimationProfiles.get(resources)?.delete(id);
}

/** Mount portable local representation resources with their exact dependency pins. */
export function mountLocalRepresentations(
  resources: Resources,
  records: readonly LocalRepresentation[],
  replaceExisting = false,
) {
  let known = localRepresentations.get(resources);
  if (!known) localRepresentations.set(resources, (known = new Map()));
  for (const raw of records) {
    const id = resourceId(raw.id);
    if (!/^project:representations\/[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw Error('Invalid local representation ID');
    }
    if (known.has(id) && !replaceExisting) continue;
    const value = validateModelRepresentation(raw.value);
    if (!value) throw Error('Local representation cannot be null');
    const dependencies = raw.dependencies.map(reference);
    if (dependencies.some((dep) => dep.id === id)) throw Error('Local representation cannot depend on itself');
    const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
    const descriptor: Descriptor = {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      size: blob.size,
      kind: 'representation',
      audience: 'client',
      dependencies,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    };
    const catalogId = resourceId('project:representation-sets/' + id.slice('project:representations/'.length));
    const requires = new Map<string, Ref>();
    for (const dependency of dependencies) {
      const owner = resources.catalogFor(dependency);
      if (!owner) throw Error(`Local representation dependency ${dependency.id} is not mounted`);
      requires.set(owner.id, reference({ id: owner.id, revision: owner.revision }));
    }
    const source = collection({
      format: 1,
      id: catalogId,
      revision: raw.revision,
      requires: [...requires.values()],
      resources: [descriptor],
    }, async () => blob);
    if (resources.catalog(catalogId)) resources.replace(source);
    else resources.mount(source);
    known.set(id, {
      id,
      revision: raw.revision,
      sha256: raw.sha256,
      title: raw.title,
      dependencies,
      value,
      ...(raw.restrictions?.length ? { restrictions: raw.restrictions } : {}),
      ...(raw.restrictionProvenance?.length
        ? { restrictionProvenance: raw.restrictionProvenance }
        : {}),
    });
  }
}

export function localRepresentationSnapshot(resources: Resources): LocalRepresentation[] {
  return [...(localRepresentations.get(resources)?.values() ?? [])];
}

export function localRepresentationValue(resources: Resources, id: string) {
  return localRepresentations.get(resources)?.get(id)?.value;
}

export function removeLocalRepresentation(resources: Resources, id: string) {
  resources.unmount(resourceId('project:representation-sets/' + id.slice('project:representations/'.length)));
  localRepresentations.get(resources)?.delete(id);
}

export const zoneId = (id: string) => resourceId('project:zones/' + id);
/** Both the editable store and bundled manifest address a zone by the same logical ID. */
export function projectZones(ids: string[], read: (id: string) => Promise<Blob>) {
  const index = new Map(ids.map((id) => [zoneId(id), id]));
  const resources: Descriptor[] = [...index.keys()].map((id) => ({
    id,
    revision: 'working',
    kind: 'zone',
    audience: 'client',
    dependencies: [],
  }));
  return collection(
    { format: 1, id: 'project:world', revision: 'working', requires: [], resources },
    (d) => read(index.get(d.id)!),
  );
}
export async function loadZone(resources: Resources, id: string) {
  const zone = await decode(await resources.read(zoneId(id)));
  if (zone.id !== id) throw Error('Unexpected zone ID ' + zone.id);
  if (zone.libraryRefs?.length) {
    const libs = await loadLibraryRefs([resources], zone.libraryRefs, (msg) => console.warn(msg));
    if (libs.length) rememberLibraries(zone, libs);
  }
  const synced = syncAllPrefabInstances(zone);
  if (synced.changed) zone.entities = synced.entities;
  return zone;
}
/**
 * Mount a `pack.yaml` served over HTTP (Vite dev or packaged Neutralino resources).
 * Resolves `scriptFiles` and `prefabFiles` inside any `library` resources in the pack.
 */
export async function projectPack(manifestUrl: string) {
  const baseUrl = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);
  const fetchBlob = async (rel: string): Promise<Blob> => {
    const clean = rel.replace(/^\/+/, '').replace(/\\/g, '/');
    if (
      !clean ||
      clean.length > 512 ||
      clean.includes('\0') ||
      clean.includes('?') ||
      clean.includes('#') ||
      clean.split('/').some((p) => !p || p === '..' || p === '.')
    ) {
      throw Error('Invalid pack member path: ' + rel);
    }
    const r = await fetch(baseUrl + clean);
    if (!r.ok) throw Error('Cannot load ' + baseUrl + clean);
    const declared = r.headers.get('content-length');
    if (declared !== null && Number(declared) > 32 * 1024 * 1024) {
      throw Error('Pack member too large: ' + clean);
    }
    const blob = await r.blob();
    if (blob.size > 32 * 1024 * 1024) throw Error('Pack member too large: ' + clean);
    return blob;
  };
  const fetchText = async (rel: string) => (await fetchBlob(rel)).text();
  const doc = parse(await (await fetch(manifestUrl)).text(), { maxAliasCount: 50 }) as {
    id: ResourceId;
    revision: string;
    requires?: Ref[];
    publisher?: string;
    title?: string;
    description?: string;
    access?: CollectionAccess;
    restrictions?: unknown;
    noExport?: unknown;
    'no-export'?: unknown;
    resources: (Omit<Descriptor, 'size' | 'sha256' | 'dependencies' | 'audience'> & {
      file: string;
      audience?: Audience;
      dependencies?: Ref[];
      noExport?: unknown;
      'no-export'?: unknown;
    })[];
  };
  if (!doc || !Array.isArray(doc.resources)) throw Error('Invalid pack.yaml: ' + manifestUrl);
  const packRestrictions =
    normalizeResourceRestrictions(
      doc.restrictions,
      doc.noExport ?? doc['no-export'],
      `pack ${doc.id} restrictions`,
    ) ?? [];
  const preloaded = new Map<ResourceId, Blob>();
  const descriptors: Descriptor[] = [];
  for (const entry of doc.resources) {
    const { file, ...item } = entry;
    const memberNoExport = item.noExport ?? item['no-export'];
    if (memberNoExport === false && packRestrictions.includes('export')) {
      throw Error(`Pack resource ${item.id} cannot override mandatory pack restriction export`);
    }
    const restrictions = mergeResourceRestrictions(
      packRestrictions,
      normalizeResourceRestrictions(
        item.restrictions,
        memberNoExport,
        `restrictions for ${item.id}`,
      ),
    );
    const restrictionProvenance: ResourceRestrictionProvenance[] | undefined = restrictions?.map(
      (restriction) => ({ restriction, authority: 'pack' as const, source: doc.id }),
    );
    const ref = reference(item);
    let data: Blob;
    if (item.kind === 'library') {
      const lib = parseLibrary(await fetchText(file));
      const relDir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
      const resolved = await resolvePackLibrary(lib, (sub) =>
        fetchText(relDir ? `${relDir}/${sub}` : sub),
      );
      data = new Blob([JSON.stringify(resolved)]);
      preloaded.set(ref.id, data);
    } else {
      data = await fetchBlob(file);
    }
    preloaded.set(ref.id, data);
    const capabilities = await verifyDescriptorCapabilities(
      { id: ref.id, kind: item.kind, capabilities: item.capabilities },
      data,
    );
    descriptors.push({
      ...ref,
      kind: item.kind,
      audience: item.audience ?? 'client',
      dependencies: item.dependencies ?? [],
      ...(capabilities ? { capabilities } : {}),
      ...(restrictions?.length ? { restrictions } : {}),
      ...(restrictionProvenance?.length ? { restrictionProvenance } : {}),
      size: data.size,
      sha256: await sha256(data),
    });
  }
  const catalog = validateCatalog({
    format: 1,
    id: doc.id,
    revision: doc.revision,
    requires: doc.requires ?? [],
    resources: descriptors,
    ...(doc.publisher !== undefined ? { publisher: doc.publisher } : {}),
    ...(doc.title !== undefined ? { title: doc.title } : {}),
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    ...(doc.access !== undefined ? { access: doc.access } : {}),
  });
  return collection(catalog, async (d) => preloaded.get(d.id)!);
}

/**
 * Strip authored references, server-private state and transition markers before
 * a client receives an environment document. Resource-backed definitions remain
 * references; the immutable environment manifest carries exact client closures.
 */
export function projectClientEnvironment(zone: Zone): Zone {
  return {
    ...zone,
    libraryRefs: undefined,
    resourceRefs: undefined,
    imports: undefined,
    entities: zone.entities.map((e) =>
      e.transfer
        ? {
            ...e,
            interactive: true,
            interactions: e.interactions?.length
              ? e.interactions
              : [{ id: 'travel', label: 'Travel' }],
          }
        : e.scripts.length || e.interactions?.length || e.npc
          ? { ...e, interactive: true }
          : e,
    ),
    metadata: zone.metadata.project === 'vale' ? { project: 'vale' } : {},
    transitions: {},
  };
}

/** Client-safe authored environment document (encoded). */
export function clientEnvironmentDocument(
  zone: Zone,
  clientResourceScripts?: ReadonlySet<string>,
) {
  return clientZone(projectClientEnvironment(zone), clientResourceScripts);
}

/** Export only the client projection. Full author saves are kept separately. */
export function clientZone(zone: Zone, clientResourceScripts?: ReadonlySet<string>) {
  for (const script of Object.values(zone.scripts))
    if (
      script.audience !== undefined &&
      script.audience !== 'client' &&
      script.audience !== 'server' &&
      script.audience !== 'shared'
    )
      throw Error('Unknown script audience');
  const scripts = Object.fromEntries(
    Object.entries(zone.scripts).filter(([, s]) => s.audience !== 'server'),
  );
  const scriptVisible = (id: string) =>
    Object.hasOwn(scripts, id) || clientResourceScripts?.has(id) === true;
  const filter = (nodes: Zone['entities']) =>
    nodes.map(({ transfer: _transfer, ...e }) => {
      const projected = {
        ...stripAuthoritativeAiFields(e),
        scripts: e.scripts.filter((a) => scriptVisible(a.script)),
      };
      if (projected.prefabOverrides) {
        const kept: typeof projected.prefabOverrides = [];
        for (const override of projected.prefabOverrides) {
          const root = override.path[0] ?? '';
          if (root === 'ai' || root === 'affordances' || root === 'affordanceProfile') continue;
          if (root === 'scripts') {
            if (
              override.path.length === 1 &&
              !override.remove &&
              Array.isArray(override.value)
            ) {
              const attachments = override.value.filter(
                (entry) =>
                  entry &&
                  typeof entry === 'object' &&
                  !Array.isArray(entry) &&
                  typeof (entry as { script?: unknown }).script === 'string' &&
                  scriptVisible((entry as { script: string }).script),
              );
              if (attachments.length) kept.push({ ...override, value: attachments });
            }
            continue;
          }
          kept.push(override);
        }
        if (kept.length) projected.prefabOverrides = kept;
        else delete projected.prefabOverrides;
      }
      return projected;
    });
  const prefabs = Object.fromEntries(
    Object.entries(zone.prefabs).map(([key, p]) => [key, { ...p, nodes: filter(p.nodes) }]),
  );
  const imports = Object.fromEntries(
    Object.entries(zone.imports ?? {}).filter(([key]) => zone.scripts[key]?.audience !== 'server'),
  );
  const transitions = Object.fromEntries(
    Object.entries(zone.transitions).map(([id, { marker: _marker, ...destination }]) => [
      id,
      destination,
    ]),
  );
  const { ai: _ai, ...clientBase } = zone;
  return encode({
    ...clientBase,
    scripts,
    entities: filter(zone.entities),
    prefabs,
    imports,
    transitions,
  });
}

function required(d: Descriptor, id: string, kind: Kind, resources: Resources) {
  const dep = d.dependencies.find((r) => r.id === id);
  if (!dep || resources.describe(dep).kind !== kind)
    throw Error(d.id + ' needs declared ' + kind + ' ' + id);
}
const zoneScriptDigests = new WeakMap<Zone, Readonly<Record<string, string>>>();

/** Compute and cache SHA-256 digests for all scripts in a zone and its attached libraries. */
export async function hashZoneScripts(zone: Zone): Promise<Readonly<Record<string, string>>> {
  const digests: Record<string, string> = {};
  for (const [id, script] of Object.entries(zone.scripts)) {
    digests[id] = await sha256(new Blob([script.source]));
  }
  for (const lib of librariesFor(zone) ?? []) {
    for (const [id, script] of Object.entries(lib.scripts ?? {})) {
      if (!(id in digests)) {
        digests[id] = await sha256(new Blob([script.source]));
      }
    }
  }
  const frozen = Object.freeze(digests);
  zoneScriptDigests.set(zone, frozen);
  return frozen;
}

/** Retrieve the in-memory SHA-256 script digests computed when a zone was loaded. */
export function getScriptDigests(zone: Zone): Readonly<Record<string, string>> {
  return zoneScriptDigests.get(zone) ?? {};
}

/** Published worlds strip private server scripts; client scripts run in the sandbox and are hashed on load. */
export async function loadPublishedZone(resources: Resources, ref: Ref | ResourceId) {
  const root = resources.describe(ref);
  if (root.kind !== 'zone' || !root.sha256 || root.audience !== 'client')
    throw Error('Expected a published client zone');
  const zone = await decode(await resources.read(root));
  for (const script of Object.values(zone.scripts)) {
    if (script.audience === 'server') throw Error('Private script in client zone');
  }
  const libraries: GameLibrary[] = [];
  for (const dep of root.dependencies) {
    const desc = resources.describe(dep);
    if (desc.kind === 'library') {
      if (desc.audience === 'server') throw Error('Private library in client zone');
      const lib = parseLibrary(await (await resources.read(dep)).text());
      for (const script of Object.values(lib.scripts ?? {})) {
        if (script.audience === 'server') throw Error('Private script in client library');
      }
      libraries.push(lib);
      continue;
    }
    Object.assign(zone, await importContent(zone, resources, dep));
  }
  if (zone.ai !== undefined) throw Error('AI definitions in client zone');
  if (
    zone.entities.some(hasAuthoritativeAiFields) ||
    Object.values(zone.prefabs).some((prefab) => prefab.nodes.some(hasAuthoritativeAiFields))
  ) {
    throw Error('AI entity data in client zone');
  }
  if (libraries.some((library) => library.ai !== undefined)) {
    throw Error('AI definitions in client library');
  }
  if (libraries.length) rememberLibraries(zone, libraries);
  const synced = syncAllPrefabInstances(zone);
  if (synced.changed) zone.entities = synced.entities;
  await hashZoneScripts(zone);
  return zone;
}
export function validatePrefab(prefab: Prefab) {
  if (
    typeof prefab?.name !== 'string' ||
    !prefab.name ||
    !Array.isArray(prefab.nodes) ||
    !prefab.nodes.length ||
    prefab.nodes.length > 1024
  )
    throw Error('Invalid prefab');
  const graph = new SceneData(prefab.nodes);
  if (prefab.nodes[0].parent || graph.children.get('')?.size !== 1)
    throw Error('Prefab needs one root first');
  for (const n of prefab.nodes) {
    if (
      typeof n.id !== 'string' ||
      (n.parent !== undefined && typeof n.parent !== 'string') ||
      typeof n.name !== 'string' ||
      typeof n.enabled !== 'boolean' ||
      !Array.isArray(n.scripts) ||
      !Array.isArray(n.wires) ||
      (n.mesh !== undefined && typeof n.mesh !== 'string') ||
      (n.clip !== undefined && typeof n.clip !== 'string') ||
      (n.light !== undefined && typeof n.light !== 'string') ||
      (n.spawn !== undefined && typeof n.spawn !== 'string') ||
      (n.active !== undefined && typeof n.active !== 'boolean') ||
      (n.tags !== undefined && (!Array.isArray(n.tags) || n.tags.some((t) => typeof t !== 'string'))) ||
      (n.npc !== undefined && typeof n.npc !== 'string') ||
      (n.faction !== undefined && (typeof n.faction !== 'string' || n.faction.length > 64)) ||
      (n.interactions !== undefined &&
        (!Array.isArray(n.interactions) ||
          n.interactions.length > 16 ||
          n.interactions.some(
            (a) =>
              !a ||
              typeof a !== 'object' ||
              typeof a.id !== 'string' ||
              !a.id ||
              a.id.length > 64 ||
              typeof a.label !== 'string' ||
              !a.label ||
              a.label.length > 64,
          ))) ||
      n.transfer ||
      n.build ||
      n.prefabRef ||
      n.prefab ||
      n.template ||
      n.prefabOverrides !== undefined
    )
      throw Error('Invalid template node');
    try {
      validateAiEntityFields(n, 'template node');
      if (n.representation !== undefined) {
        validateModelRepresentation(n.representation, 'template node representation');
      }
    } catch {
      throw Error('Invalid template node');
    }
    for (const r of [n.trigger, n.collider])
      if (r !== undefined && (!Number.isFinite(r) || r < 0)) throw Error('Invalid radius');
    for (const wire of n.wires)
      if (
        !graph.nodes.has(wire.target) ||
        typeof wire.method !== 'string' ||
        typeof wire.signal !== 'string'
      )
        throw Error('Invalid prefab wire');
    for (const a of n.scripts)
      if (
        typeof a.script !== 'string' ||
        Array.isArray(a.props) ||
        !a.props ||
        typeof a.props !== 'object' ||
        Object.values(a.props).some((v) => !['number', 'string', 'boolean'].includes(typeof v))
      )
        throw Error('Invalid script properties');
  }
}
async function texture(data: Blob) {
  const bytes = new Uint8Array(await data.arrayBuffer());
  const type =
    bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
      ? 'png'
      : bytes[0] === 255 && bytes[1] === 216
        ? 'jpeg'
        : String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
          ? 'webp'
          : '';
  if (!type) throw Error('Expected PNG, JPEG or WebP');
  if (typeof createImageBitmap === 'function') {
    const image = await createImageBitmap(data);
    image.close();
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return 'data:image/' + type + ';base64,' + btoa(binary);
}
type Definition =
  | { kind: 'model'; value: Asset }
  | { kind: 'prefab'; value: Prefab }
  | { kind: 'script'; value: Script }
  | { kind: 'material'; value: Surface }
  | { kind: 'texture'; value: string }
  | { kind: 'representation'; value: ModelRepresentation | null }
  | { kind: 'model-regions'; value: ModelRegionSet }
  | { kind: 'rig-calibration'; value: RigCalibration }
  | { kind: 'animation-profile'; value: AnimationProfile }
  | { kind: 'ui'; value: string };
async function definition({ descriptor: d, data }: Resolved): Promise<Definition> {
  if (d.kind === 'texture') return { kind: d.kind, value: await texture(data) };
  const source = await data.text();
  switch (d.kind) {
    case 'model':
      parseModel(source);
      return { kind: d.kind, value: { kind: 'yam', source } };
    case 'script':
      return {
        kind: d.kind,
        value: { source, defaults: {}, profile: 'restricted', audience: d.audience },
      };
    case 'material': {
      const values = readMaterials(source);
      if (values.length !== 1) throw Error('Expected one material per descriptor');
      return { kind: d.kind, value: { ...values[0], id: d.id } };
    }
    case 'prefab': {
      const value = parse(source, { maxAliasCount: 30 }) as Prefab;
      validatePrefab(value);
      return { kind: d.kind, value };
    }
    case 'representation':
      return {
        kind: d.kind,
        value: validateModelRepresentation(parse(source, { maxAliasCount: 30 }), d.id),
      };
    case 'model-regions':
      return {
        kind: d.kind,
        value: validateModelRegionSet(parse(source, { maxAliasCount: 30 })),
      };
    case 'rig-calibration':
      return {
        kind: d.kind,
        value: validateRigCalibration(parse(source, { maxAliasCount: 30 }), d.id),
      };
    case 'animation-profile':
      return {
        kind: d.kind,
        value: validateAnimationProfile(parse(source, { maxAliasCount: 30 }), d.id),
      };
    case 'ui':
      extractUiDocumentDependencies(source, d.id);
      return {
        kind: d.kind,
        value: source,
      };
    default:
      throw Error('A zone is not an asset');
  }
}
export type Content = Pick<Zone, 'assets' | 'prefabs' | 'scripts' | 'library' | 'imports'>;
export function content(z: Zone): Content {
  const { assets, prefabs, scripts, library, imports } = z;
  return { assets, prefabs, scripts, library, imports };
}
/** Copy only the selected closure into the editable document. No partial editor mutation on failure. */
export async function importContent(zone: Content, resources: Resources, root: Ref | ResourceId) {
  const rootDescriptor = resources.describe(root);
  if (rootDescriptor.id.startsWith('engine:')) {
    throw Error('Bundled engine content cannot be imported into authored content');
  }
  const result: Content = {
    assets: { ...zone.assets },
    scripts: { ...zone.scripts },
    prefabs: { ...zone.prefabs },
    imports: { ...zone.imports },
    library: {
      images: { ...zone.library.images },
      surfaces: zone.library.surfaces.slice(),
      ...(zone.library.palette ? { palette: structuredClone(zone.library.palette) } : {}),
    },
  };
  const dimensions = new Map<string, HTMLImageElement>();
  for (const d of resources.plan(root)) {
    if (d.id.startsWith('engine:')) {
      if (d.kind === 'zone') throw Error('Engine content cannot contain zones');
      // Engine content is globally mounted and stays by reference; authored
      // documents never copy or re-import its bundled bytes.
      continue;
    }
    if (d.audience !== 'client' || !d.sha256)
      throw Error('Only published client assets can be imported');
    const id = d.id,
      old = result.imports![id];
    if (d.kind === 'model' && (d.capabilities?.format === 'gltf' || d.capabilities?.format === 'glb')) {
      // glTF/GLB models are resource-backed content and stay referenced by ID.
      result.imports![id] = reference(d);
      continue;
    }
    if (old) {
      if (old.revision !== d.revision || old.sha256 !== d.sha256) throw Error('Revision conflict ' + id);
      continue;
    }
    if (
      [result.assets, result.scripts, result.library.images, result.prefabs].some((o) =>
        Object.hasOwn(o, id),
      ) ||
      result.library.surfaces.some((s) => s.id === id)
    )
      throw Error('Local resource collision ' + id);
    const item = await resources.decode(d, definition);
    switch (item.kind) {
      case 'texture':
        result.library.images[id] = item.value;
        break;
      case 'material': {
        const m = item.value;
        for (const r of [...Object.values(m.faces), ...(m.variants ?? [])]) {
          for (const texture of [r.texture, r.normalTexture, r.emissiveTexture, r.heightTexture])
            if (texture !== undefined) required(d, texture, 'texture', resources);
          if (typeof Image !== 'undefined') {
            let image = dimensions.get(r.texture);
            if (!image) {
              image = new Image();
              image.src = result.library.images[r.texture];
              await image.decode();
              dimensions.set(r.texture, image);
            }
            rectangle(r, image.naturalWidth, image.naturalHeight);
            rectangle(r, image.naturalWidth, image.naturalHeight, true);
          }
        }
        if (result.library.surfaces.length >= 65535) throw Error('Surface palette full');
        result.library.surfaces.push(m);
        break;
      }
      case 'model': {
        for (const spec of parseModel(item.value.source).brushes.values())
          for (const brush of spec.split('+'))
            if (brush.includes(':')) required(d, brush, 'material', resources);
        result.assets[id] = item.value;
        break;
      }
      case 'script':
        result.scripts[id] = item.value;
        break;
      case 'prefab': {
        for (const node of item.value.nodes) {
          if (hasAuthoritativeAiFields(node)) throw Error('AI fields in client prefab ' + id);
          if (node.mesh) required(d, node.mesh, 'model', resources);
          for (const a of node.scripts) required(d, a.script, 'script', resources);
        }
        result.prefabs[id] = item.value;
        break;
      }
      case 'representation':
      case 'model-regions':
      case 'rig-calibration':
      case 'animation-profile':
      case 'ui':
        if (!item.value) throw Error('Invalid ' + item.kind + ' resource ' + id);
        break;
    }
    result.imports![id] = reference(d);
  }
  return result;
}
