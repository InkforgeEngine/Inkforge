import { parse } from 'yaml';
import { parseModel } from '../vendor/yam';
import { hasAuthoritativeAiFields } from '../engine/ai/definitions';
import { libraryRevisionGuard, parseLibrary, rememberLibraries, type GameLibrary } from '../engine/gameplay/library';
import { readMaterials, type Region, type Surface } from '../engine/materials';
import { syncAllPrefabInstances } from '../engine/prefab';
import type { Prefab } from '../engine/scene';
import type { Zone } from '../engine/world';
import type { RuntimeEnvironmentResponse } from '../../Server/packages/shared/content';
import { reference, type Descriptor, type Ref, type ResourceId } from './catalog';
import {
  bindRuntimeDescriptors,
  materializeRepresentation,
  readRepresentations,
  representationResolver,
  resolveRuntimeHandle,
  rewriteNodeReferences,
  rewritePrefabReferences,
  rewriteRpgRepresentations,
  runtimeRefKey,
  type RuntimeBindings,
} from './environmentHydration';
import { hashZoneScripts, validatePrefab } from './project';
import { parseRpgPayload } from './authoringSchemas';
import type { Resources, Resolved } from './resolver';

type ClientManifest = RuntimeEnvironmentResponse['manifest'];

async function textureDataUrl(data: Blob): Promise<string> {
  const bytes = new Uint8Array(await data.arrayBuffer());
  const type =
    bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
      ? 'png'
      : bytes[0] === 255 && bytes[1] === 216
        ? 'jpeg'
        : String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
          ? 'webp'
          : '';
  if (!type) throw Error('Expected PNG, JPEG or WebP texture');
  if (typeof createImageBitmap === 'function') {
    const image = await createImageBitmap(data);
    image.close();
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `data:image/${type};base64,${btoa(binary)}`;
}

async function decodeTexture({ data }: Resolved): Promise<string> {
  return textureDataUrl(data);
}

function rewriteMaterialTexture(
  value: string | undefined,
  resolveTexture: (id: string) => string | undefined,
): string | undefined {
  if (!value) return value;
  const hash = value.indexOf('#');
  const base = hash >= 0 ? value.slice(0, hash) : value;
  const suffix = hash >= 0 ? value.slice(hash) : '';
  return (resolveTexture(base) ?? base) + suffix;
}

function rewriteSurfaceTextures(surface: Surface, resolveTexture: (id: string) => string | undefined) {
  if (surface.id) surface.id = resolveTexture(surface.id) ?? surface.id;
  for (const region of [...Object.values(surface.faces), ...(surface.variants ?? [])]) {
    if (!region) continue;
    region.texture = rewriteMaterialTexture(region.texture, resolveTexture) ?? region.texture;
    region.normalTexture = rewriteMaterialTexture(region.normalTexture, resolveTexture);
    region.emissiveTexture = rewriteMaterialTexture(region.emissiveTexture, resolveTexture);
    region.heightTexture = rewriteMaterialTexture(region.heightTexture, resolveTexture);
  }
}

/**
 * Hydrate an authored client environment document into runtime definitions.
 * Resource-backed models stay references (mapped to deterministic exact runtime
 * handles); materials/scripts/prefabs are parsed into the existing runtime Zone
 * structures without writing anything back to the authored document.
 */
export async function hydrateClientEnvironment(
  zone: Zone,
  manifest: ClientManifest,
  resources: Resources,
): Promise<{ zone: Zone; bindings: RuntimeBindings }> {
  if (manifest.worldId && manifest.client.some((entry) => entry.audience !== 'client')) {
    throw Error('Client environment manifest contains a server-private resource');
  }
  if (zone.ai !== undefined) throw Error('AI definitions in client environment');

  const bindings = await bindRuntimeDescriptors(
    resources,
    manifest.client,
    manifest.clientProjections ?? [],
  );
  const localAssetIds = new Set(Object.keys(zone.assets));
  const localScriptIds = new Set(Object.keys(zone.scripts));
  const localMaterialIds = new Set([
    ...zone.library.surfaces.map((surface) => surface.id),
    ...Object.keys(zone.library.images),
  ]);
  const checkLibrary = libraryRevisionGuard();
  const localPrefabIds = new Set(Object.keys(zone.prefabs));
  const hydratedScripts = new Set<string>();
  const hydratedMaterials = new Set<string>();
  const libraries: GameLibrary[] = [];
  const representationValues = await readRepresentations(bindings.descriptorsByRef, (descriptor) =>
    resources.read(reference(descriptor)),
  );
  const resolveRepresentation = representationResolver(
    bindings.descriptorsByRef,
    representationValues,
    (descriptor) => {
      const ref = reference({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      });
      return bindings.handlesByRef.get(runtimeRefKey(ref)) ?? descriptor.id;
    },
  );

  const rawHandle = (id: string) => {
    for (const handle of bindings.handlesByRef.values()) if (handle === id) return id;
    return undefined;
  };

  async function ensureScript(descriptor: Descriptor): Promise<string> {
    const ref = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const handle = bindings.handlesByRef.get(runtimeRefKey(ref));
    if (!handle) throw Error(`Client script ${descriptor.id} is not in the environment`);
    if (hydratedScripts.has(handle)) return handle;
    hydratedScripts.add(handle);
    const source = await (await resources.read(ref)).text();
    zone.scripts[handle] = {
      source,
      defaults: {},
      profile: 'restricted',
      audience: descriptor.audience,
    };
    return handle;
  }

  async function ensureMaterial(descriptor: Descriptor): Promise<string> {
    const ref = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const handle = bindings.handlesByRef.get(runtimeRefKey(ref)) ?? descriptor.id;
    if (hydratedMaterials.has(handle)) return handle;
    hydratedMaterials.add(handle);
    const text = await (await resources.read(ref)).text();
    const values = readMaterials(text);
    if (values.length !== 1) throw Error(`Expected one material in ${descriptor.id}`);
    const textureHandles = new Map<string, string>();
    for (const dependency of descriptor.dependencies) {
      if (dependency.id.startsWith('engine:')) continue;
      const dep = reference(dependency);
      const depDescriptor = bindings.descriptorsByRef.get(runtimeRefKey(dep));
      if (!depDescriptor || depDescriptor.kind !== 'texture') continue;
      const textureHandle = bindings.handlesByRef.get(runtimeRefKey(dep));
      if (!textureHandle) continue;
      textureHandles.set(dep.id, textureHandle);
      if (!zone.library.images[textureHandle]) {
        zone.library.images[textureHandle] = await resources.decode(dep, decodeTexture);
      }
    }
    const surface = values[0]!;
    const resolveTexture = (id: string) => textureHandles.get(id);
    rewriteSurfaceTextures(surface, resolveTexture);
    surface.id = handle;
    const existing = zone.library.surfaces.findIndex((entry) => entry.id === handle);
    if (existing >= 0) zone.library.surfaces[existing] = surface;
    else zone.library.surfaces.push(surface);
    return handle;
  }

  function rewriteReference(
    id: string,
    field: string,
    exactDependencies?: readonly Ref[],
  ): string {
    const already = rawHandle(id);
    if (already) return already;
    const local =
      field === 'script'
        ? localScriptIds
        : field === 'material'
          ? localMaterialIds
          : localAssetIds;
    const handle = resolveRuntimeHandle(bindings, id, exactDependencies, local);
    if (handle) return handle;
    if (/^[a-z][a-z0-9.-]*:/i.test(id) && !id.startsWith('engine:')) {
      if (Object.hasOwn(zone.scripts, id) && field === 'script') return id;
      throw Error(`Environment reference ${id} (${field}) is not in the client-visible manifest`);
    }
    return id;
  }

  for (const descriptor of manifest.client) {
    if (descriptor.kind === 'library') {
      const ref = reference({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      });
      const parsed = parseLibrary(await (await resources.read(ref)).text());
      const lib: GameLibrary = structuredClone(parsed);
      if (lib.ai !== undefined) throw Error('AI definitions in client library');
      lib.rpg = rewriteRpgRepresentations(
        lib.rpg,
        (id, field) => rewriteReference(id, field, descriptor.dependencies),
        resolveRepresentation,
      );
      for (const [id, prefab] of Object.entries(lib.prefabs ?? {})) {
        lib.prefabs![id] = rewritePrefabReferences(prefab, { dependencies: descriptor.dependencies }, rewriteReference);
      }
      const source = manifest.clientProjections?.find(pair => runtimeRefKey(pair.target) === runtimeRefKey(ref))?.source;
      checkLibrary(source?.id ?? descriptor.id, lib);
      libraries.push(lib);
    } else if (descriptor.kind === 'script') {
      if (descriptor.audience !== 'client') throw Error('Private script in client environment');
      await ensureScript(descriptor);
    } else if (descriptor.kind === 'material') {
      // Materials are loaded lazily when a hydrated prefab/entity references one.
      if (descriptor.audience !== 'client') throw Error('Private material in client environment');
    } else if (descriptor.kind === 'ai') {
      throw Error('AI definitions in client environment');
    } else if (descriptor.kind === 'rpg') {
      const raw = await (await resources.read({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      })).text();
      parseRpgPayload(raw, descriptor.id);
      libraries.push({
        version: 1,
        id: descriptor.id,
        rpg: rewriteRpgRepresentations(
          raw,
          (id, field) => rewriteReference(id, field, descriptor.dependencies),
          resolveRepresentation,
        ),
      });
    }
  }

  for (const descriptor of manifest.client) {
    if (descriptor.kind !== 'model') continue;
    if (
      descriptor.capabilities?.format === 'gltf' ||
      descriptor.capabilities?.format === 'glb'
    ) {
      continue;
    }
    const ref = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const handle = bindings.handlesByRef.get(runtimeRefKey(ref));
    if (!handle) throw Error(`Client Yam model ${descriptor.id} has no runtime handle`);
    const source = await (await resources.read(ref)).text();
    const asset = parseModel(source);
    const materialHandles = new Map<string, string>();
    for (const [brushId, specification] of asset.brushes) {
      const rewritten: string[] = [];
      for (const rawToken of specification.split('+')) {
        const token = rawToken.trim();
        if (!token) continue;
        const hash = token.indexOf('#');
        const base = hash >= 0 ? token.slice(0, hash) : token;
        const suffix = hash >= 0 ? token.slice(hash) : '';
        let materialHandle = materialHandles.get(base);
        if (!materialHandle) {
          const pinned = descriptor.dependencies.find((dependency) => dependency.id === base);
          let materialDescriptor = pinned
            ? bindings.descriptorsByRef.get(runtimeRefKey(reference(pinned)))
            : undefined;
          if (!materialDescriptor) {
            const refs = bindings.refsById.get(base);
            if (refs?.length === 1) {
              materialDescriptor = bindings.descriptorsByRef.get(runtimeRefKey(refs[0]!));
            }
          }
          if (materialDescriptor?.kind === 'material') {
            materialHandle = await ensureMaterial(materialDescriptor);
            materialHandles.set(base, materialHandle);
          }
        }
        rewritten.push(materialHandle ? materialHandle + suffix : token);
      }
      asset.brushes.set(brushId, rewritten.join('+'));
    }
    zone.assets[handle] = { kind: 'yam', source, runtime: asset };
  }

  const resourcePrefabById = new Map<string, Descriptor[]>();
  for (const descriptor of manifest.client) {
    if (descriptor.kind !== 'prefab') continue;
    const ref = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const handle = bindings.handlesByRef.get(runtimeRefKey(ref));
    if (!handle) throw Error(`Client prefab ${descriptor.id} has no runtime handle`);
    const raw = await (await resources.read(ref)).text();
    const parsed = (raw.trim().startsWith('{') ? JSON.parse(raw) : parse(raw, { maxAliasCount: 30 })) as Prefab;
    validatePrefab(parsed);
    const prefab = rewritePrefabReferences(parsed, { dependencies: descriptor.dependencies }, rewriteReference);
    for (const node of prefab.nodes) {
      if (hasAuthoritativeAiFields(node)) throw Error(`AI fields in client prefab ${descriptor.id}`);
      materializeRepresentation(node, resolveRepresentation);
    }
    zone.prefabs[handle] = prefab;
    const list = resourcePrefabById.get(descriptor.id) ?? [];
    list.push(descriptor);
    resourcePrefabById.set(descriptor.id, list);
  }
  for (const [sourceId, targets] of bindings.projectionBySourceId) {
    const targetDescriptors = targets
      .map((handle) =>
        [...bindings.descriptorsByRef.values()].find(
          (entry) => bindings.handlesByRef.get(runtimeRefKey(entry)) === handle,
        ),
      )
      .filter((descriptor): descriptor is Descriptor => descriptor?.kind === 'prefab');
    if (!targetDescriptors.length) continue;
    const list = resourcePrefabById.get(sourceId) ?? [];
    list.push(...targetDescriptors);
    resourcePrefabById.set(sourceId, list);
  }
  const prefabDependenciesFor = (prefabId: string | undefined) => {
    if (!prefabId) return undefined;
    const list = resourcePrefabById.get(prefabId);
    if (!list?.length) return undefined;
    if (new Set(list.map((entry) => `${entry.id}@${entry.revision}`)).size > 1) {
      throw Error(`Ambiguous prefab revision for ${prefabId}`);
    }
    return list[0]!.dependencies;
  };

  // Hydrate local authored prefabs with the same exact resource resolution.
  const resourcePrefabHandles = new Set(bindings.handlesByRef.values());
  for (const [id, prefab] of Object.entries(zone.prefabs)) {
    if (resourcePrefabHandles.has(id)) continue;
    const rewritten = rewritePrefabReferences(prefab, undefined, rewriteReference);
    for (const node of rewritten.nodes) materializeRepresentation(node, resolveRepresentation);
    zone.prefabs[id] = rewritten;
  }

  // Material/script references need their hydrated runtime definitions before
  // entities are synced from prefabs.
  for (const prefab of Object.values(zone.prefabs)) {
    for (const node of prefab.nodes) {
      for (const attachment of node.scripts) {
        const descriptor = bindingDescriptor(bindings, attachment.script, 'script');
        if (descriptor) attachment.script = await ensureScript(descriptor);
      }
      if (node.solid?.material) {
        const materialDescriptor = bindingDescriptor(bindings, node.solid.material, 'material');
        if (materialDescriptor) node.solid.material = await ensureMaterial(materialDescriptor);
      }
    }
  }

  zone.entities = zone.entities.map((entity) => {
    if (entity.prefabRef) {
      const key = runtimeRefKey(entity.prefabRef);
      const target = manifest.clientProjections?.find(pair => runtimeRefKey(pair.source) === key)?.target ?? entity.prefabRef;
      const descriptor = bindings.descriptorsByRef.get(runtimeRefKey(target));
      const handle = bindings.handlesByRef.get(runtimeRefKey(target));
      if (!handle || descriptor?.kind !== 'prefab') throw Error('Missing exact prefab ' + key);
      const next = rewriteNodeReferences(entity, descriptor, rewriteReference);
      next.prefab = handle;
      delete next.prefabRef;
      return next;
    }
    const dependencies = prefabDependenciesFor(entity.prefab);
    return rewriteNodeReferences(
      entity,
      dependencies ? { dependencies } : undefined,
      rewriteReference,
    );
  });
  const prefabMap = new Map<string, string[]>();
  for (const descriptor of manifest.client) {
    if (descriptor.kind !== 'prefab') continue;
    const ref = reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
    const handle = bindings.handlesByRef.get(runtimeRefKey(ref));
    if (!handle) continue;
    const list = prefabMap.get(descriptor.id) ?? [];
    list.push(handle);
    prefabMap.set(descriptor.id, list);
  }
  for (const [sourceId, targets] of bindings.projectionBySourceId) {
    const prefabTargets = targets.filter((handle) => {
      const descriptor = [...bindings.descriptorsByRef.values()].find(
        (entry) => bindings.handlesByRef.get(runtimeRefKey(entry)) === handle,
      );
      return descriptor?.kind === 'prefab';
    });
    if (prefabTargets.length) prefabMap.set(sourceId, [...new Set(prefabTargets)]);
  }
  for (const entity of zone.entities) {
    if (!entity.prefab || localPrefabIds.has(entity.prefab) || Object.hasOwn(zone.prefabs, entity.prefab)) {
      continue;
    }
    const handles = prefabMap.get(entity.prefab);
    if (!handles?.length) continue;
    if (handles.length > 1) {
      throw Error(`Ambiguous prefab revision for ${entity.prefab}`);
    }
    entity.prefab = handles[0]!;
  }

  // Reference-loaded scripts/materials for direct entities and local prefabs.
  for (const entity of zone.entities) {
    for (const attachment of entity.scripts) {
      const descriptor = bindingDescriptor(bindings, attachment.script, 'script');
      if (descriptor) attachment.script = await ensureScript(descriptor);
    }
    if (entity.solid?.material) {
      const descriptor = bindingDescriptor(bindings, entity.solid.material, 'material');
      if (descriptor) entity.solid.material = await ensureMaterial(descriptor);
    }
  }

  if (libraries.length) rememberLibraries(zone, libraries);
  if (
    zone.entities.some(hasAuthoritativeAiFields) ||
    Object.values(zone.prefabs).some((prefab) => prefab.nodes.some(hasAuthoritativeAiFields))
  ) {
    throw Error('AI entity data in client environment');
  }
  const synced = syncAllPrefabInstances(zone);
  if (synced.changed) zone.entities = synced.entities;
  for (const entity of zone.entities) materializeRepresentation(entity, resolveRepresentation);
  await hashZoneScripts(zone);
  return { zone, bindings };
}

function bindingDescriptor(
  bindings: RuntimeBindings,
  id: string,
  kind: Descriptor['kind'],
): Descriptor | undefined {
  for (const [key, handle] of bindings.handlesByRef) {
    if (handle === id) {
      const descriptor = bindings.descriptorsByRef.get(key);
      if (descriptor?.kind === kind) return descriptor;
    }
  }
  const refs = bindings.refsById.get(id);
  if (refs?.length === 1) {
    const descriptor = bindings.descriptorsByRef.get(runtimeRefKey(refs[0]!));
    if (descriptor?.kind === kind) return descriptor;
  }
  return undefined;
}
