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
import { clientZone, importContent } from '../../../src/resources/project';
import { openAssetPack, orderCollections } from '../../../src/resources/directory';
import { foundation } from '../../../src/resources/foundation';
import { Resources } from '../../../src/resources/resolver';
import { publish } from '../../../src/resources/publication';
import {
  reference,
  resourceId,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type Descriptor,
  type ResourceId,
} from '../../../src/resources/catalog';
import {
  emptyEngineContentRuntime,
  type EngineContentRuntime,
} from '../../../src/resources/engineContent';
import { check } from '@inkforge/shared/protocol';
import { resolvePackPath, resolveWorldFile } from '@inkforge/shared/settings';
import type { ZoneConfig } from '@inkforge/shared/deployment';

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
   * closure of explicitly configured packs. When omitted, the legacy ambient
   * asset directory path remains for R2 migration.
   */
  contentScope?: ContentScope;
};

async function validateEngineReferences(
  nodes: readonly { mesh?: string }[],
  label: string,
  resources: Resources,
  diagnostics: string[],
  localAssets: Record<string, unknown> = {},
) {
  for (const [index, node] of nodes.entries()) {
    const mesh = node.mesh;
    if (typeof mesh !== 'string' || !mesh) continue;
    if (Object.hasOwn(localAssets, mesh)) continue;
    if (!/^[a-z][a-z0-9.-]*:/i.test(mesh)) continue;
    try {
      const descriptor = resources.describe(mesh);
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

async function validateRepresentationReferences(
  representation: ModelRepresentation | undefined | null,
  label: string,
  resources: Resources,
  localAssets: Record<string, unknown>,
  diagnostics: string[],
) {
  if (!representation) return;
  const references: { field: string; mesh: string }[] = [];
  if (representation.base) references.push({ field: 'base', mesh: representation.base });
  for (const [index, part] of (representation.parts ?? []).entries()) {
    references.push({ field: `parts[${index}].mesh`, mesh: part.mesh });
  }
  for (const { field, mesh } of references) {
    if (Object.hasOwn(localAssets, mesh)) {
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
      const descriptor = resources.describe(mesh);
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
  const worldPath = options.worldsDir ? resolveWorldFile(options.worldsDir, config.file) : config.file;
  const file = new Blob([await Bun.file(worldPath).arrayBuffer()]);
  let zone;
  try {
    zone = await decode(file);
  } catch (err) {
    throw new ValidationError('Failed to decode world file', [(err as Error).message]);
  }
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

  for (const col of options.sharedAssets ?? []) {
    combined.set(col.catalog.id, col);
  }
  for (const packRef of config.packs ?? []) {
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

  if (options.contentScope) {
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
  for (const col of explicitPacks) await expose(col);

  const dependencies = (config.dependencies ?? []).map((id) =>
    reference(resources.describe(resourceId(id))),
  );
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
  const clientLibResources: {
    id: ResourceId;
    revision: string;
    kind: 'library';
    audience: 'client';
    data: Blob;
    dependencies: ReturnType<typeof reference>[];
  }[] = [];
  const zoneDeps = [...dependencies];
  for (const libRef of zone.libraryRefs ?? []) {
    try {
      const desc = resources.describe(resourceId(libRef));
      if (desc.kind !== 'library') {
        diagnostics.push(`Library ref "${libRef}" is not a library resource`);
        continue;
      }
      const raw = await (await resources.read(desc)).text();
      const lib = parseLibrary(raw);
      serverLibraries.push(lib);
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

  // Server metadata and private routes never enter the client document.
  const data = clientZone({
    ...zone,
    entities: zone.entities.map((e) =>
      e.transfer
        ? {
            ...e,
            interactive: true,
            interactions: e.interactions?.length ? e.interactions : [{ id: 'travel', label: 'Travel' }],
          }
        : e.scripts.length || e.interactions?.length || e.npc
          ? { ...e, interactive: true }
          : e,
    ),
    metadata: zone.metadata.project === 'vale' ? { project: 'vale' } : {},
    transitions: {},
  });
  const revision = await sha256(data);
  const root = { id: resourceId('world:zones/' + zone.id), revision };
  const zoneCollection = await publish(
    { id: resourceId('world:packages/' + zone.id), revision },
    [...clientLibResources, { ...root, kind: 'zone', audience: 'client', data, dependencies: zoneDeps }],
    Array.from(catalogs.values(), reference).concat(
      { id: 'engine:foundation', revision: '1' },
      engineContent.ref,
    ),
  );
  resources.mount(zoneCollection);
  catalogs.set(zoneCollection.catalog.id, zoneCollection.catalog);
  for (const d of zoneCollection.catalog.resources) {
    check(d.audience === 'client' && d.sha256);
    downloads.set(d.sha256, () => zoneCollection.read(d));
  }

  for (const dep of dependencies) {
    try {
      Object.assign(zone, await importContent(zone, resources, dep));
    } catch (err) {
      diagnostics.push(`Dependency ${dep.id} failed: ${(err as Error).message}`);
    }
  }
  const mergedZone = serverLibraries.length ? applyLibraries(zone, serverLibraries) : zone;
  if (serverLibraries.length) rememberLibraries(mergedZone, serverLibraries);
  const syncedInstances = syncAllPrefabInstances(mergedZone);
  if (syncedInstances.changed) mergedZone.entities = syncedInstances.entities;
  await validateEngineReferences(
    mergedZone.entities,
    'entity',
    resources,
    diagnostics,
    mergedZone.assets,
  );
  for (const entity of mergedZone.entities) {
    if (entity.representation === undefined) continue;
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
    );
  }
  for (const [id, prefab] of Object.entries(mergedZone.prefabs)) {
    await validateEngineReferences(
      prefab.nodes,
      `prefab ${id} node`,
      resources,
      diagnostics,
      mergedZone.assets,
    );
    for (const [index, node] of prefab.nodes.entries()) {
      if (node.representation === undefined) continue;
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
      );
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
  if (rpgCatalog) {
    await validateRepresentationReferences(
      rpgCatalog.player.representation,
      'rpg.player representation',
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
  const scriptDigests = new Map<string, string>();
  for (const [id, script] of Object.entries(mergedZone.scripts)) {
    scriptDigests.set(id, await sha256(new Blob([script.source])));
  }
  if (diagnostics.length) {
    throw new ValidationError(`Validation failed for world "${config.id}"`, diagnostics);
  }
  return {
    zone: mergedZone,
    scriptDigests,
    publicExits,
    revision: await sha256(file),
    catalogs,
    downloads,
    root,
    engineContent: engineContent.ref,
  };
}
export type Content = Awaited<ReturnType<typeof prepare>>;
