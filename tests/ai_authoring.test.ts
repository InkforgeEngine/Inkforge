import { expect, test } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { entity, SceneData, type Prefab } from '../src/engine/scene';
import { decode, encode, makeZone, type Zone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import { createChannelInScope } from '../src/editor/aiAuthoring';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { parseCatalog } from '../src/engine/gameplay/catalog';
import { librariesFor, rememberLibraries, type GameLibrary } from '../src/engine/gameplay/library';
import { validateLibraryChange, validateZoneAi } from '../src/engine/ai/content';
import { parseAiDefinitions } from '../src/engine/ai/definitions';
import { AiReferenceError } from '../src/editor/aiAuthoring';
import {
  createAiDefinitionInScope,
  deleteAiDefinitionInScope,
  findAiDefinitionReferences,
  renameAiDefinitionInScope,
  updateAiDefinitionInScope,
} from '../src/editor/aiDefinitionsAuthoring';

const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();

function blank(): Zone {
  return makeZone(
    'M5 Test',
    {
      surfaces: ['grass'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 16, depth: 16 },
    { ...settings, range: 0, roughness: 0 },
  );
}

async function editor(zone: Zone, options?: ConstructorParameters<typeof Session>[7]) {
  const bridge = (await createLuaBridge()) as unknown as EngineBridge;
  const s = new Session(
    zone,
    new Modes(grants),
    bridge,
    bootstrap,
    {
      async save() {},
      async load() {
        return zone;
      },
    },
    () => {},
    undefined,
    options,
  );
  s.modeTo('editor');
  return {
    s,
    dispose() {
      s.dispose();
      bridge.close();
    },
  };
}

function validConsideration(id = 'comfortWorth') {
  return {
    name: 'Comfort worth',
    terms: [
      {
        input: { source: 'affordance', channel: 'comfort' },
        range: [0, 1],
        curve: { type: 'linear' },
      },
    ],
    weight: 25,
  };
}

function validAction(id = 'craft') {
  return {
    name: 'Craft',
    target: { kind: 'self' },
    scoring: { base: 1, considerations: [{ ref: 'comfortWorth' }] },
    steps: [{ kind: 'wait', seconds: 0.1 }],
  };
}

async function buildLocal() {
  const zone = blank();
  const entityNode = entity('Smith');
  zone.entities.push(entityNode);
  zone.scripts['main.lua'] = {
    kind: 'module',
    audience: 'server',
    defaults: {},
    source: 'local M = {}; function M.run(ctx) ctx:Done() end; return M',
  };
  const root = entity('Prefab Smith');
  const prefab: Prefab = { name: 'Smith Prefab', nodes: [root] };
  zone.prefabs.smith = prefab;
  zone.rpg = '{}';
  const { s, dispose } = await editor(zone);
  await createAiDefinitionInScope(s, 'local', 'personalities', 'bold', {
    name: 'Bold',
    traitBiases: { courage: 15 },
    variation: 0.5,
  });
  await createAiDefinitionInScope(s, 'local', 'considerations', 'comfortWorth', validConsideration());
  await createAiDefinitionInScope(s, 'local', 'actions', 'craft', validAction());
  await createAiDefinitionInScope(s, 'local', 'behaviours', 'smith', {
    name: 'Smith',
    defaultPersonality: 'bold',
    actions: [{ action: 'craft', weight: 2 }],
  });
  s.select(entityNode.id);
  s.edit({ ai: { enabled: true, behaviour: 'smith', personality: 'bold' } });
  root.ai = { enabled: true, behaviour: 'smith', personality: 'bold' };
  s.zone.rpg = JSON.stringify({
    player: {},
    items: {},
    powers: {},
    effects: {},
    rarities: {},
    classes: {},
    npcs: {
      smith: {
        name: 'Smith',
        ai: { enabled: true, behaviour: 'smith', personality: 'bold' },
      },
    },
  });
  return { s, dispose, entityNode, root };
}

test('M5 local AI definitions validate, persist and preserve ordered steps/conditions', async () => {
  const { s, dispose, entityNode } = await buildLocal();
  try {
    expect(s.zone.ai?.actions?.craft?.steps).toEqual([{ kind: 'wait', seconds: 0.1 }]);
    await updateAiDefinitionInScope(s, 'local', 'actions', 'craft', {
      ...validAction(),
      eligibility: { all: [{ fact: 'self.hpRatio', op: '>=', value: 0.25 }, { fact: 'target.hasAffordances', op: '==', value: true }] },
      steps: [
        { kind: 'face', toward: 'target' },
        { kind: 'animate', clip: 'Hammer', durationSec: 0.2 },
        { kind: 'interact', interaction: 'forge' },
        { kind: 'lua', module: 'main.lua', export: 'run' },
        { kind: 'wait', seconds: 0.05 },
      ],
    });
    expect(s.zone.ai?.actions?.craft?.steps).toHaveLength(5);
    const encoded = encode(s.zone);
    const restored = await decode(encoded);
    validateZoneAi(restored);
    expect(restored.ai?.actions?.craft?.eligibility).toEqual({
      all: [
        { fact: 'self.hpRatio', op: '>=', value: 0.25 },
        { fact: 'target.hasAffordances', op: '==', value: true },
      ],
    });
    expect(restored.entities.find((e) => e.id === entityNode.id)?.ai?.behaviour).toBe('smith');

    await expect(
      createAiDefinitionInScope(s, 'local', 'behaviours', 'Default', { actions: [] }),
    ).rejects.toThrow(/reserved/);
    await expect(
      updateAiDefinitionInScope(s, 'local', 'behaviours', 'Default', { actions: [] }),
    ).rejects.toThrow(/read-only/);
    await expect(
      createAiDefinitionInScope(s, 'local', 'personalities', 'bold', { name: 'Duplicate' }),
    ).rejects.toThrow(/already exists/);
    expect(() => parseAiDefinitions({ actions: { bad: validAction() } }, 'ai')).not.toThrow();
  } finally {
    dispose();
  }
});

test('M5 rename/delete updates definitions, agents, prefabs and RPG archetypes structurally', async () => {
  const { s, dispose, entityNode, root } = await buildLocal();
  try {
    const actionRefs = findAiDefinitionReferences(s, 'actions', 'craft');
    expect(actionRefs.some((ref) => ref.definitionId === 'smith')).toBe(true);

    await renameAiDefinitionInScope(s, 'local', 'actions', 'craft', 'forge');
    expect(s.zone.ai?.actions?.forge).toBeDefined();
    expect(s.zone.ai?.actions?.craft).toBeUndefined();
    expect(s.zone.ai?.behaviours?.smith?.actions).toEqual([{ action: 'forge', weight: 2 }]);

    await renameAiDefinitionInScope(s, 'local', 'considerations', 'comfortWorth', 'comfortValue');
    expect(s.zone.ai?.actions?.forge?.scoring.considerations).toEqual([{ ref: 'comfortValue' }]);
    expect(s.zone.ai?.considerations?.comfortValue).toBeDefined();

    await renameAiDefinitionInScope(s, 'local', 'personalities', 'bold', 'brave');
    expect(s.zone.ai?.behaviours?.smith?.defaultPersonality).toBe('brave');
    expect(s.zone.entities.find((e) => e.id === entityNode.id)?.ai?.personality).toBe('brave');
    expect(s.zone.prefabs.smith.nodes[0].ai?.personality).toBe('brave');
    expect(parseCatalog(s.zone.rpg!).npcs.smith.ai?.personality).toBe('brave');

    await renameAiDefinitionInScope(s, 'local', 'behaviours', 'smith', 'forger');
    expect(s.zone.entities.find((e) => e.id === entityNode.id)?.ai?.behaviour).toBe('forger');
    expect(s.zone.prefabs.smith.nodes[0].ai?.behaviour).toBe('forger');
    expect(parseCatalog(s.zone.rpg!).npcs.smith.ai?.behaviour).toBe('forger');

    await deleteAiDefinitionInScope(s, 'local', 'considerations', 'comfortValue');
    expect(s.zone.ai?.considerations?.comfortValue).toBeUndefined();
    expect(s.zone.ai?.actions?.forge?.scoring.considerations).toEqual([]);

    await deleteAiDefinitionInScope(s, 'local', 'actions', 'forge');
    expect(s.zone.ai?.behaviours?.forger?.actions).toEqual([]);

    await deleteAiDefinitionInScope(s, 'local', 'personalities', 'brave');
    expect(s.zone.ai?.behaviours?.forger?.defaultPersonality).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === entityNode.id)?.ai?.personality).toBeUndefined();
    expect(s.zone.prefabs.smith.nodes[0].ai?.personality).toBeUndefined();
    expect(parseCatalog(s.zone.rpg!).npcs.smith.ai?.personality).toBeUndefined();

    await deleteAiDefinitionInScope(s, 'local', 'behaviours', 'forger');
    expect(s.zone.entities.find((e) => e.id === entityNode.id)?.ai?.behaviour).toBeUndefined();
    expect(s.zone.prefabs.smith.nodes[0].ai?.behaviour).toBeUndefined();
    expect(parseCatalog(s.zone.rpg!).npcs.smith.ai?.behaviour).toBeUndefined();
  } finally {
    dispose();
  }
});

test('shared library validation rejects revisions that invalidate dependent RPG archetype AI references', () => {
  const libId = 'game:shared/rpg_ai_dependency';
  const baseLib: GameLibrary = {
    version: 1,
    id: libId,
    rpg: '{}',
    ai: { behaviours: { patrol: { name: 'Patrol', actions: [] } } },
  };
  const dependent = blank();
  dependent.libraryRefs = [libId];
  dependent.rpg = JSON.stringify({
    player: {},
    items: {},
    powers: {},
    effects: {},
    rarities: {},
    classes: {},
    npcs: {
      guard: {
        name: 'Guard',
        ai: { enabled: true, behaviour: 'patrol' },
      },
    },
  });
  expect(() =>
    validateLibraryChange(baseLib, [{ id: 'dependent', zone: dependent, libraries: [baseLib] }]),
  ).not.toThrow();
  const unsafe: GameLibrary = { ...baseLib, ai: { behaviours: {} } };
  expect(() =>
    validateLibraryChange(unsafe, [{ id: 'dependent', zone: dependent, libraries: [baseLib] }]),
  ).toThrow(/invalidates dependent Zone "dependent".*unknown behaviour/);
});

test('M5 fact-provider references rename safely, block deletion and shared edits stay in the owning library', async () => {
  const zone = blank();
  zone.scripts['ai/facts.lua'] = {
    kind: 'module',
    audience: 'server',
    defaults: {},
    source: 'local M = {}; function M.fact(ctx) return 1 end; return M',
  };
  const local = entity('Local Fact User');
  zone.entities.push(local);
  const libId = 'game:shared/m5_ai';
  const lib: GameLibrary = {
    version: 1,
    id: libId,
    name: 'Shared M5 AI',
    rpg: '{}',
    ai: {
      personalities: { calm: { name: 'Calm', traitBiases: { curiosity: -5 }, variation: 0.5 } },
    },
  };
  rememberLibraries(zone, [lib]);
  const writes: GameLibrary[] = [];
  const { s, dispose } = await editor(zone, {
    persistSharedLibrary: async (_session, _id, library) => {
      writes.push(structuredClone(library));
      rememberLibraries(zone, [library]);
      return { affectedZones: [] };
    },
  });
  try {
    await createAiDefinitionInScope(s, 'local', 'factProviders', 'warmthFact', {
      module: 'ai/facts.lua',
      export: 'fact',
      timeoutSec: 0.1,
    });
    await createAiDefinitionInScope(s, 'local', 'actions', 'readFact', {
      target: { kind: 'self' },
      eligibility: { fact: 'lua.warmthFact', op: '>=', value: 1 },
      scoring: { base: 1, considerations: [] },
      steps: [{ kind: 'wait', seconds: 0.1 }],
    });
    await renameAiDefinitionInScope(s, 'local', 'factProviders', 'warmthFact', 'heatFact');
    expect(s.zone.ai?.actions?.readFact?.eligibility).toEqual({
      fact: 'lua.heatFact',
      op: '>=',
      value: 1,
    });
    await expect(deleteAiDefinitionInScope(s, 'local', 'factProviders', 'heatFact')).rejects.toBeInstanceOf(
      AiReferenceError,
    );
    await updateAiDefinitionInScope(s, 'local', 'factProviders', 'heatFact', {
      module: 'ai/facts.lua',
      export: 'fact',
      timeoutSec: 0.2,
    });
    await expect(
      updateAiDefinitionInScope(s, 'local', 'factProviders', 'heatFact', {
        module: 'ai/facts.lua',
        export: 'fact',
        timeoutSec: 0.21,
      }),
    ).rejects.toThrow(/timeoutSec/);

    // Shared definition creation persists only the owning library.
    await createAiDefinitionInScope(s, libId, 'behaviours', 'sharedBehaviour', {
      name: 'Shared Behaviour',
      actions: [],
    });
    expect(librariesFor(s.zone)?.[0].ai?.behaviours?.sharedBehaviour).toBeDefined();
    expect(s.zone.ai?.behaviours?.sharedBehaviour).toBeUndefined();
    expect(writes.length).toBeGreaterThan(0);
    // A local consumer blocks renaming/deleting the shared definition.
    local.ai = { enabled: true, behaviour: 'sharedBehaviour' };
    s.scene = new SceneData(s.zone.entities);
    await expect(
      renameAiDefinitionInScope(s, libId, 'behaviours', 'sharedBehaviour', 'renamedShared'),
    ).rejects.toBeInstanceOf(AiReferenceError);
    local.ai = { enabled: false };
    s.scene = new SceneData(s.zone.entities);
    const renamed = await renameAiDefinitionInScope(
      s,
      libId,
      'behaviours',
      'sharedBehaviour',
      'renamedShared',
    );
    expect(renamed.library?.ai?.behaviours?.renamedShared).toBeDefined();
    expect(librariesFor(s.zone)?.[0].ai?.behaviours?.renamedShared).toBeDefined();
    expect(s.zone.ai?.behaviours?.renamedShared).toBeUndefined();
  } finally {
    dispose();
  }
});

test('M5 authored custom channel, action, behaviour, no-archetype entity, save/reload and playtest execution', async () => {
  const zone = blank();
  zone.terrain.heights.fill(0);
  zone.terrain.materials.fill(0);
  zone.scripts['ai/warm.lua'] = {
    kind: 'module',
    audience: 'server',
    defaults: {},
    source: `
      local W = {}
      function W.run(ctx)
        World.Log("M5_WARM_CALLBACK:" .. tostring(ctx.actionId) .. ":" .. tostring(ctx.executionId))
        ctx:Done("ok")
      end
      return W
    `,
  };
  const seeker = entity('Seeker', { x: 4, z: 4 });
  const campfire = entity('Campfire', { x: 7, z: 4 });
  zone.entities.push(seeker, campfire);
  const saved = new Map<string, Blob>();
  const openSession = async (z: Zone) => {
    const bridge = (await createLuaBridge()) as unknown as EngineBridge;
    const s = new Session(
      z,
      new Modes(grants),
      bridge,
      bootstrap,
      {
        async save(value) {
          saved.set(value.id, encode(value));
        },
        async load(id) {
          const blob = saved.get(id);
          if (!blob) throw Error('No saved zone ' + id);
          return decode(blob);
        },
      },
      () => {},
      undefined,
    );
    s.modeTo('editor');
    return {
      s,
      dispose() {
        s.dispose();
        bridge.close();
      },
    };
  };
  const first = await openSession(zone);
  try {
    await createChannelInScope(first.s, 'local', 'warmth', {
      name: 'Warmth',
      description: 'Thermal comfort opportunity',
    });
    await createAiDefinitionInScope(first.s, 'local', 'considerations', 'warmWorth', {
      name: 'Warmth worth',
      terms: [
        {
          input: { source: 'affordance', channel: 'warmth' },
          range: [0, 1],
          curve: { type: 'linear' },
        },
      ],
      weight: 50,
    });
    await createAiDefinitionInScope(first.s, 'local', 'actions', 'warmUp', {
      name: 'Warm Up',
      target: { kind: 'entity', source: 'perceived', range: 12, stopDistance: 1.2 },
      eligibility: { fact: 'target.affordance.warmth', op: '>=', value: 0.8 },
      scoring: { base: 0, considerations: [{ ref: 'warmWorth' }] },
      steps: [
        { kind: 'face', toward: 'target' },
        { kind: 'wait', seconds: 0.05 },
        { kind: 'lua', module: 'ai/warm.lua', export: 'run', timeoutSec: 1 },
      ],
    });
    await createAiDefinitionInScope(first.s, 'local', 'behaviours', 'seekWarm', {
      name: 'Seek Warmth',
      actions: [{ action: 'warmUp' }],
    });
    first.s.editId(campfire.id, { affordances: { warmth: 0.95 } });
    first.s.editId(seeker.id, {
      ai: { enabled: true, behaviour: 'seekWarm', decisionCooldown: 0.05, sightRadius: 20 },
    });
    expect(seeker.npc).toBeUndefined();
    await first.s.save();
    expect(saved.has(zone.id)).toBe(true);
  } finally {
    first.dispose();
  }

  const restored = await decode(saved.get(zone.id)!);
  validateZoneAi(restored);
  expect(restored.ai?.channels?.warmth?.name).toBe('Warmth');
  expect(restored.ai?.behaviours?.seekWarm?.actions).toEqual([{ action: 'warmUp' }]);
  expect(restored.entities.find((e) => e.id === campfire.id)?.affordances?.warmth).toBe(0.95);
  expect(restored.entities.find((e) => e.id === seeker.id)?.npc).toBeUndefined();

  const second = await openSession(restored);
  try {
    second.s.modeTo('playtest');
    const sim = second.s.sim;
    expect(sim).toBeDefined();
    sim!.ai.setDiagnostics(seeker.id, true);
    for (let i = 0; i < 80; i++) {
      sim!.update(0.05);
      await new Promise((r) => setTimeout(r, 0));
      const logs = second.s.logs.join('\n');
      if (logs.includes('M5_WARM_CALLBACK:')) break;
    }
    const logs = second.s.logs.join('\n');
    expect(logs).toContain('M5_WARM_CALLBACK:warmUp:');
    const agent = sim!.ai.getAgent(seeker.id);
    expect(agent).toBeDefined();
    expect(agent?.resolved.actionBindings[0]?.action).toBe('warmUp');
    expect(agent?.traits).toBeDefined();
    expect(second.s.mode === 'playtest').toBe(true);
    // Let the final Lua completion transition settle and finish the action normally.
    for (let i = 0; i < 8; i++) sim!.update(0.05);
    const finalDiag = sim!.ai.getDiagnostics(seeker.id) as { lastResult?: { outcome?: string }; counters?: { actionsCompleted?: number } } | undefined;
    expect(finalDiag?.lastResult?.outcome === 'completed' || (finalDiag?.counters?.actionsCompleted ?? 0) > 0).toBe(true);
  } finally {
    second.s.modeTo('editor');
    second.dispose();
  }
});
