import { parse as parseYaml } from 'yaml';
import { exactPrefabs } from '../engine/prefab';
import type { Zone } from '../engine/world';
import {
  applyLibraries,
  clearResourceLibraries,
  librariesFor,
  parseLibrary,
  libraryRevisionGuard,
  rememberResourceLibraries,
  type GameLibrary,
} from '../engine/gameplay/library';
import type { Region, Surface } from '../engine/materials';
import type { Prefab } from '../engine/scene';
import type { ModelRepresentation } from '../engine/representation';
import {
  parseModel,
} from '../vendor/yam';
import {
  parseAiPayload,
  parseMaterialPayload,
  parseRpgPayload,
  rpgResourceReferences,
} from './authoringSchemas';
import {
  materializeRepresentation,
  readRepresentations,
  representationResolver,
  rewriteNodeReferences,
  rewriteOverrideValue,
  rewritePrefabReferences,
  rewriteRepresentation,
  rewriteRpgRepresentations,
  type ResolveRepresentation,
} from './environmentHydration';
import { validatePrefab } from './project';
import { runtimeResourceHandle } from './runtimeRefs';
import type { GatewayContentError, GatewayContentSession } from './gatewayContent';
import type { Resources } from './resolver';
import type { Descriptor, Ref } from './catalog';

export type HydratedAuthoringResources = {
  descriptors: Map<string, Descriptor>;
  descriptorsByLogical: Map<string, Descriptor[]>;
  refsById: Map<string, Ref[]>;
  handlesByRef: Map<string, string>;
  refsByHandle: Map<string, Ref>;
  /** Runtime-facing libraries with conflicting revisions rewritten to exact handles. */
  renderLibraries: GameLibrary[];
  /** Resolve an exact client representation resource to runtime-facing locators. */
  resolveRepresentation?: ResolveRepresentation;
};

function refKey(ref: Pick<Ref, 'id' | 'revision'>) {
  return `${ref.id}@${ref.revision}`;
}

async function blobDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const type =
    bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
      ? 'png'
      : bytes[0] === 255 && bytes[1] === 216
        ? 'jpeg'
        : String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
          ? 'webp'
          : '';
  if (!type) throw Error('Expected PNG, JPEG or WebP texture');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `data:image/${type};base64,${btoa(binary)}`;
}

function rewriteTextureToken(
  value: string | undefined,
  rewrite: (id: string) => string | undefined,
): string | undefined {
  if (!value) return value;
  const hash = value.indexOf('#');
  const base = hash >= 0 ? value.slice(0, hash) : value;
  const suffix = hash >= 0 ? value.slice(hash) : '';
  return (rewrite(base) ?? base) + suffix;
}

function rewriteSurfaceTextures(surface: Surface, rewrite: (id: string) => string | undefined) {
  for (const region of [...Object.values(surface.faces), ...(surface.variants ?? [])] as (Region | undefined)[]) {
    if (!region) continue;
    region.texture = rewriteTextureToken(region.texture, rewrite) ?? region.texture;
    region.normalTexture = rewriteTextureToken(region.normalTexture, rewrite);
    region.emissiveTexture = rewriteTextureToken(region.emissiveTexture, rewrite);
    region.heightTexture = rewriteTextureToken(region.heightTexture, rewrite);
  }
}

function nonEmptyLibrary(library: GameLibrary) {
  return Boolean(
    library.rpg.trim() ||
      library.ai ||
      library.scripts ||
      library.prefabs ||
      library.assets ||
      library.materials?.surfaces?.length ||
      Object.keys(library.materials?.images ?? {}).length ||
      library.dialogue ||
      library.narrative ||
      library.encounters ||
      library.factions,
  );
}

/**
 * Hydrate exact gateway resource references for Studio authoring.
 *
 * The authored environment keeps logical IDs; transient render/preview
 * libraries carry runtime handles for exact revisions. Bare logical IDs stay
 * available while a logical resource appears only once in the closure; when
 * several revisions coexist, definitions that own exact dependencies (prefabs,
 * materials, Yam models) are rewritten through those dependencies and any
 * unresolved bare reference becomes an explicit ambiguity error.
 */
export async function hydrateAuthoringResources(
  zone: Zone,
  resources: Resources,
  gateway: GatewayContentSession | undefined,
  pocket?: string,
): Promise<HydratedAuthoringResources> {
  resources.clearPreferredExact();
  const refs = zone.resourceRefs ?? [];
  const effectiveRefs: Ref[] = [...refs];
  if (gateway && zone.libraryRefs?.length) {
    const catalogResources = gateway.catalog?.resources ?? [];
    const clientRef = (id: string): Ref | undefined => {
      const match = catalogResources.find((entry) => entry.id === id);
      return match
        ? {
            id: match.id,
            revision: match.revision,
            ...(match.sha256 ? { sha256: match.sha256 } : {}),
          }
        : undefined;
    };
    for (const libId of zone.libraryRefs) {
      if (effectiveRefs.some((entry) => entry.id === libId)) continue;
      const direct = clientRef(libId);
      if (direct) {
        effectiveRefs.push(direct);
        continue;
      }
      // Server-audience libraries are excluded from /content/catalog. Authorized
      // creators hydrate the authoritative library; client-only editors fall back
      // to its published client projection when access is denied or missing.
      let resolved: Ref | undefined;
      if (typeof gateway.detail === 'function') {
        try {
          const detail = await gateway.detail(libId);
          const published = detail.publishedRevision
            ? detail.revisions.find(
                (entry) => entry.revision === detail.publishedRevision && entry.state === 'published',
              )
            : undefined;
          if (published) {
            resolved = {
              id: published.id,
              revision: published.revision,
              ...(published.sha256 ? { sha256: published.sha256 } : {}),
            };
          }
        } catch (error) {
          const status = (error as GatewayContentError)?.status;
          if (status !== 403 && status !== 404) throw error;
        }
      }
      const fallback = resolved ?? clientRef(`${libId}.client`);
      if (fallback && !effectiveRefs.some((entry) => entry.id === fallback.id)) {
        effectiveRefs.push(fallback);
      }
    }
  }
  const empty = (): HydratedAuthoringResources => ({
    descriptors: new Map(),
    descriptorsByLogical: new Map(),
    refsById: new Map(),
    handlesByRef: new Map(),
    refsByHandle: new Map(),
    renderLibraries: [],
  });
  if (!gateway || !effectiveRefs.length) {
    clearResourceLibraries(zone);
    return empty();
  }
  // Inspector edits still need the previous exact sources while the refresh awaits I/O.
  const closure = await gateway.resolveAuthoringRefs(effectiveRefs, pocket);
  const descriptors = new Map<string, Descriptor>();
  const descriptorsByLogical = new Map<string, Descriptor[]>();
  const refsById = new Map<string, Ref[]>();
  const handlesByRef = new Map<string, string>();
  const refsByHandle = new Map<string, Ref>();
  const logicalCounts = new Map<string, number>();
  const exactRef = (descriptor: Descriptor): Ref => ({
    id: descriptor.id,
    revision: descriptor.revision,
    ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
  });

  for (const descriptor of closure.descriptors) {
    if (descriptor.id.startsWith('engine:')) continue;
    const ref = exactRef(descriptor);
    const key = refKey(descriptor);
    descriptors.set(key, descriptor);
    const list = descriptorsByLogical.get(descriptor.id) ?? [];
    list.push(descriptor);
    descriptorsByLogical.set(descriptor.id, list);
    const exacts = refsById.get(descriptor.id) ?? [];
    if (!exacts.some((entry) => entry.revision === descriptor.revision)) exacts.push(ref);
    refsById.set(descriptor.id, exacts);
    logicalCounts.set(descriptor.id, (logicalCounts.get(descriptor.id) ?? 0) + 1);
    const handle =
      descriptor.audience === 'client'
        ? await resources.bindRuntime(ref)
        : await runtimeResourceHandle(ref);
    handlesByRef.set(key, handle);
    refsByHandle.set(handle, ref);
  }

  const isUnique = (id: string) => (logicalCounts.get(id) ?? 0) === 1;
  const checkLibrary = libraryRevisionGuard();
  const runtimeKey = (descriptor: Descriptor) =>
    isUnique(descriptor.id) ? descriptor.id : (handlesByRef.get(refKey(descriptor)) ?? descriptor.id);

  for (const descriptor of descriptors.values()) {
    if (descriptor.audience === 'client' && isUnique(descriptor.id)) {
      resources.setPreferredExact(exactRef(descriptor));
    }
  }

  const blobs = new Map<string, Promise<Blob>>();
  const read = (descriptor: Descriptor) => {
    const key = refKey(descriptor);
    let pending = blobs.get(key);
    if (!pending) {
      pending = closure.read(exactRef(descriptor));
      blobs.set(key, pending);
    }
    return pending;
  };

  const rewriteFor = (
    owner: Descriptor,
  ): ((id: string, field: string, dependencies?: readonly Ref[]) => string) => {
    const deps = owner.dependencies;
    return (id, field) => {
      const exact = deps?.find((dep) => dep.id === id);
      if (exact) {
        const target = descriptors.get(refKey(exact));
        if (target) return runtimeKey(target);
      }
      const candidates = descriptorsByLogical.get(id);
      if (!candidates?.length) return id;
      if (candidates.length === 1) return runtimeKey(candidates[0]!);
      throw Error(
        `Ambiguous ${field} reference ${id}: environment pins revisions ${candidates
          .map((entry) => entry.revision)
          .join(', ')}; declare an exact dependency in ${owner.id}@${owner.revision}`,
      );
    };
  };

  const representationValues = await readRepresentations(descriptors, read);
  const resolveRepresentation = representationResolver(descriptors, representationValues, runtimeKey);

  const textures = new Map<string, string>();
  const textureFor = async (descriptor: Descriptor): Promise<string> => {
    const key = runtimeKey(descriptor);
    const existing = textures.get(key);
    if (existing) return existing;
    const url = await blobDataUrl(await read(descriptor));
    textures.set(key, url);
    return url;
  };

  const authoredScripts: NonNullable<GameLibrary['scripts']> = {};
  const pinnedPrefabs = new Map<string, Prefab>();
  const authoredPrefabs: NonNullable<GameLibrary['prefabs']> = {};
  const authoredAssets: NonNullable<GameLibrary['assets']> = {};
  const authoredSurfaces: NonNullable<NonNullable<GameLibrary['materials']>['surfaces']> = [];
  const authoredImages: Record<string, string> = {};
  const authoredLibraries: GameLibrary[] = [];

  const renderScripts: NonNullable<GameLibrary['scripts']> = {};
  const renderPrefabs: NonNullable<GameLibrary['prefabs']> = {};
  const renderAssets: NonNullable<GameLibrary['assets']> = {};
  const renderSurfaces: NonNullable<NonNullable<GameLibrary['materials']>['surfaces']> = [];
  const renderImages: Record<string, string> = {};
  const renderLibraries: GameLibrary[] = [];

  for (const descriptor of descriptors.values()) {
    const key = runtimeKey(descriptor);
    const rewrite = rewriteFor(descriptor);
    if (descriptor.kind === 'texture') {
      const url = await textureFor(descriptor);
      if (isUnique(descriptor.id)) authoredImages[descriptor.id] = url;
      renderImages[key] = url;
      continue;
    }
    if (descriptor.kind === 'script') {
      const source = await (await read(descriptor)).text();
      const script = {
        source,
        defaults: {},
        profile: 'restricted' as const,
        audience: descriptor.audience,
      };
      if (isUnique(descriptor.id)) authoredScripts[descriptor.id] = script;
      renderScripts[key] = script;
      continue;
    }
    if (descriptor.kind === 'prefab') {
      const raw = await (await read(descriptor)).text();
      const parsed = parseYaml(raw, { maxAliasCount: 30 }) as unknown;
      validatePrefab(parsed as never);
      const prefab = parsed as Prefab;
      pinnedPrefabs.set(refKey(descriptor), prefab);
      if (isUnique(descriptor.id)) authoredPrefabs[descriptor.id] = structuredClone(prefab);
      const rewritten = rewritePrefabReferences(
        structuredClone(prefab),
        { dependencies: descriptor.dependencies },
        rewrite,
      );
      for (const node of rewritten.nodes) materializeRepresentation(node, resolveRepresentation);
      validatePrefab(rewritten);
      renderPrefabs[key] = rewritten;
      continue;
    }
    if (descriptor.kind === 'model') {
      if (descriptor.capabilities?.format === 'gltf' || descriptor.capabilities?.format === 'glb') {
        continue;
      }
      const source = await (await read(descriptor)).text();
      const runtime = parseModel(source);
      if (isUnique(descriptor.id)) {
        authoredAssets[descriptor.id] = { kind: 'yam', source, runtime: parseModel(source) };
      }
      for (const [brushId, specification] of runtime.brushes) {
        const rewritten: string[] = [];
        for (const rawToken of specification.split('+')) {
          const token = rawToken.trim();
          if (!token) continue;
          const hash = token.indexOf('#');
          const base = hash >= 0 ? token.slice(0, hash) : token;
          const suffix = hash >= 0 ? token.slice(hash) : '';
          const pinned = descriptor.dependencies.find((dep) => dep.id === base);
          let materialKey: string | undefined;
          if (pinned) {
            const dep = descriptors.get(refKey(pinned));
            if (dep?.kind === 'material') materialKey = runtimeKey(dep);
          } else if (isUnique(base)) {
            materialKey = base;
          } else if (descriptorsByLogical.has(base)) {
            throw Error(
              `Ambiguous material reference ${base} in model ${descriptor.id}@${descriptor.revision}`,
            );
          }
          rewritten.push(materialKey ? materialKey + suffix : token);
        }
        runtime.brushes.set(brushId, rewritten.join('+'));
      }
      renderAssets[key] = { kind: 'yam', source, runtime };
      continue;
    }
    if (descriptor.kind === 'material') {
      const source = await (await read(descriptor)).text();
      const surface = parseMaterialPayload(source, descriptor.id);
      for (const dependency of descriptor.dependencies) {
        if (dependency.id.startsWith('engine:')) continue;
        const dep = descriptors.get(refKey(dependency));
        if (!dep || dep.kind !== 'texture') continue;
        const url = await textureFor(dep);
        if (isUnique(dep.id)) authoredImages[dep.id] = url;
        renderImages[runtimeKey(dep)] = url;
      }
      if (isUnique(descriptor.id)) {
        authoredSurfaces.push(structuredClone(surface));
      }
      const rewrittenSurface = structuredClone(surface) as Surface;
      rewrittenSurface.id = key;
      rewriteSurfaceTextures(rewrittenSurface, (id) => {
        const exact = descriptor.dependencies.find((dep) => dep.id === id);
        if (exact) {
          const dep = descriptors.get(refKey(exact));
          return dep ? runtimeKey(dep) : id;
        }
        if (!descriptorsByLogical.has(id)) return id;
        if (isUnique(id)) return id;
        throw Error(
          `Ambiguous texture reference ${id} in material ${descriptor.id}@${descriptor.revision}`,
        );
      });
      renderSurfaces.push(rewrittenSurface);
      continue;
    }
    if (descriptor.kind === 'library') {
      const raw = await (await read(descriptor)).text();
      const library = parseLibrary(raw);
      const normalized = { ...library, id: library.id ?? descriptor.id };
      authoredLibraries.push(structuredClone(normalized));
      const rewrittenLibrary = structuredClone(normalized);
      rewrittenLibrary.rpg = rewriteRpgRepresentations(
        rewrittenLibrary.rpg,
        (id, field) => rewrite(id, field, descriptor.dependencies),
        resolveRepresentation,
      );
      if (rewrittenLibrary.prefabs) {
        for (const [id, prefab] of Object.entries(rewrittenLibrary.prefabs)) {
          rewrittenLibrary.prefabs[id] = rewritePrefabReferences(
            prefab,
            { dependencies: descriptor.dependencies },
            rewrite,
          );
        }
      }
      checkLibrary(descriptor.id, rewrittenLibrary);
      renderLibraries.push(rewrittenLibrary);
      continue;
    }
    if (descriptor.kind === 'rpg') {
      const raw = await (await read(descriptor)).text();
      parseRpgPayload(raw, descriptor.id);
      const entry = { version: 1 as const, id: key, rpg: raw };
      if (isUnique(descriptor.id)) authoredLibraries.push({ ...entry, id: descriptor.id });
      renderLibraries.push({
        ...entry,
        rpg: rewriteRpgRepresentations(
          raw,
          (id, field) => rewrite(id, field, descriptor.dependencies),
          resolveRepresentation,
        ),
      });
      continue;
    }
    if (descriptor.kind === 'ai') {
      const raw = await (await read(descriptor)).text();
      const ai = parseAiPayload(raw, descriptor.id);
      const entry = { version: 1 as const, id: key, rpg: '', ai };
      if (isUnique(descriptor.id)) authoredLibraries.push({ ...entry, id: descriptor.id });
      renderLibraries.push(entry);
      continue;
    }
    if (descriptor.kind === 'representation') {
      const raw = await (await read(descriptor)).text();
      parseYaml(raw, { maxAliasCount: 30 });
    }
  }

  const authoredAggregate: GameLibrary = {
    version: 1,
    id: 'gateway:resources',
    name: 'Gateway resources',
    rpg: '',
    ...(Object.keys(authoredScripts).length ? { scripts: authoredScripts } : {}),
    ...(Object.keys(authoredPrefabs).length ? { prefabs: authoredPrefabs } : {}),
    ...(Object.keys(authoredAssets).length ? { assets: authoredAssets } : {}),
    ...(authoredSurfaces.length || Object.keys(authoredImages).length
      ? { materials: { surfaces: authoredSurfaces, images: authoredImages } }
      : {}),
  };
  exactPrefabs.set(authoredAggregate, pinnedPrefabs);
  const authoredCombined = [authoredAggregate, ...authoredLibraries].filter(
    (lib) => nonEmptyLibrary(lib) || (lib === authoredAggregate && pinnedPrefabs.size > 0),
  );
  rememberResourceLibraries(zone, authoredCombined);

  const renderAggregate: GameLibrary = {
    version: 1,
    id: 'gateway:render-resources',
    name: 'Gateway render resources',
    rpg: '',
    ...(Object.keys(renderScripts).length ? { scripts: renderScripts } : {}),
    ...(Object.keys(renderPrefabs).length ? { prefabs: renderPrefabs } : {}),
    ...(Object.keys(renderAssets).length ? { assets: renderAssets } : {}),
    ...(renderSurfaces.length || Object.keys(renderImages).length
      ? { materials: { surfaces: renderSurfaces, images: renderImages } }
      : {}),
  };
  const renderCombined = [renderAggregate, ...renderLibraries].filter(nonEmptyLibrary);

  return {
    descriptors,
    descriptorsByLogical,
    refsById,
    handlesByRef,
    refsByHandle,
    renderLibraries: renderCombined,
    resolveRepresentation,
  };
}

/**
 * Build a transient runtime-facing zone for Studio rendering/playtest. Authored
 * definitions remain untouched: only the returned copy carries runtime handles.
 */
export function projectAuthoringZone(
  zone: Zone,
  hydrated: HydratedAuthoringResources | undefined,
  editing?: Ref,
  localRepresentation?: (ref: Ref) => ModelRepresentation | undefined,
): Zone {
  const attached = librariesFor(zone) ?? [];
  const renderLibs = hydrated?.renderLibraries ?? [];
  const merged = applyLibraries(zone, [...attached, ...renderLibs]);
  if (!hydrated?.descriptors.size && !localRepresentation) return merged;
  const descriptors = hydrated?.descriptors ?? new Map<string, Descriptor>();
  const editingDeps = editing ? descriptors.get(refKey(editing))?.dependencies : undefined;
  const byLogical = hydrated?.descriptorsByLogical ?? new Map<string, Descriptor[]>();
  const handlesByRef = hydrated?.handlesByRef ?? new Map<string, string>();
  const runtimeKeyFor = (descriptor: Descriptor) =>
    (byLogical.get(descriptor.id)?.length ?? 0) === 1
      ? descriptor.id
      : (handlesByRef.get(refKey(descriptor)) ?? descriptor.id);
  const rewriteFor = (
    deps: readonly Ref[] | undefined,
    context: string,
  ): ((id: string, field: string) => string) => {
    return (id, field) => {
      if (!id || id.startsWith('engine:') || id.startsWith('runtime:')) return id;
      if (Object.hasOwn(merged.assets, id) && !byLogical.has(id)) return id;
      if (Object.hasOwn(merged.scripts, id) && !byLogical.has(id)) return id;
      const exact = deps?.find((dep) => dep.id === id);
      if (exact) {
        const descriptor = descriptors.get(refKey(exact));
        if (descriptor) return runtimeKeyFor(descriptor);
      }
      const candidates = byLogical.get(id);
      if (!candidates?.length) return id;
      if (candidates.length === 1) return runtimeKeyFor(candidates[0]!);
      throw Error(
        `${context} ${field} reference ${id} is ambiguous across revisions ${candidates
          .map((entry) => entry.revision)
          .join(', ')}; pin an exact revision`,
      );
    };
  };
  const projectNode = (node: Zone['entities'][number], label: string) => {
    let deps: readonly Ref[] | undefined = editingDeps;
    if (node.prefab) {
      const pin = node.prefabRef;
      const candidates = byLogical.get(node.prefab)?.filter(d => !pin ||
        (pin.id === d.id && d.revision === pin.revision && (!pin.sha256 || pin.sha256 === d.sha256)));
      if (pin && !candidates?.length) throw Error(label + ' uses an unresolved exact prefab');
      if (!candidates?.length) {
        if (!Object.hasOwn(merged.prefabs, node.prefab)) {
          throw Error(`${label} uses unresolved prefab ${node.prefab}`);
        }
      } else if (candidates.length > 1) {
        throw Error(
          `${label} prefab ${node.prefab} is ambiguous across revisions ${candidates
            .map((entry) => entry.revision)
            .join(', ')}; pin an exact prefab revision`,
        );
      } else {
        deps = candidates[0]!.dependencies;
      }
    }
    const direct = [node.meshRef, node.materialRef].filter((ref): ref is Ref => !!ref);
    const rewrite = rewriteFor([...direct, ...(deps ?? [])], label);
    const next = structuredClone(node);
    if (next.prefab && byLogical.has(next.prefab)) {
      next.prefab = runtimeKeyFor(
        next.prefabRef ? descriptors.get(refKey(next.prefabRef))! : byLogical.get(next.prefab)![0]!,
      );
      delete next.prefabRef;
    }
    if (next.mesh) next.mesh = rewrite(next.mesh, 'mesh');
    if (next.solid?.material) {
      next.solid = { ...next.solid, material: rewrite(next.solid.material, 'material') };
    }
    if (next.representation) {
      next.representation = rewriteRepresentation(next.representation, rewrite) ?? next.representation;
    }
    if (next.representationRef && next.representation === undefined) {
      if (next.prefabOverrides?.some((entry) => entry.path[0] === 'representation' && !entry.remove)) {
        delete next.representationRef;
      } else {
        next.representation = materializeAuthoredRef(next.representationRef, rewrite);
      }
    }
    for (const attachment of next.scripts) {
      attachment.script = rewrite(attachment.script, 'script');
    }
    if (next.prefabOverrides?.length) {
      next.prefabOverrides = next.prefabOverrides.map((entry) =>
        entry.remove || entry.value === undefined
          ? { ...entry, path: [...entry.path] }
          : { ...entry, path: [...entry.path], value: rewriteOverrideValue(entry.path, entry.value, deps, rewrite) },
      );
    }
    return next;
  };
  const materializeAuthoredRef = (
    ref: Ref,
    rewrite: (id: string, field: string) => string,
  ): ModelRepresentation => {
    if (ref.id.startsWith('project:') && localRepresentation) {
      const value = localRepresentation(ref);
      if (value) return rewriteRepresentation(value, rewrite) ?? value;
    }
    if (hydrated?.resolveRepresentation) {
      return hydrated.resolveRepresentation(ref);
    }
    if (localRepresentation) {
      const value = localRepresentation(ref);
      if (value) return rewriteRepresentation(value, rewrite) ?? value;
    }
    throw Error(`Representation reference ${ref.id}@${ref.revision} is unavailable`);
  };
  const rpgRewrite = rewriteFor(undefined, 'zone.rpg');
  const rpg =
    merged.rpg &&
    (hydrated?.resolveRepresentation || localRepresentation)
      ? rewriteRpgRepresentations(
          merged.rpg,
          (id, field) => rpgRewrite(id, field),
          (ref) => materializeAuthoredRef(ref, rpgRewrite),
        )
      : merged.rpg;
  const entities = merged.entities.map((entity, index) => projectNode(entity, `entity[${index}]`));
  const renderPrefabIds = new Set(
    (hydrated?.renderLibraries ?? []).flatMap((library) => Object.keys(library.prefabs ?? {})),
  );
  const refsByHandle = hydrated?.refsByHandle ?? new Map<string, Ref>();
  const prefabs: Zone['prefabs'] = {};
  for (const [id, prefab] of Object.entries(merged.prefabs)) {
    if (renderPrefabIds.has(id) || refsByHandle.has(id) || id.startsWith('runtime:')) {
      prefabs[id] = prefab;
      continue;
    }
    const rewrite = rewriteFor(editing?.id === id ? editingDeps : undefined, `prefab ${id}`);
    prefabs[id] = {
      ...prefab,
      nodes: prefab.nodes.map((node) => {
        const next = rewriteNodeReferences(node, undefined, (refId, field) =>
          rewrite(refId, field),
        );
        if (next.representationRef && next.representation === undefined) {
          if (next.prefabOverrides?.some((entry) => entry.path[0] === 'representation' && !entry.remove)) {
            delete next.representationRef;
          } else {
            next.representation = materializeAuthoredRef(next.representationRef, rewrite);
          }
        }
        return next;
      }),
    };
  }
  return {
    ...merged,
    ...(rpg !== undefined ? { rpg } : {}),
    entities,
    prefabs,
  };
}

/** Scan authored fields for logical resource IDs that require exact environment pins. */
export function referencedAuthoringResourceIds(zone: Zone): Set<string> {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (
      typeof value === 'string' &&
      /^[a-z][a-z0-9.-]*:/i.test(value) &&
      !value.startsWith('engine:') &&
      !value.startsWith('project:') &&
      !value.startsWith('runtime:')
    ) {
      out.add(value);
    }
  };
  const node = (entity: Zone['entities'][number]) => {
    if (entity.representationRef) add(entity.representationRef.id);
    add(entity.mesh);
    add(entity.representation?.base);
    add(entity.representation?.regionSet);
    add(entity.representation?.rigCalibration);
    add(entity.representation?.animationProfile);
    for (const part of entity.representation?.parts ?? []) add(part.mesh);
    add(entity.solid?.material);
    for (const attachment of entity.scripts) add(attachment.script);
    add(entity.prefab);
    for (const override of entity.prefabOverrides ?? []) {
      if (override.remove || override.path.length === 0) continue;
      const value = override.value;
      if (override.path[0] === 'scripts' && Array.isArray(value)) {
        for (const attachment of value) {
          if (attachment && typeof attachment === 'object') {
            add((attachment as { script?: unknown }).script);
          }
        }
      } else if (override.path[0] === 'representationRef') {
        if (typeof value === 'string') add(value);
        else if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
          add(value.id);
        }
      } else if (override.path[0] === 'mesh' && override.path.length === 1) {
        add(value);
      } else if (override.path[0] === 'solid' && value && typeof value === 'object') {
        if (override.path.length === 1) add((value as { material?: unknown }).material);
        else if (override.path.length === 2 && override.path[1] === 'material') add(value);
      } else if (override.path[0] === 'representation') {
        if (override.path.length === 1 && value && typeof value === 'object') {
          const representation = value as {
            base?: string;
            regionSet?: string;
            rigCalibration?: string;
            animationProfile?: string;
            parts?: Array<{ mesh?: string }>;
          };
          add(representation.base);
          add(representation.regionSet);
          add(representation.rigCalibration);
          add(representation.animationProfile);
          for (const part of representation.parts ?? []) add(part.mesh);
        } else if (
          override.path.length === 2 &&
          (override.path[1] === 'base' ||
            override.path[1] === 'regionSet' ||
            override.path[1] === 'rigCalibration' ||
            override.path[1] === 'animationProfile')
        ) {
          add(value);
        } else if (override.path[1] === 'parts') {
          if (override.path.length === 2 && Array.isArray(value)) {
            for (const part of value) add(part?.mesh);
          } else if (override.path.length === 3 && value && typeof value === 'object') {
            add((value as { mesh?: unknown }).mesh);
          } else if (override.path.length === 4 && override.path[3] === 'mesh') {
            add(value);
          }
        }
      }
    }
  };
  for (const entity of zone.entities) node(entity);
  for (const prefab of Object.values(zone.prefabs)) {
    for (const entity of prefab.nodes) node(entity);
  }
  for (const [id, asset] of Object.entries(zone.assets)) {
    add(id);
    if (asset.kind !== 'yam') continue;
    try {
      const model = parseModel(asset.source);
      for (const spec of model.brushes.values()) {
        for (const token of String(spec).split('+')) {
          add(token.trim().split('#')[0]);
        }
      }
    } catch {
      // Invalid local Yam is reported by validation; ignore scanning errors here.
    }
  }
  if (zone.rpg) {
    try {
      for (const ref of rpgResourceReferences(parseRpgPayload(zone.rpg, 'zone.rpg'))) {
        add(ref.id);
      }
    } catch {
      // Invalid RPG text is reported by existing validation.
    }
  }
  for (const ui of zone.uiResources ?? []) {
    for (const dep of ui.dependencies) add(dep.id);
  }
  return out;
}
