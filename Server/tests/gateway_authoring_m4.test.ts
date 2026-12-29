import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import {
  bearer,
  makeHeaders,
  makeReply,
  type Deployment,
} from '../packages/shared/deployment';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
} from '../packages/shared/settings';
import { Resources } from '../../src/resources/resolver';
import { foundation } from '../../src/resources/foundation';
import { reference, sha256, type Ref } from '../../src/resources/catalog';
import { GatewayContentSession } from '../../src/resources/gatewayContent';
import {
  describePublicationPlan,
  executePublicationPlan,
  planProjectPrefabPublication,
  planRepresentationPublication,
} from '../../src/resources/authoringPublish';
import {
  hydrateAuthoringResources,
  projectAuthoringZone,
} from '../../src/resources/authoringHydration';
import { exportPortableResourcePack } from '../../src/resources/authoringExport';
import { openPack } from '../../src/resources/zip';
import {
  librariesFor,
  resourceLibrariesFor,
} from '../../src/engine/gameplay/library';
import { decode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';

const root = resolve(import.meta.dir, '../..');
const modelDir = join(root, 'public/content/models/characters/SuperheroBase');
const starter = join(root, 'public/starter.inkforge');
const headers = makeHeaders('*');
const reply = makeReply('*');
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function bytes(value: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const input = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out;
}

function published(detail: {
  id: string;
  publishedRevision?: string;
  revisions: Array<{ revision: string; sha256: string }>;
}) {
  const revision = detail.revisions.find((entry) => entry.revision === detail.publishedRevision);
  if (!revision) throw Error(`No published revision for ${detail.id}`);
  return reference({ id: detail.id as Ref['id'], revision: revision.revision, sha256: revision.sha256 });
}

test('M4 gateway authoring covers new kinds, dependencies, sharing, duplication, pagination, hydration and export', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-m4-authoring-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 8 * 1024 * 1024;
  settings.content.accountQuotaBytes = 64 * 1024 * 1024;
  const config: Deployment = {
    realm: 'm4-authoring',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'stage',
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
  for (const [account, canAuthor] of [
    ['alice', true],
    ['bob', true],
    ['reader', false],
  ] as const) {
    await realm.authenticate(account, 'password-12345', true);
    if (canAuthor) {
      realm.access.edit('@operator', {
        op: 'override',
        account,
        permissions: {
          'content.create': true,
          'content.edit': true,
          'content.publish': true,
        },
      });
    }
  }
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
            createLogger('error', { silent: true }),
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message || 'failed' }, 400);
      }
    },
  });
  cleanup.push(() => http.stop(true));
  const url = `http://127.0.0.1:${http.port!}`;
  const sessions: GatewayContentSession[] = [];
  cleanup.push(() => {
    for (const session of sessions) session.dispose();
  });
  const makeSession = async (account: string, target?: Resources) => {
    const auth = await realm.authenticate(account, 'password-12345', false);
    const session = new GatewayContentSession(
      { name: 'M4 gateway', url },
      {
        session: auth.session,
        account: auth.account,
        expiresAt: auth.expiresAt,
        roles: auth.roles,
        effective: auth.effective,
      },
      15000,
      target,
      () => target?.catalog('engine:content')?.revision,
    );
    sessions.push(session);
    return session;
  };
  const alice = await makeSession('alice');
  const bob = await makeSession('bob');
  const reader = await makeSession('reader');
  const target = new Resources('client');
  target.mount(await foundation());
  const aliceHydration = await makeSession('alice', target);
  await alice.list({ limit: 1 });
  await bob.list({ limit: 1 });
  await aliceHydration.refreshCatalog();

  async function publishResource(
    session: GatewayContentSession,
    input: {
      path: string;
      kind:
        | 'model'
        | 'texture'
        | 'material'
        | 'prefab'
        | 'script'
        | 'representation'
        | 'model-regions'
        | 'ai'
        | 'rpg';
      audience?: 'client' | 'server';
      visibility?: 'public' | 'restricted' | 'private';
      bytes: Uint8Array<ArrayBuffer>;
      dependencies?: Ref[];
      title?: string;
    },
  ) {
    const uploaded = await session.uploadBlob(new Blob([input.bytes]));
    return session.commit({
      path: input.path,
      kind: input.kind,
      audience: input.audience ?? 'client',
      visibility: input.visibility ?? 'public',
      ...(input.title ? { title: input.title } : {}),
      sha256: uploaded.sha256,
      dependencies: input.dependencies ?? [],
      publish: true,
    });
  }

  // Texture / material / Yam model / script fixtures.
  const png = bytes(await readFile(join(modelDir, 'T_Eye_Brown.png')));
  const textureDetail = await publishResource(alice, {
    path: 'textures/skin.png',
    kind: 'texture',
    bytes: png,
  });
  const textureRef = published(textureDetail);
  const materialSource = `id: skin\nrole: base\ntextures:\n  all:\n    texture: ${textureDetail.id}\n`;
  const materialDetail = await publishResource(alice, {
    path: 'materials/skin.yaml',
    kind: 'material',
    bytes: bytes(materialSource),
    dependencies: [textureRef],
  });
  const materialRef = published(materialDetail);
  const yamSource = (label: string) =>
    `gridsize: [1, 1]\nbrushes:\n  1: ${materialDetail.id}\nLayers:\n  base:\n    name: ${label}\n    content: "1"\n`;
  const modelDetail = await publishResource(alice, {
    path: 'models/pin.yaml',
    kind: 'model',
    bytes: bytes(yamSource('Pin V1')),
    dependencies: [materialRef],
  });
  const modelV1Ref = published(modelDetail);
  const prefabPayload = (name: string, modelId: string, materialId: string) => ({
    name,
    nodes: [
      {
        id: 'root',
        name,
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        mesh: modelId,
        scripts: [],
        wires: [],
      },
      {
        id: 'material-panel',
        name: 'Material panel',
        parent: 'root',
        enabled: true,
        transform: { x: 1, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        solid: { width: 1, height: 1, depth: 0.2, color: '#ffffff', material: materialId },
        scripts: [],
        wires: [],
      },
    ],
  });
  const prefabDetail = await publishResource(alice, {
    path: 'prefabs/pin.json',
    kind: 'prefab',
    bytes: bytes(JSON.stringify(prefabPayload('Pin Prefab V1', modelDetail.id, materialDetail.id))),
    dependencies: [modelV1Ref, materialRef],
  });
  const prefabRefV1 = published(prefabDetail);
  const scriptDetail = await publishResource(alice, {
    path: 'scripts/behaviour.lua',
    kind: 'script',
    bytes: bytes('local B = {}\nfunction B:OnReady() end\nreturn B\n'),
  });
  const regionIds = Array.from({ length: 127 }, (_, i) => `panel-${i}`);
  const regionPayload = {
    base: modelDetail.id,
    regions: regionIds.map((id, i) => ({
      id,
      mesh: 'mesh:0:abcd1234',
      triangles: i === 0 ? Array.from({ length: 4000 }, (_, j) => String(j * 2)).join(',') : '0',
    })),
  };
  expect(bytes(JSON.stringify(regionPayload)).byteLength).toBeGreaterThan(8192);
  const regionDetail = await publishResource(alice, {
    path: 'regions/panel.json',
    kind: 'model-regions',
    bytes: bytes(JSON.stringify(regionPayload)),
    dependencies: [modelV1Ref],
  });
  const regionRef = published(regionDetail);
  const representation = {
    base: modelDetail.id,
    regionSet: regionDetail.id,
    parts: Array.from({ length: 16 }, (_, i) => ({
      id: `inlay-${i}`,
      mesh: modelDetail.id,
      mode: 'replace' as const,
      replaces: [...regionIds, 'mesh:1:fa120000'],
      offset: { x: 0.25 },
      color: '#abcdef',
    })),
    rotation: { y: 90 },
  };
  expect(bytes(JSON.stringify(representation)).byteLength).toBeGreaterThan(8192);
  const representationPlan = await planRepresentationPublication(alice, {
    path: 'representations/hero.json',
    ...representation,
  });
  expect(representationPlan.steps[0]!.dependencies).toEqual(
    expect.arrayContaining([{ ref: modelV1Ref }, { ref: regionRef }]),
  );
  const { root: representationDetail } = await executePublicationPlan(alice, representationPlan, true);
  const saved = await alice.fetchBlob(representationDetail.id, published(representationDetail).revision);
  expect(JSON.parse(await saved.text())).toEqual(representation);
  expect(JSON.parse(await (await alice.fetchBlob(regionDetail.id, regionRef.revision)).text())).toEqual(regionPayload);
  const revisedPayload = {
    ...regionPayload,
    regions: regionPayload.regions.map((region, i) => (i === 0 ? { ...region, triangles: '1-8,12' } : region)),
  };
  const revisedBlob = await alice.uploadBlob(new Blob([bytes(JSON.stringify(revisedPayload))]));
  const revisedDetail = await alice.commit({
    id: regionDetail.id,
    kind: 'model-regions',
    audience: 'client',
    visibility: 'public',
    sha256: revisedBlob.sha256,
    dependencies: [modelV1Ref],
    publish: true,
  });
  expect(JSON.parse(await (await alice.fetchBlob(regionDetail.id, published(revisedDetail).revision)).text())).toEqual(revisedPayload);
  expect(JSON.parse(await (await alice.fetchBlob(regionDetail.id, regionRef.revision)).text())).toEqual(regionPayload);
  const representationMissing = await alice.uploadBlob(
    new Blob([bytes(JSON.stringify({ base: modelDetail.id }))]),
  );
  await expect(
    alice.commit({
      path: 'representations/broken.json',
      kind: 'representation',
      audience: 'client',
      sha256: representationMissing.sha256,
      dependencies: [],
      publish: true,
    }),
  ).rejects.toThrow(/does not declare/);

  const rpgDetail = await publishResource(alice, {
    path: 'rpg/m4.yaml',
    kind: 'rpg',
    bytes: bytes(`items:\n  apple:\n    name: Apple\n    model: ${modelDetail.id}\n`),
    dependencies: [modelV1Ref],
  });
  expect(published(rpgDetail).revision).toBeTruthy();

  const aiDetail = await publishResource(alice, {
    path: 'ai/packages.yaml',
    kind: 'ai',
    audience: 'server',
    visibility: 'private',
    bytes: bytes(JSON.stringify({ behaviours: { patrol: { name: 'Patrol', actions: [] } } })),
  });
  const aiRef = published(aiDetail);

  // Server-private resources are invisible without an explicit grant; an
  // explicit read grant enables Studio discovery but never client catalog delivery.
  const bobBeforeGrant = await bob.list({ includeDrafts: true, limit: 200 });
  expect(bobBeforeGrant.resources.some((entry) => entry.id === aiDetail.id)).toBe(false);
  await expect(bob.fetchBlob(aiDetail.id)).rejects.toThrow(/Access denied/);
  await alice.updateAccess(aiDetail.id, {
    grants: [{ subjectKind: 'account', subjectId: 'bob', level: 'read' }],
  });
  const bobAfterGrant = await bob.list({ includeDrafts: true, limit: 200 });
  expect(bobAfterGrant.resources.some((entry) => entry.id === aiDetail.id)).toBe(true);
  expect((await bob.fetchBlob(aiDetail.id, aiRef.revision)).size).toBeGreaterThan(0);
  const bobCatalog = await bob.refreshCatalog();
  expect(bobCatalog.resources.some((entry) => entry.id === aiDetail.id)).toBe(false);
  const readerCatalog = await reader.refreshCatalog();
  expect(readerCatalog.resources.some((entry) => entry.id === aiDetail.id)).toBe(false);

  // Sharing restricted content with read permission allows consumption and
  // duplication but not editing the source or bypassing authoring rules.
  await alice.updateAccess(prefabDetail.id, {
    visibility: 'restricted',
    grants: [{ subjectKind: 'account', subjectId: 'bob', level: 'read' }],
  });
  await bob.refreshCatalog();
  const bobSharedCatalog = bob.catalog!;
  expect(bobSharedCatalog.resources.some((entry) => entry.id === prefabDetail.id)).toBe(true);
  await reader.refreshCatalog();
  expect(reader.catalog!.resources.some((entry) => entry.id === prefabDetail.id)).toBe(false);

  const dup = await bob.duplicate(prefabDetail.id, {
    path: 'copies/pin-copy.json',
    publish: false,
  });
  expect(dup.owner).toEqual({ kind: 'account', id: 'bob' });
  expect(dup.id).not.toBe(prefabDetail.id);
  {
    const dupRevision = dup.revisions.find((entry) => entry.revision === dup.draftRevision);
    const originalRevision = prefabDetail.revisions.find(
      (entry) => entry.revision === prefabDetail.publishedRevision,
    );
    expect(dupRevision?.dependencies).toEqual(originalRevision?.dependencies ?? []);
    const [originalBytes, copyBytes] = await Promise.all([
      alice.fetchBlob(prefabDetail.id, prefabRefV1.revision),
      bob.fetchBlob(dup.id, dup.draftRevision!),
    ]);
    expect(await copyBytes.text()).toBe(await originalBytes.text());
  }
  const editedCopyBytes = bytes(
    JSON.stringify(prefabPayload('Bob Edited Copy', modelDetail.id, materialDetail.id)),
  );
  const uploadedCopy = await bob.uploadBlob(new Blob([editedCopyBytes]));
  const editedCopy = await bob.commit({
    id: dup.id,
    kind: 'prefab',
    audience: 'client',
    visibility: 'public',
    sha256: uploadedCopy.sha256,
    dependencies: [modelV1Ref, materialRef],
    publish: true,
  });
  expect(editedCopy.publishedRevision).toBeTruthy();
  const originalAfterCopy = await alice.detail(prefabDetail.id);
  const originalRevision = originalAfterCopy.revisions.find(
    (entry) => entry.revision === originalAfterCopy.publishedRevision,
  )!;
  const originalBytesAfter = await alice.fetchBlob(
    prefabDetail.id,
    originalRevision.revision,
  );
  expect(await originalBytesAfter.text()).toBe(
    JSON.stringify(prefabPayload('Pin Prefab V1', modelDetail.id, materialDetail.id)),
  );
  await expect(
    bob.commit({
      id: prefabDetail.id,
      kind: 'prefab',
      audience: 'client',
      visibility: 'public',
      sha256: uploadedCopy.sha256,
      dependencies: [modelV1Ref, materialRef],
      publish: true,
    }),
  ).rejects.toThrow(/Access denied|forbidden/);
  await expect(reader.duplicate(prefabDetail.id)).rejects.toThrow(/Access denied|forbidden|permission/);
  await expect(
    reader.commit({
      path: 'copies/unauthorized.json',
      kind: 'script',
      audience: 'client',
      sha256: scriptDetail.revisions.find((entry) => entry.revision === scriptDetail.publishedRevision)!.sha256,
      dependencies: [],
      publish: true,
    }),
  ).rejects.toThrow(/Access denied|forbidden|permission/);

  // Pagination returns stable total and disjoint pages.
  const firstPage = await alice.list({ limit: 3, offset: 0 });
  const secondPage = await alice.list({ limit: 3, offset: 3 });
  expect(firstPage.total).toBeGreaterThanOrEqual(6);
  expect(firstPage.resources).toHaveLength(3);
  expect(secondPage.resources.length).toBeGreaterThan(0);
  expect(
    firstPage.resources.some((entry) => secondPage.resources.some((other) => other.id === entry.id)),
  ).toBe(false);
  expect((await alice.list({ limit: 3, offset: 1000 })).resources).toEqual([]);

  // Publish local project content with derived dependencies, then reuse an
  // existing gateway model without uploading or cloning it.
  const zone = await decode(Bun.file(starter));
  zone.assets = {};
  zone.prefabs = {};
  zone.scripts = {};
  zone.resourceRefs = undefined;
  zone.library = {
    surfaces: [
      {
        id: 'localmat',
        name: 'Local Mat',
        role: 'base',
        opacity: 'opaque',
        faces: { all: { texture: 'localtex.png' } },
      },
    ],
    images: {
      'localtex.png': `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
    },
  };
  zone.assets.localmodel = {
    kind: 'yam',
    source: `gridsize: [1, 1]\nbrushes:\n  1: localmat\nLayers:\n  base:\n    content: "1"\n`,
  };
  zone.scripts['local.lua'] = {
    source: 'local M = {}\nfunction M:OnReady() end\nreturn M\n',
    defaults: {},
    profile: 'restricted',
    audience: 'client',
  };
  zone.prefabs.localprefab = {
    name: 'Local M4 Prefab',
    nodes: [
      {
        ...entity('Local M4 Root', {}, 'localmodel'),
        solid: { width: 1, height: 1, depth: 0.2, color: '#ffffff', material: 'localmat' },
        scripts: [{ script: 'local.lua', props: {} }],
      },
    ],
  };
  // Unrelated local content must not be uploaded by this publication.
  zone.assets.unrelated = {
    kind: 'yam',
    source: `gridsize: [1, 1]\nLayers:\n  base:\n    content: "1"\n`,
  };
  zone.scripts['unrelated.lua'] = {
    source: 'return {}\n',
    defaults: {},
    profile: 'restricted',
    audience: 'client',
  };
  const plan = await planProjectPrefabPublication(alice, zone, 'localprefab', {
    path: 'm4/local-prefab.json',
    title: 'M4 Local Prefab',
    publish: true,
  });
  expect(plan.steps).toHaveLength(5);
  expect(plan.steps.some((step) => step.source.includes('unrelated'))).toBe(false);
  expect(describePublicationPlan(plan).join('\n')).not.toContain('sha256');
  const executed = await executePublicationPlan(alice, plan, true);
  expect(executed.root.publishedRevision).toBeTruthy();
  for (const step of plan.steps) {
    const detail = await alice.detail(step.id);
    expect(detail.publishedRevision).toBeTruthy();
  }
  zone.prefabs.reuse = {
    name: 'Reuse Gateway',
    nodes: [entity('Reuse Gateway', {}, modelDetail.id)],
  };
  const reusePlan = await planProjectPrefabPublication(alice, zone, 'reuse', {
    path: 'm4/reuse-prefab.json',
    publish: true,
  });
  expect(reusePlan.steps).toHaveLength(1);
  expect(reusePlan.steps[0]!.dependencies).toEqual([{ ref: modelV1Ref }]);
  const uploadBefore = alice.quota.usedBytes;
  const reuseExecuted = await executePublicationPlan(alice, reusePlan, true);
  expect(alice.quota.usedBytes - uploadBefore).toBe(reusePlan.steps[0]!.bytes.byteLength);
  expect((await alice.detail(modelDetail.id)).publishedRevision).toBe(modelV1Ref.revision);
  expect(reuseExecuted.root.publishedRevision).toBeTruthy();

  // Hydration prefers the exact pinned old revision even after a newer Yam
  // model revision and catalog publication exist.
  const modelV2Detail = await publishResource(alice, {
    path: 'models/pin.yaml',
    kind: 'model',
    bytes: bytes(yamSource('Pin V2')),
    dependencies: [materialRef],
  });
  const modelV2Ref = published(modelV2Detail);
  expect(modelV2Ref.revision).not.toBe(modelV1Ref.revision);
  const prefabV2Detail = await publishResource(alice, {
    path: 'prefabs/pin.json',
    kind: 'prefab',
    bytes: bytes(JSON.stringify(prefabPayload('Pin Prefab V2', modelDetail.id, materialDetail.id))),
    dependencies: [modelV2Ref, materialRef],
  });
  const prefabV2Ref = published(prefabV2Detail);
  await aliceHydration.refreshCatalog();
  const hydrationZone = await decode(Bun.file(starter));
  hydrationZone.assets = {};
  hydrationZone.prefabs = {};
  hydrationZone.scripts = {};
  hydrationZone.resourceRefs = [prefabRefV1];
  const hydrated = await hydrateAuthoringResources(hydrationZone, target, aliceHydration);
  expect(hydrated.descriptors.get(`${modelDetail.id}@${modelV1Ref.revision}`)).toBeDefined();
  expect(target.describe(modelDetail.id).revision).toBe(modelV1Ref.revision);
  const resourceLibs = resourceLibrariesFor(hydrationZone) ?? [];
  expect(resourceLibs.some((lib) => lib.prefabs?.[prefabDetail.id]?.name === 'Pin Prefab V1')).toBe(true);
  expect(resourceLibs.some((lib) => lib.assets?.[modelDetail.id]?.source?.includes('Pin V1'))).toBe(true);
  expect(resourceLibs.some((lib) => lib.materials?.surfaces?.some((s) => s.id === materialDetail.id))).toBe(true);

  hydrationZone.resourceRefs = [prefabV2Ref];
  await hydrateAuthoringResources(hydrationZone, target, aliceHydration);
  const updatedLibs = resourceLibrariesFor(hydrationZone) ?? [];
  expect(updatedLibs.some((lib) => lib.prefabs?.[prefabDetail.id]?.name === 'Pin Prefab V2')).toBe(true);
  expect(updatedLibs.some((lib) => lib.assets?.[modelDetail.id]?.source?.includes('Pin V2'))).toBe(true);
  expect(target.describe(modelDetail.id).revision).toBe(modelV2Ref.revision);

  // Exact concurrent revisions of one logical prefab/model/material coexist in
  // one Studio environment without overwriting each other or writing handles to
  // the authored document.
  hydrationZone.resourceRefs = [prefabRefV1, prefabV2Ref];
  const concurrent = await hydrateAuthoringResources(hydrationZone, target, aliceHydration);
  expect(
    concurrent.refsById.get(prefabDetail.id)?.map((entry) => entry.revision).sort(),
  ).toEqual([prefabRefV1.revision, prefabV2Ref.revision].sort());
  expect(
    concurrent.refsById.get(modelDetail.id)?.map((entry) => entry.revision).sort(),
  ).toEqual([modelV1Ref.revision, modelV2Ref.revision].sort());
  const concurrentPrefabs = concurrent.renderLibraries.flatMap((lib) =>
    Object.entries(lib.prefabs ?? {}),
  );
  expect(concurrentPrefabs.map(([, prefab]) => prefab.name).sort()).toEqual([
    'Pin Prefab V1',
    'Pin Prefab V2',
  ]);
  expect(new Set(concurrentPrefabs.map(([id]) => id)).size).toBe(2);
  const concurrentModels = concurrent.renderLibraries.flatMap((lib) =>
    Object.values(lib.assets ?? {}).filter((asset) => asset.kind === 'yam'),
  );
  expect(concurrentModels.some((asset) => asset.source.includes('Pin V1'))).toBe(true);
  expect(concurrentModels.some((asset) => asset.source.includes('Pin V2'))).toBe(true);
  const projected = projectAuthoringZone(hydrationZone, concurrent);
  expect(projected.entities.length).toBe(hydrationZone.entities.length);
  expect(JSON.stringify(hydrationZone)).not.toContain('runtime:');
  projectAuthoringZone(hydrationZone, undefined);

  // Portable export includes the whole closure and rejects server-private bytes.
  const exported = await exportPortableResourcePack(alice, executed.root.id);
  expect(exported.included).toContain(executed.root.id);
  expect(exported.included.length).toBe(5);
  const pack = await openPack(exported.blob);
  expect(pack.catalog.resources.some((entry) => entry.id === executed.root.id)).toBe(true);
  expect(pack.catalog.resources.some((entry) => entry.id === scriptDetail.id)).toBe(false);
  await expect(exportPortableResourcePack(alice, aiDetail.id)).rejects.toThrow(/server-private/);
  expect(librariesFor(zone)).toBeUndefined();
}, 20000);

test('M4 gateway resources, edit grants and immutable revisions survive gateway restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-m4-persist-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  const config: Deployment = {
    realm: 'm4-persist',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'stage',
    registration: true,
    nodes: [],
  };
  const directories = {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    logger: createLogger('error', { silent: true }),
  };
  let realm = new Realm(config, directories);
  cleanup.push(() => realm.close());
  for (const account of ['alice', 'bob']) {
    await realm.authenticate(account, 'password-12345', true);
    realm.access.edit('@operator', {
      op: 'override',
      account,
      permissions: {
        'content.create': true,
        'content.edit': true,
        'content.publish': true,
      },
    });
  }
  const alice = await realm.authenticate('alice', 'password-12345', false);
  const bob = await realm.authenticate('bob', 'password-12345', false);
  const put = async (text: string, session = alice.session) => {
    const raw = bytes(text);
    const digest = await sha256(new Blob([raw]));
    await realm.contentPutBlob(session, raw, digest);
    return digest;
  };
  const png = bytes(await readFile(join(modelDir, 'T_Eye_Brown.png')));
  const pngDigest = await sha256(new Blob([png]));
  await realm.contentPutBlob(alice.session, png, pngDigest);
  const texture = await realm.contentCommit(alice.session, {
    path: 'persist/skin.png',
    kind: 'texture',
    audience: 'client',
    visibility: 'public',
    sha256: pngDigest,
    publish: true,
  });
  const textureRef = published(texture);
  const materialText = `id: skin\nrole: base\ntextures:\n  all:\n    texture: ${texture.id}\n`;
  const material = await realm.contentCommit(alice.session, {
    path: 'persist/paint.yaml',
    kind: 'material',
    audience: 'client',
    visibility: 'public',
    sha256: await put(materialText),
    dependencies: [textureRef],
    publish: true,
  });
  const materialRef = published(material);
  const scriptText = 'local Persist = {}\nfunction Persist:OnReady() end\nreturn Persist\n';
  const script = await realm.contentCommit(alice.session, {
    path: 'persist/signal.lua',
    kind: 'script',
    audience: 'server',
    visibility: 'public',
    sha256: await put(scriptText),
    publish: true,
  });
  const scriptRef = published(script);
  const prefabPayload = (name: string) => ({
    name,
    nodes: [
      {
        id: 'root',
        name,
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        scripts: [{ script: script.id, props: {} }],
        wires: [],
        solid: { width: 1, height: 1, depth: 0.2, color: '#ffffff', material: material.id },
      },
    ],
  });
  const prefabV1Text = JSON.stringify(prefabPayload('Persist Bench V1'));
  const prefab = await realm.contentCommit(alice.session, {
    path: 'persist/bench.json',
    kind: 'prefab',
    audience: 'server',
    visibility: 'restricted',
    sha256: await put(prefabV1Text),
    dependencies: [materialRef, scriptRef],
    publish: true,
  });
  await realm.contentUpdateAccess(alice.session, prefab.id, {
    visibility: 'restricted',
    grants: [{ subjectKind: 'account', subjectId: 'bob', level: 'edit' }],
  });
  const prefabV2Text = JSON.stringify(prefabPayload('Persist Bench V2'));
  const prefabV2 = await realm.contentCommit(bob.session, {
    id: prefab.id,
    kind: 'prefab',
    audience: 'server',
    visibility: 'restricted',
    sha256: await put(prefabV2Text, bob.session),
    dependencies: [materialRef, scriptRef],
    publish: true,
  });
  expect(prefabV2.publishedRevision).not.toBe(prefab.publishedRevision);
  const prefabV2Revision = prefabV2.revisions.find(
    (entry) => entry.revision === prefabV2.publishedRevision,
  );
  const projection = realm.content.clientProjectionOf(
    prefab.id,
    prefabV2.publishedRevision!,
  );
  expect(projection.id).not.toBe(prefab.id);
  const projectedBytes = realm.content.readRevisionSystem(
    projection.id,
    projection.revision,
  ).bytes;
  const projectedPrefab = JSON.parse(new TextDecoder().decode(projectedBytes)) as {
    name: string;
    nodes: Array<{ scripts: unknown[] }>;
  };
  expect(projectedPrefab.name).toBe('Persist Bench V2');
  expect(projectedPrefab.nodes[0]?.scripts).toEqual([]);
  expect(prefabV2Revision).toBeDefined();
  realm.close();

  realm = new Realm(config, directories);
  const aliceAfter = await realm.authenticate('alice', 'password-12345', false);
  const bobAfter = await realm.authenticate('bob', 'password-12345', false);
  const listed = await realm.contentList(aliceAfter.session, {
    includeDrafts: true,
    limit: 100,
  });
  expect(listed.resources.some((entry) => entry.id === prefab.id)).toBe(true);
  const detail = realm.contentDetail(aliceAfter.session, prefab.id);
  expect(detail.publishedRevision).toBe(prefabV2.publishedRevision);
  const oldRevision = detail.revisions.find(
    (entry) => entry.revision === prefab.publishedRevision,
  );
  expect(oldRevision?.dependencies.map((dep) => dep.id)).toEqual([
    material.id,
    script.id,
  ]);
  const oldBytes = realm.contentReadBlob(
    aliceAfter.session,
    prefab.id,
    prefab.publishedRevision,
  );
  expect(new TextDecoder().decode(oldBytes.bytes)).toBe(prefabV1Text);
  const newBytes = realm.contentReadBlob(aliceAfter.session, prefab.id);
  expect(new TextDecoder().decode(newBytes.bytes)).toBe(prefabV2Text);
  const bobShared = await realm.contentList(bobAfter.session, {
    includeDrafts: true,
    limit: 100,
  });
  expect(bobShared.resources.some((entry) => entry.id === prefab.id)).toBe(true);
  const materialOld = realm.contentReadBlob(
    aliceAfter.session,
    material.id,
    material.publishedRevision,
  );
  expect(new TextDecoder().decode(materialOld.bytes)).toBe(materialText);
  const scriptOld = realm.contentReadBlob(
    aliceAfter.session,
    script.id,
    script.publishedRevision,
  );
  expect(new TextDecoder().decode(scriptOld.bytes)).toBe(scriptText);
});
