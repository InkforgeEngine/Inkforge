import { afterEach, expect, test } from 'bun:test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { Realm, type NodeLink } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import { handleNodeRequest } from '../packages/gateway/nodeRoutes';
import {
  bearer,
  makeHeaders,
  makeReply,
  type Deployment,
  type NodeConfig,
} from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { version } from '../packages/shared/protocol';
import { reference, resolveResourceId } from '../../src/resources/catalog';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';
import {
  engineContentCollection,
  metadataOnlyEngineContent,
} from '../../src/resources/engineContent';
import { foundation } from '../../src/resources/foundation';
import { Resources } from '../../src/resources/resolver';
import { GatewayContentSession } from '../../src/resources/gatewayContent';
import { decode, encode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { parseCatalog } from '../../src/engine/gameplay/catalog';
import { ModelAssetCache } from '../../src/render/modelCache';
import { CharacterVisual } from '../../src/render/characterVisual';

if (!('self' in globalThis)) {
  Object.defineProperty(globalThis, 'self', { configurable: true, value: globalThis });
}
if (!('ProgressEvent' in globalThis)) {
  class BunProgressEvent extends Event {
    readonly lengthComputable: boolean;
    readonly loaded: number;
    readonly total: number;
    constructor(type: string, init: ProgressEventInit = {}) {
      super(type);
      this.lengthComputable = init.lengthComputable ?? false;
      this.loaded = init.loaded ?? 0;
      this.total = init.total ?? 0;
    }
  }
  Object.defineProperty(globalThis, 'ProgressEvent', {
    configurable: true,
    value: BunProgressEvent,
  });
}
const root = resolve(import.meta.dir, '../..');
const headers = makeHeaders('*');
const reply = makeReply('*');
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function bytes(value: string | Uint8Array) {
  const input = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out as Uint8Array<ArrayBuffer>;
}

function fakeNode(config: NodeConfig, key: string): NodeLink {
  return {
    data: { config, key, ready: false, last: Date.now() },
    send: () => 1,
    terminate: () => {},
  } as unknown as NodeLink;
}

test('entity appearance snapshots resolve region sets through real gateway delivery and admission scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-entity-appearance-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 4 * 1024 * 1024;
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:1',
    zones: [{ id: 'zone_a', file: 'zone_a.inkforge' }],
  };
  const config: Deployment = {
    realm: 'entity-appearance',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'zone_a',
    registration: true,
    nodes: [nodeConfig],
  };
  const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
  const engineResources = index.catalog.resources;
  const nodeKey = 'node-secret';
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    engineResources,
    nodeKey: (key) => (key === nodeKey ? nodeConfig : undefined),
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());

  const base = 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf';
  const regionPayload = {
    base,
    regions: [{ id: 'torso', mesh: 'mesh:0:1234abcd', triangles: '0-3' }],
  };
  const importedRegion = await realm.content.importLegacyResource({
    sourceKey: 'region-female',
    id: 'test:model-regions/female',
    kind: 'model-regions',
    audience: 'client',
    bytes: bytes(JSON.stringify(regionPayload)),
    dependencies: [],
    visibility: 'public',
  });
  const regionRef = reference(importedRegion.descriptor);
  const zone = await decode(Bun.file(join(root, 'public/starter.inkforge')));
  zone.id = 'zone_a';
  zone.name = 'Zone A';
  zone.libraryRefs = [];
  zone.rpg = undefined;
  zone.ai = undefined;
  zone.scripts = {};
  zone.prefabs = {};
  zone.assets = {};
  zone.transitions = {};
  const hero = entity('Hero', zone.spawns.start);
  hero.representation = {
    base,
    regionSet: regionRef.id,
    parts: [{ id: 'hair', mesh: 'engine://models/characters/SuperheroBase/Hair_Long.gltf', mode: 'replace', replaces: ['torso'] }],
  };
  zone.entities = [hero];
  zone.resourceRefs = [regionRef];
  const saved = await realm.worlds.saveRevision({
    worldId: 'zone_a',
    bytes: bytes(new Uint8Array(await encode(zone).arrayBuffer())),
    config: nodeConfig.zones[0]!,
    createdBy: 'author',
    authorizeDeclared: true,
  });
  const node = fakeNode(nodeConfig, nodeKey);
  realm.nodes.set(nodeConfig.id, node);
  expect(realm.handle(node, { op: 'ready', version, zones: ['zone_a'] })).toBe(true);

  const snapshot = await realm.authenticate('visitor', 'password-12345', true);
  const outsider = await realm.authenticate('outsider', 'password-12345', true);
  const route = await realm.connect(snapshot.session);
  const grant = realm.handle(node, { op: 'claim', ticket: route.ticket }) as {
    lease: string;
    state: { zone: string };
  };
  const registered = realm.handle(node, {
    op: 'registerEntityAppearance',
    worldId: 'zone_a',
    worldRevision: saved.revision,
    representation: hero.representation,
    dependencies: [regionRef],
  }) as { appearanceId: string };
  expect(registered.appearanceId).toBeTruthy();
  const privateRegion = await realm.content.importLegacyResource({
    sourceKey: 'region-private',
    id: 'test:model-regions/private',
    kind: 'model-regions',
    audience: 'client',
    bytes: bytes(JSON.stringify(regionPayload)),
    dependencies: [],
    visibility: 'private',
  });
  expect(() =>
    realm.handle(node, {
      op: 'registerEntityAppearance',
      worldId: 'zone_a',
      worldRevision: saved.revision,
      representation: { ...hero.representation!, regionSet: privateRegion.descriptor.id },
      dependencies: [],
    }),
  ).toThrow(/authorized environment or public/);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (url.pathname.startsWith('/node/')) {
          return await handleNodeRequest(
            req,
            url,
            realm,
            createLogger('error', { silent: true }),
            settings.content.maxUploadBytes,
            reply,
            headers,
          );
        }
        if (url.pathname.startsWith('/content')) {
          return await handleContentRequest(
            req,
            url,
            realm,
            bearer(req) ?? '',
            settings.content.maxUploadBytes,
            reply,
            headers,
            createLogger('error', { silent: true }),
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message }, 400);
      }
    },
  });
  cleanup.push(() => server.stop(true));
  const url = `http://127.0.0.1:${server.port}`;

  // Authenticated but not admitted clients cannot consume the world-scoped snapshot.
  const denied = await fetch(url + '/content/runtime/appearances/' + registered.appearanceId, {
    headers: { Authorization: 'Bearer ' + outsider.session },
  });
  expect(denied.status).toBe(403);

  const target = new Resources('client');
  target.mount(await foundation());
  target.mount(metadataOnlyEngineContent(index).collection);
  const session = new GatewayContentSession(
    { name: 'test gateway', url },
    {
      session: snapshot.session,
      account: snapshot.account,
      expiresAt: snapshot.expiresAt,
      roles: snapshot.roles,
      effective: snapshot.effective,
    },
    5000,
    target,
    () => target.catalog('engine:content')?.revision,
  );
  cleanup.push(() => session.dispose());
  const scope = await session.openAppearance(registered.appearanceId);
  expect(scope.representation.base).toBe(base);
  expect(scope.representation.regionSet).toMatch(/^runtime:[0-9a-f]{64}$/);
  expect(target.describe(scope.representation.regionSet!).kind).toBe('model-regions');
  expect(JSON.parse(await (await target.read(scope.representation.regionSet!)).text())).toEqual(regionPayload);
  scope.release();

  realm.handle(node, { op: 'release', lease: grant.lease, state: grant.state });
  const expired = await fetch(url + '/content/runtime/appearances/' + registered.appearanceId, {
    headers: { Authorization: 'Bearer ' + snapshot.session },
  });
  expect(expired.status).toBe(403);
}, 20000);

test('bundled Vale default appearance is admitted, delivered with region sets and renders', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-vale-render-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const assetsDir = join(dir, 'assets');
  const worldsDir = join(dir, 'worlds');
  await cp(join(root, 'public/packs/vale'), join(assetsDir, 'vale'), { recursive: true });
  await cp(join(root, 'public/starter.inkforge'), join(worldsDir, 'amberwind.inkforge'));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 8 * 1024 * 1024;
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:1',
    zones: [{ id: 'amberwind', file: 'amberwind.inkforge' }],
  };
  const config: Deployment = {
    realm: 'vale-render',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'amberwind',
    registration: true,
    nodes: [nodeConfig],
  };
  const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir,
    assetsDir,
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    engineResources: index.catalog.resources,
    nodeKey: () => nodeConfig,
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());
  await realm.initialize();
  expect(realm.worlds.has('amberwind')).toBe(true);
  const bundle = realm.worlds.bundleFor('amberwind', 'current');
  expect(bundle.manifest.server.some((entry) => entry.id === 'vale:shared/library')).toBe(true);
  expect(bundle.manifest.client.some((entry) => entry.id === 'vale:shared/library.client')).toBe(true);
  const regionDescriptor = bundle.manifest.client.find(
    (entry) => entry.id === 'vale:shared/female-body-regions',
  );
  expect(regionDescriptor).toBeDefined();
  const regionRef = reference(regionDescriptor!);
  const profile = bundle.manifest.client.find((entry) => entry.id === 'vale:shared/character-ual');
  expect(profile?.kind).toBe('animation-profile');
  const node = fakeNode(nodeConfig, 'node-key');
  realm.nodes.set(nodeConfig.id, node);
  expect(realm.handle(node, { op: 'ready', version, zones: ['amberwind'] })).toBe(true);
  const alice = await realm.authenticate('alice', 'password-12345', true);
  const route = await realm.connect(alice.session);
  const grant = realm.handle(node, { op: 'claim', ticket: route.ticket }) as {
    lease: string;
    state: { zone: string };
  };
  const libraryYaml = parse(
    await Bun.file(join(root, 'public/packs/vale/library.yaml')).text(),
  ) as { rpg: string };
  const catalog = parseCatalog(libraryYaml.rpg);
  const playerRepresentation = catalog.player.representation!;
  const established = realm.handle(node, {
    op: 'establishAppearance',
    lease: grant.lease,
    representation: playerRepresentation,
    dependencies: [regionRef, reference(profile!)],
  }) as { appearanceId: string | null };
  expect(established.appearanceId).toBeTruthy();

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (url.pathname.startsWith('/content')) {
          return await handleContentRequest(
            req,
            url,
            realm,
            bearer(req) ?? '',
            settings.content.maxUploadBytes,
            reply,
            headers,
            createLogger('error', { silent: true }),
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message }, 400);
      }
    },
  });
  cleanup.push(() => server.stop(true));
  const url = `http://127.0.0.1:${server.port}`;
  const target = new Resources('client');
  target.mount(await foundation());
  const contentRoot = join(root, 'public/content');
  target.mount(
    engineContentCollection(index, async (relativePath) =>
      new Blob([await Bun.file(join(contentRoot, relativePath)).arrayBuffer()]),
    ),
  );
  const session = new GatewayContentSession(
    { name: 'vale gateway', url },
    {
      session: alice.session,
      account: alice.account,
      expiresAt: alice.expiresAt,
      roles: alice.roles,
      effective: alice.effective,
    },
    10000,
    target,
    () => target.catalog('engine:content')?.revision,
  );
  cleanup.push(() => session.dispose());
  const scope = await session.openAppearance(established.appearanceId!);
  expect(scope.representation.regionSet).toMatch(/^runtime:[0-9a-f]{64}$/);
  const regionSet = JSON.parse(
    await (await target.read(scope.representation.regionSet!)).text(),
  ) as { base: string; regions: { id: string; triangles: string }[] };
  expect(resolveResourceId(regionSet.base)).toBe(
    resolveResourceId('engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf'),
  );
  expect(regionSet.regions.map((region) => region.id)).toEqual(
    expect.arrayContaining(['torso', 'arms', 'legs', 'feet']),
  );
  const cache = new ModelAssetCache(target);
  const visual = new CharacterVisual(cache);
  try {
    const state = await visual.setRepresentation(scope.representation);
    expect(state.state).toBe('ready');
    expect(state.error).toBeUndefined();
    expect(state.partErrors).toEqual([]);
    const waitFor = async (ready: () => boolean) => {
      const deadline = Date.now() + 3000;
      while (!ready() && Date.now() < deadline) await Bun.sleep(10);
      expect(visual.animationDiagnostics.error).toBeUndefined();
      expect(ready()).toBe(true);
    };
    await waitFor(() => visual.hasAnimationProfile);
    const arm = visual.baseInstance!.root.getObjectByName('upperarm_l')!;
    const rest = arm.quaternion.clone();
    for (const [state, clip] of [
      ['idle', 'Idle_Loop'],
      ['walk', 'Walk_Loop'],
      ['run', 'Sprint_Loop'],
    ] as const) {
      visual.applyAnimation({ state, loop: true, restart: false });
      await waitFor(() => visual.animationDiagnostics.activeClip === clip || !!visual.animationDiagnostics.error);
      visual.update(0.25);
      expect(arm.quaternion.angleTo(rest)).toBeGreaterThan(0.1);
      expect(visual.animationDiagnostics).toMatchObject({ activeClip: clip, playing: true, elapsed: 0.25 });
    }
  } finally {
    visual.dispose();
    cache.dispose();
    scope.release();
  }
}, 20000);

test('entity appearance pins exact resource revisions through a cold client cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-entity-exact-revision-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 4 * 1024 * 1024;
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:1',
    zones: [{ id: 'zone_a', file: 'zone_a.inkforge' }],
  };
  const config: Deployment = {
    realm: 'entity-exact-revision',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'zone_a',
    registration: true,
    nodes: [nodeConfig],
  };
  const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    engineResources: index.catalog.resources,
    nodeKey: () => nodeConfig,
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());

  const modelId = 'test:models/pinned.gltf';
  const v1Text = JSON.stringify({ asset: { version: '2.0', generator: 'pinned-v1' } });
  const v2Text = JSON.stringify({ asset: { version: '2.0', generator: 'pinned-v2' } });
  const v1 = await realm.content.importLegacyResource({
    sourceKey: 'pinned-v1',
    id: modelId,
    kind: 'model',
    audience: 'client',
    bytes: bytes(v1Text),
    dependencies: [],
    visibility: 'public',
  });
  const v2 = await realm.content.importLegacyResource({
    sourceKey: 'pinned-v2',
    id: modelId,
    kind: 'model',
    audience: 'client',
    bytes: bytes(v2Text),
    dependencies: [],
    visibility: 'public',
  });
  expect(v2.descriptor.revision).not.toBe(v1.descriptor.revision);
  const pin = reference(v1.descriptor);

  const zone = await decode(Bun.file(join(root, 'public/starter.inkforge')));
  zone.id = 'zone_a';
  zone.name = 'Zone A';
  zone.libraryRefs = [];
  zone.rpg = undefined;
  zone.ai = undefined;
  zone.scripts = {};
  zone.prefabs = {};
  zone.assets = {};
  zone.entities = [];
  zone.transitions = {};
  zone.resourceRefs = [pin];
  const saved = await realm.worlds.saveRevision({
    worldId: 'zone_a',
    bytes: bytes(new Uint8Array(await encode(zone).arrayBuffer())),
    config: nodeConfig.zones[0]!,
    createdBy: 'author',
    authorizeDeclared: true,
  });
  expect(
    saved.manifest.client.some(
      (entry) => entry.id === modelId && entry.revision === pin.revision,
    ),
  ).toBe(true);
  expect(
    saved.manifest.client.some(
      (entry) => entry.id === modelId && entry.revision === v2.descriptor.revision,
    ),
  ).toBe(false);

  const node = fakeNode(nodeConfig, 'node-key');
  realm.nodes.set(nodeConfig.id, node);
  expect(realm.handle(node, { op: 'ready', version, zones: ['zone_a'] })).toBe(true);
  const registered = realm.handle(node, {
    op: 'registerEntityAppearance',
    worldId: 'zone_a',
    worldRevision: saved.revision,
    representation: { base: modelId },
    dependencies: [pin],
  }) as { appearanceId: string };

  const visitor = await realm.authenticate('visitor', 'password-12345', true);
  const route = await realm.connect(visitor.session);
  const grant = realm.handle(node, { op: 'claim', ticket: route.ticket }) as {
    lease: string;
    state: { zone: string };
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (url.pathname.startsWith('/content')) {
          return await handleContentRequest(
            req,
            url,
            realm,
            bearer(req) ?? '',
            settings.content.maxUploadBytes,
            reply,
            headers,
            createLogger('error', { silent: true }),
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message }, 400);
      }
    },
  });
  cleanup.push(() => server.stop(true));
  const url = `http://127.0.0.1:${server.port}`;
  const target = new Resources('client');
  target.mount(await foundation());
  target.mount(metadataOnlyEngineContent(index).collection);
  const session = new GatewayContentSession(
    { name: 'exact revision client', url },
    {
      session: visitor.session,
      account: visitor.account,
      expiresAt: visitor.expiresAt,
      roles: visitor.roles,
      effective: visitor.effective,
    },
    5000,
    target,
    () => target.catalog('engine:content')?.revision,
  );
  cleanup.push(() => session.dispose());
  const scope = await session.openAppearance(registered.appearanceId);
  expect(scope.representation.base).toMatch(/^runtime:[0-9a-f]{64}$/);
  expect(target.describe(scope.representation.base!).revision).toBe(pin.revision);
  expect(
    new TextDecoder().decode(await (await target.read(scope.representation.base!)).arrayBuffer()),
  ).toBe(v1Text);
  scope.release();
  realm.handle(node, { op: 'release', lease: grant.lease, state: grant.state });
  const expired = await fetch(url + '/content/runtime/appearances/' + registered.appearanceId, {
    headers: { Authorization: 'Bearer ' + visitor.session },
  });
  expect(expired.status).toBe(403);
}, 20000);
