import { writeFileSync } from 'node:fs';
import type { Realm } from './realm';
import { accountName } from './access';
import { can, type Access } from '@inkforge/shared/permissions';
import { REQUEST_ENVELOPE_BYTES } from './errors';
import { check, version } from '@inkforge/shared/protocol';
import {
  bearer,
  expandLocations,
  token,
  type Deployment,
  type NodeAction,
  type NodeActionResult,
  type NodeConfig,
  type PocketTemplate,
} from '@inkforge/shared/deployment';
import {
  stringifyServerSettings,
  type LogLevel,
  type LogRecord,
  type Logger,
  type ServerSettings,
} from '@inkforge/shared/settings';
import type {
  AdminConsoleResult,
  AdminGatewayInfo,
  AdminServerEntry,
  NodeRuntimeMetrics,
} from '@inkforge/shared/admin';

export type NodeRuntimeState = {
  id: string;
  managed: boolean;
  autoRestart: boolean;
  manualStop: boolean;
  state: 'online' | 'offline' | 'starting' | 'stopping' | 'unhealthy';
  startedAt?: number;
  lastHeartbeat?: number;
  restartCount: number;
  metrics?: NodeRuntimeMetrics;
  lastError?: string;
  logBuffer: LogRecord[];
  logSeq: number;
};

export type AdminContext = {
  realm: Realm;
  config: Deployment;
  settings: ServerSettings;
  settingsPath?: string;
  realmFile: string;
  log: Logger;
  keys: Map<string, NodeConfig>;
  nodeStates: Map<string, NodeRuntimeState>;
  callNode: (nodeId: string, action: NodeAction) => Promise<NodeActionResult>;
  startManagedNode: (nodeId: string) => void;
  stopManagedNode: (nodeId: string, manual: boolean) => Promise<void>;
  restartManagedNode: (nodeId: string) => Promise<void>;
  shutdownGateway: () => void;
  persistRealm: () => void;
  persistSettings: () => void;
  broadcastLog: (target: string, entry: LogRecord) => void;
  reply: (data: unknown, status?: number) => Response;
  httpRequestLimitBytes: number;
};

export function buildGatewayInfo(ctx: AdminContext): AdminGatewayInfo {
  const mem = process.memoryUsage();
  const pockets = ctx.realm.getPocketCapacitySummary();
  const worlds = ctx.realm.listAllWorldsAdmin('@gateway', {
    roles: ['admin'],
    permissions: {},
    effective: { permissions: { 'world.*': true } },
  });
  const nodesOnline = [...ctx.realm.nodes.values()].filter((n) => n.data.ready).length;
  return {
    realm: ctx.config.realm,
    version,
    uptimeMs: Date.now() - ctx.realm.startedAt,
    startedAt: ctx.realm.startedAt,
    registration: Boolean(ctx.config.registration),
    startZone: ctx.config.start,
    host: ctx.config.host,
    port: ctx.config.port,
    database: ctx.config.database,
    corsOrigin: ctx.settings.gateway.corsOrigin,
    logLevel: ctx.log.level,
    memoryRssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    activeSessions: ctx.realm.sessions.size,
    connectedPlayers: ctx.realm.onlinePlayerCount,
    totalAccounts: ctx.realm.totalAccountCount,
    activeBans: ctx.realm.activeBanCount,
    nodesOnline,
    nodesTotal: ctx.config.nodes.length,
    worldsOnline: worlds.filter((w) => w.state === 'online' && w.loaded).length,
    worldsTotal: worlds.length,
    pocketsTotal: pockets.total,
    pocketsLoaded: pockets.loaded,
    pocketsCapacity: pockets.capacity,
    settings: ctx.settings.gateway,
    content: ctx.settings.content,
    contentStoragePath: ctx.realm.content.contentDir,
    contentHttpLimitBytes: ctx.httpRequestLimitBytes,
    contentEffectiveUploadLimitBytes: Math.max(
      0,
      Math.min(ctx.settings.content.maxUploadBytes, ctx.httpRequestLimitBytes - REQUEST_ENVELOPE_BYTES),
    ),
    logging: { level: ctx.log.level },
    settingsPath: ctx.settingsPath,
    realmPath: ctx.realmFile,
    canReload: true,
  };
}

export function buildServerEntries(ctx: AdminContext): AdminServerEntry[] {
  const now = Date.now();
  const unhealthyMs = Math.max(3000, ctx.settings.gateway.nodeHeartbeatTimeoutMs - 2000);
  return ctx.config.nodes.map((node) => {
    const link = ctx.realm.nodes.get(node.id);
    const rt = ctx.nodeStates.get(node.id);
    const hostedZones = [...ctx.realm.zones.entries()]
      .filter(([, n]) => n.data.config.id === node.id)
      .map(([id]) => id);
    let state: AdminServerEntry['state'] = rt?.state ?? 'offline';
    if (link?.data.ready) {
      state = now - link.data.last > unhealthyMs ? 'unhealthy' : 'online';
    } else if (state !== 'starting' && state !== 'stopping') {
      state = 'offline';
    }
    const pocketsLoaded = rt?.metrics?.pocketsLoaded ?? hostedZones.filter((z) => z.startsWith('pd_')).length;
    return {
      id: node.id,
      host: node.host,
      port: node.port,
      endpoint: node.endpoint,
      managed: !node.remoteKeyEnv,
      autoRestart: rt?.autoRestart ?? !node.remoteKeyEnv,
      state,
      zones: node.zones.map((z) => z.id),
      hostedZones,
      players: rt?.metrics?.players ?? 0,
      lastHeartbeat: link?.data.last ?? rt?.lastHeartbeat,
      startedAt: rt?.startedAt,
      uptimeMs: rt?.metrics?.uptimeMs ?? (rt?.startedAt ? now - rt.startedAt : 0),
      restartCount: rt?.restartCount ?? 0,
      pocketCapacity: node.pocketHost?.capacity ?? 0,
      pocketsLoaded,
      pocketIdleSeconds: node.pocketHost?.idleSeconds,
      metrics: rt?.metrics,
      lastError: rt?.lastError,
    };
  });
}

function tokenizeConsole(line: string): string[] {
  return line.match(/"([^"]*)"|'([^']*)'|(\S+)/g)?.map((t) => t.replace(/^["']|["']$/g, '')) ?? [];
}

export function redactConsoleCommand(line: string): string {
  const tokens = tokenizeConsole(line.trim());
  if (!tokens.length) return '';
  const cmd = tokens[0].toLowerCase();
  if ((cmd === 'passwd' || cmd === 'create-account') && tokens.length >= 3) {
    tokens[2] = '***';
    return tokens.map((t) => (/\s/.test(t) ? JSON.stringify(t) : t)).join(' ');
  }
  return line.trim();
}

export async function runGatewayConsole(
  ctx: AdminContext,
  actor: string,
  access: Access,
  command: string,
): Promise<AdminConsoleResult> {
  const line = command.trim();
  const tokens = tokenizeConsole(line);
  const cmd = (tokens.shift() ?? '').toLowerCase();
  const require = (perm: string) => check(can(access, perm), `Missing permission: ${perm}`);

  try {
    switch (cmd) {
      case 'help': {
        const lines = [
          'Gateway administrative commands:',
          '  help — list commands',
          '  status — show realm summary',
          '  nodes — list configured game server nodes',
          '  worlds — list all worlds and dimensions',
          '  players — list connected players across the realm',
          '  accounts [search] — search accounts',
          '  create-account <account> <password> [role] — create an account',
          '  passwd <account> <newPassword> — reset an account password',
          '  op <account> — grant the admin role to an account',
          '  deop <account> — remove the admin role from an account',
          '  access roles — list roles and permission counts',
          '  access inspect <account> — inspect roles and effective permissions',
          '  access add <account> <role> — assign a role to an account',
          '  access remove <account> <role> — remove a role from an account',
          '  access create-role <role> — create a new role',
          '  access delete-role <role> — delete an existing role',
          '  broadcast <message> — send realm-wide system announcement',
          '  kick <account> [reason] — kick a player',
          '  ban <account> [seconds] [reason] — ban an account (0 = permanent)',
          '  unban <account> — lift an active ban',
          '  tp <account> <zone> [x] [y] [z] — teleport a player',
          '  summon <account> — summon a player to you',
          '  registration <on|off> — toggle new account registration',
          '  maintenance <zone> <enter|online|cancel> [reason] — control world maintenance',
          '  loglevel <debug|info|warn|error> — change gateway log level',
          '  node <nodeId> <command...> — forward a console command to a game server node',
          '  audit [limit] — show recent audit entries',
          '  stop | shutdown | exit | quit — gracefully stop the gateway',
        ];
        return { ok: true, target: 'gateway', output: lines.join('\n'), lines };
      }
      case 'status': {
        require('admin.gateway.read');
        const info = buildGatewayInfo(ctx);
        const lines = [
          `Realm: ${info.realm} (v${info.version}) | Uptime: ${Math.round(info.uptimeMs / 1000)}s`,
          `Nodes: ${info.nodesOnline}/${info.nodesTotal} online | Worlds: ${info.worldsOnline}/${info.worldsTotal} online`,
          `Players: ${info.connectedPlayers} | Sessions: ${info.activeSessions} | Accounts: ${info.totalAccounts} (${info.activeBans} banned)`,
          `Pockets: ${info.pocketsLoaded}/${info.pocketsCapacity} loaded (${info.pocketsTotal} total) | Registration: ${info.registration ? 'open' : 'closed'}`,
          `Memory RSS: ${(info.memoryRssBytes / 1048576).toFixed(1)} MB | Log level: ${info.logLevel}`,
        ];
        return { ok: true, target: 'gateway', output: lines.join('\n'), lines };
      }
      case 'nodes': {
        require('admin.servers.read');
        const list = buildServerEntries(ctx);
        const lines = list.map(
          (n) => `${n.id} [${n.state}] (${n.managed ? 'managed' : 'remote'}) ${n.endpoint} — ${n.players}p, zones: ${n.zones.join(',') || 'none'}`,
        );
        return { ok: true, target: 'gateway', output: lines.join('\n') || 'No nodes.', lines };
      }
      case 'worlds': {
        check(
          can(access, 'world.list') ||
            can(access, 'admin.pockets.read') ||
            can(access, 'admin.servers.read'),
          'Missing permission: world.list',
        );
        const list = ctx.realm.listAllWorldsAdmin(actor, access);
        const lines = list.map(
          (w) => `${w.id} [${w.kind}/${w.state}] node=${w.node || 'unloaded'} players=${w.players} r${w.revision}`,
        );
        return { ok: true, target: 'gateway', output: lines.join('\n') || 'No worlds.', lines };
      }
      case 'players': {
        require('gm.inspect');
        const players = await ctx.realm.listPlayersAdmin();
        const lines = players.length
          ? players.map((p) => `${p.account} @ ${p.node}/${p.zone} (${p.position.x.toFixed(1)}, ${p.position.y.toFixed(1)}, ${p.position.z.toFixed(1)})`)
          : ['No players online.'];
        return { ok: true, target: 'gateway', output: lines.join('\n'), lines };
      }
      case 'accounts': {
        require('admin.accounts.read');
        const res = ctx.realm.listAccounts({ search: tokens[0] ?? '', page: 1, pageSize: 25 });
        const lines = res.items.map(
          (a) => `${a.name} [${a.status}] roles=${a.roles.join(',')} online=${a.online}`,
        );
        return { ok: true, target: 'gateway', output: `${res.total} account(s):\n` + lines.join('\n'), lines };
      }
      case 'broadcast': {
        require('admin.gateway.broadcast');
        const msg = tokens.join(' ').trim();
        check(msg, 'Usage: broadcast <message>');
        const r = await ctx.realm.broadcastRealm(actor, msg);
        return { ok: true, target: 'gateway', output: `Broadcast sent to ${r.nodes} node(s).` };
      }
      case 'kick': {
        require('gm.kick');
        check(tokens[0], 'Usage: kick <account> [reason]');
        await ctx.realm.kickPlayerAdmin(actor, tokens[0], tokens.slice(1).join(' ') || undefined);
        return { ok: true, target: 'gateway', output: `Kicked ${tokens[0].toLowerCase()}.` };
      }
      case 'ban': {
        require('admin.accounts.ban');
        check(tokens[0], 'Usage: ban <account> [seconds] [reason]');
        const secs = tokens[1] !== undefined && /^\d+$/.test(tokens[1]) ? Number(tokens[1]) : undefined;
        const reason = secs !== undefined ? tokens.slice(2).join(' ') : tokens.slice(1).join(' ');
        ctx.realm.banAccount(actor, tokens[0], reason || 'Banned from console', secs || undefined);
        return { ok: true, target: 'gateway', output: `Banned ${tokens[0].toLowerCase()}.` };
      }
      case 'unban': {
        require('admin.accounts.ban');
        check(tokens[0], 'Usage: unban <account>');
        ctx.realm.unbanAccount(actor, tokens[0]);
        return { ok: true, target: 'gateway', output: `Unbanned ${tokens[0].toLowerCase()}.` };
      }
      case 'tp': {
        require('gm.teleport');
        check(tokens[0] && tokens[1], 'Usage: tp <account> <zone> [x] [y] [z]');
        const dest =
          tokens.length >= 5
            ? { zone: tokens[1], point: { x: Number(tokens[2]), y: Number(tokens[3]), z: Number(tokens[4]) } }
            : { zone: tokens[1] };
        await ctx.realm.teleportPlayerAdmin(actor, tokens[0], dest);
        return { ok: true, target: 'gateway', output: `Teleported ${tokens[0].toLowerCase()} to ${tokens[1]}.` };
      }
      case 'summon': {
        require('gm.summon');
        check(tokens[0], 'Usage: summon <account>');
        await ctx.realm.summonPlayerAdmin(actor, tokens[0]);
        return { ok: true, target: 'gateway', output: `Summoned ${tokens[0].toLowerCase()}.` };
      }
      case 'registration': {
        require('admin.gateway.manage');
        const val = tokens[0]?.toLowerCase();
        check(val === 'on' || val === 'off', 'Usage: registration <on|off>');
        ctx.realm.setRegistration(actor, val === 'on');
        ctx.persistRealm();
        return { ok: true, target: 'gateway', output: `Registration ${val === 'on' ? 'enabled' : 'disabled'}.` };
      }
      case 'maintenance': {
        const [zoneId, op, ...rest] = tokens;
        check(
          zoneId && (op === 'enter' || op === 'online' || op === 'cancel'),
          'Usage: maintenance <zone> <enter|online|cancel> [reason]',
        );
        const reason = rest.join(' ').trim() || undefined;
        const summary = await ctx.realm.maintenanceActionFor(actor, access, zoneId, {
          op,
          ...(reason ? { reason } : {}),
        });
        return {
          ok: true,
          target: 'gateway',
          output: `World ${summary.id} is now ${summary.state}.`,
        };
      }
      case 'loglevel': {
        require('admin.gateway.manage');
        const lvl = tokens[0]?.toLowerCase() as LogLevel;
        check(['debug', 'info', 'warn', 'error'].includes(lvl), 'Usage: loglevel <debug|info|warn|error>');
        ctx.log.setLevel(lvl);
        ctx.settings.logging.level = lvl;
        ctx.persistSettings();
        return { ok: true, target: 'gateway', output: `Gateway log level set to ${lvl}.` };
      }
      case 'audit': {
        require('admin.audit.read');
        const limit = Math.max(1, Math.min(50, Number(tokens[0]) || 10));
        const res = ctx.realm.listAudit({ page: 1, pageSize: limit });
        const lines = res.items.map(
          (a) => `[${new Date(a.timestamp).toISOString()}] ${a.actor} ${a.category}.${a.action} -> ${a.target} (${a.outcome})${a.reason ? ' ' + a.reason : ''}`,
        );
        return { ok: true, target: 'gateway', output: lines.join('\n') || 'No audit entries.', lines };
      }
      case 'access': {
        const [op, subject, role] = tokens;
        switch (op?.toLowerCase()) {
          case 'roles': {
            require('admin.roles.read');
            const roles = ctx.realm.access.roles();
            const lines = Object.entries(roles).map(
              ([name, rules]) => `${name} (${Object.keys(rules).length} rule${Object.keys(rules).length === 1 ? '' : 's'})`,
            );
            return { ok: true, target: 'gateway', output: lines.join('\n') || 'No roles.', lines };
          }
          case 'inspect': {
            require('admin.roles.read');
            check(subject, 'Usage: access inspect <account>');
            const resolved = ctx.realm.access.resolve(subject);
            const effEntries = Object.entries(resolved.effective.permissions)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => `  ${k}: ${v}`);
            const lines = [
              `Account: ${accountName(subject)}`,
              `Roles: ${resolved.roles.length ? resolved.roles.join(', ') : '(none)'}`,
              'Effective permissions:',
              ...(effEntries.length ? effEntries : ['  (none)']),
            ];
            return { ok: true, target: 'gateway', output: lines.join('\n'), lines };
          }
          case 'add':
          case 'remove': {
            require('admin.access.manage');
            check(subject && role, `Usage: access ${op.toLowerCase()} <account> <role>`);
            const editOp = op.toLowerCase() as 'add' | 'remove';
            const edited = ctx.realm.access.edit(actor, { op: editOp, account: subject, role });
            ctx.realm.refreshAccess();
            ctx.realm.audit(actor, 'access', editOp, accountName(subject), undefined, 'ok', edited.change as Record<string, unknown>);
            return {
              ok: true,
              target: 'gateway',
              output: `${editOp === 'add' ? 'Added' : 'Removed'} role "${role.toLowerCase()}" ${editOp === 'add' ? 'to' : 'from'} ${accountName(subject)} (rev ${edited.revision}).`,
            };
          }
          case 'create-role': {
            require('admin.access.manage');
            check(subject, 'Usage: access create-role <role>');
            const edited = ctx.realm.access.edit(actor, { op: 'createRole', role: subject });
            ctx.realm.refreshAccess();
            ctx.realm.audit(actor, 'access', 'createRole', subject.toLowerCase(), undefined, 'ok', edited.change as Record<string, unknown>);
            return { ok: true, target: 'gateway', output: `Created role "${subject.toLowerCase()}" (rev ${edited.revision}).` };
          }
          case 'delete-role': {
            require('admin.access.manage');
            check(subject, 'Usage: access delete-role <role>');
            const edited = ctx.realm.access.edit(actor, { op: 'deleteRole', role: subject });
            ctx.realm.refreshAccess();
            ctx.realm.audit(actor, 'access', 'deleteRole', subject.toLowerCase(), undefined, 'ok', edited.change as Record<string, unknown>);
            return { ok: true, target: 'gateway', output: `Deleted role "${subject.toLowerCase()}" (rev ${edited.revision}).` };
          }
          default:
            return {
              ok: false,
              target: 'gateway',
              output: '',
              error: 'Usage: access <roles|inspect|add|remove|create-role|delete-role> ...',
            };
        }
      }
      case 'op': {
        require('admin.access.manage');
        check(tokens[0], 'Usage: op <account>');
        const target = accountName(tokens[0]);
        const edited = ctx.realm.access.edit(actor, { op: 'add', account: target, role: 'admin' });
        ctx.realm.refreshAccess();
        ctx.realm.audit(actor, 'access', 'add', target, undefined, 'ok', edited.change as Record<string, unknown>);
        return { ok: true, target: 'gateway', output: `Granted admin role to ${target} (rev ${edited.revision}).` };
      }
      case 'deop': {
        require('admin.access.manage');
        check(tokens[0], 'Usage: deop <account>');
        const target = accountName(tokens[0]);
        const edited = ctx.realm.access.edit(actor, { op: 'remove', account: target, role: 'admin' });
        ctx.realm.refreshAccess();
        ctx.realm.audit(actor, 'access', 'remove', target, undefined, 'ok', edited.change as Record<string, unknown>);
        return { ok: true, target: 'gateway', output: `Removed admin role from ${target} (rev ${edited.revision}).` };
      }
      case 'create-account': {
        require('admin.accounts.create');
        check(tokens[0] && tokens[1], 'Usage: create-account <account> <password> [role]');
        const created = await ctx.realm.createAccountAdmin(actor, {
          name: tokens[0],
          password: tokens[1],
          roles: tokens[2] ? [tokens[2]] : undefined,
        });
        return {
          ok: true,
          target: 'gateway',
          output: `Created account "${created.name}"${tokens[2] ? ` with role "${tokens[2].toLowerCase()}"` : ''}.`,
        };
      }
      case 'passwd': {
        require('admin.accounts.password');
        check(tokens[0] && tokens[1], 'Usage: passwd <account> <newPassword>');
        const res = await ctx.realm.resetPasswordAdmin(actor, tokens[0], tokens[1], true);
        return { ok: true, target: 'gateway', output: `Reset password for ${res.account} and revoked active sessions.` };
      }
      case 'node': {
        require('admin.console.exec');
        const nodeId = tokens[0];
        const forwarded = tokens.slice(1).join(' ').trim();
        check(nodeId && forwarded, 'Usage: node <nodeId> <command...>');
        const res = await ctx.callNode(nodeId, { op: 'adminConsole', actor, command: forwarded, access });
        const payload = (res.data ?? {}) as { output?: string; lines?: string[] };
        return {
          ok: Boolean(res.ok),
          target: nodeId,
          output: payload.output ?? (res.ok ? 'OK' : ''),
          ...(payload.lines ? { lines: payload.lines } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      }
      case 'stop':
      case 'shutdown':
      case 'exit':
      case 'quit': {
        require('admin.gateway.lifecycle');
        setTimeout(() => ctx.shutdownGateway(), 50);
        return { ok: true, target: 'gateway', output: 'Shutting down gateway...' };
      }
      default:
        return { ok: false, target: 'gateway', output: '', error: `Unknown gateway command "${cmd}". Try "help".` };
    }
  } catch (e) {
    return { ok: false, target: 'gateway', output: '', error: (e as Error).message };
  }
}

export async function handleAdminRequest(req: Request, url: URL, ctx: AdminContext): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith('/admin/')) return null;

  let auth: { account: string; access: Access };
  try {
    auth = ctx.realm.authenticated(bearer(req) ?? '');
  } catch {
    return ctx.reply({ error: 'Access denied' }, 403);
  }
  const { account, access } = auth;
  const need = (perm: string) => {
    if (!can(access, perm)) {
      ctx.realm.audit(account, 'security', perm, path, 'Missing permission', 'denied');
      throw Object.assign(new Error('Access denied'), { status: 403 });
    }
  };

  try {
    // --- Overview ---
    if (req.method === 'GET' && path === '/admin/overview') {
      const ok =
        can(access, 'admin.gateway.read') ||
        can(access, 'admin.servers.read') ||
        can(access, 'admin.accounts.read') ||
        can(access, 'gm.inspect') ||
        can(access, 'admin.roles.read') ||
        can(access, 'admin.audit.read') ||
        can(access, 'admin.console.read') ||
        can(access, 'world.list');
      if (!ok) return ctx.reply({ error: 'Access denied' }, 403);
      return ctx.reply({
        gateway: buildGatewayInfo(ctx),
        servers: can(access, 'admin.servers.read') ? buildServerEntries(ctx) : [],
        worlds: ctx.realm.listAllWorldsAdmin(account, access),
        recentAudit: can(access, 'admin.audit.read')
          ? ctx.realm.listAudit({ page: 1, pageSize: 15 }).items
          : [],
      });
    }

    // --- Accounts ---
    if (req.method === 'GET' && path === '/admin/accounts') {
      need('admin.accounts.read');
      const sp = url.searchParams;
      return ctx.reply(
        ctx.realm.listAccounts({
          search: sp.get('search') ?? undefined,
          status: sp.get('status') ?? undefined,
          role: sp.get('role') ?? undefined,
          sort: sp.get('sort') ?? undefined,
          dir: sp.get('dir') === 'desc' ? 'desc' : 'asc',
          page: Number(sp.get('page')) || 1,
          pageSize: Number(sp.get('pageSize')) || 25,
        }),
      );
    }
    if (req.method === 'POST' && path === '/admin/accounts') {
      need('admin.accounts.create');
      const body = (await req.json()) as {
        name: string;
        password: string;
        roles?: string[];
        note?: string;
        status?: 'active' | 'disabled';
      };
      return ctx.reply(await ctx.realm.createAccountAdmin(account, body), 201);
    }
    const accMatch = path.match(/^\/admin\/accounts\/([^/]+)(?:\/([^/]+))?$/);
    if (accMatch) {
      const target = decodeURIComponent(accMatch[1]);
      const action = accMatch[2];
      if (!action && req.method === 'GET') {
        need('admin.accounts.read');
        return ctx.reply(ctx.realm.getAccountDetail(target));
      }
      if (!action && req.method === 'PATCH') {
        need('admin.accounts.edit');
        const body = (await req.json()) as { status?: 'active' | 'disabled'; note?: string };
        return ctx.reply(ctx.realm.editAccountAdmin(account, target, body));
      }
      if (!action && req.method === 'DELETE') {
        need('admin.accounts.delete');
        return ctx.reply(ctx.realm.deleteAccountAdmin(account, target));
      }
      if (action === 'password' && req.method === 'POST') {
        need('admin.accounts.password');
        const body = (await req.json()) as { password: string; revokeSessions?: boolean };
        return ctx.reply(
          await ctx.realm.resetPasswordAdmin(account, target, body.password, body.revokeSessions !== false),
        );
      }
      if (action === 'ban' && req.method === 'POST') {
        need('admin.accounts.ban');
        const body = (await req.json()) as { reason: string; durationSeconds?: number };
        return ctx.reply(ctx.realm.banAccount(account, target, body.reason, body.durationSeconds));
      }
      if (action === 'unban' && req.method === 'POST') {
        need('admin.accounts.ban');
        const body = (await req.json().catch(() => ({}))) as { reason?: string };
        return ctx.reply(ctx.realm.unbanAccount(account, target, body.reason));
      }
      if (action === 'revoke-sessions' && req.method === 'POST') {
        need('admin.accounts.sessions');
        return ctx.reply(ctx.realm.revokeAccountSessions(account, target));
      }
      if (action === 'move' && req.method === 'POST') {
        need('gm.teleport');
        const body = (await req.json()) as {
          zone: string;
          point?: { x: number; y: number; z: number };
          yaw?: number;
        };
        return ctx.reply(ctx.realm.moveOfflineCharacter(account, target, body));
      }
      if (action === 'appearance' && req.method === 'PUT') {
        const body = (await req.json()) as {
          id?: string;
          representationId?: string;
          revision?: string;
          sha256?: string;
        };
        const id = body?.representationId ?? body?.id;
        if (typeof id !== 'string' || !id) {
          return ctx.reply({ error: 'Missing representation resource id' }, 400);
        }
        return ctx.reply(
          ctx.realm.assignCharacterAppearance(account, target, {
            id,
            ...(typeof body.revision === 'string' ? { revision: body.revision } : {}),
            ...(typeof body.sha256 === 'string' ? { sha256: body.sha256 } : {}),
          }),
        );
      }
      if (action === 'appearance' && req.method === 'DELETE') {
        return ctx.reply(ctx.realm.clearCharacterAppearance(account, target));
      }
    }

    // --- Players ---
    if (req.method === 'GET' && path === '/admin/players') {
      need('gm.inspect');
      const items = await ctx.realm.listPlayersAdmin();
      return ctx.reply({ items, total: items.length });
    }
    const playerMatch = path.match(/^\/admin\/players\/([^/]+)\/([^/]+)$/);
    if (playerMatch && req.method === 'POST') {
      const target = accountName(decodeURIComponent(playerMatch[1]));
      const action = playerMatch[2];
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      switch (action) {
        case 'kick':
          need('gm.kick');
          return ctx.reply(await ctx.realm.kickPlayerAdmin(account, target, String(body.reason ?? '')));
        case 'ban':
          need('gm.ban');
          return ctx.reply(
            ctx.realm.banAccount(
              account,
              target,
              String(body.reason ?? 'Banned by GM'),
              typeof body.durationSeconds === 'number' ? body.durationSeconds : undefined,
            ),
          );
        case 'kill':
          need('gm.kill');
          return ctx.reply(
            await ctx.realm.killPlayerAdmin(account, target, body.reason ? String(body.reason) : undefined),
          );
        case 'message':
          need('gm.message');
          return ctx.reply(await ctx.realm.messagePlayerAdmin(account, target, String(body.text ?? '')));
        case 'teleport':
          need('gm.teleport');
          return ctx.reply(
            await ctx.realm.teleportPlayerAdmin(account, target, {
              zone: String(body.zone ?? ''),
              ...(body.point ? { point: body.point as { x: number; y: number; z: number } } : {}),
              ...(typeof body.yaw === 'number' ? { yaw: body.yaw } : {}),
            }),
          );
        case 'summon':
          need('gm.summon');
          return ctx.reply(await ctx.realm.summonPlayerAdmin(account, target));
        case 'goto':
          need('gm.teleport');
          return ctx.reply(await ctx.realm.gotoPlayerAdmin(account, target));
      }
    }

    // --- Gateway ---
    if (req.method === 'GET' && path === '/admin/gateway') {
      need('admin.gateway.read');
      return ctx.reply(buildGatewayInfo(ctx));
    }
    if (req.method === 'PATCH' && path === '/admin/gateway') {
      need('admin.gateway.manage');
      const body = (await req.json()) as {
        registration?: boolean;
        logLevel?: LogLevel;
        gateway?: Partial<ServerSettings['gateway']>;
        content?: Partial<ServerSettings['content']>;
      };
      if (typeof body.registration === 'boolean') {
        ctx.realm.setRegistration(account, body.registration);
        ctx.persistRealm();
      }
      if (body.logLevel && ['debug', 'info', 'warn', 'error'].includes(body.logLevel)) {
        ctx.log.setLevel(body.logLevel);
        ctx.settings.logging.level = body.logLevel;
      }
      if (body.gateway) {
        const g = ctx.settings.gateway;
        if (typeof body.gateway.sessionTTLSeconds === 'number')
          g.sessionTTLSeconds = Math.max(60, Math.min(86400 * 30, Math.floor(body.gateway.sessionTTLSeconds)));
        if (typeof body.gateway.ticketTTLSeconds === 'number')
          g.ticketTTLSeconds = Math.max(5, Math.min(300, Math.floor(body.gateway.ticketTTLSeconds)));
        if (typeof body.gateway.authRateLimitPerMinute === 'number')
          g.authRateLimitPerMinute = Math.max(1, Math.min(1000, Math.floor(body.gateway.authRateLimitPerMinute)));
        if (typeof body.gateway.maxConcurrentHashes === 'number')
          g.maxConcurrentHashes = Math.max(1, Math.min(32, Math.floor(body.gateway.maxConcurrentHashes)));
        if (typeof body.gateway.nodeStartTimeoutMs === 'number')
          g.nodeStartTimeoutMs = Math.max(5000, Math.min(300000, Math.floor(body.gateway.nodeStartTimeoutMs)));
        if (typeof body.gateway.nodeHeartbeatTimeoutMs === 'number')
          g.nodeHeartbeatTimeoutMs = Math.max(3000, Math.min(120000, Math.floor(body.gateway.nodeHeartbeatTimeoutMs)));
        if (typeof body.gateway.shutdownTimeoutMs === 'number')
          g.shutdownTimeoutMs = Math.max(1000, Math.min(60000, Math.floor(body.gateway.shutdownTimeoutMs)));
      }
      if (body.content) {
        if (typeof body.content.maxUploadBytes === 'number' && Number.isFinite(body.content.maxUploadBytes)) {
          const requested = Math.max(1024, Math.min(256 * 1024 * 1024, Math.floor(body.content.maxUploadBytes)));
          check(
            requested <= ctx.httpRequestLimitBytes - REQUEST_ENVELOPE_BYTES,
            'content.maxUploadBytes exceeds the active HTTP request limit; restart the gateway to apply larger uploads',
          );
          ctx.settings.content.maxUploadBytes = requested;
        }
        if (typeof body.content.accountQuotaBytes === 'number' && Number.isFinite(body.content.accountQuotaBytes)) {
          ctx.settings.content.accountQuotaBytes = Math.max(
            1024 * 1024,
            Math.min(1024 * 1024 * 1024 * 1024, Math.floor(body.content.accountQuotaBytes)),
          );
        }
      }
      ctx.persistSettings();
      ctx.realm.audit(account, 'gateway', 'settings', ctx.config.realm, undefined, 'ok', body as Record<string, unknown>);
      return ctx.reply(buildGatewayInfo(ctx));
    }
    if (req.method === 'POST' && path === '/admin/gateway/broadcast') {
      need('admin.gateway.broadcast');
      const body = (await req.json()) as { text: string };
      return ctx.reply(await ctx.realm.broadcastRealm(account, body.text));
    }
    if (req.method === 'POST' && path === '/admin/gateway/shutdown') {
      need('admin.gateway.lifecycle');
      const body = (await req.json().catch(() => ({}))) as { reason?: string };
      await ctx.realm.broadcastRealm(account, body.reason || 'Realm is shutting down for maintenance.');
      ctx.realm.audit(account, 'gateway', 'shutdown', ctx.config.realm, body.reason, 'ok');
      setTimeout(() => ctx.shutdownGateway(), 150);
      return ctx.reply({ ok: true });
    }

    // --- Servers ---
    if (req.method === 'GET' && path === '/admin/servers') {
      need('admin.servers.read');
      return ctx.reply({ items: buildServerEntries(ctx) });
    }
    if (req.method === 'POST' && path === '/admin/servers') {
      need('admin.servers.manage');
      const body = (await req.json()) as NodeConfig;
      check(body && typeof body === 'object' && !Array.isArray(body), 'Invalid server configuration');
      check(
        Array.isArray(body.zones ?? []) && Array.isArray(body.spaces ?? []),
        'Invalid zones',
      );
      expandLocations(body);
      check(typeof body.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.id), 'Invalid node id');
      check(!ctx.config.nodes.some((n) => n.id === body.id), 'Node id already exists');
      check(typeof body.host === 'string' && body.host.trim().length > 0, 'Invalid host');
      check(
        Number.isInteger(body.port) && body.port >= 1 && body.port <= 65535,
        'Invalid port',
      );
      let endpoint: URL | undefined;
      if (typeof body.endpoint === 'string') {
        try {
          endpoint = new URL(body.endpoint);
        } catch {
          endpoint = undefined;
        }
      }
      check(endpoint && /^https?:$/.test(endpoint.protocol), 'Invalid endpoint URL');
      check(
        body.zones.length > 0 || body.pocketHost !== undefined,
        'Node must define zones or pocketHost',
      );
      if (body.pocketHost !== undefined) {
        check(
          body.pocketHost === null ||
            (typeof body.pocketHost === 'object' &&
              Number.isInteger(body.pocketHost.capacity) &&
              body.pocketHost.capacity >= 1 &&
              body.pocketHost.capacity <= 128 &&
              body.pocketHost.idleSeconds >= 1),
          'Invalid pocket host policy',
        );
        if (body.pocketHost === null) delete body.pocketHost;
      }
      for (const z of body.zones) {
        check(z && typeof z === 'object' && !Array.isArray(z), 'Invalid zone');
        check(
          typeof z.id === 'string' &&
            /^[A-Za-z0-9_-]{1,64}$/.test(z.id) &&
            !z.id.startsWith('pd_'),
          `Invalid zone id: ${String(z?.id ?? '')}`,
        );
        check(typeof z.file === 'string' && z.file.trim().length > 0, `Invalid zone file for ${z.id}`);
        check(!ctx.realm.zoneConfigs.has(z.id), `Zone already exists: ${z.id}`);
      }
      check(
        new Set(body.zones.map((z) => z.id)).size === body.zones.length,
        'Duplicate zone id',
      );
      if (body.remoteKeyEnv !== undefined) {
        check(
          typeof body.remoteKeyEnv === 'string' &&
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(body.remoteKeyEnv),
          'Invalid remote key environment variable',
        );
      }
      const key = body.remoteKeyEnv ? process.env[body.remoteKeyEnv] : token();
      check(key && /^[\w.-]{32,256}$/.test(key), 'Missing or invalid node key');
      check(!ctx.keys.has(key), 'Duplicate node key');
      ctx.config.nodes.push(body);
      ctx.keys.set(key, body);
      ctx.nodeStates.set(body.id, {
        id: body.id,
        managed: !body.remoteKeyEnv,
        autoRestart: !body.remoteKeyEnv,
        manualStop: true,
        state: 'offline',
        restartCount: 0,
        logBuffer: [],
        logSeq: 0,
      });
      for (const z of body.zones) {
        ctx.realm.zoneConfigs.set(z.id, { nodeId: body.id, zone: z });
      }
      ctx.persistRealm();
      ctx.realm.audit(account, 'servers', 'create', body.id, undefined, 'ok', { endpoint: body.endpoint });
      return ctx.reply({ ok: true, server: buildServerEntries(ctx).find((s) => s.id === body.id) }, 201);
    }
    const srvMatch = path.match(/^\/admin\/servers\/([A-Za-z0-9_-]{1,64})(?:\/([^/]+))?$/);
    if (srvMatch) {
      const nodeId = srvMatch[1];
      const action = srvMatch[2];
      const node = ctx.config.nodes.find((n) => n.id === nodeId);
      if (!node) return ctx.reply({ error: 'Unknown server node' }, 404);

      if (!action && req.method === 'PATCH') {
        need('admin.servers.manage');
        const body = (await req.json()) as {
          host?: string;
          port?: number;
          endpoint?: string;
          autoRestart?: boolean;
          pocketHost?: { capacity: number; idleSeconds: number } | null;
        };
        if (typeof body.host === 'string' && body.host.trim()) node.host = body.host.trim();
        if (typeof body.port === 'number' && Number.isInteger(body.port) && body.port >= 1 && body.port <= 65535) {
          node.port = body.port;
        }
        if (body.endpoint !== undefined) {
          let endpoint: URL | undefined;
          if (typeof body.endpoint === 'string') {
            try {
              endpoint = new URL(body.endpoint);
            } catch {
              endpoint = undefined;
            }
          }
          check(endpoint && /^https?:$/.test(endpoint.protocol), 'Invalid endpoint URL');
          node.endpoint = body.endpoint;
        }
        if (body.pocketHost !== undefined) {
          const loaded = ctx.realm.listPocketHosts().find((h) => h.id === nodeId)?.loaded ?? 0;
          check(
            loaded <= (body.pocketHost?.capacity ?? 0),
            'Unload hosted pockets before reducing capacity',
          );
        }
        if (body.pocketHost === null) {
          delete node.pocketHost;
        } else if (body.pocketHost) {
          check(
            Number.isInteger(body.pocketHost.capacity) &&
              body.pocketHost.capacity >= 1 &&
              body.pocketHost.capacity <= 128 &&
              body.pocketHost.idleSeconds >= 1,
            'Invalid pocket host policy',
          );
          node.pocketHost = {
            capacity: body.pocketHost.capacity,
            idleSeconds: body.pocketHost.idleSeconds,
          };
        }
        const rt = ctx.nodeStates.get(nodeId);
        if (rt && typeof body.autoRestart === 'boolean') rt.autoRestart = body.autoRestart;
        ctx.persistRealm();
        if (body.pocketHost !== undefined && ctx.realm.nodes.has(nodeId)) {
          await ctx.callNode(nodeId, { op: 'syncPocketHost', pocketHost: node.pocketHost ?? null });
        }
        ctx.realm.audit(account, 'servers', 'edit', nodeId, undefined, 'ok', body as Record<string, unknown>);
        return ctx.reply({ ok: true, server: buildServerEntries(ctx).find((s) => s.id === nodeId) });
      }
      if (!action && req.method === 'DELETE') {
        need('admin.servers.manage');
        check(!ctx.realm.nodes.has(nodeId), 'Stop the node before removing its configuration');
        for (const z of node.zones) {
          const meta = ctx.realm.zoneConfigs.get(z.id);
          if (meta?.nodeId === nodeId) ctx.realm.zoneConfigs.delete(z.id);
        }
        ctx.config.nodes = ctx.config.nodes.filter((n) => n.id !== nodeId);
        for (const [k, v] of ctx.keys) if (v.id === nodeId) ctx.keys.delete(k);
        ctx.nodeStates.delete(nodeId);
        ctx.persistRealm();
        ctx.realm.audit(account, 'servers', 'delete', nodeId, undefined, 'ok');
        return ctx.reply({ ok: true });
      }
      if (action === 'start' && req.method === 'POST') {
        need('admin.servers.lifecycle');
        check(!node.remoteKeyEnv, 'Independently hosted remote nodes cannot be started by the gateway');
        ctx.startManagedNode(nodeId);
        ctx.realm.audit(account, 'servers', 'start', nodeId, undefined, 'ok');
        return ctx.reply({ ok: true });
      }
      if (action === 'stop' && req.method === 'POST') {
        need('admin.servers.lifecycle');
        const body = (await req.json().catch(() => ({}))) as { reason?: string };
        if (node.remoteKeyEnv) {
          const res = await ctx.callNode(nodeId, { op: 'adminShutdown', reason: body.reason || 'Node stopped by administrator' });
          check(res.ok, res.error ?? 'Node unavailable');
        } else {
          await ctx.stopManagedNode(nodeId, true);
        }
        ctx.realm.audit(account, 'servers', 'stop', nodeId, body.reason, 'ok');
        return ctx.reply({ ok: true });
      }
      if (action === 'restart' && req.method === 'POST') {
        need('admin.servers.lifecycle');
        check(!node.remoteKeyEnv, 'Independently hosted remote nodes cannot be restarted by the gateway');
        await ctx.restartManagedNode(nodeId);
        ctx.realm.audit(account, 'servers', 'restart', nodeId, undefined, 'ok');
        return ctx.reply({ ok: true });
      }
      if (action === 'announce' && req.method === 'POST') {
        need('admin.servers.announce');
        const body = (await req.json()) as { text: string };
        return ctx.reply(await ctx.realm.broadcastRealm(account, body.text, nodeId));
      }
      if (action === 'settings' && req.method === 'PATCH') {
        need('admin.servers.manage');
        const body = (await req.json()) as Partial<ServerSettings['server']> & { logLevel?: LogLevel };
        const res = await ctx.callNode(nodeId, { op: 'adminSettings', patch: body });
        check(res.ok, res.error ?? 'Node unavailable');
        ctx.realm.audit(account, 'servers', 'settings', nodeId, undefined, 'ok', body as Record<string, unknown>);
        return ctx.reply({ ok: true, data: res.data });
      }
    }

    // --- Worlds & Pocket Dimensions ---
    if (req.method === 'GET' && path === '/admin/worlds') {
      const ok = can(access, 'world.list') || can(access, 'admin.pockets.read') || can(access, 'admin.servers.read');
      if (!ok) return ctx.reply({ error: 'Access denied' }, 403);
      return ctx.reply({
        items: ctx.realm.listAllWorldsAdmin(account, access),
        capacity: ctx.realm.getPocketCapacitySummary(),
        pocketHosts: ctx.realm.listPocketHosts(),
      });
    }
    if (req.method === 'POST' && path === '/admin/pockets') {
      need('admin.pockets.manage');
      const body = (await req.json()) as {
        template: string;
        name: string;
        owner?: string;
        nodeId?: string;
        startNow?: boolean;
      };
      return ctx.reply(await ctx.realm.createPocketAdmin(account, body), 201);
    }
    const startPocketMatch = path.match(/^\/admin\/pockets\/([A-Za-z0-9_-]{1,64})\/start$/);
    if (startPocketMatch && req.method === 'POST') {
      need('admin.pockets.manage');
      const body = (await req.json().catch(() => ({}))) as { nodeId?: string };
      return ctx.reply(await ctx.realm.startPocketAdmin(account, startPocketMatch[1], body.nodeId));
    }
    const resetPocketMatch = path.match(/^\/admin\/pockets\/([A-Za-z0-9_-]{1,64})\/reset$/);
    if (resetPocketMatch && req.method === 'POST') {
      need('admin.pockets.manage');
      return ctx.reply(await ctx.realm.resetPocketAdmin(account, resetPocketMatch[1]));
    }
    const unloadMatch = path.match(/^\/admin\/pockets\/([A-Za-z0-9_-]{1,64})\/unload$/);
    if (unloadMatch && req.method === 'POST') {
      need('admin.pockets.manage');
      return ctx.reply(await ctx.realm.unloadPocketAdmin(account, unloadMatch[1]));
    }
    if (req.method === 'GET' && path === '/admin/pocket-templates') {
      need('admin.pockets.read');
      return ctx.reply({ items: ctx.realm.pockets.listTemplates() });
    }
    const tplMatch = path.match(/^\/admin\/pocket-templates\/([a-z0-9_-]{1,48})$/i);
    if (tplMatch && req.method === 'PUT') {
      need('admin.pockets.manage');
      const body = (await req.json()) as PocketTemplate;
      const saved = ctx.realm.pockets.upsertTemplate(tplMatch[1], body);
      ctx.persistRealm();
      ctx.realm.audit(account, 'pockets', 'template_upsert', tplMatch[1], undefined, 'ok');
      return ctx.reply(saved);
    }
    if (tplMatch && req.method === 'DELETE') {
      need('admin.pockets.manage');
      ctx.realm.pockets.deleteTemplate(tplMatch[1]);
      ctx.persistRealm();
      ctx.realm.audit(account, 'pockets', 'template_delete', tplMatch[1], undefined, 'ok');
      return ctx.reply({ ok: true });
    }

    // --- Console & Logs ---
    if (req.method === 'GET' && path === '/admin/logs') {
      need('admin.console.read');
      const target = url.searchParams.get('target') ?? 'gateway';
      const sinceSeq = Number(url.searchParams.get('sinceSeq')) || 0;
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 200));
      const level = (url.searchParams.get('level') || undefined) as LogLevel | undefined;
      if (target === 'gateway') {
        return ctx.reply({ target, items: ctx.log.getLogs(sinceSeq, limit, level) });
      }
      const rt = ctx.nodeStates.get(target);
      if (!rt) return ctx.reply({ error: 'Unknown log target' }, 404);
      const rank: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
      const minRank = level && level in rank ? rank[level] : 0;
      const items = rt.logBuffer.filter((e) => e.seq > sinceSeq && rank[e.level] >= minRank);
      return ctx.reply({ target, items: items.length > limit ? items.slice(-limit) : items });
    }
    if (req.method === 'POST' && path === '/admin/console') {
      need('admin.console.exec');
      const body = (await req.json()) as { target?: string; command?: string };
      const target = String(body.target ?? 'gateway').trim();
      const command = String(body.command ?? '').trim();
      check(command, 'Command cannot be empty');
      check(command.length <= 512, 'Command too long');
      let result: AdminConsoleResult;
      if (target === 'gateway') {
        result = await runGatewayConsole(ctx, account, access, command);
      } else {
        const res = await ctx.callNode(target, { op: 'adminConsole', actor: account, command, access });
        const payload = (res.data ?? {}) as { output?: string; lines?: string[] };
        result = {
          ok: Boolean(res.ok),
          target,
          output: payload.output ?? (res.ok ? 'OK' : ''),
          ...(payload.lines ? { lines: payload.lines } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      }
      ctx.realm.audit(
        account,
        'console',
        target,
        command.split(/\s+/)[0] ?? command,
        undefined,
        result.ok ? 'ok' : 'error',
        { command: redactConsoleCommand(command).slice(0, 200) },
      );
      return ctx.reply(result);
    }

    // --- Audit ---
    if (req.method === 'GET' && path === '/admin/audit') {
      need('admin.audit.read');
      const sp = url.searchParams;
      return ctx.reply(
        ctx.realm.listAudit({
          search: sp.get('search') ?? undefined,
          category: sp.get('category') ?? undefined,
          actor: sp.get('actor') ?? undefined,
          outcome: sp.get('outcome') ?? undefined,
          page: Number(sp.get('page')) || 1,
          pageSize: Number(sp.get('pageSize')) || 50,
        }),
      );
    }

    return ctx.reply({ error: 'Unknown admin endpoint' }, 404);
  } catch (e) {
    const err = e as Error & { status?: number };
    const status = err.status ?? (err.message === 'Access denied' || err.message === 'Session expired' ? 403 : 400);
    return ctx.reply({ error: err.message }, status);
  }
}

export function saveRealmFile(realmFile: string, config: Deployment) {
  writeFileSync(realmFile, JSON.stringify(config, null, 2), 'utf8');
}

export function saveSettingsFile(settingsPath: string | undefined, settings: ServerSettings) {
  if (!settingsPath) return;
  writeFileSync(settingsPath, stringifyServerSettings(settings), 'utf8');
}
