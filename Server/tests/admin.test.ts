import { describe, expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encode, makeZone } from '../../src/engine/world';
import { defaults } from '../../src/engine/terrain';
import { Op, Reader, version, Writer, type Route } from '../packages/shared/protocol';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';

const repoRoot = resolve(import.meta.dir, '../..');
const serverRoot = resolve(import.meta.dir, '..');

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

function stageRuntime(targetDir: string) {
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(repoRoot, 'src/scripting/lua/engine/scene.lua'), join(targetDir, 'scene.lua'));
  cpSync(join(repoRoot, 'src/scripting/lua'), join(targetDir, 'lua'), { recursive: true });
  copyFileSync(join(repoRoot, 'node_modules/wasmoon/dist/glue.wasm'), join(targetDir, 'glue.wasm'));
  return targetDir;
}

async function until(fn: () => unknown | Promise<unknown>, label: string, timeoutMs = 15000) {
  const start = performance.now();
  while (!(await fn())) {
    if (performance.now() - start > timeoutMs) throw Error('Timeout: ' + label);
    await Bun.sleep(40);
  }
}

async function reqJson<T>(url: string, path: string, token?: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(new URL(path, url), {
    ...init,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function connectPlayWs(route: Route) {
  const ws = new WebSocket(route.endpoint.replace(/^http/, 'ws') + '/play');
  ws.binaryType = 'arraybuffer';
  const controls: Record<string, unknown>[] = [];
  let redirect: Route | undefined;
  let closed = false;
  let closeReason = '';
  let welcome: Record<string, unknown> | undefined;
  let readySent = false;
  const open = new Promise<void>((res, rej) => {
    ws.onopen = () => {
      ws.send(JSON.stringify({ version, ticket: route.ticket }));
      res();
    };
    ws.onerror = () => rej(Error('Play WS error'));
  });
  ws.onclose = (e) => {
    closed = true;
    closeReason = e.reason;
  };
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      const msg = JSON.parse(e.data);
      if (msg.op === 'zone') {
        welcome = msg;
        if (!readySent) {
          readySent = true;
          ws.send(new Writer(Op.Ready).finish());
        }
      } else if (msg.op === 'redirect') {
        redirect = msg.route;
      } else {
        controls.push(msg);
      }
    } else {
      const r = new Reader(new Uint8Array(e.data as ArrayBuffer));
      void r;
    }
  };
  await open;
  await until(() => welcome || closed, 'play welcome');
  return {
    ws,
    controls,
    get welcome() {
      return welcome;
    },
    get redirect() {
      return redirect;
    },
    get closed() {
      return closed;
    },
    get closeReason() {
      return closeReason;
    },
    close() {
      try {
        ws.close();
      } catch {
        // Ignore
      }
    },
  };
}

describe('Comprehensive Realm Administration & RCON', () => {
  test('accounts, bans, RBAC, players, cross-node TP/summon, kill, chat, gateway/servers, console/logs, pockets, audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkforge-admin-'));
    let gatewayProc: Bun.Subprocess | undefined;
    const activeWs: { close: () => void }[] = [];

    try {
      const runtimeDir = stageRuntime(join(dir, 'runtime'));
      mkdirSync(join(dir, 'content'), { recursive: true });
      copyFileSync(
        join(repoRoot, 'public/content.index.json'),
        join(dir, 'content', 'index.json'),
      );
      const worldsDir = join(dir, 'worlds');
      const assetsDir = join(dir, 'assets');
      const dataDir = join(dir, 'data');
      mkdirSync(worldsDir, { recursive: true });
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });

      const initLua = `
local Session = require("core.Session")
local Vitals = require("core.Vitals")
local M = {}
function M:OnInit()
  Vitals.Init({ scope = "realm" })
  Vitals.RegisterPool({ id = "health", max = 100, initial = 100, isHealth = true })
  Session.On("game.vitals.died", function(ctx)
    World.Log("ADMIN_DEATH:" .. tostring(ctx.actorId) .. ":" .. tostring(ctx.source))
  end, "admin_test")
  Admin.RegisterCommand("pingadmin", function(ctx, args)
    ctx.reply("PONG:" .. (args[1] or "ok"))
  end, { description = "Test Lua admin command", permission = "admin.console.exec" })
  Admin.RegisterCommand("banish", function(ctx, args)
    ctx.reply("BANISHED:" .. (args[1] or "target"))
  end, { description = "Test Lua permission denial", permission = "gm.ban" })
  Admin.RegisterCommand("mark", function(ctx, args)
    local target = args[1] or ctx.actor
    PlayerData.Set(target, "phase_a_mark", args[2] or "set", "realm")
    ctx.reply("MARKED:" .. target)
  end, { permission = "admin.console.exec" })
  Admin.RegisterCommand("readmark", function(ctx, args)
    local target = args[1] or ctx.actor
    ctx.reply("MARK:" .. tostring(PlayerData.Get(target, "phase_a_mark", "realm")))
  end, { permission = "admin.console.exec" })
end
function M:OnPlayerJoined(actorId)
  if Vitals.Get(actorId, "health") <= 0 then
    Vitals.Set(actorId, "health", 100)
  end
end
return M
`;
      const makeTestZone = async (id: string, withLuaAdmin = true) => {
        const z = makeZone(id, testLib(), { ...defaults, width: 32, depth: 32 });
        z.id = id;
        z.name = id;
        z.terrain.heights.fill(0);
        z.environment.water = -5;
        z.spawns.start = { x: 12, y: 0, z: 12 };
        z.scripts = withLuaAdmin
          ? { 'init.lua': { kind: 'init', audience: 'server', source: initLua, defaults: {} } }
          : {};
        await Bun.write(join(worldsDir, `${id}.inkforge`), encode(z));
      };
      await makeTestZone('alpha', true);
      await makeTestZone('beta', false);

      const gwPort = 27400 + Math.floor(Math.random() * 500);
      const wPort = gwPort + 1;
      const ePort = gwPort + 2;
      const realmConfig: Deployment = {
        realm: 'admin_test_realm',
        host: '127.0.0.1',
        port: gwPort,
        database: 'accounts.sqlite',
        start: 'alpha',
        registration: true,
        pocketDimensions: {
          templates: {
            cottage: {
              name: 'Cottage',
              preset: 'interior',
              extent: 32,
              createPermission: 'server.connect',
              maxOwned: 2,
              limits: { entities: 200, scale: 4, scripts: 0 },
            },
          },
        },
        nodes: [
          {
            id: 'west',
            host: '127.0.0.1',
            port: wPort,
            endpoint: `http://127.0.0.1:${wPort}`,
            pocketHost: { capacity: 2, idleSeconds: 60 },
            zones: [{ id: 'alpha', file: 'alpha.inkforge' }],
          },
          {
            id: 'east',
            host: '127.0.0.1',
            port: ePort,
            endpoint: `http://127.0.0.1:${ePort}`,
            zones: [{ id: 'beta', file: 'beta.inkforge' }],
          },
        ],
      };

      const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
      settings.paths.realm = 'realm.json';
      settings.paths.runtime = runtimeDir;
      settings.paths.worlds = worldsDir;
      settings.paths.assets = assetsDir;
      settings.paths.data = dataDir;
      const settingsPath = join(dir, 'server.yaml');
      const realmPath = join(dir, 'realm.json');
      await Bun.write(settingsPath, stringifyServerSettings(settings));
      await Bun.write(realmPath, JSON.stringify(realmConfig, null, 2));

      const gwExe = join(dir, process.platform === 'win32' ? 'gateway.exe' : 'gateway');
      const srvExe = join(dir, process.platform === 'win32' ? 'server.exe' : 'server');
      for (const [entry, out] of [
        ['packages/gateway/index.ts', gwExe],
        ['packages/server/index.ts', srvExe],
      ]) {
        const b = Bun.spawn(
          [process.execPath, 'build', '--compile', entry, '--outfile', out],
          { cwd: serverRoot, stdout: 'pipe', stderr: 'pipe' },
        );
        if ((await b.exited) !== 0) {
          throw Error(`Compile failed for ${entry}: ${await new Response(b.stderr).text()}`);
        }
      }

      gatewayProc = Bun.spawn([gwExe, '--settings', settingsPath], {
        cwd: dir,
        env: {
          ...process.env,
          FAKE_REMOTE_KEY: 'FAKE_REMOTE_KEY_0123456789abcdef0123456789abcdef',
        },
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'pipe',
      });

      const gwUrl = `http://127.0.0.1:${gwPort}`;
      await until(async () => {
        try {
          const r = await fetch(`${gwUrl}/health`);
          return r.ok;
        } catch {
          return false;
        }
      }, 'gateway & both nodes healthy', 25000);

      // Register admin + bob + alice
      const adminAuth = (await reqJson<{ session: string }>(gwUrl, '/register', undefined, {
        method: 'POST',
        body: JSON.stringify({ name: 'adminuser', password: 'password1234' }),
      })).data;
      const bobAuth = (await reqJson<{ session: string }>(gwUrl, '/register', undefined, {
        method: 'POST',
        body: JSON.stringify({ name: 'bobplayer', password: 'password1234' }),
      })).data;

      // Unauthorized access must be denied (403)
      const denied = await reqJson(gwUrl, '/admin/overview', bobAuth.session);
      expect(denied.status).toBe(403);
      const deniedAcc = await reqJson(gwUrl, '/admin/accounts', bobAuth.session);
      expect(deniedAcc.status).toBe(403);

      // Promote adminuser using gateway CLI
      const promote = Bun.spawn([gwExe, '--settings', settingsPath, 'access', 'add', 'adminuser', 'admin'], {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(await promote.exited).toBe(0);

      // Live stdio console commands (Pelican / Pterodactyl / PufferPanel workflow)
      const gwStdin = gatewayProc.stdin as Bun.FileSink;
      gwStdin.write('op bobplayer\naccess inspect bobplayer\nstatus\n');
      gwStdin.flush();
      await until(async () => {
        const r = await reqJson(gwUrl, '/admin/overview', bobAuth.session);
        return r.status === 200;
      }, 'bobplayer promoted live via stdin op');
      gwStdin.write('deop bobplayer\n');
      gwStdin.flush();
      await until(async () => {
        const r = await reqJson(gwUrl, '/admin/overview', bobAuth.session);
        return r.status === 403;
      }, 'bobplayer demoted live via stdin deop');

      // Overview & no secret leakage
      const overview = await reqJson<{ gateway: Record<string, unknown>; servers: { id: string }[] }>(
        gwUrl,
        '/admin/overview',
        adminAuth.session,
      );
      expect(overview.status).toBe(200);
      expect(overview.data.servers.length).toBe(2);
      const rawOverview = JSON.stringify(overview.data);
      expect(rawOverview).not.toContain('password1234');
      expect(rawOverview).not.toContain('argon2id');

      // Accounts CRUD: create charlie, inspect, password reset, ban, unban, delete
      const created = await reqJson<{ name: string; roles: string[] }>(gwUrl, '/admin/accounts', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ name: 'charlie', password: 'password1234', note: 'test note' }),
      });
      expect(created.status).toBe(201);
      expect(created.data.name).toBe('charlie');
      expect(JSON.stringify(created.data)).not.toContain('argon2id');

      const edited = await reqJson<{ note: string }>(gwUrl, '/admin/accounts/charlie', adminAuth.session, {
        method: 'PATCH',
        body: JSON.stringify({ note: 'updated note' }),
      });
      expect(edited.data.note).toBe('updated note');

      const pwRes = await reqJson(gwUrl, '/admin/accounts/charlie/password', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ password: 'newpassword999' }),
      });
      expect(pwRes.status).toBe(200);

      const banRes = await reqJson<{ banned: boolean }>(gwUrl, '/admin/accounts/charlie/ban', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Rule test', durationSeconds: 3600 }),
      });
      expect(banRes.data.banned).toBe(true);
      const bannedLogin = await reqJson(gwUrl, '/login', undefined, {
        method: 'POST',
        body: JSON.stringify({ name: 'charlie', password: 'newpassword999' }),
      });
      expect(bannedLogin.status).toBe(401);

      const unbanRes = await reqJson<{ banned: boolean }>(gwUrl, '/admin/accounts/charlie/unban', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Appeal approved' }),
      });
      expect(unbanRes.data.banned).toBe(false);
      const okLogin = await reqJson<{ session: string }>(gwUrl, '/login', undefined, {
        method: 'POST',
        body: JSON.stringify({ name: 'charlie', password: 'newpassword999' }),
      });
      expect(okLogin.status).toBe(200);

      // Connect bobplayer & adminuser into alpha
      const bobRoute = (await reqJson<Route>(gwUrl, '/enter', bobAuth.session, { method: 'POST' })).data;
      const bobWs = await connectPlayWs(bobRoute);
      activeWs.push(bobWs);

      const adminRoute = (await reqJson<Route>(gwUrl, '/enter', adminAuth.session, { method: 'POST' })).data;
      const adminWs = await connectPlayWs(adminRoute);
      activeWs.push(adminWs);

      // Realm-wide player discovery
      await until(async () => {
        const res = await reqJson<{ items: { account: string }[] }>(gwUrl, '/admin/players', adminAuth.session);
        return res.data.items.length === 2;
      }, '2 players visible in realm admin');

      // Private message via chat
      const msgRes = await reqJson(gwUrl, '/admin/players/bobplayer/message', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ text: 'Hello from admin!' }),
      });
      expect(msgRes.status).toBe(200);
      await until(
        () => bobWs.controls.some((c) => c.op === 'chat' && (c.message as { text?: string })?.text === 'Hello from admin!'),
        'bob received private admin chat message',
      );

      // Realm broadcast
      const bcRes = await reqJson(gwUrl, '/admin/gateway/broadcast', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ text: 'Server notice!' }),
      });
      expect(bcRes.status).toBe(200);
      await until(
        () => bobWs.controls.some((c) => c.op === 'chat' && (c.message as { text?: string })?.text === 'Server notice!'),
        'bob received realm broadcast',
      );

      // Authoritative kill fires game.vitals.died in Lua
      const killRes = await reqJson(gwUrl, '/admin/players/bobplayer/kill', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Testing vitals death' }),
      });
      expect(killRes.status).toBe(200);

      // Cross-node teleport bobplayer from alpha (west) -> beta (east)
      const tpRes = await reqJson(gwUrl, '/admin/players/bobplayer/teleport', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ zone: 'beta', point: { x: 14, y: 0, z: 14 } }),
      });
      expect(tpRes.status).toBe(200);
      await until(() => bobWs.redirect?.zone === 'beta', 'bob redirected cross-node to beta');

      // Reconnect bob on beta and verify node='east'
      const bobWsBeta = await connectPlayWs(bobWs.redirect!);
      activeWs.push(bobWsBeta);
      await until(async () => {
        const res = await reqJson<{ items: { account: string; node: string; zone: string }[] }>(
          gwUrl,
          '/admin/players',
          adminAuth.session,
        );
        return res.data.items.some((p) => p.account === 'bobplayer' && p.node === 'east' && p.zone === 'beta');
      }, 'bob now on east/beta');

      // Summon bob back to adminuser (alpha/west)
      const sumRes = await reqJson(gwUrl, '/admin/players/bobplayer/summon', adminAuth.session, { method: 'POST' });
      expect(sumRes.status).toBe(200);
      await until(() => bobWsBeta.redirect?.zone === 'alpha', 'bob summoned back to alpha');

      // Remote console commands: gateway built-in + node Lua Admin.RegisterCommand
      const gwConsole = await reqJson<{ ok: boolean; output: string }>(gwUrl, '/admin/console', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ target: 'gateway', command: 'status' }),
      });
      expect(gwConsole.data.ok).toBe(true);
      expect(gwConsole.data.output).toContain('admin_test_realm');

      const luaConsole = await reqJson<{ ok: boolean; output: string }>(gwUrl, '/admin/console', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ target: 'west', command: 'pingadmin hello' }),
      });
      expect(luaConsole.data.ok).toBe(true);
      expect(luaConsole.data.output).toBe('PONG:hello');

      const nodeHelp = await reqJson<{ ok: boolean; output: string }>(gwUrl, '/admin/console', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ target: 'east', command: 'help' }),
      });
      expect(nodeHelp.data.ok).toBe(true);
      expect(nodeHelp.data.output).toContain('Built-in node commands:');

      const nodeAdminStatus = await reqJson<{ ok: boolean; output: string }>(gwUrl, '/admin/console', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ target: 'west', command: 'status' }),
      });
      expect(nodeAdminStatus.data.ok).toBe(true);
      expect(nodeAdminStatus.data.output).toContain('Node: west');

      // Limited console role: admin.console.exec alone must not grant built-in admin powers.
      const limitedReg = await reqJson<{ session: string }>(gwUrl, '/register', undefined, {
        method: 'POST',
        body: JSON.stringify({ name: 'consoleuser', password: 'password1234' }),
      });
      const limitedAuth = limitedReg.data;
      for (const op of [
        { op: 'createRole', role: 'consoleonly' },
        { op: 'rule', role: 'consoleonly', key: 'admin.console.exec', value: true },
        { op: 'add', account: 'consoleuser', role: 'consoleonly' },
      ]) {
        const r = await reqJson(gwUrl, '/access', adminAuth.session, {
          method: 'POST',
          body: JSON.stringify(op),
        });
        expect(r.status).toBe(200);
      }
      const consoleAs = (session: string, target: string, command: string) =>
        reqJson<{ ok: boolean; output: string; error?: string }>(gwUrl, '/admin/console', session, {
          method: 'POST',
          body: JSON.stringify({ target, command }),
        });
      const limitedGatewayStatus = await consoleAs(limitedAuth.session, 'gateway', 'status');
      expect(limitedGatewayStatus.data.ok).toBe(false);
      expect(limitedGatewayStatus.data.error).toContain('Missing permission: admin.gateway.read');
      const limitedGatewayWorlds = await consoleAs(limitedAuth.session, 'gateway', 'worlds');
      expect(limitedGatewayWorlds.data.ok).toBe(false);
      expect(limitedGatewayWorlds.data.error).toContain('Missing permission: world.list');
      const limitedNodeHelp = await consoleAs(limitedAuth.session, 'west', 'help');
      expect(limitedNodeHelp.data.ok).toBe(true);
      expect(limitedNodeHelp.data.output).toContain('Built-in node commands:');
      expect(limitedNodeHelp.data.output).toContain('pingadmin');
      expect(limitedNodeHelp.data.output).not.toContain('banish');
      for (const [command, permission] of [
        ['status', 'admin.servers.read'],
        ['say unauthorized', 'admin.servers.announce'],
        ['kick bobplayer', 'gm.kick'],
        ['kill bobplayer', 'gm.kill'],
        ['tp bobplayer alpha', 'gm.teleport'],
        ['loglevel debug', 'admin.servers.manage'],
      ]) {
        const res = await consoleAs(limitedAuth.session, 'west', command);
        expect(res.data.ok).toBe(false);
        expect(res.data.error).toContain(`Missing permission: ${permission}`);
      }
      // Lua admin command permission resolves from the gateway access, not connected peers.
      const limitedLuaAllowed = await consoleAs(limitedAuth.session, 'west', 'pingadmin limited');
      expect(limitedLuaAllowed.data.ok).toBe(true);
      expect(limitedLuaAllowed.data.output).toBe('PONG:limited');
      const limitedLuaDenied = await consoleAs(limitedAuth.session, 'west', 'banish target');
      expect(limitedLuaDenied.data.ok).toBe(false);
      expect(limitedLuaDenied.data.error).toContain('Missing permission: gm.ban');
      const limitedLibraries = await fetch(new URL('/libraries', gwUrl), {
        headers: { Authorization: 'Bearer ' + limitedAuth.session },
      });
      expect(limitedLibraries.status).toBe(403);
      const adminLibraries = await fetch(new URL('/libraries', gwUrl), {
        headers: { Authorization: 'Bearer ' + adminAuth.session },
      });
      expect(adminLibraries.status).toBe(200);
      const libReg = await reqJson<{ session: string }>(gwUrl, '/register', undefined, {
        method: 'POST',
        body: JSON.stringify({ name: 'libraryuser', password: 'password1234' }),
      });
      for (const op of [
        { op: 'createRole', role: 'libraryonly' },
        { op: 'rule', role: 'libraryonly', key: 'admin.access.manage', value: true },
        { op: 'rule', role: 'libraryonly', key: 'world.scripts.server', value: true },
        { op: 'add', account: 'libraryuser', role: 'libraryonly' },
      ]) {
        const r = await reqJson(gwUrl, '/access', adminAuth.session, {
          method: 'POST',
          body: JSON.stringify(op),
        });
        expect(r.status).toBe(200);
      }
      const libraryId = 'test:shared/library';
      const libraryPut = await reqJson<{ ok: boolean }>(
        gwUrl,
        '/libraries/' + encodeURIComponent(libraryId),
        libReg.data.session,
        {
          method: 'PUT',
          body: JSON.stringify({
            raw: JSON.stringify({ version: 1, id: libraryId, name: 'Shared Console Library' }),
          }),
        },
      );
      expect(libraryPut.status).toBe(200);
      const libraryGet = await reqJson<{ raw: string }>(
        gwUrl,
        '/libraries/' + encodeURIComponent(libraryId),
        libReg.data.session,
      );
      expect(libraryGet.status).toBe(200);
      expect(libraryGet.data.raw).toContain('Shared Console Library');

      // Maintenance console command.
      const maintEnter = await consoleAs(adminAuth.session, 'gateway', 'maintenance beta enter "Phase A test"');
      expect(maintEnter.data.ok).toBe(true);
      expect(maintEnter.data.output).toContain('maintenance');
      const adminWorlds = await reqJson<{ items: { id: string; state: string }[] }>(
        gwUrl,
        '/admin/worlds',
        adminAuth.session,
      );
      expect(adminWorlds.data.items.find((w) => w.id === 'beta')?.state).toBe('maintenance');
      const limitedMaint = await consoleAs(limitedAuth.session, 'gateway', 'maintenance beta online');
      expect(limitedMaint.data.ok).toBe(false);
      expect(limitedMaint.data.error).toContain('Access denied');
      const maintOnline = await consoleAs(adminAuth.session, 'gateway', 'maintenance beta online');
      expect(maintOnline.data.ok).toBe(true);
      expect(maintOnline.data.output).toContain('online');

      // Failed zone transfers preserve the live connection and authoritative player state.
      const bobWsAlpha = await connectPlayWs(bobWsBeta.redirect!);
      activeWs.push(bobWsAlpha);
      await until(async () => {
        const res = await reqJson<{ items: { account: string; zone: string }[] }>(
          gwUrl,
          '/admin/players',
          adminAuth.session,
        );
        return res.data.items.some((p) => p.account === 'bobplayer' && p.zone === 'alpha');
      }, 'bob reconnected on alpha');
      const markBefore = await consoleAs(adminAuth.session, 'west', 'mark bobplayer saved');
      expect(markBefore.data.ok).toBe(true);
      const stopEastForTransfer = await reqJson(gwUrl, '/admin/servers/east/stop', adminAuth.session, {
        method: 'POST',
      });
      expect(stopEastForTransfer.status).toBe(200);
      await until(async () => {
        const s = await reqJson<{ items: { id: string; state: string }[] }>(gwUrl, '/admin/servers', adminAuth.session);
        return s.data.items.find((x) => x.id === 'east')?.state === 'offline';
      }, 'east stopped for failed transfer');
      const failedTransfer = await reqJson<{ error?: string }>(
        gwUrl,
        '/admin/players/bobplayer/teleport',
        adminAuth.session,
        {
          method: 'POST',
          body: JSON.stringify({ zone: 'beta' }),
        },
      );
      expect(failedTransfer.status).toBe(400);
      expect(failedTransfer.data.error).toBe('Destination unavailable');
      expect(bobWsAlpha.closed).toBe(false);
      const stillOnline = await reqJson<{ items: { account: string; zone: string }[] }>(
        gwUrl,
        '/admin/players',
        adminAuth.session,
      );
      expect(stillOnline.data.items.some((p) => p.account === 'bobplayer' && p.zone === 'alpha')).toBe(true);
      const markAfter = await consoleAs(adminAuth.session, 'west', 'mark bobplayer after-failure');
      expect(markAfter.data.ok).toBe(true);
      bobWsAlpha.close();
      await until(async () => {
        const res = await reqJson<{ items: { account: string }[] }>(gwUrl, '/admin/players', adminAuth.session);
        return !res.data.items.some((p) => p.account === 'bobplayer');
      }, 'bob disconnected after failed transfer');
      const bobReenter = await reqJson<Route>(gwUrl, '/enter', bobAuth.session, { method: 'POST' });
      const bobWsReconnected = await connectPlayWs(bobReenter.data);
      activeWs.push(bobWsReconnected);
      await until(async () => {
        const res = await reqJson<{ items: { account: string; zone: string }[] }>(
          gwUrl,
          '/admin/players',
          adminAuth.session,
        );
        return res.data.items.some((p) => p.account === 'bobplayer' && p.zone === 'alpha');
      }, 'bob re-entered alpha');
      const markRead = await consoleAs(adminAuth.session, 'west', 'readmark bobplayer');
      expect(markRead.data.ok).toBe(true);
      expect(markRead.data.output).toBe('MARK:after-failure');
      bobWsReconnected.close();
      const startEastForTransfer = await reqJson(gwUrl, '/admin/servers/east/start', adminAuth.session, {
        method: 'POST',
      });
      expect(startEastForTransfer.status).toBe(200);
      await until(async () => {
        const s = await reqJson<{ items: { id: string; state: string }[] }>(gwUrl, '/admin/servers', adminAuth.session);
        return s.data.items.find((x) => x.id === 'east')?.state === 'online';
      }, 'east restarted after failed transfer');

      // Check west node logs contain the authoritative death log
      await until(async () => {
        const logs = await reqJson<{ items: { message: string }[] }>(gwUrl, '/admin/logs?target=west&limit=200', adminAuth.session);
        return logs.data.items.some((l) => l.message.includes('ADMIN_DEATH:bobplayer:adminuser'));
      }, 'ADMIN_DEATH event recorded via Vitals lifecycle');

      // Pocket template CRUD & worlds listing + admin space create/stop/start/reset
      const worldsRes = await reqJson<{
        pocketHosts: { id: string; ready: boolean; loaded: number; capacity: number }[];
      }>(gwUrl, '/admin/worlds', adminAuth.session);
      expect(worldsRes.status).toBe(200);
      expect(worldsRes.data.pocketHosts.some((h) => h.id === 'west' && h.capacity === 2)).toBe(true);
      expect(worldsRes.data.pocketHosts.some((h) => h.id === 'east')).toBe(false);

      const createdSpace = await reqJson<{ ok: boolean; id: string; started: boolean; node: string }>(
        gwUrl,
        '/admin/pockets',
        adminAuth.session,
        {
          method: 'POST',
          body: JSON.stringify({
            template: 'cottage',
            name: 'Admin Test Space',
            owner: 'bobplayer',
            nodeId: 'west',
            startNow: true,
          }),
        },
      );
      expect(createdSpace.status).toBe(201);
      expect(createdSpace.data.started).toBe(true);
      expect(createdSpace.data.node).toBe('west');
      const spaceId = createdSpace.data.id;

      const stopSpace = await reqJson<{ ok: boolean }>(
        gwUrl,
        `/admin/pockets/${spaceId}/unload`,
        adminAuth.session,
        { method: 'POST' },
      );
      expect(stopSpace.status).toBe(200);

      const startSpace = await reqJson<{ ok: boolean; node: string }>(
        gwUrl,
        `/admin/pockets/${spaceId}/start`,
        adminAuth.session,
        { method: 'POST', body: JSON.stringify({ nodeId: 'west' }) },
      );
      expect(startSpace.status).toBe(200);
      expect(startSpace.data.node).toBe('west');

      const resetSpace = await reqJson<{ ok: boolean; error?: string }>(
        gwUrl,
        `/admin/pockets/${spaceId}/reset`,
        adminAuth.session,
        { method: 'POST' },
      );
      expect(resetSpace.status).toBe(200);

      // Live pocketHost policy sync: enable pockets on running `east` without restarting it
      const patchEastPocket = await reqJson(gwUrl, '/admin/servers/east', adminAuth.session, {
        method: 'PATCH',
        body: JSON.stringify({ pocketHost: { capacity: 2, idleSeconds: 60 } }),
      });
      expect(patchEastPocket.status).toBe(200);
      const startOnEast = await reqJson<{ id: string; node: string }>(
        gwUrl,
        `/admin/pockets/${spaceId}/start`,
        adminAuth.session,
        { method: 'POST', body: JSON.stringify({ nodeId: 'east' }) },
      );
      expect(startOnEast.status).toBe(200);
      expect(startOnEast.data.node).toBe('east');

      const tplSave = await reqJson(gwUrl, '/admin/pocket-templates/arena', adminAuth.session, {
        method: 'PUT',
        body: JSON.stringify({
          name: 'Arena',
          preset: 'interior',
          extent: 48,
          createPermission: 'server.connect',
          maxOwned: 1,
          limits: { entities: 300, scale: 4, scripts: 0 },
        }),
      });
      expect(tplSave.status).toBe(200);
      const tpls = await reqJson<{ items: { id: string }[] }>(gwUrl, '/admin/pocket-templates', adminAuth.session);
      expect(tpls.data.items.some((t) => t.id === 'arena')).toBe(true);
      const tplDel = await reqJson(gwUrl, '/admin/pocket-templates/arena', adminAuth.session, { method: 'DELETE' });
      expect(tplDel.status).toBe(200);

      // Remote node start refusal (add a fake remote node definition, verify 400 on start)
      const duplicateZone = await reqJson<{ error?: string }>(gwUrl, '/admin/servers', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({
          id: 'dupzone',
          host: '127.0.0.1',
          port: ePort + 20,
          endpoint: `http://127.0.0.1:${ePort + 20}`,
          zones: [{ id: 'alpha', file: 'alpha.inkforge' }],
        }),
      });
      expect(duplicateZone.status).toBe(400);
      expect(duplicateZone.data.error).toContain('Zone already exists');
      const invalidPocketHost = await reqJson(gwUrl, '/admin/servers', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({
          id: 'badpocket',
          host: '127.0.0.1',
          port: ePort + 21,
          endpoint: `http://127.0.0.1:${ePort + 21}`,
          pocketHost: { capacity: 0, idleSeconds: 60 },
          zones: [],
        }),
      });
      expect(invalidPocketHost.status).toBe(400);
      const missingKey = await reqJson<{ error?: string }>(gwUrl, '/admin/servers', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({
          id: 'missingkey',
          host: '127.0.0.1',
          port: ePort + 22,
          endpoint: `http://127.0.0.1:${ePort + 22}`,
          remoteKeyEnv: 'UNSET_NODE_KEY_ENV',
          zones: [{ id: 'delta', file: 'delta.inkforge' }],
        }),
      });
      expect(missingKey.status).toBe(400);
      expect(missingKey.data.error).toContain('Missing or invalid node key');
      const addRemote = await reqJson(gwUrl, '/admin/servers', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({
          id: 'remote1',
          host: '127.0.0.1',
          port: ePort + 10,
          endpoint: `http://127.0.0.1:${ePort + 10}`,
          remoteKeyEnv: 'FAKE_REMOTE_KEY',
          zones: [{ id: 'gamma', file: 'gamma.inkforge' }],
        }),
      });
      expect(addRemote.status).toBe(201);
      const worldsWithGamma = await reqJson<{ items: { id: string }[] }>(gwUrl, '/admin/worlds', adminAuth.session);
      expect(worldsWithGamma.data.items.some((w) => w.id === 'gamma')).toBe(true);
      const refuseStart = await reqJson(gwUrl, '/admin/servers/remote1/start', adminAuth.session, { method: 'POST' });
      expect(refuseStart.status).toBe(400);
      const delRemote = await reqJson(gwUrl, '/admin/servers/remote1', adminAuth.session, { method: 'DELETE' });
      expect(delRemote.status).toBe(200);
      const worldsAfterDelete = await reqJson<{ items: { id: string }[] }>(gwUrl, '/admin/worlds', adminAuth.session);
      expect(worldsAfterDelete.data.items.some((w) => w.id === 'gamma')).toBe(false);
      const readdZone = await reqJson(gwUrl, '/admin/servers', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({
          id: 'remote2',
          host: '127.0.0.1',
          port: ePort + 11,
          endpoint: `http://127.0.0.1:${ePort + 11}`,
          remoteKeyEnv: 'FAKE_REMOTE_KEY',
          zones: [{ id: 'gamma', file: 'gamma.inkforge' }],
        }),
      });
      expect(readdZone.status).toBe(201);
      const delRemote2 = await reqJson(gwUrl, '/admin/servers/remote2', adminAuth.session, { method: 'DELETE' });
      expect(delRemote2.status).toBe(200);

      const invalidEndpoint = await reqJson<{ error?: string }>(gwUrl, '/admin/servers/east', adminAuth.session, {
        method: 'PATCH',
        body: JSON.stringify({ endpoint: 'not-a-url' }),
      });
      expect(invalidEndpoint.status).toBe(400);
      expect(invalidEndpoint.data.error).toContain('Invalid endpoint URL');

      // CORS preflight must permit PATCH and DELETE for remote admin clients
      const preflight = await fetch(`${gwUrl}/admin/gateway`, { method: 'OPTIONS' });
      const allowMethods = preflight.headers.get('access-control-allow-methods') ?? '';
      expect(allowMethods).toContain('PATCH');
      expect(allowMethods).toContain('DELETE');

      // Gateway live settings update (toggle registration off)
      const patchGw = await reqJson<{ registration: boolean }>(gwUrl, '/admin/gateway', adminAuth.session, {
        method: 'PATCH',
        body: JSON.stringify({ registration: false, logLevel: 'debug' }),
      });
      expect(patchGw.data.registration).toBe(false);

      // Kick bobplayer & delete charlie
      const kickRes = await reqJson(gwUrl, '/admin/players/bobplayer/kick', adminAuth.session, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Done testing' }),
      });
      expect(kickRes.status).toBe(200);
      const delRes = await reqJson(gwUrl, '/admin/accounts/charlie', adminAuth.session, { method: 'DELETE' });
      expect(delRes.status).toBe(200);

      // Managed node stop & start lifecycle
      const stopEast = await reqJson(gwUrl, '/admin/servers/east/stop', adminAuth.session, { method: 'POST' });
      expect(stopEast.status).toBe(200);
      await until(async () => {
        const s = await reqJson<{ items: { id: string; state: string }[] }>(gwUrl, '/admin/servers', adminAuth.session);
        return s.data.items.find((x) => x.id === 'east')?.state === 'offline';
      }, 'east stopped');
      const startEast = await reqJson(gwUrl, '/admin/servers/east/start', adminAuth.session, { method: 'POST' });
      expect(startEast.status).toBe(200);
      await until(async () => {
        const s = await reqJson<{ items: { id: string; state: string }[] }>(gwUrl, '/admin/servers', adminAuth.session);
        return s.data.items.find((x) => x.id === 'east')?.state === 'online';
      }, 'east restarted online');

      // Audit history contains our actions and zero plaintext secrets
      const audit = await reqJson<{ items: { category: string; action: string }[]; total: number }>(
        gwUrl,
        '/admin/audit?pageSize=100',
        adminAuth.session,
      );
      expect(audit.data.total).toBeGreaterThanOrEqual(8);
      const auditJson = JSON.stringify(audit.data);
      expect(auditJson).not.toContain('newpassword999');
      expect(auditJson).not.toContain('password1234');
      expect(audit.data.items.some((a) => a.category === 'accounts' && a.action === 'ban')).toBe(true);
      expect(audit.data.items.some((a) => a.category === 'players' && a.action === 'teleport')).toBe(true);
      expect(audit.data.items.some((a) => a.category === 'console' && a.action === 'west')).toBe(true);
    } finally {
      for (const ws of activeWs) ws.close();
      if (gatewayProc) {
        try {
          (gatewayProc.stdin as Bun.FileSink | undefined)?.end();
        } catch {
          // Ignore
        }
        try {
          gatewayProc.kill();
        } catch {
          // Ignore
        }
        await gatewayProc.exited.catch(() => {});
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows SQLite WAL handle may release asynchronously
      }
    }
  }, 60000);
});
