import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { parseLibrary } from '../../src/engine/gameplay/library';
import type { ContentActor } from '../packages/gateway/content';

const root = resolve(import.meta.dir, '../..');
const packsDir = join(root, 'content/packs');
const requiredPacks = ['fantasy-props', 'medieval-village', 'coop-salvage', 'contentdemo'];
const packsAvailable = requiredPacks.every((slug) =>
  existsSync(join(packsDir, slug, 'pack.yaml')),
);

test.skipIf(!packsAvailable)(
  'gateway migrates content packs, preserves restrictions and ships a client library projection',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkforge-content-packs-'));
    const config: Deployment = {
      realm: 'content-demo',
      host: '127.0.0.1',
      port: 0,
      database: ':memory:',
      start: 'contentdemo',
      registration: false,
      nodes: [],
    };
    const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
    const realm = new Realm(config, {
      dataDir: dir,
      worldsDir: join(root, 'public'),
      assetsDir: packsDir,
      contentDir: join(dir, 'content'),
      settings: settings.gateway,
      content: settings.content,
      logger: createLogger('error', { silent: true }),
    });
    try {
      const migration = await realm.worlds.migrateLegacy({
        assetsDir: packsDir,
        worldsDir: join(root, 'public'),
        zones: [{ id: 'contentdemo', file: 'content-demo.inkforge' }],
      });
      expect(migration.diagnostics).toEqual([]);
      expect(migration.packs).toBe(requiredPacks.length);
      expect(migration.worlds).toBe(1);
      expect(migration.resources).toBe(202 + 375 + 206 + 2);

      const operator: ContentActor = {
        account: '@test-operator',
        access: {
          roles: ['admin'],
          permissions: {},
          effective: {
            permissions: { 'content.*': true, 'world.*': true, 'admin.*': true },
          },
        },
      };
      const chest = realm.content.detail(operator, 'fantasyprops:models/Chest_Wood.gltf');
      expect(chest.revisions[0]!.restrictions).toEqual([]);
      expect(chest.revisions[0]!.effectiveRestrictions).toEqual([]);
      const clock = realm.content.detail(operator, 'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf');
      const clockRevision = clock.publishedRevision ?? clock.revisions[0]!.revision;
      expect(clock.revisions[0]!.restrictions).toEqual(['export']);
      expect(clock.revisions[0]!.restrictionProvenance).toEqual([
        { restriction: 'export', authority: 'pack', source: 'salvage:shared' },
      ]);
      expect(clock.revisions[0]!.effectiveRestrictions).toEqual(['export']);
      expect((await realm.content.exportPolicy(operator, clock.id)).allowed).toBe(false);
      const rawClock = realm.content.readRevisionSystem(clock.id, clockRevision);
      expect(rawClock.bytes.length).toBeGreaterThan(0);

      // The demo library has server scripts; gateway keeps raw server bytes and exposes a client projection.
      const serverLibrary = realm.content.detail(operator, 'contentdemo:shared/library');
      const serverLibraryRevision = serverLibrary.publishedRevision ?? serverLibrary.revisions[0]!.revision;
      const raw = new TextDecoder().decode(
        realm.content.readRevisionSystem(serverLibrary.id, serverLibraryRevision).bytes,
      );
      expect(parseLibrary(raw).scripts?.['contentdemo:scripts/container']?.audience).toBe('server');
      const projection = realm.content.clientProjectionOf(
        serverLibrary.id,
        serverLibraryRevision,
      );
      expect(projection.id).toBe('contentdemo:shared/library.client');
      const clientRaw = new TextDecoder().decode(
        realm.content.readRevisionSystem(projection.id, projection.revision).bytes,
      );
      const clientLibrary = parseLibrary(clientRaw);
      expect(clientLibrary.scripts).toEqual({});
      expect(clientLibrary.rpg).toContain('fp_gold_key');

      const bundle = realm.worlds.bundleFor('contentdemo', 'current');
      expect(bundle.manifest.client.some((d) => d.id === 'fantasyprops:models/Chest_Wood.gltf')).toBe(
        true,
      );
      expect(bundle.manifest.client.some((d) => d.id === 'medievalvillage:models/Wall_Plaster_Straight.gltf')).toBe(
        true,
      );
      expect(
        bundle.manifest.client.some(
          (d) => d.id === 'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf',
        ),
      ).toBe(true);
      expect(bundle.manifest.server.some((d) => d.id === 'contentdemo:shared/library')).toBe(true);
      expect(bundle.manifest.client.some((d) => d.id === 'contentdemo:shared/library.client')).toBe(
        true,
      );
      expect(bundle.manifest.server.some((d) => d.id === 'contentdemo:animations/character_ual.json')).toBe(
        true,
      );
      expect(bundle.manifest.client.some((d) => d.id === 'contentdemo:animations/character_ual.json')).toBe(
        true,
      );
      const ualProfile = realm.content.detail(operator, 'contentdemo:animations/character_ual.json');
      expect(ualProfile.kind).toBe('animation-profile');
      expect(ualProfile.revisions[0]!.dependencies.map((d) => d.id).sort()).toEqual([
        'engine:animations/characters/UAL1_Standard.glb',
        'engine:animations/characters/UAL2_Standard.glb',
      ]);
    } finally {
      realm.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);
