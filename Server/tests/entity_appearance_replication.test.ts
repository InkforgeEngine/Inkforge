import { afterEach, expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm, type NodeLink } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import { handleNodeRequest } from '../packages/gateway/nodeRoutes';
import { GatewayNodeClient } from '../packages/server/gatewayContent';
import { Participant, World } from '../packages/server/world';
import {
  bearer,
  makeHeaders,
  makeReply,
  type Deployment,
  type Grant,
  type NodeConfig,
} from '../packages/shared/deployment';
import { combine, initialRoles } from '../packages/shared/permissions';
import { Op, Reader, version } from '../packages/shared/protocol';
import { readNode } from '../packages/shared/entity';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { reference, type Ref } from '../../src/resources/catalog';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';
import { engineContentCollection, engineContentRef } from '../../src/resources/engineContent';
import { foundation } from '../../src/resources/foundation';
import { Resources } from '../../src/resources/resolver';
import { GatewayContentSession } from '../../src/resources/gatewayContent';
import { decode, encode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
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
const logger = createLogger('error', { silent: true });
const BASE = 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf';
const HAIR = 'engine://models/characters/SuperheroBase/Hair_Long.gltf';
const MALE = 'engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf';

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

function stageRuntime(targetDir: string) {
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(root, 'src/scripting/lua/engine/scene.lua'), join(targetDir, 'scene.lua'));
  cpSync(join(root, 'src/scripting/lua'), join(targetDir, 'lua'), { recursive: true });
  copyFileSync(join(root, 'node_modules/wasmoon/dist/glue.wasm'), join(targetDir, 'glue.wasm'));
  return targetDir;
}

test('large entity representations replicate as reusable appearance tokens through World, Lua spawn, late join and cold rendering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inkforge-entity-render-rep-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 16 * 1024 * 1024;
  const nodeKey = 'node-key';
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:1',
    zones: [{ id: 'zone_a', file: 'zone_a.inkforge' }],
  };
  const config: Deployment = {
    realm: 'entity-render-rep',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'zone_a',
    registration: true,
    nodes: [nodeConfig],
  };
  const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
  const engineContentRuntime = {
    index,
    ref: engineContentRef(index),
    collection: engineContentCollection(index, async (relativePath: string) =>
      new Blob([await Bun.file(join(root, 'public/content', relativePath)).arrayBuffer()]),
    ),
  };
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    assetsDir: join(dir, 'assets'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    engineResources: index.catalog.resources,
    nodeKey: (key) => (key === nodeKey ? nodeConfig : undefined),
    logger,
  });
  cleanup.push(() => realm.close());
  const node = fakeNode(nodeConfig, nodeKey);
  realm.nodes.set(nodeConfig.id, node);
  expect(realm.handle(node, { op: 'ready', version, zones: ['zone_a'] })).toBe(true);

  // 128 named regions on a real base mesh key, targeted by 16 replacement
  // parts: the authored representation is valid and exceeds 8 KiB.
  const regionIds = Array.from({ length: 128 }, (_, i) => `region-${String(i).padStart(3, '0')}`);
  const regionPayload = {
    base: BASE,
    regions: regionIds.map((id) => ({
      id,
      mesh: 'mesh:0:12b41f0d',
      triangles: '0',
    })),
  };
  const importedRegion = await realm.content.importLegacyResource({
    sourceKey: 'large-region-set',
    id: 'test:regions/body.json',
    kind: 'model-regions',
    audience: 'client',
    bytes: bytes(JSON.stringify(regionPayload)),
    dependencies: [],
    visibility: 'public',
  });
  const regionRef = reference(importedRegion.descriptor);
  const largeRepresentation = {
    base: BASE,
    regionSet: importedRegion.descriptor.id,
    parts: Array.from({ length: 16 }, (_, i) => ({
      id: `overlay-${i}`,
      mesh: HAIR,
      mode: 'replace' as const,
      replaces: regionIds,
    })),
  };
  expect(bytes(JSON.stringify(largeRepresentation)).byteLength).toBeGreaterThan(8192);
  const smallRepresentation = { base: HAIR };

  const zone = await decode(Bun.file(join(root, 'public/starter.inkforge')));
  zone.id = 'zone_a';
  zone.name = 'Zone A';
  zone.libraryRefs = [];
  zone.rpg = `npcs:\n  warden:\n    name: Warden\n    representation:\n      base: ${MALE}\n`;
  zone.ai = undefined;
  zone.scripts = {};
  zone.prefabs = {};
  zone.assets = {};
  zone.dialogue = undefined;
  zone.narrative = undefined;
  zone.encounters = undefined;
  zone.factions = undefined;
  zone.transitions = {};
  zone.resourceRefs = [regionRef];
  const start = zone.spawns.start;
  const heroA = entity('HeroA', { x: start.x + 2, z: start.z });
  const heroB = entity('HeroB', { x: start.x - 2, z: start.z });
  heroA.representation = structuredClone(largeRepresentation);
  heroB.representation = structuredClone(largeRepresentation);
  const warden = entity('Warden', { x: start.x, z: start.z + 2 });
  warden.npc = 'warden';
  zone.entities = [heroA, heroB, warden];
  const prefabRoot = entity('SpawnedRoot', { x: start.x + 1, z: start.z + 1 });
  prefabRoot.representation = structuredClone(largeRepresentation);
  const prefabChild = entity('SpawnedChild', { x: 0, y: 1, z: 0 });
  prefabChild.parent = prefabRoot.id;
  prefabChild.representation = structuredClone(smallRepresentation);
  zone.prefabs.npc_prefab = { name: 'NPC Prefab', nodes: [prefabRoot, prefabChild] };
  zone.scripts['spawn.lua'] = {
    kind: 'init',
    audience: 'server',
    defaults: {},
    source: `return {
      OnWorldReady = function()
        World.SpawnPrefab("npc_prefab", { x = ${start.x + 1}, z = ${start.z + 1} })
      end,
    }`,
  };
  const saved = await realm.worlds.saveRevision({
    worldId: 'zone_a',
    bytes: bytes(new Uint8Array(await encode(zone).arrayBuffer())),
    config: nodeConfig.zones[0]!,
    createdBy: 'author',
    authorizeDeclared: true,
  });
  expect(saved.manifest.client.some((d) => d.id === importedRegion.descriptor.id)).toBe(true);

  let httpRequests = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: settings.content.maxUploadBytes + 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      httpRequests++;
      try {
        if (url.pathname.startsWith('/node/')) {
          return await handleNodeRequest(
            req,
            url,
            realm,
            logger,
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
            logger,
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
  const nodeContent = new GatewayNodeClient(url, nodeKey, nodeConfig.id, join(dir, 'node-data'));
  const gatewayWorld = await nodeContent.loadWorld('zone_a', 'current');
  const registrarCalls: Array<{ size: number; dependencies: Ref[] }> = [];
  const world = await World.load(nodeConfig.zones[0]!, {
    runtimeDir: stageRuntime(join(dir, 'runtime')),
    worldsDir: join(dir, 'worlds'),
    assetsDir: join(dir, 'assets'),
    database: join(dir, 'world.sqlite'),
    logger,
    engineContent: engineContentRuntime,
    document: gatewayWorld.bytes,
    manifest: gatewayWorld.bundle.manifest,
    nodeContent,
    appearanceRegistrar: async (input) => {
      registrarCalls.push({
        size: bytes(JSON.stringify(input.representation)).byteLength,
        dependencies: input.dependencies,
      });
      return realm.handle(node, {
        op: 'registerEntityAppearance',
        worldId: input.worldId,
        worldRevision: input.worldRevision,
        representation: input.representation,
        dependencies: input.dependencies,
      }) as { appearanceId: string };
    },
  });
  cleanup.push(() => world.close());

  const visitor = await realm.authenticate('visitor', 'password-12345', true);
  const space = await realm.connect(visitor.session);
  const visitorGrant = realm.handle(node, { op: 'claim', ticket: space.ticket }) as Grant;
  const packets: Uint8Array[] = [];
  const firstControls: Record<string, unknown>[] = [];
  const first = new Participant(
    visitorGrant,
    world,
    1,
    (data) => packets.push(data.slice()),
    () => {},
    (msg) => firstControls.push(JSON.parse(msg)),
  );
  world.attach(first);

  const sceneA = world.sim.scene.nodes.get(heroA.id)!;
  const sceneB = world.sim.scene.nodes.get(heroB.id)!;
  for (const id of world.sim.scene.nodes.keys()) world.sim.scene.changed.add(id);
  const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };
  const nodesIn = (from: number) => {
    const result: ReturnType<typeof readNode>[] = [];
    for (let i = from; i < packets.length; i++) {
      const reader = new Reader(packets[i]!);
      if (reader.op === Op.Node) result.push(readNode(reader));
    }
    return result;
  };

  const beforeInitial = packets.length;
  world.tick();
  await flush();
  world.tick();
  await flush();
  expect(registrarCalls).toHaveLength(3);
  expect(Math.max(...registrarCalls.map((call) => call.size))).toBeGreaterThan(8192);
  const largeCall = registrarCalls.find((call) => call.size > 8192)!;
  expect(largeCall.dependencies.map((ref) => ref.id)).toContain(importedRegion.descriptor.id);
  const initialNodes = nodesIn(beforeInitial);
  expect(initialNodes.filter((entry) => entry.id === undefined)).toHaveLength(3);
  const createdNodes = initialNodes.filter((entry) => entry.id !== undefined);
  expect(createdNodes).toHaveLength(2);
  // NPC archetype default representations are converted to gateway tokens like authored ones.
  const npcNode = initialNodes.find(
    (entry) => entry.id === undefined && entry.patch.npc === 'warden',
  );
  expect(npcNode?.appearanceId).toBeTruthy();
  expect(npcNode?.appearanceId).not.toBe(
    initialNodes.find((entry) => entry.id === undefined)!.appearanceId,
  );
  const spawnedRoot = createdNodes.find((entry) => !entry.patch.parent);
  const spawnedChild = createdNodes.find((entry) => !!entry.patch.parent);
  expect(spawnedRoot).toBeDefined();
  expect(spawnedChild).toBeDefined();
  expect(spawnedChild!.patch.parent).toBe(spawnedRoot!.id);
  const sharedToken = initialNodes.find(
    (entry) => entry.id === undefined && entry.patch.npc !== 'warden',
  )!.appearanceId!;
  expect(
    initialNodes
      .filter((entry) => entry.id === undefined && entry.patch.npc !== 'warden')
      .every((entry) => entry.appearanceId === sharedToken),
  ).toBe(true);
  expect(spawnedRoot!.appearanceId).toBe(sharedToken);
  expect(spawnedChild!.appearanceId).not.toBe(sharedToken);
  expect(sharedToken).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  const payloadSize = bytes(JSON.stringify(largeRepresentation)).byteLength;
  for (const packet of packets.slice(beforeInitial)) {
    expect(packet.byteLength).toBeLessThan(512);
    expect(new TextDecoder().decode(packet)).not.toContain('engine://');
    expect(new TextDecoder().decode(packet)).not.toContain(importedRegion.descriptor.id);
  }
  expect(payloadSize).toBeGreaterThan(8192);

  // A transform update does not retransmit the authored definition or register again.
  const beforeUpdate = packets.length;
  sceneA.transform.x += 1;
  world.sim.scene.refresh(sceneA.id);
  world.tick();
  const updated = nodesIn(beforeUpdate);
  expect(updated).toHaveLength(1);
  expect(updated[0]!.appearanceId).toBe(sharedToken);
  expect(updated[0]!.patch).not.toHaveProperty('representation');
  expect(registrarCalls).toHaveLength(3);
  expect(packets[packets.length - 1]!.byteLength).toBeLessThan(512);
  const initialPacketMax = Math.max(...packets.slice(beforeInitial).map((packet) => packet.byteLength));
  console.log(
    `[appearance-replication] authoredRepresentationBytes=${payloadSize} ` +
      `initialNodePacketMaxBytes=${initialPacketMax} ` +
      `transformUpdatePacketBytes=${packets[packets.length - 1]!.byteLength} ` +
      `uniqueDefinitions=${registrarCalls.length}`,
  );

  // Late join replays the same opaque tokens from the server's latest state.
  const bob = await realm.authenticate('bob', 'password-12345', true);
  const bobSpace = await realm.connect(bob.session);
  const bobGrant = realm.handle(node, { op: 'claim', ticket: bobSpace.ticket }) as Grant;
  const latePackets: Uint8Array[] = [];
  const lateControls: Record<string, unknown>[] = [];
  const late = new Participant(
    bobGrant,
    world,
    2,
    (data) => latePackets.push(data.slice()),
    () => {},
    (msg) => lateControls.push(JSON.parse(msg)),
  );
  world.attach(late);
  const lateNodes: ReturnType<typeof readNode>[] = [];
  for (const packet of latePackets) {
    const reader = new Reader(packet);
    if (reader.op === Op.Node) lateNodes.push(readNode(reader));
  }
  expect(lateNodes.find((entry) => entry.id === spawnedRoot!.id)?.appearanceId).toBe(sharedToken);
  expect(lateNodes.find((entry) => entry.id === spawnedChild!.id)?.appearanceId).toBe(
    spawnedChild!.appearanceId,
  );
  expect(
    lateNodes
      .filter((entry) => entry.id === undefined && entry.patch.npc !== 'warden')
      .every((entry) => entry.appearanceId === sharedToken),
  ).toBe(true);
  expect(registrarCalls).toHaveLength(3);
  // Live character appearance updates propagate to the player and authorized peers.
  first.authorized.add(late.avatar.id);
  world.updateAppearance(late, 'equipment-style-token');
  expect(
    lateControls.some(
      (message) => message.op === 'playerAppearance' && message.appearance === 'equipment-style-token',
    ),
  ).toBe(true);
  expect(
    firstControls.some(
      (message) =>
        message.op === 'playerAppearance' &&
        message.playerId === late.avatar.id &&
        message.appearance === 'equipment-style-token',
    ),
  ).toBe(true);

  // Runtime appearance replacement registers a new token; clearing sends an
  // explicit no-visual update without re-registering.
  const beforeChange = packets.length;
  sceneA.representation = { base: HAIR, scale: 1.1 };
  world.sim.scene.refresh(sceneA.id);
  world.tick();
  await flush();
  world.tick();
  await flush();
  const changed = nodesIn(beforeChange).filter((entry) => entry.id === undefined);
  expect(changed.some((entry) => entry.appearanceId && entry.appearanceId !== sharedToken)).toBe(true);
  const replacementToken = changed.find((entry) => entry.appearanceId && entry.appearanceId !== sharedToken)!.appearanceId!;
  expect(registrarCalls).toHaveLength(4);
  expect(packets[packets.length - 1]!.byteLength).toBeLessThan(512);

  const beforeClear = packets.length;
  sceneA.representation = null;
  world.sim.scene.refresh(sceneA.id);
  world.tick();
  const cleared = nodesIn(beforeClear);
  expect(cleared.some((entry) => entry.appearanceId === null)).toBe(true);
  expect(registrarCalls).toHaveLength(4);

  // Removing an earlier appearance resets the entity to its simple mesh without registering.
  const beforeReset = packets.length;
  sceneA.representation = undefined;
  sceneA.mesh = 'marker';
  world.sim.scene.refresh(sceneA.id);
  world.tick();
  const resetNodes = nodesIn(beforeReset);
  expect(
    resetNodes.some(
      (entry) => entry.appearanceReset && entry.appearanceId === undefined,
    ),
  ).toBe(true);
  expect(registrarCalls).toHaveLength(4);

  // Cold client cache with no environment mounted resolves the token through
  // the admitted gateway appearance route and renders the real large set.
  const target = new Resources('client');
  target.mount(await foundation());
  target.mount(
    engineContentCollection(index, async (relativePath: string) =>
      new Blob([await Bun.file(join(root, 'public/content', relativePath)).arrayBuffer()]),
    ),
  );
  const client = new GatewayContentSession(
    { name: 'appearance client', url },
    {
      session: visitor.session,
      account: visitor.account,
      expiresAt: visitor.expiresAt,
      roles: visitor.roles,
      effective: visitor.effective,
    },
    15000,
    target,
    () => target.catalog('engine:content')?.revision,
  );
  cleanup.push(() => client.dispose());
  const scope = await client.openAppearance(sharedToken);
  expect(scope.representation.regionSet).toMatch(/^runtime:[0-9a-f]{64}$/);
  expect(scope.representation.parts).toHaveLength(16);
  expect(target.describe(scope.representation.regionSet!).kind).toBe('model-regions');
  const regionBytes = await target.read(scope.representation.regionSet!);
  expect((JSON.parse(await regionBytes.text()) as { regions: unknown[] }).regions).toHaveLength(128);
  const cache = new ModelAssetCache(target);
  const visual = new CharacterVisual(cache);
  try {
    const state = await visual.setRepresentation(scope.representation);
    expect(state.state).toBe('ready');
    expect(state.error).toBeUndefined();
    expect(state.partErrors).toEqual([]);
  } finally {
    visual.dispose();
    cache.dispose();
    scope.release();
  }
  expect(httpRequests).toBeGreaterThan(0);

  // The replaced appearance token remains independently resolvable.
  const replacementScope = await client.openAppearance(replacementToken);
  expect(replacementScope.representation.base).toBe(HAIR);
  expect(replacementScope.representation.regionSet).toBeUndefined();
  replacementScope.release();

  // The appearance route still enforces admission: an unclaimed account is denied.
  const outsider = await realm.authenticate('outsider', 'password-12345', true);
  const denied = await fetch(url + '/content/runtime/appearances/' + sharedToken, {
    headers: { Authorization: 'Bearer ' + outsider.session },
  });
  expect(denied.status).toBe(403);
}, 20000);
