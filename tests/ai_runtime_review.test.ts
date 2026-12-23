import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { entity } from '../src/engine/scene';
import { makeZone, type Zone } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { Simulation } from '../src/engine/simulation';
import { createClock } from '../src/scripting/clock';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { parseAiDefinitions, type AiDefinitions } from '../src/engine/ai/definitions';
import { resetSharedDecisionBudget } from '../src/engine/ai/scheduler';
import type { AiAgentDiagnostics } from '../src/engine/ai/simulation';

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

async function createSim(zone: Zone) {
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

test('AI interactions share core.Interaction access and cancellation rules without impersonating a player', async () => {
  const make = async (actionId: 'allow' | 'denied' | 'cancelled') => {
    const zone = flatZone(`Interaction-${actionId}`);
    const altar = entity('Altar', { x: 9, z: 5 });
    altar.id = 'altar';
    altar.interactions = [
      { id: 'allow', label: 'Use altar' },
      { id: 'denied', label: 'Forbidden altar' },
      { id: 'cancelled', label: 'Cancel altar' },
    ];
    altar.affordances = { interaction: 0.9 };
    zone.entities.push(altar);
    zone.scripts = {
      'main.lua': {
        kind: 'main',
        audience: 'server',
        defaults: {},
        source: `
          local Session = require("core.Session")
          local Interaction = require("core.Interaction")
          local M = {}
          function M:OnWorldReady()
            Session.Init()
            Interaction.Register("altar", {
              range = 6,
              ${actionId === 'denied' ? "accessAction = 'use.altar'," : ''}
              onInteract = function(actor, target, ctx)
                World.Log("CORE_USE:" .. tostring(actor) .. ":" .. tostring(ctx.actionId))
              end,
            })
            Session.On("game.interaction.before", function(ctx)
              if ctx.data and ctx.data.actionId == "cancelled" then
                ctx.cancel = true
                ctx.reason = "cancelled-rule"
              end
            end)
            World.Log("CORE_READY")
          end
          return M
        `,
      },
    };
    zone.ai = baseDefinitions({
      actions: {
        Use: {
          target: { kind: 'entity', source: 'perceived', range: 20, stopDistance: 1.8 },
          scoring: { base: 200, considerations: [] },
          steps: [{ kind: 'interact', interaction: actionId }],
        },
      },
      behaviours: { use: { actions: [{ action: 'Use' }] } },
    });
    const user = entity('Altar User', { x: 4, z: 5 });
    user.ai = { enabled: true, behaviour: 'use', decisionCooldown: 0.1, sightRadius: 20 };
    zone.entities.push(user);
    const setup = await createSim(zone);
    return { ...setup, user, altar };
  };

  const allowed = await make('allow');
  try {
    allowed.sim.ai.setDiagnostics(allowed.user.id, true);
    await tick(allowed.sim, 30);
    expect(allowed.logs.some((l) => l.includes('CORE_READY'))).toBe(true);
    expect(allowed.logs.some((l) => l.includes(`CORE_USE:${allowed.user.id}:allow`))).toBe(true);
  } finally {
    allowed.sim.dispose();
    allowed.bridge.close();
  }

  const denied = await make('denied');
  try {
    denied.sim.ai.setDiagnostics(denied.user.id, true);
    await tick(denied.sim, 30);
    const diag = denied.sim.ai.getDiagnostics(denied.user.id) as AiAgentDiagnostics | undefined;
    expect(diag?.lastResult?.outcome).toBe('failed');
    expect(diag?.lastResult?.reason).toContain('permission denied');
    expect(denied.logs.some((l) => l.includes('CORE_USE:'))).toBe(false);
  } finally {
    denied.sim.dispose();
    denied.bridge.close();
  }

  const cancelled = await make('cancelled');
  try {
    cancelled.sim.ai.setDiagnostics(cancelled.user.id, true);
    await tick(cancelled.sim, 30);
    const diag = cancelled.sim.ai.getDiagnostics(cancelled.user.id) as AiAgentDiagnostics | undefined;
    expect(diag?.lastResult?.outcome).toBe('failed');
    expect(diag?.lastResult?.reason).toBe('cancelled-rule');
    expect(cancelled.logs.some((l) => l.includes('CORE_USE:'))).toBe(false);
  } finally {
    cancelled.sim.dispose();
    cancelled.bridge.close();
  }
});

test('pure Lua fact providers receive bounded snapshots of authoritative gameplay context', async () => {
  const zone = flatZone('FactContextZone');
  zone.scripts = {
    'ai/context.lua': {
      kind: 'module',
      audience: 'server',
      defaults: {},
      source: `
        local F = {}
        function F.read(ctx)
          local facts = ctx.facts or {}
          local agent = ctx.agent or {}
          local target = ctx.target or {}
          local memory = ctx.memory or {}
          local world = ctx.world or {}
          if not (agent.traits and agent.emotion and target.affordances) then return 0 end
          if not (facts["target.affordance.warmth"] and #memory.entities >= 0 and world.zoneId) then return 0 end
          return tonumber(target.affordances.warmth or 0) * tonumber(agent.traits.greed or 0)
        end
        return F
      `,
    },
  };
  zone.ai = baseDefinitions({
    channels: { warmth: { name: 'Warmth' } },
    factProviders: {
      context: { module: 'ai/context.lua', export: 'read', timeoutSec: 0.2 },
    },
    actions: {
      Warm: {
        target: { kind: 'entity', source: 'perceived', range: 20, stopDistance: 1.8 },
        eligibility: { fact: 'lua.context', op: '>=', value: 40 },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.1 }],
      },
      Rest: {
        target: { kind: 'self' },
        scoring: { base: 1, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.1 }],
      },
    },
    behaviours: { warm: { actions: [{ action: 'Warm' }, { action: 'Rest' }] } },
  });
  const heater = entity('Heater', { x: 9, z: 5 });
  heater.affordances = { warmth: 0.9 };
  const self = entity('Needer', { x: 4, z: 5 });
  self.ai = {
    enabled: true,
    behaviour: 'warm',
    traitBiases: { greed: 40 },
    variation: 0,
    decisionCooldown: 0.1,
    softmaxTemperature: 0.01,
  };
  zone.entities.push(heater, self);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(self.id, true);
    await tick(sim, 24);
    const diag = sim.ai.getDiagnostics(self.id) as AiAgentDiagnostics | undefined;
    expect(diag?.lastDecision?.selected?.actionId).toBe('Warm');
    expect(diag?.lastDecision?.luaFactCalls).toBeGreaterThan(0);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('scheduler reports admission wait, completion and per-agent fairness distinctly', async () => {
  resetSharedDecisionBudget();
  const zone = flatZone('SchedulerFairnessZone');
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
  const agents = Array.from({ length: 8 }, (_, index) => {
    const e = entity(`Fair ${index}`, { x: 4 + index * 2, z: 5 });
    e.ai = { enabled: true, behaviour: 'hold', decisionCooldown: 0.05 };
    zone.entities.push(e);
    return e;
  });
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setLimits({
      maxDecisionEvaluationsPerTick: 1,
      maxDecisionEvaluationsPerUpdate: 2,
      maxCandidatesPerAgent: 64,
    });
    for (const e of agents) sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 30);
    const stats = sim.ai.getSchedulerStats();
    expect(stats.decisions.due).toBeGreaterThan(0);
    expect(stats.decisions.admitted).toBeGreaterThan(0);
    expect(stats.decisions.completed).toBeGreaterThan(0);
    expect(stats.decisions.deferredAdmissions).toBeGreaterThan(0);
    expect(stats.perAgent[agents[0].id]?.due).toBeGreaterThan(0);
    expect(stats.perAgent[agents[0].id]?.admitted).toBeGreaterThan(0);
    expect(stats.updateAdmissions).toBeLessThanOrEqual(2);
    for (const e of agents) {
      expect(sim.ai.getAgent(e.id)?.diagnostics?.counters.decisions).toBeGreaterThanOrEqual(1);
      expect(stats.perAgent[e.id]?.admitted).toBeGreaterThanOrEqual(1);
    }
    expect(Object.values(stats.perAgent).some((entry) => entry.lastWaitMs !== undefined)).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});
