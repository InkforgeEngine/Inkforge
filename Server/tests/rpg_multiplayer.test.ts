import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ENGINE_INFO } from '../../src/config';
import type { EngineGlobals, EngineEvents } from '../../src/scripting/runtime';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Modes } from '../../src/engine/access';
import { Session } from '../../src/engine/session';
import { account, enter, listWorlds, worldMaintenance } from '../../src/multiplayer/client';
import { createClock } from '../../src/scripting/clock';
import { DownloadCache } from '../../src/resources/cache';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';
import type { Route } from '../packages/shared/protocol';
import { readFileSync } from 'node:fs';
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

test('multiplayer RPG foundation: shared library, per-actor dialogue/journal, replicated wolf, intent validation, travel, restart, /libraries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-rpg-mp-'));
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
  config.port = 26000 + Math.floor(Math.random() * 12000);
  const url = 'http://127.0.0.1:' + config.port;
  for (const [i, node] of config.nodes.entries()) {
    node.port = config.port + i + 1;
    node.endpoint = 'http://127.0.0.1:' + node.port;
    for (const z of node.zones) {
      await Bun.write(join(worldsDir, z.file), Bun.file(join(build, 'worlds', z.file)));
    }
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
  let hits = 0,
    puts = 0;
  const cache = new DownloadCache(async (a) => {
    if (a.op === 'put') {
      cacheData.set(a.key, a.data);
      puts++;
    }
    const data = a.op === 'get' ? cacheData.get(a.key) : undefined;
    if (data) hits++;
    return { limit: 64 * 1024 * 1024, used: 0, count: cacheData.size, data };
  });
  const sessions: Session[] = [];
  const bridges: Awaited<ReturnType<typeof createLuaBridge>>[] = [];

  const connectPlayer = async (route: Route, token: string) => {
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
    const dummyZone = await (await import('../../src/engine/world')).decode(Bun.file(join(worldsDir, 'amberwind.inkforge')));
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
    s.connect(
      { name: 'test', url },
      route,
      cache,
      token,
    );
    await until(() => {
      if (!s.remote) throw Error('Connect failed: ' + s.message);
      return !s.loading && s.remote.sheet;
    }, 'player joined and synced');
    sessions.push(s);
    bridges.push(bridge);
    return s;
  };

  let proc = startGateway();
  try {
    await waitHealth(url, 'gateway health');
    const password = 'test-password-1234';
    const adminAuth = await account(url, 'register', 'admin', password);
    const cli = Bun.spawn([gatewayExe, 'access', 'add', 'admin', 'admin'], { cwd: realmDir });
    expect(await cli.exited).toBe(0);

    // 1. /libraries lists vale:shared/library and reports all 3 affected zones.
    const libsRes = await fetch(url + '/libraries', {
      headers: { Authorization: 'Bearer ' + adminAuth.session },
    });
    expect(libsRes.status).toBe(200);
    const libsData = (await libsRes.json()) as {
      libraries: { id: string; affectedZones: { id: string; state: string }[] }[];
    };
    const valeLib = libsData.libraries.find((l) => l.id === 'vale:shared/library');
    expect(valeLib).toBeDefined();
    expect(valeLib!.affectedZones.map((z) => z.id).sort()).toEqual(['amberwind', 'harbor', 'mill']);

    // PUT /libraries/:id warns when affected zones are online without corrupting them.
    const getLibRes = await fetch(url + '/libraries/' + encodeURIComponent('vale:shared/library'), {
      headers: { Authorization: 'Bearer ' + adminAuth.session },
    });
    expect(getLibRes.status).toBe(200);
    const getLibJson = (await getLibRes.json()) as { raw: string };
    const putLibRes = await fetch(url + '/libraries/' + encodeURIComponent('vale:shared/library'), {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + adminAuth.session,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw: getLibJson.raw }),
    });
    expect(putLibRes.status).toBe(200);
    const putLibJson = (await putLibRes.json()) as { warning?: string; affectedZones: unknown[] };
    expect(putLibJson.warning).toBeTruthy();

    // 2. Two players join; server scripts stay stripped from client projections.
    const aliceAuth = await account(url, 'register', 'alice', password);
    const bobAuth = await account(url, 'register', 'bob', password);
    const alice = await connectPlayer(await enter(url, aliceAuth.session), aliceAuth.session);
    const bob = await connectPlayer(await enter(url, bobAuth.session), bobAuth.session);
    expect(alice.active.scripts.vale_init).toBeUndefined();
    expect(alice.active.scripts.vale_wolf).toBeUndefined();
    expect(alice.active.scripts.vale_strike).toBeUndefined();
    expect(puts).toBe(2);
    expect(hits).toBe(2);

    // 3. Alice talks to Warden Mira and accepts quest; Bob's dialogue and journal stay isolated!
    const miraA = alice.active.entities.find((e) => e.name === 'Warden Mira')!;
    alice.sim!.interact(miraA.id, 'talk');
    await until(() => alice.dialogue?.conversationId === 'mira_watch', 'alice mira dialogue');
    expect(bob.dialogue).toBeNull();
    alice.chooseDialogue('accept');
    await until(() => alice.journal.some((j) => j.id === 'briar_hunt'), 'alice journal briar_hunt');
    expect(alice.journal.some((j) => j.id === 'hidden_wolf_sighting')).toBe(false);
    expect(bob.journal.some((j) => j.id === 'briar_hunt')).toBe(false);

    // 4. Both Alice AND Bob see the dynamically spawned Briar Wolf!
    await until(
      () =>
        alice.active.entities.some((e) => e.npc === 'briar_wolf') &&
        bob.active.entities.some((e) => e.npc === 'briar_wolf'),
      'replicated briar wolf spawn',
    );
    const wolfA = alice.active.entities.find((e) => e.npc === 'briar_wolf')!;

    const walkToward = async (
      s: Session,
      getTarget: () => { x: number; y: number; z: number } | undefined,
      stopDist: number,
      label: string,
    ) => {
      const start = performance.now();
      while (performance.now() - start < 15000) {
        const tgt = getTarget();
        if (!tgt) return;
        const dist = Math.hypot(s.sim!.player.x - tgt.x, s.sim!.player.z - tgt.z);
        if (dist <= stopDist) {
          s.sim!.goal = undefined;
          await Bun.sleep(150);
          return;
        }
        s.sim!.goal = { x: tgt.x, y: tgt.y, z: tgt.z };
        s.remote!.update(0.05);
        await Bun.sleep(55);
      }
      throw Error('Timeout walking to: ' + label);
    };

    // 5. Server rejects spoofed non-hostile target (Mira) and out-of-range wolf target, then accepts valid strikes.
    const blade = alice.remote!.sheet!.items.find((i) => i.id === 'duskblade')!;
    alice.remote!.character('use', String(blade.index), blade.uid, { targetId: miraA.id });
    await until(() => Boolean(alice.remote!.sheet?.error), 'spoofed friendly target rejected');

    // Verify out-of-range strike against wolf from spawn is rejected authoritatively.
    const wolfDist = Math.hypot(
      alice.sim!.player.x - wolfA.transform.x,
      alice.sim!.player.z - wolfA.transform.z,
    );
    if (wolfDist > 6.5) {
      alice.remote!.sheet!.error = undefined;
      alice.remote!.character('use', String(blade.index), blade.uid, { targetId: wolfA.id });
      await until(() => Boolean(alice.remote!.sheet?.error), 'out-of-range target rejected');
    }

    // Walk within melee range and fight using Duskblade + Warden Cleave.
    await walkToward(
      alice,
      () => (alice.sim!.scene.nodes.has(wolfA.id) ? alice.sim!.scene.position(wolfA.id) : undefined),
      4.0,
      'briar wolf',
    );
    alice.remote!.character('activate', 'cleave', '');
    await Bun.sleep(150);
    for (let i = 0; i < 8 && alice.sim!.scene.nodes.has(wolfA.id); i++) {
      await walkToward(
        alice,
        () => (alice.sim!.scene.nodes.has(wolfA.id) ? alice.sim!.scene.position(wolfA.id) : undefined),
        4.5,
        'briar wolf chase',
      );
      if (!alice.sim!.scene.nodes.has(wolfA.id)) break;
      alice.remote!.character('use', String(blade.index), blade.uid, { targetId: wolfA.id });
      await Bun.sleep(180);
    }
    await until(
      () => !alice.active.entities.some((e) => e.id === wolfA.id) && !bob.active.entities.some((e) => e.id === wolfA.id),
      'wolf defeated and destroyed for both players',
    );
    alice.remote!.character('view');
    bob.remote!.character('view');
    await until(
      () =>
        Boolean(alice.remote?.sheet?.items.some((i) => i.id === 'wolf_pelt')) &&
        Boolean(bob.remote?.sheet && !bob.remote.sheet.items.some((i) => i.id === 'wolf_pelt')),
      'loot granted to killer only',
    );

    // 6. Alice walks back to Mira and turns in pelt -> gets warden_seal & mill_road journal entry.
    await walkToward(alice, () => alice.sim!.scene.position(miraA.id), 5.0, 'Warden Mira');
    alice.sim!.interact(miraA.id, 'talk');
    await until(() => alice.dialogue?.conversationId === 'mira_return', 'alice mira_return');
    alice.chooseDialogue('turn_in');
    await until(() => alice.journal.some((j) => j.id === 'mill_road'), 'alice mill_road unlocked');

    // 7. Alice travels to Old Mill and retains warden_seal + completes mill_road with Old Miller!
    alice.remote!.travel('mill');
    await until(() => alice.active.id === 'mill' && !alice.loading, 'alice arrived at mill');
    alice.remote!.character('view');
    await until(
      () => Boolean(alice.remote?.sheet?.items.some((i) => i.id === 'warden_seal')),
      'seal survived travel',
    );
    const miller = alice.active.entities.find((e) => e.name === 'Old Miller')!;
    await walkToward(alice, () => alice.sim!.scene.position(miller.id), 4.5, 'Old Miller');
    alice.sim!.interact(miller.id, 'talk');
    await until(() => alice.dialogue?.conversationId === 'miller_welcome', 'miller dialogue');
    alice.chooseDialogue('show_seal');
    await until(() => alice.journal.find((j) => j.id === 'mill_road')?.state === 'complete', 'mill_road complete');

    // 8. Full server restart preserves Alice's realm inventory and completed journal!
    alice.dispose();
    bob.dispose();
    await stopGateway(proc);
    proc = startGateway();
    await waitHealth(url, 'gateway restarted');

    const aliceReauth = await account(url, 'login', 'alice', password);
    const alice2 = await connectPlayer(await enter(url, aliceReauth.session), aliceReauth.session);
    expect(Boolean(alice2.remote?.sheet?.items.some((i) => i.id === 'warden_seal'))).toBe(true);
    alice2.requestJournalSync();
    await until(() => alice2.journal.find((j) => j.id === 'mill_road')?.state === 'complete', 'journal survived restart');

    // 8. Verify maintenance cycle on amberwind keeps mill operational & preserves progression.
    const adminAuth2 = await account(url, 'login', 'admin', password);
    await worldMaintenance(url, adminAuth2.session, 'amberwind', { op: 'enter', reason: 'Update' });
    expect((await listWorlds(url, adminAuth2.session)).worlds.find((w) => w.id === 'mill')?.state).toBe('online');
    await worldMaintenance(url, adminAuth2.session, 'amberwind', { op: 'online' });
    expect((await listWorlds(url, adminAuth2.session)).worlds.find((w) => w.id === 'amberwind')?.state).toBe('online');
  } finally {
    for (const s of sessions) s.dispose();
    for (const b of bridges) b.close();
    await stopGateway(proc).catch(() => proc.kill());
    await proc.exited;
    await Bun.sleep(100);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60000);
