import { Database } from 'bun:sqlite';
import type { ZoneConfig } from '@inkforge/shared/deployment';
import { expandLocations } from '@inkforge/shared/deployment';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import {
  makeHeaders,
  bearer,
  makeReply,
  token,
  type AuthorGrant,
  type NodeAction,
  type NodeActionResult,
  type NodeConfig,
  type State,
  type Grant,
  type WorldStatEntry,
} from '@inkforge/shared/deployment';
import { createLogger, resolveServerEnvironment, resolveWorldDataDir } from '@inkforge/shared/settings';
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
import { AuthorRoom, type EditorSocket } from './author';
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
const baseHeaders = makeHeaders(settings.gateway.corsOrigin);
const headers: Record<string, string> = {
  ...baseHeaders,
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, OPTIONS',
};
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
expandLocations(config);
check(/^[A-Za-z0-9_-]{1,64}$/.test(config.id), 'Invalid node ID');
const gatewayUrl = process.env.INK_GATEWAY;
const gatewayKey = process.env.INK_KEY;
check(gatewayUrl && gatewayKey, 'Missing INK_GATEWAY or INK_KEY environment variable');

const sharedAssets = settings.server.autoloadAssets
  ? await discoverAssetDirectory(env.assetsDir, { allowServer: true })
  : [];
if (sharedAssets.length) {
  log.info(
    'Assets',
    config.id,
    sharedAssets.map((c) => `${c.catalog.id}@${c.catalog.revision}`),
  );
}

const maintenanceZones = new Set<string>();
const worlds = new Map<string, World>();
const rooms = new Map<string, AuthorRoom>();
let gatewayRef: ControlLink | undefined;

for (const zone of config.zones) await mount(zone);
const locks = new Map<string, Database>();
async function mount(zone: ZoneConfig) {
  const worldDataDir = zone.space?.pocket
    ? dirname(zone.file)
    : resolveWorldDataDir(env.dataDir, zone.id);
  mkdirSync(worldDataDir, { recursive: true });
  const world = await World.load(zone, {
    runtimeDir: env.runtimeDir,
    worldsDir: env.worldsDir,
    assetsDir: env.assetsDir,
    sharedAssets,
    database: join(worldDataDir, 'properties.sqlite'),
    settings: settings.server,
    logger: log,
    maintenanceZones,
  });
  worlds.set(zone.id, world);
  rooms.set(
    zone.id,
    new AuthorRoom({
      config: zone,
      world,
      worldsDir: env.worldsDir,
      assetsDir: env.assetsDir,
      sharedAssets,
      blobDir: join(worldDataDir, 'blobs'),
      onSaved: (revision, authoredHash) => {
        void gatewayRef
          ?.call({ op: 'worldSaved', zone: zone.id, revision, authoredHash })
          .catch(() => {});
      },
    }),
  );
}

type PlayPeerData = {
  mode: 'play';
  rejoining?: boolean;
  preparing?: boolean;
  access: string;
  player?: Participant;
  busy: boolean;
  closed: boolean;
  since: number;
  budget: number;
  last: number;
};
type AuthorPeerData = {
  mode: 'author';
  zone: string;
  access: string;
  grant?: AuthorGrant;
  since: number;
  room?: AuthorRoom;
  allowance?: { at: number; bytes: number; ops: number };
  busy: boolean;
  closed: boolean;
};
type AnyPeer = ServerWebSocket<PlayPeerData | AuthorPeerData>;
type PlayPeer = ServerWebSocket<PlayPeerData>;

const clients = new Set<PlayPeer>(),
  access = new Map<string, World>(),
  authorAccess = new Map<string, { room: AuthorRoom; grant: AuthorGrant }>();
const leases = new Map<string, PlayPeer>();
let serial = 0,
  stopping = false,
  registered = false;
let loop: ReturnType<typeof setInterval> | undefined;

function evictZonePlayers(zoneId: string, reason: string) {
  const releases: Promise<void>[] = [];
  for (const ws of [...clients]) {
    if (ws.data.player?.world.content.zone.id !== zoneId) continue;
    try {
      ws.send(
        JSON.stringify({ op: 'notice', kind: 'maintenance', state: 'maintenance', message: reason }),
      );
    } catch {
      // Ignore send failure during close
    }
    releases.push(disconnect(ws));
    ws.close(1001, 'Zone in maintenance');
  }
  return Promise.all(releases);
}

const draining = new Map<string, Promise<unknown>>();
async function handleNodeAction(action: NodeAction): Promise<NodeActionResult> {
  switch (action.op) {
    case 'mountPocket': {
      const z = action.config;
      check(
        config.pocketHost &&
          locks.size < config.pocketHost.capacity &&
          !worlds.has(z.id) &&
          !locks.has(z.id) &&
          z.space?.pocket,
        'Host full',
      );
      const lock = new Database(join(dirname(z.file), 'host.sqlite'), { create: true });
      try {
        lock.exec('BEGIN IMMEDIATE');
        locks.set(z.id, lock);
        await mount(z);
        rooms.get(z.id)!.syncLifecycle(action.state, action.revision, action.endsAt, action.reason);
        if (action.state === 'maintenance') maintenanceZones.add(z.id);
        return { ok: true };
      } catch (e) {
        locks.delete(z.id);
        lock.close();
        throw e;
      }
    }
    case 'unmountPocket': {
      const id = action.zone,
        w = worlds.get(id),
        room = rooms.get(id);
      if (
        !locks.has(id) ||
        !w ||
        !room ||
        w.playerCount ||
        room.editorCount ||
        room.busy ||
        room.isDirty ||
        draining.has(id) ||
        [...clients].some((ws) => ws.data.player?.world === w)
      )
        return { ok: false };
      w.close();
      rooms.delete(id);
      worlds.delete(id);
      locks.get(id)!.close();
      locks.delete(id);
      return { ok: true };
    }
    case 'maintenanceList':
      maintenanceZones.clear();
      for (const id of action.zones) maintenanceZones.add(id);
      return { ok: true };

    case 'lifecycleSync': {
      if (action.state === 'maintenance') maintenanceZones.add(action.zone);
      else maintenanceZones.delete(action.zone);
      rooms.get(action.zone)?.syncLifecycle(action.state, action.revision, action.endsAt, action.reason);
      return { ok: true };
    }

    case 'announce': {
      worlds.get(action.zone)?.announce(action.message, action.state, action.remainingSeconds);
      return { ok: true };
    }

    case 'enterMaintenance': {
      maintenanceZones.add(action.zone);
      const pending = evictZonePlayers(action.zone, action.reason);
      draining.set(action.zone, pending);
      try {
        await pending;
      } finally {
        draining.delete(action.zone);
      }
      return { ok: true };
    }

    case 'bringOnline': {
      const room = rooms.get(action.zone);
      if (!room) return { ok: false, error: 'Unknown zone on server', diagnostics: [] };
      await draining.get(action.zone);
      const res = await room.validateAndActivate();
      if (res.ok) maintenanceZones.delete(action.zone);
      return res;
    }

    case 'authorAccess': {
      rooms.get(action.zone)?.updateAccess(action.account, action.permissions, action.access);
      for (const [key, entry] of authorAccess) {
        if (entry.grant.account === action.account && entry.grant.zone === action.zone) {
          if (!action.permissions) authorAccess.delete(key);
          else entry.grant.permissions = action.permissions;
        }
      }
      return { ok: true };
    }
  }
}

const gateway = (gatewayRef = new ControlLink(
  gatewayUrl,
  gatewayKey,
  (lost) => void shutdown(lost),
  ({ lease, access: nextAccess }) => {
    const ws = leases.get(lease),
      p = ws?.data.player;
    if (!ws || !p || p.grant.lease !== lease) return;
    if (!nextAccess) {
      void disconnect(ws);
      ws.close(1008, 'Access revoked');
      return;
    }
    p.grant.access = nextAccess;
    ws.send(JSON.stringify({ op: 'access', capabilities: p.capabilities }));
  },
  handleNodeAction,
  () => {
    const stats: Record<string, WorldStatEntry> = {};
    for (const [id, world] of worlds) {
      const room = rooms.get(id)!;
      stats[id] = {
        players: world.playerCount,
        editors: room.editorCount,
        dirty: room.isDirty,
      };
    }
    void gateway.call({ op: 'worldStats', stats }).catch(() => {});
  },
));

const http = Bun.serve<PlayPeerData | AuthorPeerData>({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: 32 * 1024 * 1024,
  async fetch(req, s) {
    if (req.method === 'OPTIONS') return new Response(null, { headers });
    if (stopping || !registered || !gateway.live) return reply({}, 503);
    const { pathname, searchParams } = new URL(req.url);

    if (pathname === '/play') {
      const now = Date.now();
      if (
        clients.size < settings.server.maxClients &&
        s.upgrade(req, {
          data: {
            mode: 'play',
            access: '',
            busy: false,
            closed: false,
            since: now,
            budget: 80,
            last: now,
          },
        })
      )
        return;
      return reply({}, 400);
    }

    if (pathname === '/author') {
      if (
        s.upgrade(req, {
          data: { mode: 'author', zone: '', access: '', since: Date.now(), busy: false, closed: false },
        })
      )
        return;
      return reply({}, 400);
    }

    if (pathname === '/author/zone') {
      const entry = authorAccess.get(bearer(req) ?? '');
      if (!entry) return reply({}, 403);
      const { bytes, hash } = await entry.room.getAuthoredBytes();
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'X-Inkforge-Hash': hash,
          'Access-Control-Expose-Headers': 'X-Inkforge-Hash',
        },
      });
    }

    if (pathname === '/author/resource') {
      const entry = authorAccess.get(bearer(req) ?? '');
      if (!entry) return reply({}, 403);
      const hash = searchParams.get('sha256') ?? '';
      if (!/^[a-f0-9]{64}$/.test(hash)) return reply({ error: 'Invalid SHA-256 hash' }, 400);
      if (req.method === 'HEAD') {
        return new Response(null, { status: entry.room.hasBlob(hash) ? 200 : 404, headers });
      }
      if (req.method === 'GET') {
        const blob = await entry.room.readBlob(hash);
        if (!blob) return reply({}, 404);
        return new Response(blob, {
          headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        });
      }
      if (req.method === 'PUT') {
        try {
          const bytes = new Uint8Array(await req.arrayBuffer());
          await entry.room.putBlob(hash, bytes, entry.grant);
          return reply({ ok: true, sha256: hash });
        } catch (err) {
          return reply({ error: (err as Error).message }, 400);
        }
      }
      return reply({}, 405);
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
    // Shared WS limit accommodates authoring deltas; gameplay frames enforce maxPacket below.
    maxPayloadLength: 4 * 1024 * 1024,
    backpressureLimit: settings.server.backpressureLimitBytes,
    closeOnBackpressureLimit: true,
    idleTimeout: 60,
    sendPings: true,
    open(ws: AnyPeer) {
      if (ws.data.mode === 'play') clients.add(ws as PlayPeer);
    },
    message(ws: AnyPeer, raw) {
      if (ws.data.mode === 'author') {
        const d = ws.data;
        if (typeof raw !== 'string') {
          ws.close(1008, 'Expected JSON authoring message');
          return;
        }
        if (!d.room) {
          if (d.busy) return;
          d.busy = true;
          void admitAuthor(ws as ServerWebSocket<AuthorPeerData>, raw);
          return;
        }
        if (d.grant?.space?.pocket) {
          const now = performance.now(),
            limit = (d.allowance ??= { at: now, bytes: 2 ** 20, ops: 30 });
          limit.ops = Math.min(30, limit.ops + (now - limit.at) * 0.012) - 1;
          limit.bytes = Math.min(2 ** 20, limit.bytes + (now - limit.at) * 128) - Buffer.byteLength(raw);
          limit.at = now;
          if (limit.ops < 0 || limit.bytes < 0) {
            ws.close(1008, 'Authoring rate exceeded');
            return;
          }
        }
        void d.room.message(ws as EditorSocket, raw);
        return;
      }

      const pws = ws as PlayPeer;
      const d = pws.data;
      try {
        check(!stopping && gateway.live && !d.closed);
        const byteLen = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength;
        check(byteLen <= maxPacket);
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
          void admit(pws, hello.ticket);
          return;
        }
        check(typeof raw !== 'string');
        const packet = new Reader(raw);
        if (!p.ready && packet.op !== Op.Ready && d.rejoining) return;
        // Full private sheets cost more than movement. Share the existing per-peer budget.
        if (packet.op === Op.Character) {
          d.budget -= 4;
          check(d.budget >= 0);
        }
        p.world.receive(p, packet);
      } catch {
        pws.close(1008, 'Invalid gameplay message');
      }
    },
    close(ws: AnyPeer) {
      if (ws.data.mode === 'author') {
        ws.data.closed = true;
        if (ws.data.access) authorAccess.delete(ws.data.access);
        ws.data.room?.leave(ws as EditorSocket);
        return;
      }
      void disconnect(ws as PlayPeer);
    },
  },
});
await gateway.ready([...worlds.keys()], config.pocketHost?.capacity);
registered = true;
log.info('Serving', config.id, http.url.href);
log.debug('Server paths', {
  settings: env.settingsPath,
  worlds: env.worldsDir,
  assets: env.assetsDir,
  data: env.dataDir,
  runtime: env.runtimeDir,
});

async function admitAuthor(ws: ServerWebSocket<AuthorPeerData>, raw: string) {
  const d = ws.data;
  try {
    const hello = JSON.parse(raw);
    check(hello.version === version && typeof hello.ticket === 'string');
    const grant = (await gateway.call({ op: 'claimAuthor', ticket: hello.ticket })) as AuthorGrant;
    const room = rooms.get(grant.zone);
    if (d.closed || stopping || !room) {
      ws.close(1008, 'Authoring room unavailable');
      return;
    }
    d.zone = grant.zone;
    d.grant = grant;
    d.room = room;
    d.access = token();
    d.busy = false;
    authorAccess.set(d.access, { room, grant });
    await room.join(ws as EditorSocket);
  } catch {
    ws.close(1008, 'Authoring admission denied');
  }
}

async function admit(ws: PlayPeer, ticket: string) {
  const d = ws.data;
  d.busy = true;
  try {
    const grant = (await gateway.call({ op: 'claim', ticket })) as Grant;
    const world = worlds.get(grant.state.zone)!;
    if (d.closed || stopping || !world || maintenanceZones.has(grant.state.zone)) {
      await gateway.call({ op: 'release', lease: grant.lease, state: grant.state });
      if (!d.closed) ws.close(1001, 'World is currently in maintenance');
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
      (ctrl) => {
        if (!d.closed && ws.readyState === 1) ws.send(ctrl);
      },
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

async function transfer(ws: PlayPeer, destination: State) {
  const d = ws.data,
    p = d.player;
  if (!p || d.busy || d.closed || !p.ready || d.preparing) return;
  d.preparing = true;
  try {
    await gateway.call({ op: 'prepareTravel', zone: destination.zone, lease: p.grant.lease });
  } catch (e) {
    if (!d.closed)
      ws.send(JSON.stringify({ op: 'notice', kind: 'travel', message: (e as Error).message }));
    return;
  } finally {
    d.preparing = false;
  }
  if (d.closed || d.player !== p || !p.ready) return;
  d.busy = true;
  const playerData = p.world.detach(p);
  try {
    const route = (await gateway.call({
      op: 'transfer',
      lease: p.grant.lease,
      state: p.state,
      destination,
      playerData,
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

async function disconnect(ws: PlayPeer) {
  const d = ws.data;
  if (d.closed) return;
  clients.delete(ws);
  d.closed = true;
  access.delete(d.access);
  const p = d.player;
  if (!p) return;
  leases.delete(p.grant.lease);
  const playerData = p.world.detach(p);
  try {
    await gateway.call({ op: 'release', lease: p.grant.lease, state: p.state, playerData });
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
        .call({
          op: 'save',
          lease: p.grant.lease,
          state: p.state,
          playerData: p.world.exportRealmPlayerData(p.grant.account),
        })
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
  for (const lock of locks.values()) lock.close();
  gateway.close();
  process.exit(lost ? 1 : 0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
