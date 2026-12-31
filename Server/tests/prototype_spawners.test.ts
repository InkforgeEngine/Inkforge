import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../../src/config';
import type { EngineGlobals, EngineEvents } from '../../src/scripting/runtime';
import { Modes } from '../../src/engine/access';
import { Session } from '../../src/engine/session';
import { account, enter } from '../../src/multiplayer/client';
import { createClock } from '../../src/scripting/clock';
import { DownloadCache } from '../../src/resources/cache';
import { decode, encode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';
import type { Route } from '../packages/shared/protocol';
import { serverEngineContentResources } from './engineContentHelper';

const base = resolve(import.meta.dir, '..');
const sceneLua = readFileSync(resolve(base, '../src/scripting/lua/engine/scene.lua'), 'utf8');

async function until(condition: () => unknown | Promise<unknown>, label: string, timeoutMs = 12000) {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > timeoutMs) throw Error('Timeout: ' + label);
    await Bun.sleep(25);
  }
}

async function waitHealth(url: string, label: string) {
  await until(async () => {
    try {
      return (await fetch(url + '/health')).status === 200;
    } catch {
      return false;
    }
  }, label);
}

const SETUP_LUA = `
local Loot = require("core.Loot")
local M = {}
function M:OnInit()
  Loot.RegisterTable("test_cache", {
    rolls = 1,
    entries = { { id = "shard", weight = 1, min = 1, max = 1 } },
  })
end
return M
`;

const DUMMY_LUA = `
local Vitals = require("core.Vitals")
local Dummy = {}
function Dummy:OnReady()
  Vitals.Set("npc:" .. self.entity:GetId(), "health", 10)
end
return Dummy
`;

function addDummyPrefab(zone: Awaited<ReturnType<typeof decode>>, key: string, name: string) {
  const root = entity(name, {}, 'boulder');
  root.id = key + '_root';
  root.faction = 'briar';
  root.collider = 0.6;
  root.interactive = true;
  root.tags = ['enemy'];
  root.scripts = [{ script: 'test_dummy', props: {} }];
  zone.prefabs[key] = { name, nodes: [root] };
}

test('hosted spawner integration: limits, timed refill, duplicate collection, late join, death/despawn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-spawner-'));
  const build = join(dir, 'install');
  const compiler = Bun.spawn([process.execPath, 'build.ts'], {
    cwd: base,
    env: { ...process.env, INK_OUTPUT_DIR: build },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  expect(await compiler.exited).toBe(0);

  const realmDir = join(dir, 'realm');
  const worldsDir = join(realmDir, 'worlds');
  const assetsDir = join(realmDir, 'assets');
  const dataDir = join(realmDir, 'data');
  await Promise.all([
    mkdir(worldsDir, { recursive: true }),
    mkdir(assetsDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);
  await cp(join(build, 'assets', 'vale'), join(assetsDir, 'vale'), { recursive: true });

  const config: Deployment = await Bun.file(join(build, 'realm.json')).json();
  config.port = 41000 + Math.floor(Math.random() * 1500);
  const url = 'http://127.0.0.1:' + config.port;
  for (const [i, node] of config.nodes.entries()) {
    node.port = config.port + i + 1;
    node.endpoint = 'http://127.0.0.1:' + node.port;
    for (const z of node.zones) {
      await Bun.write(join(worldsDir, z.file), Bun.file(join(build, 'worlds', z.file)));
    }
  }

  // Inject test-only spawner anchors, prefabs and deterministic loot table into amberwind.
  {
    const zone = await decode(Bun.file(join(worldsDir, 'amberwind.inkforge')));
    const start = zone.spawns.start;
    const addSpawner = (
      id: string,
      dx: number,
      dz: number,
      spawner: NonNullable<ReturnType<typeof entity>['spawner']>,
    ) => {
      const x = start.x + dx;
      const z = start.z + dz;
      const y = zone.terrain.sample(x, z)?.y ?? start.y;
      const node = entity('Spawner ' + id, { x, y, z });
      node.id = id;
      node.spawner = spawner;
      zone.entities.push(node);
    };
    zone.scripts.test_setup = { kind: 'main', audience: 'server', defaults: {}, source: SETUP_LUA };
    zone.scripts.test_dummy = { kind: 'behaviour', audience: 'server', defaults: {}, source: DUMMY_LUA };
    addDummyPrefab(zone, 'test_dummy_limit', 'Test Dummy Limit');
    addDummyPrefab(zone, 'test_dummy_once', 'Test Dummy Once');
    // Limits + timed refill.
    addSpawner('test_npc_limit', -1.2, 0, {
      kind: 'npc',
      source: 'test_dummy_limit',
      maxAlive: 2,
      radius: 0,
      respawnSeconds: 1,
    });
    // Single wave: never refills after death.
    addSpawner('test_npc_once', 0, -1.2, {
      kind: 'npc',
      source: 'test_dummy_once',
      maxAlive: 1,
      radius: 0,
      respawnSeconds: 0,
    });
    // Timed loot respawn.
    addSpawner('test_loot_timed', 1.2, 0, {
      kind: 'loot',
      source: '@item/shard',
      maxAlive: 1,
      radius: 0,
      respawnSeconds: 1,
    });
    // Concurrent collection race (two caches so both clients have a nearby target).
    addSpawner('test_loot_race', 0, 1.2, {
      kind: 'loot',
      source: 'test_cache',
      maxAlive: 1,
      radius: 0,
      respawnSeconds: 0,
    });
    await Bun.write(join(worldsDir, 'amberwind.inkforge'), encode(zone));
  }

  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.paths.runtime = join(build, 'runtime');
  settings.paths.worlds = worldsDir;
  settings.paths.assets = assetsDir;
  settings.paths.data = dataDir;
  settings.server.luaTimeoutMs = 500;
  await Bun.write(join(realmDir, 'realm.json'), JSON.stringify(config, null, 2));
  await Bun.write(join(realmDir, 'server.yaml'), stringifyServerSettings(settings));

  const gatewayExe = join(build, process.platform === 'win32' ? 'gateway.exe' : 'gateway');
  const startGateway = () =>
    Bun.spawn([gatewayExe], {
      cwd: realmDir,
      env: { ...process.env, INK_PARENT_PIPE: '1' },
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
    });
  const stopGateway = async (p: ReturnType<typeof startGateway>) => {
    p.stdin.end();
    await until(() => p.exitCode !== null, 'graceful shutdown');
  };

  const cacheData = new Map<string, Blob>();
  const cache = new DownloadCache(async (a) => {
    if (a.op === 'put') cacheData.set(a.key, a.data);
    const data = a.op === 'get' ? cacheData.get(a.key) : undefined;
    return { limit: 64 * 1024 * 1024, used: 0, count: cacheData.size, data };
  });
  const sessions: Session[] = [];
  const bridges: Awaited<ReturnType<typeof createLuaBridge>>[] = [];

  const connectPlayer = async (route: Route, token: string, name: string) => {
    const bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
      { EngineInfo: ENGINE_INFO },
      { wasmUri: join(build, 'runtime', 'glue.wasm'), enableProxy: false, bindings: [jsonBindings] },
    );
    const clock = createClock();
    bridge.setGlobal('Clock', {
      now: clock.getClockTime,
      after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
      every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
      onTick: (f: (dt: number) => void) => clock.onTick(f),
      cancel: clock.cancelTimer,
    });
    const access = new Modes([]);
    const dummyZone = await (
      await import('../../src/engine/world')
    ).decode(Bun.file(join(worldsDir, 'amberwind.inkforge')));
    const resources = await serverEngineContentResources(build);
    const s = new Session(
      dummyZone,
      access,
      bridge,
      sceneLua,
      { load: async () => dummyZone, save: async () => {} },
      () => {},
      resources,
    );
    s.connect({ name, url }, route, cache, token);
    await until(() => {
      if (!s.remote) throw Error('Connect failed: ' + s.message);
      return !s.loading && s.remote.sheet;
    }, name + ' joined and synced');
    sessions.push(s);
    bridges.push(bridge);
    return s;
  };

  const spawnerLoot = (s: Session, spawnerId: string) => {
    const anchor = s.active.entities.find((e) => e.name === 'Spawner ' + spawnerId);
    if (!anchor) return [];
    const pos = s.graph.position(anchor.id);
    return s.active.entities.filter((e) => {
      if (e.name !== 'Loot Cache' || !s.graph.nodes.has(e.id)) return false;
      const p = s.graph.position(e.id);
      return Math.hypot(p.x - pos.x, p.z - pos.z) < 0.05;
    });
  };
  const namedEntities = (s: Session, name: string) => s.active.entities.filter((e) => e.name === name);
  const totalItem = async (s: Session, itemId: string) => {
    const previous = s.remote?.sheet;
    s.remote!.character('view');
    await until(() => Boolean(s.remote?.sheet && s.remote.sheet !== previous), 'sheet refresh');
    return (s.remote?.sheet?.items ?? [])
      .filter((i) => i.id === itemId)
      .reduce((n, i) => n + i.count, 0);
  };

  const proc = startGateway();
  try {
    await waitHealth(url, 'gateway health');
    const password = crypto.randomUUID();
    const aliceAuth = await account(url, 'register', 'alice', password);
    const alice = await connectPlayer(await enter(url, aliceAuth.session), aliceAuth.session, 'alice');
    alice.remote!.character('view');
    await until(() => Boolean(alice.remote?.sheet), 'alice sheet');

    // Limits: exactly maxAlive entities exist for each spawner; late join sees the same.
    await until(
      () =>
        namedEntities(alice, 'Test Dummy Limit').length === 2 &&
        namedEntities(alice, 'Test Dummy Once').length === 1 &&
        spawnerLoot(alice, 'test_loot_timed').length === 1 &&
        spawnerLoot(alice, 'test_loot_race').length === 1,
      'spawner initial populations',
    );
    expect(namedEntities(alice, 'Test Dummy Limit')).toHaveLength(2);
    expect(namedEntities(alice, 'Test Dummy Once')).toHaveLength(1);

    const aliceLimitBefore = namedEntities(alice, 'Test Dummy Limit').map((e) => e.id);
    const listedDummy = namedEntities(alice, 'Test Dummy Limit')[0];
    const blade = alice.remote!.sheet!.items.find((i) => i.id === 'duskblade')!;
    const killAt = performance.now();
    alice.remote!.character('use', String(blade.index), blade.uid, { targetId: listedDummy.id });
    await until(
      () => {
        const ids = namedEntities(alice, 'Test Dummy Limit').map((e) => e.id);
        return (
          ids.length === 2 &&
          !ids.includes(listedDummy.id) &&
          ids.some((id) => !aliceLimitBefore.includes(id))
        );
      },
      'npc death and timed refill',
      8000,
    );
    // Allow a tick of clock skew but reject immediate or premature refills.
    expect(performance.now() - killAt).toBeGreaterThanOrEqual(900);
    const aliceLimitAfter = namedEntities(alice, 'Test Dummy Limit').map((e) => e.id);
    expect(aliceLimitAfter).toHaveLength(2);
    expect(aliceLimitAfter.some((id) => id === listedDummy.id)).toBe(false);
    expect(
      aliceLimitBefore.filter((id) => id !== listedDummy.id).every((id) => aliceLimitAfter.includes(id)),
    ).toBe(true);

    // Timed loot refill + collection attribution.
    const lootTimedBefore = spawnerLoot(alice, 'test_loot_timed')[0].id;
    const shardBefore = await totalItem(alice, 'shard');
    const collectAt = performance.now();
    alice.sim!.interact(lootTimedBefore, 'collect');
    await until(() => !spawnerLoot(alice, 'test_loot_timed').length, 'timed loot collected', 6000);
    expect(await totalItem(alice, 'shard')).toBe(shardBefore + 1);
    await until(() => spawnerLoot(alice, 'test_loot_timed').length === 1, 'timed loot refill', 6000);
    expect(performance.now() - collectAt).toBeGreaterThanOrEqual(900);
    expect(spawnerLoot(alice, 'test_loot_timed')[0].id).not.toBe(lootTimedBefore);

    // Late join after refill sees current spawner population.
    const bobAuth = await account(url, 'register', 'bob', password);
    const bob = await connectPlayer(await enter(url, bobAuth.session), bobAuth.session, 'bob');
    bob.remote!.character('view');
    await until(() => Boolean(bob.remote?.sheet), 'bob sheet');
    await until(
      () =>
        namedEntities(bob, 'Test Dummy Limit').length === 2 &&
        namedEntities(bob, 'Test Dummy Once').length === 1 &&
        spawnerLoot(bob, 'test_loot_timed').length === 1 &&
        spawnerLoot(bob, 'test_loot_race').length === 1,
      'late join sees spawner population',
    );
    expect(namedEntities(bob, 'Test Dummy Limit').map(e => e.id).sort()).toEqual([...aliceLimitAfter].sort());
    expect(spawnerLoot(bob, 'test_loot_timed')[0].id).toBe(spawnerLoot(alice, 'test_loot_timed')[0].id);

    // Concurrent duplicate prevention: both clients race to collect the same cache.
    const raceId = spawnerLoot(alice, 'test_loot_race')[0].id;
    const [aliceShardBefore, bobShardBefore] = await Promise.all([
      totalItem(alice, 'shard'),
      totalItem(bob, 'shard'),
    ]);
    alice.sim!.interact(raceId, 'collect');
    bob.sim!.interact(raceId, 'collect');
    await until(
      () => !spawnerLoot(alice, 'test_loot_race').length && !spawnerLoot(bob, 'test_loot_race').length,
      'race cache removed for both clients',
      6000,
    );
    const [aliceAfter, bobAfter] = await Promise.all([
      totalItem(alice, 'shard'),
      totalItem(bob, 'shard'),
    ]);
    expect(aliceAfter - aliceShardBefore + (bobAfter - bobShardBefore)).toBe(1);

    // Death/despawn with respawnSeconds 0: single wave never refills.
    const once = namedEntities(alice, 'Test Dummy Once')[0];
    alice.remote!.character('use', String(blade.index), blade.uid, { targetId: once.id });
    await Bun.sleep(1700);
    expect(namedEntities(alice, 'Test Dummy Once').map((e) => e.id)).toEqual([once.id]);
    expect(namedEntities(bob, 'Test Dummy Once').map((e) => e.id)).toEqual([once.id]);
    for (const client of [alice, bob]) {
      expect(spawnerLoot(client, 'test_loot_race')).toHaveLength(0);
      expect(spawnerLoot(client, 'test_loot_timed')).toHaveLength(1);
      expect(namedEntities(client, 'Test Dummy Limit').map(e => e.id).sort()).toEqual([...aliceLimitAfter].sort());
    }
  } finally {
    for (const s of sessions) s.dispose();
    for (const b of bridges) b.close();
    await stopGateway(proc).catch(() => proc.kill());
    await proc.exited;
    await Bun.sleep(100);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90000);
