import { expect, test } from 'bun:test';
import * as T from 'three';
import { parse } from 'yaml';
import { entity } from '../src/engine/scene';
import { decode, encode } from '../src/engine/world';
import { parseCatalog, sourceFor } from '../src/engine/gameplay/catalog';
import {
  applyNpcRepresentationDefaults,
  playerRepresentationForZone,
} from '../src/engine/gameplay/appearance';
import {
  resolveEntityRepresentation,
  validateModelRepresentation,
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
  checkSkeletonCompatibility,
  consolidateInstanceSkeletons,
  countModelSkeletons,
  type SkeletonSignature,
} from '../src/render/skeletonAssembly';
import {
  checkModelSkeletonCompatibility,
  ModelAssetCache,
  type LoadedModelAsset,
  type ModelResourceSource,
} from '../src/render/modelCache';
import { assemblePart, CharacterVisual } from '../src/render/characterVisual';
import { PlayerAvatarView } from '../src/render/playerVisual';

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

test('representation schema validates bounded authored fields and survives entity/prefab serialization', () => {
  const valid: ModelRepresentation = {
    base: 'engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
    parts: [
      {
        id: 'hair',
        mesh: 'engine://models/characters/SuperheroBase/Hair_Buns.gltf',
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
  expect(() =>
    validateModelRepresentation({
      parts: Array.from({ length: 33 }, (_, i) => ({ mesh: `engine://m${i}.gltf` })),
    }),
  ).toThrow(/Invalid/);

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
    parts: [{ id: 'hair', mesh: 'engine://models/characters/SuperheroBase/Hair_Buns.gltf' }],
  };
  zone.entities.push(hero);
  const restored = await decode(await encode(zone));
  const saved = restored.entities.find((item) => item.name === 'Hero');
  expect(saved?.representation).toEqual(hero.representation);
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
        - mesh: engine://models/hair.gltf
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
  expect(zone.entities[0]!.representation).toMatchObject({ base: 'engine://models/guard.gltf' });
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
  expect(lib.npcs.old_miller?.representation?.base).toContain('Superhero_Male_FullBody');
  zone.rpg = rpg;
  expect(playerRepresentationForZone(zone)?.base).toContain('Superhero_Female_FullBody');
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
  view.dispose();
  cache.dispose();
  expect(asset.disposed).toBe(true);
});
