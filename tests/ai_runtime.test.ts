import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { entity, SceneData } from '../src/engine/scene';
import { makeZone, type Zone } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { Simulation } from '../src/engine/simulation';
import { createClock } from '../src/scripting/clock';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { effectiveAiDefinitions, parseAiDefinitions, type AiDefinitions } from '../src/engine/ai/definitions';
import { resolveAgentConfiguration } from '../src/engine/ai/agentConfig';
import {
  applyActionWeight,
  evaluateConsiderationDefinition,
  normalizeResponseCurve,
  scoreAction,
} from '../src/engine/ai/evaluation';
import { FactBag } from '../src/engine/ai/factBag';
import { NpcMind } from '../src/engine/ai/mind';
import { generateCandidates, type CandidateBudget } from '../src/engine/ai/candidates';
import type { AiAgentDiagnostics } from '../src/engine/ai/simulation';
import type { SavedNpcState } from '../src/engine/ai/types';

const luaRoot = join(import.meta.dir, '../src/scripting/lua');
const sceneLua = readFileSync(join(luaRoot, 'engine/scene.lua'), 'utf8');
const stdlibModules: Record<string, string> = {};
(function walk(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.lua')) {
      const rel = relative(luaRoot, full).replaceAll('\\', '/');
      if (rel !== 'engine/scene.lua') stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
    }
  }
})(luaRoot);

const library = {
  surfaces: ['grass'].map((id) => ({ id, name: id, role: 'base' as const, faces: {} })),
  images: {},
};

function flatZone(name: string, width = 64, depth = 64): Zone {
  const grid = { ...defaults, width, depth };
  const terrain = new Terrain(grid);
  terrain.heights.fill(0);
  terrain.materials.fill(0);
  return makeZone(name, library, grid, settings, terrain);
}

const yieldTurn = () => new Promise((r) => setTimeout(r, 0));

async function createSim(zone: Zone, initialNpcState?: Record<string, SavedNpcState>) {
  const bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
    { EngineInfo: ENGINE_INFO },
    {
      wasmUri: join(import.meta.dir, '../node_modules/wasmoon/dist/glue.wasm'),
      functionTimeout: 1000,
      enableProxy: false,
      bindings: [jsonBindings],
    },
  );
  const clock = createClock();
  bridge.setGlobal('Clock', {
    now: clock.getClockTime,
    after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
    every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
    onTick: (f: (dt: number) => void) => clock.onTick(f),
    cancel: clock.cancelTimer,
  });
  const logs: string[] = [];
  const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
    side: 'server',
    clock,
    stdlibModules,
    initialNpcState,
  });
  return { bridge, clock, logs, sim };
}

async function tick(sim: Simulation, updates: number, dt = 0.05) {
  for (let i = 0; i < updates; i++) {
    sim.update(dt);
    await yieldTurn();
  }
}

function baseDefinitions(ai: AiDefinitions): AiDefinitions {
  return parseAiDefinitions(ai, 'zone.ai');
}

test('configuration precedence preserves explicit null clearing and entity-neutral AI', () => {
  const zone = flatZone('ConfigZone');
  zone.ai = baseDefinitions({
    personalities: { bold: { traitBiases: { courage: 20 }, variation: 0 } },
    behaviours: {
      scout: {
        defaults: { moveSpeed: 2, sightRadius: 25 },
        defaultPersonality: 'bold',
        actions: [{ action: 'Idle' }],
      },
      idle: { actions: [{ action: 'Idle' }] },
    },
  });
  const e = entity('Config'); // No RPG archetype.
  const arch = { enabled: true, behaviour: 'scout', moveSpeed: 3, sightRadius: 12, traitBiases: { curiosity: 5 } } as const;
  const resolved = resolveAgentConfiguration(e, zone, arch, { moveSpeed: 5 });
  expect(resolved.config.enabled).toBe(true);
  expect(resolved.config.behaviour).toBe('scout');
  expect(resolved.config.moveSpeed).toBe(5); // runtime > archetype > behaviour default
  expect(resolved.config.sightRadius).toBe(12); // archetype > behaviour default
  expect(resolved.config.personality).toBe('bold');
  expect(resolved.config.traitBiases).toEqual({ courage: 20, curiosity: 5 });
  expect(resolved.config.variation).toBe(0);

  // Explicit null clears inherited references; explicit disabling wins.
  e.ai = { enabled: false, behaviour: null, personality: null, moveSpeed: 4 };
  const cleared = resolveAgentConfiguration(e, zone, arch);
  expect(cleared.config.enabled).toBe(false);
  expect(cleared.config.behaviour).toBeNull();
  expect(cleared.config.personality).toBeNull();
  expect(cleared.behaviourDefinition).toBeUndefined();
  expect(cleared.actionBindings).toEqual([]);

  // AI enabled without an RPG archetype is valid; explicit null on a referenced
  // behaviour does not silently restore the engine default.
  const plain = entity('Plain');
  plain.ai = { enabled: true, behaviour: null };
  const noBehaviour = resolveAgentConfiguration(plain, zone);
  expect(noBehaviour.config.enabled).toBe(true);
  expect(noBehaviour.config.behaviour).toBeNull();
  const defaultsOnly = resolveAgentConfiguration(entity('Defaulted'), zone);
  expect(defaultsOnly.config.behaviour).toBe('Default');
  expect(defaultsOnly.actionBindings.length).toBeGreaterThan(3);

  const disabled = entity('Disabled');
  disabled.ai = { enabled: false };
  const off = resolveAgentConfiguration(disabled, zone, { enabled: true, behaviour: 'scout' });
  expect(off.config.enabled).toBe(false);
});

test('personality rolls are stable for identical ids and restore persisted traits instead of rerolling', async () => {
  const zone = flatZone('TraitsZone');
  zone.ai = baseDefinitions({
    personalities: { bold: { traitBiases: { courage: 20 }, variation: 0.5 } },
    behaviours: { scout: { defaultPersonality: 'bold', actions: [{ action: 'Idle' }] } },
  });
  const e = entity('Stable Scout', { x: 10, z: 10 });
  e.ai = { enabled: true, behaviour: 'scout' };
  zone.entities.push(e);
  const first = await createSim(zone);
  await tick(first.sim, 2);
  const saved = first.sim.exportNpcState();
  const firstTraits = first.sim.ai.getAgent(e.id)?.traits;
  first.sim.dispose();
  first.bridge.close();
  expect(firstTraits).toBeDefined();
  expect(firstTraits).toEqual({
    greed: expect.any(Number),
    curiosity: expect.any(Number),
    industrious: expect.any(Number),
    courage: expect.any(Number),
    patience: expect.any(Number),
    teamwork: expect.any(Number),
  });

  const second = await createSim(zone);
  await tick(second.sim, 2);
  expect(second.sim.ai.getAgent(e.id)?.traits).toEqual(firstTraits);
  second.sim.dispose();
  second.bridge.close();

  const persisted = { ...saved, [e.id]: { ...saved[e.id], traits: { ...saved[e.id].traits, courage: 11 } } };
  const third = await createSim(zone, persisted);
  await tick(third.sim, 1);
  expect(third.sim.ai.getAgent(e.id)?.traits.courage).toBe(11);
  third.sim.dispose();
  third.bridge.close();
});

test('consideration curves, composite operators, weights and missing-fact semantics are finite and deterministic', () => {
  expect(normalizeResponseCurve({ type: 'linear' }, 0.25)).toBeCloseTo(0.25);
  expect(normalizeResponseCurve({ type: 'inverse' }, 0.25)).toBeCloseTo(0.75);
  expect(normalizeResponseCurve({ type: 'power', exponent: 2 }, 0.5)).toBeCloseTo(0.25);
  expect(normalizeResponseCurve({ type: 'smoothstep' }, 0.5)).toBeCloseTo(0.5);
  expect(normalizeResponseCurve({ type: 'threshold', threshold: 0.4, below: 0, above: 1 }, 0.3)).toBe(0);
  expect(normalizeResponseCurve({ type: 'threshold', threshold: 0.4, below: 0, above: 1 }, 0.7)).toBe(1);

  const facts = new FactBag();
  facts.set('self.hpRatio', 0.25);
  const ctx = {
    traits: { greed: 50, curiosity: 80, industrious: 60, courage: 30, patience: 70, teamwork: 40 },
    emotion: { stress: 0.2, excitement: 0.1, frustration: 0.3, boredom: 0.4 },
    hpRatio: 0.25,
    distance: 5,
    targetAffordances: { warmth: 0.8, comfort: 0.5, social: 1 },
    memory: { at: 1, kind: 'danger', salience: 0.9, tags: ['threat'] },
    facts,
    now: 5,
  };
  const composite = evaluateConsiderationDefinition(
    {
      terms: [
        { input: { source: 'affordance', channel: 'warmth' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'affordance', channel: 'comfort' }, range: [0, 1], curve: { type: 'linear' } },
      ],
      operator: 'sum',
      weight: 2,
    },
    ctx,
  );
  expect(composite.contribution).toBeCloseTo((0.8 + 0.5) * 2);
  for (const operator of ['product', 'min', 'max'] as const) {
    const value = evaluateConsiderationDefinition(
      {
        terms: [
          { input: { source: 'health' }, range: [0, 1], curve: { type: 'inverse' } },
          { input: { source: 'emotion', emotion: 'boredom' }, range: [0, 1], curve: { type: 'linear' } },
        ],
        operator,
        weight: 1,
      },
      ctx,
    ).contribution;
    expect(Number.isFinite(value)).toBe(true);
  }
  expect(
    evaluateConsiderationDefinition(
      {
        terms: [
          { input: { source: 'health' }, range: [0, 1], curve: { type: 'inverse' } },
          { input: { source: 'emotion', emotion: 'boredom' }, range: [0, 1], curve: { type: 'linear' } },
        ],
        operator: 'product',
        weight: 1,
      },
      ctx,
    ).contribution,
  ).toBeCloseTo(0.75 * 0.4);

  // Missing facts do not satisfy thresholds and do not produce NaN.
  const missing = evaluateConsiderationDefinition(
    {
      terms: [{ input: { source: 'fact', key: 'missing' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: 10,
    },
    ctx,
  );
  expect(missing.contribution).toBe(0);
  expect(facts.evaluate({ fact: 'missing', op: '>=', value: 0 })).toBe(false);
  expect(facts.evaluate({ fact: 'missing', op: 'exists' })).toBe(false);
  facts.set('falseFlag', false);
  expect(facts.evaluate({ fact: 'falseFlag', op: '==', value: 0 })).toBe(false);
  expect(facts.evaluate({ fact: 'falseFlag', op: '==', value: false })).toBe(true);
  facts.set('zero', 0);
  expect(facts.evaluate({ fact: 'zero', op: '==', value: 0 })).toBe(true);
  facts.set('bad', 'not-a-number');
  expect(facts.evaluate({ fact: 'bad', op: '>=', value: 0 })).toBe(false);

  // Package weight scaling never makes a negative score more attractive when reduced.
  expect(applyActionWeight(10, 0.5)).toBe(5);
  expect(applyActionWeight(10, 2)).toBe(20);
  expect(applyActionWeight(-10, 0.5)).toBe(-20);
  expect(applyActionWeight(-10, 2)).toBe(-5);
  expect(applyActionWeight(-10, 0)).toBe(Number.NEGATIVE_INFINITY);

  const definitions = effectiveAiDefinitions({
    considerations: {
      comfort: {
        terms: [{ input: { source: 'affordance', channel: 'comfort' }, range: [0, 1], curve: { type: 'linear' } }],
        weight: 2,
      },
    },
  });
  const action = {
    target: { kind: 'self' as const },
    scoring: { base: 5, considerations: [{ ref: 'comfort', weight: 3 }] },
    steps: [],
  };
  const scored = scoreAction(action, ctx, definitions);
  expect(scored.rawScore).toBeCloseTo(5 + 0.5 * 2 * 3);
  expect(Object.hasOwn(scored, 'breakdown')).toBe(true);
  expect(scored.breakdown).toBeUndefined();
});

test('custom affordance channel considerations select between authored actions', async () => {
  const zone = flatZone('CustomChannelZone');
  zone.ai = baseDefinitions({
    channels: { glow: { name: 'Glow' } },
    considerations: {
      glowNeed: {
        terms: [{ input: { source: 'affordance', channel: 'glow' }, range: [0, 1], curve: { type: 'linear' } }],
        weight: 100,
      },
    },
    actions: {
      SeekGlow: {
        name: 'Seek Glow',
        target: { kind: 'self' },
        scoring: { base: 1, considerations: [{ ref: 'glowNeed' }] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
      Rest: {
        name: 'Rest',
        target: { kind: 'self' },
        scoring: { base: 50, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
    },
    behaviours: { glow: { actions: [{ action: 'SeekGlow' }, { action: 'Rest' }] } },
    factProviders: {},
  });
  const e = entity('Glowling', { x: 5, z: 5 });
  e.ai = { enabled: true, behaviour: 'glow', softmaxTemperature: 0.01, decisionCooldown: 0.1 };
  e.affordances = { glow: 0.9 };
  zone.entities.push(e);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 24);
    const diag = sim.ai.getDiagnostics(e.id) as AiAgentDiagnostics | undefined;
    expect(diag?.lastDecision?.selected?.actionId).toBe('SeekGlow');
    expect(diag?.lastDecision?.candidates.some((c) => c.actionId === 'SeekGlow' && c.score > 80)).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('Lua action callbacks run sync and deferred, time out, cancel cleanly and ignore late Done', async () => {
  const zone = flatZone('LuaCallbackZone');
  zone.scripts = {
    'ai/callbacks.lua': {
      kind: 'module',
      audience: 'server',
      defaults: {},
      source: `
        local C = {}
        function C.sync(ctx)
          World.Log("SYNC:" .. tostring(ctx.actionId) .. ":" .. tostring(ctx.args.amount))
          ctx:Done("ok")
        end
        function C.deferred(ctx)
          World.Log("DEFER_START")
          ctx:Defer()
          ctx:OnCancel(function(reason) World.Log("DEFER_CANCEL:" .. tostring(reason)) end)
          Clock.after(0.08, function() World.Log("DEFER_DONE:" .. tostring(ctx:Done("ok"))) end)
        end
        function C.stuck(ctx)
          ctx:Defer()
          -- never completes; timeout cancellation must invoke OnCancel
          ctx:OnCancel(function(reason) World.Log("STUCK_CANCEL:" .. tostring(reason)) end)
          World.Log("STUCK_START")
        end
        function C.cancelAndLate(ctx)
          ctx:Defer()
          World.Log("LATE_START")
          ctx:OnCancel(function(reason) World.Log("LATE_CANCEL:" .. tostring(reason)) end)
          Clock.after(0.5, function()
            World.Log("LATE_DONE:" .. tostring(ctx:Done("late")))
          end)
        end
        return C
      `,
    },
  };
  zone.ai = baseDefinitions({
    actions: {
      SyncAction: {
        target: { kind: 'self' },
        scoring: { base: 30, considerations: [] },
        steps: [{ kind: 'lua', module: 'ai/callbacks.lua', export: 'sync', args: { amount: 3 } }],
      },
      DeferredAction: {
        target: { kind: 'self' },
        scoring: { base: 30, considerations: [] },
        steps: [{ kind: 'lua', module: 'ai/callbacks.lua', export: 'deferred', timeoutSec: 0.5 }],
      },
      StuckAction: {
        target: { kind: 'self' },
        scoring: { base: 50, considerations: [] },
        steps: [{ kind: 'lua', module: 'ai/callbacks.lua', export: 'stuck', timeoutSec: 0.05 }],
      },
      LateAction: {
        target: { kind: 'self' },
        scoring: { base: 60, considerations: [] },
        steps: [{ kind: 'lua', module: 'ai/callbacks.lua', export: 'cancelAndLate', timeoutSec: 2 }],
      },
    },
    behaviours: {
      sync: { actions: [{ action: 'SyncAction' }] },
      deferred: { actions: [{ action: 'DeferredAction' }] },
      stuck: { actions: [{ action: 'StuckAction' }] },
      late: { actions: [{ action: 'LateAction' }] },
    },
  });
  const syncEntity = entity('SyncLua', { x: 4, z: 4 });
  syncEntity.ai = { enabled: true, behaviour: 'sync', decisionCooldown: 0.1 };
  const deferEntity = entity('DeferLua', { x: 8, z: 4 });
  deferEntity.ai = { enabled: true, behaviour: 'deferred', decisionCooldown: 0.1 };
  const stuck = entity('StuckLua', { x: 12, z: 4 });
  stuck.ai = { enabled: true, behaviour: 'stuck', decisionCooldown: 0.1 };
  const late = entity('LateLua', { x: 16, z: 4 });
  late.ai = { enabled: true, behaviour: 'late', decisionCooldown: 0.1 };
  zone.entities.push(syncEntity, deferEntity, stuck, late);
  const { bridge, sim, logs } = await createSim(zone);
  try {
    let lateRemoved = false;
    for (let i = 0; i < 30; i++) {
      await tick(sim, 1);
      // Cancel the late callback as soon as its action has actually started,
      // independent of how many ticks other callbacks take to settle.
      if (!lateRemoved && logs.some((l) => l.includes('LATE_START'))) {
        sim.replicate([], [late.id]);
        lateRemoved = true;
      }
      if (
        logs.some((l) => l.includes('SYNC:SyncAction:3')) &&
        logs.some((l) => l.includes('DEFER_DONE:true')) &&
        logs.some((l) => l.includes('STUCK_CANCEL:')) &&
        lateRemoved
      ) {
        break;
      }
    }
    expect(lateRemoved).toBe(true);
    expect(logs.some((l) => l.includes('SYNC:SyncAction:3'))).toBe(true);
    expect(logs.some((l) => l.includes('DEFER_START'))).toBe(true);
    expect(logs.some((l) => l.includes('DEFER_DONE:true'))).toBe(true);
    expect(logs.some((l) => l.includes('STUCK_START'))).toBe(true);
    expect(logs.some((l) => l.includes('STUCK_CANCEL:timeout')) || logs.some((l) => l.includes('STUCK_CANCEL:cancelled'))).toBe(true);
    expect(logs.some((l) => l.includes('LATE_START'))).toBe(true);

    // The deferred callback was removed at LATE_START; the later timer must
    // still execute against the cancelled context without completing anything.
    for (let i = 0; i < 15 && !logs.some((l) => l.includes('LATE_DONE:false')); i++) {
      await tick(sim, 1);
    }
    expect(logs.some((l) => l.includes('LATE_CANCEL:entity-destroyed'))).toBe(true);
    expect(logs.some((l) => l.includes('LATE_DONE:false'))).toBe(true);
    expect(sim.ai.getAgent(late.id)).toBeUndefined();
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('read-only Lua fact providers are bounded, cached per candidate and cannot access mutation globals', async () => {
  const zone = flatZone('FactProviderZone');
  zone.scripts = {
    'ai/facts.lua': {
      kind: 'module',
      audience: 'server',
      defaults: {},
      source: `
        local F = {}
        function F.magic(ctx)
          if World or InkforgeHost or require or Clock or Net then
            if World and World.Log then World.Log("MUTATION_ATTEMPT") end
            return 999
          end
          return 7
        end
        function F.hang(ctx)
          while true do end
        end
        return F
      `,
    },
  };
  zone.ai = baseDefinitions({
    factProviders: {
      magic: { module: 'ai/facts.lua', export: 'magic', timeoutSec: 0.2 },
      hang: { module: 'ai/facts.lua', export: 'hang', timeoutSec: 0.05 },
    },
    actions: {
      Magic: {
        target: { kind: 'self' },
        eligibility: { fact: 'lua.magic', op: '==', value: 7 },
        scoring: {
          base: 1,
          considerations: [
            {
              terms: [{ input: { source: 'fact', key: 'lua.magic' }, range: [0, 10], curve: { type: 'linear' } }],
              weight: 10,
            },
          ],
        },
        steps: [{ kind: 'wait', seconds: 0.1 }],
      },
      Hang: {
        target: { kind: 'self' },
        eligibility: { fact: 'lua.hang', op: '==', value: 1 },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.1 }],
      },
    },
    behaviours: { facts: { actions: [{ action: 'Magic' }, { action: 'Hang' }] } },
  });
  const e = entity('FactUser', { x: 5, z: 5 });
  e.ai = { enabled: true, behaviour: 'facts', decisionCooldown: 0.1, softmaxTemperature: 0.01 };
  zone.entities.push(e);
  const { bridge, sim, logs } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 24);
    const diag = sim.ai.getDiagnostics(e.id) as AiAgentDiagnostics | undefined;
    expect(diag?.lastDecision?.selected?.actionId).toBe('Magic');
    expect(diag?.lastDecision?.luaFactCalls).toBeLessThanOrEqual(2);
    expect(logs.some((l) => l.includes('MUTATION_ATTEMPT'))).toBe(false);
    // The hanging provider is bounded; its ineligible candidate must not win over Magic.
    expect(diag?.lastDecision?.candidates.some((c) => c.actionId === 'Hang')).toBe(false);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('action runner composes navigate, face, animate, specific interaction and task timeout; external locomotion stays hands-off', async () => {
  const zone = flatZone('RunnerZone');
  const target = entity('Anvil', { x: 10, z: 5 });
  target.interactions = [
    { id: 'forge', label: 'Forge' },
    { id: 'inspect', label: 'Inspect' },
  ];
  target.scripts = [{ script: 'anvil.lua', props: {} }];
  zone.entities.push(target);
  zone.scripts = {
    'anvil.lua': {
      kind: 'behaviour',
      audience: 'server',
      defaults: {},
      source: `
        local A = {}
        function A:OnReady()
          self.entity:Connect("interacted", function(actor, action)
            World.Log("INTERACT:" .. tostring(action))
          end)
        end
        return A
      `,
    },
  };
  zone.ai = baseDefinitions({
    channels: { forge: { name: 'Forge' } },
    actions: {
      ForgeAnvil: {
        name: 'Forge',
        target: { kind: 'entity', source: 'perceived', range: 12, stopDistance: 1.8 },
        scoring: { base: 30, considerations: [] },
        steps: [
          { kind: 'navigate', to: 'target' },
          { kind: 'face', toward: 'target' },
          { kind: 'animate', clip: 'Hammer', durationSec: 0.12 },
          { kind: 'interact', interaction: 'forge' },
          { kind: 'wait', seconds: 0.05 },
        ],
      },
      Ambiguous: {
        target: { kind: 'entity', source: 'perceived', range: 2, stopDistance: 1.8 },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'interact' }],
      },
    },
    behaviours: { forge: { actions: [{ action: 'ForgeAnvil' }] } },
  });
  const smith = entity('Smith', { x: 5, z: 5 });
  smith.ai = { enabled: true, behaviour: 'forge', decisionCooldown: 0.1, sightRadius: 20 };
  zone.entities.push(smith);
  const { bridge, sim, logs } = await createSim(zone);
  try {
    await tick(sim, 80);
    expect(logs.some((l) => l.includes('INTERACT:forge'))).toBe(true);
    expect(logs.some((l) => l.includes('INTERACT:inspect'))).toBe(false);
    expect(Math.hypot(sim.scene.position(smith.id).x - 10, sim.scene.position(smith.id).z - 5)).toBeLessThanOrEqual(1.9);
  } finally {
    sim.dispose();
    bridge.close();
  }

  const zone2 = flatZone('ExternalLocoZone');
  const bot = entity('Externally DrivBot', { x: 4, z: 4 });
  bot.ai = { enabled: true, behaviour: 'Default', useBuiltInLocomotion: false, decisionCooldown: 0.2 };
  zone2.entities.push(bot);
  const second = await createSim(zone2);
  try {
    await tick(second.sim, 20);
    expect(second.sim.navDirector?.state(bot.id)).toBeUndefined();
    expect(Math.hypot(second.sim.scene.position(bot.id).x - 4, second.sim.scene.position(bot.id).z - 4)).toBe(0);
  } finally {
    second.sim.dispose();
    second.bridge.close();
  }
});

test('interruption policy honours switch thresholds, does not restart the active action, and cancelWhen interrupts', async () => {
  const zone = flatZone('InterruptZone');
  zone.ai = baseDefinitions({
    considerations: {
      missingHealth: {
        terms: [{ input: { source: 'health' }, range: [0, 1], curve: { type: 'inverse' } }],
        weight: 100,
      },
    },
    actions: {
      LongWait: {
        name: 'LongWait',
        target: { kind: 'self' },
        scoring: { base: 60, considerations: [] },
        steps: [{ kind: 'wait', seconds: 2 }],
        interruption: { allowInterruption: true, switchThreshold: 15, reevaluateAfterSec: 0.05 },
      },
      React: {
        name: 'React',
        target: { kind: 'self' },
        scoring: { base: 55, considerations: [{ ref: 'missingHealth' }] },
        steps: [{ kind: 'wait', seconds: 1.5 }],
      },
      GuardPost: {
        name: 'GuardPost',
        target: { kind: 'self' },
        eligibility: { fact: 'self.hpRatio', op: '>=', value: 0.5 },
        scoring: { base: 200, considerations: [] },
        steps: [{ kind: 'wait', seconds: 3 }],
        interruption: {
          allowInterruption: false,
          cancelWhen: { fact: 'self.hpRatio', op: '<', value: 0.5 },
          reevaluateAfterSec: 0.05,
        },
      },
    },
    behaviours: {
      reactive: { actions: [{ action: 'LongWait' }, { action: 'React' }] },
      guard: { actions: [{ action: 'GuardPost' }, { action: 'Idle' }] },
    },
  });
  const scout = entity('Reactive', { x: 6, z: 6 });
  scout.ai = { enabled: true, behaviour: 'reactive', decisionCooldown: 0.1, softmaxTemperature: 0.01 };
  const guard = entity('Guard', { x: 10, z: 6 });
  guard.ai = { enabled: true, behaviour: 'guard', decisionCooldown: 0.1, softmaxTemperature: 0.01 };
  zone.entities.push(scout, guard);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(scout.id, true);
    sim.ai.setDiagnostics(guard.id, true);
    const reactive = sim.ai.getAgent(scout.id)!;
    const guardAgent = sim.ai.getAgent(guard.id)!;
    for (let i = 0; i < 40; i++) {
      await tick(sim, 1);
      if (reactive.currentAction && guardAgent.currentAction) break;
    }
    expect(reactive.currentAction?.actionId).toBe('LongWait');
    const firstExecution = reactive.currentAction!.executionId;
    await tick(sim, 8);
    expect(reactive.currentAction?.executionId).toBe(firstExecution);
    expect(reactive.diagnostics?.counters.actionsStarted).toBe(1);

    reactive.hpRatio = 0.1;
    await tick(sim, 8);
    expect(reactive.currentAction?.actionId).toBe('React');
    expect(reactive.diagnostics?.counters.actionsInterrupted).toBe(1);
    expect(reactive.diagnostics?.lastResult?.reason).toBe('replaced');

    expect(guardAgent.currentAction?.actionId).toBe('GuardPost');
    guardAgent.hpRatio = 0.2;
    await tick(sim, 24);
    expect(guardAgent.diagnostics?.lastResult?.outcome).toBe('interrupted');
    expect(guardAgent.diagnostics?.lastResult?.reason).toBe('cancel-condition');
    expect(guardAgent.currentAction?.actionId).toBe('Idle');
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('two agents sharing action definitions select differently through personality, and weight zero excludes an action', async () => {
  const zone = flatZone('SharedDefinitionZone');
  zone.ai = baseDefinitions({
    channels: { warmth: { name: 'Warmth' } },
    personalities: {
      eager: { traitBiases: { curiosity: 50 }, variation: 0 },
      calm: { traitBiases: { curiosity: -40 }, variation: 0 },
    },
    considerations: {
      warmCuriosity: {
        terms: [
          { input: { source: 'affordance', channel: 'warmth' }, range: [0, 1], curve: { type: 'linear' } },
          { input: { source: 'trait', trait: 'curiosity' }, range: [0, 100], curve: { type: 'linear' } },
        ],
        operator: 'product',
        weight: 200,
      },
    },
    actions: {
      SeekWarmth: {
        name: 'SeekWarmth',
        target: { kind: 'self' },
        scoring: { base: 0, considerations: [{ ref: 'warmCuriosity' }] },
        steps: [{ kind: 'wait', seconds: 0.4 }],
      },
      StayPut: {
        name: 'StayPut',
        target: { kind: 'self' },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.4 }],
      },
      Excluded: {
        name: 'Excluded',
        target: { kind: 'self' },
        scoring: { base: 1000, considerations: [] },
        steps: [],
      },
    },
    behaviours: {
      shared: {
        actions: [
          { action: 'SeekWarmth' },
          { action: 'StayPut' },
          { action: 'Excluded', weight: 0 },
        ],
      },
    },
  });
  const eager = entity('Eager', { x: 4, z: 4 });
  eager.ai = { enabled: true, behaviour: 'shared', personality: 'eager', decisionCooldown: 0.1, softmaxTemperature: 0.01 };
  eager.affordances = { warmth: 0.9 };
  const calm = entity('Calm', { x: 8, z: 4 });
  calm.ai = { enabled: true, behaviour: 'shared', personality: 'calm', decisionCooldown: 0.1, softmaxTemperature: 0.01 };
  calm.affordances = { warmth: 0.9 };
  zone.entities.push(eager, calm);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(eager.id, true);
    sim.ai.setDiagnostics(calm.id, true);
    await tick(sim, 24);
    const eagerDiag = sim.ai.getDiagnostics(eager.id) as AiAgentDiagnostics | undefined;
    const calmDiag = sim.ai.getDiagnostics(calm.id) as AiAgentDiagnostics | undefined;
    expect(eagerDiag?.lastDecision?.selected?.actionId).toBe('SeekWarmth');
    expect(calmDiag?.lastDecision?.selected?.actionId).toBe('StayPut');
    expect(eagerDiag?.lastDecision?.candidates.some((c) => c.actionId === 'Excluded')).toBe(false);
    expect(calmDiag?.lastDecision?.candidates.some((c) => c.actionId === 'Excluded')).toBe(false);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('action timeouts, target destruction and ambiguous interactions fail deterministically', async () => {
  const zone = flatZone('FailureZone');
  const ambiguous = entity('Anvil', { x: 7, z: 5 });
  ambiguous.affordances = { interaction: 0.9 };
  ambiguous.interactions = [
    { id: 'forge', label: 'Forge' },
    { id: 'inspect', label: 'Inspect' },
  ];
  zone.entities.push(ambiguous);
  zone.ai = baseDefinitions({
    actions: {
      Ambiguous: {
        target: { kind: 'entity', source: 'perceived', range: 30, stopDistance: 1.8 },
        scoring: { base: 200, considerations: [] },
        steps: [{ kind: 'interact' }],
      },
    },
    behaviours: { ambiguous: { actions: [{ action: 'Ambiguous' }] } },
  });
  const actor = entity('Actor', { x: 5, z: 5 });
  actor.ai = { enabled: true, behaviour: 'ambiguous', decisionCooldown: 0.1, sightRadius: 20 };
  zone.entities.push(actor);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(actor.id, true);
    await tick(sim, 20);
    expect((sim.ai.getDiagnostics(actor.id) as AiAgentDiagnostics | undefined)?.lastResult).toMatchObject({
      outcome: 'failed',
      reason: 'ambiguous-interaction',
    });
  } finally {
    sim.dispose();
    bridge.close();
  }

  const zoneTimeout = flatZone('TimeoutZone');
  zoneTimeout.ai = baseDefinitions({
    actions: {
      TooSlow: {
        target: { kind: 'self' },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'wait', seconds: 2 }],
        maxDurationSec: 0.08,
      },
    },
    behaviours: { slow: { actions: [{ action: 'TooSlow' }] } },
  });
  const slow = entity('Slow', { x: 3, z: 3 });
  slow.ai = { enabled: true, behaviour: 'slow', decisionCooldown: 0.05 };
  zoneTimeout.entities.push(slow);
  const timeSim = await createSim(zoneTimeout);
  try {
    timeSim.sim.ai.setDiagnostics(slow.id, true);
    await tick(timeSim.sim, 24);
    expect((timeSim.sim.ai.getDiagnostics(slow.id) as AiAgentDiagnostics | undefined)?.lastResult).toMatchObject({
      outcome: 'failed',
      reason: 'timeout',
    });
  } finally {
    timeSim.sim.dispose();
    timeSim.bridge.close();
  }

  const zoneTarget = flatZone('TargetLossZone');
  zoneTarget.ai = baseDefinitions({
    actions: {
      Visit: {
        target: { kind: 'entity', source: 'perceived', range: 30, stopDistance: 1.5 },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'navigate', to: 'target' }],
      },
    },
    behaviours: { visit: { actions: [{ action: 'Visit' }] } },
  });
  const visitor = entity('Visitor', { x: 4, z: 4 });
  visitor.ai = { enabled: true, behaviour: 'visit', decisionCooldown: 0.05, sightRadius: 30 };
  const goal = entity('Goal', { x: 20, z: 4 });
  goal.affordances = { interaction: 0.9 };
  zoneTarget.entities.push(visitor, goal);
  const targetSim = await createSim(zoneTarget);
  try {
    targetSim.sim.ai.setDiagnostics(visitor.id, true);
    for (let i = 0; i < 30; i++) {
      await tick(targetSim.sim, 1);
      if (targetSim.sim.ai.getAgent(visitor.id)?.currentAction?.actionId === 'Visit') break;
    }
    expect(targetSim.sim.ai.getAgent(visitor.id)?.currentAction?.actionId).toBe('Visit');
    targetSim.sim.replicate([], [goal.id]);
    await tick(targetSim.sim, 3);
    expect((targetSim.sim.ai.getDiagnostics(visitor.id) as AiAgentDiagnostics | undefined)?.lastResult).toMatchObject({
      outcome: 'failed',
      reason: 'target-lost',
    });
  } finally {
    targetSim.sim.dispose();
    targetSim.bridge.close();
  }
});

test('bounded scheduling defers due decisions fairly and never abandons an active action on deferral', async () => {
  const zone = flatZone('SchedulerZone');
  zone.ai = baseDefinitions({
    actions: {
      Hold: {
        target: { kind: 'self' },
        scoring: { base: 50, considerations: [] },
        steps: [{ kind: 'wait', seconds: 2 }],
        interruption: { allowInterruption: true, switchThreshold: 1, reevaluateAfterSec: 0.05 },
      },
    },
    behaviours: { hold: { actions: [{ action: 'Hold' }] } },
  });
  const agents = Array.from({ length: 6 }, (_, index) => {
    const e = entity(`Agent ${index}`, { x: 4 + index * 2, z: 4 });
    e.ai = { enabled: true, behaviour: 'hold', decisionCooldown: 0.05 };
    zone.entities.push(e);
    return e;
  });
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setLimits({ maxDecisionEvaluationsPerTick: 1 });
    for (const e of agents) sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 30);
    for (const e of agents) {
      const diag = sim.ai.getDiagnostics(e.id) as AiAgentDiagnostics | undefined;
      expect(diag?.counters.decisions).toBeGreaterThanOrEqual(1);
    }

    const first = sim.ai.getAgent(agents[0].id)!;
    const executionId = first.currentAction?.executionId;
    expect(executionId).toBeDefined();
    sim.ai.setLimits({ maxDecisionEvaluationsPerTick: 4, maxCandidatesPerAgent: 0 });
    await tick(sim, 4);
    expect(first.currentAction?.executionId).toBe(executionId);
    expect(first.diagnostics?.lastDecision?.outcome).toBe('deferred');
    expect(first.diagnostics?.lastDecision?.reason).toBe('workload-budget');
    expect(first.diagnostics?.counters.deferredDecisions).toBeGreaterThan(0);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('duplicate Lua Done calls are ignored and navigation budget failures retry without failing the action', async () => {
  const zone = flatZone('DuplicateLuaZone');
  zone.scripts = {
    'ai/dup.lua': {
      kind: 'module',
      audience: 'server',
      defaults: {},
      source: `
        local D = {}
        function D.run(ctx)
          ctx:Defer()
          World.Log("DUP_FIRST:" .. tostring(ctx:Done("first")))
          World.Log("DUP_SECOND:" .. tostring(ctx:Done("second")))
        end
        return D
      `,
    },
  };
  zone.ai = baseDefinitions({
    actions: {
      Duplicate: {
        target: { kind: 'self' },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'lua', module: 'ai/dup.lua', export: 'run', timeoutSec: 1 }],
      },
    },
    behaviours: { duplicate: { actions: [{ action: 'Duplicate' }] } },
  });
  const e = entity('Dup', { x: 4, z: 4 });
  e.ai = { enabled: true, behaviour: 'duplicate', decisionCooldown: 0.1 };
  zone.entities.push(e);
  const { bridge, sim, logs } = await createSim(zone);
  try {
    await tick(sim, 24);
    expect(logs.some((l) => l.includes('DUP_FIRST:true'))).toBe(true);
    expect(logs.some((l) => l.includes('DUP_SECOND:false'))).toBe(true);

    const agent = sim.ai.getAgent(e.id)!;
    agent.currentAction = {
      executionId: 777,
      actionId: 'NavRetry',
      label: 'NavRetry',
      score: 1,
      rawScore: 1,
      target: {
        key: 'NavRetry|point',
        point: { x: 20, y: 0, z: 4 },
        distance: 16,
        source: 'point',
      },
      definition: {
        target: { kind: 'pointAroundSelf', maxRadius: 20 },
        scoring: { base: 1, considerations: [] },
        steps: [{ kind: 'navigate', to: 'targetPoint' }],
      },
      source: 'authored',
      startedAt: 0,
      stepIndex: 0,
      stepStartedAt: 0,
      animationTokens: [],
      nextInterruptCheckAt: Number.POSITIVE_INFINITY,
      step: {
        kind: 'navigate',
        token: '777:0',
        started: true,
        completed: false,
        navExpected: { x: 20, y: 0, z: 4 },
      },
    };
    agent.decisionDueAt = Number.POSITIVE_INFINITY;
    sim.ai.handleNavEvent(e.id, {
      kind: 'failed',
      owner: 'ai',
      reason: 'budget',
      destination: { x: 20, y: 0, z: 4 },
    });
    expect(agent.currentAction?.executionId).toBe(777);
    expect(agent.currentAction?.step?.completed).toBe(false);
    await tick(sim, 15);
    expect(agent.currentAction?.executionId).toBe(777);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('candidate generation covers self, perceived/remembered entities, points, memories and stimuli with bounded targets', () => {
  const zone = flatZone('CandidateZone', 32, 32);
  const self = entity('Self', { x: 10, z: 10 });
  const near = entity('Near', { x: 12, z: 10 });
  const far = entity('Far', { x: 30, z: 10 });
  zone.entities.push(self, near, far);
  zone.ai = baseDefinitions({
    actions: {
      SelfAction: { target: { kind: 'self' }, scoring: { base: 1, considerations: [] }, steps: [] },
      Perceived: {
        target: { kind: 'entity', source: 'perceived', range: 6 },
        scoring: { base: 1, considerations: [] },
        steps: [],
      },
      Remembered: {
        target: { kind: 'entity', source: 'remembered', range: 100 },
        scoring: { base: 1, considerations: [] },
        steps: [],
      },
      Around: {
        target: { kind: 'pointAroundSelf', minRadius: 2, maxRadius: 4 },
        scoring: { base: 1, considerations: [] },
        steps: [],
      },
      Avoid: {
        target: { kind: 'memory', mode: 'away', tag: 'threat', distance: 5 },
        scoring: { base: 1, considerations: [] },
        steps: [],
      },
      SeekNoise: {
        target: { kind: 'stimulus', mode: 'toward', tag: 'noise', distance: 4 },
        scoring: { base: 1, considerations: [] },
        steps: [],
      },
    },
    behaviours: {
      all: {
        actions: [
          { action: 'SelfAction' },
          { action: 'Perceived' },
          { action: 'Remembered' },
          { action: 'Around' },
          { action: 'Avoid' },
          { action: 'SeekNoise' },
        ],
      },
    },
  });
  const mind = new NpcMind();
  mind.noteEntity(near.id, near.prefab, { x: 12, y: 0, z: 10 }, true, 0);
  mind.noteEntity(far.id, far.prefab, { x: 30, y: 0, z: 10 }, true, 0);
  mind.addMemory({ at: 0, kind: 'danger', salience: 1, position: { x: 14, y: 0, z: 10 }, tags: ['threat'] });
  mind.addMemory({ at: 0, kind: 'noise', salience: 0.8, position: { x: 14, y: 0, z: 10 }, tags: ['noise'] });
  const scene = new SceneData(zone.entities);
  const definitions = zone.ai!;
  const ctx = {
    selfId: self.id,
    selfPos: { x: 10, y: 0, z: 10 },
    selfAffordances: {},
    zone,
    scene,
    mind,
    traits: { greed: 50, curiosity: 50, industrious: 50, courage: 50, patience: 50, teamwork: 50 },
    emotion: { stress: 0, excitement: 0, frustration: 0, boredom: 0 },
    hpRatio: 1,
    now: 1,
    rng: () => 0.5,
    definitions,
    maxTargetsPerAction: 4,
    targetAffordances: () => ({}),
  };
  const budget: CandidateBudget = { targetsConsidered: 0, maxTargetsPerAction: 4, truncated: false };
  const bindings = definitions.behaviours!.all.actions;
  const candidates = generateCandidates(bindings, ctx, budget);
  const byAction = (id: string) => candidates.filter((candidate) => candidate.actionId === id);
  expect(byAction('SelfAction')).toHaveLength(1);
  expect(byAction('SelfAction')[0].target.entityId).toBe(self.id);
  expect(byAction('Perceived').map((c) => c.target.entityId)).toEqual([near.id]);
  const remembered = byAction('Remembered').map((c) => c.target.entityId);
  expect(remembered).toContain(near.id);
  expect(remembered).toContain(far.id);
  expect(byAction('Around')).toHaveLength(2);
  expect(byAction('Around').every((c) => c.target.source === 'point')).toBe(true);
  expect(byAction('Avoid')).toHaveLength(1);
  expect(byAction('Avoid')[0].target.point.x).toBeLessThan(10);
  expect(byAction('SeekNoise')).toHaveLength(1);
  expect(byAction('SeekNoise')[0].target.point.x).toBeGreaterThan(10);

  // Target memory bounds stop unbounded entity scans and report truncation.
  const tightEntities = [...zone.entities];
  for (let i = 0; i < 5; i++) {
    const extra = entity(`Extra ${i}`, { x: 10 + (i + 1) * 0.5, z: 10 });
    tightEntities.push(extra);
    mind.noteEntity(extra.id, extra.prefab, { x: extra.transform.x, y: 0, z: 10 }, true, 0);
  }
  const tightScene = new SceneData(tightEntities);
  const tightBudget: CandidateBudget = { targetsConsidered: 0, maxTargetsPerAction: 2, truncated: false };
  const tight = generateCandidates(
    [{ action: 'Perceived' }],
    { ...ctx, scene: tightScene, maxTargetsPerAction: 2 },
    tightBudget,
  );
  expect(tight).toHaveLength(2);
  expect(tightBudget.truncated).toBe(true);
});

test('eligibility is a hard gate even with a much higher base score and missing facts reject thresholds', async () => {
  const zone = flatZone('EligibilityZone');
  zone.ai = baseDefinitions({
    factProviders: {
      missingFact: { module: 'ai/missing.lua', export: 'value' },
    },
    actions: {
      IneligibleHigh: {
        target: { kind: 'self' },
        eligibility: { fact: 'self.hpRatio', op: '>', value: 2 },
        scoring: { base: 1000, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
      MissingFactHigh: {
        target: { kind: 'self' },
        eligibility: { fact: 'lua.missingFact', op: '>=', value: 0 },
        scoring: { base: 900, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
      Eligible: {
        target: { kind: 'self' },
        scoring: { base: 2, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
    },
    behaviours: {
      gates: {
        actions: [{ action: 'IneligibleHigh' }, { action: 'MissingFactHigh' }, { action: 'Eligible' }],
      },
    },
  });
  zone.scripts = {
    'ai/missing.lua': {
      kind: 'module',
      audience: 'server',
      defaults: {},
      source: 'local M = {}; function M.value() return nil end; return M',
    },
  };
  const e = entity('Gated', { x: 4, z: 4 });
  e.ai = { enabled: true, behaviour: 'gates', decisionCooldown: 0.1 };
  zone.entities.push(e);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 24);
    const diag = sim.ai.getDiagnostics(e.id) as AiAgentDiagnostics | undefined;
    expect(diag?.lastDecision?.selected?.actionId).toBe('Eligible');
    expect(diag?.lastDecision?.rejected.some((r) => r.actionId === 'IneligibleHigh' && r.reason === 'eligibility')).toBe(true);
    expect(diag?.lastDecision?.rejected.some((r) => r.actionId === 'MissingFactHigh' && r.reason === 'eligibility')).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});
