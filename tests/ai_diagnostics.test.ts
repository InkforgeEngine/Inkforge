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
import {
  effectiveAiDefinitions,
  parseAiDefinitions,
  type AiDefinitions,
} from '../src/engine/ai/definitions';
import { scoreAction, type ConsiderationContext } from '../src/engine/ai/evaluation';
import { FactBag } from '../src/engine/ai/factBag';
import { resolveEntityAffordances } from '../src/engine/ai/affordances';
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
      if (rel !== 'engine/scene.lua') {
        stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
      }
    }
  }
})(luaRoot);

const library = {
  surfaces: ['grass'].map((id) => ({ id, name: id, role: 'base' as const, faces: {} })),
  images: {},
};

function flatZone(name: string, width = 48, depth = 48): Zone {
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

function defs(ai: AiDefinitions): AiDefinitions {
  return parseAiDefinitions(ai, 'zone.ai');
}

function diagnostic(sim: Simulation, id: string): AiAgentDiagnostics {
  const result = sim.ai.getDiagnostics(id);
  if (!result || typeof result !== 'object' || !('enabled' in result)) {
    throw Error('Missing diagnostics for ' + id);
  }
  return result as AiAgentDiagnostics;
}

test('M6 disabled capture, candidate outcomes, consideration parity and mind snapshot', async () => {
  const zone = flatZone('DiagnosticZone');
  zone.ai = defs({
    considerations: {
      comfortComposite: {
        name: 'Comfort composite',
        terms: [
          {
            input: { source: 'affordance', channel: 'comfort' },
            range: [0, 1],
            curve: { type: 'linear' },
          },
          {
            input: { source: 'fact', key: 'self.hpRatio' },
            range: [0, 1],
            curve: { type: 'smoothstep' },
          },
        ],
        operator: 'product',
        weight: 10,
      },
    },
    actions: {
      SeekComfort: {
        name: 'Seek comfort',
        target: { kind: 'self' },
        scoring: { base: 4, considerations: [{ ref: 'comfortComposite', weight: 1 }] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
      MissingWorth: {
        name: 'Missing worth',
        target: { kind: 'self' },
        scoring: {
          base: 1,
          considerations: [
            {
              terms: [
                {
                  input: { source: 'fact', key: 'missing.fact' },
                  range: [0, 1],
                  curve: { type: 'linear' },
                },
              ],
              weight: 50,
            },
          ],
        },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
      Ineligible: {
        name: 'Ineligible',
        target: { kind: 'self' },
        eligibility: { fact: 'self.hpRatio', op: '>', value: 2 },
        scoring: { base: 100, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
      MissingEligibility: {
        name: 'Missing eligibility',
        target: { kind: 'self' },
        eligibility: { fact: 'missing.fact', op: '>=', value: 0 },
        scoring: { base: 90, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
    },
    behaviours: {
      diagnose: {
        actions: [
          { action: 'SeekComfort' },
          { action: 'MissingWorth' },
          { action: 'Ineligible' },
          { action: 'MissingEligibility' },
        ],
      },
    },
  });
  const e = entity('Diagnostic Agent', { x: 8, z: 8 });
  e.ai = { enabled: true, behaviour: 'diagnose', decisionCooldown: 0.05, softmaxTemperature: 0.1 };
  e.affordances = { comfort: 0.8 };
  const other = entity('Nearby', { x: 10, z: 8 });
  zone.entities.push(e, other);
  const { bridge, sim } = await createSim(zone);
  try {
    // Capture is strictly opt-in; no traces exist for ordinary agents.
    expect(sim.ai.getDiagnostics(e.id)).toBeUndefined();
    expect(sim.ai.getAgent(e.id)?.diagnostics).toBeUndefined();
    await tick(sim, 2);
    expect(sim.ai.getDiagnostics(e.id)).toBeUndefined();

    sim.ai.setDiagnostics(e.id, true);
    const agent = sim.ai.getAgent(e.id)!;
    agent.mind.noteEntity('old:remembered', undefined, { x: 1, y: 0, z: 1 }, false, agent.mind.lastPerceptionAt - 10);
    await tick(sim, 14);
    const d = diagnostic(sim, e.id);
    expect(d.enabled).toBe(true);
    expect(d.mind).toBeDefined();
    expect(d.mind?.perceived.some((entry) => entry.entityId === other.id)).toBe(true);
    expect(d.mind?.remembered.some((entry) => entry.entityId === 'old:remembered')).toBe(true);
    expect(d.lastDecision?.outcome).toBe('selected');
    expect(d.lastDecision?.selectionPolicy === 'single' || d.lastDecision?.selectionPolicy === 'equal-scores' || d.lastDecision?.selectionPolicy === 'softmax').toBe(true);

    const outcomes = d.lastDecision?.outcomes ?? [];
    expect(outcomes).toHaveLength(4);
    const selected = outcomes.find((o) => o.actionId === 'SeekComfort');
    expect(selected?.status).toBe('eligible');
    expect(selected?.accepted).toBe(true);
    expect(selected?.selected).toBe(true);
    expect(selected?.breakdown?.considerations[0]?.operator).toBe('product');
    expect(selected?.breakdown?.considerations[0]?.terms.map((t) => t.raw)).toEqual([0.8, 1]);
    expect(selected?.breakdown?.considerations[0]?.terms.map((t) => t.normalized)).toEqual([0.8, 1]);
    expect(selected?.breakdown?.considerations[0]?.combined).toBeCloseTo(0.8);
    expect(selected?.breakdown?.considerations[0]?.contribution).toBeCloseTo(8);
    expect(selected?.score).toBeCloseTo(12);

    // Captured breakdown is the canonical evaluator's actual output for this decision context.
    const context: ConsiderationContext = {
      traits: agent.traits,
      emotion: agent.mind.emotion,
      hpRatio: agent.hpRatio,
      distance: 0,
      targetAffordances: resolveEntityAffordances(zone, e).values,
      memory: undefined,
      facts: (() => {
        const facts = new FactBag();
        facts.set('self.hpRatio', agent.hpRatio);
        return facts;
      })(),
      now: d.simTime ?? 0,
    };
    const canonical = scoreAction(
      zone.ai!.actions!.SeekComfort,
      context,
      effectiveAiDefinitions(zone.ai),
      { breakdown: true },
    );
    expect(canonical.rawScore).toBeCloseTo(selected!.rawScore!);
    expect(canonical.breakdown?.considerations[0]?.combined).toBeCloseTo(0.8);
    expect(canonical.breakdown?.considerations[0]?.terms[0]?.raw).toBe(0.8);
    expect(canonical.breakdown?.considerations[0]?.terms[1]?.curve?.type).toBe('smoothstep');

    const missing = outcomes.find((o) => o.actionId === 'MissingWorth');
    expect(missing?.status).toBe('eligible');
    expect(missing?.score).toBeCloseTo(1);
    expect(missing?.breakdown?.considerations[0]?.missing).toBe(true);
    expect(missing?.breakdown?.considerations[0]?.terms[0]?.missing).toBe(true);
    expect(missing?.breakdown?.considerations[0]?.terms[0]?.raw).toBeUndefined();
    expect(missing?.breakdown?.considerations[0]?.contribution).toBe(0);

    const ineligible = outcomes.find((o) => o.actionId === 'Ineligible');
    expect(ineligible?.status).toBe('ineligible');
    expect(ineligible?.reason).toBe('eligibility');
    expect(ineligible?.score).toBeUndefined();
    const missingElig = outcomes.find((o) => o.actionId === 'MissingEligibility');
    expect(missingElig?.status).toBe('ineligible');
    expect(missingElig?.reason).toBe('eligibility');

    // Runtime diagnostics never serialize into persistent NPC state or client data.
    expect(JSON.stringify(sim.exportNpcState())).not.toContain('diagnostics');
    expect(JSON.stringify(sim.exportNpcState())).not.toContain('comfortComposite');

    // Disabling releases bounded capture immediately.
    sim.ai.setDiagnostics(e.id, false);
    expect(sim.ai.getDiagnostics(e.id)).toBeUndefined();
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 captures execution steps, interruption, bounded history and selection probabilities', async () => {
  const zone = flatZone('ExecutionDiagnosticZone');
  zone.ai = defs({
    actions: {
      LongWork: {
        name: 'Long work',
        target: { kind: 'self' },
        scoring: { base: 40, considerations: [] },
        steps: [
          { kind: 'wait', seconds: 3 },
          { kind: 'wait', seconds: 3 },
        ],
        interruption: {
          allowInterruption: true,
          reevaluateAfterSec: 0.05,
          cancelWhen: { fact: 'self.stress', op: '>', value: 0.8 },
        },
      },
      Other: {
        name: 'Other',
        target: { kind: 'self' },
        scoring: { base: 10, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.1 }],
      },
    },
    behaviours: {
      work: { actions: [{ action: 'LongWork' }, { action: 'Other' }] },
    },
  });
  const e = entity('Worker', { x: 6, z: 6 });
  e.ai = { enabled: true, behaviour: 'work', decisionCooldown: 0.05, softmaxTemperature: 0.05 };
  zone.entities.push(e);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 12);
    let d = diagnostic(sim, e.id);
    expect(d.execution?.actionId).toBe('LongWork');
    expect(d.execution?.steps).toHaveLength(2);
    expect(d.execution?.stepIndex).toBe(0);
    expect(d.execution?.status === 'waiting' || d.execution?.status === 'running').toBe(true);
    expect(d.lastDecision?.outcomes).toHaveLength(2);
    const probabilities = d.lastDecision?.outcomes?.map((o) => o.selectionProbability ?? 0) ?? [];
    expect(probabilities.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1);
    expect(d.lastDecision?.selectionPolicy).toBe('softmax');
    expect(d.lastDecision?.selectionTemperature).toBeCloseTo(0.05);

    const executionId = d.execution?.executionId;
    // A stale completion token for another execution is ignored.
    sim.ai.handleLuaDone('stale-token', true);
    expect(diagnostic(sim, e.id).execution?.executionId).toBe(executionId);

    // A reactive condition interrupts the active action and records a distinct outcome.
    sim.ai.getAgent(e.id)!.mind.emotion.stress = 1;
    for (let i = 0; i < 8; i++) {
      await tick(sim, 1);
      d = diagnostic(sim, e.id);
      if (d.lastResult?.outcome === 'interrupted') break;
    }
    expect(d.lastResult).toMatchObject({ outcome: 'interrupted', reason: 'cancel-condition', actionId: 'LongWork' });
    expect(d.execution?.executionId).toBe(executionId);
    expect(d.execution?.status).toBe('interrupted');
    expect(d.history?.some((entry) => entry.kind === 'action-result' && entry.summary.includes('interrupted'))).toBe(true);
    expect(d.history?.some((entry) => entry.kind === 'step')).toBe(true);

    // Run long enough to pass the 32-entry history limit.
    await tick(sim, 120);
    d = diagnostic(sim, e.id);
    expect(d.history?.length ?? 0).toBeLessThanOrEqual(32);
    expect(d.history?.length ?? 0).toBeGreaterThan(0);
    expect(d.history?.every((entry) => typeof entry.summary === 'string' && entry.summary.length > 0)).toBe(true);
    expect(d.history?.every((entry) => entry.id > 0)).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 reports deferred evaluation and workload truncation without inventing scores', async () => {
  const zone = flatZone('DeferredDiagnosticZone');
  zone.ai = defs({
    actions: {
      Hold: {
        target: { kind: 'self' },
        scoring: { base: 50, considerations: [] },
        steps: [{ kind: 'wait', seconds: 2 }],
        interruption: { allowInterruption: true, reevaluateAfterSec: 0.05 },
      },
    },
    behaviours: { hold: { actions: [{ action: 'Hold' }] } },
  });
  const e = entity('Deferred', { x: 5, z: 5 });
  e.ai = { enabled: true, behaviour: 'hold', decisionCooldown: 0.05 };
  zone.entities.push(e);
  const waiters = Array.from({ length: 4 }, (_, index) => {
    const extra = entity(`Waiter ${index}`, { x: 9 + index, z: 5 });
    extra.ai = { enabled: true, behaviour: 'hold', decisionCooldown: 0.05 };
    zone.entities.push(extra);
    return extra;
  });
  const { bridge, sim } = await createSim(zone);
  try {
    for (const target of [e, ...waiters]) sim.ai.setDiagnostics(target.id, true);
    await tick(sim, 12);
    const before = diagnostic(sim, e.id);
    const executionId = before.execution?.executionId;
    expect(executionId).toBeDefined();

    sim.ai.setLimits({ maxCandidatesPerAgent: 0 });
    await tick(sim, 3);
    const after = diagnostic(sim, e.id);
    expect(after.lastDecision?.outcome).toBe('deferred');
    expect(after.lastDecision?.reason).toBe('workload-budget');
    expect(after.lastDecision?.outcomes?.[0]).toMatchObject({
      status: 'not-evaluated',
      reason: 'candidate-budget',
      accepted: false,
    });
    expect(after.lastDecision?.outcomes?.[0]?.score).toBeUndefined();
    expect(after.execution?.executionId).toBe(executionId);
    expect(after.counters.deferredDecisions).toBeGreaterThan(0);
    expect(after.schedule?.decisionDueAt).toBeGreaterThan(after.simTime ?? 0);

    sim.ai.setLimits({ maxDecisionEvaluationsPerTick: 1, maxDecisionEvaluationsPerUpdate: 1 });
    await tick(sim, 4);
    const waiting = waiters.map((agent) => diagnostic(sim, agent.id));
    expect(
      waiting.some((diag) => (diag.schedule?.deferredAdmissions ?? 0) > 0 || diag.schedule?.waitingForAdmission),
    ).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 diagnostic selection changes release previous capture and dispose clears state', async () => {
  const zone = flatZone('DiagnosticCleanupZone');
  zone.ai = defs({
    actions: {
      Wait: {
        target: { kind: 'self' },
        scoring: { base: 20, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
    },
    behaviours: { wait: { actions: [{ action: 'Wait' }] } },
  });
  const a = entity('Agent A', { x: 5, z: 5 });
  const b = entity('Agent B', { x: 9, z: 5 });
  a.ai = { enabled: true, behaviour: 'wait', decisionCooldown: 0.05 };
  b.ai = { enabled: true, behaviour: 'wait', decisionCooldown: 0.05 };
  zone.entities.push(a, b);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(a.id, true);
    await tick(sim, 6);
    expect(sim.ai.getDiagnostics(a.id)).toBeDefined();
    expect(sim.ai.getDiagnostics(b.id)).toBeUndefined();

    // Moving the diagnostic selection does not retain captures for the previous agent.
    sim.ai.setDiagnostics(a.id, false);
    sim.ai.setDiagnostics(b.id, true);
    await tick(sim, 6);
    expect(sim.ai.getDiagnostics(a.id)).toBeUndefined();
    const bDiag = diagnostic(sim, b.id);
    expect(bDiag.enabled).toBe(true);
    expect(bDiag.history?.every((entry) => bDiag.history?.filter((e) => e.id === entry.id).length === 1)).toBe(true);

    // Simulating selection from targeting also remains valid for an ordinary AI entity.
    expect(sim.ai.listAgents().some((agent) => agent.entityId === b.id)).toBe(true);
    sim.ai.setDiagnostics(b.id, false);
    expect(sim.ai.getDiagnostics(b.id)).toBeUndefined();
  } finally {
    sim.dispose();
    bridge.close();
  }
  expect(sim.ai.getDiagnostics()).toEqual({});
});
