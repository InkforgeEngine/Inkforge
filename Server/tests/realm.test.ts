import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createLuaBridge } from 'webluabridge';
import { account, enter, gatewayAccess } from '../../src/multiplayer/client';
import { Session } from '../../src/engine/session';
import { Modes, grants } from '../../src/engine/access';
import { sha256 } from '../../src/resources/catalog';
import { publish } from '../../src/resources/publication';
import { writePack } from '../../src/resources/zip';
import { decode, encode } from '../../src/engine/world';
import { DownloadCache } from '../../src/resources/cache';
import type { EngineBridge } from '../../src/scripting/runtime';
import { socketURL, version, type Route, Op, Writer, movement } from '../packages/shared/protocol';
import { channel } from '../packages/shared/network';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';
import type { Deployment } from '../packages/shared/deployment';
import { serverEngineContentResources } from './engineContentHelper';

const base = resolve(import.meta.dir, '..');
async function until(condition: () => unknown | Promise<unknown>, label: string) {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > 8000) throw Error('Timeout: ' + label);
    await Bun.sleep(25);
  }
}
function refused(route: Route, packet?: Uint8Array<ArrayBuffer>) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(socketURL(route.endpoint, '/play'));
    const deadline = setTimeout(() => {
      ws.close();
      reject(Error('Unexpected admission'));
    }, 3000);
    ws.onopen = () => ws.send(JSON.stringify({ ticket: route.ticket, version }));
    ws.onmessage = ({ data }) => {
      if (typeof data !== 'string') return;
      if (!packet) {
        ws.close();
        reject(Error('Unauthorized'));
      } else {
        ws.send(new Writer(Op.Ready).finish());
        ws.send(packet);
      }
    };
    ws.onclose = (e) => {
      clearTimeout(deadline);
      resolve(e.code);
    };
  });
}
test('compiled realm: admission, HTTP cache, loose & ZIP assets, world persistence across reassignment, CLI auto-discovery', async () => {
  const prefix = join(tmpdir(), 'inkforge-test-');
  const dir = await mkdtemp(prefix);
  const build = join(dir, 'install');
  const compiler = Bun.spawn([process.execPath, 'build.ts'], {
    cwd: base,
    env: { ...process.env, INK_OUTPUT_DIR: build },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  expect(await compiler.exited).toBe(0);
  expect(existsSync(join(build, 'server.yaml'))).toBe(true);
  expect(existsSync(join(build, 'runtime', 'scene.lua'))).toBe(true);
  expect(existsSync(join(build, 'runtime', 'glue.wasm'))).toBe(true);
  expect(existsSync(join(build, 'worlds', 'amberwind.inkforge'))).toBe(true);
  expect(existsSync(join(build, 'content', 'index.json'))).toBe(true);
  expect(existsSync(join(build, 'content', 'models'))).toBe(false);
  expect(existsSync(join(build, 'content', 'animations'))).toBe(false);

  const realmDir = join(dir, 'realm');
  const worldsDir = join(realmDir, 'worlds');
  const assetsDir = join(realmDir, 'assets');
  const dataDir = join(realmDir, 'data');
  await Promise.all([
    mkdir(worldsDir, { recursive: true }),
    mkdir(assetsDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);
  const { cp } = await import('node:fs/promises');
  await cp(join(build, 'assets', 'vale'), join(assetsDir, 'vale'), { recursive: true });

  const config: Deployment = await Bun.file(join(build, 'realm.json')).json();
  config.port = 20000 + Math.floor(Math.random() * 20000);
  const url = 'http://127.0.0.1:' + config.port;
  for (const [i, node] of config.nodes.entries()) {
    node.port = config.port + i + 1;
    node.endpoint = 'http://127.0.0.1:' + node.port;
    for (const z of node.zones) {
      await Bun.write(join(worldsDir, z.file), Bun.file(join(build, 'worlds', z.file)));
    }
  }

  // Exercise ZIP pack loading alongside a loose pack.yaml directory in assets/.
  const mill = config.nodes[0].zones[1];
  const pack = await publish(
    { id: 'fixtures:extras', revision: '1' },
    ['required', 'unused'].map((name) => ({
      id: `fixtures:${name}` as const,
      revision: '1',
      kind: 'script',
      audience: 'client',
      dependencies: [],
      data: new Blob(['-- ' + name + '\nreturn {}']),
    })),
  );
  await Bun.write(join(assetsDir, 'extras.zip'), await writePack(pack));
  mill.packs = ['extras.zip'];

  const looseDir = join(assetsDir, 'loose-fixture');
  await mkdir(looseDir, { recursive: true });
  await Bun.write(join(looseDir, 'shared.lua'), '-- loose\nreturn {}\n');
  await Bun.write(
    join(looseDir, 'pack.yaml'),
    `id: fixtures:loose
revision: "1"
requires:
  - {id: engine:foundation, revision: "1"}
resources:
  - id: fixtures:shared
    revision: "1"
    kind: script
    file: shared.lua
    dependencies: []
`,
  );
  mill.dependencies = ['fixtures:required', 'fixtures:shared'];

  const zone = await decode(Bun.file(join(worldsDir, mill.file)));
  const script = zone.scripts.authority;
  script.source = script.source.replace(
    'function Signal:Toggle(sender)',
    `function Signal:Toggle(sender)
    if not Access.HasRole(sender, "builder") or not Access.Can(sender, "world.signal.toggle") then
      self.allClients:Changed("Denied")
      return
    end
    local p = Net.Player(sender)
    Net.Teleport(sender, p.x+2, p.z)
    local marker = World.Create("Transient",p.x,p.y,p.z)
    Clock.after(0.6,function() marker:Destroy() end)`,
  );
  await Bun.write(join(worldsDir, mill.file), encode(zone));

  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.paths.runtime = join(build, 'runtime');
  const settingsPath = join(realmDir, 'server.yaml');
  await Bun.write(settingsPath, stringifyServerSettings(settings));

  const filename = join(realmDir, 'realm.json');
  await Bun.write(filename, JSON.stringify(config, null, 2));
  const remoteKey = crypto.randomUUID();
  let remote: Bun.Subprocess | undefined;
  const gatewayExe = join(build, process.platform === 'win32' ? 'gateway.exe' : 'gateway');
  const serverExe = join(build, process.platform === 'win32' ? 'server.exe' : 'server');
  const spawn = () =>
    Bun.spawn([gatewayExe, '--settings', settingsPath], {
      cwd: realmDir,
      env: { ...process.env, INK_PARENT_PIPE: '1', TEST_REMOTE_KEY: remoteKey },
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
    });
  let proc = spawn();
  const ready = async () =>
    until(async () => {
      try {
        return (await fetch(url + '/health')).ok;
      } catch {
        return false;
      }
    }, 'gateway readiness');
  const stop = async () => {
    proc.stdin.end();
    await until(() => proc.exitCode !== null, 'graceful shutdown');
  };
  const cacheData = new Map<string, Blob>();
  let hits = 0,
    puts = 0;
  const cache = new DownloadCache(async (a) => {
    if (a.op === 'put') {
      cacheData.set(a.key, a.data);
      puts++;
    }
    const data = a.op === 'get' ? cacheData.get(a.key) : undefined;
    if (data) hits++;
    return { limit: 10e6, count: cacheData.size, used: 0, data };
  });
  const gateway = { ...(await Bun.file(join(base, '../public/gateways.json')).json())[0], url };
  const sessions: Session[] = [],
    bridges: EngineBridge[] = [];
  async function client(route: Route, token: string) {
    const bridge = (await createLuaBridge()) as unknown as EngineBridge;
    bridges.push(bridge);
    const local = await decode(Bun.file(join(base, '../public/starter.inkforge')));
    local.scripts = {};
    local.entities = [];
    const resources = await serverEngineContentResources(build);
    const s = new Session(
      local,
      new Modes(grants),
      bridge,
      await Bun.file(join(build, 'runtime', 'scene.lua')).text(),
      { load: async () => local, save: async () => {} },
      () => {},
      resources,
    );
    sessions.push(s);
    s.connect(gateway, route, cache, token);
    await until(() => !s.loading, 'client ready');
    if (!s.remote) throw Error(s.message);
    return s;
  }
  const password = crypto.randomUUID();
  try {
    await ready();
    // Persistence is organized under data/accounts.sqlite and data/{world}/properties.sqlite.
    expect(existsSync(join(dataDir, 'accounts.sqlite'))).toBe(true);
    expect(existsSync(join(dataDir, 'amberwind', 'properties.sqlite'))).toBe(true);
    expect(existsSync(join(dataDir, 'mill', 'properties.sqlite'))).toBe(true);
    expect(existsSync(join(dataDir, 'harbor', 'properties.sqlite'))).toBe(true);

    const auth = await account(url, 'register', 'walker', password);
    await expect(account(url, 'login', 'walker', 'invalid-password')).rejects.toThrow();
    const operator = await account(url, 'register', 'operator', password);
    const admin = gatewayAccess.bind(null, url, operator.session);
    const player = gatewayAccess.bind(null, url, auth.session);
    const privilege = { op: 'add', account: 'walker', role: 'admin' } as const;
    expect(auth.roles).toEqual(['player']);
    await expect(player(privilege)).rejects.toThrow('Access denied');

    // Auto-discover realm.json from server.yaml without repeating realm.json on the CLI.
    const cli = Bun.spawn([gatewayExe, 'access', 'add', 'operator', 'admin'], {
      cwd: realmDir,
      stderr: 'inherit',
    });
    expect(await cli.exited).toBe(0);
    expect((await admin()).effective.permissions['admin.access.manage']).toBe(true);
    await expect(admin({ op: 'kick', account: 'operator' })).rejects.toThrow('Access denied');
    await admin({ op: 'role', role: 'builder', permissions: { 'world.signal.toggle': true } });
    await admin({ op: 'add', role: 'builder', account: 'walker' });
    const override = (permissions: Record<string, boolean>) =>
      admin({ op: 'override', account: 'walker', permissions });
    await override({ 'world.signal.toggle': false });
    expect((await player()).effective.permissions['world.signal.toggle']).toBe(false);
    const route = await enter(url, auth.session);
    await expect(enter(url, auth.session)).rejects.toThrow();
    expect(await refused({ ...route, ticket: 'invalid' })).toBe(1008);
    expect(await refused({ ...route, endpoint: config.nodes[1].endpoint })).toBe(1008);
    const mismatchAuth = await account(url, 'register', 'compat_server', password);
    const mismatchRoute = await enter(url, mismatchAuth.session);
    const mismatchReason = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(socketURL(mismatchRoute.endpoint, '/play'));
      const timer = setTimeout(() => {
        ws.close();
        reject(Error('Timed out waiting for engine content mismatch'));
      }, 5000);
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            version,
            ticket: mismatchRoute.ticket,
            engineContent: { id: 'engine:content', revision: '0'.repeat(64) },
          }),
        );
      ws.onmessage = ({ data }) => {
        if (typeof data !== 'string') return;
        const message = JSON.parse(data) as { op?: string; reason?: string };
        if (message.op === 'error') {
          clearTimeout(timer);
          ws.close();
          resolve(message.reason ?? '');
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(Error('Engine content mismatch socket failed'));
      };
    });
    expect(mismatchReason).toContain('Bundled engine content is incompatible');
    expect(mismatchReason).toMatch(/client 0{64}.*server [0-9a-f]{64}/);
    const missingAuth = await account(url, 'register', 'compat_client', password);
    const missingRoute = await enter(url, missingAuth.session);
    const missingBridge = (await createLuaBridge()) as unknown as EngineBridge;
    bridges.push(missingBridge);
    const missingLocal = await decode(Bun.file(join(base, '../public/starter.inkforge')));
    missingLocal.scripts = {};
    missingLocal.entities = [];
    const missingClient = new Session(
      missingLocal,
      new Modes(grants),
      missingBridge,
      await Bun.file(join(build, 'runtime', 'scene.lua')).text(),
      { load: async () => missingLocal, save: async () => {} },
      () => {},
    );
    sessions.push(missingClient);
    missingClient.connect(gateway, missingRoute, cache, missingAuth.session);
    await until(() => !missingClient.loading, 'missing engine content rejected');
    expect(missingClient.remote).toBeUndefined();
    expect(missingClient.message).toContain('Bundled engine content is missing');
    const a = await client(route, auth.session);
    expect(await refused(route)).toBe(1008);
    await expect(enter(url, auth.session)).rejects.toThrow();
    expect((await fetch(route.endpoint + '/resource?id=authority')).status).toBe(403);
    expect(Object.keys(a.active.scripts)).toEqual(['signal']);
    expect(JSON.stringify(a.active.entities)).not.toContain('authority');
    const watcherAuth = await account(url, 'register', 'watcher', password);
    const b = await client(await enter(url, watcherAuth.session), watcherAuth.session);
    expect(puts).toBe(2);
    expect(hits).toBe(2);
    a.remote!.character();
    await until(() => a.remote?.sheet, 'private character sheet');
    const blade = a.remote!.sheet!.items.find((i) => i.id === 'duskblade')!;
    expect(blade.uid).toBeTruthy();
    if (b.remote!.sheet) {
      expect(b.remote!.sheet.actor).toBe('watcher');
      expect(b.remote!.sheet.items.find((i) => i.id === 'duskblade')?.uid).not.toBe(blade.uid);
    }
    a.remote!.character('unequip', String(blade.index), blade.uid);
    await until(() => !a.remote!.sheet!.powers.step, 'gear grant removed');
    await until(() => a.remote?.others.size === 1 && b.remote?.others.size === 1, 'presence');
    const signal = (s: Session) => s.active.entities.find((e) => e.name === 'West signal')!;
    expect(signal(a).active).toBe(false);
    a.sim!.interact();
    await until(
      () => {
        if (!a.remote) throw Error(a.message);
        return signal(b).active && a.logs.some((l) => l.includes('Confirmed walker true'));
      },
      'RPC and channel ' + JSON.stringify(a.logs),
    );
    expect(b.logs.some((l) => l.includes('Activated by walker'))).toBe(true);
    expect(b.logs.some((l) => l.includes('Signal changed walker true'))).toBe(true);
    const x = a.sim!.player.x;
    a.sim!.goal = { ...a.sim!.player, x: x + 1.5 };
    for (let i = 0; i < 6; i++) {
      a.remote!.update(0.05);
      await Bun.sleep(55);
    }
    await until(() => [...b.remote!.others.values()][0]?.x > x + 1, 'movement replication');
    // A single WASD command must survive several server ticks even if the
    // local render loop stalls. Observe real WebSocket replication on peer B.
    const peer = () => [...b.remote!.others.values()][0];
    const startRun = peer().x;
    a.remote!.setDirection(-1, 0);
    a.remote!.update(0.05);
    await until(() => peer().moving && peer().x < startRun - 0.5, 'held movement across ticks');
    a.remote!.setDirection(0, 0);
    await until(
      () => !peer().moving && a.remote!.networkDiagnostics.pendingInputs === 0,
      'replicated key release',
    );
    expect(a.remote!.networkDiagnostics.rttMs).toBeGreaterThan(0);
    expect(a.sim!.player.x).toBeCloseTo(peer().x, 3);
    const peerKey = 'p:' + peer().id;
    expect(b.remote!.presentation.sample(peerKey)).toBeDefined();
    const saved = a.sim!.player.x;
    a.leave();
    await until(() => !b.remote!.others.size, 'despawn');
    expect(b.remote!.presentation.sample(peerKey)).toBeUndefined();
    const c = await client(await enter(url, auth.session), auth.session);
    expect(c.sim!.player.x).toBeCloseTo(saved, 3);
    c.remote!.character();
    await until(() => c.remote?.sheet, 'reconnected character');
    expect(c.remote!.sheet!.items.find((i) => i.id === 'duskblade')?.uid).toBe(blade.uid);
    expect(c.remote!.sheet!.powers.step).toBeUndefined();
    c.remote!.travel('mill');
    await until(() => c.active.id === 'mill' && !c.loading, 'local transition');
    const clientScripts = Object.values(c.active.scripts);
    expect(clientScripts.filter((script) => script.source.includes('-- required'))).toHaveLength(1);
    expect(clientScripts.filter((script) => script.source.includes('-- loose'))).toHaveLength(1);
    expect(clientScripts.filter((script) => script.source.includes('-- required')).every((script) => script.profile === 'restricted')).toBe(true);
    expect(clientScripts.filter((script) => script.source.includes('-- loose')).every((script) => script.profile === 'restricted')).toBe(true);
    expect(clientScripts.some((script) => script.source.includes('-- unused'))).toBe(false);
    expect(puts).toBe(5);
    const start = c.sim!.player.x;
    expect(c.remote!.can('world.signal.toggle')).toBe(false);
    c.sim!.interact();
    await until(() => c.logs.some((l) => l.includes('Denied')), 'Lua denial');
    expect(c.sim!.player.x).toBe(start);
    await override({ 'server.move': false, 'server.travel': false });
    await until(
      () => c.remote?.can('world.signal.toggle') && !c.remote.can('server.travel'),
      'live override',
    );
    c.remote!.travel('harbor');
    expect(c.loading).toBe(false);
    c.remote!.capabilities.effective.permissions['server.move'] = true;
    c.sim!.goal = { ...c.sim!.player, x: start + 2 };
    c.remote!.update(0.05);
    expect(c.sim!.player.x).toBeGreaterThan(start);
    await until(() => c.sim!.player.x === start, 'authoritative movement denial');
    await override({});
    await until(() => c.remote?.can('server.travel'), 'restored travel');
    c.sim!.interact();
    const marker = () => c.active.entities.some((e) => e.name === 'Transient');
    await until(marker, 'replicated spawn');
    await until(() => c.sim!.player.x === start + 2, 'scripted teleport');
    await until(() => !marker(), 'timer-driven despawn');
    c.remote!.travel('harbor');
    await until(() => c.active.id === 'harbor' && !c.loading, 'cross-process transition');
    await stop();

    // Reassign amberwind from west to east (independent remote process) and verify its
    // persisted signal state under data/amberwind/properties.sqlite survives the move.
    const movedAmberwind = config.nodes[0].zones.shift()!;
    config.nodes[1].zones.push(movedAmberwind);
    const node = config.nodes[1];
    node.remoteKeyEnv = 'TEST_REMOTE_KEY';
    await Bun.write(filename, JSON.stringify(config, null, 2));
    await Bun.write(join(realmDir, 'node.json'), JSON.stringify(node, null, 2));
    proc = spawn();
    await until(async () => {
      try {
        return (await (await fetch(url + '/health')).json()).zones.length === 1;
      } catch {
        return false;
      }
    }, 'local zone without remote');
    remote = Bun.spawn([serverExe], {
      cwd: realmDir,
      env: { ...process.env, INK_GATEWAY: url, INK_KEY: remoteKey },
      stdout: 'inherit',
      stderr: 'inherit',
    });
    await ready();
    const resumed = await account(url, 'login', 'walker', password);
    const d = await client(await enter(url, resumed.session), resumed.session);
    expect(d.active.id).toBe('harbor');
    expect(d.remote!.can('world.signal.toggle')).toBe(true);
    const staff = await account(url, 'login', 'operator', password);
    const manage = gatewayAccess.bind(null, url, staff.session);
    await manage({ op: 'rule', role: 'builder', key: 'world.signal.toggle', value: false });
    await until(
      () => d.remote && !d.remote.can('world.signal.toggle'),
      'live role edit on independent node',
    );
    const mod = await account(url, 'login', 'watcher', password);
    await manage({ op: 'add', account: 'watcher', role: 'gm' });
    await expect(gatewayAccess(url, mod.session, privilege)).rejects.toThrow('Access denied');
    expect(
      (await gatewayAccess(url, mod.session, { op: 'inspect', account: 'walker' })).roles,
    ).toContain('builder');
    d.remote!.travel('amberwind');
    await until(() => !d.loading && d.active.id === 'amberwind', 'return to reassigned world');
    expect(signal(d).active).toBe(true);
    await gatewayAccess(url, mod.session, { op: 'kick', account: 'walker' });
    await until(() => !d.remote, 'GM disconnect');
    await expect(gatewayAccess(url, resumed.session)).rejects.toThrow('Access denied');
    await manage({ op: 'remove', role: 'gm', account: 'watcher' });
    await expect(gatewayAccess(url, mod.session, { op: 'kick', account: 'walker' })).rejects.toThrow(
      'Access denied',
    );
    const reauth = await account(url, 'login', 'walker', password);
    const e = await client(await enter(url, reauth.session), reauth.session);
    await manage({ op: 'rule', account: 'walker', key: 'server.connect', value: false });
    await until(() => !e.remote, 'live access revocation');
    await expect(enter(url, reauth.session)).rejects.toThrow('Access denied');
    await manage({ op: 'rule', account: 'walker', key: 'account.login', value: false });
    await expect(gatewayAccess(url, reauth.session)).rejects.toThrow('Access denied');
    await expect(account(url, 'login', 'walker', password)).rejects.toThrow();
    for (const [n, packet] of [
      new Uint8Array([version, Op.Move, 1]),
      movement({ seq: 1, x: 5, z: 0 }),
      new Writer(Op.Property).u32(1).finish(),
      new Writer(Op.Call).u32(0).u8(0).u32(0).u8(0).finish(),
      channel('admin', 'give', {}),
      new Writer(Op.Travel).str('private').finish(),
    ].entries()) {
      const auth = await account(url, 'register', 'denied' + n, password);
      expect(await refused(await enter(url, auth.session), packet)).toBe(1008);
    }
  } finally {
    sessions.forEach((s) => s.dispose());
    bridges.forEach((b) => b.close());
    try {
      if (proc.exitCode === null) await stop();
    } finally {
      if (proc.exitCode === null) proc.kill();
      if (remote && remote.exitCode === null) remote.kill();
      await Promise.all([proc.exited, remote?.exited]);
      if (dir.startsWith(prefix)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}, 45000);
