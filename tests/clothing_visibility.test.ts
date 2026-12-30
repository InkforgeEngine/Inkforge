import { afterAll, expect, test } from 'bun:test';
import { parse } from 'yaml';
import { entity } from '../src/engine/scene';
import { decode, encode } from '../src/engine/world';
import type { ModelPart, ModelRegionSet, ModelRepresentation } from '../src/engine/representation';
import { compositionMeshes } from '../src/render/modelComposition';
import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { reference, resolveResourceId, type Descriptor } from '../src/resources/catalog';
import type { ModelResourceSource } from '../src/render/modelCache';
import { analyzeModelSkeletons } from '../src/render/skeletonAssembly';
import {
  ModelAssetCache,
  type LoadedModelAsset,
  type ModelLoader,
} from '../src/render/modelCache';
import { CharacterVisual } from '../src/render/characterVisual';
import { countModelSkeletons } from '../src/render/skeletonAssembly';

if (!('self' in globalThis)) {
  Object.defineProperty(globalThis, 'self', { configurable: true, value: globalThis });
}
if (!('ProgressEvent' in globalThis)) {
  class BunProgressEvent extends Event {
    readonly lengthComputable: boolean;
    readonly loaded: number;
    readonly total: number;
    constructor(type: string, init: ProgressEventInit = {}) {
      super(type);
      this.lengthComputable = init.lengthComputable ?? false;
      this.loaded = init.loaded ?? 0;
      this.total = init.total ?? 0;
    }
  }
  Object.defineProperty(globalThis, 'ProgressEvent', { configurable: true, value: BunProgressEvent });
}

const CHARACTER_ROOT = 'public/content/models/characters';
const MODEL_PREFIX = 'engine:models/characters/';

const library = parse(await Bun.file('public/packs/vale/library.yaml').text());
const rpg = parse(library.rpg);
const player: ModelRepresentation = rpg.player.representation;
const mira: ModelRepresentation = rpg.npcs.warden_mira.representation;
const miller: ModelRepresentation = rpg.npcs.old_miller.representation;
const femaleRegions: ModelRegionSet = await Bun.file('public/packs/vale/female-body-regions.json').json();
const maleRegions: ModelRegionSet = await Bun.file('public/packs/vale/male-body-regions.json').json();

function ranger(id: string, suffix: string, ...replaces: string[]): ModelPart {
  return {
    id,
    mesh: `engine://models/characters/Clothing/Modular_Parts/Male_Ranger_${suffix}.gltf`,
    ...(replaces.length ? { mode: 'replace' as const, replaces } : {}),
  };
}

const maleRanger: ModelRepresentation = {
  base: miller.base,
  regionSet: miller.regionSet,
  parts: [
    ranger('body', 'Body', 'torso'),
    ranger('belts', 'Body_Belts'),
    ranger('ranger-arms', 'Arms', 'arms', 'hands'),
    ranger('bracer', 'Arms_Bracer'),
    ranger('ranger-legs', 'Legs', 'legs'),
    ranger('boots', 'Feet_Boots', 'feet'),
    ranger('kneepads', 'Feet_KneePads'),
    ranger('pauldrons', 'Acc_Pauldron'),
    ranger('hood', 'Head_Hood'),
  ],
};

const loaded = new Map<string, LoadedModelAsset>();
const descriptors = new Map<string, Descriptor>();
const regionSets = new Map<string, ModelRegionSet>([
  ['vale:shared/female-body-regions', femaleRegions],
  ['vale:shared/male-body-regions', maleRegions],
]);
for (const id of regionSets.keys()) {
  descriptors.set(id, {
    id: resolveResourceId(id),
    revision: 'fixture',
    kind: 'model-regions',
    audience: 'client',
    size: 1,
    dependencies: [],
  });
}

function modelId(relative: string) {
  return resolveResourceId(MODEL_PREFIX + relative);
}

function modelBounds(scene: T.Object3D): T.Box3 {
  scene.updateMatrixWorld(true);
  const box = new T.Box3();
  scene.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    const geometry = object.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) {
      box.union(geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
    }
  });
  return box;
}

async function loadAsset(relative: string): Promise<LoadedModelAsset> {
  const path = `${CHARACTER_ROOT}/${relative}`;
  const descriptorId = modelId(relative);
  const existing = loaded.get(descriptorId);
  if (existing) return existing;
  const json = (await Bun.file(path).json()) as Record<string, unknown>;
  const prefix = path.slice(0, path.lastIndexOf('/') + 1);
  const buffers = json.buffers as { uri?: string }[] | undefined;
  for (const buffer of buffers ?? []) {
    if (!buffer.uri) continue;
    const bytes = Buffer.from(await Bun.file(prefix + buffer.uri).arrayBuffer());
    buffer.uri = `data:application/octet-stream;base64,${bytes.toString('base64')}`;
  }
  delete json.materials;
  delete json.textures;
  delete json.images;
  const meshes = json.meshes as { primitives?: { material?: number }[] }[] | undefined;
  for (const mesh of meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) delete primitive.material;
  }
  const gltf = await new GLTFLoader().parseAsync(JSON.stringify(json), '');
  const scene = gltf.scene;
  scene.updateMatrixWorld(true);
  const skeletons = analyzeModelSkeletons(scene);
  let skinned = false;
  scene.traverse((object) => {
    if (object instanceof T.SkinnedMesh) skinned = true;
  });
  const descriptor: Descriptor = {
    id: descriptorId,
    revision: 'fixture',
    kind: 'model',
    audience: 'client',
    size: await Bun.file(path).size,
    dependencies: [],
  };
  descriptors.set(descriptorId, descriptor);
  let disposed = false;
  const asset: LoadedModelAsset = {
    ref: reference({ id: descriptorId, revision: descriptor.revision }),
    key: `${descriptorId}@${descriptor.revision}`,
    format: 'gltf',
    template: scene,
    animations: gltf.animations,
    clips: new Map(),
    bounds: modelBounds(scene),
    skeletonCount: skeletons.length,
    skeletons,
    skinned,
    get disposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
    },
  };
  loaded.set(descriptorId, asset);
  return asset;
}

class FixtureSource implements ModelResourceSource {
  describe(ref: { id: string } | string) {
    const id = typeof ref === 'string' ? resolveResourceId(ref) : resolveResourceId(ref.id);
    const descriptor = descriptors.get(id);
    if (!descriptor) throw Error(`Unknown fixture resource ${id}`);
    return descriptor;
  }
  async read(ref: { id: string } | string) {
    const descriptor = this.describe(ref);
    const regions = regionSets.get(descriptor.id);
    return new Blob(regions ? [JSON.stringify(regions)] : []);
  }
}

const loader: ModelLoader = async (_resources, descriptor) => {
  const asset = loaded.get(descriptor.id);
  if (!asset) throw Error(`Model fixture missing ${descriptor.id}`);
  return asset;
};
const cache = new ModelAssetCache(new FixtureSource(), { loader });
afterAll(() => cache.dispose());

async function prepare(rep: ModelRepresentation) {
  for (const locator of [rep.base!, ...rep.parts!.map((part) => part.mesh)]) {
    await loadAsset(locator.replace('engine://models/characters/', ''));
  }
}

async function apply(visual: CharacterVisual, rep: ModelRepresentation) {
  const result = await visual.setRepresentation(rep);
  expect(result.state).toBe('ready');
  const count = rep.parts?.filter((part) => part.visible !== false).length ?? 0;
  for (let i = 0; i < 100 && visual.partCount < count && !visual.partErrors.length; i++) {
    await Promise.resolve();
  }
  expect(visual.partErrors).toEqual([]);
  expect(visual.partCount).toBe(count);
}

interface BaseSnapshot {
  key: string;
  mesh: T.Mesh;
  geometry: T.BufferGeometry;
  index: T.BufferAttribute;
  indices: T.TypedArray;
}

function captureBase(visual: CharacterVisual): BaseSnapshot[] {
  return compositionMeshes(visual.baseInstance!.root).map(({ key, mesh }) => ({
    key,
    mesh,
    geometry: mesh.geometry,
    index: mesh.geometry.index!,
    indices: mesh.geometry.index!.array.slice(),
  }));
}

// Compare the entire surviving index stream, including order and winding.
function expectRegions(
  base: BaseSnapshot[],
  rep: ModelRepresentation,
  ids: string[],
) {
  const hidden = new Map<string, Set<number>>();
  for (const id of ids) {
    const region = regionSets.get(resolveResourceId(rep.regionSet!))!.regions.find((entry) => entry.id === id)!;
    expect(base.some(({ key }) => key === region.mesh)).toBe(true);
    const triangles = hidden.get(region.mesh) ?? new Set<number>();
    for (const range of region.triangles.split(',')) {
      const [first, last = first] = range.split('-').map(Number);
      for (let n = first!; n <= last!; n++) triangles.add(n);
    }
    hidden.set(region.mesh, triangles);
  }
  for (const { key, mesh, geometry, index, indices } of base) {
    expect(mesh.visible).toBe(true);
    const removed = hidden.get(key);
    if (!removed) {
      expect(mesh.geometry).toBe(geometry);
      expect(mesh.geometry.index).toBe(index);
      expect(index.array).toEqual(indices);
      continue;
    }
    const expected = indices.filter((_, i) => !removed.has(Math.floor(i / 3)));
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(indices.length);
    expect(mesh.geometry.index!.array).toEqual(expected);
  }
}

function visibleSkinnedMeshes(root: T.Object3D): T.SkinnedMesh[] {
  const meshes: T.SkinnedMesh[] = [];
  root.traverseVisible((object) => {
    if (object instanceof T.SkinnedMesh) meshes.push(object);
  });
  return meshes;
}

const animationLoader = new GLTFLoader();
const idleBank = await animationLoader.parseAsync(
  await Bun.file('public/content/animations/characters/UAL1_Standard.glb').arrayBuffer(),
  '',
);
const idleClip = idleBank.animations.find((clip) => clip.name === 'Idle_Loop');
if (!idleClip) throw Error('Bundled UAL1 Idle_Loop clip is missing');

for (const [label, rep] of Object.entries({ player, mira, miller, maleRanger })) {
  test(`${label}: partial and complete replacements preserve the animated base skeleton`, async () => {
    await prepare(rep);
    const visual = new CharacterVisual(cache);
    try {
      await apply(visual, { base: rep.base });
      const instance = visual.baseInstance!;
      const base = captureBase(visual);
      const body = rep.parts!.find((part) => part.id === 'body')!;
      const overlays = rep.parts!.filter((part) => part.mode !== 'replace');
      await apply(visual, { ...rep, parts: [body, ...overlays] });
      expectRegions(base, rep, ['torso']);

      await apply(visual, rep);
      expect(visual.baseInstance).toBe(instance);
      const all = ['torso', 'arms', 'legs', 'feet'];
      if (rep === maleRanger) all.push('hands');
      expectRegions(base, rep, all);
      const skeleton = visibleSkinnedMeshes(instance.root)[0]!.skeleton;
      // Parts with shifted bind poses preserve their own boneInverses in a per-part
      // Skeleton view while still sharing the exact live base bone objects.
      expect(countModelSkeletons(visual.root).skeletonInstances).toBeGreaterThanOrEqual(1);
      instance.root.updateMatrixWorld(true);
      const arm = instance.root.getObjectByName('upperarm_l')!;
      const bind = arm.matrixWorld.clone();
      instance.mixer.clipAction(idleClip!).play();
      instance.mixer.setTime(0.4);
      instance.root.updateMatrixWorld(true);
      const delta = arm.matrixWorld.elements.map((value, i) => Math.abs(value - bind.elements[i]!));
      expect(Math.max(...delta)).toBeGreaterThan(0.1);
      const animated = visibleSkinnedMeshes(instance.root);
      expect(animated.length).toBeGreaterThan(rep.parts!.length);
      for (const mesh of animated) {
        expect(mesh.skeleton.bones.length).toBe(skeleton.bones.length);
        for (let i = 0; i < skeleton.bones.length; i++) {
          expect(mesh.skeleton.bones[i]).toBe(skeleton.bones[i]);
        }
      }
      for (const { mesh } of base) expect(instance.root.getObjectById(mesh.id)).toBe(mesh);
      expectRegions(base, rep, all);

      await apply(visual, { ...rep, parts: overlays });
      expect(visual.baseInstance).toBe(instance);
      expect(instance.mixer.time).toBeCloseTo(0.4);
      expectRegions(base, rep, []);
    } finally {
      visual.dispose();
    }
  });
}

test('a large Ranger wardrobe survives save/reopen and shares decoded models across actors', async () => {
  const zone = await decode(Bun.file('public/starter.inkforge'));
  const actor = entity('Ranger');
  // Three selectable colour variants of the same real, skinned outfit.
  actor.representation = {
    ...maleRanger,
    parts: Object.entries({
      'autumn-ranger': '#803522',
      'forest-ranger': '#295323',
      'winter-ranger': '#173981',
    }).flatMap(([outfit, color]) =>
      maleRanger.parts!.map((part): ModelPart => ({
        ...part,
        id: `${outfit}-${part.id}`,
        mode: part.mode ?? 'overlay',
        visible: outfit === 'forest-ranger',
        color,
        opacity: 1,
        roughness: 0.75,
        metalness: 0.15,
        scale: 1.005,
        offset: { x: 0, y: 0.001, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
      })),
    ),
  };
  expect(new TextEncoder().encode(JSON.stringify(actor.representation)).length).toBeGreaterThan(8192);
  zone.entities.push(actor);
  const reopened = await decode(await encode(zone));
  const rep = reopened.entities.find(({ id }) => id === actor.id)!.representation!;
  expect(rep).toEqual(actor.representation);
  await prepare(rep);
  const first = new CharacterVisual(cache);
  const second = new CharacterVisual(cache);
  try {
    await apply(first, { base: rep.base });
    const base = captureBase(first);
    await apply(first, rep);
    expectRegions(base, rep, ['torso', 'arms', 'hands', 'legs', 'feet']);
    const before = cache.stats();
    await apply(second, rep);
    const after = cache.stats();
    expect(after.loads).toBe(before.loads);
    expect(after.cacheHits - before.cacheHits).toBe(1 + maleRanger.parts!.length);
    expect(second.baseInstance!.asset).toBe(first.baseInstance!.asset);
    expect(second.baseInstance!.root).not.toBe(first.baseInstance!.root);
    expect(visibleSkinnedMeshes(second.root).length).toBeGreaterThan(maleRanger.parts!.length);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test('only visible, attached replacements suppress their explicit targets on a shared base', async () => {
  await prepare(player);
  const visual = new CharacterVisual(cache);
  const other = new CharacterVisual(cache);
  try {
    await apply(visual, { base: player.base });
    await apply(other, { base: player.base });
    const instance = visual.baseInstance!;
    const base = captureBase(visual);
    const sibling = captureBase(other);
    const template = compositionMeshes(instance.asset.template);
    const torso = femaleRegions.regions.find(({ id }) => id === 'torso')!;
    const bodyMesh = base.find(({ key }) => key === torso.mesh)!;
    const source = template.find(({ key }) => key === torso.mesh)!.mesh;
    const original = source.geometry;
    const body = player.parts!.find(({ id }) => id === 'body')!;
    const belts = player.parts!.find(({ id }) => id === 'belts')!;
    const update = async (parts: ModelPart[], ids: string[]) => {
      await apply(visual, { ...player, parts });
      expect(visual.baseInstance).toBe(instance);
      expectRegions(base, player, ids);
    };

    // The exact same assets can be overlays, or replace unrelated regions.
    const plain = { id: body.id, mesh: body.mesh };
    await update([plain], []);
    await update([{ ...plain, mode: 'overlay' }], []);
    const mixed: ModelPart = { ...belts, mode: 'replace', replaces: ['arms', 'torso'] };
    await update([body, mixed], ['torso', 'arms']);
    await update([mixed], ['torso', 'arms']);
    await update([body, { ...mixed, visible: false }], ['torso']);
    await update([{ ...body, visible: false }], []);
    await update([{ ...body, replaces: ['legs'] }], ['legs']);

    const patch = { ...torso, triangles: '0-2,5' };
    const patchId = 'vale:shared/test-regions';
    descriptors.set(patchId, {
      id: resolveResourceId(patchId),
      revision: 'fixture',
      kind: 'model-regions',
      audience: 'client',
      size: 1,
      dependencies: [],
    });
    regionSets.set(patchId, { base: player.base!, regions: [patch] });
    const edited = { ...player, regionSet: patchId, parts: [body] };
    await apply(visual, edited);
    expectRegions(base, edited, ['torso']);
    regionSets.set(patchId, { base: player.base!, regions: [{ ...patch, triangles: '1,4-5' }] });
    descriptors.set(patchId, { ...descriptors.get(patchId)!, revision: 'fixture-2' });
    await apply(visual, edited);
    expectRegions(base, edited, ['torso']);

    await apply(visual, { ...player, parts: [body, { ...mixed, replaces: [torso.mesh] }] });
    expect(bodyMesh.mesh.geometry.index!.count).toBe(0);
    expectRegions(base.filter((entry) => entry !== bodyMesh), player, []);
    expectRegions(sibling, player, []);
    expect(source.geometry).toBe(original);
    expect(original.index!.array).toEqual(bodyMesh.indices);
    await update([body], ['torso']);
    await update([], []);
  } finally {
    visual.dispose();
    other.dispose();
  }
});

test('missing and wrong-base region resources fail without applying replacement geometry', async () => {
  await prepare(player);
  await loadAsset(miller.base!.replace('engine://models/characters/', ''));
  const visual = new CharacterVisual(cache);
  try {
    await apply(visual, { base: player.base });
    const missing = await visual.setRepresentation({
      ...player,
      regionSet: 'vale:shared/missing-regions',
    });
    expect(missing.state).toBe('failed');
    expect(missing.error).toMatch(/region|resource/i);
    const wrongBase = await visual.setRepresentation({
      ...player,
      regionSet: 'vale:shared/male-body-regions',
    });
    expect(wrongBase.state).toBe('failed');
    expect(wrongBase.error).toMatch(/base/i);
  } finally {
    visual.dispose();
  }
});
