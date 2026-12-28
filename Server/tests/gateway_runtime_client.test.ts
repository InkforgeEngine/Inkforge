import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm, type NodeLink } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import {
  bearer,
  makeHeaders,
  makeReply,
  type Deployment,
  type NodeConfig,
} from '../packages/shared/deployment';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
  type ServerSettings,
} from '../packages/shared/settings';
import { version } from '../packages/shared/protocol';
import { Resources } from '../../src/resources/resolver';
import { foundation } from '../../src/resources/foundation';
import { reference, resourceId, sha256, type Ref } from '../../src/resources/catalog';
import { GatewayContentSession } from '../../src/resources/gatewayContent';
import { runtimeResourceHandle } from '../../src/resources/runtimeRefs';
import { decode, encode } from '../../src/engine/world';
import { entity, instantiate } from '../../src/engine/scene';
import { ModelAssetCache, type LoadedModelAsset } from '../../src/render/modelCache';
import { DownloadCache, type CacheAction, type CacheResult, type CacheStats } from '../../src/resources/cache';
import type { EnvironmentManifest } from '../packages/shared/content';

const root = resolve(import.meta.dir, '../..');
const modelDir = join(root, 'public/content/models/characters/SuperheroBase');
const starter = join(root, 'public/starter.inkforge');
const headers = makeHeaders('*');
const reply = makeReply('*');

function bytes(value: Uint8Array) {
  const out = new Uint8Array(value.byteLength);
  out.set(value);
  return out as Uint8Array<ArrayBuffer>;
}

function memoryCache() {
  const store = new Map<string, Blob>();
  const cache = new DownloadCache(async (action: CacheAction): Promise<CacheResult> => {
    if (action.op === 'clear') store.clear();
    if (action.op === 'get') return { limit: 256 * 1024 * 1024, used: 0, count: store.size, data: store.get(action.key) };
    if (action.op === 'put') store.set(action.key, action.data);
    if (action.op === 'delete') store.delete(action.key);
    const stats: CacheStats = {
      limit: 256 * 1024 * 1024,
      used: [...store.values()].reduce((sum, blob) => sum + blob.size, 0),
      count: store.size,
    };
    return stats;
  });
  return cache;
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function buildModelFixture(content: import('../packages/gateway/content').ContentRepository) {
  const textureNames = [
    'T_Hair_1_Normal.png',
    'T_Hair_1_BaseColor.png',
    'T_Eye_Normal.png',
    'T_Eye_Brown.png',
    'T_Superhero_Male_Normal.png',
    'T_Superhero_Male_Dark.png',
    'T_Superhero_Male_Roughness.png',
  ];
  const textureRefs: Ref[] = [];
  let alternateTexture: Ref | undefined;
  for (const [index, name] of textureNames.entries()) {
    const raw = await readFile(join(modelDir, name));
    const imported = await content.importLegacyResource({
      sourceKey: `m3-texture:${name}`,
      id: `m3:models/${name}`,
      kind: 'texture',
      audience: 'client',
      bytes: bytes(raw),
      dependencies: [],
      visibility: 'public',
    });
    textureRefs.push(reference(imported.descriptor));
    if (index === 0) {
      // A second revision of one texture: same logical ID, different bytes.
      const alternate = Buffer.from(raw);
      alternate[alternate.length - 1] ^= 0x01;
      const second = await content.importLegacyResource({
        sourceKey: `m3-texture:${name}:v2`,
        id: `m3:models/${name}`,
        kind: 'texture',
        audience: 'client',
        bytes: bytes(alternate),
        dependencies: [],
        visibility: 'public',
      });
      expect(second.descriptor.revision).not.toBe(imported.descriptor.revision);
      alternateTexture = reference(second.descriptor);
    }
  }
  const bin = await content.importLegacyResource({
    sourceKey: 'm3-model:bin',
    id: 'm3:models/Superhero_Male_FullBody.bin',
    kind: 'binary',
    audience: 'client',
    bytes: bytes(await readFile(join(modelDir, 'Superhero_Male_FullBody.bin'))),
    dependencies: [],
    visibility: 'public',
  });
  const gltfBytes = bytes(await readFile(join(modelDir, 'Superhero_Male_FullBody.gltf')));
  const model1 = await content.importLegacyResource({
    sourceKey: 'm3-model:v1',
    id: 'm3:models/hero.gltf',
    kind: 'model',
    audience: 'client',
    bytes: gltfBytes,
    dependencies: [reference(bin.descriptor), ...textureRefs],
    visibility: 'public',
  });
  const textureV2Refs = textureRefs.map((ref, index) =>
    index === 0 && alternateTexture ? alternateTexture : ref,
  );
  const model2 = await content.importLegacyResource({
    sourceKey: 'm3-model:v2',
    id: 'm3:models/hero.gltf',
    kind: 'model',
    audience: 'client',
    bytes: gltfBytes,
    dependencies: [reference(bin.descriptor), ...textureV2Refs],
    visibility: 'public',
  });
  expect(model2.descriptor.revision).not.toBe(model1.descriptor.revision);
  expect(model2.descriptor.sha256).toBe(model1.descriptor.sha256);
  return { model1, model2, textureRefs, bin };
}

test('gateway runtime content serves exact client closures to admitted visitors and hydrates multi-revision prefabs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-m3-runtime-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 4 * 1024 * 1024;
  settings.content.accountQuotaBytes = 64 * 1024 * 1024;
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:0',
    zones: [{ id: 'stage', file: 'stage.inkforge' }],
  };
  const config: Deployment = {
    realm: 'm3-runtime',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'stage',
    registration: true,
    nodes: [nodeConfig],
  };
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());
  // Bootstrap an authoring account through the real access store.
  await realm.authenticate('creator', 'password-12345', true);
  realm.access.edit('@operator', {
    op: 'override',
    account: 'creator',
    permissions: { 'content.create': true, 'content.edit': true, 'content.publish': true },
  });
  await realm.authenticate('visitor', 'password-12345', true);
  await realm.authenticate('outsider', 'password-12345', true);
  const creatorAccess = realm.access.resolve('creator');
  const creatorActor = { account: 'creator', access: creatorAccess };

  const { model1, model2 } = await buildModelFixture(realm.content);
  const makePrefab = async (name: string, model: Ref, visibility: 'private' | 'public' = 'public') => {
    const prefab = {
      name,
      nodes: [
        {
          id: `${name}-root`,
          name,
          enabled: true,
          transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
          mesh: model.id,
          scripts: [],
          wires: [],
        },
      ],
    };
    const imported = await realm.content.importLegacyResource({
      sourceKey: `m3-prefab:${name}:${model.revision}`,
      id: `m3:prefabs/${name}`,
      kind: 'prefab',
      audience: 'client',
      bytes: bytes(new TextEncoder().encode(JSON.stringify(prefab))),
      dependencies: [model],
      visibility,
    });
    return { descriptor: imported.descriptor, prefab };
  };
  const prefab1 = await makePrefab('statue-one', reference(model1.descriptor));
  const prefab2 = await makePrefab('statue-two', reference(model2.descriptor));
  const privatePrefab = await makePrefab('private-statue', reference(model1.descriptor), 'private');
  const privateServerScript = await realm.content.importLegacyResource({
    sourceKey: 'm3-private-script',
    id: 'm3:scripts/server-private.lua',
    kind: 'script',
    audience: 'server',
    bytes: bytes(new TextEncoder().encode('return { private = true }\n')),
    dependencies: [],
    visibility: 'private',
  });
  // Private unrelated resource owned by the same author; must never be exposed.
  const unrelated = await realm.content.importLegacyResource({
    sourceKey: 'm3-unrelated-private',
    id: 'm3:prefabs/unrelated',
    kind: 'prefab',
    audience: 'client',
    bytes: bytes(new TextEncoder().encode(JSON.stringify({ name: 'Unrelated', nodes: [{ id: 'u-root', name: 'Unrelated', enabled: true, transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 }, scripts: [], wires: [] }] }))),
    dependencies: [],
    visibility: 'private',
  });

  const zone = await decode(new Blob([bytes(await readFile(starter))]));
  zone.id = 'stage';
  zone.name = 'Runtime Stage';
  zone.libraryRefs = [];
  zone.rpg = undefined;
  zone.ai = undefined;
  zone.scripts = {};
  zone.prefabs = {};
  zone.assets = {};
  zone.dialogue = undefined;
  zone.narrative = undefined;
  zone.encounters = undefined;
  zone.factions = undefined;
  zone.transitions = {};
  zone.entities = [entity('start', zone.spawns.start)];
  zone.entities[0].spawn = 'start';
  zone.resourceRefs = [
    reference(prefab1.descriptor),
    reference(prefab2.descriptor),
    reference(privatePrefab.descriptor),
    reference(privateServerScript.descriptor),
  ];
  zone.entities.push(
    ...instantiate(prefab1.prefab, { x: zone.spawns.start.x + 2, z: zone.spawns.start.z }, prefab1.descriptor.id),
    ...instantiate(prefab2.prefab, { x: zone.spawns.start.x - 2, z: zone.spawns.start.z }, prefab2.descriptor.id),
    ...instantiate(privatePrefab.prefab, { x: zone.spawns.start.x, z: zone.spawns.start.z + 2 }, privatePrefab.descriptor.id),
  );
  const document = bytes(new Uint8Array(await (await encode(zone)).arrayBuffer()));
  const saved = await realm.worlds.saveRevision({
    worldId: 'stage',
    bytes: document,
    config: nodeConfig.zones[0]!,
    createdBy: 'creator',
    authorizeDeclared: true,
  });
  // Keep the node data private in the server manifest; it must not appear in client closures.
  expect(saved.manifest.server.some((d) => d.id === privateServerScript.descriptor.id)).toBe(true);
  expect(saved.manifest.client.some((d) => d.id === privateServerScript.descriptor.id)).toBe(false);
  expect(saved.manifest.client.some((d) => d.id === unrelated.descriptor.id)).toBe(false);

  // Register the node with the unchanged existing ready/claim protocol.
  const fakeNode = {
    data: { config: nodeConfig, ready: false, last: Date.now() },
    send: () => 1,
    terminate: () => {},
  } as unknown as NodeLink;
  realm.nodes.set('node', fakeNode);
  expect(realm.handle(fakeNode, { op: 'ready', version, zones: ['stage'] })).toBe(true);
  const visitorAuth = await realm.authenticate('visitor', 'password-12345', false);
  const outsiderAuth = await realm.authenticate('outsider', 'password-12345', false);
  const route = await realm.connect(visitorAuth.session);
  const grant = realm.handle(fakeNode, { op: 'claim', ticket: route.ticket });
  expect(grant && typeof grant === 'object' && 'lease' in grant).toBe(true);

  // The HTTP surface used by the packaged client exposes only authenticated,
  // admission-scoped runtime routes plus ordinary authoring content APIs.
  let serverPort = 0;
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: settings.content.maxUploadBytes + 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      try {
        if (request.method === 'POST' && url.pathname === '/login') {
          const body = (await request.json()) as { name: string; password: string };
          return reply(await realm.authenticate(body.name, body.password, false));
        }
        if (url.pathname === '/content' || url.pathname.startsWith('/content/')) {
          return handleContentRequest(
            request,
            url,
            realm,
            bearer(request) ?? '',
            settings.content.maxUploadBytes,
            reply,
            headers,
            createLogger('error', { silent: true }),
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message || 'failed' }, 400);
      }
    },
  });
  serverPort = http.port!;
  cleanup.push(() => http.stop(true));
  const url = `http://127.0.0.1:${serverPort}`;

  const target = new Resources('client');
  target.mount(await foundation());
  const cache = memoryCache();
  const session = new GatewayContentSession(
    { name: 'runtime test', url },
    {
      session: visitorAuth.session,
      account: visitorAuth.account,
      expiresAt: visitorAuth.expiresAt,
      roles: visitorAuth.roles,
      effective: visitorAuth.effective,
    },
    15000,
    target,
    () => target.catalog('engine:content')?.revision,
    undefined,
    cache,
  );
  cleanup.push(() => session.dispose());

  // Before opening the environment the visitor cannot discover private authoring content.
  const visitorCatalog = await session.refreshCatalog();
  expect(visitorCatalog.resources.some((d) => d.id === privatePrefab.descriptor.id)).toBe(false);
  expect(visitorCatalog.resources.some((d) => d.id === unrelated.descriptor.id)).toBe(false);
  await expect(session.fetchBlob(privatePrefab.descriptor.id)).rejects.toThrow(/Access denied/);

  const opened = await session.openEnvironment('stage', saved.revision);
  expect(opened.environment.manifest.client.every((d) => d.audience === 'client')).toBe(true);
  expect(opened.environment.manifest.client.some((d) => d.id === privateServerScript.descriptor.id)).toBe(false);
  expect(opened.environment.manifest.client.some((d) => d.id === unrelated.descriptor.id)).toBe(false);
  expect(opened.environment.manifest.client.some((d) => d.id === privatePrefab.descriptor.id)).toBe(true);

  const prefab1Handle = await runtimeResourceHandle(reference(prefab1.descriptor));
  const prefab2Handle = await runtimeResourceHandle(reference(prefab2.descriptor));
  const privateHandle = await runtimeResourceHandle(reference(privatePrefab.descriptor));
  const model1Handle = await runtimeResourceHandle(reference(model1.descriptor));
  const model2Handle = await runtimeResourceHandle(reference(model2.descriptor));
  expect(opened.zone.prefabs[prefab1Handle]?.nodes[0]?.mesh).toBe(model1Handle);
  expect(opened.zone.prefabs[prefab2Handle]?.nodes[0]?.mesh).toBe(model2Handle);
  expect(opened.zone.prefabs[privateHandle]).toBeDefined();
  const instanceRoots = opened.zone.entities.filter((e) => e.prefab);
  expect(instanceRoots.map((e) => e.prefab).sort()).toEqual([prefab1Handle, prefab2Handle, privateHandle].sort());
  expect(target.describe(model1Handle).sha256).toBe(model1.descriptor.sha256);
  expect(target.describe(model2Handle).sha256).toBe(model2.descriptor.sha256);
  // A private placed resource is consumable through the admitted environment
  // without becoming independently available in authoring discovery.
  expect(target.list('prefab').some((d) => d.id === privatePrefab.descriptor.id)).toBe(false);
  expect(target.list('prefab').some((d) => d.id === prefab1.descriptor.id)).toBe(true);

  // Exact revisions with identical root bytes but different dependency closure are distinct.
  const closure1 = target.closureKey(model1Handle);
  const closure2 = target.closureKey(model2Handle);
  expect(closure1).not.toBe(closure2);
  const decoded = await target.decode(model1Handle, async ({ data }) => await data.text());
  expect(decoded).toContain('"asset"');

  const loaded: Array<{ id: string; revision: string; rootSha: string; deps: string }> = [];
  const modelCache = new ModelAssetCache(target, {
    loader: async (resources, descriptor) => {
      loaded.push({
        id: descriptor.id,
        revision: descriptor.revision,
        rootSha: descriptor.sha256 ?? '',
        deps: descriptor.dependencies.map((dep) => `${dep.id}@${dep.revision}`).join(','),
      });
      const root = new (await import('three')).Group();
      let disposed = false;
      return {
        ref: reference(descriptor),
        key: `${descriptor.id}@${descriptor.revision}`,
        format: 'gltf' as const,
        template: root,
        animations: [],
        clips: new Map(),
        bounds: new (await import('three')).Box3(),
        skeletonCount: 0,
        skeletons: [],
        skinned: false,
        get disposed() {
          return disposed;
        },
        dispose() {
          disposed = true;
        },
      } as LoadedModelAsset;
    },
  });
  const lease1 = await modelCache.acquire(model1Handle);
  const lease2 = await modelCache.acquire(model2Handle);
  expect(loaded).toHaveLength(2);
  expect(loaded[0]!.rootSha).toBe(loaded[1]!.rootSha);
  expect(loaded[0]!.deps).not.toBe(loaded[1]!.deps);
  expect(lease1.asset).not.toBe(lease2.asset);
  expect(modelCache.loadedCount()).toBe(2);
  lease1.release();
  lease2.release();

  // Repeated same-world transitions retain bounded decoded caches, release
  // leases, reuse the verified client document and do not reload model assets.
  for (let cycle = 0; cycle < 6; cycle++) {
    session.closeEnvironment('stage', saved.revision);
    expect(session.activeEnvironmentCount).toBe(0);
    const reopened = await session.openEnvironment('stage', saved.revision);
    const again1 = await modelCache.acquire(model1Handle);
    const again2 = await modelCache.acquire(model2Handle);
    again1.release();
    again2.release();
    expect(reopened.collectionId).toBe(opened.collectionId);
    expect(session.activeEnvironmentCount).toBe(1);
  }
  expect(loaded).toHaveLength(2);
  expect(modelCache.loadedCount()).toBe(2);
  expect(modelCache.stats().activeLeases).toBe(0);
  expect(modelCache.stats().cacheHits).toBe(12);
  expect(session.counters.runtimeDocumentCacheHits).toBeGreaterThanOrEqual(6);
  expect(session.counters.runtimeEnvironmentsOpened).toBeGreaterThanOrEqual(7);
  expect(target.catalog(opened.collectionId)).toBeDefined();

  // A different session that is not admitted to this environment cannot fetch it.
  const outsider = new GatewayContentSession(
    { name: 'outsider', url },
    {
      session: outsiderAuth.session,
      account: outsiderAuth.account,
      expiresAt: outsiderAuth.expiresAt,
      roles: outsiderAuth.roles,
      effective: outsiderAuth.effective,
    },
    15000,
    new Resources('client'),
  );
  cleanup.push(() => outsider.dispose());
  await expect(outsider.openEnvironment('stage', saved.revision)).rejects.toThrow();

  // Direct runtime access to a server-private resource or unrelated private
  // resource is denied even for the admitted visitor.
  const runtimeResource = (id: string, revision: string) =>
    fetch(
      `${url}/content/runtime/environments/stage/${encodeURIComponent(saved.revision)}/resources/${encodeURIComponent(id)}/blob?revision=${encodeURIComponent(revision)}`,
      { headers: { Authorization: 'Bearer ' + visitorAuth.session } },
    );
  expect((await runtimeResource(privateServerScript.descriptor.id, privateServerScript.descriptor.revision)).status).toBe(403);
  expect((await runtimeResource(unrelated.descriptor.id, unrelated.descriptor.revision)).status).toBe(403);
  const modelBlob = await runtimeResource(model1.descriptor.id, model1.descriptor.revision);
  expect(modelBlob.status).toBe(200);
  expect(await sha256(await modelBlob.blob())).toBe(model1.descriptor.sha256!);

  // Revoking the authenticated session (sign-out/logout) invalidates admission,
  // cancels the session-owned runtime catalog and still leaves verified cache bytes.
  const cachedBytes = await cache.getRaw(model1.descriptor.sha256!);
  expect(cachedBytes).toBeDefined();
  expect((await fetch(url + '/content/session/logout', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + visitorAuth.session },
  })).status).toBe(200);
  await expect(session.openEnvironment('stage', saved.revision)).rejects.toThrow();
  expect(session.invalidated).toBeTruthy();
  expect(target.catalog(opened.collectionId)).toBeUndefined();
  expect(await cache.getRaw(model1.descriptor.sha256!)).toBeDefined();

  modelCache.dispose();
});

test('gateway repository accepts Yam models with exact material dependencies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-yam-gateway-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  const realm = new Realm(
    {
      realm: 'yam-test',
      host: '127.0.0.1',
      port: 0,
      database: 'accounts.sqlite',
      start: 'stage',
      registration: true,
      nodes: [],
    },
    {
      dataDir: dir,
      worldsDir: join(dir, 'worlds'),
      contentDir: join(dir, 'content'),
      settings: settings.gateway,
      content: settings.content,
      logger: createLogger('error', { silent: true }),
    },
  );
  cleanup.push(() => realm.close());
  await realm.authenticate('creator', 'password-12345', true);
  realm.access.edit('@operator', {
    op: 'override',
    account: 'creator',
    permissions: { 'content.create': true, 'content.edit': true, 'content.publish': true },
  });
  const image = bytes(
    await readFile(join(modelDir, 'T_Eye_Brown.png')),
  );
  const texture = await realm.content.importLegacyResource({
    sourceKey: 'yam:texture',
    id: 'test:textures/skin.png',
    kind: 'texture',
    audience: 'client',
    bytes: image,
    dependencies: [],
    visibility: 'public',
  });
  const material = await realm.content.importLegacyResource({
    sourceKey: 'yam:material',
    id: 'test:materials/skin',
    kind: 'material',
    audience: 'client',
    bytes: bytes(
      new TextEncoder().encode(
        'id: skin\nrole: base\ntextures:\n  all:\n    texture: test:textures/skin.png\n',
      ) as Uint8Array<ArrayBuffer>,
    ),
    dependencies: [reference(texture.descriptor)],
    visibility: 'public',
  });
  const yaml = 'gridsize: [1, 1]\nbrushes:\n  1: test:materials/skin\nLayers:\n  base:\n    content: "1"\n';
  const model = await realm.content.importLegacyResource({
    sourceKey: 'yam:model',
    id: 'test:models/block.yam',
    kind: 'model',
    audience: 'client',
    bytes: bytes(new TextEncoder().encode(yaml) as Uint8Array<ArrayBuffer>),
    dependencies: [reference(material.descriptor)],
    visibility: 'public',
  });
  expect(model.descriptor.kind).toBe('model');
  expect(model.descriptor.capabilities).toBeUndefined();
  expect(model.descriptor.dependencies).toEqual([reference(material.descriptor)]);
  await expect(
    realm.content.importLegacyResource({
      sourceKey: 'yam:invalid',
      id: 'test:models/broken.yam',
      kind: 'model',
      audience: 'client',
      bytes: bytes(new TextEncoder().encode('not: a valid model\n') as Uint8Array<ArrayBuffer>),
      dependencies: [],
      visibility: 'public',
    }),
  ).rejects.toThrow(/valid glTF, GLB or Yam/);
});

test('environment revision identity includes the resolved manifest, not only authored document bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-env-identity-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  const realm = new Realm(
    {
      realm: 'env-identity',
      host: '127.0.0.1',
      port: 0,
      database: 'accounts.sqlite',
      start: 'stage',
      registration: true,
      nodes: [{ id: 'node', host: '127.0.0.1', port: 0, endpoint: 'http://127.0.0.1:1', zones: [{ id: 'stage', file: 'stage.inkforge' }] }],
    },
    {
      dataDir: dir,
      worldsDir: join(dir, 'worlds'),
      contentDir: join(dir, 'content'),
      settings: settings.gateway,
      content: settings.content,
      logger: createLogger('error', { silent: true }),
    },
  );
  cleanup.push(() => realm.close());
  await realm.authenticate('creator', 'password-12345', true);
  realm.access.edit('@operator', {
    op: 'override',
    account: 'creator',
    permissions: { 'content.create': true, 'content.edit': true, 'content.publish': true },
  });
  const actor = { account: 'creator', access: realm.access.resolve('creator') };
  const library = async (name: string) => {
    const raw = bytes(new TextEncoder().encode(JSON.stringify({ version: 1, rpg: '{}', name })));
    return realm.content.importLegacyResource({
      sourceKey: `identity:${name}`,
      id: 'm3:libs/shared',
      kind: 'library',
      audience: 'client',
      bytes: raw,
      dependencies: [],
      visibility: 'public',
    });
  };
  const first = await library('one');
  const zone = await decode(new Blob([bytes(await readFile(starter))]));
  zone.id = 'stage';
  zone.name = 'Stage';
  zone.libraryRefs = [];
  zone.transitions = {};
  const doc = (await encode(zone)).arrayBuffer();
  const document = bytes(new Uint8Array(await doc));
  const configA = { id: 'stage', file: 'stage.inkforge', dependencies: [first.descriptor.id] };
  const savedA = await realm.worlds.saveRevision({
    worldId: 'stage',
    bytes: document,
    config: configA,
    createdBy: 'creator',
    actor,
    authorizeDeclared: true,
  });
  // Same authored bytes, a newer dependency resolution => a new immutable
  // environment revision with its own exact manifest.
  const second = await library('two');
  expect(second.descriptor.revision).not.toBe(first.descriptor.revision);
  const savedB = await realm.worlds.saveRevision({
    worldId: 'stage',
    bytes: document,
    config: configA,
    createdBy: 'creator',
    actor,
    authorizeDeclared: true,
  });
  expect(savedB.documentSha256).toBe(savedA.documentSha256);
  expect(savedB.revision).not.toBe(savedA.revision);
  expect(savedA.manifest.serverRoots[0]?.revision).toBe(first.descriptor.revision);
  expect(savedB.manifest.serverRoots[0]?.revision).toBe(second.descriptor.revision);
  expect(realm.worlds.bundleFor('stage', savedA.revision).manifest.serverRoots[0]?.revision).toBe(first.descriptor.revision);
  expect(realm.worlds.bundleFor('stage', savedB.revision).manifest.serverRoots[0]?.revision).toBe(second.descriptor.revision);
});
