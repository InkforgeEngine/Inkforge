import type { Database } from 'bun:sqlite';
import { check } from '@inkforge/shared/protocol';
import {
  combine,
  initialRoles,
  permissions,
  type AccessEdit,
  type Permissions,
} from '@inkforge/shared/permissions';

export function accountName(input: string) {
  check(typeof input === 'string' && /^[a-zA-Z0-9_-]{3,32}$/.test(input), 'Invalid account');
  return input.toLowerCase();
}
function roleName(input: string) {
  check(typeof input === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(input), 'Invalid role');
  return input.toLowerCase();
}

/** Accounts are shared. Authority and membership are scoped to the current realm. */
export class AccessStore {
  constructor(
    private db: Database,
    private realm: string,
  ) {
    db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS access_versions(realm TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS access_roles(realm TEXT, role TEXT, rules TEXT NOT NULL, PRIMARY KEY(realm,role));
    CREATE TABLE IF NOT EXISTS memberships(
      id INTEGER PRIMARY KEY, realm TEXT, account TEXT REFERENCES accounts(name), role TEXT, UNIQUE(realm,account,role),
      FOREIGN KEY(realm,role) REFERENCES access_roles(realm,role) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS account_permissions(
      realm TEXT, account TEXT REFERENCES accounts(name), rules TEXT NOT NULL, PRIMARY KEY(realm,account));
    CREATE TABLE IF NOT EXISTS access_audit(
      realm TEXT NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL, edited INTEGER NOT NULL,
      change TEXT NOT NULL, PRIMARY KEY(realm,revision));`);
    db.transaction(() => {
      if (db.run('INSERT OR IGNORE INTO access_versions VALUES (?,0)', [realm]).changes) {
        for (const [role, rules] of Object.entries(initialRoles))
          db.run('INSERT INTO access_roles VALUES (?,?,?)', [realm, role, JSON.stringify(rules)]);
      }
    }).immediate();
  }
  get revision() {
    return this.db
      .query<{ revision: number }, [string]>('SELECT revision FROM access_versions WHERE realm=?')
      .get(this.realm)!.revision;
  }
  // A local operator can write through another connection while the gateway is running.
  affected(from: number, to: number) {
    const edits = this.db
      .query<{ change: string }, [string, number, number]>(
        'SELECT change FROM access_audit WHERE realm=? AND revision>? AND revision<=?',
      )
      .all(this.realm, from, to);
    const accounts = new Set<string>();
    for (const { change } of edits) {
      const edit: AccessEdit = JSON.parse(change);
      if ('account' in edit) accounts.add(edit.account);
      else if (edit.op !== 'createRole') return undefined;
    }
    return accounts;
  }
  private cached?: { revision: number; roles: Record<string, Permissions> };
  roles(): Record<string, Permissions> {
    const revision = this.revision;
    if (this.cached?.revision === revision) return this.cached.roles;
    const rows = this.db
      .query<{ role: string; rules: string }, [string]>(
        'SELECT role,rules FROM access_roles WHERE realm=? ORDER BY role',
      )
      .all(this.realm);
    const roles = Object.fromEntries(
      rows.map(({ role, rules }) => [role, permissions(JSON.parse(rules))]),
    );
    this.cached = { revision, roles };
    return roles;
  }
  private user(input: string) {
    const account = accountName(input);
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(account), 'Unknown account');
    return account;
  }
  resolve(input: string) {
    return this.db.transaction(() => this.read(input, this.roles()))();
  }
  private read(input: string, roles: Record<string, Permissions>) {
    const account = this.user(input);
    const members = this.db
      .query<{ role: string }, [string, string]>(
        'SELECT role FROM memberships WHERE realm=? AND account=? ORDER BY id',
      )
      .all(this.realm, account);
    const row = this.db
      .query<{ rules: string }, [string, string]>(
        'SELECT rules FROM account_permissions WHERE realm=? AND account=?',
      )
      .get(this.realm, account);
    return combine(
      roles,
      members.map((r) => r.role),
      row ? permissions(JSON.parse(row.rules)) : {},
    );
  }
  edit(actor: string, command: AccessEdit): { revision: number; change: AccessEdit } {
    const db = this.db,
      realm = this.realm;
    return db
      .transaction(() => {
        let change: AccessEdit;
        switch (command.op) {
          case 'createRole': {
            const role = roleName(command.role);
            check(
              db.run("INSERT OR IGNORE INTO access_roles VALUES (?,?,'{}')", [realm, role]).changes,
              'Role already exists',
            );
            change = { op: 'createRole', role };
            break;
          }
          case 'rule': {
            const { key, value } = command;
            check(typeof key === 'string' && 'account' in command !== 'role' in command);
            permissions({ [key]: value === null ? false : value });
            const update = (before: Permissions) => {
              const next: Permissions = Object.assign(Object.create(null), before);
              if (value === null) delete next[key];
              else next[key] = value;
              return next;
            };
            if ('account' in command) {
              return this.edit(actor, {
                op: 'override',
                account: command.account,
                permissions: update(this.resolve(command.account).permissions),
              });
            }
            const role = roleName(command.role),
              roles = this.roles();
            check(Object.hasOwn(roles, role), 'Unknown role');
            return this.edit(actor, { op: 'role', role, permissions: update(roles[role]) });
          }
          case 'role': {
            const role = roleName(command.role),
              rules = permissions(command.permissions);
            db.run(
              'INSERT INTO access_roles VALUES (?,?,?) ON CONFLICT(realm,role) DO UPDATE SET rules=excluded.rules',
              [realm, role, JSON.stringify(rules)],
            );
            change = { op: command.op, role, permissions: rules };
            break;
          }
          case 'deleteRole': {
            const role = roleName(command.role);
            check(
              role !== 'player' &&
                db.run('DELETE FROM access_roles WHERE realm=? AND role=?', [realm, role]).changes,
              'Unknown or default role',
            );
            change = { op: command.op, role };
            break;
          }
          case 'add':
          case 'remove': {
            const role = roleName(command.role),
              account = this.user(command.account);
            check(
              role !== 'player' &&
                db.query('SELECT 1 FROM access_roles WHERE realm=? AND role=?').get(realm, role),
              'Unknown or default role',
            );
            if (command.op === 'add') {
              db.run('INSERT OR IGNORE INTO memberships(realm,account,role) VALUES (?,?,?)', [
                realm,
                account,
                role,
              ]);
              check(this.resolve(account).roles.length <= 33, 'Too many roles');
            } else
              db.run('DELETE FROM memberships WHERE realm=? AND account=? AND role=?', [
                realm,
                account,
                role,
              ]);
            change = { op: command.op, role, account };
            break;
          }
          case 'override': {
            const account = this.user(command.account),
              rules = permissions(command.permissions);
            db.run(
              'INSERT INTO account_permissions VALUES (?,?,?) ON CONFLICT(realm,account) DO UPDATE SET rules=excluded.rules',
              [realm, account, JSON.stringify(rules)],
            );
            change = { op: command.op, account, permissions: rules };
            break;
          }
          default:
            throw Error('Unknown operation');
        }
        db.run('UPDATE access_versions SET revision=revision+1 WHERE realm=?', [realm]);
        const revision = this.revision;
        db.run('INSERT INTO access_audit VALUES (?,?,?,?,?)', [
          realm,
          revision,
          actor,
          Date.now(),
          JSON.stringify(change),
        ]);
        return { revision, change };
      })
      .immediate();
  }
}
