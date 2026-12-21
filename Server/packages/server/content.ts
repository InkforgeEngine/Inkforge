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

export type PrepareOptions = {
  worldsDir?: string;
  assetsDir?: string;
  sharedAssets?: readonly Collection[];
};

export async function prepare(config: ZoneConfig, options: PrepareOptions = {}) {
  const worldPath = options.worldsDir ? resolveWorldFile(options.worldsDir, config.file) : config.file;
  const file = new Blob([await Bun.file(worldPath).arrayBuffer()]);
  const zone = await decode(file);
  check(
    zone.id === config.id && zone.terrain.sample(zone.spawns.start.x, zone.spawns.start.z),
    'Invalid zone or spawn ' + config.id,
  );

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
      throw Error(`Duplicate explicit pack catalog "${col.catalog.id}" in zone "${config.id}"`);
    }
    const existing = combined.get(col.catalog.id);
    if (existing && existing.catalog.revision !== col.catalog.revision) {
      throw Error(
        `Conflicting catalog "${col.catalog.id}" revisions (${existing.catalog.revision} vs ${col.catalog.revision})`,
      );
    }
    explicitPacks.push(col);
    explicitIds.add(col.catalog.id);
    // Explicit zone pack overrides an identical auto-discovered catalog reference.
    combined.set(col.catalog.id, col);
  }

  const ordered = orderCollections([...combined.values()]);
  const resources = new Resources(),
    catalogs = new Map<string, Catalog>(),
    downloads = new Map<string, () => Promise<Blob>>();
  const resourceOwner = new Map<ResourceId, Collection>();
  const base = await foundation();
  resources.mount(base);
  for (const d of base.catalog.resources) resourceOwner.set(d.id, base);

  for (const col of ordered) {
    resources.mount(col);
    for (const d of col.catalog.resources) {
      check(d.audience === 'client' && d.sha256);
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
    catalogs.set(catalog.id, catalog);
    for (const d of catalog.resources) {
      check(d.audience === 'client' && d.sha256);
      downloads.set(d.sha256, () => collection.read(d));
    }
  }

  // Always expose explicitly declared zone packs to preserve existing behavior.
  for (const col of explicitPacks) expose(col);

  const dependencies = (config.dependencies ?? []).map((id) =>
    reference(resources.describe(resourceId(id))),
  );
  // Expose only the auto-discovered catalogs actually needed by this zone's dependency graph.
  for (const dep of dependencies) {
    for (const item of resources.plan(dep)) {
      const owner = resourceOwner.get(item.id);
      if (owner && owner.catalog.id !== 'engine:foundation') expose(owner);
    }
  }

  // Server metadata and private routes never enter the client document.
  const data = clientZone({
    ...zone,
    entities: zone.entities.map((e) => (e.scripts.length ? { ...e, interactive: true } : e)),
    metadata: zone.metadata.project === 'vale' ? { project: 'vale' } : {},
    transitions: {},
  });
  const revision = await sha256(data);
  const root = { id: resourceId('world:zones/' + zone.id), revision };
  const zoneCollection = await publish(
    { id: resourceId('world:packages/' + zone.id), revision },
    [{ ...root, kind: 'zone', audience: 'client', data, dependencies }],
    Array.from(catalogs.values(), reference).concat({ id: 'engine:foundation', revision: '1' }),
  );
  resources.mount(zoneCollection);
  catalogs.set(zoneCollection.catalog.id, zoneCollection.catalog);
  for (const d of zoneCollection.catalog.resources) {
    check(d.audience === 'client' && d.sha256);
    downloads.set(d.sha256, () => zoneCollection.read(d));
  }

  for (const dep of dependencies) Object.assign(zone, await importContent(zone, resources, dep));
  const publicExits = config.publicExits ?? [];
  for (const key of publicExits)
    check(
      /^[a-zA-Z0-9_-]{1,64}$/.test(key) && Object.hasOwn(zone.transitions, key),
      'Unknown exit ' + key,
    );
  const approved = new Set<string>();
  for (const [id, script] of Object.entries(zone.scripts)) {
    if (script.audience === 'server' && script.profile !== 'restricted' && !zone.imports?.[id]) {
      const digest = await sha256(new Blob([script.source]));
      check(config.approve?.includes(digest), 'Unapproved server script ' + id + ' ' + digest);
      approved.add(id);
    }
  }
  return { zone, approved, publicExits, revision: await sha256(file), catalogs, downloads, root };
}
export type Content = Awaited<ReturnType<typeof prepare>>;
