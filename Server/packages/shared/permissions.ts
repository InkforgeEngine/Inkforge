import { check } from './protocol';

export type Permissions = Record<string, boolean>;
export type Effective = { permissions: Permissions };
export type Access = { roles: string[]; permissions: Permissions; effective: Effective };
export const initialRoles: Record<string, Permissions> = {
  player: {
    'account.login': true,
    'account.read': true,
    'server.connect': true,
    'server.move': true,
    'server.interact': true,
    'server.travel': true,
    'server.channels': true,
  },
  gm: {
    'gm.inspect': true,
    'gm.kick': true,
    'gm.message': true,
    'gm.teleport': true,
    'gm.summon': true,
  },
  admin: {
    'admin.*': true,
    'gm.*': true,
    'server.*': true,
    'account.*': true,
    'world.*': true,
    'content.*': true,
    'developer.*': true,
  },
};
export type WorldAction =
  | 'list'
  | 'read'
  | 'maintenance'
  | 'edit'
  | 'resources'
  | 'scripts'
  | 'scripts.server'
  | 'save'
  | 'publish';
export type SpaceAction = Exclude<WorldAction, 'list' | 'scripts.server'>;
export type PocketAccess = 'visit' | 'edit' | 'publish' | 'manage';
export type WorldSpaceConfig = {
  pocket?: {
    template: string;
    name: string;
    collective?: string;
    grants: Record<string, PocketAccess[]>;
    sections: number;
    allowGeometry: boolean;
    extent: number;
  };

  owner: string;
  collaborators?: string[];
  /** Omit bounds for the entire finite zone. */
  bounds?: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
  limits: {
    entities: number;
    scripts: number;
    scale: number;
    maxAssetBytes?: number;
    maxDocumentBytes?: number;
    prefabInstances?: number;
  };
  prefabs?: string[];
  allowTerrain?: boolean;
  allowScripts?: boolean;
};
export type WorldPermissionSet = Record<Exclude<WorldAction, 'list'>, boolean>;
const worldActions: readonly Exclude<WorldAction, 'list'>[] = [
  'read',
  'maintenance',
  'edit',
  'resources',
  'scripts',
  'scripts.server',
  'save',
  'publish',
];
const keyPattern = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
export function validPermission(key: string) {
  return typeof key === 'string' && key.length <= 160 && keyPattern.test(key);
}
export function permissions(input: unknown): Permissions {
  check(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(input)),
    'Expected a permission map',
  );
  const entries = Object.entries(input);
  check(entries.length <= 256, 'Too many permissions');
  for (const [key, value] of entries) {
    const prefix = key.endsWith('.*') ? key.slice(0, -2) : key;
    check(
      key.length <= 160 && (key === '*' || validPermission(prefix)) && typeof value === 'boolean',
      'Invalid permission',
    );
  }
  return Object.fromEntries(entries);
}
function match(map: Permissions, key: string) {
  if (Object.hasOwn(map, key)) return map[key];
  for (let dot = key.lastIndexOf('.'); dot > 0; dot = key.lastIndexOf('.', dot - 1)) {
    const wildcard = key.slice(0, dot) + '.*';
    if (Object.hasOwn(map, wildcard)) return map[wildcard];
  }
  if (Object.hasOwn(map, '*')) return map['*'];
}
const standardKeys = [
  ...Object.keys(initialRoles.player),
  'gm.inspect',
  'gm.kick',
  'gm.ban',
  'gm.kill',
  'gm.teleport',
  'gm.summon',
  'gm.message',
  'admin.roles.read',
  'admin.access.manage',
  'admin.accounts.read',
  'admin.accounts.create',
  'admin.accounts.edit',
  'admin.accounts.ban',
  'admin.accounts.password',
  'admin.accounts.sessions',
  'admin.accounts.delete',
  'admin.gateway.read',
  'admin.gateway.manage',
  'admin.gateway.broadcast',
  'admin.gateway.lifecycle',
  'admin.servers.read',
  'admin.servers.manage',
  'admin.servers.lifecycle',
  'admin.servers.announce',
  'admin.pockets.read',
  'admin.pockets.manage',
  'admin.console.read',
  'admin.console.exec',
  'admin.audit.read',
  'admin.protected',
  'world.list',
  'world.read',
  'world.maintenance',
  'world.edit',
  'world.resources',
  'world.scripts',
  'world.scripts.server',
  'world.save',
  'world.publish',
  'content.read',
  'content.passive.create',
  'content.passive.publish',
  'content.create',
  'content.edit',
  'content.publish',
  'content.manage',
  'content.execute',
  'character.appearance.assign',
  'developer.debug',
  'developer.ai.inspect',
];
 export function can(access: Pick<Access, 'effective'>, key: string) {
  return validPermission(key) && match(access.effective.permissions, key) === true;
}
/** Authoring permission for gateway-managed content (create drafts and edit owned/granted resources). */
export function canAuthorContent(access: Pick<Access, 'effective'>): boolean {
  return can(access, 'content.passive.create') || canAuthorAllKinds(access);
}
export function canAuthorAllKinds(access: Pick<Access, 'effective'>): boolean {
  return (
    can(access, 'content.create') ||
    can(access, 'content.edit') ||
    can(access, 'content.manage') ||
    can(access, 'world.edit') ||
    can(access, 'world.publish')
  );
}
/** Publication/access-management permission for gateway-managed content. */
export function canPublishContent(access: Pick<Access, 'effective'>): boolean {
  return can(access, 'content.passive.publish') || canPublishAllKinds(access);
}
export function canPublishAllKinds(access: Pick<Access, 'effective'>): boolean {
  return (
    can(access, 'content.publish') ||
    can(access, 'content.manage') ||
    can(access, 'world.publish') ||
    can(access, 'world.edit')
  );
}
export function canManageContent(access: Pick<Access, 'effective'>): boolean {
  return can(access, 'content.manage');
}
/** Authorized operator/account administration authority for assigning a character appearance. */
export function canAssignAppearance(access: Pick<Access, 'effective'>): boolean {
  return (
    can(access, 'character.appearance.assign') ||
    can(access, 'admin.accounts.edit') ||
    can(access, 'admin.*')
  );
}
/**
 * Check whether an account may inspect hosted authoritative AI diagnostics.
 * Explicit `developer.ai.inspect: false` always wins even if `developer.debug` or `developer.*` is granted.
 */
export function canInspectHostedAi(access: Pick<Access, 'effective'>): boolean {
  const perms = access.effective.permissions;
  // Hosted diagnostics travel over the reserved game-server channel.
  if (!can(access, 'server.channels')) return false;
  if (Object.hasOwn(perms, 'developer.ai.inspect') && perms['developer.ai.inspect'] === false) {
    return false;
  }
  return can(access, 'developer.ai.inspect') || can(access, 'developer.debug');
}
/** Evaluate a world-scoped permission, honoring space ownership and collaborator membership.
 * Space membership NEVER grants `scripts.server`.
 */
export function canWorld(
  access: Pick<Access, 'effective'>,
  account: string,
  zoneId: string,
  action: WorldAction,
  space?: WorldSpaceConfig,
): boolean {
  if (space?.pocket) {
    if (action === 'scripts' || action === 'scripts.server' || action === 'resources') return false;
    const rights = pocketRights(space, account, access);
    const required =
      action === 'publish' ? 'publish' : action === 'list' || action === 'read' ? 'read' : 'edit';
    const key = 'world.' + zoneId + '.' + action;
    if (match(access.effective.permissions, key) === false) return false;
    return (
      rights.includes('manage') ||
      (required === 'read'
        ? rights.includes('edit') || rights.includes('publish')
        : rights.includes(required))
    );
  }
  const globalKey = 'world.' + action;
  if (action === 'list') {
    return can(access, globalKey);
  }
  const scopedKey = `world.${zoneId}.${action}`;
  // Explicit scoped deny/allow always overrides global rules.
  const scopedMatch = match(access.effective.permissions, scopedKey);
  if (scopedMatch !== undefined) return scopedMatch === true;
  if (can(access, globalKey)) return true;
  if (!space || action === 'scripts.server') return false;
  const user = account.toLowerCase();
  const isOwner = space.owner.toLowerCase() === user;
  const isCollab = (space.collaborators ?? []).some((c) => c.toLowerCase() === user);
  if (!isOwner && !isCollab) return false;
  if (action === 'scripts') return space.allowScripts !== false;
  return true;
}
export function worldPermissions(
  access: Pick<Access, 'effective'>,
  account: string,
  zoneId: string,
  space?: WorldSpaceConfig,
): WorldPermissionSet {
  const out = {} as WorldPermissionSet;
  for (const action of worldActions) {
    out[action] = canWorld(access, account, zoneId, action, space);
  }
  return out;
}
/** Resolve in assignment order. User overrides are always the last layer.
 * Expand known keys so ordinary UI checks can read effective.permissions[key].
 * Keep wildcard entries for custom names that a world introduces later.
 */
export function combine(
  roles: Record<string, Permissions>,
  members: string[],
  permissions: Permissions,
): Access {
  const names = ['player', ...members];
  const layers = [...names.map((name) => roles[name]), permissions].reverse();
  const keys = new Set([...standardKeys, ...layers.flatMap(Object.keys)]);
  const effective: Permissions = Object.create(null);
  for (const key of keys) {
    for (const layer of layers) {
      const decision = match(layer, key);
      if (decision !== undefined) {
        effective[key] = decision;
        break;
      }
    }
  }
  return { roles: names, permissions, effective: { permissions: effective } };
}

export type AccessEdit =
  | { op: 'createRole'; role: string }
  | ({ op: 'rule'; key: string; value: boolean | null } & ({ role: string } | { account: string }))
  | { op: 'role'; role: string; permissions: Permissions }
  | { op: 'deleteRole'; role: string }
  | { op: 'add' | 'remove'; account: string; role: string }
  | { op: 'override'; account: string; permissions: Permissions };
export type AccessRequest = AccessEdit | { op: 'roles' } | { op: 'inspect' | 'kick'; account: string };

export function pocketRights(
  space: WorldSpaceConfig,
  account: string,
  access: Pick<Access, 'effective'> & Partial<Pick<Access, 'roles'>>,
): PocketAccess[] {
  const p = space.pocket!;
  const ownerMatch =
    String(account ?? '').toLowerCase() === String(space.owner ?? '').toLowerCase();
  if (p.collective ? can(access, 'collective.' + p.collective + '.manage') : ownerMatch)
    return ['manage', 'visit', 'edit', 'publish'];
  const normalized = String(account ?? '').toLowerCase();
  const grantKey = Object.hasOwn(p.grants, account)
    ? account
    : Object.hasOwn(p.grants, normalized)
      ? normalized
      : Object.keys(p.grants).find((key) => key.toLowerCase() === normalized);
  const rights = grantKey ? [...p.grants[grantKey]] : [];
  if (p.collective && access.roles?.includes(p.collective)) rights.push('visit');
  return rights;
}
