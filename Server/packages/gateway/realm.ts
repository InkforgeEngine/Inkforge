import { Pockets, type PocketRequest } from './pockets';
import { pocketRights } from '@inkforge/shared/permissions';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';
import { AccessStore, accountName } from './access';
import {
  can,
  canWorld,
  worldPermissions,
  type Access,
  type AccessRequest,
} from '@inkforge/shared/permissions';
import type { ServerWebSocket } from 'bun';
import { check, version, type Route, type WorldStatus } from '@inkforge/shared/protocol';
import type { MaintenanceRequest, WorldMaintenance, WorldSummary } from '@inkforge/shared/authoring';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
  resolveDatabasePath,
  type Logger,
  type ServerSettings,
} from '@inkforge/shared/settings';
import {
  token,
  type Command,
  type Result,
  type State,
  type Deployment,
  type NodeConfig,
  type AccessUpdate,
  type NodeAction,
  type NodeActionResult,
  type WorldStatEntry,
  type ZoneConfig,
} from '@inkforge/shared/deployment';

export type NodeLink = ServerWebSocket<{ config: NodeConfig; ready: boolean; last: number }>;
export type NodeDispatch = (node: NodeLink, action: NodeAction) => Promise<NodeActionResult>;
export type RealmOptions = {
  dataDir?: string;
  worldsDir?: string;
  settings?: ServerSettings['gateway'];
  logger?: Logger;
  callNode?: NodeDispatch;
};

export class MaintenanceValidationError extends Error {
  constructor(
    message: string,
    readonly diagnostics: string[],
  ) {
    super(message);
  }
}

type Reservation = { account: string; node: NodeLink; expires: number; state: State };
type AuthorTicket = { account: string; node: NodeLink; zone: string; expires: number };
type Owner = { account: string; node: NodeLink; zone: string; revoked?: boolean; grants: string };
type LifecycleRow = {
  zone: string;
  state: WorldStatus;
  revision: number;
  authored_hash: string | null;
  ends_at: number | null;
  reason: string | null;
  actor: string | null;
  updated_at: number;
};

const COUNTDOWN_MILESTONES = [300, 180, 120, 60, 30, 15, 10, 5, 4, 3, 2, 1];

export class Realm {
  private db: Database;
  readonly access: AccessStore;
  readonly pockets: Pockets;
  async dimensions(session: string, req: PocketRequest) {
    const { account, access } = this.authenticated(session);
    if (req.op === 'create') {
      const zone = await this.pockets.create(
        account,
        access,
        req,
        () => this.authenticated(session).access,
      );
      this.zoneConfigs.set(zone.id, { nodeId: '', zone });
      this.setLifecycle(zone.id, { state: 'online', revision: 1 });
    } else if (req.op === 'grant') {
      const user = this.pockets.grant(account, access, req);
      this.syncPocketAccess(user, req.id);
    } else check(req.op === 'list');
    const result = this.pockets.list(account, access);
    return {
      ...result,
      spaces: result.spaces.map((p) => ({
        ...p,
        state: this.getLifecycle(p.id).state,
        loaded: this.zones.has(p.id),
      })),
    };
  }
  private syncPocketAccess(user: string, id: string) {
    const z = this.pockets.entries.get(id);
    if (!z) return;
    const access = this.access.resolve(user);
    if (!pocketRights(z.space!, user, access).includes('visit')) {
      const key = this.occupied.get(user);
      if (key && this.owners.get(key)?.zone === id) this.revoke(user, false);
    }
    const node = this.zones.get(id);
    if (node && this.activeEditors.get(user)?.has(id)) {
      const permissions = worldPermissions(access, user, id, z.space);
      void this.callNode(node, {
        op: 'authorAccess',
        account: user,
        zone: id,
        permissions: permissions.read ? permissions : null,
        access,
      }).catch(() => {});
    }
  }
  private mounted = new Map<string, NodeLink>();
  private loading = new Map<string, Promise<void>>();
  private touched = new Map<string, number>();
  private async ensure(id: string): Promise<void> {
    const config = this.pockets.entries.get(id);
    if (!config) return;
    this.touched.set(id, Date.now());
    const pending = this.loading.get(id);
    if (pending) {
      await pending;
      return this.ensure(id);
    }
    if (this.zones.has(id)) return;
    const node = [...this.nodes.values()].find(
      (n) =>
        n.data.ready &&
        !n.data.config.remoteKeyEnv &&
        [...this.mounted.values()].filter((m) => m === n).length <
          (n.data.config.pocketHost?.capacity ?? 0),
    );
    check(node, 'No pocket hosting capacity available');
    this.mounted.set(id, node);
    const load = async () => {
      try {
        const lc = this.getLifecycle(id);
        const res = await this.callNode(node, {
          op: 'mountPocket',
          config,
          state: lc.state,
          revision: lc.revision,
          endsAt: lc.endsAt,
          reason: lc.reason,
        });
        if (!res.ok && res.error?.includes('timed out')) node.terminate();
        check(res.ok && node.data.ready, 'Pocket unavailable: ' + (res.error ?? 'host offline'));
        this.zones.set(id, node);
        this.zoneConfigs.get(id)!.nodeId = node.data.config.id;
        this.pushLifecycle(id);
      } catch (e) {
        this.mounted.delete(id);
        throw e;
      } finally {
        this.loading.delete(id);
      }
    };
    const work = load();
    this.loading.set(id, work);
    await work;
  }
  private unloadIdle(now: number) {
    for (const [id, node] of this.mounted) {
      if (this.loading.has(id) || this.activating.has(id)) continue;
      const stats = this.worldStats.get(id);
      if (
        stats?.players ||
        stats?.editors ||
        stats?.dirty ||
        [...this.owners.values()].some((o) => o.zone === id) ||
        [...this.authorTickets.values()].some((t) => t.zone === id) ||
        [...this.reservations.values()].some((r) => r.state.zone === id)
      ) {
        this.touched.set(id, now);
        continue;
      }
      if (now - (this.touched.get(id) ?? now) < node.data.config.pocketHost!.idleSeconds * 1000)
        continue;
      this.touched.set(id, now);
      const work = this.callNode(node, { op: 'unmountPocket', zone: id })
        .then((res) => {
          if (res.ok && this.mounted.get(id) === node) {
            this.mounted.delete(id);
            this.zones.delete(id);
            this.worldStats.delete(id);
            this.touched.delete(id);
            this.zoneConfigs.get(id)!.nodeId = '';
          } else if (res.error?.includes('timed out')) node.terminate();
        })
        .catch(() => node.terminate())
        .finally(() => this.loading.delete(id));
      this.loading.set(id, work);
    }
  }
  async openAuthor(session: string, id: string) {
    const { account, access } = this.authenticated(session);
    const space = this.pockets.entries.get(id)?.space;
    if (space) {
      check(
        canWorld(access, account, id, 'read', space) && this.getLifecycle(id).state === 'maintenance',
        'Access denied',
      );
      await this.ensure(id);
    }
    return this.requestAuthor(session, id);
  }
  async dispatch(node: NodeLink, c: Command) {
    if (c.op !== 'prepareTravel') return this.handle(node, c);
    const owner = this.owners.get(c.lease);
    check(
      owner &&
        owner.node === node &&
        !owner.revoked &&
        this.nodes.get(node.data.config.id) === node &&
        can(this.access.resolve(owner.account), 'server.travel') &&
        this.visit(owner.account, c.zone),
      'Access denied',
    );
    check(this.getLifecycle(c.zone).state !== 'maintenance', 'Destination in maintenance');
    await this.ensure(c.zone);
    check(this.zones.get(c.zone)?.data.ready, 'Destination unavailable');
    return true;
  }
  private visit(account: string, id: string) {
    if (!id.startsWith('pd_')) return true;
    const space = this.pockets.entries.get(id)?.space;
    return !!space && pocketRights(space, account, this.access.resolve(account)).includes('visit');
  }
  private revision: number;
  private settings: ServerSettings['gateway'];
  private log: Logger;
  private callNode: NodeDispatch;
  private sessions = new Map<string, { account: string; expires: number }>();
  private reservations = new Map<string, Reservation>();
  private authorTickets = new Map<string, AuthorTicket>();
  private owners = new Map<string, Owner>();
  private orphaned = new Map<string, number>();
  private occupied = new Map<string, string>();
  private zoneConfigs = new Map<string, { nodeId: string; zone: ZoneConfig }>();
  private worldStats = new Map<string, WorldStatEntry>();
  private activating = new Set<string>();
  private lastMilestone = new Map<string, number>();
  private activeEditors = new Map<string, Set<string>>();
  private closed = false;
  readonly nodes = new Map<string, NodeLink>();
  readonly zones = new Map<string, NodeLink>();

  constructor(
    readonly config: Deployment,
    options: RealmOptions = {},
  ) {
    this.settings = options.settings ?? DEFAULT_SERVER_SETTINGS.gateway;
    this.log = options.logger ?? createLogger('info');
    this.callNode = options.callNode ?? (async () => ({ ok: true }));
    const dbPath = resolveDatabasePath(options.dataDir ?? '.', config.database);
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS accounts(name TEXT PRIMARY KEY, hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS characters(realm TEXT, account TEXT, state TEXT NOT NULL, PRIMARY KEY(realm, account));
    CREATE TABLE IF NOT EXISTS player_data(
      realm TEXT NOT NULL,
      actor_key TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      section TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(realm, actor_key, section)
    );
    CREATE TABLE IF NOT EXISTS world_lifecycle(
      realm TEXT NOT NULL,
      zone TEXT NOT NULL,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL,
      authored_hash TEXT,
      ends_at INTEGER,
      reason TEXT,
      actor TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(realm, zone)
    );`);
    this.access = new AccessStore(this.db, config.realm);
    this.revision = this.access.revision;
    this.pockets = new Pockets(this.db, config, options.dataDir ?? '.', options.worldsDir ?? '.');
    for (const [id, zone] of this.pockets.entries) this.zoneConfigs.set(id, { nodeId: '', zone });

    const now = Date.now();
    for (const node of config.nodes) {
      for (const z of node.zones) {
        check(!z.id.startsWith('pd_'), 'Reserved pocket ID prefix');
        this.zoneConfigs.set(z.id, { nodeId: node.id, zone: z });
        this.db.run('INSERT OR IGNORE INTO world_lifecycle VALUES (?,?,?,?,?,?,?,?,?)', [
          config.realm,
          z.id,
          'online',
          1,
          null,
          null,
          null,
          null,
          now,
        ]);
      }
    }
    // Any scheduled closing deadline that already passed while stopped becomes maintenance immediately.
    const rows = this.db
      .query<LifecycleRow, [string]>('SELECT * FROM world_lifecycle WHERE realm=?')
      .all(config.realm);
    for (const row of rows) {
      if (row.state === 'closing' && row.ends_at !== null && row.ends_at <= now) {
        this.setLifecycle(row.zone, {
          state: 'maintenance',
          revision: row.revision,
          authoredHash: row.authored_hash ?? undefined,
          endsAt: undefined,
          reason: row.reason ?? 'Scheduled maintenance',
          actor: row.actor ?? undefined,
        });
      }
    }
  }

  private getLifecycle(zoneId: string): WorldMaintenance {
    const row = this.db
      .query<LifecycleRow, [string, string]>('SELECT * FROM world_lifecycle WHERE realm=? AND zone=?')
      .get(this.config.realm, zoneId);
    if (!row) {
      return { state: 'online', revision: 1, updatedAt: Date.now() };
    }
    return {
      state: row.state,
      revision: row.revision,
      authoredHash: row.authored_hash ?? undefined,
      endsAt: row.ends_at ?? undefined,
      reason: row.reason ?? undefined,
      actor: row.actor ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  private setLifecycle(
    zoneId: string,
    patch: {
      state: WorldStatus;
      revision: number;
      authoredHash?: string;
      endsAt?: number;
      reason?: string;
      actor?: string;
    },
  ) {
    const now = Date.now();
    this.db.run(
      `INSERT INTO world_lifecycle VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(realm, zone) DO UPDATE SET
         state=excluded.state,
         revision=excluded.revision,
         authored_hash=excluded.authored_hash,
         ends_at=excluded.ends_at,
         reason=excluded.reason,
         actor=excluded.actor,
         updated_at=excluded.updated_at`,
      [
        this.config.realm,
        zoneId,
        patch.state,
        patch.revision,
        patch.authoredHash ?? null,
        patch.endsAt ?? null,
        patch.reason ?? null,
        patch.actor ?? null,
        now,
      ],
    );
  }

  private maintenanceZones(): string[] {
    const out: string[] = [];
    for (const zoneId of this.zoneConfigs.keys()) {
      if (this.getLifecycle(zoneId).state === 'maintenance') out.push(zoneId);
    }
    return out;
  }

  private pushMaintenanceList() {
    const list = this.maintenanceZones();
    for (const node of this.nodes.values()) {
      if (!node.data.ready) continue;
      void this.callNode(node, { op: 'maintenanceList', zones: list }).catch(() => {});
    }
  }

  private pushLifecycle(zoneId: string) {
    const node = this.zones.get(zoneId);
    if (!node?.data.ready) return;
    const lc = this.getLifecycle(zoneId);
    void this.callNode(node, {
      op: 'lifecycleSync',
      zone: zoneId,
      state: lc.state,
      revision: lc.revision,
      authoredHash: lc.authoredHash,
      endsAt: lc.endsAt,
      reason: lc.reason,
    }).catch(() => {});
  }

  private summary(zoneId: string, account: string, access: Access): WorldSummary {
    const meta = this.zoneConfigs.get(zoneId)!;
    const lc = this.getLifecycle(zoneId);
    const stats = this.worldStats.get(zoneId) ?? { players: 0, editors: 0, dirty: false };
    const perms = worldPermissions(access, account, zoneId, meta.zone.space);
    return {
      id: zoneId,
      name: meta.zone.space?.pocket?.name ?? zoneId,
      node: meta.nodeId,
      state: lc.state,
      revision: lc.revision,
      authoredHash: lc.authoredHash,
      endsAt: lc.endsAt,
      reason: lc.reason,
      players: stats.players,
      editors: stats.editors,
      dirty: stats.dirty,
      permissions: perms,
      ...(meta.zone.space
        ? {
            space: {
              owner: meta.zone.space.owner,
              collaborators: meta.zone.space.collaborators,
              allowTerrain: meta.zone.space.allowTerrain,
              allowScripts: meta.zone.space.allowScripts,
              limits: meta.zone.space.limits,
              bounds: meta.zone.space.bounds,
            },
          }
        : {}),
    };
  }

  async authenticate(name: string, password: string, register: boolean) {
    check(
      typeof name === 'string' &&
        /^[a-zA-Z0-9_-]{3,32}$/.test(name) &&
        typeof password === 'string' &&
        password.length >= 10 &&
        password.length <= 128,
    );
    const account = accountName(name);
    check(account !== 'server');
    if (register) {
      check(this.config.registration);
      const hash = await Bun.password.hash(password, {
        algorithm: 'argon2id',
        memoryCost: 65536,
        timeCost: 3,
      });
      check(this.db.run('INSERT OR IGNORE INTO accounts VALUES (?,?)', [account, hash]).changes === 1);
    } else {
      const record = this.db
        .query<{ hash: string }, [string]>('SELECT hash FROM accounts WHERE name=?')
        .get(account);
      check(record && (await Bun.password.verify(password, record.hash)));
    }
    const access = this.access.resolve(account);
    check(can(access, 'account.login'));
    const session = token();
    this.sessions.set(session, {
      account,
      expires: Date.now() + this.settings.sessionTTLSeconds * 1000,
    });
    return { session, account, ...(can(access, 'account.read') ? access : {}) };
  }

  private authenticated(session: string) {
    const auth = this.sessions.get(session);
    check(auth && auth.expires > Date.now(), 'Session expired');
    const { account } = auth;
    const access = this.access.resolve(account);
    check(can(access, 'account.login'), 'Access denied');
    return { account, access };
  }

  profile(session: string) {
    const profile = this.authenticated(session);
    check(can(profile.access, 'account.read'), 'Access denied');
    return { account: profile.account, ...profile.access };
  }

  requireLibraryAccess(session: string, write: boolean) {
    const { account, access } = this.authenticated(session);
    const ok = write
      ? can(access, 'access.manage') || can(access, 'world.edit') || can(access, 'world.publish')
      : can(access, 'account.read') ||
        can(access, 'access.manage') ||
        can(access, 'world.read') ||
        can(access, 'world.edit');
    check(ok, 'Access denied');
    return { account, access };
  }

  configuredZones(): { id: string; file: string; state: WorldStatus }[] {
    return [...this.zoneConfigs.entries()]
      .filter(([, m]) => !m.zone.space?.pocket)
      .map(([id, meta]) => ({
        id,
        file: meta.zone.file,
        state: this.getLifecycle(id).state,
      }));
  }

  listWorlds(session: string): WorldSummary[] {
    const { account, access } = this.authenticated(session);
    const out: WorldSummary[] = [];
    for (const [zoneId, meta] of this.zoneConfigs) {
      const canSee =
        canWorld(access, account, zoneId, 'list', meta.zone.space) ||
        canWorld(access, account, zoneId, 'read', meta.zone.space) ||
        canWorld(access, account, zoneId, 'maintenance', meta.zone.space) ||
        canWorld(access, account, zoneId, 'publish', meta.zone.space);
      if (!canSee) continue;
      out.push(this.summary(zoneId, account, access));
    }
    return out;
  }

  requestAuthor(session: string, zoneId: string): Route {
    const { account, access } = this.authenticated(session);
    const meta = this.zoneConfigs.get(zoneId);
    check(meta, 'Unknown world');
    check(canWorld(access, account, zoneId, 'read', meta.zone.space), 'Access denied');
    const node = this.zones.get(zoneId);
    const freshness = Math.max(1000, this.settings.nodeHeartbeatTimeoutMs - 1000);
    check(node?.data.ready && Date.now() - node.data.last < freshness, 'World server unavailable');
    const ticket = token();
    this.authorTickets.set(ticket, {
      account,
      node,
      zone: zoneId,
      expires: Date.now() + this.settings.ticketTTLSeconds * 1000,
    });
    return { ticket, endpoint: node.data.config.endpoint, zone: zoneId };
  }

  private transitionToMaintenance(zoneId: string, reason?: string, actor?: string) {
    const lc = this.getLifecycle(zoneId);
    const finalReason = reason?.trim() || lc.reason || 'World entered maintenance';
    this.setLifecycle(zoneId, {
      state: 'maintenance',
      revision: lc.revision,
      authoredHash: lc.authoredHash,
      endsAt: undefined,
      reason: finalReason,
      actor: actor ?? lc.actor,
    });
    this.lastMilestone.delete(zoneId);
    // Drop pending gameplay reservations targeting this world.
    for (const [ticket, r] of this.reservations) {
      if (r.state.zone === zoneId) {
        this.reservations.delete(ticket);
        this.occupied.delete(r.account);
      }
    }
    this.pushMaintenanceList();
    this.pushLifecycle(zoneId);
    const node = this.zones.get(zoneId);
    if (node?.data.ready) {
      void this.callNode(node, {
        op: 'enterMaintenance',
        zone: zoneId,
        reason: finalReason,
      }).catch(() => {});
    }
    this.log.info('Maintenance', zoneId, finalReason);
  }

  async maintenanceAction(
    session: string,
    zoneId: string,
    req: MaintenanceRequest,
  ): Promise<WorldSummary> {
    const { account, access } = this.authenticated(session);
    const meta = this.zoneConfigs.get(zoneId);
    check(meta, 'Unknown world');
    if (meta.zone.space?.pocket && (req.op === 'online' || req.op === 'restart')) {
      check(canWorld(access, account, zoneId, 'publish', meta.zone.space), 'Access denied');
      await this.ensure(zoneId);
      this.authenticated(session);
    }
    const lc = this.getLifecycle(zoneId);

    check(!this.activating.has(zoneId), 'World activation in progress');
    switch (req.op) {
      case 'schedule': {
        check(canWorld(access, account, zoneId, 'maintenance', meta.zone.space), 'Access denied');
        check(lc.state !== 'maintenance', 'World is already in maintenance');
        check(
          Number.isFinite(req.delaySeconds) && req.delaySeconds >= 1 && req.delaySeconds <= 86400,
          'Notice period must be between 1 and 86400 seconds',
        );
        const endsAt = Date.now() + Math.round(req.delaySeconds) * 1000;
        const reason = req.reason?.trim() || 'Scheduled maintenance';
        this.setLifecycle(zoneId, {
          state: 'closing',
          revision: lc.revision,
          authoredHash: lc.authoredHash,
          endsAt,
          reason,
          actor: account,
        });
        this.lastMilestone.set(zoneId, Math.ceil(req.delaySeconds));
        this.pushLifecycle(zoneId);
        const node = this.zones.get(zoneId);
        if (node?.data.ready) {
          const secs = Math.ceil(req.delaySeconds);
          void this.callNode(node, {
            op: 'announce',
            zone: zoneId,
            state: 'closing',
            remainingSeconds: secs,
            message: `${reason} — maintenance begins in ${secs}s.`,
          }).catch(() => {});
        }
        return this.summary(zoneId, account, access);
      }

      case 'cancel': {
        check(canWorld(access, account, zoneId, 'maintenance', meta.zone.space), 'Access denied');
        check(lc.state === 'closing', 'No scheduled maintenance to cancel');
        this.setLifecycle(zoneId, {
          state: 'online',
          revision: lc.revision,
          authoredHash: lc.authoredHash,
          endsAt: undefined,
          reason: undefined,
          actor: account,
        });
        this.lastMilestone.delete(zoneId);
        this.pushLifecycle(zoneId);
        const node = this.zones.get(zoneId);
        if (node?.data.ready) {
          void this.callNode(node, {
            op: 'announce',
            zone: zoneId,
            state: 'online',
            message: 'Scheduled maintenance has been cancelled.',
          }).catch(() => {});
        }
        return this.summary(zoneId, account, access);
      }

      case 'enter': {
        check(canWorld(access, account, zoneId, 'maintenance', meta.zone.space), 'Access denied');
        if (lc.state !== 'maintenance') {
          this.transitionToMaintenance(zoneId, req.reason, account);
        }
        return this.summary(zoneId, account, access);
      }

      case 'restart':
      case 'online': {
        check(canWorld(access, account, zoneId, 'publish', meta.zone.space), 'Access denied');
        if (req.op === 'restart') {
          check(canWorld(access, account, zoneId, 'maintenance', meta.zone.space), 'Access denied');
          check(lc.state === 'online', 'Only an online world can be restarted');
        } else check(lc.state === 'maintenance', 'World is not in maintenance');
        const node = this.zones.get(zoneId);
        const freshness = Math.max(1000, this.settings.nodeHeartbeatTimeoutMs - 1000);
        check(node?.data.ready && Date.now() - node.data.last < freshness, 'World server unavailable');
        this.activating.add(zoneId);
        try {
          // Fence new admissions before requesting a reload. A failed reload stays offline.
          if (req.op === 'restart') this.transitionToMaintenance(zoneId, 'Zone restarting', account);
          const res = await this.callNode(node, { op: 'bringOnline', zone: zoneId });
          if (!res.ok) {
            throw new MaintenanceValidationError(
              res.error ?? 'World validation failed',
              res.diagnostics ?? [],
            );
          }
          this.setLifecycle(zoneId, {
            state: 'online',
            revision: res.revision ?? lc.revision,
            authoredHash: res.authoredHash ?? lc.authoredHash,
            endsAt: undefined,
            reason: undefined,
            actor: account,
          });
          this.pushMaintenanceList();
          this.pushLifecycle(zoneId);
          return this.summary(zoneId, account, access);
        } finally {
          this.activating.delete(zoneId);
        }
      }

      default:
        throw Error('Unknown maintenance operation');
    }
  }

  manage(session: string, command: AccessRequest) {
    // Check the actor and perform any write under the same SQLite writer lock.
    const result = this.db
      .transaction(() => {
        const { account, access } = this.authenticated(session);
        const requirePermission = (permission: string) =>
          check(can(access, permission), 'Access denied');
        switch (command.op) {
          case 'inspect':
            requirePermission('gm.inspect');
            return this.access.resolve(command.account);
          case 'kick': {
            requirePermission('gm.kick');
            const target = accountName(command.account);
            check(!can(this.access.resolve(target), 'admin.protected'), 'Access denied');
            this.revoke(target, true);
            console.info('Kick', account, target);
            return { account: target };
          }
          case 'roles':
            requirePermission('admin.roles.read');
            return this.access.roles();
          default:
            requirePermission('admin.access.manage');
            return this.access.edit(account, command);
        }
      })
      .immediate();
    this.refreshAccess();
    return result;
  }

  private notify(lease: string, owner: Owner, access: Access | null) {
    if (owner.revoked) return;
    if (!access) owner.revoked = true;
    const update: AccessUpdate = { lease, access };
    if (owner.node.send(JSON.stringify({ update })) === 0) owner.node.terminate();
  }

  private revoke(account: string, logout: boolean) {
    if (logout)
      for (const [key, auth] of this.sessions) if (auth.account === account) this.sessions.delete(key);
    const key = this.occupied.get(account);
    if (!key) return;
    if (this.reservations.delete(key)) this.occupied.delete(account);
    const owner = this.owners.get(key);
    if (owner) this.notify(key, owner, null);
  }

  private refreshAccess() {
    const revision = this.access.revision;
    if (revision === this.revision) return;
    let accounts = this.access.affected(this.revision, revision);
    if (!accounts) {
      accounts = new Set(this.occupied.keys());
      for (const auth of this.sessions.values()) accounts.add(auth.account);
      for (const acc of this.activeEditors.keys()) accounts.add(acc);
    }
    for (const account of accounts) {
      const access = this.access.resolve(account);
      const current = this.owners.get(this.occupied.get(account) ?? '');
      if (current && !this.visit(account, current.zone)) this.revoke(account, false);
      const login = can(access, 'account.login');
      // Push live authoring permission changes to any active remote editors.
      const zones = this.activeEditors.get(account);
      if (zones) {
        for (const zoneId of zones) {
          const meta = this.zoneConfigs.get(zoneId);
          const node = this.zones.get(zoneId);
          if (!meta || !node?.data.ready) continue;
          const allowed = login && canWorld(access, account, zoneId, 'read', meta.zone.space);
          void this.callNode(node, {
            op: 'authorAccess',
            account,
            zone: zoneId,
            permissions: allowed ? worldPermissions(access, account, zoneId, meta.zone.space) : null,
            access: allowed ? access : undefined,
          }).catch(() => {});
        }
      }
      if (!login || !can(access, 'server.connect')) {
        this.revoke(account, !login);
        continue;
      }
      const lease = this.occupied.get(account);
      if (!lease) continue;
      const owner = this.owners.get(lease);
      const grants = JSON.stringify(access);
      if (owner && owner.grants !== grants) {
        owner.grants = grants;
        this.notify(lease, owner, access);
      }
    }
    this.revision = revision;
  }

  async connect(session: string) {
    const { account } = this.authenticated(session);
    const state = this.savedLocation(account);
    if (
      this.visit(account, state.zone) &&
      this.pockets.entries.has(state.zone) &&
      this.getLifecycle(state.zone).state !== 'maintenance'
    )
      await this.ensure(state.zone);
    return this.enter(session);
  }
  private savedLocation(account: string): State {
    const row = this.db
      .query<{ state: string }, [string, string]>(
        'SELECT state FROM characters WHERE realm=? AND account=?',
      )
      .get(this.config.realm, account);
    return row ? JSON.parse(row.state) : { zone: this.config.start };
  }
  enter(session: string) {
    const { account, access } = this.authenticated(session);
    check(can(access, 'server.connect'), 'Access denied');
    check((this.orphaned.get(account) ?? 0) <= Date.now(), 'Previous connection expiring');
    check(!this.occupied.has(account), 'Character already connected');
    const state = this.savedLocation(account);
    return this.reserve(account, this.visit(account, state.zone) ? state : { zone: this.config.start });
  }

  private reserve(account: string, state: State): Route {
    check(this.visit(account, state.zone), 'Access denied');
    const lc = this.getLifecycle(state.zone);
    check(lc.state !== 'maintenance', 'World is currently in maintenance');
    const node = this.zones.get(state.zone);
    const freshness = Math.max(1000, this.settings.nodeHeartbeatTimeoutMs - 1000);
    check(node?.data.ready && Date.now() - node.data.last < freshness, 'Zone unavailable');
    const ticket = token();
    this.reservations.set(ticket, {
      account,
      node,
      state,
      expires: Date.now() + this.settings.ticketTTLSeconds * 1000,
    });
    this.occupied.set(account, ticket);
    return { ticket, endpoint: node.data.config.endpoint, zone: state.zone };
  }

  private loadPlayerData(account: string): Record<string, unknown> {
    const rows = this.db
      .query<{ section: string; value: string }, [string, string]>(
        'SELECT section, value FROM player_data WHERE realm=? AND actor_key=?',
      )
      .all(this.config.realm, account.toLowerCase());
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      try {
        out[row.section] = JSON.parse(row.value);
      } catch {
        // Skip corrupt section entry rather than blocking login.
      }
    }
    return out;
  }

  private commitPlayerData(account: string, sections: Record<string, unknown>) {
    const actorKey = account.toLowerCase();
    const encoded = JSON.stringify(sections);
    check(Buffer.byteLength(encoded) <= 512 * 1024, 'Realm playerData exceeds 512 KiB limit');
    const now = Date.now();
    this.db.run('DELETE FROM player_data WHERE realm=? AND actor_key=?', [this.config.realm, actorKey]);
    const insert = this.db.prepare(
      'INSERT INTO player_data(realm, actor_key, actor_id, section, value, updated_at) VALUES (?,?,?,?,?,?)',
    );
    for (const [section, value] of Object.entries(sections)) {
      if (value === undefined || value === null) continue;
      insert.run(this.config.realm, actorKey, account, section, JSON.stringify(value), now);
    }
  }

  private commit(account: string, state: State, playerData?: Record<string, unknown>) {
    if (playerData === undefined) {
      this.db.run(
        'INSERT INTO characters VALUES (?,?,?) ON CONFLICT(realm,account) DO UPDATE SET state=excluded.state',
        [this.config.realm, account, JSON.stringify(state)],
      );
      return;
    }
    const tx = this.db.transaction(() => {
      this.db.run(
        'INSERT INTO characters VALUES (?,?,?) ON CONFLICT(realm,account) DO UPDATE SET state=excluded.state',
        [this.config.realm, account, JSON.stringify(state)],
      );
      this.commitPlayerData(account, playerData);
    });
    tx();
  }

  handle(node: NodeLink, c: Command): Result {
    const { config } = node.data;
    check(this.nodes.get(config.id) === node);
    if (c.op === 'prepareTravel') throw Error('Use asynchronous dispatch');
    if (c.op === 'ready') {
      check((c.capacity ?? 0) === (config.pocketHost?.capacity ?? 0), 'Pocket capacity mismatch');
      check(
        !node.data.ready &&
          c.version === version &&
          c.zones.length === config.zones.length &&
          config.zones.every((z) => c.zones.includes(z.id)),
      );
      node.data.ready = true;
      for (const { id } of config.zones) {
        this.zones.set(id, node);
      }
      this.log.info('Ready', config.id, c.zones);
      // Push authoritative lifecycle state to the newly connected node.
      queueMicrotask(() => {
        if (this.closed || !node.data.ready) return;
        void this.callNode(node, {
          op: 'maintenanceList',
          zones: this.maintenanceZones(),
        }).catch(() => {});
        for (const { id } of config.zones) this.pushLifecycle(id);
      });
      return true;
    }
    check(node.data.ready);
    if (c.op === 'pulse') return true;
    if (c.op === 'worldSaved') {
      check(this.zones.get(c.zone) === node, 'Wrong node for world');
      const lc = this.getLifecycle(c.zone);
      this.setLifecycle(c.zone, {
        ...lc,
        revision: Math.max(lc.revision, c.revision),
        authoredHash: c.authoredHash,
      });
      return true;
    }
    if (c.op === 'worldStats') {
      for (const [zoneId, entry] of Object.entries(c.stats)) {
        if (this.zones.get(zoneId) === node) this.worldStats.set(zoneId, entry);
      }
      return true;
    }
    if (c.op === 'claimAuthor') {
      const t = this.authorTickets.get(c.ticket);
      check(t && t.node === node && t.expires > Date.now(), 'Invalid author ticket');
      this.authorTickets.delete(c.ticket);
      const access = this.access.resolve(t.account);
      const meta = this.zoneConfigs.get(t.zone)!;
      check(
        can(access, 'account.login') && canWorld(access, t.account, t.zone, 'read', meta.zone.space),
        'Access denied',
      );
      let set = this.activeEditors.get(t.account);
      if (!set) this.activeEditors.set(t.account, (set = new Set()));
      set.add(t.zone);
      return {
        account: t.account,
        zone: t.zone,
        access,
        permissions: worldPermissions(access, t.account, t.zone, meta.zone.space),
        ...(meta.zone.space ? { space: meta.zone.space } : {}),
      };
    }
    if (c.op === 'claim') {
      const r = this.reservations.get(c.ticket);
      check(r && r.node === node && r.expires > Date.now() && this.occupied.get(r.account) === c.ticket);
      const { account, state } = r,
        lease = token();
      const access = this.access.resolve(account);
      check(can(access, 'account.login') && can(access, 'server.connect'));
      const lc = this.getLifecycle(state.zone);
      check(lc.state !== 'maintenance', 'World is currently in maintenance');
      check(this.visit(account, state.zone), 'Access denied');
      this.commit(account, state);
      this.reservations.delete(c.ticket);
      this.occupied.set(account, lease);
      this.owners.set(lease, { account, node, zone: state.zone, grants: JSON.stringify(access) });
      return { lease, account, state, access, playerData: this.loadPlayerData(account) };
    }
    const owner = this.owners.get(c.lease);
    check(
      owner &&
        owner.node === node &&
        c.state.zone === owner.zone &&
        this.occupied.get(owner.account) === c.lease,
    );
    check(c.op === 'save' || c.op === 'release' || c.op === 'transfer');
    const { account } = owner;
    if (c.op === 'transfer') {
      const access = this.access.resolve(account);
      check(
        !owner.revoked &&
          can(access, 'account.login') &&
          can(access, 'server.connect') &&
          can(access, 'server.travel'),
      );
      const destLc = this.getLifecycle(c.destination!.zone);
      check(destLc.state !== 'maintenance', 'Destination world is currently in maintenance');
    }
    this.commit(account, c.state, c.playerData);
    if (c.op === 'save') return true;
    const route = c.op === 'transfer' ? this.reserve(account, c.destination!) : undefined;
    this.owners.delete(c.lease);
    if (!route) this.occupied.delete(account);
    return route ?? true;
  }

  drop(node: NodeLink) {
    if (this.nodes.get(node.data.config.id) !== node) return;
    this.log.warn('Offline', node.data.config.id);
    node.data.ready = false;
    for (const [id, n] of this.mounted)
      if (n === node) {
        this.mounted.delete(id);
        this.worldStats.delete(id);
        this.touched.delete(id);
        this.zoneConfigs.get(id)!.nodeId = '';
      }
    this.nodes.delete(node.data.config.id);
    const grace = Math.max(1000, this.settings.nodeHeartbeatTimeoutMs - 3000);
    for (const [id, n] of this.zones) if (n === node) this.zones.delete(id);
    for (const [key, o] of this.owners)
      if (o.node === node) {
        this.owners.delete(key);
        this.occupied.delete(o.account);
        this.orphaned.set(o.account, node.data.last + grace);
      }
    for (const [key, r] of this.reservations)
      if (r.node === node) {
        this.reservations.delete(key);
        this.occupied.delete(r.account);
      }
    for (const [key, t] of this.authorTickets) if (t.node === node) this.authorTickets.delete(key);
  }

  sweep(now = Date.now()) {
    this.refreshAccess();
    this.unloadIdle(now);
    for (const [account, deadline] of this.orphaned) if (now >= deadline) this.orphaned.delete(account);
    for (const [key, s] of this.sessions) if (now >= s.expires) this.sessions.delete(key);
    for (const [key, r] of this.reservations)
      if (now >= r.expires) {
        this.occupied.delete(r.account);
        this.reservations.delete(key);
      }
    for (const [key, t] of this.authorTickets) if (now >= t.expires) this.authorTickets.delete(key);

    // Server-managed maintenance countdowns continue even if Studio disconnects.
    for (const zoneId of this.zoneConfigs.keys()) {
      const lc = this.getLifecycle(zoneId);
      if (lc.state !== 'closing' || lc.endsAt === undefined) continue;
      const remaining = Math.ceil((lc.endsAt - now) / 1000);
      if (remaining <= 0) {
        this.transitionToMaintenance(zoneId, lc.reason, lc.actor);
        continue;
      }
      const prev = this.lastMilestone.get(zoneId) ?? Infinity;
      const hit = COUNTDOWN_MILESTONES.find((m) => remaining <= m && prev > m);
      if (hit !== undefined) {
        this.lastMilestone.set(zoneId, hit);
        const node = this.zones.get(zoneId);
        if (node?.data.ready) {
          void this.callNode(node, {
            op: 'announce',
            zone: zoneId,
            state: 'closing',
            remainingSeconds: remaining,
            message: `${lc.reason ?? 'Scheduled maintenance'} — ${remaining}s remaining.`,
          }).catch(() => {});
        }
      }
    }

    for (const n of this.nodes.values())
      if (now - n.data.last > this.settings.nodeHeartbeatTimeoutMs) {
        this.drop(n);
        n.terminate();
      }
  }

  close() {
    this.closed = true;
    this.db.close();
  }
}
