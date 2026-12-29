import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import { bearer, makeHeaders, makeReply, type Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { librariesFor, parseLibrary, resourceLibrariesFor } from '../../src/engine/gameplay/library';
import { decode, makeZone } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { hydrateAuthoringResources } from '../../src/resources/authoringHydration';
import { foundation } from '../../src/resources/foundation';
import { Resources } from '../../src/resources/resolver';
import { engineContentCollection } from '../../src/resources/engineContent';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';
import { GatewayContentSession } from '../../src/resources/gatewayContent';
import type { ContentActor } from '../packages/gateway/content';

const root = resolve(import.meta.dir, '../..');
const packsDir = join(root, 'content/packs');
const requiredPacks = [
  'fantasy-props',
  'medieval-village',
  'coop-salvage',
  'contentdemo',
  'inkforge-behaviors',
  'fantasy-functional',
  'medieval-functional',
  'salvage-functional',
];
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
      expect(migration.resources).toBe(202 + 375 + 206 + 2 + 4);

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

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out.sort();
}

test.skipIf(!packsAvailable)(
  'real HTTP gateway catalog keeps engine-backed contentdemo deps, preserves server audience boundary, and hydrates libraryRefs without dirtying zones',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkforge-content-auth-'));
    const headers = makeHeaders('*');
    const reply = makeReply('*');
    const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
    const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
    const config: Deployment = {
      realm: 'content-demo-auth',
      host: '127.0.0.1',
      port: 0,
      database: 'accounts.sqlite',
      start: 'contentdemo',
      registration: true,
      nodes: [],
    };
    const realm = new Realm(config, {
      dataDir: dir,
      worldsDir: join(root, 'public'),
      assetsDir: packsDir,
      contentDir: join(dir, 'content'),
      settings: settings.gateway,
      content: settings.content,
      engineResources: index.catalog.resources,
      logger: createLogger('error', { silent: true }),
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const reqUrl = new URL(request.url);
        try {
          if (request.method === 'POST' && reqUrl.pathname === '/login') {
            const body = (await request.json()) as { name?: string; password?: string };
            return reply(
              await realm.authenticate(String(body.name ?? ''), String(body.password ?? ''), false),
            );
          }
          if (reqUrl.pathname === '/content' || reqUrl.pathname.startsWith('/content/')) {
            return await handleContentRequest(
              request,
              reqUrl,
              realm,
              bearer(request) ?? '',
              settings.content.maxUploadBytes,
              reply,
              headers,
            );
          }
          return reply({ error: 'Not found' }, 404);
        } catch (error) {
          return reply({ error: (error as Error).message || 'Request failed' }, 401);
        }
      },
    });
    const url = `http://127.0.0.1:${server.port}`;
    const login = async (name: string, password: string) => {
      const res = await fetch(`${url}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, password }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        session: string;
        account: string;
        expiresAt?: number;
        roles?: string[];
        effective?: { permissions: Record<string, boolean> };
      };
    };
    const makeResources = async () => {
      const target = new Resources('client');
      target.mount(await foundation());
      target.mount(
        engineContentCollection(index, async (relativePath: string) =>
          new Blob([await Bun.file(join(root, 'public/content', relativePath)).arrayBuffer()]),
        ),
      );
      return target;
    };
    try {
      await realm.worlds.migrateLegacy({
        assetsDir: packsDir,
        worldsDir: join(root, 'public'),
        zones: [{ id: 'contentdemo', file: 'content-demo.inkforge' }],
      });

      const adminPassword = 'AdminPassword12345';
      const playerPassword = 'PlayerPassword12345';
      await realm.authenticate('admin', adminPassword, true);
      realm.access.edit('@operator', {
        op: 'override',
        account: 'admin',
        permissions: { 'content.*': true, 'world.*': true, 'admin.*': true },
      });
      await realm.authenticate('player', playerPassword, true);

      const adminAuth = await login('admin', adminPassword);
      const playerAuth = await login('player', playerPassword);

      const adminResources = await makeResources();
      const playerResources = await makeResources();
      const adminSession = new GatewayContentSession(
        { name: 'admin-gw', url },
        adminAuth,
        15000,
        adminResources,
        () => adminResources.catalog('engine:content')?.revision,
      );
      const playerSession = new GatewayContentSession(
        { name: 'player-gw', url },
        playerAuth,
        15000,
        playerResources,
        () => playerResources.catalog('engine:content')?.revision,
      );

      // 1. /content/catalog must include contentdemo:animations/character_ual.json and
      //    contentdemo:shared/library.client, and must NEVER leak server-audience library.
      const adminCatalog = await adminSession.refreshCatalog(index.catalog.revision);
      expect(adminCatalog.resources.some((d) => d.id === 'contentdemo:animations/character_ual.json')).toBe(true);
      expect(adminCatalog.resources.some((d) => d.id === 'contentdemo:shared/library.client')).toBe(true);
      expect(adminCatalog.resources.some((d) => d.id === 'contentdemo:shared/library')).toBe(false);

      const playerCatalog = await playerSession.refreshCatalog(index.catalog.revision);
      expect(playerCatalog.resources.some((d) => d.id === 'contentdemo:animations/character_ual.json')).toBe(true);
      expect(playerCatalog.resources.some((d) => d.id === 'contentdemo:shared/library.client')).toBe(true);
      expect(playerCatalog.resources.some((d) => d.id === 'contentdemo:shared/library')).toBe(false);

      // 2. Ordinary gameplay client cannot read the server-audience library or its blob.
      const playerDetailRes = await fetch(
        `${url}/content/resources/${encodeURIComponent('contentdemo:shared/library')}`,
        { headers: { Authorization: `Bearer ${playerAuth.session}` } },
      );
      expect(playerDetailRes.status).toBe(403);
      const playerBlobRes = await fetch(
        `${url}/content/resources/${encodeURIComponent('contentdemo:shared/library')}/blob`,
        { headers: { Authorization: `Bearer ${playerAuth.session}` } },
      );
      expect(playerBlobRes.status).toBe(403);

      // 3. Authorized creator hydrating contentdemo (r1) resolves character_ual.json AND
      //    contentdemo:scripts/anim_trigger without mutating zone.resourceRefs.
      const demoBytes = readFileSync(join(root, 'public/content-demo.inkforge'));
      const demoZone = await decode(new Blob([demoBytes]));
      expect(demoZone.resourceRefs).toBeUndefined();
      const hydrated = await hydrateAuthoringResources(demoZone, adminResources, adminSession);
      expect(demoZone.resourceRefs).toBeUndefined();
      expect(hydrated.descriptorsByLogical.has('contentdemo:animations/character_ual.json')).toBe(true);
      expect(hydrated.descriptorsByLogical.has('contentdemo:shared/library')).toBe(true);
      const profileRef = hydrated.descriptorsByLogical.get('contentdemo:animations/character_ual.json')![0]!;
      expect(adminResources.describe({ id: profileRef.id, revision: profileRef.revision })).toBeDefined();
      const profileText = await (
        await adminResources.read({ id: profileRef.id, revision: profileRef.revision })
      ).text();
      expect(JSON.parse(profileText).clips.length).toBeGreaterThanOrEqual(7);
      const attachedLibs = [
        ...(librariesFor(demoZone) ?? []),
        ...(resourceLibrariesFor(demoZone) ?? []),
      ];
      expect(attachedLibs.some((lib) => !!lib.scripts?.['contentdemo:scripts/anim_trigger'])).toBe(true);

      // 4. Newly created world with libraryRefs stays clean and resolves both refs.
      const freshZone = makeZone(
        'Fresh C4 World',
        { surfaces: [], images: {} },
        undefined,
        undefined,
        demoZone.terrain,
      );
      freshZone.libraryRefs = ['contentdemo:shared/library'];
      const npc = entity('Fresh NPC');
      npc.representation = {
        base: 'engine:models/characters/Superhero_Female_FullBody.gltf',
        animationProfile: 'contentdemo:animations/character_ual.json',
      };
      npc.scripts.push({ script: 'contentdemo:scripts/anim_trigger', props: {} });
      freshZone.entities.push(npc);
      const freshHydrated = await hydrateAuthoringResources(freshZone, adminResources, adminSession);
      expect(freshZone.resourceRefs).toBeUndefined();
      expect(freshHydrated.descriptorsByLogical.has('contentdemo:animations/character_ual.json')).toBe(true);
      expect(
        [...(librariesFor(freshZone) ?? []), ...(resourceLibrariesFor(freshZone) ?? [])].some(
          (lib) => !!lib.scripts?.['contentdemo:scripts/anim_trigger'],
        ),
      ).toBe(true);

      // 5. Client-only player falls back gracefully to contentdemo:shared/library.client
      //    without exposing server scripts.
      const playerZone = makeZone(
        'Player View',
        { surfaces: [], images: {} },
        undefined,
        undefined,
        demoZone.terrain,
      );
      playerZone.libraryRefs = ['contentdemo:shared/library'];
      const playerHydrated = await hydrateAuthoringResources(playerZone, playerResources, playerSession);
      expect(playerHydrated.descriptorsByLogical.has('contentdemo:shared/library')).toBe(false);
      expect(playerHydrated.descriptorsByLogical.has('contentdemo:shared/library.client')).toBe(true);
      expect(playerHydrated.descriptorsByLogical.has('contentdemo:animations/character_ual.json')).toBe(true);
      expect(
        [...(librariesFor(playerZone) ?? []), ...(resourceLibrariesFor(playerZone) ?? [])].some(
          (lib) => !!lib.scripts?.['contentdemo:scripts/anim_trigger'],
        ),
      ).toBe(false);
      adminSession.dispose();
      playerSession.dispose();
    } finally {
      server.stop(true);
      realm.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);

test.skipIf(!packsAvailable)(
  'importLegacyPack rolls back SQLite rows, cleans newly written blobs, preserves existing restrictions, and succeeds on retry',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkforge-pack-rollback-'));
    const config: Deployment = {
      realm: 'rollback-test',
      host: '127.0.0.1',
      port: 0,
      database: 'rollback.sqlite',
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
    try {
      await realm.worlds.migrateLegacy({
        assetsDir: packsDir,
        worldsDir: join(root, 'public'),
        zones: [{ id: 'contentdemo', file: 'content-demo.inkforge' }],
      });

      const blobsDir = join(dir, 'content', 'blobs');
      const clockBefore = realm.content.detail(
        operator,
        'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf',
      );
      const clockRevBefore = clockBefore.publishedRevision ?? clockBefore.revisions[0]!.revision;
      const blobsBefore = listFilesRecursive(blobsDir);

      // Simulate a failure mid-transaction on the second item AFTER both new blobs are written.
      const inspectDb = new Database(join(dir, 'rollback.sqlite'));
      try {
        inspectDb.exec(`
          CREATE TRIGGER fail_rollbacktest_insert
          BEFORE INSERT ON content_resources
          WHEN NEW.id = 'rollbacktest:scripts/second.lua'
          BEGIN
            SELECT RAISE(ABORT, 'simulated mid-pack failure');
          END;
        `);

        const firstBytes = new TextEncoder().encode('-- unique rollback first script ' + Date.now());
        const secondBytes = new TextEncoder().encode('-- unique rollback second script ' + Date.now());
        const batch = [
          {
            sourceKey: 'rollbacktest:first',
            id: 'rollbacktest:scripts/first.lua',
            kind: 'script' as const,
            audience: 'client' as const,
            bytes: firstBytes as Uint8Array<ArrayBuffer>,
            dependencies: [],
            restrictions: ['export'] as const,
            restrictionProvenance: [
              { restriction: 'export' as const, authority: 'pack' as const, source: 'rollbacktest:pack' },
            ],
          },
          {
            sourceKey: 'rollbacktest:second',
            id: 'rollbacktest:scripts/second.lua',
            kind: 'script' as const,
            audience: 'client' as const,
            bytes: secondBytes as Uint8Array<ArrayBuffer>,
            dependencies: [],
          },
        ];

        await expect(realm.content.importLegacyPack(batch)).rejects.toThrow('simulated mid-pack failure');

        // SQLite rollback: zero rows left for either resource in all content tables.
        for (const table of ['content_resources', 'content_revisions']) {
          const count = inspectDb
            .query<{ c: number }, []>(
              `SELECT COUNT(*) AS c FROM ${table} WHERE id IN ('rollbacktest:scripts/first.lua', 'rollbacktest:scripts/second.lua')`,
            )
            .get()!.c;
          expect(count).toBe(0);
        }
        const derivCount = inspectDb
          .query<{ c: number }, []>(
            `SELECT COUNT(*) AS c FROM content_derivations WHERE source_id LIKE 'rollbacktest:%' OR target_id LIKE 'rollbacktest:%'`,
          )
          .get()!.c;
        expect(derivCount).toBe(0);
        const sourceCount = inspectDb
          .query<{ c: number }, []>(
            `SELECT COUNT(*) AS c FROM content_legacy_sources WHERE target_id LIKE 'rollbacktest:%'`,
          )
          .get()!.c;
        expect(sourceCount).toBe(0);

        // Zero orphaned new blob files left on disk.
        expect(listFilesRecursive(blobsDir)).toEqual(blobsBefore);

        // Existing revisions and restrictions are completely intact.
        const clockAfterFail = realm.content.detail(
          operator,
          'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf',
        );
        expect(clockAfterFail.publishedRevision ?? clockAfterFail.revisions[0]!.revision).toBe(
          clockRevBefore,
        );
        expect(clockAfterFail.revisions[0]!.restrictions).toEqual(['export']);
        expect(clockAfterFail.revisions[0]!.restrictionProvenance).toEqual([
          { restriction: 'export', authority: 'pack', source: 'salvage:shared' },
        ]);

        // Remove simulated failure and retry the exact same batch -> succeeds cleanly.
        inspectDb.exec('DROP TRIGGER fail_rollbacktest_insert;');
        const retried = await realm.content.importLegacyPack(batch);
        expect(retried.size).toBe(2);
        const first = realm.content.detail(operator, 'rollbacktest:scripts/first.lua');
        expect(first.publishedRevision).toBeDefined();
        expect(first.revisions[0]!.restrictions).toEqual(['export']);
        expect(first.revisions[0]!.restrictionProvenance).toEqual([
          { restriction: 'export', authority: 'pack', source: 'rollbacktest:pack' },
        ]);
        const second = realm.content.detail(operator, 'rollbacktest:scripts/second.lua');
        expect(second.publishedRevision).toBeDefined();
        expect(listFilesRecursive(blobsDir).length).toBe(blobsBefore.length + 2);
      } finally {
        inspectDb.close();
      }
    } finally {
      realm.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);
