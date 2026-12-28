import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { AccessStore } from '../packages/gateway/access';
import { can, combine, permissions, pocketRights } from '../packages/shared/permissions';

test('role order, account overrides, exact keys, nested wildcards and default deny', () => {
  const roles = {
    player: { 'server.move': true },
    builder: { 'world.*': true, 'world.build.*': false, 'world.build.wall': true },
    guest: { 'world.build.wall': false, 'server.move': false },
  };
  const access = combine(roles, ['builder', 'guest'], { 'server.move': true, 'world.read': false });
  expect(access.roles).toEqual(['player', 'builder', 'guest']);
  expect(can(access, 'server.move')).toBe(true);
  expect(access.effective.permissions['world.build.wall']).toBe(false);
  expect(can(access, 'world.read')).toBe(false);
  expect(can(access, 'world.build.door')).toBe(false);
  expect(can(access, 'world.play')).toBe(true);
  expect(can(access, 'world')).toBe(false);
  expect(can(access, 'admin.access.manage')).toBe(false);
  expect(can(access, 'toString')).toBe(false);
  expect(can(combine(roles, ['guest', 'builder'], {}), 'world.build.wall')).toBe(true);
  expect(can(combine(roles, ['builder'], { 'world.*': false }), 'world.build.wall')).toBe(false);
  expect(can(combine(roles, [], { '*': true, 'gm.*': false }), 'gm.inspect')).toBe(false);
});
test('pocket rights compare owner and grant accounts case-insensitively', () => {
  const space = {
    owner: 'Alice',
    limits: { entities: 10, scripts: 0, scale: 1 },
    pocket: {
      template: 'cottage',
      name: 'Cottage',
      grants: { Bob: ['visit'] as ('visit' | 'edit' | 'publish' | 'manage')[] },
      sections: 0,
      allowGeometry: true,
      extent: 16,
    },
  };
  const access = combine({ player: { 'server.connect': true } }, [], {});
  expect(pocketRights(space, 'alice', access)).toEqual(['manage', 'visit', 'edit', 'publish']);
  expect(pocketRights(space, 'bob', access)).toEqual(['visit']);
  expect(pocketRights(space, 'carol', access)).toEqual([]);
});
test('reject malformed and non-boolean permission maps', () => {
  for (const input of [
    null,
    [],
    true,
    'admin.*',
    { 'server.move': 0 },
    { 'a..b': true },
    { '*.anything': true },
    { '': true },
    { 'a.**': true },
    { 'world.build': 'false' },
  ])
    expect(() => permissions(input)).toThrow();
});
test('realm-scoped groups survive reopening, per-key edits preserve other rules, deletion clears membership', () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE accounts(name TEXT PRIMARY KEY); INSERT INTO accounts VALUES ('alex')");
  const a = new AccessStore(db, 'a'),
    b = new AccessStore(db, 'b');
  const account = 'alex',
    role = 'builders';
  try {
    a.edit('owner', { op: 'createRole', role });
    expect(() => a.edit('owner', { op: 'createRole', role })).toThrow();
    a.edit('owner', { op: 'rule', role, key: 'my.zone.build', value: true });
    a.edit('owner', { op: 'add', role, account });
    a.edit('owner', { op: 'rule', account, key: 'my.zone.build', value: false });
    a.edit('owner', { op: 'rule', account, key: 'other.custom', value: true });
    expect(can(a.resolve(account), 'my.zone.build')).toBe(false);
    a.edit('owner', { op: 'rule', account, key: 'my.zone.build', value: null });
    db.exec('VACUUM');
    const again = new AccessStore(db, 'a');
    expect(again.resolve('ALEX').permissions).toEqual({ 'other.custom': true });
    expect(can(again.resolve(account), 'my.zone.build')).toBe(true);
    expect(b.resolve(account).roles).toEqual(['player']);
    expect(can(b.resolve(account), 'other.custom')).toBe(false);
    expect(() => a.edit('owner', { op: 'deleteRole', role: 'player' })).toThrow();
    expect(() => a.edit('owner', { op: 'add', role: 'admin', account: 'unregistered' })).toThrow();
    a.edit('owner', { op: 'deleteRole', role });
    expect(again.resolve(account).roles).toEqual(['player']);
    expect(a.revision).toBe(7);
    expect(db.query('SELECT count(*) AS n FROM access_audit').get()).toEqual({ n: 7 });
  } finally {
    db.close();
  }
});
