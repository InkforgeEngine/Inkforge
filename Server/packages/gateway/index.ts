import type { ServerWebSocket } from 'bun';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { MaintenanceValidationError, Realm, type NodeLink } from './realm';
import { handleContentRequest } from './contentRoutes';
import { handleNodeRequest } from './nodeRoutes';
import {
  GatewayError,
  MIN_REQUEST_BODY_BYTES,
  REQUEST_ENVELOPE_BYTES,
  readJsonBody,
} from './errors';
import type { PocketRequest } from './pockets';
import { check, version } from '@inkforge/shared/protocol';
import { can, type Access } from '@inkforge/shared/permissions';
import type { AccessEdit, AccessRequest } from '@inkforge/shared/permissions';
import type { MaintenanceRequest } from '@inkforge/shared/authoring';
import { discoverAssetDirectory } from '../../../src/resources/directory';
import { parseLibrary, type GameLibrary } from '../../../src/engine/gameplay/library';
import { validateLibraryChange } from '../../../src/engine/ai/content';
import { decode } from '../../../src/engine/world';
import {
  expandLocations,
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
import { createLogger, resolveServerEnvironment, type LogLevel, type LogRecord } from '@inkforge/shared/settings';
import {
  handleAdminRequest,
  redactConsoleCommand,
  runGatewayConsole,
  saveRealmFile,
  saveSettingsFile,
  type AdminContext,
  type NodeRuntimeState,
} from './adminRoutes';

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
type AdminSocketData = {
  mode: 'admin';
  account: string;
  target: string;
  minLevel: LogLevel;
};
const adminStreams = new Set<ServerWebSocket<AdminSocketData>>();
const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
function broadcastAdminLog(target: string, entry: LogRecord) {
  if (!adminStreams.size) return;
  const payload = JSON.stringify({ op: 'log', target, entry });
  for (const ws of adminStreams) {
    if (ws.data.target !== '*' && ws.data.target !== target) continue;
    if (LEVEL_RANK[entry.level] < LEVEL_RANK[ws.data.minLevel]) continue;
    try {
      if (ws.getBufferedAmount() < 512 * 1024) ws.send(payload);
    } catch {
      adminStreams.delete(ws);
    }
  }
}

const log = createLogger(settings.logging.level, {
  source: 'gateway',
  bufferSize: 1500,
  onEntry: (entry) => broadcastAdminLog('gateway', entry),
});
const DEFAULT_REALM_CONFIG: Deployment = {
  realm: 'vale',
  host: '127.0.0.1',
  port: 7310,
  database: 'accounts.sqlite',
  start: 'amberwind',
  registration: true,
  pocketDimensions: {
    templates: {
      cottage: {
        name: 'Personal Cottage',
        preset: 'interior',
        extent: 32,
        createPermission: 'space.create.cottage',
        maxOwned: 1,
        limits: { entities: 250, scale: 4, scripts: 0, maxAssetBytes: 2097152 },
      },
    },
  },
  nodes: [
    {
      id: 'west',
      pocketHost: { capacity: 8, idleSeconds: 90 },
      host: '127.0.0.1',
      port: 7311,
      endpoint: 'http://127.0.0.1:7311',
      zones: [
        {
          id: 'amberwind',
          file: 'amberwind.inkforge',
          publicExits: ['mill', 'harbor'],
          channels: { 'world.events': ['inspect'] },
        },
        {
          id: 'mill',
          file: 'mill.inkforge',
          publicExits: ['amberwind', 'harbor'],
          channels: { 'world.events': ['inspect'] },
        },
      ],
    },
    {
      id: 'east',
      host: '127.0.0.1',
      port: 7312,
      endpoint: 'http://127.0.0.1:7312',
      zones: [
        {
          id: 'harbor',
          file: 'harbor.inkforge',
          publicExits: ['amberwind', 'mill'],
          channels: { 'world.events': ['inspect'] },
        },
      ],
    },
  ],
};

let config: Deployment;
const realmRaw = existsSync(env.realmFile) ? await Bun.file(env.realmFile).text() : '';
if (!realmRaw.trim()) {
  mkdirSync(dirname(env.realmFile), { recursive: true });
  writeFileSync(env.realmFile, JSON.stringify(DEFAULT_REALM_CONFIG, null, 2) + '\n');
  log.info('Realm configuration initialized', env.realmFile);
  config = structuredClone(DEFAULT_REALM_CONFIG);
} else {
  try {
    config = JSON.parse(realmRaw) as Deployment;
  } catch (error) {
    throw Error(
      `Invalid realm configuration at ${env.realmFile}: ${(error as Error).message}`,
    );
  }
}
config.nodes.forEach(expandLocations);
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
      (node.zones.length || node.pocketHost) &&
      (!node.pocketHost ||
        (Number.isInteger(node.pocketHost.capacity) &&
          node.pocketHost.capacity > 0 &&
          node.pocketHost.capacity <= 128 &&
          node.pocketHost.idleSeconds >= 1)) &&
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

const nodeStates = new Map<string, NodeRuntimeState>();
for (const node of config.nodes) {
  nodeStates.set(node.id, {
    id: node.id,
    managed: !node.remoteKeyEnv,
    autoRestart: !node.remoteKeyEnv,
    manualStop: false,
    state: 'offline',
    restartCount: 0,
    logBuffer: [],
    logSeq: 0,
  });
}

const requestBodyLimitBytes = Math.max(
  MIN_REQUEST_BODY_BYTES,
  settings.content.maxUploadBytes + REQUEST_ENVELOPE_BYTES,
);
const { loadServerEngineContent } = await import('../server/engineContent');
const { serverEngineContentIndexPath } = await import('../../../src/resources/engineContentNode');
const engine = await loadServerEngineContent({
  indexFile: process.env.INK_ENGINE_CONTENT
    ? resolve(cwd, process.env.INK_ENGINE_CONTENT)
    : serverEngineContentIndexPath(env.installDir),
  development: source,
});
const realm = new Realm(config, {
  engineResources: engine.index.catalog.resources,
  dataDir: env.dataDir,
  worldsDir: env.worldsDir,
  assetsDir: env.assetsDir,
  contentDir: env.contentDir,
  settings: settings.gateway,
  content: settings.content,
  logger: log,
  callNode,
  nodeKey: (key) => keys.get(key),
});
await realm.initialize();
const adminCtx: AdminContext = {
  realm,
  config,
  settings,
  settingsPath: env.settingsPath,
  realmFile: env.realmFile,
  log,
  keys,
  nodeStates,
  callNode: (nodeId, action) => {
    const node = realm.nodes.get(nodeId);
    if (!node?.data.ready) return Promise.resolve({ ok: false, error: 'Node offline', diagnostics: [] });
    return callNode(node, action);
  },
  startManagedNode: (nodeId) => {
    const entry = [...keys.entries()].find(([, n]) => n.id === nodeId);
    if (!entry) return;
    const [key, node] = entry;
    const rt = nodeStates.get(nodeId);
    if (rt) rt.manualStop = false;
    if (children.has(nodeId) || realm.nodes.has(nodeId)) return;
    launch(node, key, 0);
  },
  stopManagedNode: async (nodeId, manual) => {
    const rt = nodeStates.get(nodeId);
    if (rt) {
      rt.manualStop = manual;
      rt.state = 'stopping';
    }
    const link = realm.nodes.get(nodeId);
    if (link) link.send(JSON.stringify({ stop: true }));
    const child = children.get(nodeId);
    const deadline = Date.now() + settings.gateway.shutdownTimeoutMs;
    while ((children.has(nodeId) || realm.nodes.has(nodeId)) && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    if (child && children.has(nodeId)) child.kill();
    if (rt) rt.state = 'offline';
  },
  restartManagedNode: async (nodeId) => {
    await adminCtx.stopManagedNode(nodeId, true);
    adminCtx.startManagedNode(nodeId);
  },
  shutdownGateway: () => void shutdown(),
  persistRealm: () => saveRealmFile(env.realmFile, config),
  persistSettings: () => saveSettingsFile(env.settingsPath, settings),
  broadcastLog: broadcastAdminLog,
  reply,
  httpRequestLimitBytes: requestBodyLimitBytes,
};
const attempts = new Map<string, number>();
let hashing = 0,
  stopping = false;
const http = Bun.serve<NodeLink['data'] | AdminSocketData>({
  hostname: config.host,
  port: config.port,
  // Startup request limit matches the configured upload limit plus envelope.
  // Lowering maxUploadBytes at runtime is effective immediately; raising above
  // this ceiling requires a restart (reported by the admin settings API).
  maxRequestBodySize: requestBodyLimitBytes,
  async fetch(req, s) {
    const reqUrl = new URL(req.url);
    const path = reqUrl.pathname;
    if (path === '/admin/stream') {
      const tokenStr = reqUrl.searchParams.get('token') ?? bearer(req) ?? '';
      try {
        const auth = realm.authenticated(tokenStr);
        if (!can(auth.access, 'admin.console.read')) return reply({ error: 'Access denied' }, 403);
        const target = reqUrl.searchParams.get('target') ?? '*';
        const minLevel = (reqUrl.searchParams.get('level') ?? 'info') as LogLevel;
        if (
          s.upgrade(req, {
            data: {
              mode: 'admin',
              account: auth.account,
              target,
              minLevel: minLevel in LEVEL_RANK ? minLevel : 'info',
            },
          })
        )
          return;
      } catch {
        return reply({ error: 'Access denied' }, 403);
      }
      return reply({}, 400);
    }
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
    if (path.startsWith('/admin/') && !stopping) {
      const res = await handleAdminRequest(req, reqUrl, adminCtx);
      if (res) return res;
    }
    if (path === '/health')
      return reply(
        {
          realm: config.realm,
          zones: [...realm.zones.keys()].filter((id) => assigned.has(id)),
          version,
        },
        [...assigned].every((id) => realm.zones.has(id)) ? 200 : 503,
      );
    // Keep assigned hosts' final state flush available until the control links drain.
    if (
      (!stopping || (req.method === 'PUT' && path.endsWith('/state'))) &&
      (path === '/node' || path.startsWith('/node/'))
    ) {
      return handleNodeRequest(req, reqUrl, realm, log, settings.content.maxUploadBytes, reply, headers);
    }
    if (!stopping && (path === '/content' || path.startsWith('/content/'))) {
      return handleContentRequest(
        req,
        reqUrl,
        realm,
        bearer(req) ?? '',
        settings.content.maxUploadBytes,
        reply,
        headers,
        log,
      );
    }
    if (!stopping && req.method === 'GET' && path === '/me') {
      try {
        return reply(realm.profile(bearer(req) ?? ''));
      } catch {
        return reply({ error: 'Access denied' }, 403);
      }
    }
    if (!stopping && path === '/character/appearance' && (req.method === 'PUT' || req.method === 'DELETE')) {
      try {
        const token = bearer(req) ?? '';
        const profile = realm.authenticated(token);
        if (req.method === 'DELETE') {
          return reply(realm.clearCharacterAppearance(profile.account, profile.account));
        }
        const body = (await readJsonBody<{
          id?: string;
          representationId?: string;
          revision?: string;
          sha256?: string;
        }>(req, 64 * 1024)) ?? {};
        const id = body.representationId ?? body.id;
        if (typeof id !== 'string' || !id) {
          return reply({ error: 'Missing representation resource id' }, 400);
        }
        return reply(
          realm.assignCharacterAppearance(profile.account, profile.account, {
            id,
            ...(typeof body.revision === 'string' ? { revision: body.revision } : {}),
            ...(typeof body.sha256 === 'string' ? { sha256: body.sha256 } : {}),
          }),
        );
      } catch (error) {
        if (error instanceof GatewayError) {
          return reply(
            { error: error.message, code: error.code, ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}) },
            error.status,
          );
        }
        return reply({ error: 'Appearance assignment failed', code: 'invalid_request' }, 400);
      }
    }
    if (!stopping && req.method === 'GET' && path === '/worlds') {
      try {
        return reply({ realm: config.realm, worlds: realm.listWorlds(bearer(req) ?? '') });
      } catch {
        return reply({ error: 'Access denied' }, 403);
      }
    }
    const findAffectedZones = async (libraryId: string): Promise<{ id: string; state: string }[]> => {
      const affected: { id: string; state: string }[] = [];
      for (const z of realm.configuredZones()) {
        const full = resolve(env.worldsDir, z.file);
        if (!existsSync(full)) continue;
        try {
          const parsed = await decode(new Blob([await Bun.file(full).arrayBuffer()]));
          if (parsed.libraryRefs?.includes(libraryId)) {
            affected.push({ id: z.id, state: z.state });
          }
        } catch {
          // Skip unreadable zone file when computing impact list.
        }
      }
      return affected;
    };
    const locateLibraryFile = async (
      libraryId: string,
    ): Promise<{ filePath: string; id: string } | undefined> => {
      if (!existsSync(env.assetsDir)) return undefined;
      for (const entry of readdirSync(env.assetsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const packDir = join(env.assetsDir, entry.name);
        const manifestPath = join(packDir, 'pack.yaml');
        if (!existsSync(manifestPath)) continue;
        try {
          const manifest = parseYaml(await Bun.file(manifestPath).text()) as {
            resources?: { id: string; file?: string; kind?: string }[];
          };
          const raw = manifest?.resources?.find((r) => r.id === libraryId && r.kind === 'library');
          if (raw?.file) return { filePath: resolve(packDir, raw.file), id: libraryId };
        } catch {
          // Skip unreadable pack manifest.
        }
      }
      return undefined;
    };
    if (!stopping && req.method === 'GET' && path === '/libraries') {
      try {
        const reader = realm.requireLibraryAccess(bearer(req) ?? '', false);
        check(can(reader.access, 'world.scripts.server'), 'Access denied');
        const cols = await discoverAssetDirectory(env.assetsDir, { allowServer: true });
        const libraries: {
          id: string;
          pack: string;
          name?: string;
          affectedZones: { id: string; state: string }[];
        }[] = [];
        for (const col of cols) {
          for (const entry of col.catalog.resources) {
            if (entry.kind !== 'library') continue;
            let name: string | undefined;
            try {
              const parsed = parseLibrary(await (await col.read(entry)).text());
              name = parsed.name;
            } catch {
              // Keep listed even if invalid so operators can inspect/fix it.
            }
            libraries.push({
              id: entry.id,
              pack: col.catalog.id,
              name,
              affectedZones: await findAffectedZones(entry.id),
            });
          }
        }
        return reply({ realm: config.realm, libraries });
      } catch {
        return reply({ error: 'Access denied' }, 403);
      }
    }
    const libMatch = path.match(/^\/libraries\/([^/]+)$/);
    if (!stopping && libMatch) {
      const libraryId = decodeURIComponent(libMatch[1]);
      const loadLibraryAsset = async (id: string): Promise<GameLibrary | undefined> => {
        const cols = await discoverAssetDirectory(env.assetsDir, { allowServer: true });
        for (const col of cols) {
          const entry = col.catalog.resources.find((r) => r.kind === 'library' && r.id === id);
          if (!entry) continue;
          const parsed = parseLibrary(await (await col.read(entry)).text());
          return parsed.id ? parsed : { ...parsed, id };
        }
        return undefined;
      };
      const validateDependentZones = async (
        candidate: GameLibrary,
      ): Promise<{ id: string; state: string }[]> => {
        const affected: { id: string; state: string }[] = [];
        for (const z of realm.configuredZones()) {
          const full = resolve(env.worldsDir, z.file);
          if (!existsSync(full)) continue;
          let zone;
          try {
            zone = await decode(new Blob([await Bun.file(full).arrayBuffer()]));
          } catch {
            continue;
          }
          const refs = zone.libraryRefs ?? [];
          if (!refs.includes(libraryId)) continue;
          const libraries: GameLibrary[] = [];
          for (const ref of refs) {
            if (ref === libraryId) {
              libraries.push(candidate);
              continue;
            }
            const library = await loadLibraryAsset(ref);
            if (!library) {
              throw Error(
                `Unable to validate dependent Zone "${z.id}": referenced library "${ref}" unavailable`,
              );
            }
            libraries.push(library);
          }
          validateLibraryChange(candidate, [{ id: z.id, zone, libraries }]);
          affected.push({ id: z.id, state: z.state });
        }
        return affected;
      };
      if (req.method === 'GET') {
        try {
          const reader = realm.requireLibraryAccess(bearer(req) ?? '', false);
          check(can(reader.access, 'world.scripts.server'), 'Access denied');
          const cols = await discoverAssetDirectory(env.assetsDir, { allowServer: true });
          for (const col of cols) {
            const entry = col.catalog.resources.find((r) => r.kind === 'library' && r.id === libraryId);
            if (!entry) continue;
            const raw = await (await col.read(entry)).text();
            return reply({
              id: libraryId,
              pack: col.catalog.id,
              raw,
              affectedZones: await findAffectedZones(libraryId),
            });
          }
          return reply({ error: 'Library not found' }, 404);
        } catch {
          return reply({ error: 'Access denied' }, 403);
        }
      }
      if (req.method === 'PUT') {
        try {
          const writer = realm.requireLibraryAccess(bearer(req) ?? '', true);
          check(can(writer.access, 'world.scripts.server'), 'Access denied');
          const body = await readJsonBody<{ raw?: string }>(req, 16 * 1024 * 1024);
          if (typeof body?.raw !== 'string' || !body.raw.trim()) {
            return reply({ error: 'Missing library raw content' }, 400);
          }
          const parsed = parseLibrary(body.raw);
          const candidate: GameLibrary = { ...parsed, version: 1, id: libraryId };
          const affectedZones = await validateDependentZones(candidate);
          let target = await locateLibraryFile(libraryId);
          if (!target) {
            if (!/^[a-z][a-z0-9.-]*:[A-Za-z0-9_./-]{1,96}$/.test(libraryId) || libraryId.includes('..')) {
              return reply({ error: 'Invalid library id (expected namespace:path)' }, 400);
            }
            const safeName = libraryId.replace(/[^a-z0-9_-]/gi, '_');
            const dir = join(env.assetsDir, safeName);
            mkdirSync(dir, { recursive: true });
            const packId = libraryId.includes('/') ? libraryId.slice(0, libraryId.lastIndexOf('/')) : libraryId;
            const packYaml = [
              'format: 1',
              `id: ${packId}`,
              'revision: "1"',
              'resources:',
              `  - id: ${libraryId}`,
              '    kind: library',
              '    audience: client',
              '    revision: "1"',
              '    file: library.json',
              '',
            ].join('\n');
            writeFileSync(join(dir, 'pack.yaml'), packYaml, 'utf8');
            target = { filePath: join(dir, 'library.json'), id: libraryId };
          }
          writeFileSync(target.filePath, JSON.stringify(candidate, null, 2), 'utf8');
          const onlineAffected = affectedZones.filter((z) => z.state === 'online').map((z) => z.id);
          return reply({
            ok: true,
            id: libraryId,
            affectedZones,
            warning: onlineAffected.length
              ? `Online zone(s) using this library will keep their active snapshot until reloaded: ${onlineAffected.join(', ')}`
              : undefined,
          });
        } catch (e) {
          const msg = (e as Error).message;
          const denied = msg === 'Access denied' || msg === 'Session expired';
          return reply({ error: msg }, denied ? 403 : 400);
        }
      }
    }
    if (stopping || req.method !== 'POST') return reply({}, 404);
    if (path === '/dimensions') {
      try {
        const body = await readJsonBody<PocketRequest>(req, 64 * 1024);
        return reply(await realm.dimensions(bearer(req) ?? '', body));
      } catch (e) {
        return reply({ error: (e as Error).message }, 400);
      }
    }
    const authorMatch = path.match(/^\/worlds\/([A-Za-z0-9_-]{1,64})\/author$/);
    if (authorMatch) {
      try {
        return reply(await realm.openAuthor(bearer(req) ?? '', authorMatch[1]));
      } catch (e) {
        const msg = (e as Error).message;
        const denied = msg === 'Access denied' || msg === 'Session expired';
        return reply({ error: msg }, denied ? 403 : msg === 'Unknown world' ? 404 : 409);
      }
    }
    const maintMatch = path.match(/^\/worlds\/([A-Za-z0-9_-]{1,64})\/maintenance$/);
    if (maintMatch) {
      try {
        const body = await readJsonBody<MaintenanceRequest>(req, 64 * 1024);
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
        const command = await readJsonBody<AccessRequest>(req, 64 * 1024);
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
        return reply(await realm.connect(bearer(req) ?? ''));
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
      const { name, password } = await readJsonBody<{ name: string; password: string }>(
        req,
        16 * 1024,
      );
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
      if ('mode' in ws.data && ws.data.mode === 'admin') {
        adminStreams.add(ws as ServerWebSocket<AdminSocketData>);
        return;
      }
      const nws = ws as NodeLink;
      if (realm.nodes.has(nws.data.config.id)) {
        nws.close();
        return;
      }
      realm.nodes.set(nws.data.config.id, nws);
      const rt = nodeStates.get(nws.data.config.id);
      if (rt) {
        rt.state = 'starting';
        rt.lastHeartbeat = Date.now();
      }
    },
    async message(ws, raw) {
      if ('mode' in ws.data && ws.data.mode === 'admin') {
        try {
          const msg = JSON.parse(String(raw));
          if (typeof msg.target === 'string') ws.data.target = msg.target;
          if (typeof msg.level === 'string' && msg.level in LEVEL_RANK) {
            ws.data.minLevel = msg.level as LogLevel;
          }
        } catch {
          // Ignore malformed filter update
        }
        return;
      }
      const nws = ws as NodeLink;
      try {
        const msg = JSON.parse(String(raw));
        nws.data.last = Date.now();
        const rt = nodeStates.get(nws.data.config.id);
        if (rt) rt.lastHeartbeat = nws.data.last;
        if (Number.isSafeInteger(msg.replyId)) {
          const pending = pendingCalls.get(msg.replyId);
          if (pending && pending.node === nws) {
            clearTimeout(pending.timer);
            pendingCalls.delete(msg.replyId);
            pending.resolve(
              msg.result ?? {
                ok: false,
                error: msg.error ?? 'Node error',
                diagnostics: msg.diagnostics ?? [],
              },
            );
          }
          return;
        }
        const { id, command } = msg;
        check(Number.isSafeInteger(id));
        if (command?.op === 'nodeMetrics' && rt) {
          rt.metrics = command.metrics;
          rt.state = 'online';
          if (command.metrics?.startedAt) rt.startedAt = command.metrics.startedAt;
          nws.send(JSON.stringify({ id, result: true }));
          return;
        }
        if (command?.op === 'nodeLog' && rt && Array.isArray(command.entries)) {
          for (const e of command.entries as LogRecord[]) {
            const saved: LogRecord = { ...e, seq: ++rt.logSeq };
            rt.logBuffer.push(saved);
            if (rt.logBuffer.length > 1000) rt.logBuffer.splice(0, rt.logBuffer.length - 1000);
            broadcastAdminLog(nws.data.config.id, saved);
          }
          nws.send(JSON.stringify({ id, result: true }));
          return;
        }
        try {
          const result = await realm.dispatch(nws, command);
          if (command?.op === 'ready' && rt) rt.state = 'online';
          nws.send(JSON.stringify({ id, result }));
        } catch (err) {
          nws.send(JSON.stringify({ id, error: (err as Error).message || 'Request denied' }));
        }
      } catch {
        nws.close(1008);
      }
    },
    close(ws) {
      if ('mode' in ws.data && ws.data.mode === 'admin') {
        adminStreams.delete(ws as ServerWebSocket<AdminSocketData>);
        return;
      }
      const nws = ws as NodeLink;
      const rt = nodeStates.get(nws.data.config.id);
      if (rt) rt.state = 'offline';
      for (const [callId, pending] of pendingCalls) {
        if (pending.node === nws) {
          clearTimeout(pending.timer);
          pendingCalls.delete(callId);
          pending.resolve({ ok: false, error: 'Node disconnected', diagnostics: [] });
        }
      }
      realm.drop(nws);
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
  const rt = nodeStates.get(node.id);
  if (rt) {
    rt.state = 'starting';
    rt.startedAt = Date.now();
    if (failures > 0) rt.restartCount++;
  }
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
    if (
      !realm.nodes.get(node.id)?.data.ready &&
      Date.now() - started > settings.gateway.nodeStartTimeoutMs
    )
      child.kill();
  }, 5000);
  void child.exited.then((code) => {
    clearInterval(watchdog);
    children.delete(node.id);
    const curRt = nodeStates.get(node.id);
    if (curRt) {
      curRt.state = 'offline';
      if (code && code !== 0) curRt.lastError = `Exited with code ${code}`;
    }
    if (stopping || curRt?.manualStop || curRt?.autoRestart === false) return;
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

const CONSOLE_ACCESS: Access = {
  roles: ['admin'],
  permissions: { '*': true },
  effective: { permissions: { '*': true } },
};
let stdinBuffer = '';
let stdinQueue: Promise<void> = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('error', () => {});
process.stdin.on('data', (chunk: string | Buffer) => {
  stdinBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  const lines = stdinBuffer.split(/\r?\n/);
  stdinBuffer = lines.pop() ?? '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    stdinQueue = stdinQueue.then(async () => {
      if (stopping) return;
      const res = await runGatewayConsole(adminCtx, '@console', CONSOLE_ACCESS, line);
      if (res.ok) {
        if (res.output) console.log(res.output);
      } else {
        console.error(`[console] ${res.error || 'Command failed'}`);
      }
      const cmdName = line.split(/\s+/)[0]?.toLowerCase() ?? line;
      realm.audit('@console', 'console', 'gateway', cmdName, undefined, res.ok ? 'ok' : 'error', {
        command: redactConsoleCommand(line).slice(0, 200),
      });
    });
  }
});
if (process.env.INK_PARENT_PIPE === '1') {
  process.stdin.once('end', shutdown);
}
process.stdin.resume();
log.info('Console ready — type "help" for commands (e.g. "op <account>", "access add <account> admin", "stop")');
