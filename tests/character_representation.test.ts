import { expect, test } from 'bun:test';
import * as T from 'three';
import { parse } from 'yaml';
import { entity, SceneData } from '../src/engine/scene';
import { decode, encode, type Zone } from '../src/engine/world';
import { parseCatalog, sourceFor } from '../src/engine/gameplay/catalog';
import {
  applyNpcRepresentationDefaults,
  playerRepresentationForZone,
} from '../src/engine/gameplay/appearance';
import {
  resolveEntityRepresentation,
  validateModelRepresentation,
  validateModelRegionSet,
  type ModelRepresentation,
} from '../src/engine/representation';
import { validatePrefab } from '../src/resources/project';
import {
  clearOverridePath,
  recordEntityOverrides,
  resolvePrefabNode,
  validatePrefabEntity,
} from '../src/engine/prefab';
import {
  analyzeModelSkeletons,
  checkSkeletonCompatibility,
  consolidateInstanceSkeletons,
  countModelSkeletons,
  skeletonMatchesSignature,
  skeletonSignature,
  type SkeletonSignature,
} from '../src/render/skeletonAssembly';
import {
  checkModelSkeletonCompatibility,
  createModelInstance,
  ModelAssetCache,
  type LoadedModelAsset,
  type ModelResourceSource,
} from '../src/render/modelCache';
import { assemblePart, CharacterVisual } from '../src/render/characterVisual';
import { TargetOutline } from '../src/render/outline';
import { PlayerAvatarView } from '../src/render/playerVisual';
import { Visuals } from '../src/render/entities';

const IDS = ['Head', 'neck_01', 'thumb_01_l'] as const;

function signature(
  restHead: [number, number, number] = [0, 1, 0],
  restThumb: [number, number, number] = [0.2, 0.4, 0],
  headInverse = 1,
  order: readonly string[] = IDS,
  weighted?: readonly string[],
): SkeletonSignature {
  const names = [...order];
  const parentNames = names.map((name) => (name === 'Head' ? null : name === 'neck_01' ? 'Head' : 'neck_01'));
  const restPositions: Record<string, [number, number, number]> = {
    Head: restHead,
    neck_01: [0, 1.2, 0],
    thumb_01_l: restThumb,
  };
  const boneInverses = names.map((name) => {
    const value = name === 'Head' ? headInverse : name === 'neck_01' ? 2 : 3;
    return Array.from({ length: 16 }, (_, i) => (i === 0 || i === 5 || i === 10 ? 1 : i === 15 ? value : 0));
  });
  return {
    jointNames: names,
    parentNames,
    boneInverses,
    rest: names.map((name) => ({
      position: restPositions[name]!,
      quaternion: [0, 0, 0, 1],
      scale: [1, 1, 1],
    })),
    weightedJoints: weighted,
  };
}

const hatch = { id: 'cargo_hatch-2', mesh: 'mesh:0:1234abcd', triangles: '0-7,10,13-20' };
const hatchCover = {
  id: 'cover',
  mesh: 'engine://models/cover.gltf',
  mode: 'replace' as const,
  replaces: [hatch.id, 'mesh:1:abcdef01'],
};

test('only explicit replacement parts may select authored regions and fingerprinted meshes', () => {
  const base = 'engine://models/carrier.gltf';
  const mesh = hatchCover.mesh;
  const overlay: ModelRepresentation = { base, parts: [{ mesh, mode: 'overlay' }] };
  expect(validateModelRepresentation(overlay)).toEqual(overlay);
  const whole: ModelRepresentation = {
    base,
    parts: [{ mesh, mode: 'replace', replaces: ['mesh:0:abcd0012'] }],
  };
  expect(validateModelRepresentation(whole)).toEqual(whole);
  for (const part of [
    { mesh, replaces: [hatch.id] },
    { mesh, mode: 'overlay', replaces: [hatch.id] },
    { mesh, mode: 'replace' },
    { ...hatchCover, replaces: [] },
    { ...hatchCover, replaces: ['bad id'] },
    { ...hatchCover, replaces: ['mesh:1'] },
    { ...hatchCover, replaces: ['mesh:1:ABCD0123'] },
    { ...hatchCover, mode: 'automatic' },
  ]) {
    expect(() => validateModelRepresentation({ base, regionSet: 'engine://regions/carrier.json', parts: [part] })).toThrow();
  }
  expect(validateModelRepresentation({
    base,
    regionSet: 'engine://regions/carrier.json',
    parts: [{ ...hatchCover, replaces: ['missing'] }],
  })).toBeDefined();
  for (const regions of [
    [hatch, hatch],
    [{ ...hatch, id: 'cargo hatch' }],
    [{ ...hatch, mesh: 'engine://models/carrier.gltf' }],
    ...['', '-1', '5-2', '0-5,5', '3,2', '0,0', '1.5', '2,'].map((triangles) => [{ ...hatch, triangles }]),
  ]) {
    expect(() => validateModelRegionSet({ base, regions })).toThrow();
  }
  expect(() => validateModelRepresentation({ base, regions: [hatch] })).toThrow();
  expect(() => validateModelRepresentation({ base, regionSet: '../escape.json' })).toThrow();
});

test('region resources validate detailed selections independently of named region counts', () => {
  const base = 'engine://models/carrier.gltf';
  const triangles = Array.from({ length: 4000 }, (_, i) => String(i * 2)).join(',');
  const regionSet = { base, regions: [{ ...hatch, triangles }] };
  expect(triangles.length).toBeGreaterThan(8192);
  expect(validateModelRegionSet(regionSet)).toEqual(regionSet);
  for (const invalid of [
    null,
    {},
    { base: '../escape.gltf', regions: [hatch] },
    { base, regions: 'invalid' },
    { base, regions: [hatch], extra: true },
  ]) expect(() => validateModelRegionSet(invalid)).toThrow();
});

test('representation schema validates bounded authored fields and survives entity/prefab serialization', () => {
  const valid: ModelRepresentation = {
    base: 'engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
    regionSet: 'engine://regions/carrier.json',
    parts: [
      {
        ...hatchCover,
        visible: true,
        offset: { y: 0.01 },
        rotation: { y: 15 },
        scale: 1.01,
        color: '#553322',
        opacity: 0.9,
        roughness: 0.7,
      },
    ],
    offset: { y: 0 },
    scale: 1,
  };
  expect(validateModelRepresentation(valid)).toEqual(valid);
  expect(validateModelRepresentation(null)).toBeNull();
  expect(validateModelRepresentation({ base: 'engine://base.gltf' })).toEqual({
    base: 'engine://base.gltf',
  });
  expect(() =>
    validateModelRepresentation({ base: 'engine://base.gltf', bodyMode: 'replace' }),
  ).toThrow(/field/);
  expect(() => validateModelRepresentation({ base: '../escape.gltf' })).toThrow(/Invalid/);
  expect(() => validateModelRepresentation({ base: 'engine://x.gltf?x=1' })).toThrow(/Invalid/);
  expect(() =>
    validateModelRepresentation({
      parts: [{ mesh: 'engine://model.gltf', opacity: 2 }],
    }),
  ).toThrow(/Invalid/);
  expect(() =>
    validateModelRepresentation({
      parts: [
        { id: 'same', mesh: 'engine://a.gltf' },
        { id: 'same', mesh: 'engine://b.gltf' },
      ],
    }),
  ).toThrow(/Duplicate/);
  expect(() => validateModelRepresentation({})).toThrow(/base model is required/);
  expect(() =>
    validateModelRepresentation({ parts: [{ mesh: 'engine://a.gltf' }] }),
  ).toThrow(/base model is required/);
  expect(() =>
    validateModelRepresentation({
      base: 'engine://base.gltf',
      parts: [{ mesh: 'engine://a.gltf' }, { mesh: 'engine://a.gltf' }],
    }),
  ).toThrow(/Duplicate/);
  expect(() =>
    validateModelRepresentation({
      base: 'engine://base.gltf',
      parts: [{ id: 'same', mesh: 'engine://a.gltf' }, { id: 'same', mesh: 'engine://b.gltf' }],
    }),
  ).toThrow(/Duplicate/);
  expect(() =>
    validateModelRepresentation({
      base: valid.base,
      parts: Array.from({ length: 33 }, (_, i) => ({ mesh: `engine://m${i}.gltf` })),
    }),
  ).toThrow(/parts/);
  const regions = Array.from({ length: 129 }, (_, i) => ({ ...hatch, id: `panel-${i}` }));
  expect(() => validateModelRegionSet({ base: valid.base, regions })).toThrow(/regions/);
  expect(() => validateModelRepresentation({
    ...valid,
    parts: [{ ...hatchCover, replaces: regions.map(({ id }) => id) }],
  })).toThrow(/replaces/);
  expect(() => validateModelRepresentation({ base: 'a'.repeat(513) })).toThrow(/reference/);

  const hero = entity('Hero', { x: 2, z: 3 }, 'waypost');
  hero.representation = valid;
  expect(resolveEntityRepresentation(hero)).toEqual(valid);
  hero.representation = null;
  expect(resolveEntityRepresentation(hero)).toBeUndefined();
  const prefab = {
    name: 'Represented',
    nodes: [
      {
        id: 'root',
        name: 'Root',
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        representation: valid,
        scripts: [],
        wires: [],
      },
    ],
  };
  expect(() => validatePrefab(prefab)).not.toThrow();
  expect(() => validatePrefab({ ...prefab, nodes: [{ ...prefab.nodes[0], representation: { scale: 0 } }] })).toThrow(
    /Invalid template node/,
  );
  const instance = { ...entity('Instance'), prefab: 'source', template: 'root', prefabOverrides: [] };
  expect(() => validatePrefabEntity({ assets: {}, prefabs: { source: prefab }, entities: [], library: {} } as never, instance)).not.toThrow();
  expect(hero.id).toBeTruthy();
});

test('prefab representation overrides stay sparse and source base updates still inherit', () => {
  const sourceRoot = {
    id: 'root',
    name: 'Character',
    enabled: true,
    transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
    representation: {
      base: 'engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
      scale: 1,
    },
    scripts: [],
    wires: [],
  };
  const prefab = { name: 'Character', nodes: [sourceRoot] };
  const zone = {
    id: 'zone',
    assets: {},
    prefabs: { source: prefab },
    entities: [],
    library: {},
  } as never;
  const instance = {
    ...entity('Instance', { x: 4, z: 5 }),
    prefab: 'source',
    template: 'root',
    prefabOverrides: [],
  };
  const resolved = resolvePrefabNode(sourceRoot, instance, prefab, undefined);
  const edited = structuredClone(resolved);
  edited.representation = { ...edited.representation!, scale: 1.25 };
  const recorded = recordEntityOverrides(zone, resolved, edited);
  expect(recorded.prefabOverrides).toContainEqual({ path: ['representation', 'scale'], value: 1.25 });
  expect(recorded.prefabOverrides?.some((entry) => entry.path.includes('base'))).toBe(false);
  sourceRoot.representation.base =
    'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf';
  const inherited = resolvePrefabNode(sourceRoot, recorded, prefab, undefined);
  expect(inherited.representation?.base).toContain('Superhero_Female_FullBody');
  expect(inherited.representation?.scale).toBe(1.25);
  const reset = { ...recorded, prefabOverrides: clearOverridePath(recorded.prefabOverrides ?? [], ['representation', 'scale']) };
  expect(resolvePrefabNode(sourceRoot, reset, prefab, undefined).representation?.scale).toBe(1);
});

test('representation references are preserved through zone serialization without copying model bytes', async () => {
  const zone = await decode(Bun.file('public/starter.inkforge'));
  const hero = entity('Hero', { x: 3, z: 4 }, 'waypost');
  hero.representation = {
    base: 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
    regionSet: 'engine://regions/carrier.json',
    parts: [hatchCover, { id: 'hair', mesh: 'engine://models/characters/SuperheroBase/Hair_Buns.gltf' }],
  };
  zone.entities.push(hero);
  zone.prefabs.carrier = {
    name: 'Carrier',
    nodes: [{ ...entity('Carrier'), id: 'root', representation: hero.representation }],
  };
  const restored = await decode(await encode(zone));
  const saved = restored.entities.find((item) => item.name === 'Hero');
  expect(saved?.representation).toEqual(hero.representation);
  expect(restored.prefabs.carrier.nodes[0]?.representation).toEqual(hero.representation);
  expect(Object.keys(restored.assets).some((id) => /Superhero|Hair_Buns/.test(id))).toBe(false);
});

test('skeleton compatibility requires names, hierarchy, bind and rest transforms on used joints', () => {
  const base = signature();
  expect(checkSkeletonCompatibility(base, signature()).compatible).toBe(true);
  expect(checkSkeletonCompatibility(base, signature(undefined, undefined, 1, IDS, ['Head'])).compatible).toBe(true);
  // A part weighted only to Head may carry a different unused thumb rest pose.
  expect(
    checkSkeletonCompatibility(base, signature(undefined, [0.4, 0.5, 0], 1, IDS, ['Head'])).compatible,
  ).toBe(true);
  // If Head itself differs, the part is rejected even though joint count/names match.
  const badHead = checkSkeletonCompatibility(base, signature([0, 1.1, 0], undefined, 1, IDS, ['Head']));
  expect(badHead.compatible).toBe(false);
  expect(badHead.reason).toContain('Head');
  const badInverse = checkSkeletonCompatibility(base, signature(undefined, undefined, 4, IDS, ['Head']));
  expect(badInverse.compatible).toBe(false);
  expect(badInverse.reason).toContain('inverse bind');
  const reordered = signature(undefined, undefined, 1, ['Head', 'thumb_01_l', 'neck_01'], ['Head']);
  const remap = checkSkeletonCompatibility(base, reordered);
  expect(remap.compatible).toBe(true);
  expect(remap.orderMatches).toBe(false);
  expect(remap.remap).toEqual([0, 2, 1]);
  const missing = signature(undefined, undefined, 1, ['Head', 'neck_01', 'other'], ['Head']);
  expect(checkSkeletonCompatibility(base, missing).compatible).toBe(false);
});

function makeSkinnedAsset(
  id: string,
  options: {
    part?: boolean;
    incompatible?: boolean;
    sharedSkeleton?: boolean;
  } = {},
): LoadedModelAsset {
  const root = new T.Group();
  root.name = id;
  const names = options.incompatible ? ['Head', 'neck_01', 'other'] : [...IDS];
  const bones: T.Bone[] = [];
  for (const [index, name] of names.entries()) {
    const bone = new T.Bone();
    bone.name = name;
    const rest: [number, number, number] =
      name === 'Head' ? [0, options.incompatible ? 1.3 : 1, 0] : name === 'neck_01' ? [0, 1.2, 0] : [0.2, 0.4, 0];
    if (index > 0) bones[index - 1]!.add(bone);
    else root.add(bone);
    bone.position.set(rest[0], rest[1], rest[2]);
    bones.push(bone);
  }
  root.updateMatrixWorld(true);
  const inverses = bones.map((bone) => bone.matrixWorld.clone().invert());
  const skeleton = new T.Skeleton(bones, inverses);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const headIndex = names.indexOf('Head');
  const skins = new Uint16Array(3 * 4);
  const weights = new Float32Array(3 * 4);
  for (let i = 0; i < 3; i++) {
    skins[i * 4] = headIndex;
    weights[i * 4] = 1;
  }
  geometry.setAttribute('skinIndex', new T.Uint16BufferAttribute(skins, 4));
  geometry.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
  const material = new T.MeshStandardMaterial({ color: 0xffffff });
  const mesh = new T.SkinnedMesh(geometry, material);
  mesh.name = options.part ? 'PartMesh' : 'BaseMesh';
  mesh.skeleton = skeleton;
  mesh.bind(skeleton, new T.Matrix4());
  root.add(mesh);
  if (options.sharedSkeleton && !options.part) {
    const second = new T.SkinnedMesh(geometry, material);
    second.name = 'BaseMesh2';
    second.skeleton = skeleton;
    second.bind(skeleton, new T.Matrix4());
    root.add(second);
  }
  root.updateMatrixWorld(true);
  const skeletons = [
    {
      ...checkSkeletonCompatibilitySignature(root),
    },
  ];
  let disposed = false;
  return {
    ref: { id: id as `${string}:${string}`, revision: 'r1' },
    key: `${id}@r1`,
    format: 'gltf',
    template: root,
    animations: [],
    clips: new Map(),
    bounds: new T.Box3(),
    skeletonCount: options.sharedSkeleton ? 2 : 1,
    skeletons,
    skinned: true,
    get disposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      geometry.dispose();
      material.dispose();
      root.clear();
    },
  };
}

function checkSkeletonCompatibilitySignature(root: T.Object3D): SkeletonSignature {
  let signature: SkeletonSignature | undefined;
  root.traverse((object) => {
    if (!signature && object instanceof T.SkinnedMesh && object.skeleton) {
      const names = object.skeleton.bones.map((bone) => bone.name);
      signature = {
        jointNames: names,
        parentNames: object.skeleton.bones.map((bone) =>
          bone.parent instanceof T.Bone ? bone.parent.name : null,
        ),
        boneInverses: object.skeleton.boneInverses.map((matrix) => matrix.elements.slice()),
        rest: object.skeleton.bones.map((bone) => ({
          position: [bone.position.x, bone.position.y, bone.position.z],
          quaternion: [bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w],
          scale: [bone.scale.x, bone.scale.y, bone.scale.z],
        })),
        weightedJoints: ['Head'],
      };
    }
  });
  if (!signature) throw Error('missing signature');
  return signature;
}

class FakeModelSource implements ModelResourceSource {
  readonly descriptors = new Map<string, ReturnType<typeof descriptor>>();
  add(id: string) {
    this.descriptors.set(id, descriptor(id));
  }
  describe(ref: { id: string } | string) {
    const id = typeof ref === 'string' ? ref : ref.id;
    const value = this.descriptors.get(id);
    if (!value) throw Error('Unavailable resource ' + id);
    return value;
  }
  async read(ref: { id: string } | string) {
    this.describe(ref);
    return new Blob([new Uint8Array([1])]);
  }
}

function descriptor(id: string) {
  return {
    id: id as `${string}:${string}`,
    revision: 'r1',
    sha256: '0'.repeat(64),
    kind: 'model' as const,
    audience: 'client' as const,
    size: 1,
    dependencies: [] as const,
  };
}

function makeCache(assets: Map<string, LoadedModelAsset>, source: FakeModelSource) {
  return new ModelAssetCache(source, {
    loader: async (_resources, desc) => {
      const asset = assets.get(desc.id);
      if (!asset) throw Error('Missing model ' + desc.id);
      return asset;
    },
  });
}

test('CharacterVisual assembles compatible parts, rejects incompatible parts, replaces parts without replacing base pose', async () => {
  const source = new FakeModelSource();
  const baseId = 'engine:models/base.gltf';
  const partId = 'engine:models/hair.gltf';
  const badId = 'engine:models/bad.gltf';
  for (const id of [baseId, partId, badId]) source.add(id);
  const baseAsset = makeSkinnedAsset(baseId, { sharedSkeleton: true });
  const partAsset = makeSkinnedAsset(partId, { part: true });
  const badAsset = makeSkinnedAsset(badId, { part: true, incompatible: true });
  const cache = makeCache(
    new Map([
      [baseId, baseAsset],
      [partId, partAsset],
      [badId, badAsset],
    ]),
    source,
  );
  const errors: string[] = [];
  const visual = new CharacterVisual(cache, (message) => errors.push(message));
  const ready = await visual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'hair', mesh: 'engine://models/hair.gltf', color: '#553322' }],
  });
  for (let i = 0; i < 20 && visual.partCount < 1; i++) await new Promise((r) => setTimeout(r, 0));
  expect(ready.state).toBe('ready');
  expect(visual.partCount).toBe(1);
  expect(visual.baseInstance?.skeletonCount).toBe(1);
  expect(countModelSkeletons(visual.root).skeletonInstances).toBe(1);
  const baseInstance = visual.baseInstance!;
  baseInstance.mixer.setTime(0.75);
  const poseTime = baseInstance.mixer.time;

  // Replace with an incompatible part: base stays and part failure is isolated.
  await visual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'bad', mesh: 'engine://models/bad.gltf' }],
  });
  expect(visual.baseInstance).toBe(baseInstance);
  expect(visual.baseInstance?.mixer.time).toBe(poseTime);
  for (let i = 0; i < 20 && visual.partErrors.length < 1; i++) await new Promise((r) => setTimeout(r, 0));
  expect(visual.partErrors.some((message) => /incompatible|weighted joint|hierarchy|joint/i.test(message))).toBe(true);
  expect(visual.partCount).toBe(0);
  expect(errors.length).toBeGreaterThan(0);

  // A removed part does not dispose the shared base instance.
  await visual.setRepresentation({ base: 'engine://models/base.gltf', parts: [] });
  expect(visual.baseInstance).toBe(baseInstance);
  expect(visual.partCount).toBe(0);
  visual.dispose();
  cache.dispose();
  expect(baseAsset.disposed).toBe(true);
  expect(partAsset.disposed).toBe(true);
});

test('CharacterVisual preserves base across asynchronous part replacement and cancels stale part loads', async () => {
  const source = new FakeModelSource();
  const baseId = 'engine:models/base.gltf';
  const partId = 'engine:models/part.gltf';
  const otherId = 'engine:models/other.gltf';
  for (const id of [baseId, partId, otherId]) source.add(id);
  const baseAsset = makeSkinnedAsset(baseId);
  const partAsset = makeSkinnedAsset(partId, { part: true });
  const otherAsset = makeSkinnedAsset(otherId, { part: true });
  let partCalls = 0;
  let resolvePart!: (asset: LoadedModelAsset) => void;
  const cache = new ModelAssetCache(source, {
    loader: async (_resources, desc) => {
      if (desc.id === baseId) return baseAsset;
      if (desc.id === partId) {
        partCalls++;
        return await new Promise<LoadedModelAsset>((resolve) => {
          resolvePart = resolve;
        });
      }
      return otherAsset;
    },
  });
  const visual = new CharacterVisual(cache);
  await visual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'slow', mesh: 'engine://models/part.gltf' }],
  });
  const base = visual.baseInstance!;
  // Replace slow part before its load resolves.
  await visual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'other', mesh: 'engine://models/other.gltf' }],
  });
  expect(visual.baseInstance).toBe(base);
  resolvePart(partAsset);
  for (let i = 0; i < 20 && visual.partCount < 1; i++) await new Promise((r) => setTimeout(r, 0));
  expect(visual.partCount).toBe(1);
  expect(partCalls).toBe(1);
  // Remaining part is the replacement, not the stale request.
  visual.dispose();
  cache.dispose();
});

test('assembled skeleton ownership is independent per character and duplicate instance skeletons consolidate', () => {
  const asset = makeSkinnedAsset('engine:models/base.gltf', { sharedSkeleton: true });
  const source = new FakeModelSource();
  source.add('engine:models/base.gltf');
  const cache = makeCache(new Map([['engine:models/base.gltf', asset]]), source);
  const visualA = new CharacterVisual(cache);
  const visualB = new CharacterVisual(cache);
  return Promise.all([
    visualA.setRepresentation({ base: 'engine://models/base.gltf' }),
    visualB.setRepresentation({ base: 'engine://models/base.gltf' }),
  ]).then(() => {
    const a = visualA.baseInstance!;
    const b = visualB.baseInstance!;
    expect(a).not.toBe(b);
    expect(a.skeletonCount).toBe(1);
    expect(b.skeletonCount).toBe(1);
    const bonesA = new Set<T.Bone>();
    a.root.traverse((o) => {
      if (o instanceof T.Bone) bonesA.add(o);
    });
    let shared = 0;
    b.root.traverse((o) => {
      if (o instanceof T.Bone && bonesA.has(o)) shared++;
    });
    expect(shared).toBe(0);
    visualA.dispose();
    visualB.dispose();
    expect(a.root.parent).toBeNull();
    expect(b.root.parent).toBeNull();
    cache.dispose();
  });
});

test('shared skeleton consolidation only merges compatible bone sets and preserves independent skeletons', () => {
  const root = new T.Group();
  const bone = new T.Bone();
  bone.name = 'Head';
  root.add(bone);
  const skeleton = new T.Skeleton([bone]);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const material = new T.MeshStandardMaterial();
  const first = new T.SkinnedMesh(geometry, material);
  first.skeleton = skeleton;
  first.bind(skeleton, new T.Matrix4());
  const second = new T.SkinnedMesh(geometry, material);
  second.skeleton = skeleton.clone();
  second.bind(second.skeleton, new T.Matrix4());
  root.add(first, second);
  expect(consolidateInstanceSkeletons(root)).toBe(1);
  expect(first.skeleton).toBe(second.skeleton);
  const otherRoot = new T.Group();
  const otherBone = new T.Bone();
  otherBone.name = 'Head';
  otherRoot.add(otherBone);
  const otherSkeleton = new T.Skeleton([otherBone]);
  const third = new T.SkinnedMesh(geometry.clone(), material);
  third.skeleton = otherSkeleton;
  third.bind(otherSkeleton, new T.Matrix4());
  root.add(third);
  expect(consolidateInstanceSkeletons(root)).toBe(2);
});

test('NPC archetype representation defaults apply only without authored visual overrides', () => {
  const catalog = parseCatalog(`player:
  representation:
    base: engine://models/base.gltf
npcs:
  guard:
    representation:
      base: engine://models/guard.gltf
      parts:
        - mesh: engine://models/visor.gltf
          mode: replace
          replaces: ['mesh:2:abcdef12']
`);
  const zone = {
    id: 'zone',
    rpg: `player:
  representation:
    base: engine://models/base.gltf
npcs:
  guard:
    representation:
      base: engine://models/guard.gltf
      parts:
        - mesh: engine://models/hair.gltf
`,
    entities: [
      { id: 'empty', name: 'Empty', enabled: true, npc: 'guard', transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 }, scripts: [], wires: [] },
      { id: 'overridden', name: 'Over', enabled: true, npc: 'guard', representation: null, transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 }, scripts: [], wires: [] },
      { id: 'meshed', name: 'Meshed', enabled: true, npc: 'guard', mesh: 'waypost', transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 }, scripts: [], wires: [] },
    ],
    assets: {},
  };
  applyNpcRepresentationDefaults(zone as never, catalog);
  expect(zone.entities[0]!.representation).toMatchObject({
    base: 'engine://models/guard.gltf',
    parts: [{ mode: 'replace', replaces: ['mesh:2:abcdef12'] }],
  });
  expect(zone.entities[1]!.representation).toBeNull();
  expect(zone.entities[2]!.representation).toBeUndefined();
});

test('sample player/NPC representations parse and resolve through zone and shared-library RPG data', async () => {
  const zone = await decode(Bun.file('public/starter.inkforge'));
  expect(zone.entities.find((entityItem) => entityItem.name === 'Warden Mira')?.mesh).toBeUndefined();
  expect(zone.entities.some((entityItem) => entityItem.name === 'Vale Forager')).toBe(true);
  const source = await Bun.file('public/packs/vale/library.yaml').text();
  const rpg = parse(source).rpg as string;
  const lib = parseCatalog(rpg);
  expect(lib.player.representation?.base).toBe(
    'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
  );
  expect(lib.npcs.warden_mira?.representation?.parts?.map((p) => p.mesh)).toContain(
    'engine://models/characters/SuperheroBase/Hair_Long.gltf',
  );
  expect(lib.player.representation?.parts?.map((p) => p.mesh)).toContain(
    'engine://models/characters/Clothing/Modular_Parts/Female_Ranger_Body.gltf',
  );
  expect(lib.npcs.warden_mira?.representation?.parts?.map((p) => p.mesh)).toContain(
    'engine://models/characters/Clothing/Modular_Parts/Female_Ranger_Head_Hood.gltf',
  );
  expect(lib.player.representation?.rotation?.y).toBe(180);
  expect(lib.player.representation?.regionSet).toBe('vale:shared/female-body-regions');
  expect(lib.npcs.warden_mira?.representation?.regionSet).toBe('vale:shared/female-body-regions');
  expect(lib.npcs.old_miller?.representation?.regionSet).toBe('vale:shared/male-body-regions');
  for (const representation of [
    lib.player.representation,
    lib.npcs.warden_mira?.representation,
    lib.npcs.old_miller?.representation,
  ]) {
    expect(representation?.animationProfile).toBe('vale:shared/character-ual');
    expect(representation?.parts?.find(({ id }) => id === 'body')).toMatchObject({
      mode: 'replace',
      replaces: ['torso'],
    });
  }
  expect(lib.npcs.old_miller?.representation?.base).toContain('Superhero_Male_FullBody');
  expect(lib.npcs.old_miller?.representation?.parts?.map((p) => p.mesh)).toContain(
    'engine://models/characters/Clothing/Modular_Parts/Male_Peasant_Body.gltf',
  );
  zone.rpg = rpg;
  expect(playerRepresentationForZone(zone)).toEqual(lib.player.representation ?? null);
  expect(sourceFor(zone).length).toBeGreaterThan(100);
});

test('PlayerAvatarView shares the character visual path and preserves procedural fallback on failure', async () => {
  const source = new FakeModelSource();
  source.add('engine:models/base.gltf');
  const asset = makeSkinnedAsset('engine:models/base.gltf');
  const cache = new ModelAssetCache(source, {
    loader: async (_resources, desc) => {
      if (desc.id !== 'engine:models/base.gltf') throw Error('missing');
      return asset;
    },
  });
  const fallback = new T.Group();
  fallback.add(new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial()));
  const view = new PlayerAvatarView(cache, fallback);
  expect(view.fallback.visible).toBe(true);
  expect(view.modelState?.state).toBe('fallback');
  view.setRepresentation({ base: 'engine://models/base.gltf' });
  for (let i = 0; i < 20 && view.modelState?.state !== 'ready'; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(view.fallback.visible).toBe(false);
  expect(view.modelState).toMatchObject({ state: 'ready', format: 'gltf' });
  view.setRepresentation({ base: 'engine://models/missing.gltf' });
  for (let i = 0; i < 20 && !view.fallback.visible; i++) await new Promise((r) => setTimeout(r, 0));
  expect(view.fallback.visible).toBe(true);
  expect(view.modelState?.state).toBe('failed');
  view.setRepresentation({ base: '' } as never);
  for (let i = 0; i < 20 && (!view.fallback.visible || view.modelState?.state !== 'failed'); i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(view.fallback.visible).toBe(true);
  expect(view.modelState?.state).toBe('failed');
  view.setRepresentation({} as never);
  for (let i = 0; i < 20 && (!view.fallback.visible || view.modelState?.state !== 'failed'); i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(view.fallback.visible).toBe(true);
  view.setRepresentation(null);
  expect(view.fallback.visible).toBe(true);
  expect(view.modelState?.state).toBe('fallback');
  view.dispose();
  cache.dispose();
  expect(asset.disposed).toBe(true);
});

test('skeleton signatures remain immutable under animation and instance inverse binds are isolated', () => {
  const asset = makeSkinnedAsset('engine:models/base.gltf');
  const mesh = asset.template.getObjectByName('BaseMesh') as T.SkinnedMesh;
  const before = skeletonSignature(mesh.skeleton);
  mesh.skeleton.bones[0]!.position.set(9, 8, 7);
  mesh.skeleton.bones[0]!.quaternion.setFromEuler(new T.Euler(0.4, 0.5, 0.6));
  const after = skeletonSignature(mesh.skeleton);
  expect(after).toEqual(before);
  expect(after.rest[0]!.position).toEqual(before.rest[0]!.position);

  const first = createModelInstance(asset);
  const second = createModelInstance(asset);
  const firstMesh = first.root.getObjectByName('BaseMesh') as T.SkinnedMesh;
  const secondMesh = second.root.getObjectByName('BaseMesh') as T.SkinnedMesh;
  expect(firstMesh.skeleton.boneInverses[0]).not.toBe(mesh.skeleton.boneInverses[0]);
  expect(secondMesh.skeleton.boneInverses[0]).not.toBe(firstMesh.skeleton.boneInverses[0]);
  const original = mesh.skeleton.boneInverses[0]!.elements.slice();
  firstMesh.skeleton.boneInverses[0]!.elements[12] = 1234;
  expect(mesh.skeleton.boneInverses[0]!.elements[12]).toBe(original[12]);
  expect(secondMesh.skeleton.boneInverses[0]!.elements[12]).toBe(original[12]);
  first.dispose();
  second.dispose();
  asset.dispose();
});

function makeSkeletonChain(
  names: readonly string[],
  weightedName: string,
): { root: T.Group; skeleton: T.Skeleton; mesh: T.SkinnedMesh; geometries: T.BufferGeometry[]; materials: T.Material[] } {
  const root = new T.Group();
  const bones: T.Bone[] = [];
  for (const [index, name] of names.entries()) {
    const bone = new T.Bone();
    bone.name = name;
    const rest: [number, number, number] =
      name === 'Head'
        ? [0, 1, 0]
        : name === 'neck_01'
          ? [0, 1.2, 0]
          : name === 'thumb_01_l'
            ? [0.2, 0.4, 0]
            : index === 0
              ? [0, 0, 0]
              : [0.2, 0.3, 0];
    bone.position.set(rest[0], rest[1], rest[2]);
    if (index > 0) bones[index - 1]!.add(bone);
    else root.add(bone);
    bones.push(bone);
  }
  root.updateMatrixWorld(true);
  const inverses = bones.map((bone) => bone.matrixWorld.clone().invert());
  const skeleton = new T.Skeleton(bones, inverses);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const index = names.indexOf(weightedName);
  const skins = new Uint16Array(12);
  const weights = new Float32Array(12);
  for (let vertex = 0; vertex < 3; vertex++) {
    skins[vertex * 4] = Math.max(0, index);
    weights[vertex * 4] = 1;
  }
  geometry.setAttribute('skinIndex', new T.Uint16BufferAttribute(skins, 4));
  geometry.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
  const material = new T.MeshStandardMaterial({ color: 0xffffff });
  const mesh = new T.SkinnedMesh(geometry, material);
  mesh.name = `mesh:${names[0]}`;
  mesh.skeleton = skeleton;
  mesh.bind(skeleton, new T.Matrix4());
  root.add(mesh);
  root.updateMatrixWorld(true);
  return { root, skeleton, mesh, geometries: [geometry], materials: [material] };
}

function makeTwoSkeletonBase(id: string): LoadedModelAsset {
  const root = new T.Group();
  const first = makeSkeletonChain(['ArmA', 'ArmB'], 'ArmA');
  const second = makeSkeletonChain(IDS, 'Head');
  root.add(first.root, second.root);
  root.updateMatrixWorld(true);
  const skeletons = analyzeModelSkeletons(root);
  let disposed = false;
  return {
    ref: { id: id as `${string}:${string}`, revision: 'r1' },
    key: `${id}@r1`,
    format: 'gltf',
    template: root,
    animations: [],
    clips: new Map(),
    bounds: new T.Box3(),
    skeletonCount: 2,
    skeletons,
    skinned: true,
    get disposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const geometry of [...first.geometries, ...second.geometries]) geometry.dispose();
      for (const material of [...first.materials, ...second.materials]) material.dispose();
      root.clear();
    },
  };
}

test('compatibility returns the actual matched base skeleton and rejects multi-skeleton parts', () => {
  const base = makeTwoSkeletonBase('engine:models/multi-base.gltf');
  const part = makeSkinnedAsset('engine:models/part.gltf', { part: true });
  const compatibility = checkModelSkeletonCompatibility(base, part);
  expect(compatibility.compatible).toBe(true);
  expect(compatibility.baseSkeletonIndex).toBe(1);
  expect(compatibility.partSkeletonIndex).toBe(0);
  const multiPart = checkModelSkeletonCompatibility(base, base);
  expect(multiPart.compatible).toBe(false);
  expect(multiPart.reason).toMatch(/multiple|skeletons|require/i);
  base.dispose();
});

test('assembled parts bind the matched base skeleton and apply per-part transforms', async () => {
  const baseId = 'engine:models/multi-base.gltf';
  const partId = 'engine:models/part.gltf';
  const source = new FakeModelSource();
  source.add(baseId);
  source.add(partId);
  const baseAsset = makeTwoSkeletonBase(baseId);
  const partAsset = makeSkinnedAsset(partId, { part: true });
  const cache = makeCache(new Map([
    [baseId, baseAsset],
    [partId, partAsset],
  ]), source);
  const visual = new CharacterVisual(cache);
  await visual.setRepresentation({
    base: 'engine://models/multi-base.gltf',
    parts: [{
      id: 'hair',
      mesh: 'engine://models/part.gltf',
      offset: { x: 0.5, y: 1, z: -0.25 },
      rotation: { y: 90 },
      scale: 2,
    }],
  });
  for (let i = 0; i < 20 && visual.partCount < 1; i++) await new Promise((r) => setTimeout(r, 0));
  expect(visual.partCount).toBe(1);
  const baseRoot = visual.baseInstance!.root;
  const baseSkeletons = new Set<T.Skeleton>();
  baseRoot.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) baseSkeletons.add(object.skeleton);
  });
  expect(baseSkeletons.size).toBe(2);
  const matched = [...baseSkeletons].find((skeleton) =>
    skeletonMatchesSignature(skeleton, baseAsset.skeletons[1]!),
  );
  expect(matched).toBeDefined();
  let partRoot: T.Object3D | undefined;
  let partMesh: T.SkinnedMesh | undefined;
  visual.root.traverse((object) => {
    if (object.name === 'part:hair') partRoot = object;
    if (object instanceof T.SkinnedMesh && object.name === 'PartMesh') partMesh = object;
  });
  expect(partRoot).toBeDefined();
  expect(partMesh!).toBeDefined();
  expect(partMesh!.skeleton).toBe(matched!);
  expect(partRoot!.position.toArray()).toEqual([0.5, 1, -0.25]);
  expect(partRoot!.rotation.y).toBeCloseTo(Math.PI / 2);
  expect(partRoot!.scale.x).toBe(2);
  expect(partMesh!.position.toArray()).toEqual([0, 0, 0]);
  const material = partMesh!.material as T.MeshStandardMaterial;
  const shader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: '#include <skinning_vertex>\n#include <skinnormal_vertex>',
  };
  material.onBeforeCompile(shader as never, {} as never);
  expect(shader.uniforms.inkforgePartTransform?.value).toBeInstanceOf(T.Matrix4);
  expect((shader.uniforms.inkforgePartTransform!.value as T.Matrix4).elements[0]).toBeCloseTo(
    Math.cos(Math.PI / 2) * 2,
  );
  expect(shader.vertexShader).toContain('inkforgePartTransform');
  const outline = new TargetOutline();
  outline.update('assembled', visual.root);
  const partProxy = outline.root.children.find((child) => child.name === 'outline:PartMesh');
  expect(partProxy).toBeDefined();
  expect(
    ((partProxy as T.Mesh).material as T.MeshBasicMaterial).customProgramCacheKey(),
  ).toBe('inkforge-target-outline-part-v1');
  outline.dispose();
  visual.dispose();
  cache.dispose();
});

test('assembled parts with shifted bind poses share base bones and preserve part boneInverses', () => {
  const baseAsset = makeSkinnedAsset('engine:models/base-shift.gltf');
  const partAsset = makeSkinnedAsset('engine:models/part-shift.gltf', { part: true });

  let baseSkeleton: T.Skeleton | undefined;
  baseAsset.template.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) baseSkeleton = object.skeleton;
  });
  expect(baseSkeleton).toBeDefined();

  // Shift the part's Head bone by 7 cm to simulate clothing authored in a different bind pose.
  const headIndex = baseSkeleton!.bones.findIndex((bone) => bone.name === 'Head');
  expect(headIndex).toBeGreaterThanOrEqual(0);
  let partSourceSkeleton: T.Skeleton | undefined;
  let partSourceMesh: T.SkinnedMesh | undefined;
  partAsset.template.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) {
      partSourceMesh = object;
      partSourceSkeleton = object.skeleton;
    }
  });
  expect(partSourceMesh).toBeDefined();
  expect(partSourceSkeleton).toBeDefined();
  const shift = 0.07;
  partSourceSkeleton!.bones[headIndex]!.position.x += shift;
  partAsset.template.updateMatrixWorld(true);
  const partInverses = partSourceSkeleton!.bones.map((bone) => bone.matrixWorld.clone().invert());
  const shiftedSkeleton = new T.Skeleton(partSourceSkeleton!.bones, partInverses);
  partSourceMesh!.skeleton = shiftedSkeleton;
  partSourceMesh!.bind(shiftedSkeleton, new T.Matrix4());
  (partAsset as { skeletons: LoadedModelAsset['skeletons'] }).skeletons = [
    checkSkeletonCompatibilitySignature(partAsset.template),
  ];

  // Record a vertex authored at the part's shifted Head bone rest position.
  const partHeadRestPos = new T.Vector3().setFromMatrixPosition(
    partSourceSkeleton!.bones[headIndex]!.matrixWorld,
  );
  const baseHeadRestPos = new T.Vector3().setFromMatrixPosition(
    baseSkeleton!.bones[headIndex]!.matrixWorld,
  );
  expect(partHeadRestPos.distanceTo(baseHeadRestPos)).toBeCloseTo(shift, 5);

  const attachment = assemblePart(baseAsset, baseAsset.template, partAsset, {
    id: 'gloves',
    mesh: 'engine://models/part-shift.gltf',
  });
  const attachedMesh = attachment.meshes[0]!;
  expect(attachedMesh.skeleton).not.toBe(baseSkeleton!);
  expect(attachedMesh.skeleton.bones.length).toBe(baseSkeleton!.bones.length);
  for (let i = 0; i < baseSkeleton!.bones.length; i++) {
    expect(attachedMesh.skeleton.bones[i]).toBe(baseSkeleton!.bones[i]);
  }
  expect(attachedMesh.skeleton.boneInverses[headIndex]!.elements[12]).toBeCloseTo(
    partInverses[headIndex]!.elements[12]!,
    5,
  );
  expect(attachedMesh.skeleton.boneInverses[headIndex]!.elements[12]).not.toBeCloseTo(
    baseSkeleton!.boneInverses[headIndex]!.elements[12]!,
    3,
  );

  // Skinning a vertex authored in part rest space lands on the live base bone position.
  const baseHeadBone = baseSkeleton!.bones[headIndex]!;
  const skinnedWithPartInv = partHeadRestPos
    .clone()
    .applyMatrix4(attachedMesh.skeleton.boneInverses[headIndex]!)
    .applyMatrix4(baseHeadBone.matrixWorld);
  const skinnedWithBaseInv = partHeadRestPos
    .clone()
    .applyMatrix4(baseSkeleton!.boneInverses[headIndex]!)
    .applyMatrix4(baseHeadBone.matrixWorld);
  expect(skinnedWithPartInv.distanceTo(baseHeadRestPos)).toBeCloseTo(0, 5);
  expect(skinnedWithBaseInv.distanceTo(baseHeadRestPos)).toBeCloseTo(shift, 5);

  // Disposing the attachment disposes only the temporary part skeleton, not baseSkeleton.
  let baseDisposed = 0;
  let partDisposed = 0;
  const origBaseDispose = baseSkeleton!.dispose.bind(baseSkeleton!);
  const origPartDispose = attachedMesh.skeleton.dispose.bind(attachedMesh.skeleton);
  baseSkeleton!.dispose = () => {
    baseDisposed++;
    origBaseDispose();
  };
  attachedMesh.skeleton.dispose = () => {
    partDisposed++;
    origPartDispose();
  };
  attachment.dispose();
  expect(partDisposed).toBe(1);
  expect(baseDisposed).toBe(0);

  partAsset.dispose();
  baseAsset.dispose();
});

test('part diagnostics clear on replacement/removal and assembly failures release cloned resources', async () => {
  const baseId = 'engine:models/base.gltf';
  const badId = 'engine:models/bad.gltf';
  const goodId = 'engine:models/good.gltf';
  const source = new FakeModelSource();
  for (const id of [baseId, badId, goodId]) source.add(id);
  const baseAsset = makeSkinnedAsset(baseId, { sharedSkeleton: true });
  const badAsset = makeSkinnedAsset(badId, { part: true, incompatible: true });
  const goodAsset = makeSkinnedAsset(goodId, { part: true });
  const cache = makeCache(new Map([
    [baseId, baseAsset],
    [badId, badAsset],
    [goodId, goodAsset],
  ]), source);
  const visual = new CharacterVisual(cache);
  await visual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'hair', mesh: 'engine://models/bad.gltf' }],
  });
  for (let i = 0; i < 20 && visual.partErrors.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
  expect(visual.partErrors.length).toBe(1);
  await visual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'hair', mesh: 'engine://models/good.gltf' }],
  });
  for (let i = 0; i < 20 && visual.partCount < 1; i++) await new Promise((r) => setTimeout(r, 0));
  expect(visual.partCount).toBe(1);
  expect(visual.partErrors).toEqual([]);
  await visual.setRepresentation({ base: 'engine://models/base.gltf', parts: [] });
  expect(visual.partCount).toBe(0);
  expect(visual.partErrors).toEqual([]);

  // A malformed part clones materials before discovering there are no skinned
  // meshes; the exceptional path must dispose them and keep the base healthy.
  const disposable = new T.MeshStandardMaterial();
  let disposed = 0;
  disposable.addEventListener('dispose', () => disposed++);
  const emptyPartRoot = new T.Group();
  emptyPartRoot.add(new T.Mesh(new T.BufferGeometry(), disposable));
  const emptyPart: LoadedModelAsset = {
    ...goodAsset,
    template: emptyPartRoot,
    dispose() {},
  };
  const emptyCache = makeCache(new Map([[baseId, baseAsset], [badId, emptyPart]]), source);
  const emptyVisual = new CharacterVisual(emptyCache);
  await emptyVisual.setRepresentation({
    base: 'engine://models/base.gltf',
    parts: [{ id: 'empty', mesh: 'engine://models/bad.gltf' }],
  });
  for (let i = 0; i < 20 && emptyVisual.partErrors.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
  expect(emptyVisual.baseInstance?.disposed).toBe(false);
  expect(emptyVisual.partErrors.join(' ')).toMatch(/no skinned|incompatible|mismatch/i);
  emptyVisual.dispose();
  emptyCache.dispose();
  visual.dispose();
  cache.dispose();
});

test('target outline mirrors nested transforms, shares live skeletons and rebuilds for visual changes', () => {
  const sourceRoot = new T.Group();
  const nested = new T.Group();
  nested.position.set(1, 2, 3);
  nested.rotation.y = 0.35;
  sourceRoot.add(nested);
  const bone = new T.Bone();
  bone.position.set(0, 1, 0);
  nested.add(bone);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const material = new T.MeshStandardMaterial();
  const skeleton = new T.Skeleton([bone]);
  const mesh = new T.SkinnedMesh(geometry, material);
  mesh.skeleton = skeleton;
  mesh.bind(skeleton, new T.Matrix4());
  nested.add(mesh);
  sourceRoot.updateMatrixWorld(true);

  const outline = new TargetOutline();
  const sceneRoot = new T.Group();
  sceneRoot.add(sourceRoot, outline.root);
  sceneRoot.updateMatrixWorld(true);
  outline.update('v1', sourceRoot);
  expect(outline.root.visible).toBe(true);
  const proxy = outline.root.children.find((child) => child instanceof T.SkinnedMesh) as T.SkinnedMesh;
  expect(proxy).toBeDefined();
  expect(proxy.geometry).toBe(geometry);
  expect(proxy.skeleton).toBe(skeleton);
  expect(proxy.matrixWorld.elements[12]).toBeCloseTo(mesh.matrixWorld.elements[12]);
  expect(proxy.matrixWorld.elements[13]).toBeCloseTo(mesh.matrixWorld.elements[13]);
  expect(proxy.matrixWorld.elements[14]).toBeCloseTo(mesh.matrixWorld.elements[14]);

  nested.position.x += 2;
  sourceRoot.updateMatrixWorld(true);
  outline.update('v1', sourceRoot);
  expect((outline.root.children[0] as T.Mesh).matrixWorld.elements[12]).toBeCloseTo(
    mesh.matrixWorld.elements[12],
  );

  nested.remove(mesh);
  const replacementGeometry = new T.BufferGeometry();
  replacementGeometry.setAttribute(
    'position',
    new T.Float32BufferAttribute([0, 0, 0, 2, 0, 0, 0, 2, 0], 3),
  );
  nested.add(new T.Mesh(replacementGeometry, material));
  sourceRoot.updateMatrixWorld(true);
  outline.update('v2', sourceRoot);
  expect(outline.root.children).toHaveLength(1);
  expect((outline.root.children[0] as T.Mesh).geometry).toBe(replacementGeometry);
  expect('skeleton' in (outline.root.children[0] as object)).toBe(false);
  outline.hide();
  expect(outline.root.visible).toBe(false);
  outline.dispose();
  geometry.dispose();
  replacementGeometry.dispose();
  material.dispose();
});

test('Visuals supports local simple representations, changing model keys and conservative bounds', async () => {
  const source = new FakeModelSource();
  const modelId = 'engine:models/base.gltf';
  source.add(modelId);
  const asset = makeSkinnedAsset(modelId);
  const cache = makeCache(new Map([[modelId, asset]]), source);
  const zone = {
    assets: {
      waypost: { kind: 'mock', source: 'local' },
    },
    library: { surfaces: [], images: {} },
  } as unknown as Zone;
  const visuals = new Visuals(zone, {} as never, () => {}, new Map([
    ['mock', () => {
      const group = new T.Group();
      const meshGeometry = new T.BufferGeometry();
      meshGeometry.setAttribute(
        'position',
        new T.Float32BufferAttribute([-0.5, 0, -0.5, 0.5, 0, -0.5, 0, 1, 0.5], 3),
      );
      group.add(new T.Mesh(meshGeometry, new T.MeshStandardMaterial()));
      return group;
    }],
  ]), cache);

  const local = entity('Local', { x: 2, y: 0, z: 3 });
  local.representation = { base: 'waypost' };
  const localGraph = new SceneData([local]);
  visuals.sync(localGraph, 0);
  expect(visuals.modelState(local.id)).toBeUndefined();
  expect(visuals.objectFor(local.id)).toBeDefined();
  expect(visuals.boundsFor(local.id)).toBeDefined();

  const resource = entity('Resource', { x: 5, y: 0, z: 6 });
  resource.representation = { base: 'engine://models/base.gltf' };
  const resourceGraph = new SceneData([resource]);
  visuals.sync(resourceGraph, 0.01);
  expect(visuals.modelState(resource.id)?.state).toBe('loading');
  const loadingKey = visuals.visualKey(resource.id);
  for (let i = 0; i < 20 && visuals.modelState(resource.id)?.state !== 'ready'; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(visuals.modelState(resource.id)?.state).toBe('ready');
  expect(visuals.visualKey(resource.id)).not.toBe(loadingKey);
  const bounds = visuals.boundsFor(resource.id);
  expect(bounds).toBeDefined();
  expect(bounds!.min.x).toBeLessThanOrEqual(5);
  expect(bounds!.max.x).toBeGreaterThanOrEqual(5);
  const ray = new T.Raycaster(new T.Vector3(5.2, 0.4, 10), new T.Vector3(0, 0, -1));
  expect(visuals.pick(ray)).toBe(resource.id);
  visuals.dispose();
  cache.dispose();
  asset.dispose();
});

test('repeated shared modular instances release skeletons, material clones and leases', async () => {
  const source = new FakeModelSource();
  const base = 'engine:models/base.gltf';
  const mesh = 'engine:models/hair.gltf';
  source.add(base);
  source.add(mesh);
  const cache = makeCache(new Map([
    [base, makeSkinnedAsset(base, { sharedSkeleton: true })],
    [mesh, makeSkinnedAsset(mesh, { part: true })],
  ]), source);
  let skeletons = 0, disposedSkeletons = 0, materials = 0, disposedMaterials = 0;
  const times: number[] = [];
  for (let i = 0; i < 100; i++) {
    const visual = new CharacterVisual(cache);
    const start = performance.now();
    await visual.setRepresentation({ base, parts: [{ mesh, color: i % 2 ? '#663322' : '#228844' }] });
    for (let n = 0; n < 30 && !visual.partCount; n++) await Promise.resolve();
    times.push(performance.now() - start);
    expect(visual.partCount).toBe(1);
    const owned = new Set<T.Skeleton>();
    const clones = new Set<T.Material>();
    visual.root.traverse(object => {
      if (!(object instanceof T.SkinnedMesh)) return;
      owned.add(object.skeleton);
      for (const m of [object.material].flat()) clones.add(m);
    });
    for (const skeleton of owned) {
      skeletons++;
      const dispose = skeleton.dispose.bind(skeleton);
      skeleton.dispose = () => { disposedSkeletons++; dispose(); };
    }
    for (const m of clones) {
      materials++;
      m.addEventListener('dispose', () => disposedMaterials++);
    }
    visual.dispose();
    expect(cache.stats().activeLeases).toBe(0);
    expect(disposedSkeletons).toBe(skeletons);
    expect(disposedMaterials).toBe(materials);
  }
  expect(skeletons).toBeGreaterThanOrEqual(100);
  expect(materials).toBeGreaterThanOrEqual(200);
  expect(cache.stats().loads).toBe(2);
  console.log('M5 repeated instances', JSON.stringify({ skeletons, disposedSkeletons, materials, disposedMaterials,
    firstMs: times[0], warmMeanMs: times.slice(1).reduce((a,b) => a+b, 0) / 99, cache: cache.stats() }));
  cache.dispose();
});

test('trees blocking the player are hidden individually and restored when the camera moves', () => {
  const zone = { assets: { tree: { kind: 'tree', source: 'tree' } } } as unknown as Zone;
  const visuals = new Visuals(zone, {} as never, () => {}, new Map([
    ['tree', () => {
      const tree = new T.Group();
      tree.userData.hideWhenObstructing = true;
      tree.add(new T.Mesh(new T.BoxGeometry(2, 6, 2)));
      return tree;
    }],
  ]));
  const trees = Array.from({ length: 5 }, (_, i) => entity('Tree', { x: i * 4, y: 0, z: 4 }, 'tree'));
  const scene = new SceneData(trees);
  visuals.sync(scene, 0);
  const batch = visuals.root.children[0] as T.InstancedMesh;
  const matrix = new T.Matrix4();
  visuals.clearSightline(new T.Vector3(0, 3, 8), new T.Vector3());
  batch.getMatrixAt(0, matrix);
  expect(matrix.determinant()).toBe(0);
  batch.getMatrixAt(1, matrix);
  expect(matrix.determinant()).toBe(1);
  visuals.clearSightline(new T.Vector3(0, 3, -8), new T.Vector3());
  batch.getMatrixAt(0, matrix);
  expect(matrix.equals(scene.world.get(trees[0]!.id)!)).toBe(true);
  visuals.dispose();
});
