import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import type { ContentActor } from '../packages/gateway/content';
import { evaluateZoneExportPolicy } from '../../src/resources/restrictions';
import { decode } from '../../src/engine/world';

const root = resolve(import.meta.dir, '../..');
const packsDir = join(root, 'content/packs');
const sourceAvailable = ['fantasy-props', 'medieval-village', 'coop-salvage'].every((s) =>
  existsSync(join(packsDir, s, 'pack.yaml')),
);

test.skipIf(!sourceAvailable)(
  'gateway topologically migrates functional packs, enforces inherited export restrictions on salvagefunc, and allows reference-only contentdemo export',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkforge-func-packs-gw-'));
    const config: Deployment = {
      realm: 'func-packs-test',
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
    const operator: ContentActor = {
      account: '@operator',
      access: {
        roles: ['admin'],
        permissions: {},
        effective: {
          permissions: { 'content.*': true, 'world.*': true, 'admin.*': true },
        },
      },
    };
    try {
      const migration = await realm.worlds.migrateLegacy({
        assetsDir: packsDir,
        worldsDir: join(root, 'public'),
        zones: [{ id: 'contentdemo', file: 'content-demo.inkforge' }],
      });
      expect(migration.diagnostics).toEqual([]);
      expect(migration.packs).toBe(8);

      // Exportable packs stay freely exportable.
      expect((await realm.content.exportPolicy(operator, 'behaviors:shared/library')).allowed).toBe(
        true,
      );
      expect(
        (await realm.content.exportPolicy(operator, 'fantasyfunc:shared/library')).allowed,
      ).toBe(true);
      expect(
        (await realm.content.exportPolicy(operator, 'medievalfunc:shared/library')).allowed,
      ).toBe(true);

      // salvagefunc inherits export restriction from salvage:shared via its model dependencies
      // (both the full server library and its derived client projection).
      const sfPolicy = await realm.content.exportPolicy(operator, 'salvagefunc:shared/library');
      expect(sfPolicy.allowed).toBe(false);
      expect(sfPolicy.blockers.some((b) => b.source === 'salvage:shared')).toBe(true);
      const sfClientPolicy = await realm.content.exportPolicy(
        operator,
        'salvagefunc:shared/library.client',
      );
      expect(sfClientPolicy.allowed).toBe(false);
      expect(sfClientPolicy.blockers.some((b) => b.source === 'salvage:shared')).toBe(true);

      // contentdemo manifest delivers all 8 libraries (with server behaviors + client projections).
      const bundle = realm.worlds.bundleFor('contentdemo', 'current');
      expect(bundle.manifest.server.some((d) => d.id === 'behaviors:shared/library')).toBe(true);
      expect(bundle.manifest.client.some((d) => d.id === 'behaviors:shared/library.client')).toBe(
        true,
      );
      expect(bundle.manifest.server.some((d) => d.id === 'fantasyfunc:shared/library')).toBe(true);
      expect(bundle.manifest.client.some((d) => d.id === 'fantasyfunc:shared/library.client')).toBe(
        true,
      );
      expect(bundle.manifest.server.some((d) => d.id === 'medievalfunc:shared/library')).toBe(true);
      expect(bundle.manifest.client.some((d) => d.id === 'medievalfunc:shared/library.client')).toBe(
        true,
      );
      expect(bundle.manifest.server.some((d) => d.id === 'salvagefunc:shared/library')).toBe(true);
      expect(bundle.manifest.client.some((d) => d.id === 'salvagefunc:shared/library.client')).toBe(
        true,
      );

      // Reference-only .inkforge zone export succeeds (zero embedded restricted bytes).
      const demoZone = await decode(Bun.file(join(root, 'public/content-demo.inkforge')));
      expect(demoZone.libraryRefs).toContain('behaviors:shared/library');
      expect(demoZone.libraryRefs).toContain('fantasyfunc:shared/library');
      expect(demoZone.libraryRefs).toContain('medievalfunc:shared/library');
      expect(demoZone.libraryRefs).toContain('salvagefunc:shared/library');
      const zonePolicy = evaluateZoneExportPolicy(demoZone, (ref) =>
        realm.content.policyDescriptor(ref),
      );
      expect(zonePolicy.allowed).toBe(true);
    } finally {
      realm.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);
