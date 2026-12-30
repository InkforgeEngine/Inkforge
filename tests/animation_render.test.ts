import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as T from 'three';
import {
  adaptClipForSkeleton,
  checkAnimationBankCompatibility,
} from '../src/render/animationRetarget';
import { createModelInstance, ModelAssetCache, type LoadedModelAsset } from '../src/render/modelCache';
import { CharacterVisual } from '../src/render/characterVisual';
import { analyzeModelSkeletons, type SkeletonSignature } from '../src/render/skeletonAssembly';

const root = join(import.meta.dir, '..');
const chestGltfPath = join(root, 'content/packs/fantasy-props/models/Chest_Wood.gltf');
const hasChestFixture = existsSync(chestGltfPath);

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

  test.skipIf(!hasChestFixture)(
    'Chest_Wood.gltf opens, holds final pose, isolates simultaneous instances and preserves template',
    () => {
      const chest = loadRawGltf(chestGltfPath);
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

    const closing = a.playClipAsset(closeClip, { fadeIn: 0.2 })!;
    a.update(0.1);
    expect(closing.getEffectiveWeight()).toBeCloseTo(0.5);
    a.update(0.1);
    expect(closing.getEffectiveWeight()).toBeCloseTo(1);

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

  test.skipIf(!hasChestFixture)(
    'replays pending held-pose animation on unprofiled CharacterVisual when base finishes loading',
    async () => {
      const chest = loadRawGltf(chestGltfPath);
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

  test('avatar keeps a pending profile across outfit edits and stays moving between network ticks', async () => {
    const { PlayerAvatarView } = await import('../src/render/playerVisual');
    const template = new T.Group();
    const clips = ['idle', 'walk', 'run'].map((id) => new T.AnimationClip(id, 1, []));
    const asset = {
      ref: { id: 'engine:models/avatar.gltf', revision: '1' },
      template,
      clips: new Map(clips.map((clip) => [clip.name, { clip }])),
      skeletons: [],
    };
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    const cache = {
      async acquire() { return { asset, release() {} }; },
      async loadAnimationProfile() {
        await pending;
        return {
          bankRefs: new Map(),
          profile: { default: 'idle', clips: clips.map(({ name }) => ({ id: name, clip: name })) },
        };
      },
    } as unknown as ModelAssetCache;
    const view = new PlayerAvatarView(cache, new T.Group());
    const rep = { base: asset.ref.id, animationProfile: 'vale:shared/character-ual' };
    view.setRepresentation(rep);
    await Bun.sleep(0);
    expect(view.modelState?.state).toBe('ready');
    view.applyAnimation({ state: 'walk', loop: true });
    expect(view.modelState?.animation?.activeClip).toBeUndefined();
    expect(view.modelState?.animation?.error).toBeUndefined();
    view.setRepresentation({ ...rep, scale: 1.1 });
    resolve();
    await Bun.sleep(0);
    expect(view.modelState?.animation?.activeClip).toBe('walk');
    view.clearAnimation();
    for (const [distance, gait] of [[0.1, 'walk'], [0.3, 'run']] as const) {
      for (let frame = 0; frame < 3; frame++) {
        view.updateLocomotion(frame === 0 ? distance : 0, 1 / 60, 1 / 20);
        view.update(1 / 60);
        expect(view.modelState?.animation?.activeClip).toBe(gait);
      }
    }
    const phase = view.modelState!.animation!.elapsed!;
    // Irregular render frames, including a batched position and a missed
    // snapshot, must advance the same action once per frame.
    for (const dt of [0.016, 0.033, 0.086, 0.012, 0.05]) {
      view.updateLocomotion(dt === 0.086 ? 0.9 : 0, dt, 1 / 20, 6);
      view.update(dt);
      expect(view.modelState?.animation?.activeClip).toBe('run');
    }
    expect(view.modelState?.animation?.elapsed).toBeCloseTo(phase + 0.197, 5);
    view.updateLocomotion(0, 0.1, 1 / 20, 0);
    expect(view.modelState?.animation?.activeClip).toBe('run');
    view.updateLocomotion(0, 0.08, 1 / 20, 0);
    expect(view.modelState?.animation?.activeClip).toBe('idle');
    view.updateLocomotion(10, 1 / 60);
    expect(view.modelState?.animation?.activeClip).toBe('idle');
    view.applyAnimation({ state: 'walk', loop: true });
    view.updateLocomotion(0.3, 1 / 20, 1 / 20, 6);
    expect(view.modelState?.animation?.activeClip).toBe('walk');
    view.dispose();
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

  test('Layer 2 calibration and Layer 3 adjustments handle boneMap, restOffsets, pelvis, motionScale, rotation, and masking', () => {
    const ual = loadRawGltf(join(root, 'public/content/animations/characters/UAL1_Standard.glb'));
    const female = loadRawGltf(
      join(root, 'public/content/models/characters/SuperheroBase/Superhero_Female_FullBody.gltf'),
    );
    const bankSig = extractSig(ual.json);
    const targetSig = extractSig(female.json);
    const idle = extractClip(ual.json, ual.bin, 'Idle_Loop');

    // 1. boneMap remaps renamed bank joints to target joints.
    const renamedBankSig: SkeletonSignature = {
      ...bankSig,
      jointNames: bankSig.jointNames.map((n) => (n === 'hand_l' ? 'bank_hand_l' : n)),
      parentNames: bankSig.parentNames.map((p) => (p === 'hand_l' ? 'bank_hand_l' : p)),
    };
    const renamedClip = new T.AnimationClip(
      idle.name,
      idle.duration,
      idle.tracks.map((tr) => {
        if (tr.name.startsWith('hand_l.')) {
          const cloned = tr.clone();
          cloned.name = tr.name.replace(/^hand_l\./, 'bank_hand_l.');
          return cloned;
        }
        return tr;
      }),
    );
    expect(checkAnimationBankCompatibility(targetSig, renamedBankSig, renamedClip).compatible).toBe(false);
    const mappedCompat = checkAnimationBankCompatibility(targetSig, renamedBankSig, renamedClip, {
      boneMap: { bank_hand_l: 'hand_l' },
    });
    expect(mappedCompat.compatible).toBe(true);
    const mappedClip = adaptClipForSkeleton(renamedClip, renamedBankSig, targetSig, {
      calibration: { boneMap: { bank_hand_l: 'hand_l' } },
    });
    expect(mappedClip.tracks.some((t) => t.name === 'hand_l.quaternion')).toBe(true);
    expect(mappedClip.tracks.some((t) => t.name === 'bank_hand_l.quaternion')).toBe(false);

    // 2. restOffsets shifts the retargeted rest orientation of the calibrated joint.
    const baseAdapted = adaptClipForSkeleton(idle, bankSig, targetSig);
    const offsetAdapted = adaptClipForSkeleton(idle, bankSig, targetSig, {
      calibration: { restOffsets: { upperarm_l: { z: 20 } } },
    });
    const baseArm = baseAdapted.tracks.find((t) => t.name === 'upperarm_l.quaternion')!;
    const offsetArm = offsetAdapted.tracks.find((t) => t.name === 'upperarm_l.quaternion')!;
    const qBaseArm = new T.Quaternion().fromArray(baseArm.values, 0);
    const qOffsetArm = new T.Quaternion().fromArray(offsetArm.values, 0);
    expect(qBaseArm.angleTo(qOffsetArm) * (180 / Math.PI)).toBeCloseTo(20, 1);

    // 3. pelvisScale and pelvisOffset adjust displacement and vertical offset.
    const basePelvis = baseAdapted.tracks.find((t) => t.name === 'pelvis.position')!;
    const pelvAdapted = adaptClipForSkeleton(idle, bankSig, targetSig, {
      calibration: { pelvisScale: 1.5, pelvisOffset: { y: -0.1 } },
    });
    const adjPelvis = pelvAdapted.tracks.find((t) => t.name === 'pelvis.position')!;
    const restPelvisY = targetSig.rest[targetSig.jointNames.indexOf('pelvis')]!.position[1];
    expect(adjPelvis.values[1]! - (restPelvisY - 0.1)).toBeCloseTo(
      (basePelvis.values[1]! - restPelvisY) * 1.5,
      4,
    );

    // 4. Layer 3 adjustments: group motionScale scales finger curl, exact bone overrides group,
    // rotation applies additive offset, and mask drops the track.
    const adjusted = adaptClipForSkeleton(idle, bankSig, targetSig, {
      adjustments: {
        groups: {
          fingers: { motionScale: 0.35 },
          hands: { rotation: { x: 10 } },
        },
        bones: {
          index_02_l: { motionScale: 0.5 },
          pinky_01_r: { mask: true },
        },
      },
    });
    const idx2Idx = targetSig.jointNames.indexOf('index_02_l');
    const idx2Rest = new T.Quaternion(...targetSig.rest[idx2Idx]!.quaternion).normalize();
    const rawIdx2 = baseAdapted.tracks.find((t) => t.name === 'index_02_l.quaternion')!;
    const adjIdx2 = adjusted.tracks.find((t) => t.name === 'index_02_l.quaternion')!;
    const rawIdx2Angle = idx2Rest.angleTo(new T.Quaternion().fromArray(rawIdx2.values, 0));
    const adjIdx2Angle = idx2Rest.angleTo(new T.Quaternion().fromArray(adjIdx2.values, 0));
    expect(adjIdx2Angle).toBeCloseTo(rawIdx2Angle * 0.5, 2);

    const mid2Idx = targetSig.jointNames.indexOf('middle_02_l');
    const mid2Rest = new T.Quaternion(...targetSig.rest[mid2Idx]!.quaternion).normalize();
    const rawMid2 = baseAdapted.tracks.find((t) => t.name === 'middle_02_l.quaternion')!;
    const adjMid2 = adjusted.tracks.find((t) => t.name === 'middle_02_l.quaternion')!;
    const rawMid2Angle = mid2Rest.angleTo(new T.Quaternion().fromArray(rawMid2.values, 0));
    const adjMid2Angle = mid2Rest.angleTo(new T.Quaternion().fromArray(adjMid2.values, 0));
    expect(adjMid2Angle).toBeCloseTo(rawMid2Angle * 0.35, 2);

    const rawHand = baseAdapted.tracks.find((t) => t.name === 'hand_l.quaternion')!;
    const adjHand = adjusted.tracks.find((t) => t.name === 'hand_l.quaternion')!;
    expect(
      new T.Quaternion()
        .fromArray(rawHand.values, 0)
        .angleTo(new T.Quaternion().fromArray(adjHand.values, 0)) *
        (180 / Math.PI),
    ).toBeCloseTo(10, 1);

    expect(adjusted.tracks.some((t) => t.name === 'pinky_01_r.quaternion')).toBe(false);
  });

  test('ModelAssetCache.getAdaptedClip caches per adjustment signature and supports embedded clips', () => {
    const ual = loadRawGltf(join(root, 'public/content/animations/characters/UAL1_Standard.glb'));
    const sig = extractSig(ual.json);
    const idle = extractClip(ual.json, ual.bin, 'Idle_Loop');
    const asset: LoadedModelAsset = {
      ref: { id: 'engine:animations/characters/UAL1_Standard.glb', revision: '1' },
      key: 'ual1-test',
      format: 'gltf',
      template: new T.Group(),
      animations: [idle],
      clips: new Map([
        ['Idle_Loop', { id: 'Idle_Loop', name: 'Idle_Loop', duration: idle.duration, clip: idle }],
      ]),
      bounds: new T.Box3(),
      skeletonCount: 1,
      skeletons: [sig],
      skinned: true,
      disposed: false,
      dispose() {},
    };
    const cache = new ModelAssetCache({} as never);
    const raw = cache.getAdaptedClip(asset, asset, 'Idle_Loop');
    const relaxed = cache.getAdaptedClip(asset, asset, 'Idle_Loop', {
      adjustments: { groups: { fingers: { motionScale: 0.3 } } },
    });
    const relaxedHit = cache.getAdaptedClip(asset, asset, 'Idle_Loop', {
      adjustments: { groups: { fingers: { motionScale: 0.3 } } },
    });
    const tight = cache.getAdaptedClip(asset, asset, 'Idle_Loop', {
      adjustments: { groups: { fingers: { motionScale: 0.8 } } },
    });
    expect(raw).toBe(idle);
    expect(relaxed).not.toBe(idle);
    expect(relaxedHit).toBe(relaxed);
    expect(tight).not.toBe(relaxed);
    cache.dispose();
  });

  test('CharacterVisual shares one rig-calibration resource across multiple animation profiles', async () => {
    const ual = loadRawGltf(join(root, 'public/content/animations/characters/UAL1_Standard.glb'));
    const sig = extractSig(ual.json);
    const idle = extractClip(ual.json, ual.bin, 'Idle_Loop');
    const template = buildSkeletonGroup(sig);
    const asset: LoadedModelAsset = {
      ref: { id: 'engine:models/test_rig.gltf', revision: '1' },
      key: 'test-rig-1',
      format: 'gltf',
      template,
      animations: [idle],
      clips: new Map([
        ['Idle_Loop', { id: 'Idle_Loop', name: 'Idle_Loop', duration: idle.duration, clip: idle }],
      ]),
      bounds: new T.Box3(new T.Vector3(-0.5, 0, -0.5), new T.Vector3(0.5, 1.8, 0.5)),
      skeletonCount: 1,
      skeletons: [sig],
      skinned: true,
      disposed: false,
      dispose() {},
    };
    const seenOptions: unknown[] = [];
    const fakeCache = {
      async acquire() {
        return { asset, release() {} };
      },
      async loadRigCalibration() {
        return {
          format: 1 as const,
          restOffsets: { upperarm_l: { z: 15 } },
          pelvisOffset: { y: -0.05 },
        };
      },
      async loadAnimationProfile(ref: string) {
        return {
          bankRefs: new Map(),
          profile: {
            format: 1 as const,
            default: ref.endsWith('a') ? 'idle_a' : 'idle_b',
            ...(ref.endsWith('b')
              ? { calibration: { pelvisOffset: { y: -0.1 } } }
              : {}),
            clips: [
              {
                id: ref.endsWith('a') ? 'idle_a' : 'idle_b',
                clip: 'Idle_Loop',
                loop: true,
              },
            ],
          },
        };
      },
      getAdaptedClip(
        bank: LoadedModelAsset,
        target: LoadedModelAsset,
        clipName: string,
        options?: Parameters<typeof adaptClipForSkeleton>[3],
      ) {
        seenOptions.push(options);
        return adaptClipForSkeleton(bank.clips.get(clipName)!.clip, bank.skeletons[0]!, target.skeletons[0]!, options);
      },
    } as unknown as ModelAssetCache;

    const visual = new CharacterVisual(fakeCache);
    await visual.setRepresentation({
      base: 'engine:models/test_rig.gltf',
      rigCalibration: 'game:rig-calibrations/shared.json',
      animationProfile: 'game:animations/profile_a',
    });
    await Bun.sleep(10);
    expect(seenOptions.length).toBeGreaterThanOrEqual(1);
    const firstOpts = seenOptions[seenOptions.length - 1] as {
      calibration?: { restOffsets?: Record<string, { z?: number }>; pelvisOffset?: { y?: number } };
    };
    expect(firstOpts.calibration?.restOffsets?.upperarm_l?.z).toBe(15);
    expect(firstOpts.calibration?.pelvisOffset?.y).toBe(-0.05);

    // Switch animation profile while keeping the same rigCalibration resource.
    await visual.setRepresentation({
      base: 'engine:models/test_rig.gltf',
      rigCalibration: 'game:rig-calibrations/shared.json',
      animationProfile: 'game:animations/profile_b',
    });
    await Bun.sleep(10);
    const secondOpts = seenOptions[seenOptions.length - 1] as {
      calibration?: { restOffsets?: Record<string, { z?: number }>; pelvisOffset?: { y?: number } };
    };
    // Base rig calibration restOffsets preserved, per-profile pelvisOffset merged on top.
    expect(secondOpts.calibration?.restOffsets?.upperarm_l?.z).toBe(15);
    expect(secondOpts.calibration?.pelvisOffset?.y).toBe(-0.1);
    visual.dispose();
  });
});
