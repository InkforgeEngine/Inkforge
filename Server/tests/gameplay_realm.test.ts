import { describe, expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm, type NodeLink } from '../packages/gateway/realm';
import { World, Participant } from '../packages/server/world';
import { encode, makeZone } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { defaults } from '../../src/engine/terrain';
const testLib = () => ({
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
});
import { sha256 } from '../../src/resources/catalog';
import type { Deployment, Grant } from '../packages/shared/deployment';
import { version, type Route } from '../packages/shared/protocol';

const repoRoot = resolve(import.meta.dir, '../..');

function stageRuntime(targetDir: string) {
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(repoRoot, 'src/scripting/lua/engine/scene.lua'), join(targetDir, 'scene.lua'));
  cpSync(join(repoRoot, 'src/scripting/lua'), join(targetDir, 'lua'), { recursive: true });
  copyFileSync(join(repoRoot, 'node_modules/wasmoon/dist/glue.wasm'), join(targetDir, 'glue.wasm'));
  return targetDir;
}

function fakeNode(id: string, zones: string[], endpoint: string): NodeLink {
  return {
    data: {
      config: {
        id,
        host: '127.0.0.1',
        port: 0,
        endpoint,
        zones: zones.map((z) => ({ id: z, file: `${z}.inkforge` })),
      },
      ready: false,
      last: Date.now(),
    },
    send: () => 1,
    terminate: () => {},
  } as unknown as NodeLink;
}

describe('Dual-scope PlayerData across Gateway travel + World persistence', () => {
  test('realm PlayerData follows players across zones and reconnects while world data stays local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkforge-pd-'));
    try {
      const runtimeDir = stageRuntime(join(dir, 'runtime'));
      const luaMain = `
        local M = {}
        function M:OnWorldReady(zoneId)
          GameKeys.Create("zone_boot", { zone = zoneId })
        end
        function M:OnPlayerJoined(actorId)
          local inv = PlayerData.Get(actorId, "inventory", "realm") or { items = {} }
          inv.visited = inv.visited or {}
          table.insert(inv.visited, World.Zone().id)
          PlayerData.Set(actorId, "inventory", inv, "realm")

          local localCount = (PlayerData.World.Get(actorId, "visits") or 0) + 1
          PlayerData.World.Set(actorId, "visits", localCount)
          World.Log("JOIN:" .. World.Zone().id .. "|REALM=" .. table.concat(inv.visited, ",") .. "|WORLD=" .. tostring(localCount))
        end
        return M
      `;
      const hash = await sha256(new Blob([luaMain]));

      const writeZone = async (id: string) => {
        const z = makeZone(id, testLib(), { ...defaults, width: 32, depth: 32 });
        z.id = id;
        const npc = entity('Guard', { x: 10, y: 1, z: 10 });
        npc.ai = { enabled: true, role: 'guard', sightRadius: 15 };
        z.entities.push(npc);
        z.scripts = {
          'main.lua': { kind: 'main', audience: 'server', source: luaMain, defaults: {} },
        };
        await Bun.write(join(dir, `${id}.inkforge`), encode(z));
        return npc.id;
      };
      const npcA = await writeZone('zone_a');
      await writeZone('zone_b');

      const config: Deployment = {
        realm: 'test_pd_realm',
        host: '127.0.0.1',
        port: 0,
        database: join(dir, 'gateway.sqlite'),
        start: 'zone_a',
        registration: true,
        nodes: [
          {
            id: 'west',
            host: '127.0.0.1',
            port: 0,
            endpoint: 'http://127.0.0.1:1',
            zones: [{ id: 'zone_a', file: 'zone_a.inkforge' }],
          },
          {
            id: 'east',
            host: '127.0.0.1',
            port: 0,
            endpoint: 'http://127.0.0.1:2',
            zones: [{ id: 'zone_b', file: 'zone_b.inkforge' }],
          },
        ],
      };

      const realm = new Realm(config, { dataDir: dir });
      const nodeW = fakeNode('west', ['zone_a'], 'http://127.0.0.1:1');
      const nodeE = fakeNode('east', ['zone_b'], 'http://127.0.0.1:2');
      realm.nodes.set('west', nodeW);
      realm.nodes.set('east', nodeE);
      realm.handle(nodeW, { op: 'ready', version, zones: ['zone_a'] });
      realm.handle(nodeE, { op: 'ready', version, zones: ['zone_b'] });

      const sess = await realm.authenticate('Alice', 'password12345', true);
      const routeA = realm.enter(sess.session);
      const grantA = realm.handle(nodeW, { op: 'claim', ticket: routeA.ticket }) as Grant;

      const worldA = await World.load(config.nodes[0].zones[0], {
        runtimeDir,
        worldsDir: dir,
        database: join(dir, 'zone_a.sqlite'),
      });
      const pA = new Participant(grantA, worldA, 1, () => {}, () => {});
      worldA.attach(pA);

      expect(worldA.exportRealmPlayerData('Alice')).toEqual({
        inventory: { items: {}, visited: ['zone_a'] },
        travel: { 'discovered.zone_a': true },
      });

      // Mutate NPC state and close worldA -> verify persistence across restart
      const realmSnap = worldA.detach(pA);
      worldA.close();

      // Transfer to zone_b through Gateway
      const routeB = realm.handle(nodeW, {
        op: 'transfer',
        lease: grantA.lease,
        state: pA.state,
        destination: { zone: 'zone_b' },
        playerData: realmSnap,
      }) as Route;
      const grantB = realm.handle(nodeE, { op: 'claim', ticket: routeB.ticket }) as Grant;
      expect(grantB.playerData).toEqual({
        inventory: { items: {}, visited: ['zone_a'] },
        travel: { 'discovered.zone_a': true },
      });

      const worldB = await World.load(config.nodes[1].zones[0], {
        runtimeDir,
        worldsDir: dir,
        database: join(dir, 'zone_b.sqlite'),
      });
      const pB = new Participant(grantB, worldB, 2, () => {}, () => {});
      worldB.attach(pB);
      expect(worldB.exportRealmPlayerData('Alice')).toEqual({
        inventory: { items: {}, visited: ['zone_a', 'zone_b'] },
        travel: { 'discovered.zone_a': true, 'discovered.zone_b': true },
      });
      const snapB = worldB.detach(pB);
      worldB.close();
      realm.handle(nodeE, { op: 'release', lease: grantB.lease, state: pB.state, playerData: snapB });

      // Reopen zone_a DB and confirm GameKeys + npc_state persisted locally
      const worldA2 = await World.load(config.nodes[0].zones[0], {
        runtimeDir,
        worldsDir: dir,
        database: join(dir, 'zone_a.sqlite'),
      });
      const sqliteCheck = await import('bun:sqlite').then((m) => new m.Database(join(dir, 'zone_a.sqlite')));
      const gkRow = sqliteCheck.query<{ name: string }, [string]>('SELECT name FROM game_keys WHERE zone=?').get('zone_a');
      const npcRow = sqliteCheck.query<{ entity: string }, [string]>('SELECT entity FROM npc_state WHERE zone=?').get('zone_a');
      const wpdRow = sqliteCheck.query<{ section: string; value: string }, [string]>('SELECT section, value FROM world_player_data WHERE zone=?').get('zone_a');
      sqliteCheck.close();
      worldA2.close();
      realm.close();

      // Also close worldB's db cleanly (already closed) and remove temp dir with retry on Windows.
      expect(gkRow?.name).toBe('zone_boot');
      expect(npcRow?.entity).toBe(npcA);
      expect(wpdRow).toEqual({ section: 'visits', value: '1' });
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows SQLite WAL handle may release asynchronously after process exit.
      }
    }
  });
});
