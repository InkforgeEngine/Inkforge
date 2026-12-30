import { validatePocket } from '@inkforge/shared/pocket';
import { support } from '../../../src/engine/surfaces';
import { SceneData } from '../../../src/engine/scene';
import {
  parseCatalog,
  validateBindings,
  type Catalog as GameplayCatalog,
} from '../../../src/engine/gameplay/catalog';
import { validateZoneAi } from '../../../src/engine/ai/content';
import { stripAuthoritativeAiFields } from '../../../src/engine/ai/definitions';
import type { AiAgentConfig } from '../../../src/engine/ai/types';
import type { ContentScope } from '../../../src/resources/contentScope';
import { parse } from 'yaml';
import {
  applyLibraries,
  clientLibrary,
  parseLibrary,
  libraryRevisionGuard,
  rememberLibraries,
  type GameLibrary,
} from '../../../src/engine/gameplay/library';
import { decode } from '../../../src/engine/world';
import { syncAllPrefabInstances } from '../../../src/engine/prefab';
import {
  resolveEntityRepresentation,
  validateModelRepresentation,
  type ModelRepresentation,
} from '../../../src/engine/representation';
import {
  parseAiPayload,
  parseRigCalibrationResourcePayload,
  parseAnimationProfileResourcePayload,
  parseRepresentationPayload,
  parseModelRegionsPayload,
  parseRpgPayload,
  parseUiResourcePayload,
} from '../../../src/resources/authoringSchemas';
import type { UiActionContract } from '../../../src/ui/declarative/contracts';
import type { AnimationProfile } from '../../../src/engine/animation/profile';
import { clientZone, importContent, validatePrefab } from '../../../src/resources/project';
import { openAssetPack, orderCollections } from '../../../src/resources/directory';
import {
  bindRuntimeDescriptors,
  materializeRepresentation,
  resolveRuntimeHandle,
  rewritePrefabReferences,
  rewriteNodeReferences,
  rewriteRpgRepresentations,
  runtimeHandleForRef,
  runtimeRefKey,
  runtimeRepresentationResolver,
  type RuntimeBindings,
} from '../../../src/resources/environmentHydration';
import { foundation } from '../../../src/resources/foundation';
import { Resources } from '../../../src/resources/resolver';
import { publish } from '../../../src/resources/publication';
import {
  reference,
  resolveResourceId,
  resourceId,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type Descriptor,
  type Ref,
  type ResourceId,
} from '../../../src/resources/catalog';
import {
  emptyEngineContentRuntime,
  type EngineContentRuntime,
} from '../../../src/resources/engineContent';
import { check } from '@inkforge/shared/protocol';
import { resolvePackPath, resolveWorldFile } from '@inkforge/shared/settings';
import type { ZoneConfig } from '@inkforge/shared/deployment';
import type { EnvironmentManifest } from '@inkforge/shared/content';
import type { GatewayNodeClient } from './gatewayContent';

export class ValidationError extends Error {
  constructor(
    message: string,
    readonly diagnostics: string[],
  ) {
    super(message);
  }
}

export type PrepareOptions = {
  worldsDir?: string;
  assetsDir?: string;
  sharedAssets?: readonly Collection[];
  /** Server-side metadata collection for globally bundled engine content. */
  engineContent?: EngineContentRuntime;
  /**
   * Authorized content scope used to verify the client-visible dependency
   * closure of explicitly configured packs. Used by legacy/local preparation.
   */
  contentScope?: ContentScope;
  /** Authored environment bytes obtained from the gateway (authoritative online path). */
  document?: Uint8Array<ArrayBuffer>;
  /** Exact immutable environment manifest from the gateway. */
  manifest?: EnvironmentManifest;
  /** Authenticated gateway node client used to fetch exact manifest resources. */
  nodeContent?: GatewayNodeClient;
};

function resolveResourceReference(
  resources: Resources,
  id: string,
  exactDependencies: readonly Ref[] | undefined,
) {
  const pinned = exactDependencies?.find((dep) => dep.id === id);
  if (pinned) return resources.describe(pinned);
  const revisions = resources.revisionsOf(id);
  if (revisions.length > 1) {
    throw Error(
      `ambiguous revisions (${revisions.map((d) => d.revision).join(', ')}); declare an exact dependency in the owning resource`,
    );
  }
  return resources.describe(id);
}

async function validateEngineReferences(
  nodes: readonly { mesh?: string }[],
  label: string,
  resources: Resources,
  diagnostics: string[],
  localAssets: Record<string, unknown> = {},
  exactDependencies?: readonly Ref[],
) {
  for (const [index, node] of nodes.entries()) {
    const mesh = node.mesh;
    if (typeof mesh !== 'string' || !mesh) continue;
    const local = localAssets[mesh] as { kind?: string } | undefined;
    if (local && local.kind !== 'resource') continue;
    if (!/^[a-z][a-z0-9.-]*:/i.test(mesh)) continue;
    try {
      const descriptor = resolveResourceReference(resources, mesh, exactDependencies);
      if (descriptor.kind !== 'model') {
        diagnostics.push(`${label}[${index}] mesh "${mesh}" is a ${descriptor.kind}, not a model`);
        continue;
      }
      const capabilities = await resources.capabilities(descriptor, {
        verify: true,
        trusted: (entry) => entry.id.startsWith('engine:'),
      });
      if (capabilities?.gltf && !capabilities.gltf.capabilities.renderable) {
        diagnostics.push(
          `${label}[${index}] mesh "${mesh}" is an animation-only resource, not a placeable model`,
        );
      }
    } catch (error) {
      diagnostics.push(`${label}[${index}] mesh "${mesh}": ${(error as Error).message}`);
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function validateRepresentationPin(
  ref: Ref | undefined,
  representation: ModelRepresentation | null | undefined,
  label: string,
  resources: Resources,
  localAssets: Record<string, unknown>,
  diagnostics: string[],
): Promise<{ representation: ModelRepresentation; dependencies: Ref[] } | undefined> {
  if (!ref) return undefined;
  if (representation !== undefined) {
    diagnostics.push(`${label}: declare either representation or representationRef, not both`);
    return undefined;
  }
  try {
    const descriptor = resources.describe(reference(ref));
    if (descriptor.kind !== 'representation' || descriptor.audience !== 'client') {
      diagnostics.push(
        `${label}.representationRef ${ref.id}@${ref.revision} must be a client-visible representation`,
      );
      return undefined;
    }
    const value = parseRepresentationPayload(
      await (await resources.read(descriptor)).text(),
      descriptor.id,
    );
    await validateRepresentationReferences(
      value,
      `${label}.representationRef`,
      resources,
      localAssets,
      diagnostics,
      descriptor.dependencies,
    );
    return {
      representation: value,
      dependencies: descriptor.dependencies.filter((dep) => !dep.id.startsWith('engine:')),
    };
  } catch (error) {
    diagnostics.push(`${label}.representationRef: ${(error as Error).message}`);
    return undefined;
  }
}

async function validateRepresentationReferences(
  representation: ModelRepresentation | undefined | null,
  label: string,
  resources: Resources,
  localAssets: Record<string, unknown>,
  diagnostics: string[],
  exactDependencies?: readonly Ref[],
) {
  if (!representation) return;
  if (representation.regionSet) {
    try {
      const descriptor = resolveResourceReference(resources, representation.regionSet, exactDependencies);
      if (descriptor.kind !== 'model-regions') {
        diagnostics.push(`${label}.regionSet "${representation.regionSet}" is a ${descriptor.kind}, not model-regions`);
      } else {
        const regionSet = parseModelRegionsPayload(
          await (await resources.read(descriptor)).text(),
          descriptor.id,
        );
        if (
          representation.base &&
          resolveResourceId(regionSet.base) !== resolveResourceId(representation.base)
        ) {
          diagnostics.push(
            `${label}.regionSet "${representation.regionSet}" belongs to base model ${regionSet.base}, not ${representation.base}`,
          );
        }
      }
    } catch (error) {
      diagnostics.push(`${label}.regionSet "${representation.regionSet}": ${(error as Error).message}`);
    }
  }
  if (representation.rigCalibration) {
    try {
      const descriptor = resolveResourceReference(
        resources,
        representation.rigCalibration,
        exactDependencies,
      );
      if (descriptor.kind !== 'rig-calibration') {
        diagnostics.push(
          `${label}.rigCalibration "${representation.rigCalibration}" is a ${descriptor.kind}, not rig-calibration`,
        );
      } else {
        parseRigCalibrationResourcePayload(
          await (await resources.read(descriptor)).text(),
          descriptor.id,
        );
      }
    } catch (error) {
      diagnostics.push(
        `${label}.rigCalibration "${representation.rigCalibration}": ${(error as Error).message}`,
      );
    }
  }
  if (representation.animationProfile) {
    try {
      const descriptor = resolveResourceReference(
        resources,
        representation.animationProfile,
        exactDependencies,
      );
      if (descriptor.kind !== 'animation-profile') {
        diagnostics.push(
          `${label}.animationProfile "${representation.animationProfile}" is a ${descriptor.kind}, not animation-profile`,
        );
      } else {
        parseAnimationProfileResourcePayload(
          await (await resources.read(descriptor)).text(),
          descriptor.id,
        );
      }
    } catch (error) {
      diagnostics.push(
        `${label}.animationProfile "${representation.animationProfile}": ${(error as Error).message}`,
      );
    }
  }
  const references: { field: string; mesh: string }[] = [];
  if (representation.base) references.push({ field: 'base', mesh: representation.base });
  for (const [index, part] of (representation.parts ?? []).entries()) {
    references.push({ field: `parts[${index}].mesh`, mesh: part.mesh });
  }
  for (const { field, mesh } of references) {
    const local = localAssets[mesh] as { kind?: string } | undefined;
    if (local && local.kind !== 'resource') {
      if (field !== 'base' || (representation.parts?.length ?? 0) > 0) {
        diagnostics.push(
          `${label}.${field} "${mesh}": local models are only supported as a simple representation base without modular parts`,
        );
      }
      continue;
    }
    if (!/^[a-z][a-z0-9.-]*:/i.test(mesh)) {
      diagnostics.push(`${label}.${field} "${mesh}" is not a resource-backed model`);
      continue;
    }
    try {
      const descriptor = resolveResourceReference(resources, mesh, exactDependencies);
      if (descriptor.kind !== 'model') {
        diagnostics.push(`${label}.${field} "${mesh}" is a ${descriptor.kind}, not a model`);
        continue;
      }
      const capabilities = await resources.capabilities(descriptor, {
        verify: true,
        trusted: (entry) => entry.id.startsWith('engine:'),
      });
      if (capabilities?.gltf && !capabilities.gltf.capabilities.renderable) {
        diagnostics.push(
          `${label}.${field} "${mesh}" is an animation-only resource, not a placeable model`,
        );
      }
    } catch (error) {
      diagnostics.push(`${label}.${field} "${mesh}": ${(error as Error).message}`);
    }
  }
}

export async function prepare(config: ZoneConfig, options: PrepareOptions = {}) {
  const diagnostics: string[] = [];
  const engineContent = options.engineContent ?? (await emptyEngineContentRuntime());
  const gatewayManifest = options.manifest;
  const gatewayNode = options.nodeContent;
  if (gatewayManifest && !gatewayNode) {
    throw new ValidationError(`Validation failed for world "${config.id}"`, [
      'Gateway manifest requires an authenticated node content client',
    ]);
  }
  const file = options.document
    ? new Blob([options.document])
    : new Blob([
        await Bun.file(
          options.worldsDir ? resolveWorldFile(options.worldsDir, config.file) : config.file,
        ).arrayBuffer(),
      ]);
  let zone;
  try {
    zone = await decode(file);
  } catch (err) {
    throw new ValidationError('Failed to decode world file', [(err as Error).message]);
  }
  // Client-visible environment documents are served by the gateway runtime
  // endpoint from the immutable authored revision; the game server no longer
  // republishes or copies shared resources per admission/catalog.
  if (config.space?.pocket) validatePocket(zone, config.space);
  if (zone.id !== config.id) {
    diagnostics.push(`Zone ID mismatch: expected "${config.id}", got "${zone.id}"`);
  }
  if (
    !zone.spawns.start ||
    support(zone, new SceneData(zone.entities), zone.spawns.start) === undefined
  ) {
    diagnostics.push(`Missing or out-of-bounds 'start' spawn in zone "${config.id}"`);
  }

  const explicitPacks: Collection[] = [];
  const explicitIds = new Set<string>();
  const combined = new Map<string, Collection>();

  for (const col of gatewayManifest ? [] : (options.sharedAssets ?? [])) {
    combined.set(col.catalog.id, col);
  }
  for (const packRef of gatewayManifest ? [] : (config.packs ?? [])) {
    const packPath = options.assetsDir ? resolvePackPath(options.assetsDir, packRef) : packRef;
    const col = await openAssetPack(packPath);
    if (explicitIds.has(col.catalog.id)) {
      throw new ValidationError(`Duplicate pack in zone "${config.id}"`, [
        `Duplicate explicit pack catalog "${col.catalog.id}"`,
      ]);
    }
    const existing = combined.get(col.catalog.id);
    if (existing && existing.catalog.revision !== col.catalog.revision) {
      throw new ValidationError(`Conflicting pack revision in zone "${config.id}"`, [
        `Conflicting catalog "${col.catalog.id}" revisions (${existing.catalog.revision} vs ${col.catalog.revision})`,
      ]);
    }
    explicitPacks.push(col);
    explicitIds.add(col.catalog.id);
    combined.set(col.catalog.id, col);
  }

  const ordered = orderCollections([...combined.values()], ['engine:foundation', 'engine:content']);
  const resources = new Resources('server'),
    catalogs = new Map<string, Catalog>(),
    downloads = new Map<string, () => Promise<Blob>>();
  const resourceOwner = new Map<ResourceId, Collection>();
  const base = await foundation();
  resources.mount(base);
  for (const d of base.catalog.resources) resourceOwner.set(d.id, base);
  resources.mount(engineContent.collection);

  const manifestDescriptors = gatewayManifest
    ? Array.from(
        new Map(
          [...gatewayManifest.server, ...gatewayManifest.client].map((descriptor) => [
            `${descriptor.id}@${descriptor.revision}`,
            descriptor,
          ]),
        ).values(),
      )
    : [];
  const manifestCatalog =
    gatewayManifest && manifestDescriptors
      ? validateCatalog({
          format: 1,
          id: resourceId(`environment:${gatewayManifest.worldId}/closure`),
          revision: gatewayManifest.revision,
          requires: [reference(base.catalog), engineContent.ref],
          resources: manifestDescriptors,
        })
      : undefined;
  let manifestBindings: RuntimeBindings | undefined;
  if (manifestCatalog && gatewayManifest && gatewayNode) {
    resources.mount({
      catalog: manifestCatalog,
      retention: 'transient',
      async read(ref) {
        const descriptor = manifestDescriptors.find(
          (entry) =>
            entry.id === ref.id &&
            entry.revision === ref.revision &&
            (!ref.sha256 || entry.sha256 === ref.sha256),
        );
        if (!descriptor) throw Error(`Environment resource unavailable ${ref.id}@${ref.revision}`);
        const bytes = await gatewayNode.loadDescriptor(
          gatewayManifest.worldId,
          gatewayManifest.revision,
          descriptor,
        );
        return new Blob([bytes]);
      },
    });
    manifestBindings = await bindRuntimeDescriptors(
      resources,
      manifestDescriptors,
      gatewayManifest.clientProjections ?? [],
    );
  }

  for (const col of ordered) {
    resources.mount(col);
    for (const d of col.catalog.resources) {
      check(d.kind === 'library' || d.kind === 'script' || (d.audience === 'client' && d.sha256));
      resourceOwner.set(d.id, col);
    }
  }

  async function expose(collection: Collection) {
    const catalog = collection.catalog;
    if (
      catalogs.has(catalog.id) ||
      catalog.id === 'engine:foundation' ||
      catalog.id === 'engine:content'
    )
      return;
    for (const req of catalog.requires) {
      const parent = combined.get(req.id);
      if (parent) await expose(parent);
    }
    const rawResources = catalog.resources.filter(
      (d): d is Descriptor & { sha256: string } => d.audience === 'client' && !!d.sha256,
    );
    if (!rawResources.length) return;
    const projectedDigests = new Map<ResourceId, string>();
    const serverScripts = new Set<string>(
      resources
        .list('script')
        .filter((resource) => resource.audience === 'server')
        .map((resource) => resource.id),
    );
    const projectedResources: Descriptor[] = [];
    for (const d of rawResources) {
      if (d.kind === 'library') {
        // Never serve an authored library resource directly: project it before publication.
        const projected = clientLibrary(parseLibrary(await (await collection.read(d)).text()));
        const blob = new Blob([JSON.stringify(projected)]);
        const digest = await sha256(blob);
        projectedResources.push({ ...d, sha256: digest, size: blob.size });
        projectedDigests.set(d.id, digest);
        downloads.set(digest, async () => blob);
        continue;
      }
      if (d.kind === 'prefab') {
        const raw = await (await collection.read(d)).text();
        const parsed = (
          raw.trim().startsWith('{') ? JSON.parse(raw) : parse(raw, { maxAliasCount: 30 })
        ) as { nodes?: unknown };
        if (!parsed || !Array.isArray(parsed.nodes)) {
          throw Error('Invalid prefab resource ' + d.id);
        }
        const projected = {
          ...parsed,
          nodes: parsed.nodes.map((node) => {
            if (!isPlainRecord(node)) throw Error('Invalid prefab node in ' + d.id);
            const stripped = stripAuthoritativeAiFields(node);
            if (!Array.isArray(stripped.scripts)) return stripped;
            return {
              ...stripped,
              scripts: stripped.scripts.filter((attachment) => {
                if (!isPlainRecord(attachment)) return false;
                if (!('script' in attachment)) return true;
                return typeof attachment.script !== 'string' || !serverScripts.has(attachment.script);
              }),
            };
          }),
        };
        const blob = new Blob([JSON.stringify(projected)]);
        const digest = await sha256(blob);
        projectedResources.push({ ...d, sha256: digest, size: blob.size });
        projectedDigests.set(d.id, digest);
        downloads.set(digest, async () => blob);
        continue;
      }
      projectedResources.push(d);
      downloads.set(d.sha256, () => collection.read(d));
    }
    const clientResources: Descriptor[] = projectedResources.map((resource) => ({
      ...resource,
      dependencies: resource.dependencies.map((dependency) => {
        let target: Descriptor;
        try {
          target = resources.describe(dependency);
        } catch (error) {
          throw Error(
            `Client resource ${resource.id} has unresolved dependency ${dependency.id}: ${(error as Error).message}`,
          );
        }
        if (target.audience === 'server') {
          throw Error(
            `Client resource ${resource.id} depends on private server resource ${dependency.id}`,
          );
        }
        const digest = projectedDigests.get(dependency.id);
        return digest ? { ...dependency, sha256: digest } : dependency;
      }),
    }));
    const projectedCatalog = validateCatalog({ ...catalog, resources: clientResources });
    catalogs.set(catalog.id, projectedCatalog);
  }

  if (options.contentScope && !gatewayManifest) {
    for (const col of explicitPacks) {
      try {
        const closure = await options.contentScope.validateClientClosure(
          reference(col.catalog),
        );
        closure.release();
      } catch (error) {
        diagnostics.push(
          `Pack "${col.catalog.id}" client content closure failed: ${(error as Error).message}`,
        );
      }
    }
  }
  for (const col of gatewayManifest ? [] : explicitPacks) await expose(col);

  const dependencies = gatewayManifest
    ? []
    : (config.dependencies ?? []).map((id) => reference(resources.describe(resourceId(id))));
  for (const dep of dependencies) {
    for (const item of resources.plan(dep)) {
      const owner = resourceOwner.get(item.id);
      if (
        owner &&
        owner.catalog.id !== 'engine:foundation' &&
        owner.catalog.id !== 'engine:content'
      )
        await expose(owner);
    }
  }

  // Resolve shared GameLibrary refs for this zone (keeping server scripts authoritative & private).
  const serverLibraries: GameLibrary[] = [];
  const serverLibraryDeps = new Map<GameLibrary, readonly Ref[]>();
  const checkLibrary = libraryRevisionGuard();
  const prefabDependencies = new Map<string, readonly Ref[]>();
  const clientLibResources: {
    id: ResourceId;
    revision: string;
    kind: 'library';
    audience: 'client';
    data: Blob;
    dependencies: ReturnType<typeof reference>[];
  }[] = [];
  const zoneDeps = [...dependencies];
  for (const libRef of gatewayManifest ? [] : (zone.libraryRefs ?? [])) {
    try {
      const desc = resources.describe(resourceId(libRef));
      if (desc.kind !== 'library') {
        diagnostics.push(`Library ref "${libRef}" is not a library resource`);
        continue;
      }
      const raw = await (await resources.read(desc)).text();
      const lib = parseLibrary(raw);
      serverLibraries.push(lib);
      serverLibraryDeps.set(lib, desc.dependencies);
      const projected = clientLibrary(lib);
      const blob = new Blob([JSON.stringify(projected)]);
      const pubId = resourceId(`world:libraries/${zone.id}/${libRef.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
      const rev = await sha256(blob);
      const refObj = { id: pubId, revision: rev };
      clientLibResources.push({
        ...refObj,
        kind: 'library',
        audience: 'client',
        data: blob,
        dependencies: [],
      });
      zoneDeps.push({ ...refObj, sha256: rev });
    } catch (err) {
      diagnostics.push(`Library "${libRef}" failed: ${(err as Error).message}`);
    }
  }

  let root: Ref;
  let originalAssetIds = new Set<string>();
  let originalScriptIds = new Set<string>();
  if (!gatewayManifest) {
    // Legacy/local delivery remains for offline authoring and direct prepare() tests.
    const data = clientZone({
      ...zone,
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
    });
    const revision = await sha256(data);
    root = { id: resourceId('world:zones/' + zone.id), revision };
    const zoneCollection = await publish(
      { id: resourceId('world:packages/' + zone.id), revision },
      [
        ...clientLibResources,
        { ...root, kind: 'zone', audience: 'client', data, dependencies: zoneDeps },
      ],
      Array.from(catalogs.values(), reference).concat(
        { id: 'engine:foundation', revision: '1' },
        engineContent.ref,
      ),
    );
    resources.mount(zoneCollection);
    catalogs.set(zoneCollection.catalog.id, zoneCollection.catalog);
    for (const d of zoneCollection.catalog.resources) {
      check(d.audience === 'client' && d.sha256);
      downloads.set(`${d.id}@${d.revision}`, () => zoneCollection.read(d));
      // Legacy local/offline tests address this transient map by digest; the
      // HTTP delivery route only accepts resource identity + exact revision.
      if (d.sha256) downloads.set(d.sha256, () => zoneCollection.read(d));
    }
    for (const dep of dependencies) {
      try {
        Object.assign(zone, await importContent(zone, resources, dep));
      } catch (err) {
        diagnostics.push(`Dependency ${dep.id} failed: ${(err as Error).message}`);
      }
    }
  } else {
    const manifest = gatewayManifest;
    const bindings = manifestBindings!;
    root = reference({
      id: resourceId(`environment:${manifest.worldId}`),
      revision: manifest.revision,
    });
    originalAssetIds = new Set(Object.keys(zone.assets));
    originalScriptIds = new Set(Object.keys(zone.scripts));
    const scriptHandle = (ref: Ref) =>
      ref.id.startsWith('engine:') ? ref.id : runtimeHandleForRef(bindings, ref);
    for (const descriptor of manifestDescriptors) {
      if (descriptor.kind === 'model') {
        const handle = runtimeHandleForRef(bindings, reference(descriptor));
        if (handle && !zone.assets[handle]) {
          // Server simulation/RPG bindings look up logical asset IDs; the
          // glTF bytes stay resource-backed through the exact manifest revision.
          zone.assets[handle] = { kind: 'resource', source: handle };
        }
        // Keep logical availability for server-side RPG/simulation lookups.
        // Client hydration never receives these placeholders for resource models.
        if (!zone.assets[descriptor.id]) {
          zone.assets[descriptor.id] = { kind: 'resource', source: descriptor.id };
        }
      }
    }

    // Hydrate authoritative server roots into runtime definitions without
    // mutating or copying them back into the authored document.
    for (const rootRef of manifest.serverRoots) {
      if (rootRef.id.startsWith('engine:')) continue;
      let descriptor: Descriptor;
      try {
        descriptor = resources.describe(rootRef);
      } catch (error) {
        diagnostics.push(`Root ${rootRef.id}@${rootRef.revision}: ${(error as Error).message}`);
        continue;
      }
      try {
        if (descriptor.kind === 'library') {
          const raw = await (await resources.read(descriptor)).text();
          const lib = parseLibrary(raw);
          checkLibrary(descriptor.id, lib);
          serverLibraries.push(lib);
          serverLibraryDeps.set(lib, descriptor.dependencies);
        } else if (descriptor.kind === 'prefab') {
          const raw = await (await resources.read(descriptor)).text();
          const parsed = (
            raw.trim().startsWith('{')
              ? JSON.parse(raw)
              : parse(raw, { maxAliasCount: 30 })
          ) as unknown;
          validatePrefab(parsed as never);
          const concurrent = (bindings.refsById.get(descriptor.id)?.length ?? 0) > 1;
          const key = concurrent ? runtimeHandleForRef(bindings, descriptor)! : descriptor.id;
          zone.prefabs[key] = parsed as typeof zone.prefabs[string];
          prefabDependencies.set(key, descriptor.dependencies);
          for (const entity of zone.entities) {
            if (entity.prefab !== descriptor.id) continue;
            if (!entity.prefabRef && concurrent) throw Error('Ambiguous prefab revision for ' + descriptor.id);
            if (entity.prefabRef?.revision !== descriptor.revision) continue;
            entity.prefab = key;
            delete entity.prefabRef;
          }
          for (const dependency of resources.plan(descriptor)) {
            if (dependency.id.startsWith('engine:')) continue;
            if (dependency.kind === 'model') {
              const handle = runtimeHandleForRef(bindings, reference(dependency));
              if (handle && !zone.assets[handle]) {
                zone.assets[handle] = { kind: 'resource', source: handle };
              }
            }
            if (dependency.kind !== 'script') continue;
            const handle = scriptHandle(dependency);
            if (!handle || zone.scripts[handle]) continue;
            const source = await (await resources.read(dependency)).text();
            zone.scripts[handle] = {
              source,
              defaults: {},
              profile: 'restricted',
              audience: dependency.audience,
            };
          }
        } else if (descriptor.kind === 'script') {
          const handle = scriptHandle(reference(descriptor));
          if (handle && !zone.scripts[handle]) {
            const source = await (await resources.read(descriptor)).text();
            zone.scripts[handle] = {
              source,
              defaults: {},
              profile: 'restricted',
              audience: descriptor.audience,
            };
          }
        } else if (descriptor.kind === 'model') {
          const handle = runtimeHandleForRef(bindings, reference(descriptor));
          if (handle && !zone.assets[handle]) {
            zone.assets[handle] = { kind: 'resource', source: handle };
          }
        } else if (descriptor.kind === 'material' && descriptor.audience === 'client') {
          Object.assign(zone, await importContent(zone, resources, descriptor));
        } else if (descriptor.kind === 'rpg') {
          const raw = await (await resources.read(descriptor)).text();
          parseRpgPayload(raw, descriptor.id);
          const lib = { version: 1 as const, id: descriptor.id, rpg: raw };
          serverLibraries.push(lib);
          serverLibraryDeps.set(lib, descriptor.dependencies);
        } else if (descriptor.kind === 'ai') {
          const raw = await (await resources.read(descriptor)).text();
          const ai = parseAiPayload(raw, descriptor.id);
          const lib = { version: 1 as const, id: descriptor.id, rpg: '{}', ai };
          serverLibraries.push(lib);
          serverLibraryDeps.set(lib, descriptor.dependencies);
        } else if (descriptor.kind === 'representation') {
          parseRepresentationPayload(
            await (await resources.read(descriptor)).text(),
            descriptor.id,
          );
        } else if (descriptor.kind === 'model-regions') {
          parseModelRegionsPayload(await (await resources.read(descriptor)).text(), descriptor.id);
        } else if (descriptor.kind === 'rig-calibration') {
          parseRigCalibrationResourcePayload(
            await (await resources.read(descriptor)).text(),
            descriptor.id,
          );
        } else if (descriptor.kind === 'animation-profile') {
          parseAnimationProfileResourcePayload(
            await (await resources.read(descriptor)).text(),
            descriptor.id,
          );
        }
      } catch (error) {
        diagnostics.push(`Resource ${descriptor.id}@${descriptor.revision}: ${(error as Error).message}`);
      }
    }
  }
  let mergedZone = serverLibraries.length ? applyLibraries(zone, serverLibraries) : zone;
  if (serverLibraries.length) rememberLibraries(mergedZone, serverLibraries);
  const syncedInstances = syncAllPrefabInstances(mergedZone);
  if (syncedInstances.changed) mergedZone.entities = syncedInstances.entities;
  for (const [index, entity] of mergedZone.entities.entries()) {
    const exactDependencies = [
      entity.meshRef,
      entity.materialRef,
      ...(entity.prefab ? (prefabDependencies.get(entity.prefab) ?? []) : []),
    ].filter((r): r is Ref => !!r);
    await validateEngineReferences(
      [entity],
      `entity[${index}]`,
      resources,
      diagnostics,
      mergedZone.assets,
      exactDependencies,
    );
    if (entity.representation === undefined && entity.representationRef === undefined) continue;
    if (entity.representation !== undefined) {
      try {
        validateModelRepresentation(entity.representation, `entity ${entity.id} representation`);
      } catch (error) {
        diagnostics.push(`entity ${entity.id} representation: ${(error as Error).message}`);
        continue;
      }
      await validateRepresentationReferences(
        resolveEntityRepresentation(entity),
        `entity ${entity.id} representation`,
        resources,
        mergedZone.assets,
        diagnostics,
        exactDependencies,
      );
    } else {
      await validateRepresentationPin(
        entity.representationRef,
        entity.representation,
        `entity ${entity.id}`,
        resources,
        mergedZone.assets,
        diagnostics,
      );
    }
  }
  for (const [id, prefab] of Object.entries(mergedZone.prefabs)) {
    const exactPrefabDependencies = prefabDependencies.get(id);
    await validateEngineReferences(
      prefab.nodes,
      `prefab ${id} node`,
      resources,
      diagnostics,
      mergedZone.assets,
      exactPrefabDependencies,
    );
    for (const [index, node] of prefab.nodes.entries()) {
      if (node.representation === undefined && node.representationRef === undefined) continue;
      if (node.representation !== undefined) {
        try {
          validateModelRepresentation(
            node.representation,
            `prefab ${id} node[${index}] representation`,
          );
        } catch (error) {
          diagnostics.push(
            `prefab ${id} node[${index}] representation: ${(error as Error).message}`,
          );
          continue;
        }
        await validateRepresentationReferences(
          resolveEntityRepresentation(node),
          `prefab ${id} node[${index}] representation`,
          resources,
          mergedZone.assets,
          diagnostics,
          exactPrefabDependencies,
        );
      } else {
        await validateRepresentationPin(
          node.representationRef,
          node.representation,
          `prefab ${id} node[${index}]`,
          resources,
          mergedZone.assets,
          diagnostics,
        );
      }
    }
  }
  const publicExits = config.publicExits ?? [];
  for (const key of publicExits) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key) || !Object.hasOwn(mergedZone.transitions, key)) {
      diagnostics.push(`Unknown or invalid public exit "${key}"`);
    }
  }

  let rpgCatalog: GameplayCatalog | undefined;
  if (mergedZone.rpg !== undefined) {
    try {
      const catalog = parseCatalog(mergedZone.rpg);
      rpgCatalog = catalog;
      validateBindings(catalog, mergedZone);
    } catch (e) {
      diagnostics.push('RPG catalog: ' + (e as Error).message);
    }
  }
  let appearanceDefault: {
    representation: ModelRepresentation;
    dependencies: Ref[];
  } | null = null;
  if (rpgCatalog) {
    await validateRepresentationReferences(
      rpgCatalog.player.representation,
      'rpg.player representation',
      resources,
      {},
      diagnostics,
      undefined,
    );
    const playerPin = await validateRepresentationPin(
      rpgCatalog.player.representationRef,
      rpgCatalog.player.representation,
      'rpg.player',
      resources,
      {},
      diagnostics,
    );
    for (const [id, definition] of Object.entries(rpgCatalog.npcs)) {
      await validateRepresentationReferences(
        definition.representation,
        `rpg.npcs.${id} representation`,
        resources,
        {},
        diagnostics,
      );
      await validateRepresentationPin(
        definition.representationRef,
        definition.representation,
        `rpg.npcs.${id}`,
        resources,
        {},
        diagnostics,
      );
    }
    const rawDefault =
      (playerPin?.representation ?? rpgCatalog.player.representation) ??
      (rpgCatalog.player.model ? { base: rpgCatalog.player.model } : undefined);
    if (rawDefault !== undefined) {
      try {
        const representation = validateModelRepresentation(
          rawDefault,
          'rpg.player representation',
        );
        if (representation) {
          const locators = [
            representation.base,
            representation.regionSet,
            representation.animationProfile,
            ...(representation.parts ?? []).map((part) => part.mesh),
          ].filter((value): value is string => typeof value === 'string' && !!value);
          const dependencies: Ref[] = [];
          const seen = new Set<string>();
          let validDefault = Boolean(gatewayManifest && manifestBindings);
          for (const locator of locators) {
            let resolved: string;
            try {
              resolved = resourceId(locator);
            } catch {
              continue;
            }
            if (resolved.startsWith('engine:')) continue;
            if (!gatewayManifest || !manifestBindings) {
              // Local/legacy worlds use their client/runtime-authored default.
              validDefault = false;
              dependencies.length = 0;
              break;
            }
            const candidates = manifestBindings.refsById.get(resolved) ?? [];
            const exact = playerPin?.dependencies.find((dep) => dep.id === resolved) ??
              (candidates.length === 1 ? candidates[0] : undefined);
            if (!exact) {
              diagnostics.push(
                `rpg.player representation model "${locator}" is ambiguous or missing from the environment manifest`,
              );
              validDefault = false;
              dependencies.length = 0;
              break;
            }
            const pinned = reference(exact);
            const descriptor = manifestBindings.descriptorsByRef.get(
              runtimeRefKey(pinned),
            );
            const expectedKind =
              representation.regionSet === locator
                ? 'model-regions'
                : representation.rigCalibration === locator
                  ? 'rig-calibration'
                  : representation.animationProfile === locator
                    ? 'animation-profile'
                    : 'model';
            if (
              !descriptor ||
              descriptor.kind !== expectedKind ||
              descriptor.audience !== 'client'
            ) {
              diagnostics.push(
                `rpg.player representation reference "${locator}" must be a client-visible ${expectedKind} resource`,
              );
              validDefault = false;
              dependencies.length = 0;
              break;
            }
            if (!seen.has(`${descriptor.id}@${descriptor.revision}`)) {
              seen.add(`${descriptor.id}@${descriptor.revision}`);
              dependencies.push(
                reference({
                  id: descriptor.id,
                  revision: descriptor.revision,
                  ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
                }),
              );
            }
          }
          if (validDefault && diagnostics.length === 0) {
            appearanceDefault = { representation, dependencies };
          }
        }
      } catch (error) {
        diagnostics.push(`rpg.player representation: ${(error as Error).message}`);
      }
    }
  }
  try {
    const agentConfigs: Record<string, AiAgentConfig> = {};
    for (const [group, records] of Object.entries(rpgCatalog ?? {})) {
      if (group === 'player' || !records || typeof records !== 'object') continue;
      for (const [id, definition] of Object.entries(records as Record<string, { ai?: AiAgentConfig }>)) {
        if (definition?.ai) agentConfigs[`rpg.${group}.${id}`] = definition.ai;
      }
    }
    validateZoneAi(mergedZone, { agentConfigs });
  } catch (e) {
    diagnostics.push('AI content: ' + (e as Error).message);
  }
  if (gatewayManifest && manifestBindings) {
    const bindings = manifestBindings;
    const runtimeResolve = await runtimeRepresentationResolver(bindings, resources);
    const rewriteId = (
      id: string,
      field: string,
      deps?: readonly Ref[],
    ): string => {
      try {
        const local = field === 'script' ? originalScriptIds : originalAssetIds;
        return resolveRuntimeHandle(bindings, id, deps, local) ?? id;
      } catch (error) {
        diagnostics.push(`Runtime reference ${field} "${id}": ${(error as Error).message}`);
        return id;
      }
    };
    const runtimeLibraries = serverLibraries.map((library) => {
      const dependencies = serverLibraryDeps.get(library);
      const rewrite = (id: string, field: string, deps?: readonly Ref[]) =>
        rewriteId(id, field, deps ?? dependencies);
      const next = structuredClone(library);
      if (next.rpg.trim()) {
        next.rpg = rewriteRpgRepresentations(next.rpg, rewrite, runtimeResolve);
      }
      if (next.prefabs) {
        for (const [id, prefab] of Object.entries(next.prefabs)) {
          const rewritten = rewritePrefabReferences(
            prefab,
            dependencies ? { dependencies } : undefined,
            rewriteId,
          );
          for (const node of rewritten.nodes) {
            materializeRepresentation(node, runtimeResolve);
          }
          next.prefabs[id] = rewritten;
        }
      }
      return next;
    });
    const baseZone = zone.rpg?.trim()
      ? { ...zone, rpg: rewriteRpgRepresentations(zone.rpg, rewriteId, runtimeResolve) }
      : zone;
    mergedZone = runtimeLibraries.length
      ? applyLibraries(baseZone, runtimeLibraries)
      : baseZone;
    for (const [id, prefab] of Object.entries(mergedZone.prefabs)) {
      const dependencies = prefabDependencies.get(id);
      const rewritten = rewritePrefabReferences(
        prefab,
        dependencies ? { dependencies } : undefined,
        rewriteId,
      );
      for (const node of rewritten.nodes) {
        materializeRepresentation(node, runtimeResolve);
      }
      mergedZone.prefabs[id] = rewritten;
    }
    mergedZone.entities = mergedZone.entities.map((entity) => {
      const dependencies = entity.prefab ? prefabDependencies.get(entity.prefab) : undefined;
      return rewriteNodeReferences(
        entity,
        dependencies ? { dependencies } : undefined,
        rewriteId,
      );
    });
    const syncedRuntime = syncAllPrefabInstances(mergedZone);
    if (syncedRuntime.changed) mergedZone.entities = syncedRuntime.entities;
    for (const entity of mergedZone.entities) {
      materializeRepresentation(entity, runtimeResolve);
    }
    if (config.space?.pocket) validatePocket(mergedZone, config.space, undefined, true);
  }
  const scriptDigests = new Map<string, string>();
  for (const [id, script] of Object.entries(mergedZone.scripts)) {
    scriptDigests.set(id, await sha256(new Blob([script.source])));
  }
  const animationProfiles = new Map<string, AnimationProfile>();
  const uiActions = new Map<string, Readonly<Record<string, UiActionContract>>>();
  const modelClipDurations = new Map<string, Record<string, number>>();
  const registerModelDurations = (descriptor: Descriptor, handle?: string) => {
    const clips = descriptor.capabilities?.gltf?.clips;
    if (!clips?.length) return;
    const map: Record<string, number> = {};
    for (const clip of clips) {
      if (clip.name && typeof clip.duration === 'number' && Number.isFinite(clip.duration) && clip.duration >= 0) {
        map[clip.name] = clip.duration;
      }
    }
    if (!Object.keys(map).length) return;
    modelClipDurations.set(`${descriptor.id}@${descriptor.revision}`, map);
    if (!modelClipDurations.has(descriptor.id)) modelClipDurations.set(descriptor.id, map);
    if (handle) modelClipDurations.set(handle, map);
  };
  for (const descriptor of resources.listAll('model')) {
    const handle = manifestBindings?.handlesByRef.get(`${descriptor.id}@${descriptor.revision}`);
    registerModelDurations(descriptor, handle);
  }
  for (const descriptor of resources.listAll('animation-profile')) {
    try {
      const parsed = parseAnimationProfileResourcePayload(
        await (await resources.read(descriptor)).text(),
        descriptor.id,
      );
      const handle = manifestBindings?.handlesByRef.get(`${descriptor.id}@${descriptor.revision}`);
      animationProfiles.set(`${descriptor.id}@${descriptor.revision}`, parsed);
      if (!animationProfiles.has(descriptor.id)) animationProfiles.set(descriptor.id, parsed);
      if (handle) animationProfiles.set(handle, parsed);
    } catch {
      // Invalid profile diagnostics are already recorded above.
    }
  }
  for (const descriptor of resources.listAll('ui')) {
    try {
      const parsed = parseUiResourcePayload(
        await (await resources.read(descriptor)).text(),
        descriptor.id,
      );
      const handle = manifestBindings?.handlesByRef.get(`${descriptor.id}@${descriptor.revision}`);
      uiActions.set(`${descriptor.id}@${descriptor.revision}`, parsed.actions);
      if (!uiActions.has(descriptor.id)) uiActions.set(descriptor.id, parsed.actions);
      if (handle) uiActions.set(handle, parsed.actions);
    } catch {
      // Invalid UI diagnostics are already recorded above.
    }
  }
  if (diagnostics.length) {
    throw new ValidationError(`Validation failed for world "${config.id}"`, diagnostics);
  }
  return {
    zone: mergedZone,
    scriptDigests,
    publicExits,
    revision: gatewayManifest?.revision ?? (await sha256(file)),
    ...(gatewayManifest
      ? {
          environmentRevision: gatewayManifest.revision,
          environment: { worldId: gatewayManifest.worldId, revision: gatewayManifest.revision },
        }
      : {}),
    catalogs,
    downloads,
    root,
    engineContent: engineContent.ref,
    appearanceDefault,
    runtimeBindings: manifestBindings,
    animationProfiles,
    uiActions,
    modelClipDurations,
  };
}
export type Content = Awaited<ReturnType<typeof prepare>>;
