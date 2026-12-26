import { afterEach, expect, test } from 'bun:test';
import { Resources } from '../src/resources/resolver';
import { GatewayContentSession } from '../src/resources/gatewayContent';
import { validateCatalog } from '../src/resources/catalog';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('gateway session expiry aborts pending previews, unmounts catalogs and notifies listeners', async () => {
  const target = new Resources('client');
  const emptyCatalog = validateCatalog({
    format: 1,
    id: 'gateway:content',
    revision: 'g1',
    requires: [],
    resources: [],
  });
  const abortedPaths: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/content/catalog') {
      return new Response(
        JSON.stringify({
          realm: 'test',
          namespace: 'u-test',
          quota: { usedBytes: 0, limitBytes: 1024 },
          catalog: emptyCatalog,
          resources: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.pathname.startsWith('/content/resources/')) {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => {
          abortedPaths.push(url.pathname);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    }
    return new Response(JSON.stringify({ error: 'not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const invalidations: string[] = [];
  const session = new GatewayContentSession(
    { name: 'test', url: 'http://gateway.test' },
    {
      session: 'token',
      account: 'test',
      expiresAt: Date.now() + 45,
      roles: ['player'],
      effective: { permissions: {} },
    },
    5000,
    target,
    () => undefined,
    (reason) => invalidations.push(reason),
  );
  try {
    await session.refreshCatalog();
    expect(target.catalog('gateway:content')).toBeDefined();
    const pendingBlob = session.fetchBlob('test:models/asset.gltf', '1');
    const pendingPreview = session.previewResolver('test:models/asset.gltf');
    const blobResult = pendingBlob.catch((error) => error as Error);
    const previewResult = pendingPreview.catch((error) => error as Error);
    const deadline = performance.now() + 1500;
    while (!session.invalidated && performance.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(session.invalidated).toBe('Session expired');
    expect(invalidations).toEqual(['Session expired']);
    expect(target.catalog('gateway:content')).toBeUndefined();
    expect(session.catalog).toBeUndefined();
    const [blobError, previewError] = await Promise.all([blobResult, previewResult]);
    expect(blobError).toBeInstanceOf(Error);
    expect(previewError).toBeInstanceOf(Error);
    expect(abortedPaths.some((path) => path.endsWith('/blob'))).toBe(true);
    expect(abortedPaths.some((path) => path.includes('/content/resources/'))).toBe(true);
    await expect(session.list()).rejects.toThrow(/expired|expired/i);
  } finally {
    session.dispose();
  }
});
