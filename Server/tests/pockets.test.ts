import { checkPocketStart } from '../packages/shared/pocket';
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import { worldPermissions } from '../packages/shared/permissions';
import { decode } from '../../src/engine/world';
import { SceneData, entity } from '../../src/engine/scene';
import { applyAuthorDelta } from '../packages/shared/authoring';
import type { Deployment, PocketTemplate } from '../packages/shared/deployment';
const cottage: PocketTemplate = {
  preset: 'interior',
  extent: 32,
  createPermission: 'space.create.home',
  limits: { scale: 3, entities: 4, scripts: 0 },
  name: 'Cottage',
  maxOwned: 1,
};
test('personal and collective policy survives registry restart and membership changes', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ink-pockets-'));
  const config: Deployment = {
    realm: 'test',
    database: 'accounts.sqlite',
    host: 'localhost',
    port: 0,
    start: 'mill',
    registration: true,
    nodes: [],
    pocketDimensions: {
      collectives: { wardens: 'Wardens' },
      templates: { cottage, hall: { ...cottage, collective: true } },
    },
  };
  let r = new Realm(config, { dataDir });
  try {
    const alice = await r.authenticate('alice', 'secret12345', true),
      bob = await r.authenticate('bob', 'secret12345', true);
    const create = { op: 'create', name: 'Cottage', template: 'cottage' } as const;
    await expect(r.dimensions(bob.session, create)).rejects.toThrow('denied');
    r.access.edit('@operator', {
      op: 'override',
      account: 'alice',
      permissions: { 'space.create.home': true, 'collective.wardens.manage': true },
    });
    const id = (await r.dimensions(alice.session, create)).spaces[0].id;
    await expect(r.dimensions(alice.session, create)).rejects.toThrow('limit');
    expect((await r.dimensions(bob.session, { op: 'list' })).spaces).toHaveLength(0);
    await expect(
      r.dimensions(bob.session, { op: 'grant', id, account: 'bob', rights: ['manage'] }),
    ).rejects.toThrow('denied');
    await r.dimensions(alice.session, { op: 'grant', id, account: 'bob', rights: ['visit', 'edit'] });
    const cfg = r.pockets.entries.get(id)!,
      space = cfg.space!,
      permissions = worldPermissions(r.access.resolve('bob'), 'bob', id, space);
    expect(permissions.edit).toBe(true);
    expect(permissions.publish).toBe(false);
    const zone = await decode(Bun.file(cfg.file)),
      scene = new SceneData(zone.entities);
    checkPocketStart(zone, scene);
    expect(() => checkPocketStart({ ...zone, entities: [] })).toThrow('walkable surface');
    const apply = (patch: Parameters<typeof applyAuthorDelta>[2]) =>
      applyAuthorDelta(zone, scene, patch, { permissions, space, account: 'bob' });
    await expect(
      apply({ kind: 'field', field: 'libraryRefs', value: ['private:foo'] }),
    ).rejects.toThrow();
    await expect(apply({ kind: 'entities', upsert: [entity('bad', { x: 80 })] })).rejects.toThrow();
    await expect(
      apply({ kind: 'entities', upsert: [entity('a'), entity('b'), entity('c')] }),
    ).rejects.toThrow();
    await expect(
      apply({ kind: 'entities', upsert: [entity('chair', { x: 9, z: 9 })] }),
    ).resolves.toBeDefined();
    const hall = (
      await r.dimensions(alice.session, { ...create, template: 'hall', collective: 'wardens' })
    ).spaces.find((p) => p.owner === '@wardens')!;
    r.access.edit('@operator', { op: 'override', account: 'alice', permissions: {} });
    r.access.edit('@operator', {
      op: 'override',
      account: 'bob',
      permissions: { 'collective.wardens.manage': true },
    });
    r.close();
    r = new Realm(config, { dataDir });
    const logged = await r.authenticate('bob', 'secret12345', false);
    const list = await r.dimensions(logged.session, { op: 'list' });
    expect(list.spaces.find((p) => p.id === hall.id)?.rights).toContain('manage');
    expect(list.spaces.find((p) => p.id === id)?.rights).toContain('edit');
  } finally {
    r.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
