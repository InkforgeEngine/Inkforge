import { expect, test } from 'bun:test';
import {
  ENGINE_AI_DEFINITIONS,
  hasAuthoritativeAiFields,
  mergeAiDefinitions,
  parseAiDefinitions,
  stripAuthoritativeAiFields,
  validateAiEntityFields,
  validateAiReferences,
  type AiDefinitions,
} from '../src/engine/ai/definitions';
import { validateZoneAi } from '../src/engine/ai/content';
import {
  applyLibraries,
  clientLibrary,
  effectiveZone,
  libraryResourceText,
  parseLibrary,
  rememberLibraries,
  type GameLibrary,
} from '../src/engine/gameplay/library';
import { makeZone, encode, decode } from '../src/engine/world';
import { entity, SceneData, type Entity, type Prefab } from '../src/engine/scene';
import { clientZone } from '../src/resources/project';
import { defaults } from '../src/engine/terrain';
import type { Library } from '../src/engine/materials';
import { applyAuthorDelta } from '../Server/packages/shared/authoring';
import type { WorldPermissionSet } from '../Server/packages/shared/permissions';
import { publish } from '../src/resources/publication';
import { openPack, writePack } from '../src/resources/zip';
import { resourceId } from '../src/resources/catalog';

const library: Library = {
  surfaces: [{ id: 'grass', name: 'Grass', role: 'base', faces: {} }],
  images: {},
};

const makeTestZone = () =>
  makeZone('AI infrastructure', library, { ...defaults, width: 8, depth: 8 });

const sampleAi = (): AiDefinitions => ({
  channels: { warmth: { name: 'Warmth' } },
  profiles: {
    campfire: { name: 'Campfire', values: { warmth: 0.8, comfort: 0.6, curiosity: 0.2 } },
  },
  personalities: {
    bold: { name: 'Bold', traitBiases: { courage: 20 }, variation: 0.5 },
  },
  behaviours: {
    smith: {
      name: 'Smith',
      defaults: { sightRadius: 20 },
      defaultPersonality: 'bold',
      actions: [
        { action: 'forge', weight: 2 },
        { action: 'flee', weight: 0 },
      ],
      situations: ['danger_near'],
    },
  },
  considerations: {
    comfort_need: {
      name: 'Comfort × health deficit',
      terms: [
        { input: { source: 'affordance', channel: 'comfort' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'health' }, range: [0, 1], curve: { type: 'inverse' } },
      ],
      operator: 'product',
      weight: 3,
    },
  },
  actions: {
    forge: {
      name: 'Forge Equipment',
      target: { kind: 'entity', source: 'perceived', range: 8 },
      eligibility: { fact: 'forge.available', op: '==', value: true },
      scoring: {
        base: 10,
        considerations: [
          { ref: 'comfort_need', weight: 1 },
          {
            terms: [
              { input: { source: 'trait', trait: 'industrious' }, range: [0, 100], curve: { type: 'power', exponent: 2 } },
            ],
            weight: 2,
          },
        ],
      },
      steps: [
        { kind: 'navigate', to: 'target' },
        { kind: 'face', toward: 'target' },
        { kind: 'animate', clip: 'Hammer', durationSec: 1.2 },
        { kind: 'lua', module: 'ai/forge.lua', export: 'onForge' },
      ],
      cooldownSec: 4,
      interruption: {
        cancelWhen: { tag: 'threat' },
        allowInterruption: true,
        switchThreshold: 1.5,
        reevaluateAfterSec: 0.25,
      },
    },
    flee: {
      name: 'Flee',
      target: { kind: 'memory', mode: 'away', tag: 'threat' },
      scoring: { base: 1, considerations: [] },
      steps: [],
    },
  },
  situations: {
    danger_near: {
      priority: 50,
      minDuration: 0.5,
      cooldown: 10,
      when: { tag: 'threat' },
      appraisal: { enter: { stress: 0.2 } },
    },
  },
  dialoguePools: {
    warnings: {
      triggers: ['situation:danger_near'],
      priority: 50,
      lines: [{ key: 'warn', text: '{speaker} is uneasy', tone: 'tense' }],
    },
  },
});

const allPermissions = {
  read: true,
  maintenance: true,
  edit: true,
  resources: true,
  scripts: true,
  'scripts.server': true,
  save: true,
  publish: true,
} as WorldPermissionSet;

test('AI definitions validate structurally and refuse reserved/invalid fields', () => {
  const parsed = parseAiDefinitions(sampleAi());
  expect(parsed.actions?.forge.steps.map((s) => s.kind)).toEqual(['navigate', 'face', 'animate', 'lua']);
  expect(parsed.considerations?.comfort_need.operator).toBe('product');
  expect(parsed.profiles?.campfire.values.warmth).toBe(0.8);
  expect(Object.hasOwn(ENGINE_AI_DEFINITIONS.channels ?? {}, 'curiosity')).toBe(true);

  expect(() => parseAiDefinitions({ channels: { curiosity: { name: 'Override' } } })).toThrow(
    /reserved engine definition/,
  );
  expect(() => parseAiDefinitions({ unknownCollection: {} })).toThrow(/unknown AI definition collection/);
  expect(() => parseAiDefinitions({ profiles: { bad: { values: { warmth: 2 } } } })).toThrow(/finite number/);
  expect(() => parseAiDefinitions({ actions: { bad: { target: { kind: 'self' }, scoring: { base: 0, considerations: [{ terms: [{ input: { source: 'health' }, range: [0, 1], curve: { type: 'linear' } }, { input: { source: 'distance' }, range: [0, 5], curve: { type: 'linear' } }], weight: 1 }] }, steps: [] } } })).toThrow(/composite/);
  expect(() => parseAiDefinitions({ behaviours: { bad: { actions: [{ action: 'flee', weight: -1 }] } } })).toThrow(/weight/);
  expect(() => parseAiDefinitions({ actions: { bad: { target: { kind: 'self' }, scoring: { base: 0, considerations: [] }, steps: [{ kind: 'animate', clip: 'A', durationSec: 1, loop: true }] } } })).toThrow(/looping/);
  expect(() =>
    parseLibrary(JSON.stringify({ version: 1, rpg: '{}', ai: { channels: { bad: { name: 4 } } } })),
  ).toThrow(/invalid string/);
});

test('AI references resolve across merged libraries and report missing references', () => {
  const defs = sampleAi();
  expect(() =>
    validateAiReferences(defs, {
      callbackModule: (id) => id === 'ai/forge.lua',
      entities: [
        {
          label: 'campfire',
          affordanceProfile: 'campfire',
          affordances: { warmth: 0.9 },
          ai: { enabled: true, behaviour: 'smith', personality: 'bold' },
        },
      ],
    }),
  ).not.toThrow();
  expect(() =>
    validateAiReferences(defs, {
      callbackModule: (id) => id === 'ai/forge.lua',
      entities: [{ label: 'campfire', affordanceProfile: 'missing' }],
    }),
  ).toThrow(/unknown affordance profile/);
  expect(() => validateAiReferences(defs, { callbackModule: () => false })).toThrow(/callback module/);

  const channels: AiDefinitions = { channels: { warmth: { name: 'Warmth' } } };
  const profiles: AiDefinitions = {
    profiles: { campfire: { values: { warmth: 0.8 } } },
  };
  expect(() => validateAiReferences(profiles)).toThrow(/unknown affordance channel/);
  expect(() => validateAiReferences(mergeAiDefinitions(channels, profiles))).not.toThrow();
});

test('library AI overlay follows order, preserves local overrides and invalidates effective cache', () => {
  const zone = makeTestZone();
  const libA: GameLibrary = {
    version: 1,
    id: 'test:ai/library',
    rpg: '{}',
    ai: {
      channels: { warmth: { name: 'Warmth A' } },
      profiles: { campfire: { name: 'Campfire A', values: { warmth: 0.4 } } },
    },
  };
  const libB: GameLibrary = {
    version: 1,
    id: 'test:ai/override',
    rpg: '{}',
    ai: {
      channels: { warmth: { name: 'Warmth B' } },
      personalities: { bold: { traitBiases: { courage: 10 } } },
    },
  };
  zone.ai = {
    profiles: { campfire: { name: 'Local Campfire', values: { warmth: 0.9 } } },
  };
  rememberLibraries(zone, [parseLibrary(libraryResourceText(libA)), parseLibrary(libraryResourceText(libB))]);
  const merged = applyLibraries(zone, [libA, libB]);
  expect(merged.ai?.channels?.warmth.name).toBe('Warmth B');
  expect(merged.ai?.personalities?.bold.traitBiases?.courage).toBe(10);
  expect(merged.ai?.profiles?.campfire.name).toBe('Local Campfire');
  expect(merged.ai?.profiles?.campfire.values.warmth).toBe(0.9);

  const eff1 = effectiveZone(zone);
  const eff2 = effectiveZone(zone);
  expect(eff2).toBe(eff1);
  zone.ai = { channels: { warmth: { name: 'Local Warmth' } } };
  const eff3 = effectiveZone(zone);
  expect(eff3).not.toBe(eff1);
  expect(eff3.ai?.channels?.warmth.name).toBe('Local Warmth');
  const libB2: GameLibrary = {
    ...libB,
    ai: {
      ...libB.ai,
      personalities: { bold: { traitBiases: { courage: 20 } } },
    },
  };
  rememberLibraries(zone, [libA, libB2]);
  const eff4 = effectiveZone(zone);
  expect(eff4).not.toBe(eff3);
  expect(eff4.ai?.personalities?.bold.traitBiases?.courage).toBe(20);
});

test('AI definitions, sparse overrides and explicit null references round-trip through zone/library serialization', async () => {
  const zone = makeTestZone();
  zone.ai = sampleAi();
  zone.entities[0].ai = { enabled: true, behaviour: 'smith', personality: null, traitBiases: { courage: 12 } };
  zone.entities[0].affordances = { warmth: 0.75 };
  zone.entities[0].affordanceProfile = 'campfire';
  const zoneBlob = encode(zone);
  const decoded = await decode(zoneBlob);
  expect(decoded.ai?.actions?.forge.steps).toEqual(zone.ai.actions?.forge.steps);
  expect(decoded.entities[0].ai?.personality).toBeNull();
  expect(decoded.entities[0].ai?.behaviour).toBe('smith');
  expect(decoded.entities[0].ai?.enabled).toBe(true);
  expect(Object.hasOwn(decoded.entities[0].ai ?? {}, 'personality')).toBe(true);
  expect(decoded.entities[0].affordances).toEqual({ warmth: 0.75 });
  expect(decoded.entities[0].affordanceProfile).toBe('campfire');
  expect(() =>
    validateZoneAi(decoded, { callbackModule: (id) => id === 'ai/forge.lua' }),
  ).not.toThrow();

  const lib = parseLibrary(
    libraryResourceText({
      version: 1,
      id: 'test:ai/library',
      rpg: '{}',
      ai: {
        personalities: { bold: { traitBiases: { courage: 20 }, variation: 0.5 } },
      },
    }),
  );
  expect(lib.ai?.personalities?.bold.variation).toBe(0.5);
  expect(() => validateAiEntityFields({ ai: { behaviour: '' } })).toThrow(/invalid reference/);
  expect(() => validateAiEntityFields({ affordances: { warmth: 1.5 } })).toThrow(/finite number/);
});

test('AI library definitions round-trip through an asset pack', async () => {
  const libraryId = resourceId('test:ai/pack/library');
  const source: GameLibrary = {
    version: 1,
    id: 'test:ai/pack',
    rpg: '{}',
    ai: sampleAi(),
  };
  const packed = await publish(
    { id: resourceId('test:ai/pack'), revision: '1' },
    [
      {
        id: libraryId,
        revision: '1',
        kind: 'library',
        audience: 'client',
        dependencies: [],
        data: new Blob([libraryResourceText(source)]),
      },
    ],
    [{ id: 'engine:foundation', revision: '1' }],
  );
  const opened = await openPack(await writePack(packed));
  const imported = parseLibrary(await (await opened.read({ id: libraryId, revision: '1' })).text());
  expect(imported.ai?.channels?.warmth.name).toBe('Warmth');
  expect(imported.ai?.actions?.forge.steps.map((step) => step.kind)).toEqual([
    'navigate',
    'face',
    'animate',
    'lua',
  ]);
  expect(imported.ai?.personalities?.bold.variation).toBe(0.5);
});

test('client library and zone projections strip authoritative AI and entity fields', async () => {
  const lib: GameLibrary = {
    version: 1,
    id: 'test:ai/library',
    rpg: '{}',
    ai: {
      channels: { warmth: { name: 'Warmth' } },
      actions: { forge: sampleAi().actions!.forge },
    },
    scripts: {
      'ai/secret.lua': { source: 'secret', defaults: {}, kind: 'module', audience: 'server' },
      'ai/shared.lua': { source: 'return {}', defaults: {}, kind: 'module', audience: 'shared' },
    },
    prefabs: {
      trap: {
        name: 'Trap',
        nodes: [
          {
            ...entity('Trap'),
            ai: { enabled: true },
            affordances: { warmth: 0.2 },
            affordanceProfile: 'campfire',
            scripts: [
              { script: 'ai/secret.lua', props: {} },
              { script: 'ai/shared.lua', props: {} },
            ],
          },
        ],
      },
    },
  };
  const projected = clientLibrary(lib);
  expect(projected.ai).toBeUndefined();
  expect(projected.scripts?.['ai/secret.lua']).toBeUndefined();
  expect(projected.scripts?.['ai/shared.lua']).toBeDefined();
  const node = projected.prefabs!.trap.nodes[0];
  expect(hasAuthoritativeAiFields(node)).toBe(false);
  expect(node.scripts.map((a) => a.script)).toEqual(['ai/shared.lua']);

  const zone = makeTestZone();
  zone.ai = sampleAi();
  zone.entities[0].ai = { enabled: true, behaviour: 'smith' };
  zone.entities[0].affordances = { warmth: 0.2 };
  zone.entities[0].affordanceProfile = 'campfire';
  zone.prefabs = lib.prefabs!;
  const projectedZone = await decode(clientZone(zone));
  expect(projectedZone.ai).toBeUndefined();
  expect(projectedZone.entities[0].ai).toBeUndefined();
  expect(projectedZone.entities[0].affordances).toBeUndefined();
  expect(projectedZone.entities[0].affordanceProfile).toBeUndefined();
  const prefabNode = projectedZone.prefabs.trap.nodes[0];
  expect(hasAuthoritativeAiFields(prefabNode)).toBe(false);
  const stripped = stripAuthoritativeAiFields({ ai: {}, x: 1 });
  expect('ai' in stripped).toBe(false);
  expect(stripped.x).toBe(1);
});

test('remote AI field delta requires server script permissions and preserves the value', async () => {
  const zone = makeTestZone();
  const delta = { kind: 'field' as const, field: 'ai' as const, value: { channels: { warmth: { name: 'Warmth' } } } };
  const scene = new SceneData(zone.entities);
  await expect(
    applyAuthorDelta(zone, scene, delta, {
      permissions: { ...allPermissions, scripts: false },
      account: 'owner',
    }),
  ).rejects.toThrow(/Requires script/);
  const result = await applyAuthorDelta(zone, scene, delta, {
    permissions: allPermissions,
    account: 'owner',
  });
  expect(result.zone.ai?.channels?.warmth.name).toBe('Warmth');
});

test('remote entity and prefab mutations enforce AI permissions without blocking passive affordance edits', async () => {
  const zone = makeTestZone();
  zone.ai = {
    channels: { warmth: { name: 'Warmth' } },
    behaviours: { smith: { actions: [] } },
  };
  const baseAi = { enabled: true, behaviour: 'smith', moveSpeed: 3 };
  zone.entities[0].ai = { ...baseAi };
  zone.entities[0].affordances = { warmth: 0.4 };
  zone.prefabs = {
    trap: {
      name: 'Trap',
      nodes: [{ ...entity('Trap'), id: 'trap_node', ai: { ...baseAi }, affordances: { warmth: 0.2 } }],
    },
  };
  const noScripts = { ...allPermissions, scripts: false };
  const applyEntity = (upsert: Entity[], permissions: WorldPermissionSet = noScripts) =>
    applyAuthorDelta(
      zone,
      new SceneData(zone.entities),
      { kind: 'entities', upsert },
      { permissions, account: 'editor' },
    );
  const target = zone.entities[0];

  await expect(
    applyEntity([{ ...target, transform: { ...target.transform, x: target.transform.x + 1 } }]),
  ).resolves.toBeDefined();
  await expect(applyEntity([{ ...target, affordances: { warmth: 0.7 } }])).resolves.toBeDefined();
  await expect(
    applyEntity([{ ...target, ai: { ...baseAi, moveSpeed: 5 } }]),
  ).rejects.toThrow(/Requires script/);
  await expect(applyEntity([{ ...target, ai: undefined }])).rejects.toThrow(/Requires script/);
  const added = entity('Added AI');
  added.ai = { enabled: true };
  await expect(applyEntity([added])).rejects.toThrow(/Requires script/);

  const prefabNode = zone.prefabs.trap.nodes[0];
  const applyPrefab = (
    node: Prefab['nodes'][number],
    permissions: WorldPermissionSet = noScripts,
  ) =>
    applyAuthorDelta(
      zone,
      new SceneData(zone.entities),
      {
        kind: 'prefabs',
        upsert: { trap: { name: 'Trap', nodes: [node] } },
      },
      { permissions, account: 'editor' },
    );
  await expect(applyPrefab({ ...prefabNode, name: 'Trap Renamed' })).resolves.toBeDefined();
  await expect(applyPrefab({ ...prefabNode, affordances: { warmth: 0.8 } })).resolves.toBeDefined();
  await expect(
    applyPrefab({ ...prefabNode, ai: { ...baseAi, moveSpeed: 7 } }),
  ).rejects.toThrow(/Requires script/);
  await expect(
    applyPrefab({ ...prefabNode, ai: undefined }),
  ).rejects.toThrow(/Requires script/);

  zone.prefabs.trap.nodes.push({ ...entity('Second'), id: 'trap_second', ai: { ...baseAi } });
  await expect(
    applyAuthorDelta(
      zone,
      new SceneData(zone.entities),
      { kind: 'prefabs', upsert: { trap: { name: 'Trap', nodes: [prefabNode] } } },
      { permissions: noScripts, account: 'editor' },
    ),
  ).rejects.toThrow(/Requires script/);
});

test('AI merges and serialization preserve false, zero, null and absent fields and reject reserved overlays', async () => {
  expect(() =>
    mergeAiDefinitions({ channels: { warmth: { name: 'A' } } }, { channels: { curiosity: { name: 'Shadow' } } }),
  ).toThrow(/reserved/);
  const merged = mergeAiDefinitions(
    { channels: { warmth: { name: 'A' } }, profiles: { p: { values: { warmth: 0 } } } },
    {
      channels: { heat: { name: 'B' } },
      profiles: { q: { values: { warmth: 0.25 } } },
      personalities: { bold: { traitBiases: { courage: 0 }, variation: 0 } },
    },
  )!;
  expect(merged.profiles?.p.values.warmth).toBe(0);
  expect(merged.personalities?.bold.traitBiases?.courage).toBe(0);
  expect(merged.personalities?.bold.variation).toBe(0);
  expect(merged.channels?.heat.name).toBe('B');
  const zone = makeTestZone();
  zone.entities[0].ai = {
    enabled: false,
    conspicuous: false,
    variation: 0,
    traitBiases: { courage: 0 },
  };
  const decoded = await decode(encode(zone));
  expect(decoded.entities[0].ai?.enabled).toBe(false);
  expect(decoded.entities[0].ai?.conspicuous).toBe(false);
  expect(decoded.entities[0].ai?.variation).toBe(0);
  expect(decoded.entities[0].ai?.traitBiases?.courage).toBe(0);
  expect(Object.hasOwn(decoded.entities[0].ai ?? {}, 'role')).toBe(false);
});

test('resolved AI validation covers RPG archetype configs and nested prefab nodes', () => {
  const zone = makeTestZone();
  expect(() =>
    validateZoneAi(zone, { agentConfigs: { 'rpg.npcs.guard': { behaviour: 'missing' } } }),
  ).toThrow(/unknown behaviour/);
  zone.prefabs = {
    trap: {
      name: 'Trap',
      nodes: [{ ...entity('Trap'), affordanceProfile: 'missing_profile' }],
    },
  };
  expect(() => validateZoneAi(zone)).toThrow(/unknown affordance profile/);
});
