import { Database } from 'bun:sqlite';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { pocketRows, validateRows, type PocketRows } from '../shared/pocketState';
import type { WorldRepository } from './worlds';
import { accountName } from './access';
import { check } from '@inkforge/shared/protocol';
import {
  can,
  pocketRights,
  type Access,
  type PocketAccess,
  type WorldSpaceConfig,
} from '@inkforge/shared/permissions';
import type { Deployment, PocketTemplate, ZoneConfig } from '@inkforge/shared/deployment';
import { checkPocketStart, validatePocket } from '@inkforge/shared/pocket';
import { decode, encode, makeDimension } from '../../../src/engine/world';
import { starterMaterials } from '../../../src/project/starter';

type RecordRow = { id: string; name: string; owner: string; template: string; grants: string };
export type PocketRequest =
  | { op: 'list' }
  | { op: 'create'; template: string; name: string; collective?: string }
  | { op: 'grant'; id: string; account: string; rights: PocketAccess[] };
function validateTemplate(key: string, t: PocketTemplate) {
  check(
    /^[a-z0-9_-]{1,48}$/.test(key) &&
      typeof t.name === 'string' &&
      t.name.trim().length > 0 &&
      t.name.length <= 64 &&
      ['interior', 'exterior', 'dungeon'].includes(t.preset) &&
      Number.isInteger(t.extent) &&
      t.extent >= 16 &&
      t.extent <= 512 &&
      typeof t.createPermission === 'string' &&
      t.createPermission.length > 0 &&
      Number.isInteger(t.maxOwned) &&
      t.maxOwned > 0 &&
      t.limits.entities > 0 &&
      t.limits.entities <= 5000 &&
      t.limits.scale > 0 &&
      t.limits.scale <= 32 &&
      [t.limits.maxDocumentBytes, t.limits.prefabInstances].every(
        (value) => value === undefined || (Number.isSafeInteger(value) && value > 0),
      ),
    'Invalid pocket template ' + key,
  );
}

export class Pockets {
  readonly templates: Record<string, PocketTemplate>;
  readonly entries = new Map<string, ZoneConfig>();
  constructor(
    private db: Database,
    private config: Deployment,
    private data: string,
    private worlds: string,
    private repository: WorldRepository,
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS pocket_state(realm TEXT, zone TEXT, epoch TEXT, snapshot TEXT, PRIMARY KEY(realm,zone))',
    );
    config.pocketDimensions ??= { templates: {} };
    this.templates = config.pocketDimensions.templates;
    for (const [key, t] of Object.entries(this.templates)) {
      validateTemplate(key, t);
    }
    db.exec(
      'CREATE TABLE IF NOT EXISTS pockets(realm TEXT,id TEXT PRIMARY KEY,name TEXT,owner TEXT,template TEXT,grants TEXT);CREATE INDEX IF NOT EXISTS pocket_owner ON pockets(realm,owner,template)',
    );
    for (const row of db
      .query<RecordRow, [string]>('SELECT * FROM pockets WHERE realm=?')
      .all(config.realm)) {
      if (Object.hasOwn(this.templates, row.template)) this.entries.set(row.id, this.describe(row));
    }
  }
  checkout(id: string) {
    const existing = this.db
      .query<{ epoch: string; snapshot: string }, [string, string]>(
        'SELECT epoch, snapshot FROM pocket_state WHERE realm=? AND zone=?',
      )
      .get(this.config.realm, id);
    let rows: PocketRows = existing ? JSON.parse(existing.snapshot) : {};
    if (!existing) {
      const path = join(this.data, 'pocket-dimensions', id, 'properties.sqlite');
      if (existsSync(path)) {
        const source = new Database(path, { readonly: true });
        try {
          rows = pocketRows(source, id);
        } finally {
          source.close();
        }
      }
    }
    const epoch = crypto.randomUUID();
    this.db.run('INSERT OR REPLACE INTO pocket_state VALUES (?,?,?,?)', [
      this.config.realm,
      id,
      epoch,
      JSON.stringify(rows),
    ]);
    return { previous: existing?.epoch ?? '', epoch, rows };
  }

  checkpoint(id: string, epoch: string, rows: PocketRows) {
    validateRows(rows);
    const saved = this.db.run(
      'UPDATE pocket_state SET snapshot=? WHERE realm=? AND zone=? AND epoch=?',
      [JSON.stringify(rows), this.config.realm, id, epoch],
    );
    check(saved.changes === 1, 'Obsolete pocket assignment');
  }

  listTemplates() {
    return Object.entries(this.templates).map(([id, tpl]) => {
      let instanceCount = 0;
      for (const entry of this.entries.values()) {
        if (entry.space?.pocket?.template === id) instanceCount++;
      }
      return { id, ...tpl, instanceCount };
    });
  }
  upsertTemplate(id: string, tpl: PocketTemplate) {
    const key = id.trim().toLowerCase();
    validateTemplate(key, tpl);
    this.templates[key] = structuredClone(tpl);
    return { id: key, ...this.templates[key] };
  }
  deleteTemplate(id: string) {
    const key = id.trim().toLowerCase();
    check(Object.hasOwn(this.templates, key), 'Unknown pocket template');
    for (const entry of this.entries.values()) {
      check(entry.space?.pocket?.template !== key, 'Template is in use by existing instances');
    }
    delete this.templates[key];
  }
  private describe(row: RecordRow): ZoneConfig {
    const t = this.templates[row.template],
      n = t.extent;
    const space: WorldSpaceConfig = {
      owner: row.owner,
      allowTerrain: t.preset === 'exterior' && !!t.allowTerrain,
      allowScripts: false,
      limits: { ...t.limits, scripts: 0 },
      bounds: { min: { x: 0, y: t.minY ?? -64, z: 0 }, max: { x: n, y: t.maxY ?? 128, z: n } },
      pocket: {
        name: row.name,
        template: row.template,
        collective: row.owner.startsWith('@') ? row.owner.slice(1) : undefined,
        grants: JSON.parse(row.grants),
        extent: n,
        sections: t.limits.sections ?? 48,
        allowGeometry: t.allowGeometry ?? t.preset === 'dungeon',
      },
    };
    return {
      id: row.id,
      file: resolve(this.data, 'pocket-dimensions', row.id, 'world.inkforge'),
      publicExits: ['return'],
      space,
    };
  }
  list(account: string, access: Access) {
    const spaces = [];
    for (const [id, z] of this.entries) {
      const space = z.space!,
        p = space.pocket!,
        rights = pocketRights(space, account, access);
      if (rights.length)
        spaces.push({
          id,
          name: p.name,
          owner: space.owner,
          rights,
          template: p.template,
          limits: space.limits,
          extent: p.extent,
          geometry: p.allowGeometry,
          terrain: space.allowTerrain,
          grants: rights.includes('manage') ? p.grants : undefined,
        });
    }
    const collectives = Object.keys(this.config.pocketDimensions?.collectives ?? {}).filter((key) =>
      can(access, 'collective.' + key + '.manage'),
    );
    const templates = Object.entries(this.templates)
      .filter(([, t]) => can(access, t.createPermission) && (!t.collective || collectives.length))
      .map(([id, t]) => ({
        id,
        name: t.name,
        extent: t.extent,
        preset: t.preset,
        collective: t.collective,
        maxOwned: t.maxOwned,
      }));
    return { templates, collectives, spaces };
  }
  grant(account: string, access: Access, req: Extract<PocketRequest, { op: 'grant' }>) {
    const space = this.entries.get(req.id)?.space;
    check(space && pocketRights(space, account, access).includes('manage'), 'Access denied');
    const user = accountName(req.account);
    check(this.db.query('SELECT 1 FROM accounts WHERE name=?').get(user), 'Unknown account');
    check(
      Array.isArray(req.rights) &&
        req.rights.length <= 4 &&
        req.rights.every((r) => ['edit', 'visit', 'publish', 'manage'].includes(r)),
      'Invalid grants',
    );
    const grants = { ...space.pocket!.grants, [user]: [...new Set(req.rights)] };
    if (!req.rights.length) delete grants[user];
    check(Object.keys(grants).length <= 128, 'Collaborator limit reached');
    this.db.run('UPDATE pockets SET grants=? WHERE realm=? AND id=?', [
      JSON.stringify(grants),
      this.config.realm,
      req.id,
    ]);
    space.pocket!.grants = grants;
    return user;
  }
  async create(
    account: string,
    access: Access,
    req: Extract<PocketRequest, { op: 'create' }>,
    refresh: () => Access,
  ) {
    const key = req.template,
      t = this.templates[key];
    check(Object.hasOwn(this.templates, key) && can(access, t.createPermission), 'Access denied');
    check(
      typeof req.name === 'string' && req.name.trim().length > 0 && req.name.length <= 64,
      'Invalid name',
    );
    const collective = req.collective;
    const eligible = (a: Access) =>
      can(a, t.createPermission) &&
      (!t.collective ||
        (!!collective &&
          Object.hasOwn(this.config.pocketDimensions?.collectives ?? {}, collective) &&
          can(a, 'collective.' + collective + '.manage')));
    check(eligible(access), 'Access denied');
    const row = {
      id: 'pd_' + crypto.randomUUID(),
      name: req.name.trim(),
      owner: t.collective ? '@' + collective : account,
      template: key,
      grants: '{}',
    };
    const available = () =>
      check(
        (
          this.db
            .query('SELECT count(*) n FROM pockets WHERE realm=? AND owner=? AND template=?')
            .get(this.config.realm, row.owner, key) as { n: number }
        ).n < t.maxOwned,
        'Ownership limit reached',
      );
    available();
    const zone = t.source
      ? await decode(Bun.file(resolve(this.worlds, t.source)))
      : makeDimension(row.name, { surfaces: starterMaterials(), images: {} }, t.preset, t.extent);
    check(zone.dimension === t.preset, 'Source preset mismatch');
    const config = this.describe(row);
    zone.id = row.id;
    zone.name = row.name;
    zone.metadata = {};
    zone.transitions = { return: { zone: this.config.start, spawn: 'start' } };
    validatePocket(zone, config.space!);
    checkPocketStart(zone);
    const bytes = new Uint8Array(await encode(zone).arrayBuffer());
    await this.repository.saveRevision({
      worldId: row.id,
      bytes,
      config,
      createdBy: account,
      onCommit: () => {
        check(eligible(refresh()), 'Access denied');
        available();
        this.db.run('INSERT INTO pockets VALUES (?,?,?,?,?,?)', [
          this.config.realm,
          row.id,
          row.name,
          row.owner,
          key,
          row.grants,
        ]);
      },
    });
    this.entries.set(row.id, config);
    return config;
  }

  async createAdmin(ownerRaw: string, templateKey: string, nameRaw: string): Promise<ZoneConfig> {
    const key = String(templateKey ?? '').trim();
    const t = this.templates[key];
    check(Object.hasOwn(this.templates, key), 'Unknown pocket template: ' + key);
    const name = String(nameRaw ?? '').trim();
    check(name.length > 0 && name.length <= 64, 'Invalid space name');
    const owner = String(ownerRaw ?? '').trim();
    check(owner.length > 0 && owner.length <= 64, 'Invalid owner account');
    const normalizedOwner = owner.startsWith('@') ? owner : accountName(owner);
    const row = {
      id: 'pd_' + crypto.randomUUID(),
      name,
      owner: normalizedOwner,
      template: key,
      grants: '{}',
    };
    const zone = t.source
      ? await decode(Bun.file(resolve(this.worlds, t.source)))
      : makeDimension(row.name, { surfaces: starterMaterials(), images: {} }, t.preset, t.extent);
    check(zone.dimension === t.preset, 'Source preset mismatch');
    const config = this.describe(row);
    zone.id = row.id;
    zone.name = row.name;
    zone.metadata = {};
    zone.transitions = { return: { zone: this.config.start, spawn: 'start' } };
    validatePocket(zone, config.space!);
    checkPocketStart(zone);
    const bytes = new Uint8Array(await encode(zone).arrayBuffer());
    await this.repository.saveRevision({
      worldId: row.id,
      bytes,
      config,
      createdBy: normalizedOwner,
      onCommit: () => {
        this.db.run('INSERT INTO pockets VALUES (?,?,?,?,?,?)', [
          this.config.realm,
          row.id,
          row.name,
          row.owner,
          key,
          row.grants,
        ]);
      },
    });
    this.entries.set(row.id, config);
    return config;
  }

  async reset(id: string): Promise<ZoneConfig> {
    const config = this.entries.get(id);
    check(config?.space?.pocket, 'Not a pocket dimension');
    const key = config.space.pocket.template;
    const t = this.templates[key];
    check(Object.hasOwn(this.templates, key), 'Template missing for space: ' + key);
    const zone = t.source
      ? await decode(Bun.file(resolve(this.worlds, t.source)))
      : makeDimension(config.space.pocket.name, { surfaces: starterMaterials(), images: {} }, t.preset, t.extent);
    check(zone.dimension === t.preset, 'Source preset mismatch');
    zone.id = config.id;
    zone.name = config.space.pocket.name;
    zone.metadata = {};
    zone.transitions = { return: { zone: this.config.start, spawn: 'start' } };
    validatePocket(zone, config.space);
    checkPocketStart(zone);
    const bytes = new Uint8Array(await encode(zone).arrayBuffer());
    const saved = await this.repository.saveRevision({
      worldId: id,
      bytes,
      config,
      createdBy: 'pocket-reset',
    });
    this.repository.activate(id, saved.revision);
    this.db.run('INSERT OR REPLACE INTO pocket_state VALUES (?,?,?,?)', [
      this.config.realm,
      id,
      crypto.randomUUID(),
      '{}',
    ]);
    return config;
  }
}