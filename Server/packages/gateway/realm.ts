import { Pockets, type PocketRequest } from './pockets';
import { ContentRepository } from './content';
import { WorldRepository } from './worlds';
import { GatewayError, badRequest, forbidden, notFound } from './errors';
import { pocketRights } from '@inkforge/shared/permissions';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { AccessStore, accountName } from './access';
import {
  can,
  canAuthorContent,
  canAssignAppearance,
  canWorld,
  worldPermissions,
  type Access,
  type AccessRequest,
} from '@inkforge/shared/permissions';
import type { ServerWebSocket } from 'bun';
import { check, version, type Route, type WorldStatus } from '@inkforge/shared/protocol';
import type { MaintenanceRequest, WorldMaintenance, WorldSummary } from '@inkforge/shared/authoring';
import type {
  ContentAccessRequest,
  ContentCommitRequest,
  ContentDuplicateRequest,
  ContentListQuery,
  ContentListResponse,
  ContentCatalogResponse,
  ContentOperatorRestrictionsRequest,
  ContentResourceDetail,
  NodeWorldSummary,
  RuntimeEnvironmentResponse,
} from '@inkforge/shared/content';
import type { ExportPolicy } from '../../../src/resources/catalog';
import type { Descriptor, Ref, ResourceId } from '../../../src/resources/catalog';
import { reference, resolveResourceId, resourceId, sha256 } from '../../../src/resources/catalog';
import type { ModelRepresentation } from '../../../src/engine/representation';
import {
  APPEARANCE_KINDS,
  resolveInlineAppearance,
  resolveRepresentationAssignment,
} from './appearances';
import type {
  AdminAppearanceSummary,
  AppearanceId,
  RuntimeAppearanceResponse,
} from '@inkforge/shared/appearance';
import { decode } from '../../../src/engine/world';
import { clientEnvironmentDocument } from '../../../src/resources/project';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
  resolveDatabasePath,
  type Logger,
  type ServerSettings,
} from '@inkforge/shared/settings';
import type {
  AdminAccountDetail,
  AdminAccountSummary,
  AdminAuditEntry,
  AdminBanRecord,
  AdminPlayerEntry,
  AdminWorldEntry,
  PaginatedResult,
} from '@inkforge/shared/admin';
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
  type PocketTemplate,
  type WorldStatEntry,
  type ZoneConfig,
} from '@inkforge/shared/deployment';

function authorSpace(space: NonNullable<ZoneConfig['space']>) {
  if (!space.pocket) return space;
  return { ...space, pocket: { ...space.pocket, grants: {} } };
}

export type NodeLink = ServerWebSocket<{ config: NodeConfig; ready: boolean; last: number }>;
export type NodeDispatch = (node: NodeLink, action: NodeAction) => Promise<NodeActionResult>;
export type RealmOptions = {
  engineResources?: readonly import('../../../src/resources/catalog').Descriptor[];
  dataDir?: string;
  worldsDir?: string;
  assetsDir?: string;
  contentDir?: string;
  settings?: ServerSettings['gateway'];
  content?: ServerSettings['content'];
  logger?: Logger;
  callNode?: NodeDispatch;
  nodeKey?: (key: string) => NodeConfig | undefined;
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
type AppearanceRow = {
  realm: string;
  account: string;
  appearance_id: string;
  representation: string;
  dependencies: string;
  client: string;
  source: string | null;
  origin: 'zone-default' | 'assignment';
  created_by: string;
  created_at: number;
  updated_at: number;
};
type EntityAppearanceRow = {
  realm: string;
  appearance_id: string;
  world_id: string;
  world_revision: string;
  representation: string;
  dependencies: string;
  client: string;
  created_at: number;
};
type AuthorTicket = {
  account: string;
  node: NodeLink;
  zone: string;
  expires: number;
  session?: string;
};
type Owner = {
  visibleLeases?: Set<string>;
  account: string;
  node: NodeLink;
  zone: string;
  revoked?: boolean;
  grants: string;
  /** Exact environment revision the player was admitted to host. */
  environmentRevision?: string;
};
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
  readonly content: ContentRepository;
  readonly worlds: WorldRepository;
  private readonly nodeKeyResolver?: (key: string) => NodeConfig | undefined;
  private readonly assetsDir: string;
  private readonly worldsDir: string;
  private readonly authorTokens = new Map<
    string,
    { account: string; zone: string; session: string; expires: number; node: NodeLink }
  >();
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
      if (user !== account) {
        const lease = this.occupied.get(user);
        const host = lease ? this.owners.get(lease) : undefined;
        if (host?.node.data.ready) {
          const spaceName = this.pockets.entries.get(req.id)?.space?.pocket?.name ?? req.id;
          const text = req.rights.length
            ? `${account} shared "${spaceName}" with you (${req.rights.join(', ')}). Open Online → Dimensions → Shared with me.`
            : `${account} removed your access to "${spaceName}".`;
          void this.callNode(host.node, {
            op: 'adminMessage',
            account: user,
            sender: 'System',
            channel: 'system',
            text,
          }).catch(() => {});
        }
      }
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
    check(!this.mounted.has(id), 'Pocket assignment is busy');
    const node = [...this.nodes.values()].find(
      (n) =>
        n.data.ready &&
        [...this.mounted.values()].filter((m) => m === n).length <
          (n.data.config.pocketHost?.capacity ?? 0),
    );
    check(node, 'No pocket hosting capacity available');
    this.worlds.closePocket(id);
    this.mounted.set(id, node);
    const load = async () => {
      try {
        const lc = this.getLifecycle(id);
        const res = await this.callNode(node, {
          op: 'mountPocket',
          config: { ...config, file: '' },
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
        if (this.mounted.get(id) === node) this.mounted.delete(id);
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
            this.worlds.closePocket(id);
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
  readonly startedAt = Date.now();
  readonly sessions = new Map<string, { account: string; expires: number; createdAt: number }>();
  private reservations = new Map<string, Reservation>();
  private authorTickets = new Map<string, AuthorTicket>();
  private owners = new Map<string, Owner>();
  private orphaned = new Map<string, number>();
  private occupied = new Map<string, string>();
  readonly zoneConfigs = new Map<string, { nodeId: string; zone: ZoneConfig }>();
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
    CREATE TABLE IF NOT EXISTS cleared_appearances(
      realm TEXT NOT NULL, account TEXT NOT NULL, PRIMARY KEY(realm, account)
    );
    CREATE TABLE IF NOT EXISTS character_appearances(
      realm TEXT NOT NULL,
      account TEXT NOT NULL,
      appearance_id TEXT NOT NULL,
      representation TEXT NOT NULL,
      dependencies TEXT NOT NULL,
      client TEXT NOT NULL,
      source TEXT,
      origin TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(realm, account),
      UNIQUE(realm, appearance_id)
    );
    CREATE TABLE IF NOT EXISTS entity_appearances(
      realm TEXT NOT NULL,
      appearance_id TEXT NOT NULL,
      world_id TEXT NOT NULL,
      world_revision TEXT NOT NULL,
      representation TEXT NOT NULL,
      dependencies TEXT NOT NULL,
      client TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(realm, appearance_id)
    );
    CREATE INDEX IF NOT EXISTS idx_entity_appearances_world
      ON entity_appearances(realm, world_id, world_revision);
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
    );
    CREATE TABLE IF NOT EXISTS account_bans(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      realm TEXT NOT NULL,
      account TEXT NOT NULL,
      reason TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      revoked_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bans_account ON account_bans(realm, account);
    CREATE TABLE IF NOT EXISTS admin_audit(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      realm TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      actor TEXT NOT NULL,
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      reason TEXT,
      outcome TEXT NOT NULL,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_realm_ts ON admin_audit(realm, timestamp DESC);`);
    // Additive columns on accounts (safe when upgrading an existing database).
    const cols = new Set(
      this.db
        .query<{ name: string }, []>('PRAGMA table_info(accounts)')
        .all()
        .map((c) => c.name),
    );
    if (!cols.has('created_at')) this.db.exec('ALTER TABLE accounts ADD COLUMN created_at INTEGER');
    if (!cols.has('last_login_at')) this.db.exec('ALTER TABLE accounts ADD COLUMN last_login_at INTEGER');
    if (!cols.has('last_seen_at')) this.db.exec('ALTER TABLE accounts ADD COLUMN last_seen_at INTEGER');
    if (!cols.has('status')) this.db.exec("ALTER TABLE accounts ADD COLUMN status TEXT DEFAULT 'active'");
    if (!cols.has('note')) this.db.exec('ALTER TABLE accounts ADD COLUMN note TEXT');
    this.access = new AccessStore(this.db, config.realm);
    this.revision = this.access.revision;
    this.content = new ContentRepository(
      this.db,
      config.realm,
      options.contentDir ?? join(options.dataDir ?? '.', 'data', 'content'),
      options.content ?? DEFAULT_SERVER_SETTINGS.content,
      (actor, action, target, details) =>
        this.audit(actor, 'content', action, target, undefined, 'ok', details),
      options.engineResources,
    );
    this.worlds = new WorldRepository(
      this.db,
      config.realm,
      options.contentDir ?? join(options.dataDir ?? '.', 'data', 'content'),
      this.content,
      options.engineResources,
    );
    this.pockets = new Pockets(
      this.db,
      config,
      options.dataDir ?? '.',
      options.worldsDir ?? '.',
      this.worlds,
    );
    this.nodeKeyResolver = options.nodeKey;
    this.assetsDir = options.assetsDir ?? join(options.dataDir ?? '.', 'assets');
    this.worldsDir = options.worldsDir ?? join(options.dataDir ?? '.', 'worlds');
    for (const [id, zone] of this.pockets.entries) this.zoneConfigs.set(id, { nodeId: '', zone });

    const now = Date.now();
    for (const node of config.nodes) {
      for (const z of node.zones) {
        check(!z.id.startsWith('pd_'), 'Reserved pocket ID prefix');
        check(!this.zoneConfigs.has(z.id), `Duplicate zone id: ${z.id}`);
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
      const now = Date.now();
      check(
        this.db.run(
          "INSERT OR IGNORE INTO accounts(name, hash, created_at, last_login_at, last_seen_at, status) VALUES (?,?,?,?,?,'active')",
          [account, hash, now, now, now],
        ).changes === 1,
      );
    } else {
      const record = this.db
        .query<{ hash: string; status?: string }, [string]>('SELECT hash, status FROM accounts WHERE name=?')
        .get(account);
      check(record && (await Bun.password.verify(password, record.hash)));
      check(record.status !== 'disabled', 'Account disabled');
      const now = Date.now();
      this.db.run('UPDATE accounts SET last_login_at=?, last_seen_at=? WHERE name=?', [now, now, account]);
    }
    const ban = this.activeBan(account);
    if (ban) {
      const exp = ban.expiresAt ? ` until ${new Date(ban.expiresAt).toISOString()}` : ' (permanent)';
      throw Error(`Account banned${exp}: ${ban.reason}`);
    }
    const access = this.access.resolve(account);
    check(can(access, 'account.login'));
    const session = token();
    const now = Date.now();
    const expiresAt = now + this.settings.sessionTTLSeconds * 1000;
    this.sessions.set(session, {
      account,
      createdAt: now,
      expires: expiresAt,
    });
    return { session, account, expiresAt, ...(can(access, 'account.read') ? access : {}) };
  }

  authenticated(session: string) {
    const auth = this.sessions.get(session);
    if (!auth || auth.expires <= Date.now()) {
      if (auth) this.sessions.delete(session);
      throw new GatewayError(401, 'session_expired', 'Session expired');
    }
    const { account } = auth;
    if (this.activeBan(account)) throw new GatewayError(403, 'forbidden', 'Account banned');
    const accRow = this.db.query<{ status?: string }, [string]>('SELECT status FROM accounts WHERE name=?').get(account);
    if (!accRow || accRow.status === 'disabled') {
      throw new GatewayError(403, 'forbidden', 'Account disabled');
    }
    const access = this.access.resolve(account);
    if (!can(access, 'account.login')) throw new GatewayError(403, 'forbidden', 'Access denied');
    return { account, access };
  }

  async initialize() {
    if (this.closed) return;
    const configs = [...this.zoneConfigs.values()].map((entry) => entry.zone);
    const result = await this.worlds.migrateLegacy({
      assetsDir: this.assetsDir,
      worldsDir: this.worldsDir,
      zones: configs,
    });
    if (result.packs || result.worlds) {
      this.log.info(
        'Legacy content migrated',
        `${result.packs} packs, ${result.resources} resources, ${result.worlds} worlds`,
      );
    }
    for (const diagnostic of result.diagnostics) this.log.warn('Content migration', diagnostic);
  }

  private nodeByKey(key: string): NodeConfig {
    const node = this.nodeKeyResolver?.(key);
    if (!node) throw new GatewayError(403, 'node_forbidden', 'Invalid node credentials');
    return node;
  }

  private assertNodeAssigned(node: NodeConfig, worldId: string) {
    const configured = node.zones.some((zone) => zone.id === worldId);
    const live = this.pockets.entries.has(worldId)
      ? this.mounted.get(worldId)?.data.config.id === node.id
      : this.zoneConfigs.get(worldId)?.nodeId === node.id;
    if (!configured && !live) {
      throw new GatewayError(403, 'node_forbidden', `Node ${node.id} is not assigned environment ${worldId}`);
    }
  }

  assignedPocket(key: string, id: string) {
    const node = this.nodeByKey(key);
    if (this.mounted.get(id)?.data.config.id !== node.id)
      throw new GatewayError(403, 'node_forbidden', 'Pocket is not assigned to this host');
    return this.pockets;
  }

  nodeWorlds(key: string): { worlds: NodeWorldSummary[] } {
    const node = this.nodeByKey(key);
    const assigned = new Set(node.zones.map((zone) => zone.id));
    for (const [id, meta] of this.zoneConfigs) {
      if (meta.nodeId === node.id) assigned.add(id);
    }
    return {
      worlds: this.worlds.summaries().filter((summary) => assigned.has(summary.id)),
    };
  }

  nodeWorldBundle(key: string, worldId: string, mode: 'current' | 'published' | string) {
    const node = this.nodeByKey(key);
    this.assertNodeAssigned(node, worldId);
    return this.worlds.bundleFor(worldId, mode);
  }

  nodeWorldDocument(key: string, worldId: string, revision: string) {
    const node = this.nodeByKey(key);
    this.assertNodeAssigned(node, worldId);
    return this.worlds.documentBytes(worldId, revision);
  }

  nodeResourceBytes(
    key: string,
    worldId: string,
    worldRevision: string,
    resourceId: string,
    revision: string,
  ): { bytes: Uint8Array<ArrayBuffer>; descriptor: Descriptor } {
    const node = this.nodeByKey(key);
    this.assertNodeAssigned(node, worldId);
    const descriptor = this.worlds.assertResourceInEnvironment(worldId, worldRevision, {
      id: resourceId as ResourceId,
      revision,
    });
    const data = this.content.readRevisionSystem(resourceId, revision);
    return { bytes: data.bytes, descriptor };
  }

  private pruneAuthorDrafts() {
    this.worlds.closeDraftsExcept(new Set([...this.authorTokens.values()].map((token) => token.zone)));
  }

  private authorSaveActor(key: string, worldId: string, authorToken: string) {
    const node = this.nodeByKey(key);
    this.assertNodeAssigned(node, worldId);
    const token = this.authorTokens.get(authorToken);
    const liveSession = token ? this.sessions.get(token.session) : undefined;
    if (
      !token ||
      token.node.data.config.id !== node.id ||
      !liveSession ||
      liveSession.account !== token.account ||
      liveSession.expires <= Date.now() ||
      token.zone !== worldId ||
      token.expires <= Date.now()
    ) {
      this.authorTokens.delete(authorToken);
      this.pruneAuthorDrafts();
      throw new GatewayError(403, 'author_forbidden', 'Authoring session expired');
    }
    const account = token.account;
    if (this.activeBan(account)) {
      throw new GatewayError(403, 'author_forbidden', 'Account banned');
    }
    const status = this.db
      .query<{ status?: string }, [string]>('SELECT status FROM accounts WHERE name=?')
      .get(account);
    if (!status || status.status === 'disabled') {
      throw new GatewayError(403, 'author_forbidden', 'Access denied');
    }
    const access = this.access.resolve(account);
    if (!can(access, 'account.login')) {
      throw new GatewayError(403, 'author_forbidden', 'Access denied');
    }
    const meta = this.zoneConfigs.get(worldId);
    if (!meta) throw new GatewayError(404, 'not_found', 'Unknown world');
    const perms = worldPermissions(access, account, worldId, meta.zone.space);
    if (!perms.read || !perms.save) {
      throw new GatewayError(403, 'author_forbidden', 'Access denied');
    }
    return { account, access, config: meta.zone };
  }

  validateNodeSave(key: string, worldId: string, authorToken: string) {
    this.authorSaveActor(key, worldId, authorToken);
  }

  async validatePocketEdit(key: string, worldId: string, token: string, bytes: Uint8Array<ArrayBuffer>) {
    const actor = this.authorSaveActor(key, worldId, token);
    try { await this.worlds.validatePocketEdit(actor.config, actor, bytes); }
    catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError(400, 'invalid_pocket', (error as Error).message);
    }
    this.authorSaveActor(key, worldId, token);
  }

  async nodeSaveDocument(
    key: string,
    worldId: string,
    authorToken: string,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    const actor = this.authorSaveActor(key, worldId, authorToken);
    if (actor.config.space?.pocket) {
      await this.worlds.validatePocketEdit(actor.config, actor, bytes, true);
      this.authorSaveActor(key, worldId, authorToken);
    }
    const saved = await this.worlds.saveRevision({
      worldId,
      bytes,
      config: actor.config,
      createdBy: actor.account,
      actor: { account: actor.account, access: actor.access },
    });
    this.worlds.closePocket(worldId);
    return saved;
  }

  contentAuth(session: string, requireAuthor = false) {
    const actor = this.authenticated(session);
    if (requireAuthor && !canAuthorContent(actor.access)) {
      throw new GatewayError(403, 'forbidden', 'Access denied');
    }
    return actor;
  }

  profile(session: string) {
    const profile = this.authenticated(session);
    check(can(profile.access, 'account.read'), 'Access denied');
    return { account: profile.account, ...profile.access };
  }

  requireLibraryAccess(session: string, write: boolean) {
    const { account, access } = this.authenticated(session);
    const ok = write
      ? can(access, 'admin.access.manage') || can(access, 'world.edit') || can(access, 'world.publish')
      : can(access, 'account.read') ||
        can(access, 'admin.access.manage') ||
        can(access, 'world.read') ||
        can(access, 'world.edit');
    check(ok, 'Access denied');
    return { account, access };
  }

  async contentPutBlob(session: string, bytes: Uint8Array, sha256: string) {
    const actor = this.authenticated(session);
    return this.content.putBlob(actor, bytes, sha256);
  }

  async contentCommit(session: string, input: ContentCommitRequest): Promise<ContentResourceDetail> {
    const actor = this.authenticated(session);
    return this.content.commit(actor, input);
  }

  async contentDuplicate(
    session: string,
    id: string,
    body: ContentDuplicateRequest,
  ): Promise<ContentResourceDetail> {
    const actor = this.authenticated(session);
    return this.content.duplicate(actor, id, body);
  }

  async contentPublish(
    session: string,
    id: string,
    revision?: string,
  ): Promise<ContentResourceDetail> {
    const actor = this.authenticated(session);
    return this.content.publish(actor, id, revision);
  }

  contentList(session: string, query: ContentListQuery = {}): Promise<ContentListResponse> {
    const actor = this.authenticated(session);
    return this.content.list(actor, query);
  }

  contentDetail(session: string, id: string): ContentResourceDetail {
    const actor = this.authenticated(session);
    return this.content.detail(actor, id);
  }

  pocketAuthorDescriptors(session: string, id: string) {
    const { account, access } = this.authenticated(session);
    const space = this.pockets.entries.get(id)?.space;
    if (!space || this.getLifecycle(id).state !== 'maintenance' ||
        !canWorld(access,account,id,'read',space) ||
        ![...this.authorTokens.values()].some(t => t.session === session && t.zone === id && t.expires > Date.now()))
      throw forbidden('Not editing this pocket');
    return this.worlds.pocketDescriptors(id);
  }

  contentReadBlob(session: string, id: string, revision?: string, pocket?: string) {
    if (pocket && revision) {
      const descriptors = this.pocketAuthorDescriptors(session,pocket);
      if (!descriptors.some(d => d.id === id && d.revision === revision && d.audience === 'client'))
        throw forbidden('Not part of this pocket');
      return this.content.readRevisionSystem(id,revision);
    }
    const actor = this.authenticated(session);
    return this.content.readBlob(actor, id, revision);
  }

  contentCatalog(session: string, engineRevision?: string): Promise<ContentCatalogResponse> {
    const actor = this.authenticated(session);
    return this.content.catalog(actor, engineRevision);
  }

  contentExportPolicy(session: string, id: string, revision?: string): ExportPolicy {
    const actor = this.authenticated(session);
    return this.content.exportPolicy(actor, id, revision);
  }

  contentSetOperatorRestrictions(
    session: string,
    id: string,
    body: ContentOperatorRestrictionsRequest,
  ): ContentResourceDetail {
    const actor = this.authenticated(session);
    return this.content.setOperatorRestrictions(actor, id, body?.restrictions ?? []);
  }

  async contentUpdateAccess(
    session: string,
    id: string,
    body: ContentAccessRequest,
  ): Promise<ContentResourceDetail> {
    const actor = this.authenticated(session);
    return this.content.updateAccess(actor, id, body);
  }

  /** Drop an authenticated gateway session and revoke its active admission/authoring state. */
  logout(session: string) {
    const auth = this.sessions.get(session);
    if (!auth) return { ok: true as const };
    this.sessions.delete(session);
    for (const [key, token] of this.authorTokens) {
      if (token.session === session) this.authorTokens.delete(key);
    }
    this.pruneAuthorDrafts();
    this.revoke(auth.account, false);
    return { ok: true as const };
  }

  private admittedOwner(account: string, worldId: string, revision: string): Owner {
    const lease = this.occupied.get(account);
    const owner = lease ? this.owners.get(lease) : undefined;
    if (
      !owner ||
      owner.revoked ||
      owner.zone !== worldId ||
      owner.environmentRevision !== revision
    ) {
      throw forbidden('Environment is not currently admitted for this session');
    }
    return owner;
  }

  /**
   * Runtime client view of an environment. Authorized by the live admission
   * lease, not authoring/read permission: visitors may consume the exact
   * client closure of an environment they are admitted to without gaining
   * authoring discovery or reuse rights for private placed resources.
   */
  async runtimeEnvironment(
    session: string,
    worldId: string,
    revision: string,
  ): Promise<RuntimeEnvironmentResponse> {
    const { account } = this.authenticated(session);
    this.admittedOwner(account, worldId, revision);
    const bundle = this.worlds.bundleFor(worldId, revision);
    const document = await this.runtimeEnvironmentDocument(session, worldId, revision);
    const clientDocumentSha256 = await sha256(new Blob([document.bytes]));
    const m = bundle.manifest;
    return {
      worldId: bundle.worldId,
      revision: bundle.revision,
      documentSha256: bundle.documentSha256,
      documentSize: bundle.documentSize,
      clientDocumentSha256,
      clientDocumentSize: document.bytes.byteLength,
      manifest: {
        format: m.format,
        worldId: m.worldId,
        revision: m.revision,
        documentSha256: m.documentSha256,
        documentSize: m.documentSize,
        clientRoots: m.clientRoots,
        client: m.client,
        engineDependencies: m.engineDependencies,
        metrics: m.metrics,
        ...(m.clientProjections ? { clientProjections: m.clientProjections } : {}),
      },
    };
  }

  async runtimeEnvironmentDocument(
    session: string,
    worldId: string,
    revision: string,
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; revision: string; documentSha256: string }> {
    const { account } = this.authenticated(session);
    this.admittedOwner(account, worldId, revision);
    const { bytes, bundle } = this.worlds.documentBytes(worldId, revision);
    const zone = await decode(new Blob([bytes]));
    const clientResourceScripts = new Set(
      bundle.manifest.client
        .filter((descriptor) => descriptor.kind === 'script')
        .map((descriptor) => descriptor.id),
    );
    const projected = clientEnvironmentDocument(zone, clientResourceScripts);
    const array = new Uint8Array(await projected.arrayBuffer());
    return {
      bytes: array,
      revision: bundle.revision,
      documentSha256: bundle.documentSha256,
    };
  }

  runtimeResourceBytes(
    session: string,
    worldId: string,
    revision: string,
    resourceId: string,
    resourceRevision: string,
  ): { bytes: Uint8Array<ArrayBuffer>; descriptor: Descriptor } {
    const { account } = this.authenticated(session);
    this.admittedOwner(account, worldId, revision);
    const resource = { id: resourceId as ResourceId, revision: resourceRevision };
    const descriptor = this.worlds.assertResourceInEnvironment(worldId, revision, resource);
    const manifest = this.worlds.bundleFor(worldId, revision).manifest;
    if (
      descriptor.audience !== 'client' ||
      !manifest.client.some(
        (entry) =>
          entry.id === descriptor.id &&
          entry.revision === descriptor.revision &&
          entry.sha256 === descriptor.sha256,
      )
    ) {
      throw forbidden('Resource is not part of the client-visible environment closure');
    }
    const { bytes } = this.content.readRevisionSystem(descriptor.id, descriptor.revision);
    return { bytes, descriptor };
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
      session,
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
    return this.maintenanceActionFor(account, access, zoneId, req);
  }

  /** Apply a maintenance lifecycle transition for an already-authenticated actor (HTTP or console). */
  async maintenanceActionFor(
    account: string,
    access: Access,
    zoneId: string,
    req: MaintenanceRequest,
  ): Promise<WorldSummary> {
    const meta = this.zoneConfigs.get(zoneId);
    check(meta, 'Unknown world');
    if (meta.zone.space?.pocket && (req.op === 'online' || req.op === 'restart')) {
      check(canWorld(access, account, zoneId, 'publish', meta.zone.space), 'Access denied');
      await this.ensure(zoneId);
      access = this.access.resolve(account);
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
          if (res.environmentRevision && this.worlds.has(zoneId)) {
            this.worlds.activate(zoneId, res.environmentRevision);
          }
          if (this.pockets.entries.has(zoneId)) this.worlds.closePocket(zoneId);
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
            this.audit(account, 'players', 'kick', target, undefined, 'ok');
            this.log.info('Kick', account, target);
            return { account: target };
          }
          case 'roles':
            requirePermission('admin.roles.read');
            return this.access.roles();
          default: {
            requirePermission('admin.access.manage');
            const edited = this.access.edit(account, command);
            const target =
              'account' in command ? command.account : 'role' in command ? command.role : 'roles';
            this.audit(account, 'access', command.op, target, undefined, 'ok', edited.change as Record<string, unknown>);
            return edited;
          }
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
    for (const [token, auth] of this.authorTokens) {
      if (auth.account === account) this.authorTokens.delete(token);
    }
    this.pruneAuthorDrafts();
    const editing = this.activeEditors.get(account);
    if (editing) {
      for (const zoneId of editing) {
        const node = this.zones.get(zoneId);
        if (node?.data.ready) {
          void this.callNode(node, {
            op: 'authorAccess',
            account,
            zone: zoneId,
            permissions: null,
          }).catch(() => {});
        }
      }
      this.activeEditors.delete(account);
    }
    const key = this.occupied.get(account);
    if (!key) return;
    if (this.reservations.delete(key)) this.occupied.delete(account);
    const owner = this.owners.get(key);
    if (owner) this.notify(key, owner, null);
  }

  refreshAccess() {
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

  private appearanceRowByAccount(account: string): AppearanceRow | undefined {
    return this.db
      .query<AppearanceRow, [string, string]>(
        'SELECT * FROM character_appearances WHERE realm=? AND account=?',
      )
      .get(this.config.realm, account) ?? undefined;
  }

  private appearanceRowById(appearanceId: string): AppearanceRow | undefined {
    return this.db
      .query<AppearanceRow, [string, string]>(
        'SELECT * FROM character_appearances WHERE realm=? AND appearance_id=?',
      )
      .get(this.config.realm, appearanceId) ?? undefined;
  }

  private entityAppearanceRowById(appearanceId: string): EntityAppearanceRow | undefined {
    return this.db
      .query<EntityAppearanceRow, [string, string]>(
        'SELECT * FROM entity_appearances WHERE realm=? AND appearance_id=?',
      )
      .get(this.config.realm, appearanceId) ?? undefined;
  }

  private canAccessEntityAppearance(requester: string, row: EntityAppearanceRow): boolean {
    const requesterOwner = this.activeOwnerFor(requester);
    return Boolean(
      requesterOwner &&
        requesterOwner.zone === row.world_id &&
        (!requesterOwner.environmentRevision ||
          requesterOwner.environmentRevision === row.world_revision),
    );
  }

  private activeOwnerFor(account: string): Owner | undefined {
    const lease = this.occupied.get(account);
    const owner = lease ? this.owners.get(lease) : undefined;
    if (!owner || owner.revoked || this.occupied.get(owner.account) !== lease) return undefined;
    return owner;
  }

  private appearanceSummary(row: AppearanceRow): AdminAppearanceSummary {
    let source: Ref | undefined;
    if (row.source) {
      try {
        source = reference(JSON.parse(row.source) as Ref);
      } catch {
        source = undefined;
      }
    }
    return {
      appearanceId: row.appearance_id,
      origin: row.origin,
      ...(source ? { source } : {}),
      updatedAt: row.updated_at,
    };
  }

  private appearanceCleared(account: string) {
    return Boolean(this.db.query('SELECT 1 FROM cleared_appearances WHERE realm=? AND account=?')
      .get(this.config.realm, account));
  }

  /** Establish an appearance from the admitting game server only if none exists yet. */
  establishAppearance(
    lease: string,
    node: NodeLink,
    representation: ModelRepresentation,
    dependencies: Ref[],
  ): { appearanceId: string | null } {
    const owner = this.owners.get(lease);
    check(
      owner &&
        owner.node === node &&
        this.occupied.get(owner.account) === lease &&
        !owner.revoked,
      'Invalid or expired appearance lease',
    );
    const existing = this.appearanceRowByAccount(owner.account);
    if (existing) return { appearanceId: existing.appearance_id };
    if (this.appearanceCleared(owner.account))
      return { appearanceId: null };
    const snapshot = resolveInlineAppearance(this.content, representation, dependencies);
    const appearanceId = token();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO character_appearances
           (realm, account, appearance_id, representation, dependencies, client, source, origin, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(realm, account) DO NOTHING`,
      )
      .run(
        this.config.realm,
        owner.account,
        appearanceId,
        JSON.stringify(snapshot.representation),
        JSON.stringify(snapshot.dependencies),
        JSON.stringify(snapshot.client),
        null,
        'zone-default',
        `node:${node.data.config.id}`,
        now,
        now,
      );
    const stored = this.appearanceRowByAccount(owner.account);
    return { appearanceId: stored?.appearance_id ?? appearanceId };
  }

  private canAccessRuntimeAppearance(requester: string, row: AppearanceRow): boolean {
    const requesterOwner = this.activeOwnerFor(requester);
    if (!requesterOwner) return false;
    if (row.account === requester) return true;
    const targetOwner = this.activeOwnerFor(row.account);
    return Boolean(targetOwner && targetOwner.node === requesterOwner.node &&
      targetOwner.zone === requesterOwner.zone && requesterOwner.visibleLeases?.has(this.occupied.get(row.account)!));
  }

  runtimeAppearance(session: string, appearanceId: string): RuntimeAppearanceResponse {
    const requester = this.authenticated(session);
    const characterRow = this.appearanceRowById(appearanceId);
    if (characterRow) {
      if (!this.canAccessRuntimeAppearance(requester.account, characterRow)) {
        throw forbidden('Appearance is not available in the current admission context');
      }
      return {
        format: 1,
        appearanceId: characterRow.appearance_id,
        representation: JSON.parse(characterRow.representation) as ModelRepresentation,
        dependencies: JSON.parse(characterRow.dependencies) as Ref[],
        client: JSON.parse(characterRow.client) as Descriptor[],
      };
    }
    const entityRow = this.entityAppearanceRowById(appearanceId);
    if (!entityRow) throw notFound('Appearance not found');
    if (!this.canAccessEntityAppearance(requester.account, entityRow)) {
      throw forbidden('Appearance is not available in the current admission context');
    }
    return {
      format: 1,
      appearanceId: entityRow.appearance_id,
      representation: JSON.parse(entityRow.representation) as ModelRepresentation,
      dependencies: JSON.parse(entityRow.dependencies) as Ref[],
      client: JSON.parse(entityRow.client) as Descriptor[],
    };
  }

  runtimeAppearanceResourceBytes(
    session: string,
    appearanceId: string,
    id: string,
    revision: string,
  ): { bytes: Uint8Array<ArrayBuffer>; descriptor: Descriptor } {
    const requester = this.authenticated(session);
    const characterRow = this.appearanceRowById(appearanceId);
    const entityRow = characterRow ? undefined : this.entityAppearanceRowById(appearanceId);
    if (!characterRow && !entityRow) throw notFound('Appearance not found');
    if (characterRow) {
      if (!this.canAccessRuntimeAppearance(requester.account, characterRow)) {
        throw forbidden('Appearance is not available in the current admission context');
      }
    } else if (!this.canAccessEntityAppearance(requester.account, entityRow!)) {
      throw forbidden('Appearance is not available in the current admission context');
    }
    const client = JSON.parse((characterRow ?? entityRow)!.client) as Descriptor[];
    const descriptor = client.find(
      (entry) => entry.id === id && entry.revision === revision,
    );
    if (!descriptor) throw forbidden('Resource is outside the authorized appearance closure');
    if (descriptor.audience !== 'client' || !APPEARANCE_KINDS.has(descriptor.kind)) {
      throw forbidden('Resource kind is not authorized for appearance delivery');
    }
    const result = this.content.readRevisionSystem(resourceId(id), revision);
    return { bytes: result.bytes, descriptor };
  }

  /** Register a world-scoped visual definition from the authoritative node. */
  registerEntityAppearance(
    node: NodeLink,
    worldId: string,
    worldRevision: string,
    representation: ModelRepresentation,
    dependencies: Ref[],
  ): { appearanceId: string } {
    this.assertNodeAssigned(node.data.config, worldId);
    if (!this.zones.has(worldId) && !this.worlds.has(worldId)) {
      throw notFound('World not found');
    }
    this.worlds.bundleFor(worldId, worldRevision);
    const resolvedDependencies = dependencies.map(reference);
    const knownDependencies = new Map(resolvedDependencies.map((dep) => [dep.id, dep]));
    for (const locator of [
      representation.base,
      representation.regionSet,
      representation.animationProfile,
      ...(representation.parts ?? []).map((part) => part.mesh),
    ]) {
      if (!locator || locator.startsWith('engine:')) continue;
      let id: ResourceId;
      try {
        id = resolveResourceId(locator);
      } catch {
        continue;
      }
      if (knownDependencies.has(id)) continue;
      if (!this.content.isPublicResource(id)) {
        throw forbidden(
          `Dynamic appearance reference ${id} is not in the authorized environment or public`,
        );
      }
      let descriptor: Descriptor;
      try {
        descriptor = this.content.exactPublishedDescriptor(undefined, id);
      } catch {
        throw badRequest(`Dynamic appearance reference ${id} is not published`);
      }
      if (descriptor.audience !== 'client' || !APPEARANCE_KINDS.has(descriptor.kind)) {
        throw badRequest(`Dynamic appearance reference ${id} is not a client visual resource`);
      }
      const pinned = reference(descriptor);
      resolvedDependencies.push(pinned);
      knownDependencies.set(pinned.id, pinned);
    }
    const snapshot = resolveInlineAppearance(this.content, representation, resolvedDependencies);
    const appearanceId = token();
    this.db.run(
      `INSERT INTO entity_appearances
         (realm, appearance_id, world_id, world_revision, representation, dependencies, client, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        this.config.realm,
        appearanceId,
        worldId,
        worldRevision,
        JSON.stringify(snapshot.representation),
        JSON.stringify(snapshot.dependencies),
        JSON.stringify(snapshot.client),
        Date.now(),
      ],
    );
    return { appearanceId };
  }

  private requireAssignableAccount(actor: string, targetInput: string): string {
    const name = accountName(targetInput);
    const access = this.access.resolve(actor);
    if (!canAssignAppearance(access)) throw forbidden('Access denied');
    if (
      name.toLowerCase() !== actor.toLowerCase() &&
      !can(access, 'admin.accounts.edit') &&
      !can(access, 'admin.*')
    ) {
      throw forbidden('Access denied');
    }
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(name), 'Unknown account');

    return name;
  }

  private publishAppearance(account: string, appearanceId: string | null) {
    const owner = this.activeOwnerFor(account);
    if (!owner) return; // Reservations read current state at claim.
    const update: AccessUpdate = { lease: this.occupied.get(account)!, appearanceId };
    if (owner.node.send(JSON.stringify({ update })) === 0) owner.node.terminate();
  }

  assignCharacterAppearance(
    actor: string,
    targetInput: string,
    input: { id: string; revision?: string; sha256?: string },
  ): AdminAppearanceSummary {
    const name = this.requireAssignableAccount(actor, targetInput);
    const actorAccess = this.access.resolve(actor);
    const snapshot = resolveRepresentationAssignment(
      this.content,
      { account: actor, access: actorAccess },
      input,
    );
    const appearanceId = token();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO character_appearances
           (realm, account, appearance_id, representation, dependencies, client, source, origin, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(realm, account) DO UPDATE SET
           appearance_id=excluded.appearance_id,
           representation=excluded.representation,
           dependencies=excluded.dependencies,
           client=excluded.client,
           source=excluded.source,
           origin=excluded.origin,
           created_by=excluded.created_by,
           updated_at=excluded.updated_at`,
      )
      .run(
        this.config.realm,
        name,
        appearanceId,
        JSON.stringify(snapshot.representation),
        JSON.stringify(snapshot.dependencies),
        JSON.stringify(snapshot.client),
        JSON.stringify(snapshot.source),
        'assignment',
        actor,
        now,
        now,
      );
    const row = this.appearanceRowByAccount(name)!;
    this.db.run('DELETE FROM cleared_appearances WHERE realm=? AND account=?', [this.config.realm, name]);
    this.publishAppearance(name, appearanceId);
    this.audit(actor, 'appearance', 'assign', name, undefined, 'ok', {
      appearanceId,
      source: snapshot.source,
    });
    return this.appearanceSummary(row);
  }

  clearCharacterAppearance(actor: string, targetInput: string): { ok: true } {
    const name = this.requireAssignableAccount(actor, targetInput);
    this.db.transaction(() => {
      this.db.run('INSERT OR IGNORE INTO cleared_appearances VALUES (?,?)', [this.config.realm, name]);
      this.db.run('DELETE FROM character_appearances WHERE realm=? AND account=?', [this.config.realm, name]);
    })();
    this.publishAppearance(name, null);
    this.audit(actor, 'appearance', 'clear', name, undefined, 'ok');
    return { ok: true };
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
    if (c.op === 'leaveAuthor') {
      const t = this.authorTokens.get(c.saveToken);
      if (t?.node === node) {
        this.authorTokens.delete(c.saveToken);
        if (
          ![...this.authorTokens.values()].some(
            (other) => other.account === t.account && other.zone === t.zone,
          )
        )
          this.activeEditors.get(t.account)?.delete(t.zone);
      }
      this.pruneAuthorDrafts();
      return true;
    }
    if (c.op === 'draftReset') {
      check(this.zones.get(c.zone) === node, 'Wrong node for world');
      this.worlds.closePocket(c.zone);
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
      const saveToken = token();
      const sessionExpires = t.session ? this.sessions.get(t.session)?.expires : undefined;
      this.authorTokens.set(saveToken, {
        node,
        account: t.account,
        zone: t.zone,
        session: t.session ?? '',
        expires: Math.min(
          Date.now() + Math.max(300, this.settings.sessionTTLSeconds) * 1000,
          sessionExpires ?? Date.now(),
        ),
      });
      return {
        account: t.account,
        zone: t.zone,
        access,
        permissions: worldPermissions(access, t.account, t.zone, meta.zone.space),
        ...(meta.zone.space ? { space: authorSpace(meta.zone.space) } : {}),
        saveToken,
      };
    }
    if (c.op === 'claim') {
      const r = this.reservations.get(c.ticket);
      check(r && r.node === node && r.expires > Date.now() && this.occupied.get(r.account) === c.ticket);
      const { account, state } = r,
        lease = token();
      check(!this.activeBan(account), 'Account banned');
      const access = this.access.resolve(account);
      check(can(access, 'account.login') && can(access, 'server.connect'));
      const lc = this.getLifecycle(state.zone);
      check(lc.state !== 'maintenance', 'World is currently in maintenance');
      check(this.visit(account, state.zone), 'Access denied');
      this.commit(account, state);
      this.reservations.delete(c.ticket);
      this.occupied.set(account, lease);
      this.db.run('UPDATE accounts SET last_seen_at=? WHERE name=?', [Date.now(), account]);
      const environmentRevision = this.worlds.has(state.zone)
        ? this.worlds.bundleFor(state.zone, 'current').revision
        : undefined;
      this.owners.set(lease, {
        account,
        node,
        zone: state.zone,
        grants: JSON.stringify(access),
        ...(environmentRevision ? { environmentRevision } : {}),
      });
      return {
        lease,
        account,
        state,
        access,
        playerData: this.loadPlayerData(account),
        appearanceId: this.appearanceRowByAccount(account)?.appearance_id ?? null,
        ...(this.appearanceCleared(account) ? { appearanceCleared: true } : {}),
      };
    }
    if (c.op === 'appearanceInterest') {
      const observer = this.owners.get(c.lease);
      check(observer && observer.node === node && this.activeOwnerFor(observer.account) === observer);
      observer.visibleLeases = new Set(c.targets.filter(lease => {
        const target = this.owners.get(lease);
        return target && target.node === node && target.zone === observer.zone &&
          this.activeOwnerFor(target.account) === target;
      }));
      return true;
    }
    if (c.op === 'establishAppearance') {
      return this.establishAppearance(
        c.lease,
        node,
        c.representation,
        c.dependencies,
      );
    }
    if (c.op === 'registerEntityAppearance') {
      return this.registerEntityAppearance(
        node,
        c.worldId,
        c.worldRevision,
        c.representation,
        c.dependencies,
      );
    }
    if (c.op === 'nodeMetrics' || c.op === 'nodeLog') return true;
    const owner = this.owners.get(c.lease);
    check(
      owner &&
        owner.node === node &&
        c.state.zone === owner.zone &&
        this.occupied.get(owner.account) === c.lease,
    );
    check(c.op === 'save' || c.op === 'release' || c.op === 'transfer' || c.op === 'adminTransfer');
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
    } else if (c.op === 'adminTransfer') {
      const destLc = this.getLifecycle(c.destination!.zone);
      check(destLc.state !== 'maintenance', 'Destination world is currently in maintenance');
    }
    this.commit(account, c.state, c.playerData);
    if (c.op === 'save') return true;
    const route =
      c.op === 'transfer' || c.op === 'adminTransfer'
        ? this.reserve(account, c.destination!)
        : undefined;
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
        this.worlds.closePocket(id);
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
    for (const [key, t] of this.authorTokens) if (t.node === node) this.authorTokens.delete(key);
    this.pruneAuthorDrafts();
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
    for (const [key, t] of this.authorTokens) if (now >= t.expires) this.authorTokens.delete(key);
    this.pruneAuthorDrafts();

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

  audit(
    actor: string,
    category: string,
    action: string,
    target: string,
    reason?: string,
    outcome: 'ok' | 'denied' | 'error' = 'ok',
    details?: Record<string, unknown>,
  ) {
    try {
      this.db.run(
        'INSERT INTO admin_audit(realm, timestamp, actor, category, action, target, reason, outcome, details) VALUES (?,?,?,?,?,?,?,?,?)',
        [
          this.config.realm,
          Date.now(),
          actor,
          category,
          action,
          target,
          reason ?? null,
          outcome,
          details ? JSON.stringify(details) : null,
        ],
      );
    } catch {
      // Never break operations if audit write fails
    }
  }

  listAudit(query: {
    search?: string;
    category?: string;
    actor?: string;
    outcome?: string;
    page?: number;
    pageSize?: number;
  }): PaginatedResult<AdminAuditEntry> {
    const where: string[] = ['realm=?'];
    const params: (string | number)[] = [this.config.realm];
    if (query.category) {
      where.push('category=?');
      params.push(query.category);
    }
    if (query.actor) {
      where.push('lower(actor)=lower(?)');
      params.push(query.actor);
    }
    if (query.outcome) {
      where.push('outcome=?');
      params.push(query.outcome);
    }
    if (query.search?.trim()) {
      where.push('(actor LIKE ? OR action LIKE ? OR target LIKE ? OR COALESCE(reason,\'\') LIKE ?)');
      const pat = `%${query.search.trim()}%`;
      params.push(pat, pat, pat, pat);
    }
    const whereSql = where.join(' AND ');
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const pageSize = Math.max(1, Math.min(200, Math.floor(query.pageSize ?? 50)));
    const total = this.db
      .query<{ n: number }, (string | number)[]>(`SELECT count(*) AS n FROM admin_audit WHERE ${whereSql}`)
      .get(...params)!.n;
    const rows = this.db
      .query<
        {
          id: number;
          timestamp: number;
          actor: string;
          category: string;
          action: string;
          target: string;
          reason: string | null;
          outcome: 'ok' | 'denied' | 'error';
          details: string | null;
        },
        (string | number)[]
      >(
        `SELECT id, timestamp, actor, category, action, target, reason, outcome, details
         FROM admin_audit WHERE ${whereSql} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize);
    return {
      items: rows.map((r) => ({
        id: r.id,
        timestamp: r.timestamp,
        actor: r.actor,
        category: r.category,
        action: r.action,
        target: r.target,
        ...(r.reason ? { reason: r.reason } : {}),
        outcome: r.outcome,
        ...(r.details ? { details: JSON.parse(r.details) } : {}),
      })),
      total,
      page,
      pageSize,
    };
  }

  private mapBan(row: {
    id: number;
    account: string;
    reason: string;
    actor: string;
    created_at: number;
    expires_at: number | null;
    revoked_at: number | null;
    revoked_by: string | null;
  }): AdminBanRecord {
    const now = Date.now();
    const active = row.revoked_at === null && (row.expires_at === null || row.expires_at > now);
    return {
      id: row.id,
      account: row.account,
      reason: row.reason,
      actor: row.actor,
      createdAt: row.created_at,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
      ...(row.revoked_by !== null ? { revokedBy: row.revoked_by } : {}),
      active,
    };
  }

  activeBan(account: string): AdminBanRecord | undefined {
    const now = Date.now();
    const row = this.db
      .query<
        {
          id: number;
          account: string;
          reason: string;
          actor: string;
          created_at: number;
          expires_at: number | null;
          revoked_at: number | null;
          revoked_by: string | null;
        },
        [string, string, number]
      >(
        `SELECT id, account, reason, actor, created_at, expires_at, revoked_at, revoked_by
         FROM account_bans
         WHERE realm=? AND account=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(this.config.realm, account.toLowerCase(), now);
    return row ? this.mapBan(row) : undefined;
  }

  get activeBanCount(): number {
    return this.db
      .query<{ n: number }, [string, number]>(
        `SELECT count(DISTINCT account) AS n FROM account_bans
         WHERE realm=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(this.config.realm, Date.now())!.n;
  }

  get totalAccountCount(): number {
    return this.db.query<{ n: number }, []>('SELECT count(*) AS n FROM accounts').get()!.n;
  }

  get onlinePlayerCount(): number {
    return this.owners.size;
  }

  getActiveZone(account: string): string | undefined {
    const lease = this.occupied.get(account.toLowerCase());
    return lease ? this.owners.get(lease)?.zone : undefined;
  }

  listAccounts(query: {
    search?: string;
    status?: string;
    role?: string;
    sort?: string;
    dir?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  }): PaginatedResult<AdminAccountSummary> {
    const rows = this.db
      .query<
        {
          name: string;
          created_at: number | null;
          last_login_at: number | null;
          last_seen_at: number | null;
          status: string | null;
          note: string | null;
        },
        []
      >('SELECT name, created_at, last_login_at, last_seen_at, status, note FROM accounts ORDER BY name')
      .all();

    const sessionCounts = new Map<string, number>();
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.expires > now) sessionCounts.set(s.account, (sessionCounts.get(s.account) ?? 0) + 1);
    }

    const needle = (query.search ?? '').trim().toLowerCase();
    let list: AdminAccountSummary[] = [];
    for (const r of rows) {
      const access = this.access.resolve(r.name);
      const ban = this.activeBan(r.name);
      const zone = this.getActiveZone(r.name);
      const summary: AdminAccountSummary = {
        name: r.name,
        status: ban ? 'banned' : r.status || 'active',
        ...(r.note ? { note: r.note } : {}),
        roles: access.roles,
        ...(r.created_at ? { createdAt: r.created_at } : {}),
        ...(r.last_login_at ? { lastLoginAt: r.last_login_at } : {}),
        ...(r.last_seen_at ? { lastSeenAt: r.last_seen_at } : {}),
        activeSessions: sessionCounts.get(r.name) ?? 0,
        online: Boolean(zone),
        ...(zone ? { zone } : {}),
        banned: Boolean(ban),
        ...(ban?.expiresAt ? { banExpiresAt: ban.expiresAt } : {}),
        ...(ban?.reason ? { banReason: ban.reason } : {}),
        protected: can(access, 'admin.protected'),
      };
      if (needle && !summary.name.includes(needle) && !summary.roles.some((x) => x.includes(needle))) continue;
      if (query.status && query.status !== 'all') {
        if (query.status === 'online' && !summary.online) continue;
        if (query.status === 'banned' && !summary.banned) continue;
        if (query.status === 'disabled' && summary.status !== 'disabled') continue;
        if (query.status === 'active' && (summary.banned || summary.status === 'disabled')) continue;
      }
      if (query.role && query.role !== 'all' && !summary.roles.includes(query.role)) continue;
      list.push(summary);
    }

    const dir = query.dir === 'desc' ? -1 : 1;
    switch (query.sort) {
      case 'lastLoginAt':
        list.sort((a, b) => ((a.lastLoginAt ?? 0) - (b.lastLoginAt ?? 0)) * dir);
        break;
      case 'createdAt':
        list.sort((a, b) => ((a.createdAt ?? 0) - (b.createdAt ?? 0)) * dir);
        break;
      case 'status':
        list.sort((a, b) => a.status.localeCompare(b.status) * dir);
        break;
      case 'online':
        list.sort((a, b) => (Number(a.online) - Number(b.online)) * dir);
        break;
      default:
        list.sort((a, b) => a.name.localeCompare(b.name) * dir);
        break;
    }

    const page = Math.max(1, Math.floor(query.page ?? 1));
    const pageSize = Math.max(1, Math.min(200, Math.floor(query.pageSize ?? 25)));
    const total = list.length;
    const start = (page - 1) * pageSize;
    return { items: list.slice(start, start + pageSize), total, page, pageSize };
  }

  getAccountDetail(input: string): AdminAccountDetail {
    const name = accountName(input);
    const row = this.db
      .query<
        {
          name: string;
          created_at: number | null;
          last_login_at: number | null;
          last_seen_at: number | null;
          status: string | null;
          note: string | null;
        },
        [string]
      >('SELECT name, created_at, last_login_at, last_seen_at, status, note FROM accounts WHERE name=?')
      .get(name);
    check(row, 'Unknown account');
    const access = this.access.resolve(name);
    const now = Date.now();
    const sessions = [...this.sessions.entries()]
      .filter(([, s]) => s.account === name && s.expires > now)
      .map(([id, s]) => ({ id: id.slice(0, 8) + '…', expiresAt: s.expires }));
    const banRows = this.db
      .query<
        {
          id: number;
          account: string;
          reason: string;
          actor: string;
          created_at: number;
          expires_at: number | null;
          revoked_at: number | null;
          revoked_by: string | null;
        },
        [string, string]
      >('SELECT id, account, reason, actor, created_at, expires_at, revoked_at, revoked_by FROM account_bans WHERE realm=? AND account=? ORDER BY created_at DESC LIMIT 25')
      .all(this.config.realm, name);
    const bans = banRows.map((b) => this.mapBan(b));
    const active = bans.find((b) => b.active);
    const zone = this.getActiveZone(name);
    const charRow = this.db
      .query<{ state: string }, [string, string]>('SELECT state FROM characters WHERE realm=? AND account=?')
      .get(this.config.realm, name);
    const appearanceRow = this.appearanceRowByAccount(name);
    let pocketCount = 0;
    for (const p of this.pockets.entries.values()) {
      if (p.space?.owner === name) pocketCount++;
    }
    return {
      name,
      status: active ? 'banned' : row.status || 'active',
      ...(row.note ? { note: row.note } : {}),
      roles: access.roles,
      ...(row.created_at ? { createdAt: row.created_at } : {}),
      ...(row.last_login_at ? { lastLoginAt: row.last_login_at } : {}),
      ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
      activeSessions: sessions.length,
      online: Boolean(zone),
      ...(zone ? { zone } : {}),
      banned: Boolean(active),
      ...(active?.expiresAt ? { banExpiresAt: active.expiresAt } : {}),
      ...(active?.reason ? { banReason: active.reason } : {}),
      protected: can(access, 'admin.protected'),
      access,
      ...(charRow ? { character: JSON.parse(charRow.state) } : {}),
      ...(appearanceRow ? { appearance: this.appearanceSummary(appearanceRow) } : {}),
      sessions,
      bans,
      pocketCount,
    };
  }

  async createAccountAdmin(
    actor: string,
    input: { name: string; password: string; roles?: string[]; note?: string; status?: 'active' | 'disabled' },
  ) {
    const name = accountName(input.name);
    check(name !== 'server', 'Reserved account name');
    check(typeof input.password === 'string' && input.password.length >= 10 && input.password.length <= 128, 'Password must be 10–128 characters');
    const hash = await Bun.password.hash(input.password, { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3 });
    const now = Date.now();
    const status = input.status === 'disabled' ? 'disabled' : 'active';
    check(
      this.db.run(
        'INSERT OR IGNORE INTO accounts(name, hash, created_at, status, note) VALUES (?,?,?,?,?)',
        [name, hash, now, status, input.note?.trim() || null],
      ).changes === 1,
      'Account already exists',
    );
    for (const role of input.roles ?? []) {
      if (role && role !== 'player') this.access.edit(actor, { op: 'add', account: name, role });
    }
    this.audit(actor, 'accounts', 'create', name, undefined, 'ok', { roles: input.roles ?? [], status });
    this.refreshAccess();
    return this.getAccountDetail(name);
  }

  editAccountAdmin(actor: string, targetInput: string, patch: { status?: 'active' | 'disabled'; note?: string }) {
    const name = accountName(targetInput);
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(name), 'Unknown account');
    if (patch.status === 'disabled') {
      check(!can(this.access.resolve(name), 'admin.protected'), 'Account is protected');
    }
    if (patch.status !== undefined) {
      check(patch.status === 'active' || patch.status === 'disabled', 'Invalid status');
      this.db.run('UPDATE accounts SET status=? WHERE name=?', [patch.status, name]);
      if (patch.status === 'disabled') this.revoke(name, true);
    }
    if (patch.note !== undefined) {
      this.db.run('UPDATE accounts SET note=? WHERE name=?', [patch.note.trim().slice(0, 500) || null, name]);
    }
    this.audit(actor, 'accounts', 'edit', name, undefined, 'ok', {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.note !== undefined ? { noteUpdated: true } : {}),
    });
    return this.getAccountDetail(name);
  }

  async resetPasswordAdmin(actor: string, targetInput: string, newPassword: string, revokeSessions = true) {
    const name = accountName(targetInput);
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(name), 'Unknown account');
    check(typeof newPassword === 'string' && newPassword.length >= 10 && newPassword.length <= 128, 'Password must be 10–128 characters');
    const hash = await Bun.password.hash(newPassword, { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3 });
    this.db.run('UPDATE accounts SET hash=? WHERE name=?', [hash, name]);
    if (revokeSessions) this.revoke(name, true);
    this.audit(actor, 'accounts', 'password_reset', name, undefined, 'ok', { revokeSessions });
    return { ok: true, account: name };
  }

  banAccount(actor: string, targetInput: string, reason: string, durationSeconds?: number) {
    const name = accountName(targetInput);
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(name), 'Unknown account');
    check(!can(this.access.resolve(name), 'admin.protected'), 'Account is protected');
    const cleanReason = String(reason ?? '').trim().slice(0, 300) || 'Banned by administrator';
    const now = Date.now();
    const expiresAt =
      durationSeconds && Number.isFinite(durationSeconds) && durationSeconds > 0
        ? now + Math.round(durationSeconds) * 1000
        : null;
    this.db.run(
      'INSERT INTO account_bans(realm, account, reason, actor, created_at, expires_at) VALUES (?,?,?,?,?,?)',
      [this.config.realm, name, cleanReason, actor, now, expiresAt],
    );
    this.revoke(name, true);
    this.audit(actor, 'accounts', 'ban', name, cleanReason, 'ok', { durationSeconds: durationSeconds ?? null, expiresAt });
    return this.getAccountDetail(name);
  }

  unbanAccount(actor: string, targetInput: string, reason?: string) {
    const name = accountName(targetInput);
    const now = Date.now();
    const changes = this.db.run(
      'UPDATE account_bans SET revoked_at=?, revoked_by=? WHERE realm=? AND account=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
      [now, actor, this.config.realm, name, now],
    ).changes;
    this.audit(actor, 'accounts', 'unban', name, reason, 'ok', { lifted: changes });
    return this.getAccountDetail(name);
  }

  revokeAccountSessions(actor: string, targetInput: string) {
    const name = accountName(targetInput);
    let count = 0;
    for (const [k, s] of this.sessions) {
      if (s.account === name) {
        this.sessions.delete(k);
        count++;
      }
    }
    this.revoke(name, false);
    this.audit(actor, 'accounts', 'revoke_sessions', name, undefined, 'ok', { revoked: count });
    return { ok: true, revoked: count };
  }

  deleteAccountAdmin(actor: string, targetInput: string) {
    const name = accountName(targetInput);
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(name), 'Unknown account');
    check(!can(this.access.resolve(name), 'admin.protected'), 'Account is protected');
    this.revoke(name, true);
    this.db.transaction(() => {
      this.db.run('DELETE FROM memberships WHERE realm=? AND account=?', [this.config.realm, name]);
      this.db.run('DELETE FROM account_permissions WHERE realm=? AND account=?', [this.config.realm, name]);
      this.db.run('DELETE FROM characters WHERE realm=? AND account=?', [this.config.realm, name]);
      this.db.run('DELETE FROM character_appearances WHERE realm=? AND account=?', [this.config.realm, name]);
      this.db.run('DELETE FROM cleared_appearances WHERE realm=? AND account=?', [this.config.realm, name]);
      this.db.run('DELETE FROM player_data WHERE realm=? AND actor_key=?', [this.config.realm, name]);
      this.db.run('DELETE FROM account_bans WHERE realm=? AND account=?', [this.config.realm, name]);
      this.db.run('DELETE FROM accounts WHERE name=?', [name]);
    })();
    this.audit(actor, 'accounts', 'delete', name, undefined, 'ok');
    return { ok: true, account: name };
  }

  moveOfflineCharacter(actor: string, targetInput: string, state: State) {
    const name = accountName(targetInput);
    check(!this.occupied.has(name), 'Player is currently online; use live teleport instead');
    check(this.zoneConfigs.has(state.zone), 'Unknown destination zone');
    this.commit(name, state);
    this.audit(actor, 'players', 'move_offline', name, undefined, 'ok', { destination: state });
    return { ok: true, state };
  }

  async listPlayersAdmin(): Promise<AdminPlayerEntry[]> {
    const results = await Promise.all(
      [...this.nodes.values()]
        .filter((n) => n.data.ready)
        .map(async (n) => {
          try {
            const res = await this.callNode(n, { op: 'adminPlayers' });
            return res.ok && Array.isArray(res.data) ? (res.data as AdminPlayerEntry[]) : [];
          } catch {
            return [];
          }
        }),
    );
    return results.flat().sort((a, b) => a.account.localeCompare(b.account));
  }

  async kickPlayerAdmin(actor: string, targetInput: string, reason = 'Kicked by administrator') {
    const target = accountName(targetInput);
    check(!can(this.access.resolve(target), 'admin.protected'), 'Account is protected');
    const lease = this.occupied.get(target);
    const owner = lease ? this.owners.get(lease) : undefined;
    if (owner?.node.data.ready) {
      await this.callNode(owner.node, { op: 'adminKick', account: target, reason }).catch(() => {});
    }
    this.revoke(target, true);
    this.audit(actor, 'players', 'kick', target, reason, 'ok');
    return { ok: true, account: target };
  }

  async killPlayerAdmin(actor: string, targetInput: string, reason?: string) {
    const target = accountName(targetInput);
    const lease = this.occupied.get(target);
    const owner = lease ? this.owners.get(lease) : undefined;
    check(owner?.node.data.ready, 'Player is not currently online');
    const res = await this.callNode(owner.node, { op: 'adminKill', account: target, actor, reason });
    check(res.ok, res.error ?? 'Kill failed');
    this.audit(actor, 'players', 'kill', target, reason, 'ok');
    return { ok: true };
  }

  async messagePlayerAdmin(actor: string, targetInput: string, text: string) {
    const target = accountName(targetInput);
    const lease = this.occupied.get(target);
    const owner = lease ? this.owners.get(lease) : undefined;
    check(owner?.node.data.ready, 'Player is not currently online');
    const res = await this.callNode(owner.node, {
      op: 'adminMessage',
      account: target,
      text,
      sender: actor,
      channel: 'whisper',
    });
    check(res.ok, res.error ?? 'Message failed');
    this.audit(actor, 'players', 'message', target, undefined, 'ok', { length: text.length });
    return { ok: true };
  }

  async broadcastRealm(actor: string, text: string, nodeId?: string) {
    const clean = String(text ?? '').trim().slice(0, 300);
    check(clean, 'Message cannot be empty');
    const targets = nodeId
      ? [this.nodes.get(nodeId)].filter((n): n is NodeLink => !!n?.data.ready)
      : [...this.nodes.values()].filter((n) => n.data.ready);
    await Promise.all(
      targets.map((n) =>
        this.callNode(n, { op: 'adminMessage', text: clean, sender: actor, channel: 'system' }).catch(() => {}),
      ),
    );
    this.audit(actor, nodeId ? 'servers' : 'gateway', 'broadcast', nodeId ?? this.config.realm, clean, 'ok', {
      nodes: targets.length,
    });
    return { ok: true, nodes: targets.length };
  }

  async teleportPlayerAdmin(actor: string, targetInput: string, destination: State) {
    const target = accountName(targetInput);
    check(this.zoneConfigs.has(destination.zone), 'Unknown destination zone');
    const destLc = this.getLifecycle(destination.zone);
    check(destLc.state !== 'maintenance', 'Destination world is currently in maintenance');
    if (this.pockets.entries.has(destination.zone)) await this.ensure(destination.zone);
    const lease = this.occupied.get(target);
    const owner = lease ? this.owners.get(lease) : undefined;
    if (!owner?.node.data.ready) {
      return this.moveOfflineCharacter(actor, target, destination);
    }
    const res = await this.callNode(owner.node, { op: 'adminTeleport', account: target, destination });
    check(res.ok, res.error ?? 'Teleport failed');
    this.audit(actor, 'players', 'teleport', target, undefined, 'ok', { destination });
    return { ok: true };
  }

  async summonPlayerAdmin(actor: string, targetInput: string) {
    const target = accountName(targetInput);
    check(target !== actor, 'Cannot summon yourself');
    const players = await this.listPlayersAdmin();
    const me = players.find((p) => p.account === actor);
    check(me, 'You must be connected to a world to summon a player');
    return this.teleportPlayerAdmin(actor, target, {
      zone: me.zone,
      point: { x: me.position.x + 1.5, y: me.position.y, z: me.position.z },
      yaw: me.yaw,
    });
  }

  async gotoPlayerAdmin(actor: string, targetInput: string) {
    const target = accountName(targetInput);
    check(target !== actor, 'Cannot teleport to yourself');
    const players = await this.listPlayersAdmin();
    const dest = players.find((p) => p.account === target);
    check(dest, 'Target player is not currently online');
    return this.teleportPlayerAdmin(actor, actor, {
      zone: dest.zone,
      point: { x: dest.position.x + 1.5, y: dest.position.y, z: dest.position.z },
      yaw: dest.yaw,
    });
  }

  listAllWorldsAdmin(actor: string, access: Access): AdminWorldEntry[] {
    const out: AdminWorldEntry[] = [];
    for (const [id, meta] of this.zoneConfigs) {
      const lc = this.getLifecycle(id);
      const stats = this.worldStats.get(id) ?? { players: 0, editors: 0, dirty: false };
      const sp = meta.zone.space;
      const isPocket = Boolean(sp?.pocket);
      out.push({
        id,
        name: sp?.pocket?.name ?? id,
        kind: isPocket ? 'pocket' : sp ? 'dimension' : 'zone',
        node: meta.nodeId,
        file: meta.zone.file,
        state: lc.state,
        loaded: this.zones.has(id),
        revision: lc.revision,
        ...(lc.authoredHash ? { authoredHash: lc.authoredHash } : {}),
        ...(lc.endsAt ? { endsAt: lc.endsAt } : {}),
        ...(lc.reason ? { reason: lc.reason } : {}),
        players: stats.players,
        editors: stats.editors,
        dirty: stats.dirty,
        permissions: worldPermissions(access, actor, id, sp),
        ...(sp?.owner ? { owner: sp.owner } : {}),
        ...(sp?.collaborators ? { collaborators: sp.collaborators } : {}),
        ...(sp?.pocket?.template ? { template: sp.pocket.template } : {}),
        ...(sp?.pocket?.collective ? { collective: sp.pocket.collective } : {}),
        ...(sp?.limits ? { limits: sp.limits } : {}),
      });
    }
    return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  }

  listPocketHosts(): { id: string; ready: boolean; loaded: number; capacity: number }[] {
    const out: { id: string; ready: boolean; loaded: number; capacity: number }[] = [];
    for (const cfg of this.config.nodes) {
      const capacity = cfg.pocketHost?.capacity ?? 0;
      if (capacity <= 0) continue;
      const live = this.nodes.get(cfg.id);
      const loaded = live
        ? [...this.mounted.values()].filter((m) => m === live).length
        : 0;
      out.push({ id: cfg.id, ready: !!live?.data.ready, loaded, capacity });
    }
    return out;
  }

  async createPocketAdmin(
    actor: string,
    body: { template: string; name: string; owner?: string; nodeId?: string; startNow?: boolean },
  ) {
    const owner = body.owner?.trim() || actor;
    const config = await this.pockets.createAdmin(owner, body.template, body.name);
    this.zoneConfigs.set(config.id, { nodeId: '', zone: config });
    this.setLifecycle(config.id, { state: 'online', revision: 1 });
    this.audit(actor, 'pockets', 'create', config.id, undefined, 'ok', {
      template: body.template,
      owner,
      nodeId: body.nodeId || 'auto',
    });
    let started = false;
    let nodeId = '';
    if (body.startNow !== false) {
      const hosts = this.listPocketHosts();
      const canStart = body.nodeId
        ? hosts.some((h) => h.id === body.nodeId && h.ready && h.loaded < h.capacity)
        : hosts.some((h) => h.ready && h.loaded < h.capacity);
      if (canStart) {
        const res = await this.startPocketAdmin(actor, config.id, body.nodeId);
        started = true;
        nodeId = res.node;
      }
    }
    return { ok: true, id: config.id, started, node: nodeId };
  }

  private async pocketOperation<T>(id: string, operation: () => Promise<T>) {
    check(!this.activating.has(id) && !this.loading.has(id), 'Pocket operation in progress');
    const result = Promise.resolve().then(operation);
    this.loading.set(id, result.then(() => {}, () => {}));
    try { return await result; }
    finally { this.loading.delete(id); }
  }

  startPocketAdmin(actor: string, zoneId: string, preferredNodeId?: string) {
    return this.pocketOperation(zoneId, () => this.startPocket(actor, zoneId, preferredNodeId));
  }

  private async startPocket(actor: string, zoneId: string, preferredNodeId?: string) {
    const config = this.pockets.entries.get(zoneId);
    check(config, 'Not a pocket dimension');
    check(!this.mounted.has(zoneId), 'Pocket is already loaded');
    let node = preferredNodeId ? this.nodes.get(preferredNodeId) : undefined;
    if (preferredNodeId) {
      check(node?.data.ready, 'Selected server is offline');
      const cap = node.data.config.pocketHost?.capacity ?? 0;
      check(cap > 0, 'Selected server is not configured to host spaces');
      const loaded = [...this.mounted.values()].filter((m) => m === node).length;
      check(loaded < cap, 'Selected server is at space capacity');
    } else {
      node = [...this.nodes.values()].find(
        (n) =>
          n.data.ready &&
          [...this.mounted.values()].filter((m) => m === n).length <
            (n.data.config.pocketHost?.capacity ?? 0),
      );
    }
    check(node, 'No pocket hosting capacity available');
    this.worlds.closePocket(zoneId);
    this.mounted.set(zoneId, node);
    try {
      const lc = this.getLifecycle(zoneId);
      const res = await this.callNode(node, {
        op: 'mountPocket',
        config: { ...config, file: '' },
        state: lc.state,
        revision: lc.revision,
        endsAt: lc.endsAt,
        reason: lc.reason,
      });
      if (!res.ok && res.error?.includes('timed out')) node.terminate();
      check(res.ok && node.data.ready, 'Pocket unavailable: ' + (res.error ?? 'host offline'));
      this.zones.set(zoneId, node);
      this.zoneConfigs.get(zoneId)!.nodeId = node.data.config.id;
      this.touched.set(zoneId, Date.now());
      this.pushLifecycle(zoneId);
      this.audit(actor, 'pockets', 'start', zoneId, undefined, 'ok', { node: node.data.config.id });
      return { ok: true, node: node.data.config.id };
    } catch (e) {
      if (this.mounted.get(zoneId) === node) this.mounted.delete(zoneId);
      throw e;
    }
  }

  resetPocketAdmin(actor: string, zoneId: string) {
    return this.pocketOperation(zoneId, () => this.resetPocket(actor, zoneId));
  }

  private async resetPocket(actor: string, zoneId: string) {
    check(this.pockets.entries.has(zoneId), 'Not a pocket dimension');
    const node = this.mounted.get(zoneId);
    if (node?.data.ready) {
      const res = await this.callNode(node, { op: 'unmountPocket', zone: zoneId });
      check(res.ok, res.error ?? 'Pocket is busy (disconnect players/editors before resetting)');
      this.mounted.delete(zoneId);
      this.zones.delete(zoneId);
      this.worldStats.delete(zoneId);
      this.touched.delete(zoneId);
      this.zoneConfigs.get(zoneId)!.nodeId = '';
    }
    this.worlds.closePocket(zoneId);
    await this.pockets.reset(zoneId);
    this.setLifecycle(zoneId, { state: 'online', revision: 1 });
    this.audit(actor, 'pockets', 'reset', zoneId, undefined, 'ok');
    return { ok: true };
  }

  unloadPocketAdmin(actor: string, zoneId: string) {
    return this.pocketOperation(zoneId, () => this.unloadPocket(actor, zoneId));
  }

  private async unloadPocket(actor: string, zoneId: string) {
    check(this.pockets.entries.has(zoneId), 'Not a pocket dimension');
    const node = this.mounted.get(zoneId);
    check(node?.data.ready, 'Pocket is not currently loaded');
    const res = await this.callNode(node, { op: 'unmountPocket', zone: zoneId });
    check(res.ok, res.error ?? 'Pocket is busy (players, editors, or unsaved edits)');
    this.worlds.closePocket(zoneId);
    this.mounted.delete(zoneId);
    this.zones.delete(zoneId);
    this.worldStats.delete(zoneId);
    this.touched.delete(zoneId);
    this.zoneConfigs.get(zoneId)!.nodeId = '';
    this.audit(actor, 'pockets', 'unload', zoneId, undefined, 'ok');
    return { ok: true };
  }

  getPocketCapacitySummary() {
    let capacity = 0;
    let loaded = this.mounted.size;
    for (const n of this.nodes.values()) {
      if (n.data.ready) {
        capacity += n.data.config.pocketHost?.capacity ?? 0;
      }
    }
    return { total: this.pockets.entries.size, loaded, capacity };
  }

  setRegistration(actor: string, enabled: boolean) {
    this.config.registration = Boolean(enabled);
    this.audit(actor, 'gateway', 'registration', this.config.realm, undefined, 'ok', { enabled: this.config.registration });
    return this.config.registration;
  }

  close() {
    this.closed = true;
    this.db.close();
  }
}
