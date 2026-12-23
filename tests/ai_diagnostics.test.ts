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
import { formatExecutionProgress } from '../src/editor/AiDiagnosticsPanel';
import { LocalAiDiagnosticProvider } from '../src/engine/ai/localDiagnosticsProvider';
import { generateCandidates } from '../src/engine/ai/candidates';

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

test('M6 completed execution step progress renders 3/3 and sets completedAt on final step without altering runner index', async () => {
  const zone = flatZone('StepProgressZone');
  zone.ai = defs({
    actions: {
      ThreeSteps: {
        name: 'Three steps',
        target: { kind: 'self' },
        scoring: { base: 30, considerations: [] },
        steps: [
          { kind: 'wait', seconds: 0.05 },
          { kind: 'wait', seconds: 0.05 },
          { kind: 'wait', seconds: 0.05 },
        ],
      },
    },
    behaviours: { three: { actions: [{ action: 'ThreeSteps' }] } },
  });
  const e = entity('Runner', { x: 5, z: 5 });
  e.ai = { enabled: true, behaviour: 'three', decisionCooldown: 0.5 };
  zone.entities.push(e);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(e.id, true);
    let completedDiag: AiAgentDiagnostics | undefined;
    for (let i = 0; i < 40; i++) {
      sim.update(0.05);
      await yieldTurn();
      const d = diagnostic(sim, e.id);
      if (d.lastExecution?.status === 'completed') {
        completedDiag = d;
        break;
      }
    }
    expect(completedDiag).toBeDefined();
    const exec = completedDiag!.lastExecution!;
    expect(exec.status).toBe('completed');
    expect(exec.stepCount).toBe(3);
    // Runner internal stepIndex advances to 3 (=== stepCount) on completion.
    expect(exec.stepIndex).toBe(3);
    expect(exec.steps[2]?.completedAt).toBeDefined();
    expect(formatExecutionProgress(exec)).toBe('3/3 · Completed');
    expect(formatExecutionProgress(exec)).not.toContain('4/3');
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 scheduler counters separate non-interruptible actions, workload deferrals, and millisecond units', async () => {
  const zone = flatZone('SchedulerAccountingZone');
  zone.ai = defs({
    actions: {
      LockedAction: {
        name: 'Locked action',
        target: { kind: 'self' },
        scoring: { base: 30, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }, { kind: 'wait', seconds: 0.2 }],
        interruption: { allowInterruption: false, reevaluateAfterSec: 1.0 },
      },
    },
    behaviours: { locked: { actions: [{ action: 'LockedAction' }] } },
  });
  const e = entity('Locked Agent', { x: 5, z: 5 });
  e.ai = { enabled: true, behaviour: 'locked', decisionCooldown: 0.6 };
  zone.entities.push(e);
  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(e.id, true);
    await tick(sim, 16);
    const d = diagnostic(sim, e.id);
    expect(d.schedule?.completed).toBeGreaterThanOrEqual(1);
    // Step transitions on a non-interruptible action must NOT pull decisionDueAt forward to cause 1:1 skippedActiveLocked.
    expect(d.schedule?.skippedActiveLocked ?? 0).toBe(0);

    // Workload-deferred decisions must NOT increment completed.
    const completedBefore = d.schedule?.completed ?? 0;
    sim.ai.setLimits({ maxCandidatesPerAgent: 0 });
    await tick(sim, 12);
    const after = diagnostic(sim, e.id);
    if ((after.schedule?.deferredEvaluations ?? 0) > 0) {
      expect(after.schedule?.completed ?? 0).toBe(completedBefore);
    }

    // Wait/lateness values are reported in milliseconds (not seconds).
    const zone2 = flatZone('WaitMsZone');
    zone2.ai = defs({
      actions: {
        Wait: { target: { kind: 'self' }, scoring: { base: 10, considerations: [] }, steps: [{ kind: 'wait', seconds: 0.1 }] },
      },
      behaviours: { w: { actions: [{ action: 'Wait' }] } },
    });
    const a1 = entity('A1', { x: 4, z: 4 });
    const a2 = entity('A2', { x: 6, z: 4 });
    a1.ai = { enabled: true, behaviour: 'w', decisionCooldown: 0.05 };
    a2.ai = { enabled: true, behaviour: 'w', decisionCooldown: 0.05 };
    zone2.entities.push(a1, a2);
    const { bridge: b2, sim: s2 } = await createSim(zone2);
    try {
      s2.ai.setLimits({ maxDecisionEvaluationsPerTick: 1, maxDecisionEvaluationsPerUpdate: 1 });
      s2.ai.setDiagnostics(a1.id, true);
      s2.ai.setDiagnostics(a2.id, true);
      // Force both agents due on the exact same tick so admission contention is deterministic.
      s2.ai.getAgent(a1.id)!.decisionDueAt = 0;
      s2.ai.getAgent(a2.id)!.decisionDueAt = 0;
      await tick(s2, 10, 0.05);
      const stats1 = diagnostic(s2, a1.id).schedule;
      const stats2 = diagnostic(s2, a2.id).schedule;
      const maxWait = Math.max(stats1?.maxWaitMs ?? 0, stats2?.maxWaitMs ?? 0);
      // One agent waits at least 1 simulation substep (~33.3ms) when limited to 1 evaluation/tick.
      expect(maxWait).toBeGreaterThanOrEqual(25);
    } finally {
      s2.dispose();
      b2.close();
    }
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 polling, historical inspection, and reference-counted observers trigger zero extra AI work', async () => {
  const zone = flatZone('ObserverZone');
  zone.ai = defs({
    actions: {
      Wait: { target: { kind: 'self' }, scoring: { base: 15, considerations: [] }, steps: [{ kind: 'wait', seconds: 0.3 }] },
    },
    behaviours: { wait: { actions: [{ action: 'Wait' }] } },
  });
  const e = entity('Watched', { x: 5, z: 5 });
  e.ai = { enabled: true, behaviour: 'wait', decisionCooldown: 0.2 };
  zone.entities.push(e);
  const { bridge, sim } = await createSim(zone);
  try {
    expect(sim.ai.addDiagnosticObserver(e.id, 'obs-1')).toBe(true);
    expect(sim.ai.addDiagnosticObserver(e.id, 'obs-2')).toBe(true);
    expect(sim.ai.getDiagnosticObserverCount(e.id)).toBe(2);

    await tick(sim, 8);
    const before = diagnostic(sim, e.id);
    const decisionsBefore = before.counters.decisions;
    const luaCallsBefore = before.counters.luaFactCalls;
    const perceptionBefore = sim.ai.getAgent(e.id)!.mind.lastPerceptionAt;

    // Poll repeatedly via provider and directly without advancing simulation.
    const provider = new LocalAiDiagnosticProvider({ sim, zoneId: zone.id, observerId: 'obs-3' });
    provider.selectAgent(e.id);
    for (let i = 0; i < 20; i++) {
      provider.pollNow();
      sim.ai.getDiagnostics(e.id);
      sim.ai.listAgents();
    }
    const after = diagnostic(sim, e.id);
    expect(after.counters.decisions).toBe(decisionsBefore);
    expect(after.counters.luaFactCalls).toBe(luaCallsBefore);
    expect(sim.ai.getAgent(e.id)!.mind.lastPerceptionAt).toBe(perceptionBefore);

    // Removing one observer keeps capture enabled while others remain.
    provider.dispose();
    sim.ai.removeDiagnosticObserver(e.id, 'obs-1');
    expect(sim.ai.getDiagnosticObserverCount(e.id)).toBe(1);
    expect(sim.ai.getDiagnostics(e.id)).toBeDefined();

    // Removing the last observer disables and clears diagnostic capture.
    sim.ai.removeDiagnosticObserver(e.id, 'obs-2');
    expect(sim.ai.getDiagnosticObserverCount(e.id)).toBe(0);
    expect(sim.ai.getDiagnostics(e.id)).toBeUndefined();
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 perception clutter does not starve meaningful targets, gatherable vegetation, or LOS checks', async () => {
  const zone = flatZone('ClutterPerceptionZone', 64, 64);
  zone.ai = defs({
    actions: {
      InspectTarget: {
        name: 'Inspect target',
        target: { kind: 'entity', range: 18, source: 'perceived' },
        eligibility: { fact: 'target.hasAffordances', op: '==', value: true },
        scoring: { base: 10, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.5 }],
      },
    },
    behaviours: { inspector: { actions: [{ action: 'InspectTarget' }] } },
  });

  const observer = entity('Observer', { x: 20, z: 20 });
  observer.ai = { enabled: true, behaviour: 'inspector', sightRadius: 18, decisionCooldown: 0.5 };
  zone.entities.push(observer);

  // Place 90 unannotated decorative props closer than the meaningful targets.
  for (let i = 0; i < 90; i++) {
    const angle = (i / 90) * Math.PI * 2;
    const radius = 1.5 + (i % 4) * 0.5;
    const prop = entity(`Daisy ${i}`, {
      x: 20 + Math.cos(angle) * radius,
      z: 20 + Math.sin(angle) * radius,
    });
    zone.entities.push(prop);
  }

  // Meaningful targets farther away than all 90 decorative props:
  // 1) Another AI-enabled entity
  const npcTarget = entity('Merchant', { x: 30, z: 20 });
  npcTarget.ai = { enabled: true, role: 'merchant' };
  npcTarget.affordances = { social: 0.6 };
  // 2) An interactable entity
  const shrine = entity('Waystone', { x: 20, z: 30 });
  shrine.interactive = true;
  shrine.affordances = { interaction: 0.8 };
  // 3) Vegetation exposing a gathering affordance (must remain perceivable & eligible!)
  const berryBush = entity('Wild Berry Bush', { x: 10, z: 20 });
  berryBush.affordances = { gathering: 0.9, food: 0.6 };
  // 4) Meaningful target behind a solid wall (physical LOS obstruction must remain independent!)
  // Solid top face sits at y=4 so the height=4 box spans [0, 4] across the 1.4m eye ray.
  const wall = entity('Solid Wall', { x: 20, y: 4, z: 14 });
  wall.solid = { width: 10, height: 4, depth: 1, color: '#666666' };
  const occludedTarget = entity('Hidden Chest', { x: 20, z: 10 });
  occludedTarget.interactive = true;
  occludedTarget.affordances = { reward: 1 };

  zone.entities.push(npcTarget, shrine, berryBush, wall, occludedTarget);

  const { bridge, sim } = await createSim(zone);
  try {
    sim.ai.setDiagnostics(observer.id, true);
    await tick(sim, 14);
    const agent = sim.ai.getAgent(observer.id)!;
    expect(agent.mind.entities.size).toBeLessThanOrEqual(40);
    // All 3 visible meaningful targets are retained despite 90 closer unannotated props.
    expect(agent.mind.entities.has(npcTarget.id.toLowerCase())).toBe(true);
    expect(agent.mind.entities.has(shrine.id.toLowerCase())).toBe(true);
    expect(agent.mind.entities.has(berryBush.id.toLowerCase())).toBe(true);
    // Physical obstruction remains independent of decision relevance.
    expect(agent.mind.entities.has(occludedTarget.id.toLowerCase())).toBe(false);

    // Candidate generation puts salient targets ahead of closer decorative props within maxTargetsPerAction=8.
    const budget = { targetsConsidered: 0, maxTargetsPerAction: 8, truncated: false };
    const candidates = generateCandidates(
      agent.resolved.actionBindings,
      {
        selfId: observer.id,
        selfPos: sim.scene.position(observer.id),
        selfAffordances: {},
        zone,
        scene: sim.scene,
        mind: agent.mind,
        traits: agent.traits,
        emotion: agent.mind.emotion,
        hpRatio: agent.hpRatio,
        now: 1,
        rng: Math.random,
        definitions: effectiveAiDefinitions(zone.ai),
        maxTargetsPerAction: 8,
        targetAffordances: (ent) => resolveEntityAffordances(zone, ent).values,
      },
      budget,
    );
    const candidateIds = new Set(candidates.map((c) => c.target.entityId));
    expect(candidateIds.has(npcTarget.id)).toBe(true);
    expect(candidateIds.has(shrine.id)).toBe(true);
    expect(candidateIds.has(berryBush.id)).toBe(true);

    // Diagnostic mind snapshot surfaces meaningful targets first.
    const d = diagnostic(sim, observer.id);
    const perceivedIds = new Set(d.mind?.perceived.map((p) => p.entityId));
    expect(perceivedIds.has(berryBush.id)).toBe(true);
    expect(perceivedIds.has(npcTarget.id)).toBe(true);
    expect(perceivedIds.has(shrine.id)).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 ordinary unannotated entity remains perceivable and eligible when not crowded out', async () => {
  const zone = flatZone('OrdinaryEntityZone', 32, 32);
  zone.ai = defs({
    actions: {
      InspectAny: {
        target: { kind: 'entity', range: 18, source: 'perceived' },
        scoring: { base: 5, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
    },
    behaviours: { any: { actions: [{ action: 'InspectAny' }] } },
  });
  const observer = entity('Observer', { x: 10, z: 10 });
  observer.ai = { enabled: true, behaviour: 'any', sightRadius: 18 };
  const plainEntity = entity('Plain Crate', { x: 14, z: 10 });
  zone.entities.push(observer, plainEntity);

  const { bridge, sim } = await createSim(zone);
  try {
    await tick(sim, 14);
    const agent = sim.ai.getAgent(observer.id)!;
    expect(agent.mind.entities.has(plainEntity.id.toLowerCase())).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('M6 action-specific eligibility prevents salient irrelevant targets crowding out a valid target', async () => {
  const zone = flatZone('ActionTargetRelevanceZone', 64, 64);
  zone.ai = defs({
    actions: {
      Gather: {
        target: { kind: 'entity', source: 'perceived', range: 30 },
        eligibility: { fact: 'target.affordance.gathering', op: '>=', value: 0.5 },
        scoring: { base: 20, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.2 }],
      },
    },
    behaviours: { gatherer: { actions: [{ action: 'Gather' }] } },
  });
  const observer = entity('Gatherer', { x: 10, z: 10 });
  observer.ai = { enabled: true, behaviour: 'gatherer', sightRadius: 35 };
  zone.entities.push(observer);
  // Eight closer, globally salient/interactable entities with unrelated metadata.
  for (let i = 0; i < 8; i++) {
    const shrine = entity(`Shrine ${i}`, { x: 12 + i, z: 13 });
    shrine.interactive = true;
    shrine.interactions = [{ id: 'inspect', label: 'Inspect' }];
    shrine.affordances = { reward: 1 };
    zone.entities.push(shrine);
  }
  const berryBush = entity('Berry Bush', { x: 30, z: 10 });
  berryBush.affordances = { gathering: 0.85 };
  zone.entities.push(berryBush);
  const { bridge, sim } = await createSim(zone);
  try {
    await tick(sim, 14);
    const agent = sim.ai.getAgent(observer.id)!;
    expect(agent.mind.entities.has(berryBush.id.toLowerCase())).toBe(true);
    const budget = { targetsConsidered: 0, maxTargetsPerAction: 8, truncated: false };
    const candidates = generateCandidates(
      agent.resolved.actionBindings,
      {
        selfId: observer.id,
        selfPos: sim.scene.position(observer.id),
        selfAffordances: {},
        zone,
        scene: sim.scene,
        mind: agent.mind,
        traits: agent.traits,
        emotion: agent.mind.emotion,
        hpRatio: agent.hpRatio,
        now: 1,
        rng: Math.random,
        definitions: effectiveAiDefinitions(zone.ai),
        maxTargetsPerAction: 8,
        targetAffordances: (ent) => resolveEntityAffordances(zone, ent).values,
      },
      budget,
    );
    expect(candidates.map((candidate) => candidate.target.entityId)).toContain(berryBush.id);
    expect(candidates.every((candidate) => candidate.target.entityId === berryBush.id)).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});
