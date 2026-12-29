import { expect, test } from 'bun:test';
import * as T from 'three';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { entity, SceneData } from '../src/engine/scene';
import { decode, encode } from '../src/engine/world';
import type { Zone } from '../src/engine/world';
import {
  buildEngineContentIndex,
  readEngineContentIndexFile,
} from '../src/resources/engineContentNode';
import {
  engineContentCollection,
  type EngineContentRuntime,
} from '../src/resources/engineContent';
import {
  collection,
  reference,
  resolveResourceId,
  sha256,
  validateCatalog,
  type Descriptor,
  type Ref,
  type ResourceId,
} from '../src/resources/catalog';
import { Resources } from '../src/resources/resolver';
import type { Atlas } from '../src/render/atlas';
import { Visuals } from '../src/render/entities';
import {
  createModelInstance,
  ModelAssetCache,
  readGltfContainer,
  resolveModelDependency,
  resolveModelResourceBundle,
  type ModelLoader,
  type LoadedModelAsset,
  type ModelResourceSource,
} from '../src/render/modelCache';

class FakeResolver implements ModelResourceSource {
  descriptors = new Map<ResourceId, Descriptor>();
  blobs = new Map<ResourceId, Blob>();
  add(descriptor: Descriptor, data: Blob | string | Uint8Array) {
    this.descriptors.set(descriptor.id, descriptor);
    this.blobs.set(
      descriptor.id,
      data instanceof Blob
        ? data
        : new Blob([
            (data instanceof Uint8Array ? data : new TextEncoder().encode(data)) as unknown as BlobPart,
          ]),
    );
  }
  describe(ref: Ref | ResourceId | string) {
    const id =
      typeof ref === 'string'
        ? resolveResourceId(ref)
        : resolveResourceId(ref.id);
    const descriptor = this.descriptors.get(id);
    if (!descriptor) throw Error('Unavailable resource or revision ' + id);
    return descriptor;
  }
  async read(ref: Ref | ResourceId | string): Promise<Blob> {
    const id =
      typeof ref === 'string'
        ? resolveResourceId(ref)
        : resolveResourceId(ref.id);
    const descriptor = this.descriptors.get(id);
    if (!descriptor) throw Error('Unavailable resource or revision ' + id);
    const blob = this.blobs.get(id);
    if (!blob) throw Error('Unavailable resource bytes ' + id);
    if (descriptor.size !== undefined && blob.size !== descriptor.size) {
      throw Error('Size mismatch ' + id);
    }
    if (descriptor.sha256 && (await sha256(blob)) !== descriptor.sha256) {
      throw Error('Hash mismatch ' + id);
    }
    return blob;
  }
}

async function makeDescriptor(
  id: string,
  kind: Descriptor['kind'],
  revision: string,
  dependencies: readonly Ref[] = [],
): Promise<Descriptor> {
  const blob = new Blob([id + ':' + revision]);
  return {
    id: resourceId(id),
    revision,
    sha256: await sha256(blob),
    kind,
    audience: 'client',
    size: blob.size,
    dependencies,
  };
}

function resourceId(value: string): ResourceId {
  return resolveResourceId(value);
}

function testLibrary() {
  return {
    surfaces: ['grass'].map((id) => ({
      id,
      name: id,
      role: 'base' as const,
      faces: {},
    })),
    images: {},
  };
}

function gltfJson(uri = 'model.bin') {
  return JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ uri, byteLength: 4 }],
    meshes: [{ name: 'Body' }],
  });
}

async function fixtureContent(root: string, entries: Record<string, string>) {
  const source = join(root, 'content');
  for (const [relative, text] of Object.entries(entries)) {
    const target = join(source, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  const index = await buildEngineContentIndex({ sourceDir: source });
  const bytes = new Map<string, Blob>();
  for (const descriptor of index.catalog.resources) {
    bytes.set(
      descriptor.id,
      new Blob([await Bun.file(join(source, descriptor.id.slice('engine:'.length))).arrayBuffer()]),
    );
  }
  return { index, bytes };
}

function mountContent(index: EngineContentRuntime['index'], bytes: Map<string, Blob>) {
  const runtime: EngineContentRuntime = {
    index,
    ref: { id: 'engine:content', revision: index.catalog.revision },
    collection: engineContentCollection(index, async (relative) => {
      const blob = bytes.get('engine:' + relative);
      if (!blob) throw Error('Missing fixture bytes ' + relative);
      return blob;
    }),
  };
  const resources = new Resources('client');
  resources.mount(runtime.collection);
  return { resources, runtime };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeAsset(
  descriptor: Descriptor,
  options: { skinned?: boolean; disposeCount?: { value: number } } = {},
): LoadedModelAsset {
  const template = new T.Group();
  const geometry = new T.BufferGeometry().setAttribute(
    'position',
    new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3),
  );
  const material = new T.MeshStandardMaterial({ color: 0xffffff });
  const mesh = new T.Mesh(geometry, material);
  template.add(mesh);
  const skinned = options.skinned ?? false;
  if (skinned) {
    const bone = new T.Bone();
    bone.name = 'root';
    bone.position.set(0, 1, 0);
    const skeleton = new T.Skeleton([bone]);
    const skinnedMesh = new T.SkinnedMesh(geometry.clone(), material);
    skinnedMesh.name = 'SkinnedBody';
    skinnedMesh.skeleton = skeleton;
    skinnedMesh.bind(skeleton);
    const holder = new T.Group();
    holder.add(skinnedMesh, bone);
    template.clear();
    template.add(holder);
  }
  let disposed = false;
  return {
    ref: reference({
      id: descriptor.id,
      revision: descriptor.revision,
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    }),
    key: `${descriptor.id}@${descriptor.sha256 ?? descriptor.revision}`,
    format: 'gltf',
    template,
    animations: [],
    clips: new Map(),
    bounds: new T.Box3(new T.Vector3(0, 0, 0), new T.Vector3(1, 1, 1)),
    skeletonCount: skinned ? 1 : 0,
    skeletons: [],
    skinned,
    get disposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (options.disposeCount) options.disposeCount.value++;
      geometry.dispose();
      material.dispose();
      template.clear();
    },
  };
}

test('model resource bundle resolves relative glTF and GLB dependencies through Resources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-model-bundle-'));
  try {
    const { index, bytes } = await fixtureContent(root, {
      'models/hero.gltf': gltfJson('hero.bin'),
      'models/hero.bin': 'BIN!',
    });
    const { resources } = mountContent(index, bytes);
    const bundle = await resolveModelResourceBundle(resources, 'engine://models/hero.gltf');
    expect(bundle.format).toBe('gltf');
    expect(bundle.external.has('hero.bin')).toBe(true);
    expect(await bundle.external.get('hero.bin')!.text()).toBe('BIN!');
    expect(bundle.descriptor.id).toBe('engine:models/hero.gltf');
    expect(resolveModelDependency('engine:models/dir/hero.gltf', 'hero.bin')).toEqual({
      kind: 'resource',
      id: 'engine:models/dir/hero.bin',
    });
    expect(() => resolveModelDependency('engine:models/hero.gltf', '../hero.bin')).toThrow(
      /Invalid relative/,
    );
    expect(() => resolveModelDependency('engine:models/hero.gltf', 'https://example.com/a.bin')).toThrow(
      /Unsupported external/,
    );
    expect(() => resolveModelDependency('engine:models/hero.gltf', 'hero.bin?x=1')).toThrow(
      /Unsupported external/,
    );
    expect(
      readGltfContainer(new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' } }))).format,
    ).toBe('gltf');
    const glbJson = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' } }));
    const glbJsonLength = Math.ceil(glbJson.length / 4) * 4;
    const glbBytes = new Uint8Array(12 + 8 + glbJsonLength);
    const glbView = new DataView(glbBytes.buffer);
    glbBytes.set([0x67, 0x6c, 0x54, 0x46], 0);
    glbView.setUint32(4, 2, true);
    glbView.setUint32(8, glbBytes.byteLength, true);
    glbView.setUint32(12, glbJsonLength, true);
    glbView.setUint32(16, 0x4e4f534a, true);
    glbBytes.fill(0x20, 20, 20 + glbJsonLength);
    glbBytes.set(glbJson, 20);
    expect(readGltfContainer(glbBytes).format).toBe('glb');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('model bundle rejects undeclared dependencies and preserves metadata-only classification', async () => {
  const source = new FakeResolver();
  const missingDependencyModel = new Blob([
    `{"asset":{"version":"2.0"},"buffers":[{"uri":"missing.bin","byteLength":1}]}`,
  ]);
  const modelDescriptor: Descriptor = {
    id: 'engine:models/hero.gltf',
    revision: '1',
    sha256: await sha256(missingDependencyModel),
    kind: 'model',
    audience: 'client',
    size: missingDependencyModel.size,
    dependencies: [],
  };
  source.add(modelDescriptor, missingDependencyModel);
  await expect(
    resolveModelResourceBundle(source, 'engine:models/hero.gltf'),
  ).rejects.toThrow(/undeclared dependency/);

  const index = await readEngineContentIndexFile('public/content.index.json');
  const ual = index.metadata['engine:animations/characters/UAL1_Standard.glb']?.gltf;
  const male = index.metadata['engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf']?.gltf;
  expect(ual?.capabilities.renderable).toBe(false);
  expect(ual?.capabilities.animationOnly).toBe(true);
  expect(ual?.clips).toHaveLength(43);
  expect(male?.capabilities.renderable).toBe(true);
  expect(male?.capabilities.skinned).toBe(true);
  expect(male?.capabilities.jointCount).toBe(65);
});

test('model cache shares in-flight loads, retains templates across leases, and recovers from failed loads', async () => {
  const source = new FakeResolver();
  const descriptor = await makeDescriptor('engine:models/hero.gltf', 'model', 'r1');
  source.add(descriptor, '{}');
  const gate = deferred<LoadedModelAsset>();
  let calls = 0;
  const loader: ModelLoader = async (_resources, desc) => {
    calls++;
    return gate.promise ? await gate.promise : fakeAsset(desc);
  };
  const cache = new ModelAssetCache(source, { loader });
  const first = cache.acquire('engine:models/hero.gltf');
  const second = cache.acquire('engine:models/hero.gltf');
  expect(cache.pendingCount()).toBe(1);
  expect(calls).toBe(1);
  gate.resolve(fakeAsset(descriptor));
  const [leaseA, leaseB] = await Promise.all([first, second]);
  expect(leaseA.asset).toBe(leaseB.asset);
  expect(cache.loadedCount()).toBe(1);
  leaseA.release();
  expect(leaseA.asset.disposed).toBe(false);
  leaseB.release();
  expect(leaseA.asset.disposed).toBe(false);
  cache.invalidate('engine:models/hero.gltf');
  leaseA.release();
  const retryGate = deferred<LoadedModelAsset>();
  let retry = 0;
  const retryCache = new ModelAssetCache(source, {
    loader: async (_resources, desc) => {
      retry++;
      if (retry === 1) throw Error('disk unavailable');
      return await retryGate.promise;
    },
  });
  await expect(retryCache.acquire('engine:models/hero.gltf')).rejects.toThrow(/disk unavailable/);
  expect(retryCache.loadedCount()).toBe(0);
  const retryLease = retryCache.acquire('engine:models/hero.gltf');
  expect(retry).toBe(2);
  retryGate.resolve(fakeAsset(descriptor));
  const recovered = await retryLease;
  expect(recovered.asset.disposed).toBe(false);
  recovered.release();
  retryCache.dispose();
  expect(recovered.asset.disposed).toBe(true);
  cache.dispose();
  leaseB.release();
});

test('model cache revision changes never reuse stale templates and lease lifetime is shared', async () => {
  const source = new FakeResolver();
  const firstDescriptor = await makeDescriptor('engine:models/hero.gltf', 'model', 'r1');
  source.add(firstDescriptor, '{}');
  const assets: LoadedModelAsset[] = [];
  const cache = new ModelAssetCache(source, {
    loader: async (_resources, descriptor) => {
      const asset = fakeAsset(descriptor);
      assets.push(asset);
      return asset;
    },
  });
  const lease1 = await cache.acquire('engine:models/hero.gltf');
  const secondDescriptor = {
    ...(await makeDescriptor('engine:models/hero.gltf', 'model', 'r2')),
  };
  source.add(secondDescriptor, '{}');
  const lease2 = await cache.acquire('engine:models/hero.gltf');
  expect(lease2.asset).not.toBe(lease1.asset);
  expect(assets).toHaveLength(2);
  expect(lease1.asset.disposed).toBe(false);
  lease1.release();
  // Acquiring another revision must not evict an otherwise valid cached
  // template; independent revisions coexist and remain reusable by caches.
  expect(lease1.asset.disposed).toBe(false);
  expect(lease2.asset.disposed).toBe(false);
  lease2.release();
  cache.invalidate('engine:models/hero.gltf');
  expect(lease1.asset.disposed).toBe(true);
  expect(lease2.asset.disposed).toBe(true);
  cache.dispose();
});

test('model instances isolate mutable skeletons and materials while sharing template data', () => {
  const descriptor = {
    id: 'engine:models/static.gltf' as ResourceId,
    revision: 'r1',
    kind: 'model' as const,
    audience: 'client' as const,
    size: 2,
    dependencies: [],
  };
  const asset = fakeAsset(descriptor, { skinned: true });
  const first = createModelInstance(asset);
  const second = createModelInstance(asset);
  const firstMesh = first.root.getObjectByName('SkinnedBody') as T.SkinnedMesh;
  const secondMesh = second.root.getObjectByName('SkinnedBody') as T.SkinnedMesh;
  expect(firstMesh).not.toBe(secondMesh);
  expect(firstMesh.geometry).toBe(secondMesh.geometry);
  expect(firstMesh.skeleton.bones[0]).not.toBe(secondMesh.skeleton.bones[0]);
  expect(firstMesh.skeleton.bones[0]).not.toBe(asset.template.getObjectByName('root'));
  firstMesh.skeleton.bones[0].name = 'changed';
  expect(secondMesh.skeleton.bones[0].name).toBe('root');
  expect((asset.template as T.Group).getObjectByName('root')?.name).toBe('root');
  const firstMaterial = firstMesh.material as T.MeshStandardMaterial;
  const secondMaterial = secondMesh.material as T.MeshStandardMaterial;
  expect(firstMaterial).not.toBe(secondMaterial);
  firstMaterial.color.set(0xff0000);
  expect(secondMaterial.color.getHex()).toBe(0xffffff);
  let firstMaterialDisposed = false;
  let secondMaterialDisposed = false;
  firstMaterial.addEventListener('dispose', () => (firstMaterialDisposed = true));
  secondMaterial.addEventListener('dispose', () => (secondMaterialDisposed = true));
  first.dispose();
  expect(firstMaterialDisposed).toBe(true);
  expect(secondMaterialDisposed).toBe(false);
  expect(second.disposed).toBe(false);
  second.dispose();
  expect(asset.disposed).toBe(false);
  asset.dispose();
});

test('Visuals resolves asynchronous models, ignores stale results on replacement/removal, and disposes cleanly', async () => {
  const source = new FakeResolver();
  const a = await makeDescriptor('engine:models/a.gltf', 'model', 'a1');
  const b = await makeDescriptor('engine:models/b.gltf', 'model', 'b1');
  source.add(a, '{}');
  source.add(b, '{}');
  const pending = new Map<string, ReturnType<typeof deferred<LoadedModelAsset>>>();
  for (const descriptor of [a, b]) pending.set(descriptor.id, deferred());
  const cache = new ModelAssetCache(source, {
    loader: async (_resources, descriptor) => await pending.get(descriptor.id)!.promise,
  });
  const zone = {
    assets: {},
    library: testLibrary(),
  } as unknown as Zone;
  const visuals = new Visuals(zone, {} as Atlas, () => {}, new Map(), cache);
  const hero = entity('Hero', { x: 2, z: 3 }, 'engine:models/a.gltf');
  const graph = new SceneData([hero]);
  visuals.sync(graph, 0);
  expect(visuals.modelState(hero.id)?.state).toBe('loading');
  expect(visuals.objectFor(hero.id)?.userData.modelState).toBe('loading');

  // Replace the model reference while A is still loading.
  const replacement = { ...hero, mesh: 'engine:models/b.gltf' };
  const replacedGraph = new SceneData([replacement]);
  visuals.sync(replacedGraph, 0.01);
  expect(visuals.modelState(hero.id)?.ref).toBe('engine:models/b.gltf');
  const aAsset = fakeAsset(a);
  pending.get(a.id)!.resolve(aAsset);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(visuals.modelState(hero.id)?.state).toBe('loading');
  expect(visuals.objectFor(hero.id)?.userData.modelKey).toBeUndefined();
  const bAsset = fakeAsset(b);
  pending.get(b.id)!.resolve(bAsset);
  for (let i = 0; i < 20 && visuals.modelState(hero.id)?.state !== 'ready'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(visuals.modelState(hero.id)).toMatchObject({
    state: 'ready',
    key: bAsset.key,
    format: 'gltf',
  });
  expect(visuals.objectFor(hero.id)?.children.length).toBeGreaterThan(0);

  // Remove the entity; late or otherwise stale load results cannot resurrect it.
  visuals.sync(new SceneData([]), 0.02);
  expect(visuals.objectFor(hero.id)).toBeUndefined();
  visuals.dispose();
  cache.dispose();
  expect(bAsset.disposed).toBe(true);
});

test('engine glTF resource references survive zone serialization without copying bytes', async () => {
  const zone = await decode(Bun.file('public/starter.inkforge'));
  const hero = entity('Bundled Hero', { x: 2, z: 2 }, 'engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf');
  zone.entities.push(hero);
  const restored = await decode(await encode(zone));
  const saved = restored.entities.find((item) => item.name === hero.name);
  expect(saved?.mesh).toBe('engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf');
  expect(Object.keys(restored.assets).some((id) => id.includes('Superhero'))).toBe(false);
});

test('Visuals removes an entity while its model is loading and does not retry failed models every frame', async () => {
  const source = new FakeResolver();
  const slow = await makeDescriptor('engine:models/slow.gltf', 'model', 's1');
  const bad = await makeDescriptor('engine:models/bad.gltf', 'model', 'b1');
  source.add(slow, '{}');
  source.add(bad, '{}');
  const slowGate = deferred<LoadedModelAsset>();
  const calls = new Map<string, number>();
  const cache = new ModelAssetCache(source, {
    loader: async (_resources, descriptor) => {
      calls.set(descriptor.id, (calls.get(descriptor.id) ?? 0) + 1);
      if (descriptor.id === bad.id) throw Error('invalid model');
      return await slowGate.promise;
    },
  });
  const visuals = new Visuals(
    { assets: {}, library: testLibrary() } as unknown as Zone,
    {} as Atlas,
    () => {},
    new Map(),
    cache,
  );
  const leaving = entity('Leaving', { x: 1, z: 1 }, 'engine:models/slow.gltf');
  const firstGraph = new SceneData([leaving]);
  visuals.sync(firstGraph, 0);
  expect(visuals.modelState(leaving.id)?.state).toBe('loading');
  visuals.sync(new SceneData([]), 0.01);
  expect(visuals.modelState(leaving.id)).toBeUndefined();
  slowGate.resolve(fakeAsset(slow));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(visuals.objectFor(leaving.id)).toBeUndefined();

  const failing = entity('Failing', { x: 2, z: 2 }, 'engine:models/bad.gltf');
  const failedGraph = new SceneData([failing]);
  visuals.sync(failedGraph, 0.02);
  for (let i = 0; i < 20 && visuals.modelState(failing.id)?.state !== 'failed'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(visuals.modelState(failing.id)?.state).toBe('failed');
  expect(calls.get(bad.id)).toBe(1);
  failedGraph.changed.add(failing.id);
  visuals.sync(failedGraph, 0.03);
  expect(calls.get(bad.id)).toBe(1);
  expect(visuals.objectFor(failing.id)?.userData.modelState).toBe('failed');
  visuals.dispose();
  cache.dispose();
});

test('existing Yam visual provider rendering remains available alongside resource models', async () => {
  const zone = await decode(Bun.file('public/starter.inkforge'));
  const material = new T.MeshStandardMaterial();
  const atlas = { resolve: () => material } as unknown as Atlas;
  const visuals = new Visuals(zone, atlas, () => {}, new Map());
  const place = entity('Waypost', { x: 4, z: 4 }, 'waypost');
  const graph = new SceneData([place]);
  visuals.sync(graph, 0);
  expect(visuals.modelState(place.id)).toBeUndefined();
  expect(visuals.objectFor(place.id)).toBeDefined();
  expect(visuals.objectFor(place.id)?.children.length).toBeGreaterThan(0);
  expect(visuals.boundsFor(place.id)?.isEmpty()).toBe(false);
  visuals.dispose();
  material.dispose();
});

test('unexpected setRepresentation rejection settles Visuals.modelState to failed instead of stranding loading', async () => {
  const { CharacterVisual } = await import('../src/render/characterVisual');
  const zone = await decode(Bun.file('public/starter.inkforge'));
  const atlas = { resolve: () => new T.MeshStandardMaterial() } as unknown as Atlas;
  const resolver = new FakeResolver();
  const model = await makeDescriptor('engine:models/reject.gltf', 'model', '1');
  resolver.add(model, new Blob([model.id + ':1']));
  const cache = new ModelAssetCache(resolver, {
    loader: async () => {
      throw Error('should not reach loader');
    },
  });
  const visuals = new Visuals(zone, atlas, () => {}, new Map(), cache);
  const original = CharacterVisual.prototype.setRepresentation;
  CharacterVisual.prototype.setRepresentation = async () => {
    throw Error('unexpected representation rejection');
  };
  try {
    const node = entity('Rejecting', { x: 0, z: 0 }, 'engine:models/reject.gltf');
    const graph = new SceneData([node]);
    visuals.sync(graph, 0);
    for (let i = 0; i < 20 && visuals.modelState(node.id)?.state !== 'failed'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const state = visuals.modelState(node.id);
    expect(state?.state).toBe('failed');
    expect(state?.error).toContain('unexpected representation rejection');
    expect(visuals.objectFor(node.id)?.userData.modelState).toBe('failed');
  } finally {
    CharacterVisual.prototype.setRepresentation = original;
    visuals.dispose();
    cache.dispose();
  }
});
