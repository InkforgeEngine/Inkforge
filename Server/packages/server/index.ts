import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import {
  makeHeaders,
  bearer,
  makeReply,
  token,
  type NodeConfig,
  type State,
  type Grant,
} from '@inkforge/shared/deployment';
import {
  createLogger,
  resolveServerEnvironment,
  resolveWorldDataDir,
} from '@inkforge/shared/settings';
import {
  check,
  maxPacket,
  Op,
  Reader,
  step,
  version,
  type Route,
  type Welcome,
} from '@inkforge/shared/protocol';
import { reference } from '../../../src/resources/catalog';
import { discoverAssetDirectory } from '../../../src/resources/directory';
import { ControlLink } from './control';
import { Participant, World } from './world';

const source = import.meta.path.endsWith('.ts') && !import.meta.path.includes('$bunfs');
const cwd = process.cwd();
const installDir = source ? resolve(import.meta.dir, '../../build') : dirname(process.execPath);
const env = resolveServerEnvironment({
  argv: process.argv.slice(2),
  cwd,
  installDir,
  env: process.env,
  mode: 'server',
});

if (env.help) {
  console.log(`Inkforge Game Server

Usage:
  server [--settings <server.yaml>] [--node <node.json>]
  server [node.json]

Environment variables:
  INK_GATEWAY   Gateway origin URL (required)
  INK_KEY       Shared node secret matching gateway remoteKeyEnv (required)
  INK_SETTINGS  Optional path to server.yaml
  INK_NODE      Optional inline JSON node configuration (used by gateway children)`);
  process.exit(0);
}

const { settings } = env;
const log = createLogger(settings.logging.level);
const headers = makeHeaders(settings.gateway.corsOrigin);
const reply = makeReply(settings.gateway.corsOrigin);

let config: NodeConfig;
if (process.env.INK_NODE) {
  config = JSON.parse(process.env.INK_NODE);
} else {
  if (!existsSync(env.nodeFile)) {
    throw Error(`Node configuration not found: ${env.nodeFile}`);
  }
  config = await Bun.file(env.nodeFile).json();
}
check(/^[A-Za-z0-9_-]{1,64}$/.test(config.id), 'Invalid node ID');
const gatewayUrl = process.env.INK_GATEWAY;
const gatewayKey = process.env.INK_KEY;
check(gatewayUrl && gatewayKey, 'Missing INK_GATEWAY or INK_KEY environment variable');

const sharedAssets = settings.server.autoloadAssets ? await discoverAssetDirectory(env.assetsDir) : [];
if (sharedAssets.length) {
  log.info(
    'Assets',
    config.id,
    sharedAssets.map((c) => `${c.catalog.id}@${c.catalog.revision}`),
  );
}

const worlds = new Map<string, World>();
for (const zone of config.zones) {
  const worldDataDir = resolveWorldDataDir(env.dataDir, zone.id);
  mkdirSync(worldDataDir, { recursive: true });
  worlds.set(
    zone.id,
    await World.load(zone, {
      runtimeDir: env.runtimeDir,
      worldsDir: env.worldsDir,
      assetsDir: env.assetsDir,
      sharedAssets,
      database: join(worldDataDir, 'properties.sqlite'),
      settings: settings.server,
      logger: log,
    }),
  );
}

type Peer = ServerWebSocket<{
  rejoining?: boolean;
  access: string;
  player?: Participant;
  busy: boolean;
  closed: boolean;
  since: number;
  budget: number;
  last: number;
}>;
const clients = new Set<Peer>(),
  access = new Map<string, World>();
const leases = new Map<string, Peer>();
let serial = 0,
  stopping = false,
  registered = false;
let loop: ReturnType<typeof setInterval> | undefined;
const gateway = new ControlLink(
  gatewayUrl,
  gatewayKey,
  (lost) => void shutdown(lost),
  ({ lease, access }) => {
    const ws = leases.get(lease),
      p = ws?.data.player;
    if (!ws || !p || p.grant.lease !== lease) return;
    if (!access) {
      void disconnect(ws);
      ws.close(1008, 'Access revoked');
      return;
    }
    p.grant.access = access;
    ws.send(JSON.stringify({ op: 'access', capabilities: p.capabilities }));
  },
);
const http = Bun.serve<Peer['data']>({
  hostname: config.host,
  port: config.port,
  fetch(req, s) {
    if (req.method === 'OPTIONS') return new Response(null, { headers });
    if (stopping || !registered || !gateway.live) return reply({}, 503);
    const { pathname, searchParams } = new URL(req.url);
    if (pathname === '/play') {
      const now = Date.now();
      if (
        clients.size < settings.server.maxClients &&
        s.upgrade(req, {
          data: { access: '', busy: false, closed: false, since: now, budget: 80, last: now },
        })
      )
        return;
      return reply({}, 400);
    }
    const world = access.get(bearer(req) ?? '');
    if (!world) return reply({}, 403);
    const key = searchParams.get('id') ?? '';
    if (pathname === '/catalog') {
      const catalog = world.content.catalogs.get(key);
      if (catalog) return reply(catalog);
    }
    if (pathname === '/resource') {
      const read = world.content.downloads.get(key);
      if (read) return read().then((blob) => new Response(blob, { headers }));
    }
    return reply({}, 404);
  },
  websocket: {
    maxPayloadLength: maxPacket,
    backpressureLimit: settings.server.backpressureLimitBytes,
    closeOnBackpressureLimit: true,
    idleTimeout: 60,
    sendPings: true,
    open(ws) {
      clients.add(ws);
    },
    message(ws, raw) {
      const d = ws.data;
      try {
        check(!stopping && gateway.live && !d.closed);
        const now = Date.now();
        d.budget = Math.min(80, d.budget + (now - d.last) * 0.045) - 1;
        d.last = now;
        check(d.budget >= 0);
        if (d.busy) return;
        const p = d.player;
        if (!p) {
          check(typeof raw === 'string' && raw.length <= 256);
          const hello = JSON.parse(raw);
          check(hello.version === version && typeof hello.ticket === 'string');
          void admit(ws, hello.ticket);
          return;
        }
        check(typeof raw !== 'string');
        const packet = new Reader(raw);
        if (!p.ready && packet.op !== Op.Ready && d.rejoining) return;
        p.world.receive(p, packet);
      } catch {
        ws.close(1008, 'Invalid gameplay message');
      }
    },
    close(ws) {
      void disconnect(ws);
    },
  },
});
await gateway.ready([...worlds.keys()]);
registered = true;
log.info('Serving', config.id, http.url.href);
log.debug('Server paths', {
  settings: env.settingsPath,
  worlds: env.worldsDir,
  assets: env.assetsDir,
  data: env.dataDir,
  runtime: env.runtimeDir,
});
async function admit(ws: Peer, ticket: string) {
  const d = ws.data;
  d.busy = true;
  try {
    const grant = (await gateway.call({ op: 'claim', ticket })) as Grant;
    const world = worlds.get(grant.state.zone)!;
    if (d.closed || stopping || !world) {
      await gateway.call({ op: 'release', lease: grant.lease, state: grant.state });
      return;
    }
    const p = (d.player = new Participant(
      grant,
      world,
      ++serial,
      (packet) => {
        if (!d.closed && !d.busy && ws.sendBinary(packet) === 0) ws.close(1013);
      },
      (dest) => void transfer(ws, dest),
    ));
    d.since = Date.now();
    leases.set(grant.lease, ws);
    d.access = token();
    access.set(d.access, world);
    const { zone, catalogs, root } = world.content;
    const welcome: Welcome = {
      op: 'zone',
      version,
      player: p.avatar.id,
      spawn: p.state.point!,
      zone: zone.id,
      access: d.access,
      root,
      catalogs: Array.from(catalogs.values(), reference),
      exits: world.content.publicExits,
      capabilities: p.capabilities,
    };
    d.busy = false;
    ws.send(JSON.stringify(welcome));
  } catch {
    ws.close(1008, 'Admission denied');
  }
}
async function transfer(ws: Peer, destination: State) {
  const d = ws.data,
    p = d.player;
  if (!p || d.busy || d.closed || !p.ready) return;
  d.busy = true;
  // Stop queued movement and triggers before handing ownership to the gateway.
  p.world.detach(p);
  try {
    const route = (await gateway.call({
      op: 'transfer',
      lease: p.grant.lease,
      state: p.state,
      destination,
    })) as Route;
    d.player = undefined;
    leases.delete(p.grant.lease);
    access.delete(d.access);
    if (d.closed) return;
    if (worlds.has(route.zone)) {
      d.rejoining = true;
      await admit(ws, route.ticket);
    } else {
      ws.send(JSON.stringify({ op: 'redirect', route }));
      ws.close(1000, 'Transfer');
    }
  } catch {
    d.busy = false;
    if (!d.closed) {
      ws.send(JSON.stringify({ op: 'error', reason: 'Destination unavailable' }));
      ws.close(1012);
    }
  }
}
async function disconnect(ws: Peer) {
  const d = ws.data;
  if (d.closed) return;
  clients.delete(ws);
  d.closed = true;
  access.delete(d.access);
  const p = d.player;
  if (!p) return;
  leases.delete(p.grant.lease);
  p.world.detach(p);
  try {
    await gateway.call({ op: 'release', lease: p.grant.lease, state: p.state });
  } catch {
    if (!d.busy) log.warn('Final save unconfirmed', p.avatar.id);
  }
}
let lastSave = performance.now();
loop = setInterval(() => {
  if (!gateway.live) {
    void shutdown(true);
    return;
  }
  const now = performance.now(),
    save = now - lastSave >= settings.server.saveIntervalMs;
  if (save) lastSave = now;
  for (const w of worlds.values()) w.tick();
  for (const ws of clients) {
    const d = ws.data,
      p = d.player;
    if (!p?.ready) {
      if (Date.now() - d.since > (p ? settings.server.joinTimeoutMs : 8000))
        ws.close(1008, 'Join timed out');
    } else if (save && !d.busy) {
      void gateway
        .call({ op: 'save', lease: p.grant.lease, state: p.state })
        .catch(() => ws.close(1011, 'Save failed'));
    }
  }
}, step * 1000);
async function shutdown(lost = false) {
  if (stopping) return;
  stopping = true;
  clearInterval(loop);
  await Promise.all([...clients].map(disconnect));
  await http.stop(true);
  for (const w of worlds.values()) w.close();
  gateway.close();
  process.exit(lost ? 1 : 0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
