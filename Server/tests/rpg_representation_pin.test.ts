import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { Realm } from '../packages/gateway/realm';
import { handleNodeRequest } from '../packages/gateway/nodeRoutes';
import { GatewayNodeClient } from '../packages/server/gatewayContent';
import { prepare } from '../packages/server/content';
import {
  makeHeaders,
  makeReply,
  type Deployment,
  type NodeConfig,
} from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { reference } from '../../src/resources/catalog';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';
import { engineContentCollection, engineContentRef } from '../../src/resources/engineContent';
import { decode, encode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { parseCatalog } from '../../src/engine/gameplay/catalog';
import { applyNpcRepresentationDefaults } from '../../src/engine/gameplay/appearance';

const root = resolve(import.meta.dir, '../..');
const headers = makeHeaders('*');
const reply = makeReply('*');
const logger = createLogger('error', { silent: true });
const HAIR = 'engine://models/characters/SuperheroBase/Hair_Long.gltf';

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

test('RPG player and NPC representation pins resolve their exact published revision, not the latest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-rpg-pin-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 4 * 1024 * 1024;
  const nodeKey = 'node-key';
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:1',
    zones: [{ id: 'zone_a', file: 'zone_a.inkforge' }],
  };
  const config: Deployment = {
    realm: 'rpg-pin',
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
    assetsDir: join(dir, 'assets'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    engineResources: index.catalog.resources,
    nodeKey: (key) => (key === nodeKey ? nodeConfig : undefined),
    logger,
  });
  cleanup.push(() => realm.close());

  const v1 = { base: HAIR };
  const v2 = { base: HAIR, scale: 1.2 };
  const rep1 = await realm.content.importLegacyResource({
    sourceKey: 'hero-rep-v1',
    id: 'test:representations/hero',
    kind: 'representation',
    audience: 'client',
    bytes: bytes(JSON.stringify(v1)),
    dependencies: [],
    visibility: 'public',
  });
  const rep2 = await realm.content.importLegacyResource({
    sourceKey: 'hero-rep-v2',
    id: 'test:representations/hero',
    kind: 'representation',
    audience: 'client',
    bytes: bytes(JSON.stringify(v2)),
    dependencies: [],
    visibility: 'public',
  });
  expect(rep2.descriptor.revision).not.toBe(rep1.descriptor.revision);
  const ref1 = reference(rep1.descriptor);
  const rpgText = `player:
  name: Hero
  representationRef:
    id: ${ref1.id}
    revision: "${ref1.revision}"
    sha256: ${ref1.sha256}
npcs:
  warden:
    name: Warden
    representationRef:
      id: ${ref1.id}
      revision: "${ref1.revision}"
      sha256: ${ref1.sha256}
`;
  const rpg = await realm.content.importLegacyResource({
    sourceKey: 'warden-rpg-v1',
    id: 'test:rpg/warden.yaml',
    kind: 'rpg',
    audience: 'server',
    bytes: bytes(rpgText),
    dependencies: [ref1],
    visibility: 'public',
  });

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
  zone.resourceRefs = [reference(rpg.descriptor)];
  const saved = await realm.worlds.saveRevision({
    worldId: 'zone_a',
    bytes: bytes(new Uint8Array(await encode(zone).arrayBuffer())),
    config: nodeConfig.zones[0]!,
    createdBy: 'author',
    authorizeDeclared: true,
  });
  expect(saved.manifest.server.some((d) => d.id === rpg.descriptor.id)).toBe(true);
  expect(
    saved.manifest.server.some(
      (d) => d.id === ref1.id && d.revision === ref1.revision && d.sha256 === ref1.sha256,
    ),
  ).toBe(true);
  expect(
    saved.manifest.server.some(
      (d) => d.id === rep2.descriptor.id && d.revision === rep2.descriptor.revision,
    ),
  ).toBe(false);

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
            logger,
            settings.content.maxUploadBytes,
            reply,
            headers,
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message }, 400);
      }
    },
  });
  cleanup.push(() => server.stop(true));
  const nodeContent = new GatewayNodeClient(
    `http://127.0.0.1:${server.port}`,
    nodeKey,
    nodeConfig.id,
    join(dir, 'node-data'),
  );
  const gatewayWorld = await nodeContent.loadWorld('zone_a', 'current');
  const prepared = await prepare(nodeConfig.zones[0]!, {
    worldsDir: join(dir, 'worlds'),
    assetsDir: join(dir, 'assets'),
    engineContent: {
      index,
      ref: engineContentRef(index),
      collection: engineContentCollection(index, async (relativePath: string) =>
        new Blob([await Bun.file(join(root, 'public/content', relativePath)).arrayBuffer()]),
      ),
    },
    document: gatewayWorld.bytes,
    manifest: gatewayWorld.bundle.manifest,
    nodeContent,
  });
  expect(prepared.appearanceDefault?.representation).toEqual(v1);
  const rewritten = parse(prepared.zone.rpg!) as {
    player: { representation: unknown; representationRef: unknown };
    npcs: { warden: { representation: unknown; representationRef: unknown } };
  };
  expect(rewritten.player.representation).toEqual(v1);
  expect(rewritten.player.representationRef).toEqual(ref1);
  expect(rewritten.npcs.warden.representation).toEqual(v1);
  expect(rewritten.npcs.warden.representationRef).toEqual(ref1);

  const catalog = parseCatalog(prepared.zone.rpg!);
  const guard = entity('Guard');
  guard.npc = 'warden';
  applyNpcRepresentationDefaults({ entities: [guard] }, catalog);
  expect(guard.representation).toEqual(v1);
  expect(guard.representationRef).toEqual(ref1);
}, 15000);
