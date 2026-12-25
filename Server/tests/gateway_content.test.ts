import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  type ServerSettings,
} from '../packages/shared/settings';
import { Resources } from '../../src/resources/resolver';
import { foundation } from '../../src/resources/foundation';
import { sha256 } from '../../src/resources/catalog';
import { modelEntriesFromDescriptors } from '../../src/editor/modelPickerData';
import { GatewayContentSession, type GatewayContentAuth } from '../../src/resources/gatewayContent';

const headers = makeHeaders('*');
const reply = makeReply('*');

function gltfDocument(bin = 'hero.bin', image = 'skin.png') {
  return JSON.stringify({
    asset: { version: '2.0', generator: 'inkforge-m1-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'root', children: [1] }, { name: 'hand' }],
    meshes: [{ name: 'Body', primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [-0.5, 0, 0],
        max: [0.5, 1, 0],
      },
    ],
    buffers: [{ uri: bin, byteLength: 4 }],
    images: [{ uri: image }],
    skins: [{ joints: [0, 1] }],
    animations: [
      {
        name: 'Idle',
        samplers: [{ input: 0, output: 0 }],
        channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
      },
    ],
  });
}

function selfContainedGltf(name: string) {
  return JSON.stringify({
    asset: { version: '2.0', generator: 'inkforge-m1-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name }],
    meshes: [{ name: 'Body', primitives: [] }],
  });
}

function testSettings(overrides: Partial<ServerSettings['content']> = {}): ServerSettings {
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 16384;
  settings.content.accountQuotaBytes = 8192;
  Object.assign(settings.content, overrides);
  return settings;
}

type TestGateway = {
  realm: Realm;
  url: string;
  settings: ServerSettings;
  close(): Promise<void>;
};

type LoginResult = {
  session: string;
  account: string;
  expiresAt?: number;
  roles: string[];
  effective: { permissions: Record<string, boolean> };
};

async function startGateway(dir: string, settings = testSettings()): Promise<TestGateway> {
  const config: Deployment = {
    realm: 'content-test',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'origin',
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
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: settings.content.maxUploadBytes + 1024 * 1024,
    async fetch(request) {
      const reqUrl = new URL(request.url);
      try {
        if (request.method === 'POST' && reqUrl.pathname === '/login') {
          const body = (await request.json()) as { name?: string; password?: string };
          return reply(
            await realm.authenticate(String(body.name ?? ''), String(body.password ?? ''), false),
          );
        }
        if (
          reqUrl.pathname === '/content' ||
          reqUrl.pathname.startsWith('/content/')
        ) {
          return await handleContentRequest(
            request,
            reqUrl,
            realm,
            bearer(request) ?? '',
            settings.content.maxUploadBytes,
            reply,
            headers,
          );
        }
        return reply({ error: 'Not found' }, 404);
      } catch (error) {
        return reply({ error: (error as Error).message || 'Request failed' }, 401);
      }
    },
  });
  return {
    realm,
    url: `http://127.0.0.1:${server.port}`,
    settings,
    async close() {
      server.stop(true);
      realm.close();
    },
  };
}

async function login(url: string, name: string, password: string): Promise<LoginResult> {
  const res = await fetch(url + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  const data = (await res.json()) as {
    session: string;
    account: string;
    expiresAt?: number;
    roles?: string[];
    effective?: { permissions: Record<string, boolean> };
  };
  expect(res.status).toBe(200);
  return {
    session: data.session,
    account: data.account,
    expiresAt: data.expiresAt,
    roles: data.roles ?? [],
    effective: data.effective ?? { permissions: {} },
  };
}

async function makeAccount(realm: Realm, name: string, authoring: boolean) {
  const password = 'password-12345';
  await realm.authenticate(name, password, true);
  if (authoring) {
    realm.access.edit('@operator', {
      op: 'override',
      account: name,
      permissions: {
        'content.create': true,
        'content.edit': true,
        'content.publish': true,
      },
    });
  }
  return password;
}

function contentSession(url: string, auth: LoginResult, target?: Resources) {
  const gatewayAuth: GatewayContentAuth = {
    session: auth.session,
    account: auth.account,
    expiresAt: auth.expiresAt,
    roles: auth.roles,
    effective: auth.effective,
  };
  return new GatewayContentSession(
    { name: 'Content test', url },
    gatewayAuth,
    15000,
    target,
    () => target?.catalog('engine:content')?.revision,
  );
}

function fileFrom(content: string, name: string, type = 'application/octet-stream') {
  return new File([content], name, { type });
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

test('gateway content M1: Studio upload, discover, preview, access, quota and restart persistence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-gateway-content-'));
  cleanup.push(async () => rm(dir, { recursive: true, force: true }));
  const settings = testSettings();
  let gateway = await startGateway(dir, settings);
  cleanup.push(async () => gateway.close());

  const creatorOnePassword = await makeAccount(gateway.realm, 'creator_one', true);
  const creatorTwoPassword = await makeAccount(gateway.realm, 'creator_two', true);
  const viewerPassword = await makeAccount(gateway.realm, 'viewer_one', false);

  const creatorOneAuth = await login(gateway.url, 'creator_one', creatorOnePassword);
  const creatorTwoAuth = await login(gateway.url, 'creator_two', creatorTwoPassword);
  const viewerAuth = await login(gateway.url, 'viewer_one', viewerPassword);

  // Studio connects, keeps local/mounted content, and refreshes a gateway catalog into its resolver.
  const studioResources = new Resources('client');
  studioResources.mount(await foundation());
  const creatorOne = contentSession(gateway.url, creatorOneAuth, studioResources);
  expect(creatorOne.canAuthor()).toBe(true);
  expect(creatorOne.canPublish()).toBe(true);
  const initial = await creatorOne.list({ includeDrafts: true });
  expect(initial.namespace).toBe('u-creator-one');
  expect(initial.quota.usedBytes).toBe(0);
  await creatorOne.refreshCatalog();
  expect(studioResources.catalog('gateway:content')?.resources.length).toBe(0);

  // Creator imports a model with external glTF companion files and publishes it.
  const modelFiles = [
    fileFrom(gltfDocument(), 'hero.gltf', 'model/gltf+json'),
    fileFrom('BIN1', 'hero.bin'),
    fileFrom('PNG1', 'skin.png', 'image/png'),
  ];
  const model = await creatorOne.importModel(modelFiles, {
    publish: true,
    title: 'Gateway hero',
    description: 'Shared skeletal test model',
  });
  const modelId = model.id;
  expect(modelId).toBe('u-creator-one:models/hero.gltf');
  expect(model.owner).toEqual({ kind: 'account', id: 'creator_one' });
  expect(model.publishedRevision).toBe('1');
  expect(model.visibility).toBe('public');
  expect(model.revisions[0]!.sha256).toBe(await sha256(modelFiles[0]));
  expect(model.revisions[0]!.dependencies.map((dep) => dep.id).sort()).toEqual([
    'u-creator-one:models/hero.bin',
    'u-creator-one:models/skin.png',
  ]);
  expect(model.revisions[0]!.capabilities?.format).toBe('gltf');
  expect(studioResources.describe(modelId).sha256).toBe(model.revisions[0]!.sha256);

  // Existing Studio model picker infrastructure sees the gateway model descriptor.
  const picker = modelEntriesFromDescriptors(studioResources.list('model'));
  expect(picker.items.some((item) => item.id === modelId)).toBe(true);
  expect(picker.info.get(modelId)?.capabilities.skinned).toBe(true);

  // Another authorized account discovers the published resource by metadata and resolves/previews it.
  const creatorTwo = contentSession(gateway.url, creatorTwoAuth);
  const otherList = await creatorTwo.list({ includeDrafts: true });
  expect(otherList.resources.some((entry) => entry.id === modelId)).toBe(true);
  const otherCatalog = await creatorTwo.refreshCatalog();
  expect(otherCatalog.resources.map((entry) => String(entry.id)).sort()).toEqual(
    [
      'u-creator-one:models/hero.bin',
      'u-creator-one:models/hero.gltf',
      'u-creator-one:models/skin.png',
    ].sort(),
  );
  const preview = await creatorTwo.previewResolver(modelId);
  expect(preview.resources.plan(preview.root).length).toBe(3);
  expect(await sha256(await preview.resources.read(preview.root))).toBe(model.revisions[0]!.sha256);
  const secondPicker = modelEntriesFromDescriptors(otherCatalog.resources);
  expect(secondPicker.items.some((item) => item.id === modelId)).toBe(true);

  // Draft save/publish workflow (including companion closure) and unauthorized edit/publication rejection.
  const draftModel = await creatorOne.importModel(
    [
      fileFrom(gltfDocument('draft-hero.bin', 'draft-skin.png'), 'draft.gltf', 'model/gltf+json'),
      fileFrom('BIN2', 'draft-hero.bin'),
      fileFrom('PNG2', 'draft-skin.png', 'image/png'),
    ],
    { publish: false, visibility: 'private' },
  );
  expect(draftModel.draftRevision).toBe('1');
  expect(draftModel.publishedRevision).toBeUndefined();
  expect(draftModel.revisions[0]!.dependencies).toHaveLength(2);
  await expect(creatorTwo.publish(draftModel.id)).rejects.toThrow(/Access denied/);
  await expect(
    creatorTwo.commit({
      id: draftModel.id,
      kind: 'model',
      audience: 'client',
      sha256: draftModel.revisions[0]!.sha256,
      publish: true,
    }),
  ).rejects.toThrow(/Access denied/);
  const publishedDraft = await creatorOne.publish(draftModel.id, '1');
  expect(publishedDraft.publishedRevision).toBe('1');
  expect(publishedDraft.visibility).toBe('private');
  for (const dependency of draftModel.revisions[0]!.dependencies) {
    const dependencyDetail = await creatorOne.detail(dependency.id);
    expect(dependencyDetail.publishedRevision).toBe(dependency.revision);
  }

  // Private resources are not discoverable or readable by unrelated accounts.
  const viewer = contentSession(gateway.url, viewerAuth);
  const viewerList = await viewer.list({ includeDrafts: true });
  expect(viewerList.resources.some((entry) => entry.id === modelId)).toBe(true);
  expect(viewerList.resources.some((entry) => entry.id === draftModel.id)).toBe(false);
  const privateDetail = await fetch(
    new URL(`/content/resources/${encodeURIComponent(draftModel.id)}`, gateway.url),
    { headers: { Authorization: 'Bearer ' + viewerAuth.session } },
  );
  expect(privateDetail.status).toBe(403);
  const privateBlob = await fetch(
    new URL(`/content/resources/${encodeURIComponent(draftModel.id)}/blob`, gateway.url),
    { headers: { Authorization: 'Bearer ' + viewerAuth.session } },
  );
  expect(privateBlob.status).toBe(403);

  // Unauthorized accounts cannot upload, commit, publish or change access.
  const uploadBytes = new Uint8Array([1, 2, 3, 4]);
  const viewerUpload = await fetch(new URL('/content/blobs', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + viewerAuth.session,
      'X-Inkforge-Sha256': await sha256(new Blob([uploadBytes])),
    },
    body: uploadBytes,
  });
  expect(viewerUpload.status).toBe(403);
  const viewerCommit = await fetch(new URL('/content/resources', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + viewerAuth.session,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      path: 'models/blocked.gltf',
      kind: 'model',
      audience: 'client',
      sha256: model.revisions[0]!.sha256,
      publish: true,
    }),
  });
  expect(viewerCommit.status).toBe(403);
  const viewerAccess = await fetch(
    new URL(`/content/resources/${encodeURIComponent(modelId)}/access`, gateway.url),
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + viewerAuth.session,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ visibility: 'private' }),
    },
  );
  expect(viewerAccess.status).toBe(403);

  // Server-audience resources stay out of discovery/catalogs and client reads.
  const serverBytes = new TextEncoder().encode(selfContainedGltf('server-only'));
  const serverDigest = await sha256(new Blob([serverBytes]));
  const serverUpload = await fetch(new URL('/content/blobs', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + creatorOneAuth.session,
      'X-Inkforge-Sha256': serverDigest,
    },
    body: serverBytes,
  });
  expect(serverUpload.status).toBe(200);
  const serverCommit = await fetch(new URL('/content/resources', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + creatorOneAuth.session,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      path: 'models/server-only.gltf',
      kind: 'model',
      audience: 'server',
      visibility: 'public',
      sha256: serverDigest,
      publish: true,
    }),
  });
  expect(serverCommit.status).toBe(200);
  const serverResource = (await serverCommit.json()) as { id: string };
  expect(
    (await viewer.list({ includeDrafts: true })).resources.some(
      (entry) => entry.id === serverResource.id,
    ),
  ).toBe(false);
  const viewerServerDetail = await fetch(
    new URL(`/content/resources/${encodeURIComponent(serverResource.id)}`, gateway.url),
    { headers: { Authorization: 'Bearer ' + viewerAuth.session } },
  );
  expect(viewerServerDetail.status).toBe(403);
  const viewerServerBlob = await fetch(
    new URL(`/content/resources/${encodeURIComponent(serverResource.id)}/blob`, gateway.url),
    { headers: { Authorization: 'Bearer ' + viewerAuth.session } },
  );
  expect(viewerServerBlob.status).toBe(403);
  expect(
    (await viewer.refreshCatalog()).resources.some((entry) => entry.id === serverResource.id),
  ).toBe(false);

  // Upload limits and logical account quota (deduped blobs still count per revision).
  const oversized = new Uint8Array(settings.content.maxUploadBytes + 1);
  const oversizedRes = await fetch(new URL('/content/blobs', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + creatorOneAuth.session,
      'X-Inkforge-Sha256': await sha256(new Blob([oversized])),
    },
    body: oversized,
  });
  expect(oversizedRes.status).toBe(413);
  // Reject incompatible capabilities at commit rather than poisoning catalog projection.
  const badKind = await fetch(new URL('/content/resources', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + creatorOneAuth.session,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      path: 'models/not-a-binary.gltf',
      kind: 'binary',
      audience: 'client',
      sha256: model.revisions[0]!.sha256,
      publish: true,
    }),
  });
  expect(badKind.status).toBe(400);
  const badDefinitionKind = await fetch(new URL('/content/resources', gateway.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + creatorOneAuth.session,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      path: 'materials/not-yet.txt',
      kind: 'material',
      audience: 'client',
      sha256: model.revisions[0]!.sha256,
      publish: true,
    }),
  });
  expect(badDefinitionKind.status).toBe(400);
  await creatorOne.list({ includeDrafts: true });
  const remaining = creatorOne.quota.limitBytes - creatorOne.quota.usedBytes;
  const big = new Uint8Array(Math.max(1, remaining + 1));
  const bigFile = new File(['x'.repeat(big.length)], 'quota.txt', { type: 'text/plain' });
  await expect(creatorOne.uploadBlob(bigFile)).rejects.toThrow(/quota exceeded/i);
  // A deduplicated blob still counts per committed revision against logical quota.
  const fill = new Uint8Array(remaining);
  const fillUpload = await creatorOne.uploadBlob(
    new File(['y'.repeat(fill.length)], 'fill.txt', { type: 'text/plain' }),
  );
  await creatorOne.commit({
    path: 'text/fill.txt',
    kind: 'content',
    audience: 'client',
    sha256: fillUpload.sha256,
    publish: true,
  });
  await expect(
    creatorOne.commit({
      path: 'text/fill-copy.txt',
      kind: 'content',
      audience: 'client',
      sha256: fillUpload.sha256,
      publish: true,
    }),
  ).rejects.toThrow(/quota exceeded/i);

  // Restart the gateway: SQLite metadata and blob storage survive; sessions re-authenticate.
  const modelSha = model.revisions[0]!.sha256;
  const modelDependencies = model.revisions[0]!.dependencies;
  await gateway.close();
  gateway = await startGateway(dir, settings);
  cleanup.push(async () => gateway.close());
  const restartedAuth = await login(gateway.url, 'creator_one', creatorOnePassword);
  const creatorOneRestarted = contentSession(gateway.url, restartedAuth);
  const restartedList = await creatorOneRestarted.list({ includeDrafts: true });
  expect(restartedList.resources.find((entry) => entry.id === modelId)?.publishedRevision).toBe('1');
  const restartedDetail = await creatorOneRestarted.detail(modelId);
  expect(restartedDetail.revisions[0]!.sha256).toBe(modelSha);
  expect(restartedDetail.revisions[0]!.dependencies).toEqual(modelDependencies);
  const restartedTwoAuth = await login(gateway.url, 'creator_two', creatorTwoPassword);
  const restartedPreview = await contentSession(gateway.url, restartedTwoAuth).previewResolver(modelId);
  expect(await sha256(await restartedPreview.resources.read(restartedPreview.root))).toBe(modelSha);

  // Signing out removes the mounted gateway catalog while preserving local/offline resolver content.
  const removed = studioResources.unmount('gateway:content');
  expect(removed).toBeGreaterThan(0);
  expect(() => studioResources.describe(modelId)).toThrow(/Unavailable resource/);
  expect(studioResources.catalog('engine:foundation')).toBeDefined();
}, 30000);

test('gateway content revisions: catalog closure, explicit namespace, grants and catalog mount safety', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-gateway-content-'));
  cleanup.push(async () => rm(dir, { recursive: true, force: true }));
  const gateway = await startGateway(dir, testSettings());
  cleanup.push(async () => gateway.close());
  const ownerPassword = await makeAccount(gateway.realm, 'owner_user', true);
  const granteePassword = await makeAccount(gateway.realm, 'grantee_user', true);
  const outsiderPassword = await makeAccount(gateway.realm, 'outsider_user', false);
  const ownerAuth = await login(gateway.url, 'owner_user', ownerPassword);
  const granteeAuth = await login(gateway.url, 'grantee_user', granteePassword);
  const outsiderAuth = await login(gateway.url, 'outsider_user', outsiderPassword);
  const owner = contentSession(gateway.url, ownerAuth);
  const grantee = contentSession(gateway.url, granteeAuth);
  const outsider = contentSession(gateway.url, outsiderAuth);

  // Explicit personal namespace commits work before any list/catalog allocation call.
  const explicitBytes = fileFrom(selfContainedGltf('explicit-root'), 'explicit.gltf', 'model/gltf+json');
  const explicitUpload = await owner.uploadBlob(explicitBytes);
  const explicit = await owner.commit({
    id: 'u-owner-user:models/explicit.gltf',
    kind: 'model',
    audience: 'client',
    sha256: explicitUpload.sha256,
    publish: true,
  });
  expect(explicit.id).toBe('u-owner-user:models/explicit.gltf');

  // Publish a model + dependency, then revise the dependency: stale dependent descriptors
  // are excluded from the single-revision catalog instead of producing an unmountable catalog.
  const skin1 = fileFrom('PNG-A', 'skin.png', 'image/png');
  const skinUpload1 = await owner.uploadBlob(skin1);
  const skin1Detail = await owner.commit({
    path: 'models/skin.png',
    kind: 'texture',
    audience: 'client',
    sha256: skinUpload1.sha256,
    publish: true,
  });
  const gltf = gltfDocument('hero.bin', 'skin.png');
  const binUpload = await owner.uploadBlob(fileFrom('BIN-A', 'hero.bin'));
  const binDetail = await owner.commit({
    path: 'models/hero.bin',
    kind: 'binary',
    audience: 'client',
    sha256: binUpload.sha256,
    publish: true,
  });
  const heroUpload = await owner.uploadBlob(fileFrom(gltf, 'hero.gltf', 'model/gltf+json'));
  const heroDetail = await owner.commit({
    path: 'models/hero.gltf',
    kind: 'model',
    audience: 'client',
    sha256: heroUpload.sha256,
    dependencies: [
      {
        id: binDetail.id,
        revision: binDetail.publishedRevision!,
        sha256: binUpload.sha256,
      },
      {
        id: skin1Detail.id,
        revision: skin1Detail.publishedRevision!,
        sha256: skin1Detail.revisions[0]!.sha256,
      },
    ],
    publish: true,
  });
  expect(heroDetail.publishedRevision).toBe('1');
  const skin2Upload = await owner.uploadBlob(fileFrom('PNG-B', 'skin.png', 'image/png'));
  const skin2Detail = await owner.commit({
    id: skin1Detail.id,
    kind: 'texture',
    audience: 'client',
    sha256: skin2Upload.sha256,
    publish: true,
  });
  expect(skin2Detail.publishedRevision).toBe('2');
  const catalogAfterRevision = await grantee.refreshCatalog();
  // Updating a dependency does not invalidate previously published dependents:
  // hero r1 stays resolvable through exact skin r1 while discovery uses skin r2.
  expect(
    catalogAfterRevision.resources.some(
      (entry) => entry.id === heroDetail.id && entry.revision === '1',
    ),
  ).toBe(true);
  expect(
    catalogAfterRevision.resources.some(
      (entry) => entry.id === skin1Detail.id && entry.revision === '1',
    ),
  ).toBe(true);
  expect(
    catalogAfterRevision.resources.some(
      (entry) => entry.id === skin2Detail.id && entry.revision === '2',
    ),
  ).toBe(true);
  expect(catalogAfterRevision.resources.some((entry) => entry.id === heroDetail.id)).toBe(true);

  // Republish the model against the new dependency revision; the catalog mounts again.
  const hero2Upload = await owner.uploadBlob(fileFrom(gltf, 'hero.gltf', 'model/gltf+json'));
  const hero2Detail = await owner.commit({
    id: heroDetail.id,
    kind: 'model',
    audience: 'client',
    sha256: hero2Upload.sha256,
    dependencies: [
      {
        id: 'u-owner-user:models/hero.bin',
        revision: '1',
        sha256: binUpload.sha256,
      },
      {
        id: skin2Detail.id,
        revision: '2',
        sha256: skin2Detail.revisions.find((rev) => rev.revision === '2')!.sha256,
      },
    ],
    publish: true,
  });
  expect(hero2Detail.publishedRevision).toBe('2');
  const catalogAfterRepublish = await grantee.refreshCatalog();
  expect(catalogAfterRepublish.resources.some((entry) => entry.id === hero2Detail.id && entry.revision === '2')).toBe(
    true,
  );

  // Explicit restricted grant: grantee can discover/read restricted content; outsider cannot.
  const privateModel = await owner.importModel(
    [fileFrom(selfContainedGltf('private-grant'), 'grant.gltf', 'model/gltf+json')],
    { publish: true, visibility: 'restricted' },
  );
  expect((await grantee.list({ includeDrafts: true })).resources.some((entry) => entry.id === privateModel.id)).toBe(
    false,
  );
  await owner.updateAccess(privateModel.id, {
    visibility: 'restricted',
    grants: [{ subjectKind: 'account', subjectId: 'grantee_user', level: 'read' }],
  });
  const grantedCatalog = await grantee.refreshCatalog();
  expect(grantedCatalog.resources.some((entry) => entry.id === privateModel.id)).toBe(true);
  const grantedPreview = await grantee.previewResolver(privateModel.id);
  await grantedPreview.resources.read(grantedPreview.root);
  const deniedDetail = await fetch(
    new URL(`/content/resources/${encodeURIComponent(privateModel.id)}`, gateway.url),
    { headers: { Authorization: 'Bearer ' + outsiderAuth.session } },
  );
  expect(deniedDetail.status).toBe(403);

  // An account without publish authority cannot expose restricted content or grant access.
  const publisherlessPassword = await makeAccount(gateway.realm, 'editor_only', false);
  gateway.realm.access.edit('@operator', {
    op: 'override',
    account: 'editor_only',
    permissions: { 'content.create': true, 'content.edit': true },
  });
  const editorAuth = await login(gateway.url, 'editor_only', publisherlessPassword);
  const editor = contentSession(gateway.url, editorAuth);
  await expect(
    editor.updateAccess(privateModel.id, { visibility: 'public' }),
  ).rejects.toThrow(/Access denied/);
}, 30000);

test('gateway content session lifecycle, cancellation, structured errors and live upload limits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-gateway-session-'));
  cleanup.push(async () => rm(dir, { recursive: true, force: true }));
  const settings = testSettings();
  const gateway = await startGateway(dir, settings);
  cleanup.push(async () => gateway.close());
  const password = await makeAccount(gateway.realm, 'session_user', true);
  const auth = await login(gateway.url, 'session_user', password);
  expect(auth.expiresAt).toBeGreaterThan(Date.now());

  // An already-expired session invalidates on the next microtask and releases its catalog.
  {
    const resources = new Resources('client');
    resources.mount(await foundation());
    let reason = '';
    const changed = Promise.withResolvers<void>();
    const expiring = new GatewayContentSession(
      { name: 'expiring', url: gateway.url },
      { ...auth, expiresAt: Date.now() - 1 },
      15000,
      resources,
      undefined,
      (why) => {
        reason = why;
        changed.resolve();
      },
    );
    await changed.promise;
    expect(expiring.invalidated).toContain('Session expired');
    expect(reason).toContain('Session expired');
    expect(resources.catalog('gateway:content')).toBeUndefined();
    expect(resources.catalog('engine:foundation')).toBeDefined();
    await expect(expiring.list()).rejects.toThrow(/Session expired/);
  }

  // Server-side revocation rejects the next request and releases the registration.
  {
    const revokedAuth = await login(gateway.url, 'session_user', password);
    const resources = new Resources('client');
    resources.mount(await foundation());
    const session = new GatewayContentSession(
      { name: 'revoked', url: gateway.url },
      revokedAuth,
      15000,
      resources,
    );
    await session.refreshCatalog();
    expect(resources.catalog('gateway:content')).toBeDefined();
    gateway.realm.sessions.delete(revokedAuth.session);
    await expect(session.list()).rejects.toThrow(/Session expired/);
    expect(session.invalidated).toBeTruthy();
    expect(resources.catalog('gateway:content')).toBeUndefined();
    expect(resources.catalog('engine:foundation')).toBeDefined();
  }

  // Pending requests are cancelled when the session is disposed/signs out.
  {
    const resources = new Resources('client');
    const session = new GatewayContentSession(
      { name: 'pending', url: gateway.url },
      auth,
      15000,
      resources,
    );
    const original = gateway.realm.contentCatalog.bind(gateway.realm);
    const hold = Promise.withResolvers<void>();
    gateway.realm.contentCatalog = async () => {
      await hold.promise;
      return original('', undefined);
    };
    const pending = session.list();
    session.dispose();
    await expect(pending).rejects.toThrow();
    hold.resolve();
    gateway.realm.contentCatalog = original;
  }

  // Validation uses structured API errors; unexpected exceptions are logged and hidden.
  {
    settings.content.maxUploadBytes = 64;
    const tooBig = await fetch(gateway.url + '/content/blobs', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + auth.session,
        'X-Inkforge-Sha256': 'a'.repeat(64),
      },
      body: new Uint8Array(100),
    });
    expect(tooBig.status).toBe(413);
    expect((await tooBig.json()) as { error?: string; code?: string }).toEqual({
      error: 'Upload exceeds limit (64 bytes)',
      code: 'payload_too_large',
    });
    settings.content.maxUploadBytes = 16384;

    const audit = gateway.realm.sessions.size;
    const unauthUpload = await fetch(gateway.url + '/content/blobs', {
      method: 'POST',
      headers: { 'X-Inkforge-Sha256': 'a'.repeat(64) },
      body: new Uint8Array(64),
    });
    expect(unauthUpload.status).toBe(401);

    const originalList = gateway.realm.contentList.bind(gateway.realm);
    gateway.realm.contentList = () => {
      throw Error('C:\\secret\\realm.sqlite exploded');
    };
    const internal = await fetch(gateway.url + '/content', {
      headers: { Authorization: 'Bearer ' + auth.session },
    });
    gateway.realm.contentList = originalList;
    expect(internal.status).toBe(500);
    const body = (await internal.json()) as { error?: string; code?: string };
    expect(body).toEqual({
      error: 'Internal gateway error',
      code: 'internal_error',
    });
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(gateway.realm.sessions.size).toBe(audit);
  }
}, 30000);
