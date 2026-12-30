import { describe, expect, test } from 'bun:test';
import {
  animationProfileBankReferences,
  computeAnimationWallDuration,
  parseAnimationProfilePayload,
  resolveAnimationClipSpec,
  resolveClipDurationFromMetadata,
  serializeAnimationProfile,
  validateAnimationProfile,
} from '../src/engine/animation/profile';
import {
  resolveEntityRepresentation,
  validateModelRepresentation,
} from '../src/engine/representation';
import { payloadRequiredReferences } from '../src/resources/authoringSchemas';
import { evaluateExportPolicySync, evaluateZoneExportPolicy } from '../src/resources/restrictions';
import {
  localAnimationProfileSnapshot,
  mountLocalAnimationProfiles,
  removeLocalAnimationProfile,
} from '../src/resources/project';
import { hydrateAuthoringResources } from '../src/resources/authoringHydration';
import { makeZone } from '../src/engine/world';
import type { GatewayContentSession } from '../src/resources/gatewayContent';
import { Resources } from '../src/resources/resolver';
import {
  reference,
  resourceId,
  sha256,
  type Descriptor,
  type ResourceCapabilities,
} from '../src/resources/catalog';
import { validateRuntimeAppearance } from '../src/resources/appearanceClient';

describe('animation-profile schema & resolution', () => {
  test('validates, serializes, and extracts external bank references', () => {
    const profile = validateAnimationProfile({
      format: 1,
      default: 'idle',
      clips: [
        {
          id: 'idle',
          bank: 'engine:animations/characters/UAL1_Standard.glb',
          clip: 'Idle_Loop',
          loop: true,
          speed: 1,
          fadeIn: 0.2,
        },
        {
          id: 'open',
          clip: 'Chest_Open',
          loop: false,
          onComplete: 'hold',
          speed: 1.5,
        },
        {
          id: 'attack',
          bank: 'combat:animations/hero_bank.glb',
          clip: 'Sword_Attack',
          loop: false,
          onComplete: 'return',
        },
      ],
    });

    const roundTripped = parseAnimationProfilePayload(serializeAnimationProfile(profile));
    expect(roundTripped).toEqual(profile);
    expect(animationProfileBankReferences(profile)).toEqual([
      'engine:animations/characters/UAL1_Standard.glb',
      'combat:animations/hero_bank.glb',
    ]);

    const encoded = new TextEncoder().encode(JSON.stringify(profile)) as Uint8Array<ArrayBuffer>;
    const required = payloadRequiredReferences(
      'animation-profile',
      'game:animations/hero.json',
      encoded,
    );
    expect(required).toEqual([
      {
        id: resourceId('engine:animations/characters/UAL1_Standard.glb'),
        kind: 'model',
        field: 'animation-profile.bank',
      },
      {
        id: resourceId('combat:animations/hero_bank.glb'),
        kind: 'model',
        field: 'animation-profile.bank',
      },
    ]);
  });

  test('rejects prototype-polluting keys, duplicate IDs, bad defaults, and out-of-range fields', () => {
    expect(() =>
      validateAnimationProfile(
        JSON.parse('{"format":1,"clips":[{"id":"__proto__","clip":"Idle"}]}'),
      ),
    ).toThrow();
    expect(() =>
      validateAnimationProfile({
        format: 1,
        clips: [
          { id: 'idle', clip: 'Idle_A' },
          { id: 'idle', clip: 'Idle_B' },
        ],
      }),
    ).toThrow(/Duplicate/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        default: 'missing',
        clips: [{ id: 'idle', clip: 'Idle_Loop' }],
      }),
    ).toThrow(/default/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        clips: [{ id: 'fast', clip: 'Run', speed: 10 }],
      }),
    ).toThrow(/speed/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        clips: [{ id: 'bad', clip: 'Run', onComplete: 'explode' }],
      }),
    ).toThrow(/onComplete/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        clips: [{ id: 'bad', clip: 'Run', fadeIn: 5 }],
      }),
    ).toThrow(/fadeIn/);
    expect(() =>
      validateAnimationProfile(
        JSON.parse('{"format":1,"clips":[{"id":"a","clip":"Run"}],"extra":true}'),
      ),
    ).toThrow(/extra/);
  });

  test('supports unprofiled glTF entities playing embedded base-model clips directly', () => {
    const direct = resolveAnimationClipSpec(undefined, 'Chest_Open', {
      onComplete: 'hold',
      speed: 1.25,
    });
    expect(direct).toEqual({
      stateId: 'Chest_Open',
      clip: 'Chest_Open',
      loop: false,
      speed: 1.25,
      onComplete: 'hold',
      fadeIn: 0.15,
      fromProfile: false,
    });

    const profile = validateAnimationProfile({
      format: 1,
      default: 'closed',
      clips: [
        { id: 'closed', clip: 'Chest_Closed', loop: true },
        { id: 'open', clip: 'Chest_Open', onComplete: 'hold', fadeIn: 0.05 },
      ],
    });
    expect(resolveAnimationClipSpec(profile, 'open')).toEqual({
      stateId: 'open',
      clip: 'Chest_Open',
      loop: false,
      speed: 1,
      onComplete: 'hold',
      fadeIn: 0.05,
      fromProfile: true,
    });
    // Unknown semantic ID falls back to embedded base clip name.
    expect(resolveAnimationClipSpec(profile, 'Chest_Close').fromProfile).toBe(false);
  });

  test('resolves intrinsic clip duration from glTF metadata and avoids double-scaling durationSec', () => {
    const caps: ResourceCapabilities = {
      format: 'gltf',
      mediaType: 'model/gltf+json',
      gltf: {
        version: 2,
        capabilities: {
          renderable: true,
          animationOnly: false,
          skinned: true,
          static: false,
          clipCount: 2,
          jointCount: 3,
        },
        counts: {
          buffers: 1,
          bufferViews: 1,
          accessors: 1,
          images: 0,
          textures: 0,
          materials: 0,
          meshes: 2,
          nodes: 6,
          skins: 1,
          animations: 2,
        },
        clips: [
          { name: 'Chest_Open', duration: 0.6333, channels: 9 },
          { name: 'Chest_Close', duration: 0.5, channels: 9 },
        ],
        skeletons: [['Root', 'Chest_Bottom', 'Chest_Top']],
        embedded: { buffers: 0, images: 0 },
      },
    };
    expect(resolveClipDurationFromMetadata(caps, 'Chest_Open')).toBeCloseTo(0.6333, 4);
    expect(resolveClipDurationFromMetadata(caps, 'Missing')).toBeUndefined();

    // Derived wall duration divides remaining intrinsic time by speed.
    expect(
      computeAnimationWallDuration({ intrinsicDuration: 1.0, speed: 2, startPhase: 0.2 }),
    ).toBeCloseTo(0.4, 6);
    // Explicit durationSec is already wall-clock time; speed MUST NOT be applied twice.
    expect(
      computeAnimationWallDuration({
        intrinsicDuration: 1.0,
        speed: 2,
        startPhase: 0.2,
        durationSec: 0.75,
      }),
    ).toBe(0.75);
  });

  test('inherits export restrictions from pinned external bank descriptors', () => {
    const bankDesc: Descriptor = {
      id: resourceId('restricted:models/bank.glb'),
      revision: '1',
      sha256: 'a'.repeat(64),
      kind: 'model',
      audience: 'client',
      size: 100,
      dependencies: [],
      restrictions: ['export'],
      restrictionProvenance: [
        { restriction: 'export', authority: 'pack', source: 'restricted:shared' },
      ],
    };
    const profileDesc: Descriptor = {
      id: resourceId('game:animations/hero.json'),
      revision: '1',
      sha256: 'b'.repeat(64),
      kind: 'animation-profile',
      audience: 'client',
      size: 80,
      dependencies: [reference(bankDesc)],
    };
    const map = new Map<string, Descriptor>([
      [`${bankDesc.id}@1`, bankDesc],
      [`${profileDesc.id}@1`, profileDesc],
    ]);
    const policy = evaluateExportPolicySync(profileDesc, (ref) => map.get(`${ref.id}@${ref.revision}`));
    expect(policy.allowed).toBe(false);
    expect(policy.restrictions).toContain('export');
    expect(policy.blockers[0]?.inherited).toBe(true);
    expect(policy.blockers[0]?.resource.id).toBe(bankDesc.id);
  });

  test('ModelRepresentation and RuntimeAppearance accept optional animationProfile pins', () => {
    const rep = validateModelRepresentation({
      base: 'engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
      animationProfile: 'game:animations/hero.json',
    });
    expect(rep?.animationProfile).toBe('game:animations/hero.json');
    expect(resolveEntityRepresentation({ representation: rep })?.animationProfile).toBe(
      'game:animations/hero.json',
    );

    const profileDesc: Descriptor = {
      id: resourceId('game:animations/hero.json'),
      revision: '1',
      sha256: 'c'.repeat(64),
      kind: 'animation-profile',
      audience: 'client',
      size: 64,
      dependencies: [],
    };
    const validated = validateRuntimeAppearance(
      {
        format: 1,
        appearanceId: 'app-1',
        representation: rep,
        dependencies: [reference(profileDesc)],
        client: [profileDesc],
      },
      'app-1',
    );
    expect(validated.representation.animationProfile).toBe('game:animations/hero.json');

    // Wrong kind must be rejected.
    expect(() =>
      validateRuntimeAppearance(
        {
          format: 1,
          appearanceId: 'app-1',
          representation: rep,
          dependencies: [reference(profileDesc)],
          client: [{ ...profileDesc, kind: 'model' }],
        },
        'app-1',
      ),
    ).toThrow(/animation-profile/);
  });

  test('mounts, snapshots, removes local animation profiles and inherits zone export restrictions', async () => {
    const resources = new Resources();
    const bankDesc: Descriptor = {
      id: resourceId('restricted:models/bank.glb'),
      revision: '1',
      sha256: 'd'.repeat(64),
      kind: 'model',
      audience: 'client',
      size: 64,
      dependencies: [],
      restrictions: ['export'],
      restrictionProvenance: [
        { restriction: 'export', authority: 'pack', source: 'restricted:shared' },
      ],
    };
    resources.mount({
      catalog: { format: 1, id: resourceId('restricted:catalog'), revision: '1', requires: [], resources: [bankDesc] },
      read: async () => new Blob([new Uint8Array([1, 2, 3])]),
    });

    const profileValue = validateAnimationProfile({
      format: 1 as const,
      default: 'idle',
      clips: [
        { id: 'idle', bank: 'restricted:models/bank.glb', clip: 'Idle_Loop', loop: true },
      ],
    });
    const digest = await sha256(new Blob([JSON.stringify(profileValue)]));
    const record = {
      id: resourceId('project:animation-profiles/hero'),
      revision: digest,
      sha256: digest,
      title: 'Hero Profile',
      dependencies: [reference(bankDesc)],
      value: profileValue,
    };
    mountLocalAnimationProfiles(resources, [record], true);
    const mounted = resources.describe(record.id);
    expect(mounted.kind).toBe('animation-profile');
    expect(mounted.dependencies).toEqual([reference(bankDesc)]);

    const roundTripped = parseAnimationProfilePayload(
      await (await resources.read(mounted)).text(),
      record.id,
    );
    expect(roundTripped.default).toBe('idle');
    expect(roundTripped.clips[0]?.bank).toBe('restricted:models/bank.glb');

    const snapshot = localAnimationProfileSnapshot(resources);
    expect(snapshot.length).toBe(1);
    expect(snapshot[0]?.id).toBe(record.id);

    const zonePolicy = evaluateZoneExportPolicy(
      { animationProfileResources: [record] },
      (ref) => {
        try {
          return resources.describe(ref);
        } catch {
          return undefined;
        }
      },
    );
    expect(zonePolicy.allowed).toBe(false);
    expect(zonePolicy.restrictions).toContain('export');

    removeLocalAnimationProfile(resources, record.id);
    expect(() => resources.describe(record.id)).toThrow();
  });

  test('hydrateAuthoringResources resolves animation profiles via libraryRefs without mutating resourceRefs', async () => {
    const profileBlob = new Blob([JSON.stringify({ format: 1, clips: [] })]);
    const profileSha = await sha256(profileBlob);
    const profileDesc: Descriptor = {
      id: resourceId('contentdemo:animations/character_ual.json'),
      revision: '1',
      sha256: profileSha,
      kind: 'animation-profile',
      audience: 'client',
      size: profileBlob.size,
      dependencies: [],
    };
    const libDesc: Descriptor = {
      id: resourceId('contentdemo:shared/library'),
      revision: '1',
      sha256: '2'.repeat(64),
      kind: 'library',
      audience: 'server',
      size: 128,
      dependencies: [reference(profileDesc)],
    };
    const resources = new Resources();
    const resolvedRefs: string[] = [];
    const fakeGateway = {
      catalog: { resources: [libDesc, profileDesc] },
      async resolveAuthoringRefs(refs: readonly { id: string }[]) {
        resolvedRefs.push(...refs.map((r) => r.id));
        resources.mount({
          catalog: { format: 1, id: resourceId('gateway:authoring-pins'), revision: 'pin1', requires: [], resources: [profileDesc] },
          read: async () => profileBlob,
        }, { hidden: true });
        return {
          descriptors: [libDesc, profileDesc],
          read: async (ref: { id: string }) =>
            ref.id === libDesc.id
              ? new Blob([JSON.stringify({ version: 1, id: libDesc.id, name: 'Demo' })])
              : profileBlob,
        };
      },
    } as unknown as GatewayContentSession;
    const zone = makeZone('Test', { surfaces: [], images: {} });
    zone.libraryRefs = ['contentdemo:shared/library'];
    expect(zone.resourceRefs).toBeUndefined();
    const hydrated = await hydrateAuthoringResources(zone, resources, fakeGateway);
    expect(resolvedRefs).toContain('contentdemo:shared/library');
    expect(hydrated.descriptors.has('contentdemo:animations/character_ual.json@1')).toBe(true);
    expect(zone.resourceRefs).toBeUndefined();
  });

  test('normalizeModelPickerId converts engine: IDs to engine:// virtual paths', async () => {
    const { normalizeModelPickerId } = await import('../src/editor/modelPickerData');
    expect(
      normalizeModelPickerId('engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf'),
    ).toBe('engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf');
    expect(
      normalizeModelPickerId('engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf'),
    ).toBe('engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf');
    expect(normalizeModelPickerId('fantasyprops:models/Chest_Wood.gltf')).toBe(
      'fantasyprops:models/Chest_Wood.gltf',
    );
    expect(normalizeModelPickerId(undefined)).toBeUndefined();
  });

  test('validates and round-trips calibration and adjustments, rejects invalid values', () => {
    const profile = validateAnimationProfile({
      format: 1,
      default: 'idle',
      calibration: {
        boneMap: { mixamo_LeftHand: 'hand_l' },
        restOffsets: { upperarm_l: { z: -15 } },
        pelvisScale: 1.1,
        pelvisOffset: { y: -0.05 },
      },
      adjustments: {
        groups: {
          fingers: { motionScale: 0.35 },
          hands: { rotation: { x: 5 } },
        },
        bones: {
          index_02_l: { motionScale: 0.5 },
        },
      },
      clips: [
        {
          id: 'idle',
          bank: 'engine:animations/characters/UAL1_Standard.glb',
          clip: 'Idle_Loop',
          loop: true,
          adjustments: {
            groups: { fingers: { motionScale: 0.25 } },
            bones: { pinky_01_r: { mask: true } },
          },
        },
        {
          id: 'attack',
          bank: 'engine:animations/characters/UAL2_Standard.glb',
          clip: 'Sword_Regular_A',
        },
      ],
    });
    const roundTripped = parseAnimationProfilePayload(serializeAnimationProfile(profile));
    expect(roundTripped).toEqual(profile);

    // Clip adjustments merge over profile adjustments while calibration flows through.
    const idleSpec = resolveAnimationClipSpec(profile, 'idle');
    expect(idleSpec.calibration).toEqual(profile.calibration);
    expect(idleSpec.adjustments?.groups?.fingers?.motionScale).toBe(0.25);
    expect(idleSpec.adjustments?.groups?.hands?.rotation?.x).toBe(5);
    expect(idleSpec.adjustments?.bones?.index_02_l?.motionScale).toBe(0.5);
    expect(idleSpec.adjustments?.bones?.pinky_01_r?.mask).toBe(true);

    const attackSpec = resolveAnimationClipSpec(profile, 'attack');
    expect(attackSpec.adjustments?.groups?.fingers?.motionScale).toBe(0.35);

    // Reject invalid group names, out-of-range numeric bounds, and prototype keys.
    expect(() =>
      validateAnimationProfile({
        format: 1,
        adjustments: { groups: { wings: { motionScale: 0.5 } } },
        clips: [],
      }),
    ).toThrow(/groups key/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        adjustments: { groups: { fingers: { motionScale: 5 } } },
        clips: [],
      }),
    ).toThrow(/motionScale/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        calibration: { pelvisScale: 9 },
        clips: [],
      }),
    ).toThrow(/pelvisScale/);
    expect(() =>
      validateAnimationProfile({
        format: 1,
        calibration: { restOffsets: { hand_l: { x: 200 } } },
        clips: [],
      }),
    ).toThrow(/restOffsets/);
    expect(() =>
      validateAnimationProfile(
        JSON.parse('{"format":1,"calibration":{"boneMap":{"__proto__":"hand_l"}},"clips":[]}'),
      ),
    ).toThrow();
  });

  test('standalone rig-calibration resource validates, merges, mounts locally, and survives zone round-trip', async () => {
    const {
      mergeRigCalibration,
      parseRigCalibrationPayload,
      serializeRigCalibration,
      validateRigCalibration,
    } = await import('../src/engine/animation/calibration');
    const {
      localRigCalibrationSnapshot,
      mountLocalRigCalibrations,
      removeLocalRigCalibration,
    } = await import('../src/resources/project');
    const { decode, encode, localAppearanceDigest } = await import('../src/engine/world');

    const cal = validateRigCalibration({
      format: 1,
      name: 'Mixamo to UAL',
      boneMap: { 'mixamorig:LeftHand': 'hand_l' },
      restOffsets: { upperarm_l: { z: -12 } },
      pelvisScale: 1.05,
      pelvisOffset: { y: -0.02 },
    });
    expect(parseRigCalibrationPayload(serializeRigCalibration(cal))).toEqual(cal);
    expect(() => validateRigCalibration({ format: 2 })).toThrow(/format/);
    expect(() => validateRigCalibration({ format: 1, pelvisScale: -1 })).toThrow(/pelvisScale/);

    const merged = mergeRigCalibration(cal, {
      restOffsets: { upperarm_l: { y: 5 }, forearm_l: { x: 10 } },
      pelvisScale: 1.2,
    });
    expect(merged?.boneMap).toEqual({ 'mixamorig:LeftHand': 'hand_l' });
    expect(merged?.restOffsets).toEqual({
      upperarm_l: { z: -12, y: 5 },
      forearm_l: { x: 10 },
    });
    expect(merged?.pelvisScale).toBe(1.2);
    expect(merged?.pelvisOffset).toEqual({ y: -0.02 });

    const rep = validateModelRepresentation({
      base: 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
      rigCalibration: 'game:rig-calibrations/mixamo-ual.json',
      animationProfile: 'game:animations/hero.json',
    })!;
    expect(rep.rigCalibration).toBe('game:rig-calibrations/mixamo-ual.json');
    const encodedRep = new TextEncoder().encode(JSON.stringify(rep)) as Uint8Array<ArrayBuffer>;
    const required = payloadRequiredReferences('representation', 'game:rep.json', encodedRep);
    expect(required.some((r) => r.kind === 'rig-calibration' && r.id === 'game:rig-calibrations/mixamo-ual.json')).toBe(true);

    const resources = new Resources();
    const id = resourceId('project:rig-calibrations/test-rig');
    const digest = await localAppearanceDigest(cal);
    const record = {
      id,
      revision: digest,
      sha256: digest,
      title: 'Test Rig Calibration',
      dependencies: [],
      value: cal,
    };
    mountLocalRigCalibrations(resources, [record], true);
    expect(resources.describe(id).kind).toBe('rig-calibration');
    expect(localRigCalibrationSnapshot(resources).map((r) => r.id)).toEqual([id]);

    const { starter } = await import('../src/project/starter');
    const zone = await starter();
    zone.rigCalibrationResources = [record];
    const roundTrippedZone = await decode(encode(zone));
    expect(roundTrippedZone.rigCalibrationResources).toEqual([record]);

    removeLocalRigCalibration(resources, id);
    expect(localRigCalibrationSnapshot(resources)).toEqual([]);
  });
});
