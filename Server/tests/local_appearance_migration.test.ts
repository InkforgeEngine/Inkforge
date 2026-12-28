import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLuaBridge } from '../../node_modules/webluabridge/mod.ts';
import { Realm } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import {
  bearer,
  makeHeaders,
  makeReply,
  type Deployment,
} from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { Modes, grants } from '../../src/engine/access';
import { Session } from '../../src/engine/session';
import { decode, encode, type Zone } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import type { EngineBridge } from '../../src/scripting/runtime';
import { Resources } from '../../src/resources/resolver';
import { foundation } from '../../src/resources/foundation';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';
import { engineContentCollection } from '../../src/resources/engineContent';
import { reference, resourceId } from '../../src/resources/catalog';
import { RealmSession } from '../../src/multiplayer/client';
import { exportPortableResourcePack } from '../../src/resources/authoringExport';
import { ResourceExportBlockedError } from '../../src/resources/restrictions';
import { getClockTime, scheduleTimer, cancelTimer } from '../../src/scripting/clock';

const root = resolve(import.meta.dir, '../..');
const bootstrap = await Bun.file(join(root, 'src/scripting/lua/engine/scene.lua')).text();
const BASE = 'engine://models/characters/SuperheroBase/Hair_Long.gltf';
const HAIR = 'engine://models/characters/SuperheroBase/Hair_Buns.gltf';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function hostBridge() {
  const bridge = (await createLuaBridge()) as unknown as EngineBridge;
  bridge.setGlobal('Clock', {
    now: getClockTime,
    after: (seconds: number, fn: () => void) => scheduleTimer(seconds, false, fn),
    cancel: cancelTimer,
  });
  return bridge;
}

test('local reusable representations are portable across save/export/reopen and migrate to published gateway resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-local-appearance-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 8 * 1024 * 1024;
  const config: Deployment = {
    realm: 'local-appearance',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'starter',
    registration: true,
    nodes: [],
  };
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());
  await realm.authenticate('alice', 'password-12345', true);
  realm.access.edit('@operator', {
    op: 'override',
    account: 'alice',
    permissions: { 'content.create': true, 'content.edit': true, 'content.publish': true },
  });
  const auth = await realm.authenticate('alice', 'password-12345', false);
  const headers = makeHeaders('*');
  const reply = makeReply('*');
  const logger = createLogger('error', { silent: true });
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: settings.content.maxUploadBytes + 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      try {
        if (url.pathname === '/content' || url.pathname.startsWith('/content/')) {
          return handleContentRequest(
            request,
            url,
            realm,
            bearer(request) ?? '',
            settings.content.maxUploadBytes,
            reply,
            headers,
            logger,
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message }, 400);
      }
    },
  });
  cleanup.push(() => http.stop(true));
  const url = `http://127.0.0.1:${http.port!}`;

  const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
  const engineContent = () =>
    engineContentCollection(index, async (relativePath: string) =>
      new Blob([await Bun.file(join(root, 'public/content', relativePath)).arrayBuffer()]),
    );
  const localResources = new Resources('client');
  localResources.mount(await foundation());
  localResources.mount(engineContent());
  const bridge = await hostBridge();
  cleanup.push(() => bridge.close());
  const zone = await decode(Bun.file(join(root, 'public/starter.inkforge')));
  zone.id = 'starter';
  zone.name = 'Starter';
  zone.libraryRefs = [];
  zone.rpg = undefined;
  zone.ai = undefined;
  zone.scripts = {};
  zone.prefabs = {};
  zone.assets = {};
  zone.entities = [];
  zone.resourceRefs = [];
  let saved: Blob | undefined;
  const store = {
    async save(value: Zone) {
      saved = encode(value);
    },
    async load() {
      return decode(saved!);
    },
  };
  const session = new Session(zone, new Modes(grants), bridge, bootstrap, store, () => {}, localResources);
  cleanup.push(() => session.dispose());
  session.modeTo('editor');

  const regions = [
    { id: 'panel', mesh: 'mesh:0:12b41f0d', triangles: '0-4,8' },
    { id: 'trim', mesh: 'mesh:0:12b41f0d', triangles: '5' },
  ];
  const regionId = await session.upsertModelRegions(BASE, regions, undefined, {
    restrictions: ['export'],
  });
  expect(regionId).toStartWith('project:model-regions/');
  expect(localResources.exportPolicy(regionId).allowed).toBe(false);
  const localRepresentation = {
    base: BASE,
    regionSet: regionId,
    parts: [{ id: 'crest', mesh: HAIR, mode: 'replace' as const, replaces: ['panel'] }],
    scale: 1.05,
  };
  const representationId = await session.upsertRepresentation(localRepresentation, 'Starter crest');
  expect(representationId).toStartWith('project:representations/');
  const representationDescriptor = localResources.describe(representationId);
  expect(representationDescriptor.kind).toBe('representation');
  expect(representationDescriptor.restrictions).toBeUndefined();
  const localRepresentationPolicy = localResources.exportPolicy(representationId);
  expect(localRepresentationPolicy.allowed).toBe(false);
  expect(localRepresentationPolicy.blockers[0]).toMatchObject({
    inherited: true,
    authority: 'creator',
    resource: { id: regionId },
    path: [{ id: representationId }, { id: regionId }],
  });
  const hero = entity('Hero', zone.spawns.start);
  hero.representationRef = reference(representationDescriptor);
  session.add([hero]);
  await session.save();

  // Portable local export retains the definitions and their exact pins.
  const exported = await decode(saved!);
  expect(exported.modelRegionResources).toHaveLength(1);
  expect(exported.representationResources).toHaveLength(1);
  expect(exported.modelRegionResources![0]!.restrictions).toEqual(['export']);
  expect(exported.modelRegionResources![0]!.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'creator', source: 'local' },
  ]);
  expect(exported.representationResources![0]!.value).toEqual(localRepresentation);
  expect(exported.entities.find((node) => node.id === hero.id)?.representationRef).toEqual(
    reference(representationDescriptor),
  );
  const reopenedResources = new Resources('client');
  reopenedResources.mount(await foundation());
  reopenedResources.mount(engineContent());
  const reopened = new Session(
    exported,
    new Modes(grants),
    bridge,
    bootstrap,
    store,
    () => {},
    reopenedResources,
  );
  try {
    reopened.modeTo('editor');
    expect(reopenedResources.describe(regionId).kind).toBe('model-regions');
    expect(reopenedResources.describe(representationId).kind).toBe('representation');
    expect(reopenedResources.describe(regionId).restrictions).toEqual(['export']);
    expect(reopenedResources.exportPolicy(regionId).allowed).toBe(false);
    expect(reopenedResources.exportPolicy(representationId).allowed).toBe(false);
    expect(JSON.parse(await (await reopenedResources.read(representationId)).text())).toEqual(
      localRepresentation,
    );
  } finally {
    reopened.dispose();
  }

  // Publish the local closures through the real gateway and replace pins.
  const realmSession = new RealmSession({ name: 'local gateway', url }, auth, 15000);
  session.attachGatewayContent(realmSession);
  await session.syncAuthoringResources({ force: true });
  await session.migrateLocalAppearances('private');
  expect(session.zone.modelRegionResources).toBeUndefined();
  expect(session.zone.representationResources).toBeUndefined();
  const migratedRegion = session.zone.resourceRefs?.find((ref) =>
    ref.id.includes(':model-regions/'),
  );
  const migratedRepresentation = session.zone.entities
    .find((node) => node.id === hero.id)?.representationRef;
  expect(migratedRegion).toBeDefined();
  expect(migratedRepresentation?.id).toContain(':representations/');
  expect(session.zone.resourceRefs?.some((ref) => ref.id === migratedRepresentation!.id)).toBe(true);

  const gateway = session.gatewayContent!;
  cleanup.push(() => gateway.dispose());
  const regionDetail = await gateway.detail(migratedRegion!.id);
  expect(regionDetail.visibility).toBe('private');
  expect(regionDetail.publishedRevision).toBe(migratedRegion!.revision);
  const migratedRegionRevision = regionDetail.revisions.find(
    (entry) => entry.revision === migratedRegion!.revision,
  )!;
  expect(migratedRegionRevision.restrictions).toEqual(['export']);
  expect(migratedRegionRevision.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'creator', source: 'alice' },
  ]);
  expect(migratedRegionRevision.effectiveRestrictions).toEqual(['export']);
  expect((await gateway.exportPolicy(migratedRegion!.id)).allowed).toBe(false);
  const regionPayload = JSON.parse(
    await (await gateway.fetchBlob(migratedRegion!.id, migratedRegion!.revision)).text(),
  ) as { base: string; regions: unknown[] };
  expect(regionPayload.regions).toEqual(regions);
  expect(resourceId(regionPayload.base).toString()).toBe(
    resourceId('engine:models/characters/SuperheroBase/Hair_Long.gltf').toString(),
  );
  const representationDetail = await gateway.detail(migratedRepresentation!.id);
  expect(representationDetail.visibility).toBe('private');
  expect(representationDetail.publishedRevision).toBe(migratedRepresentation!.revision);
  const migratedRepresentationRevision = representationDetail.revisions.find(
    (entry) => entry.revision === migratedRepresentation!.revision,
  )!;
  expect(migratedRepresentationRevision.restrictions).toEqual([]);
  expect(migratedRepresentationRevision.effectiveRestrictions).toEqual(['export']);
  expect(migratedRepresentationRevision.restrictionBlockers[0]).toMatchObject({
    inherited: true,
    resource: { id: migratedRegion!.id },
  });
  expect((await gateway.exportPolicy(migratedRepresentation!.id)).allowed).toBe(false);
  await expect(
    exportPortableResourcePack(
      gateway,
      migratedRepresentation!.id,
      migratedRepresentation!.revision,
    ),
  ).rejects.toBeInstanceOf(ResourceExportBlockedError);
  const representationPayload = JSON.parse(
    await (
      await gateway.fetchBlob(migratedRepresentation!.id, migratedRepresentation!.revision)
    ).text(),
  ) as typeof localRepresentation;
  expect(representationPayload).toEqual({
    ...localRepresentation,
    regionSet: migratedRegion!.id,
  });
  expect(() => localResources.describe(regionId)).toThrow();
  expect(() => localResources.describe(representationId)).toThrow();
  await session.save();
  const migratedSave = await decode(saved!);
  expect(migratedSave.entities.find((node) => node.id === hero.id)?.representationRef).toEqual(
    migratedRepresentation,
  );
  expect(migratedSave.modelRegionResources).toBeUndefined();
  expect(migratedSave.representationResources).toBeUndefined();
}, 15000);
