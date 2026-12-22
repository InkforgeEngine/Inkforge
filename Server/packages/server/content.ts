import { validatePocket } from '@inkforge/shared/pocket';
import { support } from '../../../src/engine/surfaces';
import { SceneData } from '../../../src/engine/scene';
import { parseCatalog, validateBindings } from '../../../src/engine/gameplay/catalog';
import {
  applyLibraries,
  clientLibrary,
  parseLibrary,
  rememberLibraries,
  type GameLibrary,
} from '../../../src/engine/gameplay/library';
import { decode } from '../../../src/engine/world';
import { clientZone, importContent } from '../../../src/resources/project';
import { openAssetPack, orderCollections } from '../../../src/resources/directory';
import { foundation } from '../../../src/resources/foundation';
import { Resources } from '../../../src/resources/resolver';
import { publish } from '../../../src/resources/publication';
import {
  reference,
  resourceId,
  sha256,
  type Catalog,
  type Collection,
  type ResourceId,
} from '../../../src/resources/catalog';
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
  extraApprovals?: readonly string[];
};

export async function prepare(config: ZoneConfig, options: PrepareOptions = {}) {
  const diagnostics: string[] = [];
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

  const ordered = orderCollections([...combined.values()]);
  const resources = new Resources('server'),
    catalogs = new Map<string, Catalog>(),
    downloads = new Map<string, () => Promise<Blob>>();
  const resourceOwner = new Map<ResourceId, Collection>();
  const base = await foundation();
  resources.mount(base);
  for (const d of base.catalog.resources) resourceOwner.set(d.id, base);

  for (const col of ordered) {
    resources.mount(col);
    for (const d of col.catalog.resources) {
      check(d.kind === 'library' || d.kind === 'script' || (d.audience === 'client' && d.sha256));
      resourceOwner.set(d.id, col);
    }
  }

  function expose(collection: Collection) {
    const catalog = collection.catalog;
    if (catalogs.has(catalog.id) || catalog.id === 'engine:foundation') return;
    for (const req of catalog.requires) {
      const parent = combined.get(req.id);
      if (parent) expose(parent);
    }
    const clientResources = catalog.resources.filter((d) => d.audience === 'client' && d.sha256);
    if (!clientResources.length) return;
    catalogs.set(catalog.id, { ...catalog, resources: clientResources });
    for (const d of clientResources) {
      downloads.set(d.sha256!, () => collection.read(d));
    }
  }

  for (const col of explicitPacks) expose(col);

  const dependencies = (config.dependencies ?? []).map((id) =>
    reference(resources.describe(resourceId(id))),
  );
  for (const dep of dependencies) {
    for (const item of resources.plan(dep)) {
      const owner = resourceOwner.get(item.id);
      if (owner && owner.catalog.id !== 'engine:foundation') expose(owner);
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
    Array.from(catalogs.values(), reference).concat({ id: 'engine:foundation', revision: '1' }),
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
  const publicExits = config.publicExits ?? [];
  for (const key of publicExits) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key) || !Object.hasOwn(mergedZone.transitions, key)) {
      diagnostics.push(`Unknown or invalid public exit "${key}"`);
    }
  }

  if (mergedZone.rpg !== undefined) {
    try {
      validateBindings(parseCatalog(mergedZone.rpg), mergedZone);
    } catch (e) {
      diagnostics.push('RPG catalog: ' + (e as Error).message);
    }
  }
  const allowedDigests = new Set([...(config.approve ?? []), ...(options.extraApprovals ?? [])]);
  const approved = new Set<string>();
  for (const [id, script] of Object.entries(mergedZone.scripts)) {
    if (
      (script.audience === 'server' || script.audience === 'shared') &&
      script.profile !== 'restricted' &&
      !mergedZone.imports?.[id]
    ) {
      const digest = await sha256(new Blob([script.source]));
      if (!allowedDigests.has(digest)) {
        diagnostics.push(`Unapproved server script "${id}" (${digest})`);
      } else {
        approved.add(id);
      }
    }
  }
  if (diagnostics.length) {
    throw new ValidationError(`Validation failed for world "${config.id}"`, diagnostics);
  }
  return {
    zone: mergedZone,
    approved,
    publicExits,
    revision: await sha256(file),
    catalogs,
    downloads,
    root,
  };
}
export type Content = Awaited<ReturnType<typeof prepare>>;
