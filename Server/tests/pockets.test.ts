import { checkPocketStart } from '../packages/shared/pocket';
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import { worldPermissions } from '../packages/shared/permissions';
import { Database } from 'bun:sqlite';
import { reference, sha256 } from '../../src/resources/catalog';
import { makeDimension, encode, decode } from '../../src/engine/world';
import { starterMaterials } from '../../src/project/starter';
import { SceneData, entity, instantiate } from '../../src/engine/scene';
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
    await r.dimensions(alice.session, { op: 'grant', id, account: 'bob', rights: ['visit'] });
    expect(worldPermissions(r.access.resolve('bob'), 'bob', id, space).edit).toBe(false);
    await expect(
      applyAuthorDelta(
        await decode(new Blob([r.worlds.documentBytes(id, r.worlds.bundleFor(id).revision).bytes])),
        new SceneData([]),
        { kind: 'resourceRefs', refs: [] },
        {
          account: 'bob',
          space,
          permissions: worldPermissions(r.access.resolve('bob'), 'bob', id, space),
        },
      ),
    ).rejects.toThrow(/permission/);
    await r.dimensions(alice.session, { op: 'grant', id, account: 'bob', rights: ['visit', 'edit'] });
    const zone = await decode(
        new Blob([r.worlds.documentBytes(id, r.worlds.bundleFor(id).revision).bytes]),
      ),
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

test('legacy pocket migration is idempotent and runtime checkpoints follow the assignment', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ink-pocket-migration-'));
  const cfg: Deployment = {
    realm: 'home',
    database: 'realm.sqlite',
    host: 'localhost',
    port: 0,
    start: 'mill',
    registration: true,
    nodes: [],
    pocketDimensions: { templates: { cottage } },
  };
  const id = 'pd_' + crypto.randomUUID();
  let realm = new Realm(cfg, { dataDir });
  try {
    const world = makeDimension(
      'Existing',
      { surfaces: starterMaterials(), images: {} },
      'interior',
      32,
    );
    world.id = id;
    world.transitions = { return: { zone: 'mill', spawn: 'start' } };
    const item = entity('Original', { x: 10, y: 1, z: 9 });
    world.entities.push(item);
    const file = join(dataDir, 'pocket-dimensions', id, 'world.inkforge');
    await Bun.write(file, encode(world));
    const hash = await sha256(Bun.file(file));
    realm.close();
    const registry = new Database(join(dataDir, cfg.database));
    registry.run('INSERT INTO pockets VALUES(?,?,?,?,?,?)', [
      cfg.realm,
      id,
      world.name,
      'alice',
      'cottage',
      JSON.stringify({ bob: ['visit', 'edit'] }),
    ]);
    registry.close();
    const old = new Database(join(dataDir, 'pocket-dimensions', id, 'properties.sqlite'));
    old.exec(
      'CREATE TABLE game_keys(zone TEXT,name TEXT,id TEXT,state TEXT,value TEXT,description TEXT)',
    );
    old.run('INSERT INTO game_keys VALUES(?,?,?,?,?,?)', [id, 'lamp', 'switch', 'on', null, 'test']);
    old.close();
    realm = new Realm(cfg, { dataDir });
    await realm.initialize();
    const config = realm.pockets.entries.get(id)!;
    expect(config.space?.owner).toBe('alice');
    expect(config.space?.pocket?.grants.bob).toEqual(['visit', 'edit']);
    const first = realm.worlds.bundleFor(id);
    expect(first.documentSha256).toBe(hash);
    const snapshot = realm.pockets.checkout(id);
    expect(snapshot.rows.game_keys[0][2]).toBe('on');
    snapshot.rows.game_keys[0][2] = 'off';
    realm.pockets.checkpoint(id, snapshot.epoch, snapshot.rows);
    const next = realm.pockets.checkout(id);
    expect(next.rows.game_keys[0][2]).toBe('off');
    expect(() => realm.pockets.checkpoint(id, snapshot.epoch, {})).toThrow('Obsolete');
    item.name = 'After migration';
    const saved = await realm.worlds.saveRevision({
      worldId: id,
      config,
      bytes: new Uint8Array(await encode(world).arrayBuffer()),
      createdBy: 'alice',
    });
    expect(realm.worlds.bundleFor(id).revision).toBe(first.revision);
    realm.worlds.activate(id, saved.revision);
    realm.close();
    realm = new Realm(cfg, { dataDir });
    await realm.initialize();
    await realm.initialize();
    expect(realm.worlds.summaries()[0].revisionCount).toBe(2);
    expect(realm.worlds.bundleFor(id).revision).toBe(saved.revision);
    expect(await sha256(Bun.file(file))).toBe(hash);
    expect(realm.pockets.checkout(id).rows.game_keys[0][2]).toBe('off');
    await realm.pockets.reset(id);
    expect(realm.pockets.checkout(id).rows).toEqual({});
  } finally {
    realm.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('passive pocket publication, inherited grants, placement costs and execution boundaries', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ink-passive-'));
  const cfg: Deployment = {
    realm: 'test',
    database: 'accounts.sqlite',
    host: 'localhost',
    port: 0,
    start: 'mill',
    registration: true,
    nodes: [],
    pocketDimensions: { templates: { cottage } },
  };
  const realm = new Realm(cfg, { dataDir });
  try {
    const owner = await realm.authenticate('alice', 'secret12345', true);
    const other = await realm.authenticate('bob', 'secret12345', true);
    for (const account of ['alice', 'bob'])
      realm.access.edit('@operator', {
        op: 'override',
        account,
        permissions: {
          'space.create.home': true,
          'content.passive.create': true,
          'content.passive.publish': true,
        },
      });
    const upload = async (source: string) => {
      const bytes = new TextEncoder().encode(source);
      const hash = await sha256(new Blob([bytes]));
      await realm.contentPutBlob(owner.session, bytes, hash);
      return hash;
    };
    const root = entity('Table');
    const prefab = { name: 'Table', nodes: [root] };
    const json = JSON.stringify(prefab);
    const hash = await upload(json);
    const quota = async () => (await realm.contentList(owner.session)).quota;
    expect((await quota()).pendingBytes).toBe(json.length);
    const input = {
      path: 'table.json',
      sha256: hash,
      kind: 'prefab',
      audience: 'client',
      visibility: 'private',
      publish: true,
    } as const;
    const saved = await realm.contentCommit(owner.session, input);
    const pin = reference(saved.revisions[0]);
    expect((await quota()).pendingBytes).toBe(0);
    expect((await quota()).usedBytes).toBe(json.length);
    await expect(realm.contentCommit(other.session, input)).rejects.toThrow(/upload/i);
    await expect(realm.contentDuplicate(other.session, saved.id, {})).rejects.toThrow();
    const pocket = await realm.pockets.createAdmin('alice', 'cottage', 'Pocket');
    const world = await decode(
      new Blob([
        realm.worlds.documentBytes(pocket.id, realm.worlds.bundleFor(pocket.id).revision).bytes,
      ]),
    );
    world.resourceRefs = [pin];
    world.entities.push(...instantiate(prefab, { x: 5, z: 6 }, pin.id, pin));
    const validate = async (account = 'alice', durable = false) =>
      realm.worlds.validatePocketEdit(
        pocket,
        { account, access: realm.access.resolve(account) },
        new Uint8Array(await encode(world).arrayBuffer()),
        durable,
      );
    await validate();
    expect((await quota()).usedBytes).toBe(json.length);
    realm.worlds.closePocket(pocket.id);
    await expect(validate('bob')).rejects.toThrow(/denied|not found|not authorized/i);
    await validate();
    await validate('bob');
    const extra = await realm.contentCommit(owner.session, {
      ...input,
      path: 'unused.json',
      sha256: await upload(JSON.stringify({ name: 'Unused', nodes: [entity('Unused')] })),
    });
    world.resourceRefs.push(reference(extra.revisions[0]));
    await validate();
    await expect(validate('alice', true)).rejects.toThrow(/Unreferenced pocket resource/);
    world.resourceRefs.pop();
    const placed = world.entities.at(-1)!;
    const originalPin = placed.prefabRef;
    const rootPin = world.resourceRefs[0]!;
    const rootIndex = world.resourceRefs.indexOf(rootPin);
    const { sha256: _rootSha, ...rootWithoutDigest } = rootPin;
    world.resourceRefs[rootIndex] = rootWithoutDigest;
    placed.prefabRef = { ...originalPin!, sha256: '0'.repeat(64) };
    await expect(validate()).rejects.toThrow(/digest mismatch/);
    placed.prefabRef = originalPin;
    world.resourceRefs[rootIndex] = rootPin;
    placed.mesh = 'not-namespaced';
    await expect(validate()).rejects.toThrow(/Unapproved mesh/);
    delete placed.mesh;
    const space = pocket.space!;
    space.limits.maxDocumentBytes = 1;
    await expect(validate()).rejects.toThrow(/document quota/);
    delete space.limits.maxDocumentBytes;
    space.limits.prefabInstances = 1;
    world.entities.push(...instantiate(prefab, { x: 7, z: 6 }, pin.id, pin));
    await expect(validate()).rejects.toThrow(/instance quota/);
    delete space.limits.prefabInstances;
    await expect(validate('bob')).rejects.toThrow();
    world.entities.pop();
    world.entities.at(-1)!.transform.x = 80;
    await expect(validate()).rejects.toThrow(/bounds/);
    world.entities.at(-1)!.transform.x = 5;
    const bad = { ...root, interactive: true };
    const invalid = JSON.stringify({ name: 'Invalid', nodes: [bad] });
    await expect(
      realm.contentCommit(owner.session, { ...input, path: 'bad.json', sha256: await upload(invalid) }),
    ).rejects.toThrow(/behaviour/);
    const script = await realm.content.importLegacyResource({
      id: 'sample:scripts/main.lua',
      sourceKey: 'test',
      kind: 'script',
      audience: 'client',
      dependencies: [],
      visibility: 'public',
      bytes: new TextEncoder().encode('return {}'),
    });
    const unsafe = await realm.content.importLegacyResource({
      id: 'sample:prefabs/unsafe',
      sourceKey: 'test-prefab',
      kind: 'prefab',
      audience: 'client',
      visibility: 'public',
      bytes: new TextEncoder().encode(json),
      dependencies: [reference(script.descriptor)],
    });
    world.resourceRefs.push(reference(unsafe.descriptor));
    await expect(validate()).rejects.toThrow(/passive/i);
    world.resourceRefs.pop();
    const outer = await realm.content.importLegacyResource({
      id: 'sample:prefabs/outer',
      sourceKey: 'test-outer',
      kind: 'prefab',
      audience: 'client',
      visibility: 'public',
      bytes: new TextEncoder().encode(json),
      dependencies: [reference(unsafe.descriptor)],
    });
    world.resourceRefs.push(reference(outer.descriptor));
    await expect(validate()).rejects.toThrow(/passive/i);
    world.resourceRefs.pop();
    expect(
      (await realm.contentList(owner.session, { passive: true })).resources.some(
        (r) => r.id === unsafe.descriptor.id || r.id === outer.descriptor.id,
      ),
    ).toBe(false);
    expect(realm.worlds.summaries()[0].revisionCount).toBe(1);
    await realm.pockets.reset(pocket.id);
    expect(realm.contentDetail(owner.session, saved.id).id).toBe(saved.id);
    await realm.contentUpdateAccess(owner.session, saved.id, {
      visibility: 'restricted',
      grants: [{ subjectKind: 'collective', subjectId: 'wardens', level: 'read' }],
    });
    const manageWardens = (enabled: boolean) =>
      realm.access.edit('@operator', {
        op: 'override',
        account: 'bob',
        permissions: { 'collective.wardens.manage': enabled },
      });
    expect(() => realm.contentDetail(other.session, saved.id)).toThrow();
    manageWardens(true);
    expect(realm.contentDetail(other.session, saved.id).id).toBe(saved.id);
    manageWardens(false);
    expect(() => realm.contentDetail(other.session, saved.id)).toThrow();
  } finally {
    realm.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
