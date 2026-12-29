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
import { evaluateExportPolicySync } from '../src/resources/restrictions';
import {
  reference,
  resourceId,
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
});
