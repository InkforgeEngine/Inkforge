import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm, type NodeLink } from '../packages/gateway/realm';
import { handleContentRequest } from '../packages/gateway/contentRoutes';
import {
  bearer,
  makeHeaders,
  makeReply,
  type Deployment,
  type NodeConfig,
} from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { version } from '../packages/shared/protocol';
import { reference, type Ref } from '../../src/resources/catalog';
import { ResourceExportBlockedError } from '../../src/resources/restrictions';
import {
  GatewayContentSession,
  type GatewayContentAuth,
} from '../../src/resources/gatewayContent';
import { exportPortableResourcePack } from '../../src/resources/authoringExport';
import { openPack } from '../../src/resources/zip';
import { decode, encode } from '../../src/engine/world';

const root = resolve(import.meta.dir, '../..');
const headers = makeHeaders('*');
const reply = makeReply('*');
const logger = createLogger('error', { silent: true });
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

type TestGateway = {
  realm: Realm;
  url: string;
};

function fakeNode(config: NodeConfig): NodeLink {
  return {
    data: { config, key: 'node-key', ready: false, last: Date.now() },
    send: () => 1,
    terminate: () => {},
  } as unknown as NodeLink;
}

async function startGateway(dir: string, assetsDir?: string): Promise<TestGateway> {
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 4 * 1024 * 1024;
  settings.content.accountQuotaBytes = 64 * 1024 * 1024;
  const config: Deployment = {
    realm: 'export-policy',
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
    ...(assetsDir ? { assetsDir } : {}),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    logger,
  });
  cleanup.push(() => realm.close());
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: settings.content.maxUploadBytes + 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      try {
        if (request.method === 'POST' && url.pathname === '/login') {
          const body = (await request.json()) as { name?: string; password?: string };
          return reply(
            await realm.authenticate(String(body.name ?? ''), String(body.password ?? ''), false),
          );
        }
        if (url.pathname === '/content' || url.pathname.startsWith('/content/')) {
          return await handleContentRequest(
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
        return reply({ error: (error as Error).message || 'Request failed' }, 400);
      }
    },
  });
  cleanup.push(() => server.stop(true));
  return { realm, url: `http://127.0.0.1:${server.port}` };
}

type LoginResult = {
  session: string;
  account: string;
  expiresAt?: number;
  roles: string[];
  effective: { permissions: Record<string, boolean> };
};

async function makeAccount(
  realm: Realm,
  name: string,
  permissions: Record<string, boolean> = {
    'content.create': true,
    'content.edit': true,
    'content.publish': true,
  },
) {
  const password = 'password-12345';
  await realm.authenticate(name, password, true);
  realm.access.edit('@operator', {
    op: 'override',
    account: name,
    permissions,
  });
  return password;
}

async function login(url: string, name: string, password: string): Promise<LoginResult> {
  const res = await fetch(url + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as {
    session: string;
    account: string;
    expiresAt?: number;
    roles?: string[];
    effective?: { permissions: Record<string, boolean> };
  };
  return {
    session: data.session,
    account: data.account,
    expiresAt: data.expiresAt,
    roles: data.roles ?? [],
    effective: data.effective ?? { permissions: {} },
  };
}

function contentSession(url: string, auth: LoginResult) {
  const gatewayAuth: GatewayContentAuth = {
    session: auth.session,
    account: auth.account,
    expiresAt: auth.expiresAt,
    roles: auth.roles,
    effective: auth.effective,
  };
  const session = new GatewayContentSession({ name: 'Policy gateway', url }, gatewayAuth, 15000);
  cleanup.push(() => session.dispose());
  return session;
}

function selfContainedGltf(name: string) {
  return JSON.stringify({
    asset: { version: '2.0', generator: 'policy-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name }],
    meshes: [{ name: 'Body', primitives: [] }],
  });
}

async function uploadText(session: GatewayContentSession, text: string) {
  const blob = new Blob([text]);
  return session.uploadBlob(blob);
}

function publishedRef(detail: {
  id: string;
  publishedRevision?: string;
  revisions: Array<{ revision: string; sha256?: string }>;
}): Ref {
  const revision = detail.revisions.find((entry) => entry.revision === detail.publishedRevision);
  if (!revision) throw Error('Missing published revision for ' + detail.id);
  return reference({
    id: detail.id as never,
    revision: revision.revision,
    ...(revision.sha256 ? { sha256: revision.sha256 } : {}),
  });
}

async function modelFile(name: string) {
  const bytes = selfContainedGltf(name);
  return new File([bytes], name + '.gltf', { type: 'model/gltf+json' });
}

test('creator restrictions propagate through dependencies, preserve pinned revisions and allow recomputation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-export-policy-gateway-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const gateway = await startGateway(dir);
  await makeAccount(gateway.realm, 'alice');
  const alice = contentSession(gateway.url, await login(gateway.url, 'alice', 'password-12345'));
  await alice.list({ limit: 1 });

  const restrictedModel = await alice.importModel([await modelFile('restricted')], {
    publish: true,
    title: 'Restricted model',
    restrictions: ['export'],
  });
  const restrictedRevision = restrictedModel.revisions[0]!;
  expect(restrictedRevision.restrictions).toEqual(['export']);
  expect(restrictedRevision.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'creator', source: 'alice' },
  ]);
  expect(restrictedRevision.effectiveRestrictions).toEqual(['export']);
  expect(restrictedRevision.restrictionBlockers[0]).toMatchObject({
    restriction: 'export',
    authority: 'creator',
    inherited: false,
    resource: { id: restrictedModel.id, revision: restrictedRevision.revision },
    path: [{ id: restrictedModel.id, revision: restrictedRevision.revision }],
    reason: 'restriction',
  });
  expect((await alice.exportPolicy(restrictedModel.id)).allowed).toBe(false);

  const openModel = await alice.importModel([await modelFile('open')], {
    publish: true,
    title: 'Open model',
  });
  expect((await alice.exportPolicy(openModel.id)).allowed).toBe(true);

  const restrictedRef = publishedRef(restrictedModel);
  const openRef = publishedRef(openModel);
  const v1Text = JSON.stringify({ base: restrictedModel.id });
  const v1Upload = await uploadText(alice, v1Text);
  const representationV1 = await alice.commit({
    path: 'representations/policy-probe.json',
    kind: 'representation',
    audience: 'client',
    visibility: 'public',
    sha256: v1Upload.sha256,
    dependencies: [restrictedRef],
    publish: true,
  });
  const repV1 = representationV1.revisions.find(
    (entry) => entry.revision === representationV1.publishedRevision,
  )!;
  expect(repV1.restrictions).toEqual([]);
  expect(repV1.effectiveRestrictions).toEqual(['export']);
  expect(repV1.restrictionBlockers).toHaveLength(1);
  expect(repV1.restrictionBlockers[0]).toMatchObject({
    restriction: 'export',
    inherited: true,
    authority: 'creator',
    source: 'alice',
    resource: { id: restrictedModel.id },
    path: [
      { id: representationV1.id, revision: repV1.revision },
      { id: restrictedModel.id, revision: restrictedRevision.revision },
    ],
  });
  expect((await alice.exportPolicy(representationV1.id, repV1.revision)).allowed).toBe(false);
  let blocked: unknown;
  try {
    await exportPortableResourcePack(alice, representationV1.id);
  } catch (error) {
    blocked = error;
  }
  expect(blocked).toBeInstanceOf(ResourceExportBlockedError);
  expect((blocked as ResourceExportBlockedError).policy.blockers[0]!.resource.id).toBe(
    restrictedModel.id,
  );
  expect((blocked as ResourceExportBlockedError).message).toContain('representations/policy-probe.json');
  expect((blocked as ResourceExportBlockedError).message).toContain(restrictedModel.id);

  const v2Text = JSON.stringify({ base: openModel.id, scale: 1.1 });
  const v2Upload = await uploadText(alice, v2Text);
  const representationV2 = await alice.commit({
    id: representationV1.id,
    kind: 'representation',
    audience: 'client',
    visibility: 'public',
    sha256: v2Upload.sha256,
    dependencies: [openRef],
    publish: true,
  });
  const repV2 = representationV2.revisions.find(
    (entry) => entry.revision === representationV2.publishedRevision,
  )!;
  expect(repV2.revision).not.toBe(repV1.revision);
  expect(repV2.effectiveRestrictions).toEqual([]);
  expect(repV2.restrictionBlockers).toEqual([]);
  const oldRevision = representationV2.revisions.find(
    (entry) => entry.revision === repV1.revision,
  )!;
  expect(oldRevision.restrictions).toEqual([]);
  expect(oldRevision.effectiveRestrictions).toEqual(['export']);
  expect((await alice.exportPolicy(representationV1.id, repV1.revision)).allowed).toBe(false);
  expect((await alice.exportPolicy(representationV1.id, repV2.revision)).allowed).toBe(true);

  const exported = await exportPortableResourcePack(alice, representationV1.id);
  const opened = await openPack(exported.blob);
  expect(opened.catalog.resources.some((entry) => entry.id === representationV1.id)).toBe(true);
  expect(opened.catalog.resources.some((entry) => entry.id === openModel.id)).toBe(true);
  expect(opened.catalog.resources.some((entry) => entry.id === restrictedModel.id)).toBe(false);

  // A restricted raw resource is not publishable as a duplicate; changing the
  // creator's own declaration creates a new revision while pins keep policy.
  const noteText = 'Creator-owned note';
  const noteUpload = await uploadText(alice, noteText);
  const note = await alice.commit({
    path: 'content/policy-note.txt',
    kind: 'content',
    audience: 'client',
    visibility: 'public',
    sha256: noteUpload.sha256,
    dependencies: [],
    restrictions: ['export'],
    publish: true,
  });
  expect(note.revisions[0]!.effectiveRestrictions).toEqual(['export']);
  await expect(
    alice.duplicate(note.id, { path: 'content/policy-note-copy.txt' }),
  ).rejects.toMatchObject({ code: 'export_restricted' });
  const noteUpdated = await alice.commit({
    id: note.id,
    kind: 'content',
    audience: 'client',
    visibility: 'public',
    sha256: noteUpload.sha256,
    dependencies: [],
    restrictions: [],
    publish: true,
  });
  const noteV1 = noteUpdated.revisions.find((entry) => entry.revision === note.revisions[0]!.revision)!;
  const noteV2 = noteUpdated.revisions.find(
    (entry) => entry.revision === noteUpdated.publishedRevision,
  )!;
  expect(noteV1.restrictions).toEqual(['export']);
  expect(noteV1.effectiveRestrictions).toEqual(['export']);
  expect(noteV2.restrictions).toEqual([]);
  expect(noteV2.effectiveRestrictions).toEqual([]);

  // Duplicating a dependent, reference-based definition remains allowed and
  // still propagates the restricting dependency.
  const copiedRepresentation = await alice.duplicate(representationV1.id, {
    revision: repV1.revision,
    path: 'representations/policy-probe-copy.json',
  });
  expect(copiedRepresentation.id).not.toBe(representationV1.id);
  expect(
    copiedRepresentation.revisions.some((entry) =>
      entry.restrictionBlockers.some((blocker) => blocker.resource.id === restrictedModel.id),
    ),
  ).toBe(true);

  // Copied declared restrictions become source-locked on the duplicate; a
  // creator publishing a new revision cannot clear them.
  const lockedText = JSON.stringify({ base: openModel.id });
  const lockedUpload = await uploadText(alice, lockedText);
  const originalLocked = await alice.commit({
    path: 'representations/policy-locked.json',
    kind: 'representation',
    audience: 'client',
    visibility: 'public',
    sha256: lockedUpload.sha256,
    dependencies: [openRef],
    restrictions: ['export'],
    publish: true,
  });
  const copiedLocked = await alice.duplicate(originalLocked.id, {
    path: 'representations/policy-locked-copy.json',
  });
  expect(copiedLocked.revisions[0]!.restrictions).toEqual(['export']);
  expect(copiedLocked.revisions[0]!.restrictionProvenance).toEqual([
    {
      restriction: 'export',
      authority: 'source',
      source: `${originalLocked.id}@${originalLocked.publishedRevision}`,
    },
  ]);
  const copiedUpdated = await alice.commit({
    id: copiedLocked.id,
    kind: 'representation',
    audience: 'client',
    visibility: 'public',
    sha256: lockedUpload.sha256,
    dependencies: [openRef],
    restrictions: [],
    publish: true,
  });
  const copiedUpdatedRevision = copiedUpdated.revisions.find(
    (entry) => entry.revision === copiedUpdated.publishedRevision,
  )!;
  expect(copiedUpdatedRevision.restrictions).toEqual(['export']);
  expect(copiedUpdatedRevision.effectiveRestrictions).toEqual(['export']);
  expect(copiedUpdatedRevision.restrictionBlockers[0]!.authority).toBe('source');

  // A restricted script is raw content and cannot be duplicated.
  const rawScriptUpload = await uploadText(alice, 'return {}\n');
  const rawScript = await alice.commit({
    path: 'scripts/policy-raw.lua',
    kind: 'script',
    audience: 'client',
    visibility: 'public',
    sha256: rawScriptUpload.sha256,
    dependencies: [],
    restrictions: ['export'],
    publish: true,
  });
  await expect(
    alice.duplicate(rawScript.id, { path: 'scripts/policy-raw-copy.lua' }),
  ).rejects.toMatchObject({ code: 'export_restricted' });

  // Restricted visibility and public visibility are independent from export policy.
  const restrictedUpload = await uploadText(alice, 'Restricted visibility note');
  const restrictedVisibility = await alice.commit({
    path: 'content/restricted-visibility.txt',
    kind: 'content',
    audience: 'client',
    visibility: 'restricted',
    sha256: restrictedUpload.sha256,
    dependencies: [],
    restrictions: ['export'],
    publish: true,
  });
  expect(restrictedVisibility.visibility).toBe('restricted');
  expect(restrictedVisibility.revisions[0]!.effectiveRestrictions).toEqual(['export']);
  await expect(exportPortableResourcePack(alice, restrictedVisibility.id)).rejects.toBeInstanceOf(
    ResourceExportBlockedError,
  );

  // A reference-only authored world revision may use restricted content, and
  // its environment manifest preserves the declared policy without embedding
  // the restricted resource body in the document.
  const zone = await decode(Bun.file(join(root, 'public/starter.inkforge')));
  zone.id = 'policy_world';
  zone.name = 'Policy World';
  zone.libraryRefs = [];
  zone.rpg = undefined;
  zone.ai = undefined;
  zone.scripts = {};
  zone.prefabs = {};
  zone.assets = {};
  zone.entities = [];
  zone.transitions = {};
  zone.resourceRefs = [restrictedRef];
  const nodeConfig: NodeConfig = {
    id: 'node',
    host: '127.0.0.1',
    port: 0,
    endpoint: 'http://127.0.0.1:1',
    zones: [{ id: 'policy_world', file: 'policy_world.inkforge' }],
  };
  const encodedZone = await encode(zone);
  const zoneBytes = new Uint8Array(await encodedZone.arrayBuffer()) as Uint8Array<ArrayBuffer>;
  expect(new TextDecoder().decode(zoneBytes)).toContain(restrictedModel.id);
  expect(new TextDecoder().decode(zoneBytes)).not.toContain('policy-test');
  const saved = await gateway.realm.worlds.saveRevision({
    worldId: 'policy_world',
    bytes: zoneBytes,
    config: nodeConfig.zones[0]!,
    createdBy: 'alice',
    authorizeDeclared: true,
  });
  const manifestDescriptor = saved.manifest.client.find(
    (entry) => entry.id === restrictedModel.id,
  );
  expect(manifestDescriptor?.restrictions).toEqual(['export']);
  expect(manifestDescriptor?.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'creator', source: 'alice' },
  ]);

  // Export restrictions do not hide the resource from authoring or runtime delivery.
  const authoringList = await alice.list({ kind: 'model', q: 'restricted' });
  expect(authoringList.resources.some((entry) => entry.id === restrictedModel.id)).toBe(true);
  expect((await alice.detail(restrictedModel.id)).publishedRevision).toBe(
    restrictedRevision.revision,
  );
  expect(await (await alice.fetchBlob(restrictedModel.id, restrictedRevision.revision)).text()).toBe(
    selfContainedGltf('restricted'),
  );

  const node = fakeNode(nodeConfig);
  gateway.realm.nodes.set(nodeConfig.id, node);
  expect(
    gateway.realm.handle(node, { op: 'ready', version, zones: ['policy_world'] }),
  ).toBe(true);
  const visitor = await gateway.realm.authenticate('visitor', 'password-12345', true);
  gateway.realm.zoneConfigs.set('policy_world', { nodeId: nodeConfig.id, zone: nodeConfig.zones[0]! });
  gateway.realm.moveOfflineCharacter('@operator', 'visitor', { zone: 'policy_world' });
  const visitRoute = await gateway.realm.connect(visitor.session);
  const visitGrant = gateway.realm.handle(node, { op: 'claim', ticket: visitRoute.ticket }) as {
    lease: string;
    state: { zone: string };
  };
  const environment = await gateway.realm.runtimeEnvironment(
    visitor.session,
    'policy_world',
    saved.revision,
  );
  expect(
    environment.manifest.client.some(
      (entry) => entry.id === restrictedModel.id && entry.restrictions?.includes('export'),
    ),
  ).toBe(true);
  const runtimeBytes = gateway.realm.runtimeResourceBytes(
    visitor.session,
    'policy_world',
    saved.revision,
    restrictedModel.id,
    restrictedRevision.revision,
  );
  expect(new TextDecoder().decode(runtimeBytes.bytes)).toBe(selfContainedGltf('restricted'));
  const registered = gateway.realm.handle(node, {
    op: 'registerEntityAppearance',
    worldId: 'policy_world',
    worldRevision: saved.revision,
    representation: { base: restrictedModel.id },
    dependencies: [restrictedRef],
  }) as { appearanceId: string };
  expect(
    gateway.realm.runtimeAppearance(visitor.session, registered.appearanceId).representation.base,
  ).toBe(restrictedModel.id);
  const appearanceBytes = gateway.realm.runtimeAppearanceResourceBytes(
    visitor.session,
    registered.appearanceId,
    restrictedModel.id,
    restrictedRevision.revision,
  );
  expect(new TextDecoder().decode(appearanceBytes.bytes)).toBe(selfContainedGltf('restricted'));
  gateway.realm.handle(node, { op: 'release', lease: visitGrant.lease, state: visitGrant.state });
});

test('operator restrictions apply to previously published content and creators cannot clear them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-export-policy-operator-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const gateway = await startGateway(dir);
  await makeAccount(gateway.realm, 'alice');
  await makeAccount(gateway.realm, 'operator', {
    'content.manage': true,
    'content.read': true,
  });
  const alice = contentSession(gateway.url, await login(gateway.url, 'alice', 'password-12345'));
  const operator = contentSession(
    gateway.url,
    await login(gateway.url, 'operator', 'password-12345'),
  );
  await alice.list({ limit: 1 });
  await operator.list({ limit: 1 });

  const uploaded = await uploadText(alice, 'operator policy target');
  const created = await alice.commit({
    path: 'content/operator-target.txt',
    kind: 'content',
    audience: 'client',
    visibility: 'public',
    sha256: uploaded.sha256,
    dependencies: [],
    publish: true,
  });
  expect((await alice.exportPolicy(created.id)).allowed).toBe(true);

  const restricted = await operator.setOperatorRestrictions(created.id, ['export']);
  expect(restricted.operatorRestrictions).toEqual(['export']);
  expect(restricted.revisions[0]!.effectiveRestrictions).toEqual(['export']);
  expect(restricted.revisions[0]!.restrictionBlockers[0]).toMatchObject({
    restriction: 'export',
    authority: 'operator',
    inherited: false,
    source: 'operator:operator',
  });
  expect((await alice.exportPolicy(created.id, created.revisions[0]!.revision)).allowed).toBe(false);
  await expect(exportPortableResourcePack(alice, created.id)).rejects.toBeInstanceOf(
    ResourceExportBlockedError,
  );

  const revised = await alice.commit({
    id: created.id,
    kind: 'content',
    audience: 'client',
    visibility: 'public',
    sha256: uploaded.sha256,
    dependencies: [],
    restrictions: [],
    publish: true,
  });
  const revisedRevision = revised.revisions.find(
    (entry) => entry.revision === revised.publishedRevision,
  )!;
  expect(revisedRevision.restrictions).toEqual([]);
  expect(revisedRevision.effectiveRestrictions).toEqual(['export']);
  expect(revisedRevision.restrictionBlockers[0]!.authority).toBe('operator');

  await operator.setOperatorRestrictions(created.id, []);
  expect((await alice.exportPolicy(created.id)).allowed).toBe(true);
  await expect(exportPortableResourcePack(alice, created.id)).resolves.toMatchObject({
    fileName: 'content-operator-target.txt.pack.zip',
  });
});

test('pack-wide source restrictions import into the gateway, constrain projections and reject portable export', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-export-policy-pack-gateway-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const packDir = join(dir, 'assets', 'licensed');
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, 'item.txt'), 'licensed source asset');
  await writeFile(
    join(packDir, 'pack.yaml'),
    `format: 1
id: policy:licensed
revision: "1"
no-export: true
resources:
  - id: policy:licensed/item
    revision: "1"
    kind: content
    file: item.txt
`,
  );
  const gateway = await startGateway(dir, join(dir, 'assets'));
  const migration = await gateway.realm.worlds.migrateLegacy({
    assetsDir: join(dir, 'assets'),
    worldsDir: join(dir, 'worlds'),
    zones: [],
  });
  expect(migration.diagnostics).toEqual([]);
  expect(migration.resources).toBe(1);

  await makeAccount(gateway.realm, 'alice');
  const alice = contentSession(gateway.url, await login(gateway.url, 'alice', 'password-12345'));
  await alice.list({ limit: 1 });
  const imported = await alice.detail('policy:licensed/item');
  const importedRevision = imported.revisions.find(
    (entry) => entry.revision === imported.publishedRevision,
  )!;
  expect(importedRevision.restrictions).toEqual(['export']);
  expect(importedRevision.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'pack', source: 'policy:licensed' },
  ]);
  expect(importedRevision.effectiveRestrictions).toEqual(['export']);
  expect((await alice.exportPolicy(imported.id)).allowed).toBe(false);
  await expect(exportPortableResourcePack(alice, imported.id)).rejects.toBeInstanceOf(
    ResourceExportBlockedError,
  );
  const importedRef = publishedRef(imported);
  const embeddedZone = await decode(Bun.file(join(root, 'public/starter.inkforge')));
  embeddedZone.id = 'embedded_restricted';
  embeddedZone.name = 'Embedded restricted';
  embeddedZone.libraryRefs = [];
  embeddedZone.rpg = undefined;
  embeddedZone.ai = undefined;
  embeddedZone.scripts = {};
  embeddedZone.prefabs = {};
  embeddedZone.assets = {
    [imported.id]: { kind: 'yam', source: 'embedded body copy' },
  };
  embeddedZone.entities = [];
  embeddedZone.transitions = {};
  embeddedZone.imports = { [imported.id]: importedRef };
  const embeddedBytes = new Uint8Array(
    await (await encode(embeddedZone)).arrayBuffer(),
  ) as Uint8Array<ArrayBuffer>;
  await expect(
    gateway.realm.worlds.saveRevision({
      worldId: 'embedded_restricted',
      bytes: embeddedBytes,
      config: {
        id: 'embedded_restricted',
        file: 'embedded_restricted.inkforge',
      },
      createdBy: 'alice',
      authorizeDeclared: true,
    }),
  ).rejects.toMatchObject({ code: 'export_restricted' });

  // A server prefab attached to a restricted server script requires a client
  // projection; the projection inherits the restriction even though the server
  // script is filtered out of its client dependency closure.
  const scriptSource = 'local Policy = {}\nfunction Policy:OnReady() end\nreturn Policy\n';
  const scriptUpload = await uploadText(alice, scriptSource);
  const script = await alice.commit({
    path: 'scripts/policy-server.lua',
    kind: 'script',
    audience: 'server',
    visibility: 'public',
    sha256: scriptUpload.sha256,
    dependencies: [],
    restrictions: ['export'],
    publish: true,
  });
  const scriptRef = publishedRef(script);
  const prefabText = JSON.stringify({
    name: 'Policy server prefab',
    nodes: [
      {
        id: 'root',
        name: 'Policy root',
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        scripts: [{ script: script.id, props: {} }],
        wires: [],
      },
    ],
  });
  const prefabUpload = await uploadText(alice, prefabText);
  const prefab = await alice.commit({
    path: 'prefabs/policy-server.json',
    kind: 'prefab',
    audience: 'server',
    visibility: 'public',
    sha256: prefabUpload.sha256,
    dependencies: [scriptRef],
    publish: true,
  });
  const prefabRevision = prefab.revisions.find(
    (entry) => entry.revision === prefab.publishedRevision,
  )!;
  expect(prefabRevision.effectiveRestrictions).toEqual(['export']);
  const projectionRef = gateway.realm.content.clientProjectionOf(
    prefab.id,
    prefabRevision.revision,
  );
  expect(projectionRef.id).not.toBe(prefab.id);
  const projection = await alice.detail(projectionRef.id);
  const projectionRevision = projection.revisions.find(
    (entry) => entry.revision === projectionRef.revision,
  )!;
  expect(projectionRevision.restrictions).toEqual(['export']);
  expect(projectionRevision.restrictionProvenance?.[0]).toMatchObject({
    restriction: 'export',
    authority: 'source',
  });
  expect(projectionRevision.effectiveRestrictions).toEqual(['export']);
  expect((await alice.exportPolicy(projectionRef.id, projectionRef.revision)).allowed).toBe(false);
  await expect(
    exportPortableResourcePack(alice, projectionRef.id, projectionRef.revision),
  ).rejects.toBeInstanceOf(ResourceExportBlockedError);
});
