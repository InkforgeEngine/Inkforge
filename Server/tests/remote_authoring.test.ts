import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createLuaBridge } from 'webluabridge';
import {
  account,
  enter,
  gatewayAccess,
  listWorlds,
  MaintenanceError,
  requestAuthorRoute,
  worldMaintenance,
} from '../../src/multiplayer/client';
import { Session } from '../../src/engine/session';
import { Modes, grants } from '../../src/engine/access';
import { sha256 } from '../../src/resources/catalog';
import { decode, encode, makeDimension } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { DownloadCache } from '../../src/resources/cache';
import type { EngineBridge } from '../../src/scripting/runtime';
import { socketURL, version, type Route, type WorldStatus } from '../packages/shared/protocol';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';
import type { Deployment } from '../packages/shared/deployment';
import type { AuthorServerMessage } from '../packages/shared/authoring';
import { serverEngineContentResources } from './engineContentHelper';

const base = resolve(import.meta.dir, '..');

async function until(condition: () => unknown | Promise<unknown>, label: string, timeoutMs = 10000) {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > timeoutMs) throw Error('Timeout: ' + label);
    await Bun.sleep(25);
  }
}

type RawEditor = {
  ws: WebSocket;
  messages: AuthorServerMessage[];
  welcome: Extract<AuthorServerMessage, { op: 'welcome' }>;
  next: (pred: (m: AuthorServerMessage) => boolean, label: string) => Promise<AuthorServerMessage>;
  send: (obj: unknown) => void;
  close: () => void;
};

async function openRawEditor(route: Route): Promise<RawEditor> {
  const messages: AuthorServerMessage[] = [];
  const ws = new WebSocket(socketURL(route.endpoint, '/author'));
  await new Promise<void>((res, rej) => {
    ws.onopen = () => {
      ws.send(JSON.stringify({ version, ticket: route.ticket }));
      res();
    };
    ws.onerror = () => rej(Error('Author WS failed'));
  });
  ws.onmessage = ({ data }) => {
    if (typeof data === 'string') messages.push(JSON.parse(data));
  };
  const next = async (pred: (m: AuthorServerMessage) => boolean, label: string) => {
    let found: AuthorServerMessage | undefined;
    await until(() => {
      const idx = messages.findIndex(pred);
      if (idx >= 0) {
        found = messages.splice(idx, 1)[0];
        return true;
      }
      return false;
    }, label);
    return found!;
  };
  const welcome = (await next((m) => m.op === 'welcome', 'author welcome')) as Extract<
    AuthorServerMessage,
    { op: 'welcome' }
  >;
  return {
    ws,
    messages,
    welcome,
    next,
    send: (obj) => ws.send(JSON.stringify(obj)),
    close: () => ws.close(),
  };
}

test('remote world authoring, maintenance lifecycle, persistence decoupling, collaboration, and spaces', async () => {
  const prefix = join(tmpdir(), 'inkforge-remote-');
  const dir = await mkdtemp(prefix);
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
  const { cp } = await import('node:fs/promises');
  await cp(join(build, 'assets', 'vale'), join(assetsDir, 'vale'), { recursive: true });

  const config: Deployment = await Bun.file(join(build, 'realm.json')).json();
  config.port = 24000 + Math.floor(Math.random() * 15000);
  const url = 'http://127.0.0.1:' + config.port;
  for (const [i, node] of config.nodes.entries()) {
    node.port = config.port + i + 1;
    node.endpoint = 'http://127.0.0.1:' + node.port;
    for (const z of node.zones) {
      await Bun.write(join(worldsDir, z.file), Bun.file(join(build, 'worlds', z.file)));
    }
  }
  // Configure a player-owned space on `mill` owned by `owneruser` with collaborator `collabuser`.
  delete config.nodes[0].pocketHost;
  config.nodes[1].pocketHost = { capacity: 1, idleSeconds: 1 };
  config.pocketDimensions = {
    templates: {
      home: {
        name: 'House',
        maxOwned: 2,
        extent: 32,
        preset: 'interior',
        createPermission: 'space.create.home',
        limits: { entities: 25, scale: 4, scripts: 0 },
      },
    },
  };
  const millCfg = config.nodes[0].zones.find((z) => z.id === 'mill')!;
  millCfg.space = {
    owner: 'owneruser',
    collaborators: ['collabuser'],
    bounds: { min: { x: 0, y: -20, z: 0 }, max: { x: 192, y: 100, z: 160 } },
    limits: { entities: 2500, scripts: 50, scale: 10, maxAssetBytes: 4096 },
    allowTerrain: false,
    allowScripts: true,
  };

  const amberPath = join(worldsDir, config.nodes[0].zones[0].file);
  const amber = await decode(Bun.file(amberPath));
  const hall = makeDimension('Guildhall', amber.library, 'interior'),
    cave = makeDimension('Caverns', amber.library, 'dungeon');
  hall.id = 'guildhall';
  cave.id = 'briar';
  const portal = (src: typeof hall, to: string) => {
    const door = entity('Door to ' + to, {
      ...src.spawns.start,
      x: src.spawns.start.x + (src === amber ? 5.5 : 1.8),
    });
    door.transfer = { key: to, zone: to, spawn: 'start' };
    src.entities.push(door);
    return door.id;
  };
  const hallDoor = portal(amber, hall.id),
    caveDoor = portal(hall, cave.id),
    backDoor = portal(cave, amber.id);
  await Bun.write(amberPath, encode(amber));
  config.nodes[1].spaces = [];
  for (const zone of [hall, cave]) {
    const file = 'amberwind/spaces/' + zone.id + '.inkforge';
    await Bun.write(join(worldsDir, file), encode(zone));
    config.nodes[1].spaces.push({ id: zone.id, file });
  }
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.paths.runtime = join(build, 'runtime');
  const settingsPath = join(realmDir, 'server.yaml');
  await Bun.write(settingsPath, stringifyServerSettings(settings));
  await Bun.write(join(realmDir, 'realm.json'), JSON.stringify(config, null, 2));

  const gatewayExe = join(build, process.platform === 'win32' ? 'gateway.exe' : 'gateway');
  const spawnGateway = () =>
    Bun.spawn([gatewayExe, '--settings', settingsPath], {
      cwd: realmDir,
      env: { ...process.env, INK_PARENT_PIPE: '1' },
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
    });
  let proc = spawnGateway();
  const waitReady = () =>
    until(async () => {
      try {
        return (await fetch(url + '/health')).ok;
      } catch {
        return false;
      }
    }, 'gateway ready');
  const stopGateway = async () => {
    proc.stdin.end();
    await until(() => proc.exitCode !== null, 'gateway stopped');
  };

  const cacheData = new Map<string, Blob>();
  let cacheHits = 0;
  const cache = new DownloadCache(async (a) => {
    if (a.op === 'put') cacheData.set(a.key, a.data);
    const data = a.op === 'get' ? cacheData.get(a.key) : undefined;
    if (data) cacheHits++;
    return { limit: 16e6, count: cacheData.size, used: 0, data };
  });

  const sessions: Session[] = [];
  const bridges: EngineBridge[] = [];
  const gatewayInfo = { ...(await Bun.file(join(base, '../public/gateways.json')).json())[0], url };
  async function connectPlayer(route: Route, token: string) {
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
    s.connect(gatewayInfo, route, cache, token);
    await until(() => !s.loading, 'player joined');
    if (!s.remote) throw Error(s.message);
    return s;
  }

  const pw = 'LongSecurePassword123!';
  try {
    await waitReady();
    const adminAuth = await account(url, 'register', 'adminuser', pw);
    const playerAuth = await account(url, 'register', 'playeruser', pw);
    const scopedAuth = await account(url, 'register', 'harboreditor', pw);
    const ownerAuth = await account(url, 'register', 'owneruser', pw);
    const collabAuth = await account(url, 'register', 'collabuser', pw);

    // Bootstrap adminuser via CLI.
    expect(
      await Bun.spawn([gatewayExe, 'access', 'add', 'adminuser', 'admin'], { cwd: realmDir }).exited,
    ).toBe(0);
    const manage = gatewayAccess.bind(null, url, adminAuth.session);

    // 1. Unauthorized player cannot see, open, or maintain worlds.
    expect((await listWorlds(url, playerAuth.session)).worlds).toEqual([]);
    await expect(requestAuthorRoute(url, playerAuth.session, 'amberwind')).rejects.toThrow(
      'Access denied',
    );
    await expect(
      worldMaintenance(url, playerAuth.session, 'amberwind', { op: 'enter' }),
    ).rejects.toThrow('Access denied');

    // Grant world-scoped read+maintenance+edit only on harbor.
    await manage({
      op: 'override',
      account: 'harboreditor',
      permissions: {
        'world.harbor.read': true,
        'world.harbor.maintenance': true,
        'world.harbor.edit': true,
      },
    });
    expect((await listWorlds(url, scopedAuth.session)).worlds.map((w) => w.id)).toEqual(['harbor']);
    await expect(requestAuthorRoute(url, scopedAuth.session, 'amberwind')).rejects.toThrow(
      'Access denied',
    );

    // Restart requires both permissions and targets one zone, even on a shared node.
    await expect(worldMaintenance(url, scopedAuth.session, 'harbor', { op: 'restart' })).rejects.toThrow(
      'Access denied',
    );
    expect((await worldMaintenance(url, adminAuth.session, 'mill', { op: 'restart' })).state).toBe(
      'online',
    );

    // Admin sees all worlds.
    expect((await listWorlds(url, adminAuth.session)).worlds.map((w) => w.id).sort()).toEqual([
      'amberwind',
      'briar',
      'guildhall',
      'harbor',
      'mill',
    ]);

    // 2. Player connects to amberwind and toggles West signal (persisted state).
    const p1 = await connectPlayer(await enter(url, playerAuth.session), playerAuth.session);
    expect(p1.active.id).toBe('amberwind');
    const signalEntity = p1.active.entities.find((e) => e.name === 'West signal')!;
    expect(signalEntity.active).toBe(false);
    p1.sim!.interact();
    await until(
      () => p1.active.entities.find((e) => e.name === 'West signal')?.active === true,
      'signal lit',
    );

    // Move player slightly to verify position save on maintenance disconnect.
    const movedX = p1.sim!.player.x + 0.6;
    p1.sim!.goal = { ...p1.sim!.player, x: movedX };
    for (let i = 0; i < 4; i++) {
      p1.remote!.update(0.05);
      await Bun.sleep(55);
    }
    const preMaintX = p1.sim!.player.x;

    // 3. Schedule maintenance on amberwind -> player receives notice -> cancel -> notices cancellation.
    const sched = await worldMaintenance(url, adminAuth.session, 'amberwind', {
      op: 'schedule',
      delaySeconds: 120,
      reason: 'Patch test',
    });
    expect(sched.state).toBe('closing');
    await until(() => p1.remote?.notice?.state === 'closing', 'closing notice');

    const cancelled = await worldMaintenance(url, adminAuth.session, 'amberwind', { op: 'cancel' });
    expect(cancelled.state).toBe('online');
    await until(() => p1.remote?.notice?.state === 'online', 'cancelled notice');

    // 4. Short scheduled maintenance expires even with no Studio connected -> saves & disconnects player.
    await worldMaintenance(url, adminAuth.session, 'amberwind', {
      op: 'schedule',
      delaySeconds: 2,
      reason: 'Applying update',
    });
    await until(() => !p1.remote, 'player disconnected for maintenance', 6000);

    // 5. Gameplay admission blocked during maintenance EVEN FOR ADMINS.
    await expect(enter(url, playerAuth.session)).rejects.toThrow('maintenance');
    await expect(enter(url, adminAuth.session)).rejects.toThrow('maintenance');

    // Unaffected worlds (`mill` on the SAME server and `harbor` on east) remain online!
    const worldsNow = (await listWorlds(url, adminAuth.session)).worlds;
    expect(worldsNow.find((w) => w.id === 'amberwind')?.state).toBe('maintenance');
    expect(worldsNow.find((w) => w.id === 'mill')?.state).toBe('online');
    expect(worldsNow.find((w) => w.id === 'harbor')?.state).toBe('online');

    // 6. Maintenance state survives full gateway + server restart!
    await stopGateway();
    proc = spawnGateway();
    await waitReady();
    const adminAuth2 = await account(url, 'login', 'adminuser', pw);
    const playerAuth2 = await account(url, 'login', 'playeruser', pw);
    const ownerAuth2 = await account(url, 'login', 'owneruser', pw);
    const collabAuth2 = await account(url, 'login', 'collabuser', pw);
    const afterRestart = await listWorlds(url, adminAuth2.session);
    expect(afterRestart.worlds.find((w) => w.id === 'amberwind')?.state).toBe('maintenance');
    await expect(enter(url, adminAuth2.session)).rejects.toThrow('maintenance');

    // 7. Remote delta editing, asset hash dedup, concurrent editors, and conflict detection.
    const route1 = await requestAuthorRoute(url, adminAuth2.session, 'amberwind');
    const route2 = await requestAuthorRoute(url, adminAuth2.session, 'amberwind');
    const ed1 = await openRawEditor(route1);
    const ed2 = await openRawEditor(route2);
    expect(ed1.welcome.state).toBe('maintenance');

    // Download authored zone & cache by hash.
    const zRes = await fetch(new URL('/author/zone', route1.endpoint), {
      headers: { Authorization: 'Bearer ' + ed1.welcome.access },
    });
    expect(zRes.ok).toBe(true);
    const zBytes = new Blob([await zRes.arrayBuffer()]);
    const zHash = await sha256(zBytes);
    await cache.putRaw(zHash, zBytes);
    const localZone = await decode(zBytes);

    // Upload content-addressed blob and confirm HEAD deduplication.
    const sampleBlob = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const sampleHash = await sha256(new Blob([sampleBlob]));
    const blobUrl = new URL('/author/resource?sha256=' + sampleHash, route1.endpoint);
    expect(
      (
        await fetch(blobUrl, {
          method: 'HEAD',
          headers: { Authorization: 'Bearer ' + ed1.welcome.access },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(blobUrl, {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + ed1.welcome.access },
          body: sampleBlob,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await fetch(blobUrl, {
          method: 'HEAD',
          headers: { Authorization: 'Bearer ' + ed1.welcome.access },
        })
      ).status,
    ).toBe(200);

    // Editor 1 adds a landmark entity -> Editor 2 receives live delta!
    const lamp = entity('Remote Lamp', { x: 80, y: 3, z: 88 }, 'beacon');
    const baseRev = ed1.welcome.revision;
    ed1.send({
      op: 'apply',
      clientSeq: 1,
      baseRevision: baseRev,
      delta: { kind: 'entities', upsert: [lamp] },
    });
    const d1 = (await ed1.next((m) => m.op === 'delta', 'ed1 delta ack')) as Extract<
      AuthorServerMessage,
      { op: 'delta' }
    >;
    const d2 = (await ed2.next((m) => m.op === 'delta', 'ed2 live delta')) as Extract<
      AuthorServerMessage,
      { op: 'delta' }
    >;
    expect(d1.revision).toBe(d2.revision);
    expect(d2.actor).toBe('adminuser');

    // Editor 2 attempts conflicting edit on the SAME entity using stale baseRevision -> conflict!
    ed2.send({
      op: 'apply',
      clientSeq: 1,
      baseRevision: baseRev,
      delta: { kind: 'entities', upsert: [{ ...lamp, name: 'Stale Edit' }] },
    });
    const conflict = await ed2.next((m) => m.op === 'conflict', 'conflict response');
    expect(conflict.op).toBe('conflict');

    // Unrelated terrain stroke from Editor 1 succeeds.
    ed1.send({
      op: 'apply',
      clientSeq: 2,
      baseRevision: d1.revision,
      delta: {
        kind: 'terrainStroke',
        patch: { heights: [[0, localZone.terrain.heights[0] + 0.5]], layers: {} },
      },
    });
    const terrainAck = (await ed1.next((m) => m.op === 'delta', 'terrain ack')) as Extract<
      AuthorServerMessage,
      { op: 'delta' }
    >;

    // Rapid selections from one Studio window share a base revision until the first ack.
    const rpg = 'classes: { warden: { stats: { Guard: 42 } } }';
    for (const [i, value] of ['classes: { warden: {} }', rpg].entries()) {
      ed1.send({
        op: 'apply',
        clientSeq: i + 3,
        baseRevision: terrainAck.revision,
        delta: { kind: 'field', field: 'rpg', value },
      });
    }
    for (const seq of [3, 4]) {
      await ed1.next((m) => m.op === 'delta' && m.clientSeq === seq, 'RPG authoring ack');
    }
    ed2.send({
      op: 'apply',
      clientSeq: 2,
      baseRevision: terrainAck.revision,
      delta: { kind: 'field', field: 'rpg', value: '{}' },
    });
    await ed2.next((m) => m.op === 'conflict', 'stale RPG change from a second window');
    // 8. Save without ending maintenance; disconnect and resume (cache hit check!).
    ed1.send({ op: 'save' });
    const savedMsg = (await ed1.next((m) => m.op === 'saved', 'saved')) as Extract<
      AuthorServerMessage,
      { op: 'saved' }
    >;
    expect(savedMsg.dirty).toBe(false);

    // A reset is revision-bound and updates every collaborator from the last saved document.
    ed1.send({
      op: 'apply',
      clientSeq: 5,
      baseRevision: savedMsg.revision,
      delta: { kind: 'field', field: 'name', value: 'Temporary unsaved name' },
    });
    const unsaved = (await ed1.next(
      (m) => m.op === 'delta' && m.clientSeq === 5,
      'unsaved collaborative change',
    )) as Extract<AuthorServerMessage, { op: 'delta' }>;
    await ed2.next(
      (m) => m.op === 'delta' && m.revision === unsaved.revision,
      'peer sees unsaved change',
    );
    ed2.send({ op: 'discard', baseRevision: savedMsg.revision });
    const staleReset = await ed2.next((m) => m.op === 'conflict', 'stale discard rejected');
    expect(staleReset.op === 'conflict' && staleReset.serverRevision).toBe(unsaved.revision);
    ed1.send({ op: 'discard', baseRevision: unsaved.revision });
    const discarded1 = await ed1.next((m) => m.op === 'discarded', 'discard ack');
    const discarded2 = await ed2.next((m) => m.op === 'discarded', 'peer receives discard');
    expect(discarded1.op).toBe('discarded');
    expect(discarded2.op).toBe('discarded');
    if (discarded1.op !== 'discarded' || discarded2.op !== 'discarded') throw Error('Expected discard broadcast');
    expect(discarded1.dirty).toBe(false);
    expect(discarded2.revision).toBe(discarded1.revision);
    const restoredName = await decode(
      await fetch(new URL('/author/zone', route1.endpoint), {
        headers: { Authorization: 'Bearer ' + ed1.welcome.access },
      }).then((r) => r.blob()),
    );
    expect(restoredName.name).not.toBe('Temporary unsaved name');
    ed1.close();
    ed2.close();

    // Resuming sees saved revision and still in maintenance.
    const route3 = await requestAuthorRoute(url, adminAuth2.session, 'amberwind');
    const ed3 = await openRawEditor(route3);
    expect(ed3.welcome.state).toBe('maintenance');
    expect(ed3.welcome.revision).toBe(discarded1.revision);
    expect(await cache.getRaw(zHash)).toBeDefined();
    expect(cacheHits).toBeGreaterThan(0);

    // 9. Validation failure keeps world in maintenance; valid server scripts activate directly without hash approvals.
    const validTransitions =
      (
        await decode(
          await fetch(new URL('/author/zone', route3.endpoint), {
            headers: { Authorization: 'Bearer ' + ed3.welcome.access },
          }).then((r) => r.blob()),
        )
      ).transitions ?? {};
    ed3.send({
      op: 'apply',
      clientSeq: 1,
      baseRevision: savedMsg.revision,
      delta: {
        kind: 'transitions',
        transitions: {},
      },
    });
    const badTransMsg = (await ed3.next((m) => m.op === 'delta', 'invalid transitions delta')) as Extract<
      import('../packages/shared/authoring').AuthorServerMessage,
      { op: 'delta' }
    >;
    ed3.send({ op: 'save' });
    await ed3.next((m) => m.op === 'saved', 'saved invalid transitions');

    let caught: MaintenanceError | undefined;
    try {
      await worldMaintenance(url, adminAuth2.session, 'amberwind', { op: 'online' });
    } catch (e) {
      caught = e as MaintenanceError;
    }
    expect(caught).toBeInstanceOf(MaintenanceError);
    expect(caught!.diagnostics.some((d) => /public exit/i.test(d))).toBe(true);
    expect(
      (await listWorlds(url, adminAuth2.session)).worlds.find((w) => w.id === 'amberwind')?.state,
    ).toBe('maintenance');

    // Restore valid transitions and add a server script; bring online directly with zero manual hash approval.
    const customServerSource = 'local M = {}\nfunction M:OnReady() print("custom") end\nreturn M';
    ed3.send({
      op: 'apply',
      clientSeq: 2,
      baseRevision: badTransMsg.revision,
      delta: {
        kind: 'transitions',
        transitions: validTransitions,
      },
    });
    const restoredTransMsg = (await ed3.next((m) => m.op === 'delta', 'restored transitions delta')) as Extract<
      import('../packages/shared/authoring').AuthorServerMessage,
      { op: 'delta' }
    >;
    ed3.send({
      op: 'apply',
      clientSeq: 3,
      baseRevision: restoredTransMsg.revision,
      delta: {
        kind: 'scripts',
        upsert: {
          'custom_srv.lua': { source: customServerSource, defaults: {}, audience: 'server' },
        },
      },
    });
    await ed3.next((m) => m.op === 'delta', 'script delta');
    ed3.send({ op: 'save' });
    await ed3.next((m) => m.op === 'saved', 'saved custom script');

    const onlineSummary = await worldMaintenance(url, adminAuth2.session, 'amberwind', { op: 'online' });
    expect(onlineSummary.state).toBe('online');
    ed3.close();

    // 10. Reconnecting gameplay client receives updated world (`Remote Lamp`), restored player position,
    // AND preserved persistent entity state (`West signal` still active=true despite authored file change!).
    const p2 = await connectPlayer(await enter(url, playerAuth2.session), playerAuth2.session);
    expect(p2.active.id).toBe('amberwind');
    expect(p2.active.rpg).toContain('Guard: 42');
    expect(p2.active.rpg).toContain('wolf_pelt');
    p2.remote!.character();
    await until(
      () => p2.remote?.sheet?.stats.Guard === 47,
      'published class stats + shared gear bonuses',
    );
    expect(p2.active.entities.some((e) => e.name === 'Remote Lamp')).toBe(true);
    expect(p2.sim!.player.x).toBeCloseTo(preMaintX, 2);
    await until(
      () => p2.active.entities.find((e) => e.name === 'West signal')?.active === true,
      'persistent signal state preserved across world reload',
    );

    // A same-node transfer requested after the pre-admission timeout window must still complete.
    // The gateway/server run as child processes and measure this timeout with Date.now() plus a
    // setInterval loop, so fake timers in this process cannot advance their clock; wait past the 8s window.
    await Bun.sleep(8500);
    for (const [zone, point] of [
      ['mill', { x: 80, y: 3, z: 85 }],
      ['amberwind', { x: 82, y: 3, z: 90 }],
    ] as const) {
      const res = await fetch(url + '/admin/players/playeruser/teleport', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + adminAuth2.session, 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone, point }),
      });
      expect(res.ok).toBe(true);
      await until(() => p2.active.id === zone && !p2.loading, 'same-node transfer to ' + zone);
    }

    // 11. Player-owned space (`mill`) allows owner & collaborator, denies non-owner, enforces restrictions.
    expect((await listWorlds(url, ownerAuth2.session)).worlds.map((w) => w.id)).toEqual(['mill']);
    expect((await listWorlds(url, collabAuth2.session)).worlds.map((w) => w.id)).toEqual(['mill']);
    await expect(requestAuthorRoute(url, playerAuth2.session, 'mill')).rejects.toThrow('Access denied');

    await worldMaintenance(url, ownerAuth2.session, 'mill', { op: 'enter' });
    const spaceEd = await openRawEditor(await requestAuthorRoute(url, collabAuth2.session, 'mill'));
    // Space collaborator cannot edit terrain when allowTerrain=false.
    spaceEd.send({
      op: 'apply',
      clientSeq: 1,
      baseRevision: spaceEd.welcome.revision,
      delta: { kind: 'terrainStroke', patch: { heights: [[0, 1]], layers: {} } },
    });
    const terrainErr = await spaceEd.next((m) => m.op === 'error', 'space terrain denied');
    expect(terrainErr.op === 'error' && terrainErr.message).toContain('disabled');

    // Space collaborator cannot upload server scripts.
    spaceEd.send({
      op: 'apply',
      clientSeq: 2,
      baseRevision: spaceEd.welcome.revision,
      delta: {
        kind: 'scripts',
        upsert: { 'evil.lua': { source: 'return {}', defaults: {}, audience: 'server' } },
      },
    });
    const scriptErr = await spaceEd.next((m) => m.op === 'error', 'space server script denied');
    expect(scriptErr.op === 'error' && scriptErr.message).toContain('world.scripts.server');

    spaceEd.send({
      op: 'apply',
      clientSeq: 3,
      baseRevision: spaceEd.welcome.revision,
      delta: { kind: 'field', field: 'rpg', value: 'player: {}' },
    });
    const balanceErr = await spaceEd.next((m) => m.op === 'error', 'space RPG editing denied');
    expect(balanceErr.op === 'error' && balanceErr.message).toContain('server script editing');
    // Space collaborator can place entity inside bounds and bring space back online.
    spaceEd.send({
      op: 'apply',
      clientSeq: 4,
      baseRevision: spaceEd.welcome.revision,
      delta: { kind: 'entities', upsert: [entity('Owner Bench', { x: 80, y: 3, z: 85 })] },
    });
    await spaceEd.next((m) => m.op === 'delta', 'space entity ok');
    spaceEd.send({ op: 'save' });
    await spaceEd.next((m) => m.op === 'saved', 'space saved');
    spaceEd.close();
    const millOnline = await worldMaintenance(url, ownerAuth2.session, 'mill', { op: 'online' });
    expect(millOnline.state).toBe('online');
    expect(existsSync(join(dataDir, 'amberwind', 'blobs', sampleHash))).toBe(true);
    for (const [door, location] of [
      [hallDoor, 'guildhall'],
      [caveDoor, 'briar'],
      [backDoor, 'amberwind'],
    ]) {
      expect(p2.sim!.nearbyInteractions().some((i) => i.entityId === door)).toBe(true);
      p2.sim!.interact(door, 'travel');
      await until(() => p2.active.id === location && !p2.loading, 'door to ' + location);
    }
    await gatewayAccess(url, adminAuth2.session, {
      op: 'override',
      account: 'owneruser',
      permissions: { 'space.create.home': true },
    });
    async function pockets(body: object = { op: 'list' }) {
      const res = await fetch(url + '/dimensions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + ownerAuth2.session },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error);
      return data.spaces as { id: string; loaded: boolean }[];
    }
    const [{ id }] = await pockets({ op: 'create', template: 'home', name: 'Birch' });
    const second = (await pockets({ op: 'create', template: 'home', name: 'Aspen' })).find(
      (p) => p.id !== id,
    )!;
    p2.remote!.travel(id);
    await until(
      () => p2.remote?.notice?.message.includes('denied'),
      'private entry rejected without detaching',
    );
    expect(p2.active.id).toBe('amberwind');
    await pockets({ op: 'grant', id, account: 'collabuser', rights: ['visit', 'edit'] });
    await worldMaintenance(url, ownerAuth2.session, id, { op: 'enter' });
    const routes = await Promise.all([1, 2].map(() => requestAuthorRoute(url, ownerAuth2.session, id)));
    const editors = await Promise.all(routes.map(openRawEditor));
    const editor = editors[0];
    expect(editor.welcome.space?.pocket?.grants).toEqual({});
    editor.send({
      op: 'apply',
      clientSeq: 1,
      baseRevision: editor.welcome.revision,
      delta: { kind: 'entities', upsert: [entity('Birch table', { x: 9, z: 9 })] },
    });
    await editors[1].next((m) => m.op === 'delta', 'shared pocket edit');
    editor.send({ op: 'save' });
    await editor.next((m) => m.op === 'saved', 'saved pocket');
    editors.forEach((e) => e.close());
    await worldMaintenance(url, ownerAuth2.session, id, { op: 'online' });
    await pockets({ op: 'grant', id, account: 'playeruser', rights: ['visit'] });
    await pockets({ op: 'grant', id: second.id, account: 'playeruser', rights: ['visit'] });
    p2.remote!.travel(id);
    await until(() => p2.active.id === id && !p2.loading, 'enter pocket');
    expect(p2.active.entities.some((e) => e.name === 'Birch table')).toBe(true);
    p2.remote!.travel(second.id);
    await until(() => p2.remote?.notice?.message.includes('capacity'), 'capacity denial');
    expect(p2.active.id).toBe(id);
    p2.remote!.travel('return');
    await until(() => p2.active.id === 'amberwind' && !p2.loading, 'return');
    await until(async () => !(await pockets()).find((p) => p.id === id)?.loaded, 'idle unload');
    p2.remote!.travel(id);
    await until(() => p2.active.id === id && !p2.loading, 'reload pocket');
    expect(p2.active.entities.some((e) => e.name === 'Birch table')).toBe(true);
    p2.leave();
    await stopGateway();
    proc = spawnGateway();
    await waitReady();
    const restored = await account(url, 'login', 'playeruser', pw);
    const p3 = await connectPlayer(await enter(url, restored.session), restored.session);
    expect(p3.active.id).toBe(id);
    expect(p3.active.entities.some((e) => e.name === 'Birch table')).toBe(true);
  } finally {
    sessions.forEach((s) => s.dispose());
    bridges.forEach((b) => b.close());
    try {
      if (proc.exitCode === null) await stopGateway();
    } finally {
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
      if (dir.startsWith(prefix)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}, 100000);
