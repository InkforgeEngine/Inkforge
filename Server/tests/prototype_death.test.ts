import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { ENGINE_INFO } from '../../src/config';
import type { EngineGlobals, EngineEvents } from '../../src/scripting/runtime';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Modes } from '../../src/engine/access';
import { Session } from '../../src/engine/session';
import { account, enter } from '../../src/multiplayer/client';
import { createClock } from '../../src/scripting/clock';
import { DownloadCache } from '../../src/resources/cache';
import { encode, makeZone } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { Terrain, defaults } from '../../src/engine/terrain';
import { settings as generatorSettings } from '../../src/engine/generator';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';
import type { Route } from '../packages/shared/protocol';
import { serverEngineContentResources } from './engineContentHelper';

const base = resolve(import.meta.dir, '..');
const sceneLua = readFileSync(resolve(base, '../src/scripting/lua/engine/scene.lua'), 'utf8');

async function until(condition: () => unknown | Promise<unknown>, label: string, timeoutMs = 15000) {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > timeoutMs) throw Error('Timeout: ' + label);
    await Bun.sleep(25);
  }
}

async function waitHealth(url: string, label: string) {
  await until(
    async () => {
      try {
        return (await fetch(url + '/health')).status === 200;
      } catch {
        return false;
      }
    },
    label,
    25000,
  );
}

function testLib() {
  return {
    surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
      id,
      name: id,
      role: 'base' as const,
      faces: {},
    })),
    images: {},
  };
}

function spawnMarker(name: string, x: number, z: number, spawn: string, pool: string) {
  const marker = entity(name, { x, y: 0, z });
  marker.spawn = spawn;
  marker.respawnPool = pool;
  return marker;
}

function makeDeathZone() {
  const grid = { ...defaults, width: 32, depth: 32 };
  const terrain = new Terrain(grid);
  terrain.heights.fill(0);
  terrain.materials.fill(0);
  const z = makeZone(
    'amberwind',
    testLib(),
    grid,
    { ...generatorSettings, range: 0, roughness: 0 },
    terrain,
  );
  z.id = 'amberwind';
  z.name = 'Prototype Death Realm';
  z.respawn = { pool: 'camp', mode: 'nearest' };
  z.entities.push(
    spawnMarker('Camp A', 8, 8, 'camp_a', 'camp'),
    spawnMarker('Camp B', 26, 24, 'camp_b', 'camp'),
    // Same pool selection must ignore a marker from another pool even when it is closest.
    spawnMarker('Arena', 28, 28, 'arena', 'arena'),
  );
  z.scripts = {
    'init.lua': {
      kind: 'init',
      audience: 'server',
      defaults: {},
      source: `
        local Session = require("core.Session")
        local Vitals = require("core.Vitals")
        local Main = { cancelled = false }
        function Main:OnInit()
          Session.Init()
          Vitals.Init({ scope = "realm" })
          Vitals.RegisterPool({ id = "health", max = 100, initial = 100, isHealth = true })
          Session.On("game.vitals.before_respawn", function(ctx)
            if not Main.cancelled then
              Main.cancelled = true
              GUI.Feedback("Respawn blocked", { kind = "info", actorId = ctx.actorId })
              ctx.cancel = true
            end
          end, "prototype_death")
        end
        return Main
      `,
    },
  };
  return z;
}

test('hosted multiplayer death: peer replication, cancelled respawn retry, marker pool selection, and dead reconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-prototype-death-'));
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
  config.port = 42000 + Math.floor(Math.random() * 700);
  const url = 'http://127.0.0.1:' + config.port;
  for (const [i, node] of config.nodes.entries()) {
    node.port = config.port + i + 1;
    node.endpoint = 'http://127.0.0.1:' + node.port;
    for (const z of node.zones) {
      z.publicExits = [];
      await Bun.write(join(worldsDir, z.file), Bun.file(join(build, 'worlds', z.file)));
    }
  }
  await Bun.write(join(worldsDir, 'amberwind.inkforge'), encode(makeDeathZone()));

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

  const connectPlayer = async (auth: Awaited<ReturnType<typeof account>>) => {
    const resources = await serverEngineContentResources(build);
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
    const dummyZone = await encode(makeDeathZone());
    const zone = await (await import('../../src/engine/world')).decode(dummyZone);
    const s = new Session(
      zone,
      access,
      bridge,
      sceneLua,
      { load: async () => zone, save: async () => {} },
      () => {},
      resources,
    );
    const route = await enter(url, auth.session);
    s.connect({ name: 'test', url }, route, cache, auth.session);
    await until(() => {
      if (!s.remote) throw Error('Connect failed: ' + s.message);
      return !s.loading && Boolean(s.remote.sheet);
    }, 'player joined and synced');
    sessions.push(s);
    bridges.push(bridge);
    return s;
  };

  const adminRequest = async <T>(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T }> => {
    const res = await fetch(new URL(path, url), {
      ...init,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    return { status: res.status, data: (await res.json().catch(() => ({}))) as T };
  };

  const players = async (token: string) =>
    (await adminRequest<{ items: { account: string }[] }>('/admin/players', token)).data.items;

  const enterWhenFree = async (token: string): Promise<Route> => {
    let last = '';
    await until(async () => {
      const res = await fetch(new URL('/enter', url), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (res.status === 200) {
        last = JSON.stringify(await res.json());
        return true;
      }
      last = (await res.text().catch(() => '')) || `HTTP ${res.status}`;
      return false;
    }, 'reconnect enter accepted');
    return JSON.parse(last) as Route;
  };

  let proc = startGateway();
  let alice: Session | undefined;
  let bob: Session | undefined;
  try {
    await waitHealth(url, 'gateway health');
    const password = crypto.randomUUID();
    const adminAuth = await account(url, 'register', 'admin', password);
    const aliceAuth = await account(url, 'register', 'alice', password);
    const bobAuth = await account(url, 'register', 'bob', password);
    const cli = Bun.spawn([gatewayExe, 'access', 'add', 'admin', 'admin'], { cwd: realmDir });
    expect(await cli.exited).toBe(0);

    alice = await connectPlayer(aliceAuth);
    bob = await connectPlayer(bobAuth);

    // Move Alice near Camp B (but closest of all to the Arena marker) before death.
    const teleport = async (token: string, target: string, x: number, z: number) => {
      const res = await adminRequest('/admin/players/' + target + '/teleport', token, {
        method: 'POST',
        body: JSON.stringify({ zone: 'amberwind', point: { x, y: 0, z } }),
      });
      expect(res.status).toBe(200);
    };
    await teleport(adminAuth.session, 'alice', 27, 28);
    await until(
      () => alice!.sim && Math.hypot(alice!.sim.player.x - 27, alice!.sim.player.z - 28) < 0.25,
      'alice moved near Camp B',
    );

    // 1. Authoritative death replicates to Alice and to peer Bob.
    const kill = async (token: string, target: string) => {
      const res = await adminRequest('/admin/players/' + target + '/kill', token, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Death integration' }),
      });
      expect(res.status).toBe(200);
    };
    await kill(adminAuth.session, 'alice');
    await until(
      () => alice!.isLocalPlayerDead && bob!.isActorDead('alice'),
      'death replicated to both clients',
    );
    const alicePeerId = bob.actorPlayerIds.get('alice');
    expect(alicePeerId).toBeDefined();
    expect(bob.isPeerDead(alicePeerId!)).toBe(true);
    const observer = await connectPlayer(await account(url, 'register', 'observer', password));
    await until(() => observer.isPeerDead(alicePeerId!), 'late join receives downed peer');
    expect(observer.isActorDead('alice')).toBe(true);
    expect(observer.isLocalPlayerDead).toBe(false);
    expect(alice.actorVitals.get('alice')?.health).toMatchObject({ current: 0, max: 100 });
    expect(bob.actorVitals.get('alice')?.health).toMatchObject({ current: 0, max: 100 });
    expect(alice.localDeathInfo?.source).toBe('admin');

    // 2. First respawn attempt is cancelled by the world hook; state must stay dead.
    const deathPos = { x: alice.sim!.player.x, z: alice.sim!.player.z };
    alice.requestRespawn();
    await until(
      () => alice!.feedback.some((f) => f.text === 'Respawn blocked'),
      'respawn cancellation hook observed by client',
    );
    await Bun.sleep(150);
    expect(alice.isLocalPlayerDead).toBe(true);
    expect(bob.isActorDead('alice')).toBe(true);
    expect(Math.hypot(alice.sim!.player.x - deathPos.x, alice.sim!.player.z - deathPos.z)).toBeLessThan(
      0.25,
    );

    // 3. Retry succeeds, revives both clients, and selects nearest pool marker (Camp B, not Arena).
    alice.requestRespawn();
    await until(() => !alice!.isLocalPlayerDead && !bob!.isActorDead('alice'), 'respawn replicated');
    await until(
      () => alice!.sim && Math.hypot(alice!.sim.player.x - 26, alice!.sim.player.z - 24) < 0.25,
      'respawn placed alice at nearest camp marker',
    );
    expect(alice.actorVitals.get('alice')?.health).toMatchObject({ current: 100, max: 100 });
    expect(bob.actorVitals.get('alice')?.health).toMatchObject({ current: 100, max: 100 });
    expect(bob.isPeerDead(alicePeerId!)).toBe(false);
    await until(() => !observer.isPeerDead(alicePeerId!), 'late join receives revive');

    // 4. Move near Camp A, die again, disconnect while dead, reconnect while still dead.
    await teleport(adminAuth.session, 'alice', 7, 9);
    await until(
      () => alice!.sim && Math.hypot(alice!.sim.player.x - 7, alice!.sim.player.z - 9) < 0.25,
      'alice moved near Camp A',
    );
    await kill(adminAuth.session, 'alice');
    await until(() => alice!.isLocalPlayerDead && bob!.isActorDead('alice'), 'second death replicated');
    const firstAlice = alice;
    firstAlice.dispose();
    await until(
      async () => !(await players(adminAuth.session)).some((p) => p.account === 'alice'),
      'gateway released alice on disconnect',
    );

    const aliceReauth = await account(url, 'login', 'alice', password);
    alice = await connectPlayer(aliceReauth);
    await until(() => alice!.isLocalPlayerDead, 'reconnected client restored dead state');
    expect(alice.actorVitals.get('alice')?.health).toMatchObject({ current: 0, max: 100 });
    expect(alice.characterSheet?.vitals?.health ?? alice.remote?.sheet?.vitals?.health).toMatchObject({
      current: 0,
      max: 100,
      isHealth: true,
    });
    expect(bob.isActorDead('alice')).toBe(true);

    // 5. Respawn after reconnect selects Camp A nearest the restored death position.
    alice.requestRespawn();
    await until(
      () => !alice!.isLocalPlayerDead && !bob!.isActorDead('alice'),
      'reconnect respawn replicated',
    );
    await until(
      () => alice!.sim && Math.hypot(alice!.sim.player.x - 8, alice!.sim.player.z - 8) < 0.25,
      'respawn after reconnect placed alice at Camp A',
    );
    expect(alice.actorVitals.get('alice')?.health).toMatchObject({ current: 100, max: 100 });
  } finally {
    for (const s of sessions) s.dispose();
    for (const b of bridges) b.close();
    await stopGateway(proc).catch(() => proc.kill());
    await proc.exited;
    await Bun.sleep(100);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90000);
