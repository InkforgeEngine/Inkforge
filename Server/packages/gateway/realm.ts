import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';
import { AccessStore, accountName } from './access';
import { can, type Access, type AccessRequest } from '@inkforge/shared/permissions';
import type { ServerWebSocket } from 'bun';
import { check, version, type Route } from '@inkforge/shared/protocol';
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
} from '@inkforge/shared/deployment';

export type NodeLink = ServerWebSocket<{ config: NodeConfig; ready: boolean; last: number }>;
export type RealmOptions = {
  dataDir?: string;
  settings?: ServerSettings['gateway'];
  logger?: Logger;
};
type Reservation = { account: string; node: NodeLink; expires: number; state: State };
type Owner = { account: string; node: NodeLink; zone: string; revoked?: boolean; grants: string };
export class Realm {
  private db: Database;
  readonly access: AccessStore;
  private revision: number;
  private settings: ServerSettings['gateway'];
  private log: Logger;
  private sessions = new Map<string, { account: string; expires: number }>();
  private reservations = new Map<string, Reservation>();
  private owners = new Map<string, Owner>();
  private orphaned = new Map<string, number>();
  private occupied = new Map<string, string>();
  readonly nodes = new Map<string, NodeLink>();
  readonly zones = new Map<string, NodeLink>();
  constructor(
    readonly config: Deployment,
    options: RealmOptions = {},
  ) {
    this.settings = options.settings ?? DEFAULT_SERVER_SETTINGS.gateway;
    this.log = options.logger ?? createLogger('info');
    const dbPath = resolveDatabasePath(options.dataDir ?? '.', config.database);
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS accounts(name TEXT PRIMARY KEY, hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS characters(realm TEXT, account TEXT, state TEXT NOT NULL, PRIMARY KEY(realm, account));`);
    this.access = new AccessStore(this.db, config.realm);
    this.revision = this.access.revision;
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
    this.sessions.set(session, { account, expires: Date.now() + this.settings.sessionTTLSeconds * 1000 });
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
    }
    for (const account of accounts) {
      const access = this.access.resolve(account);
      const login = can(access, 'account.login');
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
  enter(session: string) {
    const { account, access } = this.authenticated(session);
    check(can(access, 'server.connect'), 'Access denied');
    check((this.orphaned.get(account) ?? 0) <= Date.now(), 'Previous connection expiring');
    check(!this.occupied.has(account), 'Character already connected');
    const record = this.db
      .query<{ state: string }, [string, string]>(
        'SELECT state FROM characters WHERE realm=? AND account=?',
      )
      .get(this.config.realm, account);
    const state: State = record ? JSON.parse(record.state) : { zone: this.config.start };
    return this.reserve(account, state);
  }
  private reserve(account: string, state: State): Route {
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
  private commit(account: string, state: State) {
    this.db.run(
      'INSERT INTO characters VALUES (?,?,?) ON CONFLICT(realm,account) DO UPDATE SET state=excluded.state',
      [this.config.realm, account, JSON.stringify(state)],
    );
  }
  handle(node: NodeLink, c: Command): Result {
    const { config } = node.data;
    check(this.nodes.get(config.id) === node);
    if (c.op === 'ready') {
      check(
        !node.data.ready &&
          c.version === version &&
          c.zones.length === config.zones.length &&
          config.zones.every((z) => c.zones.includes(z.id)),
      );
      node.data.ready = true;
      for (const { id } of config.zones) this.zones.set(id, node);
      this.log.info('Ready', config.id, c.zones);
      return true;
    }
    check(node.data.ready);
    if (c.op === 'pulse') return true;
    if (c.op === 'claim') {
      const r = this.reservations.get(c.ticket);
      check(r && r.node === node && r.expires > Date.now() && this.occupied.get(r.account) === c.ticket);
      const { account, state } = r,
        lease = token();
      const access = this.access.resolve(account);
      check(can(access, 'account.login') && can(access, 'server.connect'));
      this.commit(account, state);
      this.reservations.delete(c.ticket);
      this.occupied.set(account, lease);
      this.owners.set(lease, { account, node, zone: state.zone, grants: JSON.stringify(access) });
      return { lease, account, state, access };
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
    }
    this.commit(account, c.state);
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
  }
  sweep(now = Date.now()) {
    this.refreshAccess();
    for (const [account, deadline] of this.orphaned) if (now >= deadline) this.orphaned.delete(account);
    for (const [key, s] of this.sessions) if (now >= s.expires) this.sessions.delete(key);
    for (const [key, r] of this.reservations)
      if (now >= r.expires) {
        this.occupied.delete(r.account);
        this.reservations.delete(key);
      }
    for (const n of this.nodes.values())
      if (now - n.data.last > this.settings.nodeHeartbeatTimeoutMs) {
        this.drop(n);
        n.terminate();
      }
  }
  close() {
    this.db.close();
  }
}
