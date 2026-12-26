import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Realm, type NodeLink } from '../packages/gateway/realm';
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
import { version } from '../packages/shared/protocol';
import { reference, sha256, type Ref } from '../../src/resources/catalog';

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

function fakeNode(id: string, zones: string[], endpoint: string): NodeLink {
  return {
    data: {
      config: {
        id,
        host: '127.0.0.1',
        port: 0,
        endpoint,
        zones: zones.map((zone) => ({ id: zone, file: `${zone}.inkforge` })),
      },
      ready: false,
      last: Date.now(),
    },
    send: () => 1,
    terminate: () => {},
  } as unknown as NodeLink;
}

test('character appearance persistence, default establishment, restart and runtime authorization', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-appearance-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  const config: Deployment = {
    realm: 'appearance-test',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'zone_a',
    registration: true,
    nodes: [
      {
        id: 'west',
        host: '127.0.0.1',
        port: 0,
        endpoint: 'http://127.0.0.1:1',
        zones: [
          { id: 'zone_a', file: 'zone_a.inkforge' },
          { id: 'zone_b', file: 'zone_b.inkforge' },
        ],
      },
    ],
  };
  let realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    logger: createLogger('error', { silent: true }),
  });
  let closedInitialRealm = false;
  cleanup.push(() => {
    if (!closedInitialRealm) {
      closedInitialRealm = true;
      try {
        realm.close();
      } catch {
        // The test restarts the realm explicitly.
      }
    }
  });
  const alice = await realm.authenticate('alice', 'password-12345', true);
  await realm.authenticate('bob', 'password-12345', true);
  await realm.authenticate('reader', 'password-12345', true);
  realm.access.edit('@operator', {
    op: 'override',
    account: 'alice',
    permissions: {
      'content.create': true,
      'content.edit': true,
      'content.publish': true,
      'character.appearance.assign': true,
    },
  });
  const put = async (text: string) => {
    const raw = bytes(text);
    const digest = await sha256(new Blob([raw]));
    await realm.contentPutBlob(alice.session, raw, digest);
    return digest;
  };
  const modelDetail = await realm.contentCommit(alice.session, {
    path: 'models/hero.yaml',
    kind: 'model',
    audience: 'client',
    visibility: 'public',
    sha256: await put(
      'gridsize: [1, 1]\nbrushes:\n  1: engine:content\nLayers:\n  base:\n    name: Hero\n    content: "1"\n',
    ),
    publish: true,
  });
  const modelRevision = modelDetail.revisions.find(
    (entry) => entry.revision === modelDetail.publishedRevision,
  )!;
  const modelRef = reference({
    id: modelDetail.id as Ref['id'],
    revision: modelRevision.revision,
    sha256: modelRevision.sha256,
  });
  const representationDetail = await realm.contentCommit(alice.session, {
    path: 'representations/hero.json',
    kind: 'representation',
    audience: 'client',
    visibility: 'private',
    sha256: await put(JSON.stringify({ base: modelDetail.id })),
    dependencies: [modelRef],
    publish: true,
  });
  const representationRevision = representationDetail.revisions.find(
    (entry) => entry.revision === representationDetail.publishedRevision,
  )!;
  // Unauthorized account cannot assign and ordinary account cannot assign another character.
  expect(() =>
    realm.assignCharacterAppearance('reader', 'reader', { id: representationDetail.id }),
  ).toThrow(/Access denied/);
  expect(() =>
    realm.assignCharacterAppearance('alice', 'bob', { id: representationDetail.id }),
  ).toThrow(/Access denied/);
  let assigned = realm.assignCharacterAppearance('alice', 'alice', {
    id: representationDetail.id,
    revision: representationRevision.revision,
  });
  expect(assigned.origin).toBe('assignment');
  expect(assigned.source?.id).toBe(representationDetail.id);
  expect(realm.getAccountDetail('alice').appearance?.appearanceId).toBe(assigned.appearanceId);

  const nodeA = fakeNode('west', ['zone_a', 'zone_b'], 'http://127.0.0.1:1');
  realm.nodes.set('west', nodeA);
  realm.handle(nodeA, { op: 'ready', version, zones: ['zone_a', 'zone_b'] });
  const aliceRoute = realm.enter(alice.session);
  const aliceGrant = realm.handle(nodeA, { op: 'claim', ticket: aliceRoute.ticket }) as {
    lease: string;
    appearanceId: string | null;
    state: { zone: string };
    account: string;
  };
  expect(aliceGrant.appearanceId).toBe(assigned.appearanceId);
  const invalid = await realm.contentCommit(alice.session, {
    path: 'representations/bad.json', kind: 'representation', audience: 'client', visibility: 'private',
    sha256: await put(JSON.stringify({ base: modelDetail.id, parts: [{ mesh: modelDetail.id }] })),
    dependencies: [modelRef], publish: true,
  });
  expect(() => realm.assignCharacterAppearance('alice', 'alice', { id: invalid.id })).toThrow(/skeleton/i);
  expect(realm.getAccountDetail('alice').appearance?.appearanceId).toBe(assigned.appearanceId);
  const original = assigned.appearanceId;
  assigned = realm.assignCharacterAppearance('alice', 'alice', { id: representationDetail.id });
  expect(assigned.appearanceId).not.toBe(original);
  realm.handle(nodeA, { op: 'save', lease: aliceGrant.lease, state: aliceGrant.state });
  expect(realm.getAccountDetail('alice').appearance?.appearanceId).toBe(assigned.appearanceId);

  const bob = await realm.authenticate('bob', 'password-12345', false);
  const bobRoute = realm.enter(bob.session);
  const bobGrant = realm.handle(nodeA, { op: 'claim', ticket: bobRoute.ticket }) as {
    lease: string;
    appearanceId: string | null;
    state: { zone: string };
    account: string;
  };
  expect(bobGrant.appearanceId).toBeNull();
  const established = realm.handle(nodeA, {
    op: 'establishAppearance',
    lease: bobGrant.lease,
    representation: { base: modelDetail.id },
    dependencies: [modelRef],
  }) as { appearanceId: string };
  expect(established.appearanceId).toBeTruthy();
  const secondEstablish = realm.handle(nodeA, {
    op: 'establishAppearance',
    lease: bobGrant.lease,
    representation: { base: 'engine://models/other.gltf' },
    dependencies: [],
  }) as { appearanceId: string };
  expect(secondEstablish.appearanceId).toBe(established.appearanceId);
  // A server-private dependency cannot be established as appearance.
  const privateModel = await realm.contentCommit(alice.session, {
    path: 'models/private.yaml',
    kind: 'model',
    audience: 'server',
    visibility: 'private',
    sha256: await put(
      'gridsize: [1, 1]\nbrushes:\n  1: engine:content\nLayers:\n  base:\n    name: Private\n    content: "1"\n',
    ),
    publish: true,
  });
  const privateRevision = privateModel.revisions.find(
    (entry) => entry.revision === privateModel.publishedRevision,
  )!;
  const reader = await realm.authenticate('reader', 'password-12345', false);
  const readerRoute = realm.enter(reader.session);
  const readerGrant = realm.handle(nodeA, { op: 'claim', ticket: readerRoute.ticket }) as {
    lease: string;
    state: { zone: string };
    appearanceId: string | null;
  };
  expect(readerGrant.appearanceId).toBeNull();
  expect(() =>
    realm.handle(nodeA, {
      op: 'establishAppearance',
      lease: readerGrant.lease,
      representation: { base: privateModel.id },
      dependencies: [
        reference({
          id: privateModel.id as Ref['id'],
          revision: privateRevision.revision,
          sha256: privateRevision.sha256,
        }),
      ],
    }),
  ).toThrow(/private|client-visible|unavailable/);
  expect(realm.getAccountDetail('reader').appearance).toBeUndefined();
  realm.handle(nodeA, { op: 'release', lease: readerGrant.lease, state: readerGrant.state });

  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      try {
        return await handleContentRequest(
          request,
          url,
          realm,
          bearer(request) ?? '',
          settings.content.maxUploadBytes,
          reply,
          headers,
          createLogger('error', { silent: true }),
        );
      } catch (error) {
        return reply({ error: (error as Error).message || 'failed' }, 400);
      }
    },
  });
  cleanup.push(() => http.stop(true));
  const baseUrl = `http://127.0.0.1:${http.port!}`;
  const runtime = async (token: string, path: string) =>
    fetch(new URL(path, baseUrl), { headers: { Authorization: 'Bearer ' + token } });
  const path = '/content/runtime/appearances/' + assigned.appearanceId;
  expect((await runtime(bob.session, path)).status).toBe(403);
  const report = (targets: string[]) => realm.handle(nodeA, {
    op: 'appearanceInterest', lease: bobGrant.lease, targets,
  });
  report([aliceGrant.lease]);
  const appearance = await runtime(
    bob.session,
    `/content/runtime/appearances/${assigned.appearanceId}`,
  );
  expect(appearance.status).toBe(200);
  const snapshot = (await appearance.json()) as {
    format: number;
    appearanceId: string;
    representation: { base: string };
    dependencies: Ref[];
    client: { id: string; revision: string; audience: string }[];
  };
  expect(snapshot).toMatchObject({
    format: 1,
    appearanceId: assigned.appearanceId,
    representation: { base: modelDetail.id },
  });
  expect(snapshot.dependencies).toEqual([modelRef]);
  expect(snapshot.client.every((entry) => entry.audience === 'client')).toBe(true);
  const blob = await runtime(
    bob.session,
    `/content/runtime/appearances/${assigned.appearanceId}/resources/${encodeURIComponent(modelDetail.id)}/blob?revision=${encodeURIComponent(modelRef.revision)}`,
  );
  expect(blob.status).toBe(200);
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
    bytes(
      'gridsize: [1, 1]\nbrushes:\n  1: engine:content\nLayers:\n  base:\n    name: Hero\n    content: "1"\n',
    ),
  );
  const outsider = await runtime(
    reader.session,
    `/content/runtime/appearances/${assigned.appearanceId}`,
  );
  expect(outsider.status).toBe(403);
  const unrelated = await runtime(
    bob.session,
    `/content/runtime/appearances/${assigned.appearanceId}/resources/${encodeURIComponent(privateModel.id)}/blob?revision=${encodeURIComponent(privateRevision.revision)}`,
  );
  expect(unrelated.status).toBe(403);

  report([]);
  expect((await runtime(bob.session, path)).status).toBe(403);
  report([aliceGrant.lease]);
  realm.handle(nodeA, { op: 'release', lease: aliceGrant.lease, state: aliceGrant.state });
  const reconnectRoute = realm.enter(alice.session);
  const reconnectGrant = realm.handle(nodeA, { op: 'claim', ticket: reconnectRoute.ticket }) as {
    lease: string;
    appearanceId: string | null;
    state: { zone: string };
  };
  expect(reconnectGrant.appearanceId).toBe(assigned.appearanceId);
  expect((await runtime(bob.session, path)).status).toBe(403);
  const transferRoute = realm.handle(nodeA, {
    op: 'transfer',
    lease: reconnectGrant.lease,
    state: { zone: 'zone_a' },
    destination: { zone: 'zone_b' },
  }) as { ticket: string; zone: string };
  expect(transferRoute.zone).toBe('zone_b');
  // The new owner must receive changes made between reservation and claim.
  assigned = realm.assignCharacterAppearance('alice', 'alice', { id: representationDetail.id });
  expect(() => realm.handle(nodeA, { op: 'save', lease: reconnectGrant.lease, state: reconnectGrant.state })).toThrow();
  const transferGrant = realm.handle(nodeA, { op: 'claim', ticket: transferRoute.ticket }) as {
    lease: string;
    appearanceId: string | null;
    state: { zone: string };
  };
  expect(transferGrant.state.zone).toBe('zone_b');
  expect(transferGrant.appearanceId).toBe(assigned.appearanceId);
  realm.handle(nodeA, {
    op: 'release',
    lease: transferGrant.lease,
    state: transferGrant.state,
  });
  // Restart persistence on the original realm instance.
  realm.close();
  closedInitialRealm = true;
  realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());
  const aliceRestart = await realm.authenticate('alice', 'password-12345', false);
  const nodeRestart = fakeNode('west', ['zone_a', 'zone_b'], 'http://127.0.0.1:1');
  realm.nodes.set('west', nodeRestart);
  realm.handle(nodeRestart, { op: 'ready', version, zones: ['zone_a', 'zone_b'] });
  const restartRoute = realm.enter(aliceRestart.session);
  const restartGrant = realm.handle(nodeRestart, { op: 'claim', ticket: restartRoute.ticket }) as {
    lease: string;
    appearanceId: string | null;
  };
  expect(restartGrant.appearanceId).toBe(assigned.appearanceId);
  expect(realm.getAccountDetail('alice').appearance?.appearanceId).toBe(assigned.appearanceId);
  realm.clearCharacterAppearance('alice', 'alice');
  expect(realm.handle(nodeRestart, {
    op: 'establishAppearance', lease: restartGrant.lease,
    representation: { base: modelDetail.id }, dependencies: [modelRef],
  })).toEqual({ appearanceId: null });
  expect(realm.getAccountDetail('alice').appearance).toBeUndefined();
});
