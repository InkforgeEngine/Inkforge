import { expect, test } from 'bun:test';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { diskCache } from '../desktop/cache';
import { DownloadCache } from '../src/resources/cache';
import { centerSolidNodes } from '../tools/content/prepare';
import {
  collection,
  discover,
  forClients,
  reference,
  sha256,
  validateCatalog,
  type Collection,
  type Descriptor,
  resourceId,
  type Ref,
  type Draft,
} from '../src/resources/catalog';
import { publish, stageRevision, type RevisionStore } from '../src/resources/publication';
import { Resources } from '../src/resources/resolver';
import {
  clientZone,
  getScriptDigests,
  importContent,
  loadPublishedZone,
  projectZones,
  zoneId,
} from '../src/resources/project';
import { foundation } from '../src/resources/foundation';
import { openPack, writePack } from '../src/resources/zip';
import { entity, instantiate } from '../src/engine/scene';
import { encode, decode } from '../src/engine/world';
import { buildPack } from '../tools/pack';

const ref = (name: string): Ref => ({ id: resourceId('test:' + name), revision: '1' });
const draft = (name: string, source: string, dependencies: Ref[] = []): Draft => ({
  ...ref(name),
  audience: 'client',
  kind: 'script',
  data: new Blob([source]),
  dependencies,
});
const starter = () => decode(Bun.file('public/starter.inkforge'));

test('download cache gives each coalesced caller its own deadline', async () => {
  const source = await publish(ref('deadline'), [draft('asset', 'deadline bytes')]);
  const descriptor = source.catalog.resources[0]!;
  const cache = new DownloadCache(async (action) => ({ limit: 1024, used: 0, count: 0 }));
  const expected = new Blob(['deadline bytes']);
  let release!: (value: Blob) => void;
  let downloads = 0;
  const flight = new Promise<Blob>((resolve) => (release = resolve));
  const download = () => {
    downloads++;
    return flight;
  };

  const short = cache.fetch(descriptor, download, 10);
  const long = cache.fetch(descriptor, download, 1000);
  await expect(short).rejects.toThrow(/timed out after 10 ms/);
  const later = cache.fetch(descriptor, download, 1000);
  expect(downloads).toBe(1);
  release(expected);
  await expect(long).resolves.toBe(expected);
  await expect(later).resolves.toBe(expected);
});

test('content collider centers include source glTF offsets', () => {
  const bounds = { min: [3, 0, -4] as [number, number, number], max: [7, 2, 2] as [number, number, number] };
  const centered = centerSolidNodes(
    [{ x: -0.5, y: 2, z: 0.25, solid: { width: 1, height: 1, depth: 1, color: '#000' } }],
    bounds,
  );
  expect(centered[0]).toMatchObject({ x: 4.5, y: 2, z: -0.75 });
});

test('catalog validation, collisions, cycle detection and atomic failure', async () => {
  for (const id of ['thing', '../a', 'x:foo/../bar', 'a:b:c', 'a:/x', 'a:C:\\x'])
    expect(() => resourceId(id)).toThrow();
  const resources = new Resources();
  const bad = await publish(ref('pack'), [draft('b', 'b', [ref('a')]), draft('a', 'a', [ref('b')])]);
  expect(() => resources.mount(bad)).toThrow(/Cyclic/);
  expect(resources.list()).toHaveLength(0);
  const a = await publish(ref('one'), [draft('a', 'a')]);
  const b = await publish(ref('two'), [draft('b', 'b', [ref('a')])], [ref('one')]);
  expect(() => resources.mount(b)).toThrow(/Required collection/);
  resources.mount(a);
  const missing = await publish(ref('three'), [draft('c', 'c', [ref('a')])]);
  expect(() => resources.mount(missing)).toThrow(/Undeclared/);
  resources.mount(b);
  expect(resources.plan(ref('b')).map((d) => d.id)).toEqual(['test:a', 'test:b']);
  expect(() => resources.describe({ ...ref('a'), revision: '2' })).toThrow();
  expect(() => resources.describe({ ...ref('a'), sha256: '0'.repeat(64) })).toThrow();
  const collision = await publish(ref('other'), [draft('a', 'new')]);
  expect(() => resources.mount(collision)).toThrow(/collision/);
  let text = 'working';
  resources.mount(
    projectZones(['demo'], async () => new Blob([text])),
    { editable: true },
  );
  expect(await (await resources.read(zoneId('demo'))).text()).toBe('working');
  text = 'changed';
  expect(await (await resources.read(zoneId('demo'))).text()).toBe('changed');
});

test('remote discovery is lazy, retries corrupt payloads and isolates decoded copies', async () => {
  const source = await publish(ref('world'), [draft('s', 'abc'), draft('other', 'unused')]);
  let reads = 0;
  const remote = await discover(
    {
      catalog: async () => source.catalog,
      download: async (r) => (++reads === 1 ? new Blob(['bad']) : source.read(r)),
    },
    ref('world'),
  );
  const resources = new Resources();
  resources.mount(remote);
  expect(reads).toBe(0);
  await expect(resources.read(ref('s'))).rejects.toThrow(/Hash mismatch/);
  const decode = async ({ data }: { data: Blob }) => ({ text: await data.text() });
  const [a, b] = await Promise.all([
    resources.decode(ref('s'), decode),
    resources.decode(ref('s'), decode),
  ]);
  a.text = 'dirty';
  expect(b.text).toBe('abc');
  expect(reads).toBe(2);
});

test('desktop download cache survives reopen, enforces LRU and verifies disk and network bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-cache-'));
  const path = join(dir, 'test.sqlite');
  let db = diskCache(path);
  try {
    const source = await publish(ref('world'), [
      draft('a', 'abc'),
      draft('b', 'xyz'),
      draft('c', '123'),
      draft('big', 'toolarge'),
    ]);
    const [a, b, c, big] = source.catalog.resources;
    let cache = new DownloadCache(db.store),
      reads = 0;
    const mount = async () => {
      const resources = new Resources();
      resources.mount(
        await discover(
          {
            catalog: async () => source.catalog,
            download: async (r) => {
              reads++;
              return source.read(r);
            },
          },
          ref('world'),
          cache,
        ),
      );
      return resources;
    };
    await cache.resize(6);
    await (await mount()).read(a);
    await (await mount()).read(b);
    db.close();
    db = diskCache(path);
    cache = new DownloadCache(db.store);
    expect(await cache.stats()).toMatchObject({ limit: 6, used: 6, count: 2 });
    await (await mount()).read(a);
    expect(reads).toBe(2);
    await (await mount()).read(c);
    expect((await db.store({ op: 'get', key: b.sha256! })).data).toBeUndefined();
    await db.store({ op: 'put', key: a.sha256!, data: new Blob(['bad']) });
    await (await mount()).read(a);
    expect(reads).toBe(4);
    await expect(cache.fetch(b, async () => new Blob(['bad']))).rejects.toThrow(/Hash/);
    expect((await cache.resize(3)).count).toBe(1);
    await (await mount()).read(big);
    expect((await cache.stats()).used).toBe(3);
    await cache.clear();
    expect((await cache.stats()).used).toBe(0);
    await cache.resize(0);
    await (await mount()).read(a);
    expect((await cache.stats()).count).toBe(0);
    await expect(cache.resize(-1)).rejects.toThrow();
  } finally {
    db.close();
    await rm(path);
    await rmdir(dir);
  }
});

test('desktop diskCache uses WAL, skips writes on cache misses, and handles 100 cold get+put cycles quickly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-cache-wal-'));
  const path = join(dir, 'wal.sqlite');
  let db = diskCache(path);
  try {
    const keys = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(64, '0'));
    // Cold misses must not leave index rows or incur write transactions.
    for (const key of keys) {
      expect((await db.store({ op: 'get', key })).data).toBeUndefined();
    }
    expect(await db.store({ op: 'stats' })).toMatchObject({ count: 0, used: 0 });

    const payload = new Blob([new Uint8Array(4096).fill(7)]);
    const start = performance.now();
    for (const key of keys) {
      expect((await db.store({ op: 'get', key })).data).toBeUndefined();
      await db.store({ op: 'put', key, data: payload });
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2000);
    expect(await db.store({ op: 'stats' })).toMatchObject({ count: 100, used: 100 * 4096 });

    db.close();
    db = diskCache(path);
    expect(await db.store({ op: 'stats' })).toMatchObject({ count: 100, used: 100 * 4096 });
    const hit = await db.store({ op: 'get', key: keys[0]! });
    expect(hit.data?.size).toBe(4096);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ZIP imports just the declared closure, preserving pins and distinct live instances', async () => {
  const pack = await openPack(await buildPack('examples/beacons'));
  expect(JSON.stringify(pack.catalog)).not.toContain('file');
  const resources = new Resources();
  expect(() => resources.mount(pack)).toThrow(/Required collection/);
  resources.mount(await foundation());
  resources.mount(pack);
  const key = 'workshop:prefabs/beacon';
  const zone = await starter();
  const content = await importContent(zone, resources, key);
  expect(zone.prefabs[key]).toBeUndefined();
  expect(content.imports?.['engine:models/plinth']).toBeUndefined();
  expect(content.imports?.[key].sha256).toHaveLength(64);
  expect(content.scripts['workshop:scripts/pulse'].profile).toBe('restricted');
  const prefab = content.prefabs[key];
  const a = instantiate(prefab, { x: 2 }, key),
    b = instantiate(prefab, { x: 5 }, key);
  a[0].scripts[0].props.seconds = 9;
  expect(b[0].scripts[0].props.seconds).toBe(2);
  expect(a[0].id).not.toEqual(b[0].id);
  const saved = await decode(encode({ ...zone, ...content, entities: [...a, ...b] }));
  expect(saved.imports).toEqual(content.imports);
  expect(saved.entities[0].transform.x).toBe(2);
  const bad = await publish(ref('broken'), [{ ...draft('p', JSON.stringify(prefab)), kind: 'prefab' }]);
  resources.mount(bad);
  await expect(importContent(zone, resources, ref('p'))).rejects.toThrow(/declared/);
  await expect(writePack(collection(bad.catalog, async () => new Blob(['broken'])))).rejects.toThrow(
    /Invalid published/,
  );
});

test('private scripts, pins and attachments stay out of published client catalogs and zone bytes', async () => {
  const zone = await starter();
  const node = entity('Gate');
  node.scripts = [{ script: 'private', props: {} }];
  node.transfer = { key: 'secret_exit', zone: 'other', spawn: 'entry' };
  zone.entities = [node];
  zone.prefabs = { gate: { name: 'Gate', nodes: [node] } };
  zone.scripts = {
    private: { source: 'TOP_SECRET', defaults: {}, audience: 'server' },
    view: { source: 'return {}', defaults: {} },
  };
  zone.imports = { private: ref('private') };
  expect(await encode(zone).text()).toContain('TOP_SECRET');
  expect(await encode(zone).text()).toContain('"transfer"');
  const clientBytes = await clientZone(zone).text();
  expect(clientBytes).not.toContain('private');
  expect(clientBytes).not.toContain('"transfer"');
  expect(clientBytes).not.toContain('"marker"');
  const revision = await publish(ref('world'), [
    { ...draft('zone', ''), kind: 'zone', data: encode(zone) },
    { ...draft('private', 'TOP_SECRET'), audience: 'server' },
  ]);
  const client = forClients(revision);
  expect(client.catalog.resources.length).toBe(1);
  await expect(client.read(ref('private'))).rejects.toThrow();
  await expect(writePack(revision)).rejects.toThrow();
  expect(await (await client.read(ref('zone'))).text()).not.toContain('TOP_SECRET');
  const resources = new Resources();
  resources.mount(client);
  const projection = await loadPublishedZone(resources, ref('zone'));
  expect(projection.entities[0].scripts).toEqual([]);
  expect(projection.prefabs.gate.nodes[0].scripts).toEqual([]);
  expect(getScriptDigests(projection).view).toMatch(/^[0-9a-f]{64}$/);
  const invalid = await publish(ref('bad'), [
    draft('client', '', [ref('private')]),
    { ...draft('private', 'secret'), audience: 'server' },
  ]);
  expect(() => forClients(invalid)).toThrow();
});
test('a server stages verified snapshots, rejects altered bytes and distributes only client entries', async () => {
  const backing = new Map<string, Collection>();
  const store: RevisionStore = {
    async save(snapshot) {
      const key = snapshot.catalog.id + '@' + snapshot.catalog.revision;
      if (backing.has(key)) throw Error('Immutable revision');
      backing.set(key, snapshot);
    },
    async open(ref) {
      const snapshot = backing.get(ref.id + '@' + ref.revision);
      if (!snapshot) throw Error('Missing revision');
      return snapshot;
    },
  };
  const id = ref('collection');
  const publication = await publish(id, [
    draft('visual', 'abc'),
    { ...draft('logic', 'hidden'), audience: 'server' },
  ]);
  const invalid = collection(publication.catalog, async () => new Blob(['bad']));
  await expect(stageRevision(invalid)).rejects.toThrow(/Hash mismatch/);
  await store.save(await stageRevision(publication));
  await expect(store.save(publication)).rejects.toThrow(/Immutable/);
  const snapshot = await store.open(id);
  expect(await (await snapshot.read(ref('logic'))).text()).toBe('hidden');
  const client = forClients(snapshot);
  expect(client.catalog.resources.map((d) => d.id)).toEqual(['test:visual']);
  await expect(client.read(ref('logic'))).rejects.toThrow();
});
test('a ZIP cannot introduce path traversal or an unindexed side file', async () => {
  const { ZipWriter, BlobReader, BlobWriter } = await import('@zip.js/zip.js');
  for (const member of ['../escape', 'extra.lua']) {
    const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
    const source = await publish(ref('zip'), []);
    await writer.add('manifest.json', new BlobReader(new Blob([JSON.stringify(source.catalog)])));
    await writer.add(member, new BlobReader(new Blob(['test'])));
    await expect(openPack(await writer.close())).rejects.toThrow(/Unsafe|Unindexed/);
  }
});
test('decoded resource cache key includes exact dependency closure when root bytes stay identical', async () => {
  const root = new Blob(['identical-root-bytes']);
  const rootSha = await sha256(root);
  const depA = new Blob(['dependency-a']);
  const depB = new Blob(['dependency-b']);
  const depASha = await sha256(depA);
  const depBSha = await sha256(depB);
  const depARef = reference({ id: resourceId('test:dep'), revision: '1', sha256: depASha });
  const depBRef = reference({ id: resourceId('test:dep'), revision: '2', sha256: depBSha });
  const rootRef = reference({ id: resourceId('test:root'), revision: '1', sha256: rootSha });
  const catalogA = validateCatalog({
    format: 1,
    id: resourceId('test:closure-cache'),
    revision: '1',
    requires: [],
    resources: [
      {
        id: resourceId('test:dep'),
        kind: 'script',
        revision: '1',
        audience: 'client',
        sha256: depASha,
        size: depA.size,
        dependencies: [],
      },
      {
        id: resourceId('test:root'),
        kind: 'model',
        revision: '1',
        audience: 'client',
        sha256: rootSha,
        size: root.size,
        dependencies: [depARef],
      },
    ],
  });
  const catalogB = validateCatalog({
    ...catalogA,
    revision: '2',
    resources: [
      {
        id: resourceId('test:dep'),
        kind: 'script',
        revision: '2',
        audience: 'client',
        sha256: depBSha,
        size: depB.size,
        dependencies: [],
      },
      {
        id: resourceId('test:root'),
        kind: 'model',
        revision: '1',
        audience: 'client',
        sha256: rootSha,
        size: root.size,
        dependencies: [depBRef],
      },
    ],
  });
  const resources = new Resources('client');
  const first = collection(catalogA, async (ref) =>
    ref.id === 'test:dep' ? depA : root,
  );
  const second = collection(catalogB, async (ref) =>
    ref.id === 'test:dep' ? depB : root,
  );
  resources.mount(first);
  const keyA = resources.closureKey(rootRef);
  const decoder = async ({ descriptor }: { descriptor: Descriptor }) =>
    resources.closureKey(descriptor);
  const decodedA = await resources.decode(rootRef, decoder);
  resources.replace(second);
  const keyB = resources.closureKey(rootRef);
  const decodedB = await resources.decode(rootRef, decoder);
  expect(resources.describe(rootRef).sha256).toBe(rootSha);
  expect(keyA).not.toBe(keyB);
  expect(decodedA).not.toBe(decodedB);
  expect(decodedA).toContain('test:dep@1');
  expect(decodedB).toContain('test:dep@2');
});

test('resources.replace swaps descriptors and keys decoded cache by resource revision digest', async () => {
  const first = await publish(
    { id: resourceId('test:gateway'), revision: '1' },
    [
      {
        id: resourceId('test:model'),
        revision: '1',
        kind: 'script',
        audience: 'client',
        dependencies: [],
        data: new Blob(['one']),
      },
    ],
  );
  const second = await publish(
    { id: resourceId('test:gateway'), revision: '2' },
    [
      {
        id: resourceId('test:model'),
        revision: '2',
        kind: 'script',
        audience: 'client',
        dependencies: [],
        data: new Blob(['two']),
      },
    ],
  );
  const resources = new Resources();
  resources.mount(first);
  const decoder = async ({ data }: { data: Blob }) => data.text();
  expect(await resources.decode('test:model', decoder)).toBe('one');
  resources.replace(second);
  expect(await resources.decode('test:model', decoder)).toBe('two');
  expect(resources.unmount('test:gateway')).toBe(1);
  expect(() => resources.describe('test:model')).toThrow(/Unavailable resource/);
});

test('namespaced material dependencies keep non-square atlas layouts and custom regions', async () => {
  const zone = await starter();
  const source = await publish(ref('art'), [
    { ...draft('atlas', ''), kind: 'texture', data: Bun.file('docs/amberwind.png') },
    {
      ...draft(
        'surface',
        'id: custom\ntextures:\n  all: {texture: "test:atlas", atlasCols: 8, atlasRows: 4, tile: [6, 2]}',
        [ref('atlas')],
      ),
      kind: 'material',
    },
  ]);
  const resources = new Resources();
  resources.mount(source);
  const content = await importContent(zone, resources, ref('surface'));
  expect(content.library.surfaces.at(-1)?.faces.all).toMatchObject({
    texture: 'test:atlas',
    atlasCols: 8,
    atlasRows: 4,
    tile: [6, 2],
  });
  expect(content.library.images['test:atlas']).toStartWith('data:image/');
});
