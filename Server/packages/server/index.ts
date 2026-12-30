import type { ZoneConfig } from '@inkforge/shared/deployment';
import { expandLocations } from '@inkforge/shared/deployment';
import { existsSync, mkdirSync } from 'node:fs';
import { serverEngineContentIndexPath } from '../../../src/resources/engineContentNode';
import { loadServerEngineContent } from './engineContent';
import { matches, type Ref } from '../../../src/resources/catalog';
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
import { createLogger, resolveServerEnvironment, resolveWorldDataDir, type LogLevel, type LogRecord } from '@inkforge/shared/settings';
import type { NodeRuntimeMetrics } from '@inkforge/shared/admin';
import {
  check,
  maxPacket,
  Op,
  player,
  Reader,
  step,
  version,
  type Route,
  type Welcome,
} from '@inkforge/shared/protocol';
import { can } from '@inkforge/shared/permissions';
import { AuthorRoom, type EditorSocket } from './author';
import { ControlLink } from './control';
import { HostedAiDiagnosticsManager } from './aiDiagnostics';
import { GatewayNodeClient } from './gatewayContent';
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
const startedAt = Date.now();
let tickCount = 0;
let tickSumMs = 0;
let tickMaxMs = 0;
const pendingLogs: LogRecord[] = [];
let gatewayRef: ControlLink | undefined;
let registered = false;
/**
 * Worlds mount before the control link exists. Mount-time appearance
 * registrations wait on this gate, then resolve to whether startup reached
 * readiness; shutdown/failure resolves false so waiting registrations settle.
 */
const gatewayReady = Promise.withResolvers<boolean>();
let log = createLogger(settings.logging.level, {
  source: 'node',
  bufferSize: 1000,
  onEntry: (entry) => {
    if (pendingLogs.length < 500) pendingLogs.push(entry);
  },
});

const logFlusher = setInterval(() => {
  if (!gatewayRef || !registered || !gatewayRef.live || !pendingLogs.length) return;
  const batch = pendingLogs.splice(0, 50);
  void gatewayRef.call({ op: 'nodeLog', entries: batch }).catch(() => {});
}, 250);
const baseHeaders = makeHeaders(settings.gateway.corsOrigin);
const headers: Record<string, string> = {
  ...baseHeaders,
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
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
const zoneIds = new Set<string>();
for (const zone of config.zones) {
  check(!zoneIds.has(zone.id), `Duplicate zone id: ${zone.id}`);
  zoneIds.add(zone.id);
}
log = createLogger(settings.logging.level, {
  source: `node:${config.id}`,
  bufferSize: 1000,
  onEntry: (entry) => {
    if (pendingLogs.length < 500) pendingLogs.push(entry);
  },
});
const gatewayUrl = process.env.INK_GATEWAY;
const gatewayKey = process.env.INK_KEY;
check(gatewayUrl && gatewayKey, 'Missing INK_GATEWAY or INK_KEY environment variable');
const nodeContent = new GatewayNodeClient(gatewayUrl, gatewayKey, config.id, env.dataDir, {
  timeoutMs: Math.max(15000, settings.gateway.nodeStartTimeoutMs),
});
const maintenanceZones = new Set<string>();
const worlds = new Map<string, World>();
const rooms = new Map<string, AuthorRoom>();
const aiDiagnostics = new HostedAiDiagnosticsManager({ serverNode: config.id });
const engineContentIndexPath = process.env.INK_ENGINE_CONTENT
  ? resolve(cwd, process.env.INK_ENGINE_CONTENT)
  : serverEngineContentIndexPath(env.installDir);
const engineContent = await loadServerEngineContent({
  indexFile: engineContentIndexPath,
  development: source,
  onFallback: (message) => log.warn(message),
});
log.info(
  'Engine content',
  engineContent.ref.revision.slice(0, 12),
  `${engineContent.index.catalog.resources.length} resources`,
);

const mountedPockets = new Set<string>();
async function mount(zone: ZoneConfig, mode: 'current' | 'published' = 'current') {
  const worldDataDir = resolveWorldDataDir(env.dataDir, zone.id);
  mkdirSync(worldDataDir, { recursive: true });
  const started = performance.now();
  const gatewayWorld = await nodeContent.loadWorld(zone.id, mode);
  const world = await World.load(zone, {
    runtimeDir: env.runtimeDir,
    worldsDir: env.worldsDir,
    assetsDir: env.assetsDir,
    database: join(worldDataDir, 'properties.sqlite'),
    settings: settings.server,
    logger: log,
    maintenanceZones,
    engineContent,
    document: gatewayWorld.bytes,
    manifest: gatewayWorld.bundle.manifest,
    nodeContent,
    onAiDiagnosticRequest: (p, event, data) =>
      aiDiagnostics.handleRequest(p, event, data, worlds.values()),
    onWorldUnloaded: (zoneId, w) => aiDiagnostics.onZoneUnloaded(zoneId, w),
    appearanceRegistrar: async (input) => {
      if (!(await gatewayReady.promise)) throw Error('Gateway startup failed');
      const link = gatewayRef;
      if (!link?.live) throw Error('Gateway control link unavailable');
      const result = await link.call({ op: 'registerEntityAppearance', ...input });
      if (
        !result ||
        typeof result !== 'object' ||
        !('appearanceId' in result) ||
        typeof result.appearanceId !== 'string'
      ) {
        throw Error('Gateway did not register the entity appearance');
      }
      return { appearanceId: result.appearanceId };
    },
  });
  log.info(
    'Environment',
    zone.id,
    gatewayWorld.bundle.revision.slice(0, 12),
    `${gatewayWorld.bundle.manifest.server.length} server / ${gatewayWorld.bundle.manifest.client.length} client resources`,
    `${Math.round(performance.now() - started)} ms`,
    `cache ${nodeContent.cacheStats().memoryEntries} memory, ${nodeContent.cacheStats().diskCacheHits} disk hits`,
  );
  let authoredWorld = gatewayWorld;
  const published = await nodeContent.loadWorldBundle(zone.id, 'published');
  if (published.revision !== gatewayWorld.bundle.revision) {
    authoredWorld = await nodeContent.loadWorld(zone.id, 'published');
  }
  worlds.set(zone.id, world);
  rooms.set(
    zone.id,
    new AuthorRoom({
      config: zone,
      sharedAssets: [],
      world,
      worldsDir: env.worldsDir,
      assetsDir: env.assetsDir,
      engineContent,
      blobDir: join(worldDataDir, 'blobs'),
      log: (message) => log.warn(message),
      gateway: {
        node: nodeContent,
        worldId: zone.id,
        initialDocument: authoredWorld.bytes,
        initialRevision: authoredWorld.bundle.revision,
      },
      onSaved: (revision, authoredHash) => {
        void gatewayRef
          ?.call({ op: 'worldSaved', zone: zone.id, revision, authoredHash })
          .catch(() => {});
      },
      onDraftReset: () => {
        if (zone.space?.pocket && gatewayRef)
          return gatewayRef
            .call({ op: 'draftReset', zone: zone.id })
            .then(() => undefined, () => undefined);
      },
    }),
  );
}
for (const zone of config.zones) await mount(zone);

type PlayPeerData = {
  mode: 'play';
  rejoining?: boolean;
  preparing?: boolean;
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
  authorAccess = new Map<string, { room: AuthorRoom; grant: AuthorGrant }>();
const leases = new Map<string, PlayPeer>();
const playerConnectedAt = new Map<string, number>();
let serial = 0,
  stopping = false;
let loop: ReturnType<typeof setInterval> | undefined;
let checkpoints: ReturnType<typeof setInterval> | undefined;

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
          mountedPockets.size < config.pocketHost.capacity &&
          !worlds.has(z.id) &&
          !mountedPockets.has(z.id) &&
          z.space?.pocket,
        'Host full',
      );
      mountedPockets.add(z.id);
      try {
        await mount(z);
        rooms.get(z.id)!.syncLifecycle(action.state, action.revision, action.endsAt, action.reason);
        if (action.state === 'maintenance') maintenanceZones.add(z.id);
        return { ok: true };
      } catch (e) {
        mountedPockets.delete(z.id);
        throw e;
      }
    }
    case 'unmountPocket': {
      const id = action.zone,
        w = worlds.get(id),
        room = rooms.get(id);
      if (
        !mountedPockets.has(id) ||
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
      await w.finalize();
      if (w.playerCount || room.editorCount || room.busy || room.isDirty) return { ok: false };
      aiDiagnostics.onZoneUnloaded(id, w);
      w.close();
      rooms.delete(id);
      worlds.delete(id);
      mountedPockets.delete(id);
      return { ok: true };
    }
    case 'syncPocketHost': {
      if (action.pocketHost) {
        config.pocketHost = {
          capacity: action.pocketHost.capacity,
          idleSeconds: action.pocketHost.idleSeconds,
        };
        log.info('Updated pocketHost policy', config.id, config.pocketHost);
      } else {
        delete config.pocketHost;
        log.info('Disabled pocketHost policy', config.id);
      }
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
      return {
        ...res,
        ...(res.environmentRevision ? { environmentRevision: res.environmentRevision } : {}),
      };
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

    case 'adminPlayers': {
      const players = [];
      for (const w of worlds.values()) {
        players.push(...w.playerSnapshots(config.id, playerConnectedAt));
      }
      return { ok: true, data: players };
    }

    case 'adminKick': {
      const ws = [...clients].find((c) => c.data.player?.grant.account === action.account);
      if (!ws) return { ok: false, error: 'Player not found on node' };
      try {
        ws.send(JSON.stringify({ op: 'notice', kind: 'kick', message: action.reason || 'Kicked by administrator' }));
      } catch {
        // Ignore send failure while closing
      }
      await disconnect(ws);
      ws.close(1008, action.reason || 'Kicked by administrator');
      log.info('Admin kick', action.account, action.reason || '');
      return { ok: true };
    }

    case 'adminKill': {
      const w = [...worlds.values()].find((world) => world.hasPlayer(action.account));
      if (!w) return { ok: false, error: 'Player not found on node' };
      const killed = w.killPlayer(action.account, action.actor, action.reason);
      if (!killed) return { ok: false, error: 'Failed to kill player via Vitals lifecycle' };
      log.info('Admin kill', action.actor, '->', action.account);
      return { ok: true };
    }

    case 'adminMessage': {
      if (action.account) {
        const w = [...worlds.values()].find((world) => world.hasPlayer(action.account!));
        if (!w) return { ok: false, error: 'Player not found on node' };
        const sent = w.sendAdminMessage(action.account, action.text, action.sender, action.channel ?? 'whisper');
        return { ok: sent, ...(sent ? {} : { error: 'Failed to deliver message' }) };
      }
      for (const w of worlds.values()) {
        w.sendAdminMessage(undefined, action.text, action.sender, action.channel ?? 'system');
      }
      return { ok: true };
    }

    case 'adminTeleport': {
      const ws = [...clients].find((c) => c.data.player?.grant.account === action.account);
      const p = ws?.data.player;
      if (!ws || !p) return { ok: false, error: 'Player not found on node' };
      if (p.world.content.zone.id === action.destination.zone) {
        const ok = p.world.teleportPlayerLocal(action.account, action.destination);
        return ok ? { ok: true } : { ok: false, error: 'Destination spawn unavailable' };
      }
      const transferred = await transfer(ws, action.destination, true);
      return transferred ? { ok: true } : { ok: false, error: 'Destination unavailable' };
    }

    case 'adminLogs': {
      return { ok: true, data: log.getLogs(action.sinceSeq ?? 0, action.limit ?? 200, action.level) };
    }

    case 'adminMetrics': {
      return { ok: true, data: collectMetrics() };
    }

    case 'adminSettings': {
      const { logLevel, ...serverPatch } = action.patch;
      if (logLevel && ['debug', 'info', 'warn', 'error'].includes(logLevel)) {
        log.setLevel(logLevel);
        settings.logging.level = logLevel;
      }
      const nextPatch: Partial<typeof settings.server> = {};
      if (typeof serverPatch.maxClients === 'number' && serverPatch.maxClients >= 1 && serverPatch.maxClients <= 16384) {
        nextPatch.maxClients = Math.floor(serverPatch.maxClients);
      }
      if (typeof serverPatch.saveIntervalMs === 'number' && serverPatch.saveIntervalMs >= 1000 && serverPatch.saveIntervalMs <= 300000) {
        nextPatch.saveIntervalMs = Math.floor(serverPatch.saveIntervalMs);
      }
      if (typeof serverPatch.joinTimeoutMs === 'number' && serverPatch.joinTimeoutMs >= 5000 && serverPatch.joinTimeoutMs <= 600000) {
        nextPatch.joinTimeoutMs = Math.floor(serverPatch.joinTimeoutMs);
      }
      if (typeof serverPatch.visibilityRadius === 'number' && serverPatch.visibilityRadius >= 16 && serverPatch.visibilityRadius <= 1024) {
        nextPatch.visibilityRadius = Math.floor(serverPatch.visibilityRadius);
      }
      if (typeof serverPatch.luaTimeoutMs === 'number' && serverPatch.luaTimeoutMs >= 10 && serverPatch.luaTimeoutMs <= 5000) {
        nextPatch.luaTimeoutMs = Math.floor(serverPatch.luaTimeoutMs);
      }
      Object.assign(settings.server, nextPatch);
      for (const w of worlds.values()) w.applySettings(nextPatch);
      log.info('Admin updated node settings', JSON.stringify(action.patch));
      return { ok: true, data: { server: settings.server, logLevel: log.level } };
    }

    case 'adminShutdown': {
      log.warn('Admin shutdown requested:', action.reason);
      for (const w of worlds.values()) {
        w.announce(action.reason || 'Server shutting down', 'maintenance');
      }
      setTimeout(() => void shutdown(false), 100);
      return { ok: true };
    }

    case 'adminConsole': {
      const line = action.command.trim();
      const tokens = line.match(/"([^"]*)"|'([^']*)'|(\S+)/g)?.map((t) => t.replace(/^["']|["']$/g, '')) ?? [];
      const cmd = (tokens.shift() ?? '').toLowerCase();
      const requirePermission = (permission: string) => {
        if (!can(action.access, permission)) throw Error(`Missing permission: ${permission}`);
      };
      switch (cmd) {
        case 'help': {
          const luaCmds: string[] = [];
          for (const [id, w] of worlds) {
            const res = w.execAdminCommand(action.actor, 'help', action.access);
            if (res.ok && Array.isArray(res.commands)) {
              for (const c of res.commands) luaCmds.push(`${c.name} (${id})${c.description ? ' — ' + c.description : ''}`);
            }
          }
          const lines = [
            'Built-in node commands:',
            '  help — list commands',
            '  status — show uptime, memory, ticks, players',
            '  players — list players on this node',
            '  worlds — list mounted worlds on this node',
            '  say <message> — announce message to all players on this node',
            '  kick <account> [reason] — kick player from this node',
            '  kill <account> [reason] — kill player via Vitals lifecycle',
            '  tp <account> <zone> [x] [y] [z] — teleport player',
            '  loglevel <debug|info|warn|error> — change log threshold',
          ];
          if (luaCmds.length) {
            lines.push('Lua Admin commands:', ...luaCmds.map((l) => '  ' + l));
          }
          return { ok: true, data: { output: lines.join('\n'), lines } };
        }
        case 'status': {
          requirePermission('admin.servers.read');
          const m = collectMetrics();
          const lines = [
            `Node: ${config.id} | Uptime: ${Math.round(m.uptimeMs / 1000)}s | Log level: ${m.logLevel}`,
            `Players: ${m.players} | Worlds: ${m.worlds} | Pockets: ${m.pocketsLoaded}/${m.pocketsCapacity}`,
            `Memory RSS: ${(m.memoryRssBytes / 1048576).toFixed(1)} MB | Heap: ${(m.heapUsedBytes / 1048576).toFixed(1)}/${(m.heapTotalBytes / 1048576).toFixed(1)} MB`,
            `Ticks: ${m.tickCount} | Avg: ${m.tickAvgMs.toFixed(2)} ms | Max: ${m.tickMaxMs.toFixed(2)} ms`,
          ];
          return { ok: true, data: { output: lines.join('\n'), lines } };
        }
        case 'players': {
          requirePermission('gm.inspect');
          const list = [];
          for (const w of worlds.values()) list.push(...w.playerSnapshots(config.id, playerConnectedAt));
          const lines = list.length
            ? list.map((p) => `${p.account} @ ${p.zone} (${p.position.x.toFixed(1)}, ${p.position.y.toFixed(1)}, ${p.position.z.toFixed(1)})`)
            : ['No players connected to this node.'];
          return { ok: true, data: { output: lines.join('\n'), lines } };
        }
        case 'worlds': {
          requirePermission('world.list');
          const lines = [...worlds.entries()].map(
            ([id, w]) => `${id} — ${w.playerCount} players, ${rooms.get(id)?.editorCount ?? 0} editors${maintenanceZones.has(id) ? ' [maintenance]' : ' [online]'}`,
          );
          return { ok: true, data: { output: lines.join('\n'), lines } };
        }
        case 'say': {
          requirePermission('admin.servers.announce');
          const msg = tokens.join(' ').trim();
          if (!msg) return { ok: false, error: 'Usage: say <message>' };
          for (const w of worlds.values()) w.sendAdminMessage(undefined, msg, action.actor, 'system');
          return { ok: true, data: { output: `Announced to ${worlds.size} world(s).` } };
        }
        case 'kick': {
          requirePermission('gm.kick');
          const target = tokens[0]?.toLowerCase();
          if (!target) return { ok: false, error: 'Usage: kick <account> [reason]' };
          const res = await handleNodeAction({ op: 'adminKick', account: target, reason: tokens.slice(1).join(' ') || 'Kicked from console' });
          return res.ok ? { ok: true, data: { output: `Kicked ${target}.` } } : res;
        }
        case 'kill': {
          requirePermission('gm.kill');
          const target = tokens[0]?.toLowerCase();
          if (!target) return { ok: false, error: 'Usage: kill <account> [reason]' };
          const res = await handleNodeAction({ op: 'adminKill', account: target, actor: action.actor, reason: tokens.slice(1).join(' ') });
          return res.ok ? { ok: true, data: { output: `Killed ${target}.` } } : res;
        }
        case 'tp': {
          requirePermission('gm.teleport');
          const target = tokens[0]?.toLowerCase();
          const zone = tokens[1];
          if (!target || !zone) return { ok: false, error: 'Usage: tp <account> <zone> [x] [y] [z]' };
          const dest: State =
            tokens.length >= 5
              ? { zone, point: { x: Number(tokens[2]), y: Number(tokens[3]), z: Number(tokens[4]) } }
              : { zone };
          const res = await handleNodeAction({ op: 'adminTeleport', account: target, destination: dest });
          return res.ok ? { ok: true, data: { output: `Teleported ${target} to ${zone}.` } } : res;
        }
        case 'loglevel': {
          requirePermission('admin.servers.manage');
          const lvl = tokens[0]?.toLowerCase() as LogLevel;
          if (!['debug', 'info', 'warn', 'error'].includes(lvl)) {
            return { ok: false, error: 'Usage: loglevel <debug|info|warn|error>' };
          }
          log.setLevel(lvl);
          settings.logging.level = lvl;
          return { ok: true, data: { output: `Log level set to ${lvl}.` } };
        }
        default: {
          // Try zone-scoped Lua Admin commands across mounted worlds.
          const zoneHint = tokens[0] && worlds.has(tokens[0]) ? tokens.shift() : undefined;
          const targets = zoneHint ? [[zoneHint, worlds.get(zoneHint)!] as const] : [...worlds.entries()];
          for (const [, w] of targets) {
            const subLine = zoneHint ? `${cmd} ${tokens.join(' ')}` : line;
            const res = w.execAdminCommand(action.actor, subLine, action.access);
            if (!res.notFound) {
              if (!res.ok) return { ok: false, error: res.error ?? 'Command failed' };
              const lines = Array.isArray(res.lines) ? res.lines : [];
              return { ok: true, data: { output: lines.join('\n') || 'OK', lines } };
            }
          }
          return { ok: false, error: `Unknown command "${cmd}". Try "help".` };
        }
      }
    }
  }
}

function collectMetrics(): NodeRuntimeMetrics {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    uptimeMs: Date.now() - startedAt,
    startedAt,
    memoryRssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    tickCount,
    tickAvgMs: tickCount > 0 ? tickSumMs / tickCount : 0,
    tickMaxMs: tickMaxMs,
    players: clients.size,
    worlds: worlds.size,
    pocketsLoaded: mountedPockets.size,
    pocketsCapacity: config.pocketHost?.capacity ?? 0,
    logLevel: log.level,
    cpuUserMs: cpu.user / 1000,
    cpuSystemMs: cpu.system / 1000,
  };
}

const gateway = (gatewayRef = new ControlLink(
  gatewayUrl,
  gatewayKey,
  (lost) => void shutdown(lost),
  (update) => {
    const { lease } = update;
    const ws = leases.get(lease),
      p = ws?.data.player;
    if (!ws || !p || p.grant.lease !== lease) return;
    if ('appearanceId' in update) return p.world.updateAppearance(p, update.appearanceId);
    const nextAccess = update.access;
    if (!nextAccess) {
      void disconnect(ws);
      ws.close(1008, 'Access revoked');
      return;
    }
    p.grant.access = nextAccess;
    aiDiagnostics.onParticipantAccessChanged(p);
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
    void gateway.call({ op: 'nodeMetrics', metrics: collectMetrics() }).catch(() => {});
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

    if (!bearer(req)) return reply({}, 403);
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
        const p = d.player;
        if (d.busy) {
          // A failed transfer resumes the same participant. Account for input
          // sequences in flight so the next valid move cannot look like a gap.
          if (p?.ready && typeof raw !== 'string') p.world.receive(p, new Reader(raw), true);
          return;
        }
        if (!p) {
          check(typeof raw === 'string' && raw.length <= 256);
          const hello = JSON.parse(raw);
          check(hello.version === version && typeof hello.ticket === 'string');
          void admit(pws, hello.ticket, hello.engineContent);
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
        if (ws.data.grant?.saveToken)
          void gateway.call({ op: 'leaveAuthor', saveToken: ws.data.grant.saveToken }).catch(() => {});
        ws.data.room?.leave(ws as EditorSocket);
        return;
      }
      void disconnect(ws as PlayPeer);
    },
  },
});
try {
  await gateway.ready([...worlds.keys()], config.pocketHost?.capacity);
} catch (error) {
  gatewayReady.resolve(false);
  log.error('Gateway registration failed', (error as Error).message);
  await shutdown(true);
  throw error;
}
registered = true;
gatewayReady.resolve(true);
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
      if (grant.saveToken)
        void gateway.call({ op: 'leaveAuthor', saveToken: grant.saveToken }).catch(() => {});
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

async function admit(ws: PlayPeer, ticket: string, requestedContent?: unknown) {
  const d = ws.data;
  if (requestedContent !== undefined) {
    try {
      if (
        typeof requestedContent !== 'object' ||
        requestedContent === null ||
        !matches(requestedContent as Ref, engineContent.ref)
      ) {
        throw Error('mismatch');
      }
    } catch {
      if (!d.closed) {
        ws.send(
          JSON.stringify({
            op: 'error',
            reason:
              'Bundled engine content is incompatible with this server ' +
              `(client ${(requestedContent as { revision?: unknown })?.revision ?? 'unknown'}, ` +
              `server ${engineContent.ref.revision}). Update Inkforge to a matching version.`,
          }),
        );
      }
      ws.close(1008, 'Engine content revision mismatch');
      return;
    }
  }
  d.busy = true;
  // Admission (including a same-node transfer) may wait on the gateway before `d.player`
  // exists; measure the pre-join timeout from this attempt, not the socket's creation time.
  d.since = Date.now();
  try {
    const grant = (await gateway.call({ op: 'claim', ticket })) as Grant;
    const world = worlds.get(grant.state.zone)!;
    if (d.closed || stopping || !world || maintenanceZones.has(grant.state.zone)) {
      await gateway.call({ op: 'release', lease: grant.lease, state: grant.state });
      if (!d.closed) ws.close(1001, 'World is currently in maintenance');
      return;
    }
    if (grant.appearanceId == null && !grant.appearanceCleared && world.content.appearanceDefault) {
      try {
        const established = (await gateway.call({
          op: 'establishAppearance',
          lease: grant.lease,
          representation: world.content.appearanceDefault.representation,
          dependencies: world.content.appearanceDefault.dependencies,
        })) as { appearanceId?: string | null };
        if (established.appearanceId === undefined) throw Error('Gateway did not establish appearance');
        grant.appearanceId = established.appearanceId;
        grant.appearanceCleared = established.appearanceId === null;
      } catch {
        await gateway.call({ op: 'release', lease: grant.lease, state: grant.state }).catch(() => {});
        if (!d.closed) ws.close(1008, 'Admission denied');
        return;
      }
      if (d.closed || stopping || maintenanceZones.has(grant.state.zone)) {
        await gateway.call({ op: 'release', lease: grant.lease, state: grant.state }).catch(() => {});
        if (!d.closed) ws.close(1001, 'World is currently in maintenance');
        return;
      }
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
      () => !d.closed && ws.readyState === 1 && ws.getBufferedAmount() < 65536,
    ));
    d.since = Date.now();
    playerConnectedAt.set(grant.account, d.since);
    p.reportInterest = targets => gateway.call({ op: 'appearanceInterest', lease: grant.lease, targets });
    leases.set(grant.lease, ws);
    const { zone, environment } = world.content;
    check(environment, 'Missing gateway environment');
    const welcome: Welcome = {
      op: 'zone',
      version,
      player: p.avatar.id,
      spawn: p.state.point!,
      zone: zone.id,
      environment,
      engineContent: world.content.engineContent,
      playerAppearance: p.appearanceId,
      ...(grant.appearanceCleared ? { appearanceCleared: true } : {}),
      exits: world.availableMenuExits(p),
      capabilities: p.capabilities,
    };
    d.busy = false;
    ws.send(JSON.stringify(welcome));
  } catch {
    ws.close(1008, 'Admission denied');
  }
}

async function transfer(ws: PlayPeer, destination: State, adminOverride = false): Promise<boolean> {
  const d = ws.data,
    p = d.player;
  if (!p || d.busy || d.closed || !p.ready || d.preparing) return false;
  if (!adminOverride) {
    d.preparing = true;
    try {
      await gateway.call({ op: 'prepareTravel', zone: destination.zone, lease: p.grant.lease });
    } catch (e) {
      if (!d.closed)
        ws.send(JSON.stringify({ op: 'notice', kind: 'travel', message: (e as Error).message }));
      return false;
    } finally {
      d.preparing = false;
    }
  }
  if (d.closed || d.player !== p || !p.ready) return false;
  d.busy = true;
  p.world.invalidateMovement(p);
  // Snapshot without detaching so a rejected transfer leaves authoritative state in place.
  const playerData = p.world.exportRealmPlayerData(p.grant.account);
  let route: Route;
  try {
    route = (await gateway.call({
      op: adminOverride ? 'adminTransfer' : 'transfer',
      lease: p.grant.lease,
      state: p.state,
      destination,
      playerData,
    })) as Route;
  } catch (e) {
    d.busy = false;
    if (!d.closed) {
      // Replication is suppressed while busy. Restore the new epoch and the
      // final consumed sequence even when the player released all controls.
      if (d.player === p && p.ready) p.send(player(p.avatar));
      ws.send(
        JSON.stringify({
          op: 'notice',
          kind: 'travel',
          message: (e as Error).message || 'Destination unavailable',
        }),
      );
    }
    return false;
  }
  if (d.closed || d.player !== p) return false;
  aiDiagnostics.onParticipantZoneChange(p);
  p.world.detach(p);
  d.player = undefined;
  d.since = Date.now();
  leases.delete(p.grant.lease);
  if (d.closed) return false;
  try {
    if (worlds.has(route.zone)) {
      d.rejoining = true;
      await admit(ws, route.ticket);
    } else {
      ws.send(JSON.stringify({ op: 'redirect', route }));
      ws.close(1000, 'Transfer');
    }
    return true;
  } catch {
    d.busy = false;
    if (!d.closed) {
      ws.send(JSON.stringify({ op: 'error', reason: 'Destination unavailable' }));
      ws.close(1012);
    }
    return false;
  }
}

async function disconnect(ws: PlayPeer) {
  const d = ws.data;
  if (d.closed) return;
  clients.delete(ws);
  d.closed = true;
  const p = d.player;
  if (!p) return;
  leases.delete(p.grant.lease);
  playerConnectedAt.delete(p.grant.account);
  aiDiagnostics.onParticipantDisconnect(p);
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
  const tickStart = performance.now();
  for (const w of worlds.values()) w.tick();
  const tickElapsed = performance.now() - tickStart;
  tickCount++;
  tickSumMs += tickElapsed;
  if (tickElapsed > tickMaxMs) tickMaxMs = tickElapsed;
  aiDiagnostics.publish(Date.now(), worlds, tickElapsed);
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

// Outside the simulation loop. Concurrent checkpoints coalesce per mounted pocket.
checkpoints = setInterval(() => {
  for (const id of mountedPockets) void worlds.get(id)?.checkpoint().catch(e => log.warn('Pocket checkpoint', id, e.message));
}, 30000);

async function shutdown(lost = false) {
  if (stopping) return;
  stopping = true;
  gatewayReady.resolve(false);
  clearInterval(loop);
  clearInterval(logFlusher);
  clearInterval(checkpoints);
  await Promise.all([...clients].map(disconnect));
  await http.stop(true);
  aiDiagnostics.dispose(worlds.values());
  if (!lost)
    await Promise.all(
      [...worlds.values()].map((w) =>
        w
          .finalize()
          .catch((error) =>
            log.warn('Final pocket checkpoint failed', w.content.zone.id, error.message),
          ),
      ),
    );
  for (const w of worlds.values()) w.close();
  gateway.close();
  process.exit(lost ? 1 : 0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
