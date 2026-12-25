import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  collection,
  reference,
  resourceId,
  sha256,
  validateCatalog,
  type Descriptor,
  type Ref,
} from '../src/resources/catalog';
import { Resources } from '../src/resources/resolver';
import { hydrateClientEnvironment } from '../src/resources/environmentClient';
import { runtimeResourceHandle } from '../src/resources/runtimeRefs';
import { decode } from '../src/engine/world';
import { entity } from '../src/engine/scene';
import type { RuntimeEnvironmentResponse } from '../Server/packages/shared/content';

function bytesArray(value: Uint8Array) {
  const out = new Uint8Array(value.byteLength);
  out.set(value);
  return out as Uint8Array<ArrayBuffer>;
}

async function descriptor(
  id: string,
  kind: Descriptor['kind'],
  revision: string,
  data: Blob,
  dependencies: Ref[] = [],
): Promise<Descriptor> {
  return {
    id: resourceId(id),
    revision,
    sha256: await sha256(data),
    size: data.size,
    kind,
    audience: 'client',
    dependencies,
  };
}

test('client hydration resolves gateway Yam models and exact material/texture revisions into runtime definitions', async () => {
  const image = new Blob([
    bytesArray(await readFile(join(import.meta.dir, '../public/content/models/characters/SuperheroBase/T_Eye_Brown.png'))),
  ]);
  const texture = await descriptor('test:textures/skin', 'texture', '1', image);
  const textureRef = reference(texture);
  const materialSource = [
    'id: skin',
    'role: base',
    'textures:',
    '  all:',
    '    texture: test:textures/skin',
    '',
  ].join('\n');
  const material = await descriptor(
    'test:materials/skin',
    'material',
    '1',
    new Blob([materialSource]),
    [textureRef],
  );
  const materialRef = reference(material);
  const yamSource = [
    'gridsize: [1, 1]',
    'brushes:',
    '  1: test:materials/skin',
    'Layers:',
    '  base:',
    '    content: "1"',
    '',
  ].join('\n');
  const model = await descriptor(
    'test:models/block.yam',
    'model',
    '1',
    new Blob([yamSource]),
    [materialRef],
  );
  const modelRef = reference(model);
  const resources = new Resources('client');
  const catalog = validateCatalog({
    format: 1,
    id: resourceId('test:environment'),
    revision: '1',
    requires: [],
    resources: [texture, material, model],
  });
  const blobs = new Map<string, Blob>([
    [`${texture.id}@${texture.revision}`, image],
    [`${material.id}@${material.revision}`, new Blob([materialSource])],
    [`${model.id}@${model.revision}`, new Blob([yamSource])],
  ]);
  resources.mount(
    collection(catalog, async (ref) => blobs.get(`${ref.id}@${ref.revision}`)!),
  );

  const zone = await decode(Bun.file(join(import.meta.dir, '../public/starter.inkforge')));
  zone.id = 'hydrated-world';
  zone.assets = {};
  zone.prefabs = {};
  zone.scripts = {};
  zone.library = { surfaces: [], images: {} };
  zone.entities = [entity('Yam Block', { x: 1, z: 1 }, model.id)];
  const manifest: RuntimeEnvironmentResponse['manifest'] = {
    format: 1,
    worldId: 'hydrated-world',
    revision: 'env-1',
    documentSha256: '0'.repeat(64),
    documentSize: 0,
    clientRoots: [modelRef],
    client: [model, material, texture],
    engineDependencies: [],
    metrics: {
      resourceCount: 3,
      clientResourceCount: 3,
      totalBytes: image.size + materialSource.length + yamSource.length,
      clientBytes: image.size + materialSource.length + yamSource.length,
      revisionCount: 3,
    },
  };
  const { zone: hydrated } = await hydrateClientEnvironment(zone, manifest, resources);
  const modelHandle = await runtimeResourceHandle(modelRef);
  const materialHandle = await runtimeResourceHandle(materialRef);
  const textureHandle = await runtimeResourceHandle(textureRef);
  expect(hydrated.entities[0]?.mesh).toBe(modelHandle);
  const asset = hydrated.assets[modelHandle] as { kind?: string; runtime?: unknown } | undefined;
  expect(asset?.kind).toBe('yam');
  const parsed = asset?.runtime as { brushes: Map<number, string> };
  expect(parsed.brushes.get(1)).toBe(materialHandle);
  const surface = hydrated.library.surfaces.find((entry) => entry.id === materialHandle);
  expect(surface).toBeDefined();
  expect(surface?.faces.all?.texture).toBe(textureHandle);
  expect(hydrated.library.images[textureHandle]).toStartWith('data:image/png;base64,');
  expect(resources.describe(modelHandle).kind).toBe('model');
  expect(resources.closureKey(modelHandle)).toContain('test:materials/skin');
});
