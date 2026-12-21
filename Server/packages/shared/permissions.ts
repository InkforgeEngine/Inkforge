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
  gm: { 'gm.inspect': true, 'gm.kick': true },
  admin: { 'admin.*': true, 'gm.*': true, 'server.*': true, 'account.*': true },
};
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
  ...Object.keys(initialRoles.gm),
  'admin.roles.read',
  'admin.access.manage',
  'admin.protected',
];
export function can(access: Pick<Access, 'effective'>, key: string) {
  return validPermission(key) && match(access.effective.permissions, key) === true;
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
