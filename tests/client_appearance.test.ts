import { afterEach, expect, test } from 'bun:test';
import { GatewayContentSession } from '../src/resources/gatewayContent';
import { Resources } from '../src/resources/resolver';
import { sha256 } from '../src/resources/catalog';
import type { RuntimeAppearanceResponse } from '../Server/packages/shared/appearance';
import {
  rewriteAppearanceRepresentation,
  validateRuntimeAppearance,
} from '../src/resources/appearanceClient';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

test('runtime appearance validates, hydrates exact handles, mounts lazily and releases authorization', async () => {
  const modelId = 'test:models/hero.yaml';
  const modelBytes = new TextEncoder().encode('model-v1');
  const digest = await sha256(new Blob([modelBytes]));
  const regionId = 'test:regions/hero.json';
  const regionBytes = new TextEncoder().encode(JSON.stringify({
    base: modelId,
    regions: [{ id: 'intake', mesh: 'mesh:0:abcd0012', triangles: '0-3,8' }],
  }));
  const regionDigest = await sha256(new Blob([regionBytes]));
  const metadata: RuntimeAppearanceResponse = {
    format: 1,
    appearanceId: 'appearance-token',
    representation: {
      base: modelId,
      regionSet: regionId,
      parts: [{
        id: 'grille',
        mesh: 'engine://models/grille.gltf',
        mode: 'replace',
        replaces: ['intake', 'mesh:1:ff100010'],
      }],
    },
    dependencies: [
      { id: modelId, revision: '1', sha256: digest },
      { id: regionId, revision: '1', sha256: regionDigest },
    ],
    client: [
      {
        id: modelId,
        revision: '1',
        sha256: digest,
        kind: 'model',
        audience: 'client',
        size: modelBytes.byteLength,
        dependencies: [],
      },
      {
        id: regionId,
        revision: '1',
        sha256: regionDigest,
        kind: 'model-regions',
        audience: 'client',
        size: regionBytes.byteLength,
        dependencies: [{ id: modelId, revision: '1', sha256: digest }],
      },
    ],
  };
  let granted = true;
  let blobRequests = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/content/runtime/appearances/appearance-token') {
        if (!granted) return Response.json({ error: 'Interest ended' }, { status: 403 });
        return Response.json(metadata);
      }
      if (
        url.pathname ===
          '/content/runtime/appearances/appearance-token/resources/test%3Aregions%2Fhero.json/blob' &&
        url.searchParams.get('revision') === '1'
      ) {
        blobRequests++;
        return new Response(regionBytes, {
          headers: {
            'Content-Type': 'application/json',
            'X-Inkforge-Sha256': regionDigest,
            'X-Inkforge-Revision': '1',
          },
        });
      }
      if (
        url.pathname ===
          '/content/runtime/appearances/appearance-token/resources/test%3Amodels%2Fhero.yaml/blob' &&
        url.searchParams.get('revision') === '1'
      ) {
        blobRequests++;
        return new Response(modelBytes, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Inkforge-Sha256': digest,
            'X-Inkforge-Revision': '1',
          },
        });
      }
      return Response.json({ error: 'Not found' }, { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  const target = new Resources('client');
  const session = new GatewayContentSession(
    { name: 'Test gateway', url: `http://127.0.0.1:${server.port}` },
    { session: 'token', account: 'alice' },
    5000,
    target,
  );
  cleanup.push(() => session.dispose());
  const scope = await session.openAppearance('appearance-token');
  expect(scope.representation.base).toMatch(/^runtime:[0-9a-f]{64}$/);
  expect(scope.representation.parts).toEqual(metadata.representation.parts);
  expect(scope.representation.regionSet).toMatch(/^runtime:[0-9a-f]{64}$/);
  expect(target.describe(scope.representation.regionSet!).id).toBe(regionId);
  expect(target.describe(scope.representation.base!).id).toBe(modelId);
  expect(blobRequests).toBe(0);
  expect(new TextDecoder().decode(await (await target.read(scope.representation.base!)).arrayBuffer())).toBe(
    'model-v1',
  );
  expect(blobRequests).toBe(1);
  expect(JSON.parse(await (await target.read(scope.representation.regionSet!)).text())).toEqual({
    base: modelId,
    regions: [{ id: 'intake', mesh: 'mesh:0:abcd0012', triangles: '0-3,8' }],
  });
  expect(blobRequests).toBe(2);
  // A second reference shares the mounted exact closure.
  const shared = await session.openAppearance('appearance-token');
  expect(shared.representation.base).toBe(scope.representation.base);
  shared.representation.parts![0].replaces!.pop();
  shared.representation.regionSet = 'test:regions/other.json';
  expect(scope.representation.parts).toEqual(metadata.representation.parts);
  expect(target.describe(scope.representation.regionSet!).id).toBe(regionId);
  shared.release();
  shared.release();
  expect(target.describe(scope.representation.base!).id).toBe(modelId);
  granted = false;
  await expect(session.openAppearance('appearance-token')).rejects.toThrow();
  scope.release();
  expect(() => target.describe(scope.representation.base!)).toThrow();
});

test('runtime appearance validation rejects private resources, missing pins and wrong digests', async () => {
  const digest = 'a'.repeat(64);
  const base: RuntimeAppearanceResponse = {
    format: 1,
    appearanceId: 'id',
    representation: { base: 'test:models/hero.yaml' },
    dependencies: [{ id: 'test:models/hero.yaml', revision: '1', sha256: digest }],
    client: [
      {
        id: 'test:models/hero.yaml',
        revision: '1',
        sha256: digest,
        kind: 'model',
        audience: 'client',
        size: 12,
        dependencies: [],
      },
    ],
  };
  expect(validateRuntimeAppearance(base, 'id')).toBeDefined();
  expect(() =>
    validateRuntimeAppearance(
      {
        ...base,
        client: [{ ...base.client[0]!, audience: 'server' }],
      },
      'id',
    ),
  ).toThrow(/Server-private/);
  expect(() =>
    validateRuntimeAppearance(
      { ...base, dependencies: [] },
      'id',
    ),
  ).toThrow(/not pinned/);
  expect(() =>
    validateRuntimeAppearance(
      {
        ...base,
        client: [{ ...base.client[0]!, sha256: 'b'.repeat(64) }],
      },
      'id',
    ),
  ).toThrow(/not in its client closure/);
  expect(() =>
    rewriteAppearanceRepresentation(base, new Map()),
  ).toThrow(/no mounted exact resource/);
});
