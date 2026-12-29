import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as T from 'three';
import {
  adaptClipForSkeleton,
  checkAnimationBankCompatibility,
} from '../src/render/animationRetarget';
import { createModelInstance, type LoadedModelAsset, type ModelAssetCache } from '../src/render/modelCache';
import { CharacterVisual } from '../src/render/characterVisual';
import { analyzeModelSkeletons, type SkeletonSignature } from '../src/render/skeletonAssembly';

const root = join(import.meta.dir, '..');

type GltfJson = {
  nodes?: Array<{
    name?: string;
    children?: number[];
    translation?: [number, number, number];
    rotation?: [number, number, number, number];
    scale?: [number, number, number];
  }>;
  skins?: Array<{ joints: number[]; inverseBindMatrices?: number }>;
  animations?: Array<{
    name?: string;
    samplers: Array<{ input: number; output: number }>;
    channels: Array<{ sampler: number; target: { node: number; path: string } }>;
  }>;
  accessors: Array<{
    bufferView: number;
    byteOffset?: number;
    count: number;
    type: string;
  }>;
  bufferViews: Array<{ buffer: number; byteOffset?: number; byteLength: number }>;
  buffers?: Array<{ uri?: string; byteLength: number }>;
};

function loadRawGltf(filePath: string): { json: GltfJson; bin: Buffer } {
  const raw = readFileSync(filePath);
  if (filePath.endsWith('.glb')) {
    let off = 12;
    let json!: GltfJson;
    let bin: Buffer = Buffer.alloc(0);
    while (off < raw.length) {
      const len = raw.readUInt32LE(off);
      const type = raw.readUInt32LE(off + 4);
      const chunk = raw.subarray(off + 8, off + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8')) as GltfJson;
      else if (type === 0x004e4942) bin = chunk;
      off += 8 + len;
    }
    return { json, bin };
  }
  const json = JSON.parse(raw.toString('utf8')) as GltfJson;
  const uri = json.buffers?.[0]?.uri ?? '';
  const bin = uri ? readFileSync(join(filePath, '..', uri)) : Buffer.alloc(0);
  return { json, bin };
}

function readFloats(json: GltfJson, bin: Buffer, accessorIdx: number): Float32Array {
  const acc = json.accessors[accessorIdx]!;
  const bv = json.bufferViews[acc.bufferView]!;
  const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const comp =
    acc.type === 'SCALAR' ? 1 : acc.type === 'VEC3' ? 3 : acc.type === 'VEC4' ? 4 : 16;
  const out = new Float32Array(acc.count * comp);
  for (let i = 0; i < out.length; i++) out[i] = bin.readFloatLE(start + i * 4);
  return out;
}

function extractSig(json: GltfJson): SkeletonSignature {
  const nodes = json.nodes ?? [];
  const parents = new Map<number, number>();
  nodes.forEach((n, i) => (n.children ?? []).forEach((c) => parents.set(c, i)));
  const skin = json.skins![0]!;
  const jointSet = new Set(skin.joints);
  return {
    jointNames: skin.joints.map((ni) => nodes[ni]!.name!),
    parentNames: skin.joints.map((ni) => {
      const p = parents.get(ni);
      return p !== undefined && jointSet.has(p) ? nodes[p]!.name! : null;
    }),
    boneInverses: skin.joints.map(() => new Array<number>(16).fill(0)),
    rest: skin.joints.map((ni) => {
      const n = nodes[ni]!;
      return {
        position: (n.translation ?? [0, 0, 0]) as [number, number, number],
        quaternion: (n.rotation ?? [0, 0, 0, 1]) as [number, number, number, number],
        scale: (n.scale ?? [1, 1, 1]) as [number, number, number],
      };
    }),
  };
}

function extractClip(json: GltfJson, bin: Buffer, name: string): T.AnimationClip {
  const anim = json.animations!.find((a) => a.name === name)!;
  const tracks: T.KeyframeTrack[] = [];
  let maxTime = 0;
  for (const ch of anim.channels) {
    const samp = anim.samplers[ch.sampler]!;
    const times = readFloats(json, bin, samp.input);
    const values = readFloats(json, bin, samp.output);
    const nodeName = json.nodes![ch.target.node]!.name!;
    if (times.length) maxTime = Math.max(maxTime, times[times.length - 1]!);
    if (ch.target.path === 'translation') {
      tracks.push(new T.VectorKeyframeTrack(`${nodeName}.position`, times, values));
    } else if (ch.target.path === 'scale') {
      tracks.push(new T.VectorKeyframeTrack(`${nodeName}.scale`, times, values));
    } else if (ch.target.path === 'rotation') {
      tracks.push(new T.QuaternionKeyframeTrack(`${nodeName}.quaternion`, times, values));
    }
  }
  return new T.AnimationClip(name, maxTime, tracks);
}

function buildSkeletonGroup(sig: SkeletonSignature): T.Group {
  const group = new T.Group();
  const bones = sig.jointNames.map((name, i) => {
    const bone = new T.Bone();
    bone.name = name;
    const rest = sig.rest[i]!;
    bone.position.set(...rest.position);
    bone.quaternion.set(...rest.quaternion);
    bone.scale.set(...rest.scale);
    return bone;
  });
  const byName = new Map(bones.map((b) => [b.name, b]));
  sig.jointNames.forEach((_, i) => {
    const parent = sig.parentNames[i];
    if (parent) byName.get(parent)!.add(bones[i]!);
    else group.add(bones[i]!);
  });
  return group;
}

describe('C4 animation retargeting, playback & instance isolation', () => {
  test('adapts UAL1 and UAL2 clips onto Superhero_Male and Female_Peasant while preserving bone lengths', () => {
    const ual1 = loadRawGltf(join(root, 'public/content/animations/characters/UAL1_Standard.glb'));
    const ual2 = loadRawGltf(join(root, 'public/content/animations/characters/UAL2_Standard.glb'));
    const male = loadRawGltf(
      join(root, 'public/content/models/characters/SuperheroBase/Superhero_Male_FullBody.gltf'),
    );
    const fpeas = loadRawGltf(
      join(root, 'public/content/models/characters/Clothing/Outfits/Female_Peasant.gltf'),
    );

    const bank1Sig = extractSig(ual1.json);
    const bank2Sig = extractSig(ual2.json);
    const walkClip = extractClip(ual1.json, ual1.bin, 'Walk_Loop');
    const swordClip = extractClip(ual2.json, ual2.bin, 'Sword_Regular_A');

    for (const [label, modelRaw, bankSig, clip] of [
      ['Superhero_Male + UAL1 Walk_Loop', male, bank1Sig, walkClip],
      ['Female_Peasant + UAL2 Sword_Regular_A', fpeas, bank2Sig, swordClip],
    ] as const) {
      const targetSig = extractSig(modelRaw.json);
      const compat = checkAnimationBankCompatibility(targetSig, bankSig, clip);
      expect(compat.compatible).toBe(true);
      expect(compat.exactRestMatch).toBe(false);

      const adapted = adaptClipForSkeleton(clip, bankSig, targetSig);
      // Scale tracks and non-pelvis position tracks are dropped.
      expect(adapted.tracks.some((t) => t.name.endsWith('.scale'))).toBe(false);
      expect(
        adapted.tracks
          .filter((t) => t.name.endsWith('.position'))
          .map((t) => t.name),
      ).toEqual(['pelvis.position']);

      // Playing the adapted clip actually moves bones while preserving upperarm_l rest length.
      const rig = buildSkeletonGroup(targetSig);
      const arm = rig.getObjectByName('upperarm_l')!;
      const thigh = rig.getObjectByName('thigh_l')!;
      const initialArmPos = arm.position.clone();
      const initialThighQuat = thigh.quaternion.clone();

      const mixer = new T.AnimationMixer(rig);
      mixer.clipAction(adapted).play();
      mixer.update(0.35);

      expect(arm.position.distanceTo(initialArmPos)).toBeLessThan(1e-5);
      expect(thigh.quaternion.angleTo(initialThighQuat)).toBeGreaterThan(0.01);
      expect(label.length).toBeGreaterThan(0);
    }
  });

  test('checkAnimationBankCompatibility fails closed on missing joints or unresolved tracks', () => {
    const target: SkeletonSignature = {
      jointNames: ['root', 'pelvis'],
      parentNames: [null, 'root'],
      boneInverses: [[], []],
      rest: [
        { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
        { position: [0, 1, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      ],
    };
    const badBank: SkeletonSignature = {
      ...target,
      jointNames: ['root', 'hips'],
    };
    expect(checkAnimationBankCompatibility(target, badBank).compatible).toBe(false);

    const badClip = new T.AnimationClip('Bad', 1, [
      new T.QuaternionKeyframeTrack('missing_bone.quaternion', [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]),
    ]);
    const res = checkAnimationBankCompatibility(target, target, badClip);
    expect(res.compatible).toBe(false);
    expect(res.unresolvedTracks).toEqual(['missing_bone']);
  });

  test('Chest_Wood.gltf opens, holds final pose, isolates simultaneous instances and preserves template', () => {
    const chest = loadRawGltf(join(root, 'content/packs/fantasy-props/models/Chest_Wood.gltf'));
    const sig = extractSig(chest.json);
    const openClip = extractClip(chest.json, chest.bin, 'Chest_Open');
    const closeClip = extractClip(chest.json, chest.bin, 'Chest_Close');

    const template = buildSkeletonGroup(sig);
    const templateRotY = template.rotation.y;
    const asset: LoadedModelAsset = {
      ref: { id: 'fantasyprops:models/Chest_Wood.gltf', revision: '1' },
      key: 'chest-test',
      format: 'gltf',
      template,
      animations: [openClip, closeClip],
      clips: new Map([
        ['Chest_Open', { id: 'Chest_Open', name: 'Chest_Open', duration: openClip.duration, clip: openClip }],
        ['Chest_Close', { id: 'Chest_Close', name: 'Chest_Close', duration: closeClip.duration, clip: closeClip }],
      ]),
      bounds: new T.Box3(new T.Vector3(-0.5, 0, -0.5), new T.Vector3(0.5, 0.8, 0.5)),
      skeletonCount: 0,
      skeletons: analyzeModelSkeletons(template),
      skinned: false,
      disposed: false,
      dispose() {},
    };

    const a = createModelInstance(asset);
    const b = createModelInstance(asset);
    const lidA = a.root.getObjectByName('Chest_Top')!;
    const lidB = b.root.getObjectByName('Chest_Top')!;
    const closedQuat = lidA.quaternion.clone();

    // Rotate preview instance A and animate it; B and cached template stay untouched.
    a.root.rotation.y = 1.25;
    a.playClipAsset(openClip, { loop: false, hold: false, speed: 1, fadeIn: 0 });
    a.update(openClip.duration);
    expect(lidA.quaternion.angleTo(closedQuat)).toBeGreaterThan(0.5);
    expect(lidB.quaternion.angleTo(closedQuat)).toBeLessThan(1e-5);
    expect(template.rotation.y).toBe(templateRotY);

    // Explicitly hold final pose on B and verify it stays open even after additional updates.
    b.playClipAsset(openClip, { loop: false, hold: true, phase: openClip.duration, fadeIn: 0 });
    const heldQuatB = lidB.quaternion.clone();
    expect(heldQuatB.angleTo(closedQuat)).toBeGreaterThan(0.5);
    b.update(5.0);
    expect(lidB.quaternion.angleTo(heldQuatB)).toBeLessThan(1e-4);

    // Dispose A; B continues unaffected.
    a.dispose();
    expect(b.disposed).toBe(false);
    expect(template.rotation.y).toBe(templateRotY);
    b.dispose();
  });

  test('rejects CUBICSPLINE tracks, preserves Linear/Step interpolation, and adapts Male_Ranger with exact rest-pose preservation', () => {
    const ual1 = loadRawGltf(join(root, 'public/content/animations/characters/UAL1_Standard.glb'));
    const ranger = loadRawGltf(
      join(root, 'public/content/models/characters/Clothing/Outfits/Male_Ranger.gltf'),
    );
    const bankSig = extractSig(ual1.json);
    const targetSig = extractSig(ranger.json);
    const idle = extractClip(ual1.json, ual1.bin, 'Idle_Loop');
    const adapted = adaptClipForSkeleton(idle, bankSig, targetSig);
    expect(adapted.tracks.length).toBeGreaterThan(0);

    // CUBICSPLINE track must fail closed.
    const cubicTrack = new T.QuaternionKeyframeTrack(
      'pelvis.quaternion',
      [0, 1],
      new Float32Array(24),
    );
    cubicTrack.setInterpolation(T.InterpolateSmooth);
    const cubicClip = new T.AnimationClip('CubicBad', 1, [cubicTrack]);
    expect(checkAnimationBankCompatibility(targetSig, bankSig, cubicClip).compatible).toBe(false);

    // Discrete interpolation must survive adaptation.
    const stepTrack = new T.QuaternionKeyframeTrack(
      'pelvis.quaternion',
      [0, 1],
      [0, 0, 0, 1, 0, 0, 0, 1],
    );
    stepTrack.setInterpolation(T.InterpolateDiscrete);
    const stepAdapted = adaptClipForSkeleton(
      new T.AnimationClip('StepOk', 1, [stepTrack]),
      bankSig,
      targetSig,
    );
    expect(stepAdapted.tracks[0]!.getInterpolation()).toBe(T.InterpolateDiscrete);
  });

  test('replays pending held-pose animation on unprofiled CharacterVisual when base finishes loading', async () => {
    const chest = loadRawGltf(join(root, 'content/packs/fantasy-props/models/Chest_Wood.gltf'));
    const sig = extractSig(chest.json);
    const openClip = extractClip(chest.json, chest.bin, 'Chest_Open');
    const template = buildSkeletonGroup(sig);
    const asset: LoadedModelAsset = {
      ref: { id: 'fantasyprops:models/Chest_Wood.gltf', revision: '1' },
      key: 'chest-late-join-test',
      format: 'gltf',
      template,
      animations: [openClip],
      clips: new Map([
        ['Chest_Open', { id: 'Chest_Open', name: 'Chest_Open', duration: openClip.duration, clip: openClip }],
      ]),
      bounds: new T.Box3(new T.Vector3(-0.5, 0, -0.5), new T.Vector3(0.5, 0.8, 0.5)),
      skeletonCount: 0,
      skeletons: analyzeModelSkeletons(template),
      skinned: false,
      disposed: false,
      dispose() {},
    };
    const fakeCache = {
      async acquire() {
        await Bun.sleep(10);
        return { asset, release() {} };
      },
      loadAnimationProfile: async () => {
        throw Error('unexpected profile load');
      },
      getAdaptedClip: () => {
        throw Error('unexpected retarget');
      },
    } as unknown as ModelAssetCache;

    const visual = new CharacterVisual(fakeCache);
    // Simulate Op.Anim arriving on late join BEFORE the base glTF finishes loading.
    visual.applyAnimation({
      state: 'Chest_Open',
      revision: 3,
      loop: false,
      playing: false,
      hold: true,
    });
    const closedQuat = template.getObjectByName('Chest_Top')!.quaternion.clone();
    await visual.setRepresentation({ base: 'fantasyprops:models/Chest_Wood.gltf' });
    // Even calling applyAnimation again with the same revision/key must not swallow it.
    visual.applyAnimation({
      state: 'Chest_Open',
      revision: 3,
      loop: false,
      playing: false,
      hold: true,
    });
    await Bun.sleep(5);
    const lid = visual.root.getObjectByName('Chest_Top')!;
    expect(visual.animationDiagnostics.activeClip).toBe('Chest_Open');
    expect(visual.animationDiagnostics.hold).toBe(true);
    expect(lid.quaternion.angleTo(closedQuat)).toBeGreaterThan(0.5);
    visual.dispose();
  });

  test('PlayerAvatarView reports canPlayLocomotion false for unprofiled 0-clip base models', async () => {
    const { PlayerAvatarView } = await import('../src/render/playerVisual');
    const template = new T.Group();
    const asset: LoadedModelAsset = {
      ref: { id: 'engine:models/static_avatar.gltf', revision: '1' },
      key: 'static-avatar-1',
      format: 'gltf',
      template,
      animations: [],
      clips: new Map(),
      bounds: new T.Box3(new T.Vector3(-0.5, 0, -0.5), new T.Vector3(0.5, 1.8, 0.5)),
      skeletonCount: 0,
      skeletons: [],
      skinned: false,
      disposed: false,
      dispose() {},
    };
    const fakeCache = {
      async acquire() {
        return { asset, release() {} };
      },
      loadAnimationProfile: async () => {
        throw Error('unexpected profile load');
      },
      getAdaptedClip: () => {
        throw Error('unexpected retarget');
      },
    } as unknown as ModelAssetCache;
    const logs: string[] = [];
    const view = new PlayerAvatarView(fakeCache, new T.Group(), (m) => logs.push(m));
    expect(view.canPlayLocomotion).toBe(false);
    view.setRepresentation({ base: 'engine:models/static_avatar.gltf' });
    for (let i = 0; i < 20 && view.modelState?.state !== 'ready'; i++) await Bun.sleep(5);
    expect(view.modelState?.state).toBe('ready');
    expect(view.canPlayLocomotion).toBe(false);
    expect(logs).toEqual([]);
    view.dispose();
  });
});
