import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MaintenanceValidationError, Realm, type NodeLink } from './realm';
import { check, version } from '@inkforge/shared/protocol';
import type { AccessEdit, AccessRequest } from '@inkforge/shared/permissions';
import type { MaintenanceRequest } from '@inkforge/shared/authoring';
import {
  bearer,
  makeHeaders,
  makeReply,
  origin,
  token,
  type Deployment,
  type NodeAction,
  type NodeActionResult,
  type NodeConfig,
} from '@inkforge/shared/deployment';
import { createLogger, resolveServerEnvironment } from '@inkforge/shared/settings';

const source = import.meta.path.endsWith('.ts') && !import.meta.path.includes('$bunfs');
const cwd = process.cwd();
const installDir = source ? resolve(import.meta.dir, '../../build') : dirname(process.execPath);
const env = resolveServerEnvironment({
  argv: process.argv.slice(2),
  cwd,
  installDir,
  env: process.env,
  mode: 'gateway',
});

if (env.help) {
  console.log(`Inkforge Gateway

Usage:
  gateway [--settings <server.yaml>] [--realm <realm.json>]
  gateway [realm.json]
  gateway [--settings <server.yaml>] [--realm <realm.json>] access <command>
  gateway [realm.json] access <command>

Access commands:
  roles
  inspect <account>
  add <account> <role>
  remove <account> <role>
  create-role <role>
  delete-role <role>
  apply <file.json>`);
  process.exit(0);
}

const { settings } = env;
const log = createLogger(settings.logging.level);
if (!existsSync(env.realmFile)) {
  throw Error(`Realm configuration not found: ${env.realmFile}`);
}
const config: Deployment = await Bun.file(env.realmFile).json();
check(config.realm && config.database, 'Missing realm or database');

// Local maintenance uses filesystem authority, including first-admin bootstrap.
if (env.accessArgs) {
  const [operation, subject, role] = env.accessArgs;
  const realm = new Realm(config, { dataDir: env.dataDir, settings: settings.gateway, logger: log });
  try {
    const store = realm.access;
    let result: unknown;
    switch (operation) {
      case 'roles':
        result = store.roles();
        break;
      case 'inspect':
        check(subject, 'Usage: access inspect <account>');
        result = store.resolve(subject);
        break;
      case 'add':
      case 'remove':
        check(subject && role, `Usage: access ${operation} <account> <role>`);
        result = store.edit('@operator', { op: operation, account: subject, role });
        break;
      case 'create-role':
        check(subject, 'Usage: access create-role <role>');
        result = store.edit('@operator', { op: 'createRole', role: subject });
        break;
      case 'delete-role':
        check(subject, 'Usage: access delete-role <role>');
        result = store.edit('@operator', { op: 'deleteRole', role: subject });
        break;
      case 'apply':
        check(subject, 'Usage: access apply <file.json>');
        result = store.edit('@operator', (await Bun.file(resolve(cwd, subject)).json()) as AccessEdit);
        break;
      default:
        throw Error(
          'Use access roles | inspect ACCOUNT | add ACCOUNT ROLE | remove ACCOUNT ROLE | create-role ROLE | delete-role ROLE | apply FILE.json',
        );
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    realm.close();
  }
  process.exit(0);
}

const headers = makeHeaders(settings.gateway.corsOrigin);
const reply = makeReply(settings.gateway.corsOrigin);

const keys = new Map<string, NodeConfig>(),
  assigned = new Set<string>(),
  ids = new Set<string>();
for (const node of config.nodes) {
  check(
    /^[A-Za-z0-9_-]{1,64}$/.test(node.id) &&
      !ids.has(node.id) &&
      node.zones.length &&
      /^https?:$/.test(new URL(node.endpoint).protocol),
    'Invalid node ' + node.id,
  );
  ids.add(node.id);
  for (const z of node.zones) {
    check(!assigned.has(z.id), 'Duplicate zone ' + z.id);
    assigned.add(z.id);
  }
  const key = node.remoteKeyEnv ? process.env[node.remoteKeyEnv] : token();
  check(key && /^[\w.-]{32,256}$/.test(key) && !keys.has(key), 'Missing or duplicate node key');
  keys.set(key, node);
}
check(config.realm && assigned.has(config.start), 'Missing realm or start zone');

// Bidirectional Gateway -> Node RPC over the existing /control WebSocket.
let callSerial = 0;
const pendingCalls = new Map<
  number,
  { node: NodeLink; resolve: (v: NodeActionResult) => void; timer: ReturnType<typeof setTimeout> }
>();
function callNode(node: NodeLink, action: NodeAction): Promise<NodeActionResult> {
  return new Promise((resolve) => {
    const callId = ++callSerial;
    const timer = setTimeout(() => {
      pendingCalls.delete(callId);
      resolve({ ok: false, error: 'Node control request timed out', diagnostics: [] });
    }, 15000);
    pendingCalls.set(callId, { node, resolve, timer });
    if (node.send(JSON.stringify({ callId, action })) === 0) {
      clearTimeout(timer);
      pendingCalls.delete(callId);
      resolve({ ok: false, error: 'Node disconnected', diagnostics: [] });
    }
  });
}

const realm = new Realm(config, {
  dataDir: env.dataDir,
  settings: settings.gateway,
  logger: log,
  callNode,
});
const attempts = new Map<string, number>();
let hashing = 0,
  stopping = false;
const http = Bun.serve<NodeLink['data']>({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: 65536,
  async fetch(req, s) {
    const path = new URL(req.url).pathname;
    if (path === '/control') {
      const node = keys.get(bearer(req) ?? '');
      if (
        node &&
        !stopping &&
        !realm.nodes.has(node.id) &&
        s.upgrade(req, { data: { config: node, ready: false, last: Date.now() } })
      )
        return;
      return reply({}, 403);
    }
    if (req.method === 'OPTIONS') return new Response(null, { headers });
    if (path === '/health')
      return reply(
        { realm: config.realm, zones: [...realm.zones.keys()], version },
        realm.zones.size === assigned.size ? 200 : 503,
      );
    if (!stopping && req.method === 'GET' && path === '/me') {
      try {
        return reply(realm.profile(bearer(req) ?? ''));
      } catch {
        return reply({ error: 'Access denied' }, 403);
      }
    }
    if (!stopping && req.method === 'GET' && path === '/worlds') {
      try {
        return reply({ realm: config.realm, worlds: realm.listWorlds(bearer(req) ?? '') });
      } catch {
        return reply({ error: 'Access denied' }, 403);
      }
    }
    if (stopping || req.method !== 'POST') return reply({}, 404);
    const authorMatch = path.match(/^\/worlds\/([A-Za-z0-9_-]{1,64})\/author$/);
    if (authorMatch) {
      try {
        return reply(realm.requestAuthor(bearer(req) ?? '', authorMatch[1]));
      } catch (e) {
        const msg = (e as Error).message;
        const denied = msg === 'Access denied' || msg === 'Session expired';
        return reply({ error: msg }, denied ? 403 : msg === 'Unknown world' ? 404 : 409);
      }
    }
    const maintMatch = path.match(/^\/worlds\/([A-Za-z0-9_-]{1,64})\/maintenance$/);
    if (maintMatch) {
      try {
        const body = (await req.json()) as MaintenanceRequest;
        return reply(await realm.maintenanceAction(bearer(req) ?? '', maintMatch[1], body));
      } catch (e) {
        if (e instanceof MaintenanceValidationError) {
          return reply({ error: e.message, diagnostics: e.diagnostics }, 422);
        }
        const msg = (e as Error).message;
        const denied = msg === 'Access denied' || msg === 'Session expired';
        return reply({ error: msg }, denied ? 403 : msg === 'Unknown world' ? 404 : 409);
      }
    }
    if (path === '/access') {
      try {
        const command = (await req.json()) as AccessRequest;
        return reply(realm.manage(bearer(req) ?? '', command));
      } catch (e) {
        const denied = ['Access denied', 'Session expired'].includes((e as Error).message);
        return reply(
          { error: denied ? 'Access denied' : 'Invalid access operation' },
          denied ? 403 : 400,
        );
      }
    }
    if (path === '/enter') {
      try {
        return reply(realm.enter(bearer(req) ?? ''));
      } catch (e) {
        return reply({ error: (e as Error).message }, 409);
      }
    }
    if (path !== '/register' && path !== '/login') return reply({}, 404);
    const ip = s.requestIP(req)?.address ?? 'unknown';
    attempts.set(ip, (attempts.get(ip) ?? 0) + 1);
    if (
      attempts.get(ip)! > settings.gateway.authRateLimitPerMinute ||
      hashing >= settings.gateway.maxConcurrentHashes
    )
      return reply({ error: 'Try again later' }, 429);
    hashing++;
    try {
      const { name, password } = (await req.json()) as { name: string; password: string };
      return reply(await realm.authenticate(name, password, path === '/register'));
    } catch {
      return reply({ error: 'Invalid credentials or registration unavailable' }, 401);
    } finally {
      hashing--;
    }
  },
  websocket: {
    maxPayloadLength: 65536,
    idleTimeout: 15,
    open(ws) {
      if (realm.nodes.has(ws.data.config.id)) {
        ws.close();
        return;
      }
      realm.nodes.set(ws.data.config.id, ws);
    },
    message(ws, raw) {
      try {
        const msg = JSON.parse(String(raw));
        ws.data.last = Date.now();
        if (Number.isSafeInteger(msg.replyId)) {
          const pending = pendingCalls.get(msg.replyId);
          if (pending && pending.node === ws) {
            clearTimeout(pending.timer);
            pendingCalls.delete(msg.replyId);
            pending.resolve(msg.result ?? { ok: false, error: msg.error ?? 'Node error', diagnostics: msg.diagnostics ?? [] });
          }
          return;
        }
        const { id, command } = msg;
        check(Number.isSafeInteger(id));
        try {
          ws.send(JSON.stringify({ id, result: realm.handle(ws, command) }));
        } catch (err) {
          ws.send(JSON.stringify({ id, error: (err as Error).message || 'Request denied' }));
        }
      } catch {
        ws.close(1008);
      }
    },
    close(ws) {
      for (const [callId, pending] of pendingCalls) {
        if (pending.node === ws) {
          clearTimeout(pending.timer);
          pendingCalls.delete(callId);
          pending.resolve({ ok: false, error: 'Node disconnected', diagnostics: [] });
        }
      }
      realm.drop(ws);
    },
  },
});
log.info('Gateway', config.realm, http.url.href);
log.debug('Gateway paths', {
  settings: env.settingsPath,
  realm: env.realmFile,
  worlds: env.worldsDir,
  assets: env.assetsDir,
  data: env.dataDir,
  runtime: env.runtimeDir,
});
const children = new Map<string, Bun.Subprocess>();
function launch(node: NodeConfig, key: string, failures = 0) {
  if (stopping) return;
  const started = Date.now();
  const command = source
    ? [process.execPath, join(import.meta.dir, '../server/index.ts')]
    : [join(dirname(process.execPath), process.platform === 'win32' ? 'server.exe' : 'server')];
  const childEnv: Record<string, string | undefined> = {
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    INK_NODE: JSON.stringify(node),
    INK_GATEWAY: origin(config.host, http.port!),
    INK_KEY: key,
    INK_BASE_DIR: env.baseDir,
    INK_RUNTIME_DIR: env.runtimeDir,
  };
  if (env.settingsPath) childEnv.INK_SETTINGS = env.settingsPath;
  const child = Bun.spawn(command, {
    stdout: 'inherit',
    stderr: 'inherit',
    env: childEnv,
  });
  children.set(node.id, child);
  const watchdog = setInterval(() => {
    if (!realm.nodes.get(node.id)?.data.ready && Date.now() - started > settings.gateway.nodeStartTimeoutMs)
      child.kill();
  }, 5000);
  void child.exited.then((code) => {
    clearInterval(watchdog);
    children.delete(node.id);
    if (stopping) return;
    if (Date.now() - started > 60000) failures = 0;
    const delay = Math.min(30000, 500 * 2 ** failures);
    log.warn('Restarting', node.id, 'exit', code, 'in', delay, 'ms');
    setTimeout(() => launch(node, key, failures + 1), delay);
  });
}
for (const [key, node] of keys) if (!node.remoteKeyEnv) launch(node, key);
setInterval(() => realm.sweep(), 1000);
setInterval(() => attempts.clear(), 60000);
async function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const node of realm.nodes.values()) node.send(JSON.stringify({ stop: true }));
  const deadline = Date.now() + settings.gateway.shutdownTimeoutMs;
  while ((children.size || realm.nodes.size) && Date.now() < deadline) await Bun.sleep(50);
  for (const child of children.values()) child.kill();
  await http.stop(true);
  realm.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (process.env.INK_PARENT_PIPE === '1') {
  process.stdin.resume();
  process.stdin.once('end', shutdown);
}
