import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import { resolveInlineAppearance } from '../packages/gateway/appearances';
import type { Deployment } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../packages/shared/settings';
import { reference, type Ref } from '../../src/resources/catalog';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';

const root = resolve(import.meta.dir, '../..');
const modelDir = join(root, 'public/content/models/characters/SuperheroBase');
const FEMALE = 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf';
const HAIR_BUNS = 'engine://models/characters/SuperheroBase/Hair_Buns.gltf';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function bytes(value: Uint8Array | string) {
  const input = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out as Uint8Array<ArrayBuffer>;
}

test('modular appearance validation accepts engine/gateway combinations and checks exact region bases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-mixed-appearance-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.content.maxUploadBytes = 4 * 1024 * 1024;
  const config: Deployment = {
    realm: 'mixed-appearance',
    host: '127.0.0.1',
    port: 0,
    database: 'accounts.sqlite',
    start: 'stage',
    registration: true,
    nodes: [],
  };
  const index = await readEngineContentIndexFile(join(root, 'public/content.index.json'));
  const realm = new Realm(config, {
    dataDir: dir,
    worldsDir: join(dir, 'worlds'),
    contentDir: join(dir, 'content'),
    settings: settings.gateway,
    content: settings.content,
    engineResources: index.catalog.resources,
    logger: createLogger('error', { silent: true }),
  });
  cleanup.push(() => realm.close());

  const importModel = async (file: string): Promise<Ref> => {
    const source = join(modelDir, file);
    const document = (await Bun.file(source).json()) as {
      buffers?: { uri?: string }[];
      images?: { uri?: string }[];
    };
    const dependencies: Ref[] = [];
    for (const uri of new Set([
      ...(document.buffers ?? []).map((entry) => entry.uri),
      ...(document.images ?? []).map((entry) => entry.uri),
    ])) {
      if (!uri) continue;
      const kind = /\.(png|jpe?g|webp)$/i.test(uri) ? 'texture' : 'binary';
      const imported = await realm.content.importLegacyResource({
        sourceKey: `mixed:${file}:${uri}`,
        id: `mixed:models/${uri}`,
        kind,
        audience: 'client',
        bytes: bytes(new Uint8Array(await Bun.file(join(modelDir, uri)).arrayBuffer())),
        dependencies: [],
        visibility: 'public',
      });
      dependencies.push(reference(imported.descriptor));
    }
    const imported = await realm.content.importLegacyResource({
      sourceKey: `mixed:${file}`,
      id: `mixed:models/${file}`,
      kind: 'model',
      audience: 'client',
      bytes: bytes(new Uint8Array(await Bun.file(source).arrayBuffer())),
      dependencies,
      visibility: 'public',
    });
    return reference(imported.descriptor);
  };

  // Engine base + gateway skinned part.
  const gatewayHair = await importModel('Hair_Long.gltf');
  const engineBase = resolveInlineAppearance(
    realm.content,
    { base: FEMALE, parts: [{ id: 'hair', mesh: gatewayHair.id }] },
    [gatewayHair],
  );
  expect(engineBase.representation).toEqual({
    base: FEMALE,
    parts: [{ id: 'hair', mesh: gatewayHair.id }],
  });
  expect(engineBase.dependencies).toEqual([gatewayHair]);
  expect(engineBase.client.some((entry) => entry.id === gatewayHair.id)).toBe(true);

  // Gateway base + engine skinned part.
  const gatewayBase = await importModel('Superhero_Female_FullBody.gltf');
  const gatewayBaseAppearance = resolveInlineAppearance(
    realm.content,
    { base: gatewayBase.id, parts: [{ id: 'buns', mesh: HAIR_BUNS }] },
    [gatewayBase],
  );
  expect(gatewayBaseAppearance.dependencies).toEqual([gatewayBase]);
  expect(gatewayBaseAppearance.client.some((entry) => entry.id === gatewayBase.id)).toBe(true);

  // A region set authored for another base is rejected rather than silently applied.
  const region = await realm.content.importLegacyResource({
    sourceKey: 'mixed:wrong-region-base',
    id: 'mixed:regions/hair.json',
    kind: 'model-regions',
    audience: 'client',
    bytes: bytes(JSON.stringify({
      base: gatewayHair.id,
      regions: [{ id: 'strand', mesh: 'mesh:0:00000000', triangles: '0' }],
    })),
    dependencies: [gatewayHair],
    visibility: 'public',
  });
  expect(() =>
    resolveInlineAppearance(
      realm.content,
      { base: FEMALE, regionSet: region.descriptor.id },
      [reference(region.descriptor)],
    ),
  ).toThrow(/belongs to/);
}, 15000);
