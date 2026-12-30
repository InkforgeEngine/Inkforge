import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { decode } from '../src/engine/world';
import { Simulation } from '../src/engine/simulation';
import { createClock } from '../src/scripting/clock';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import {
  applyLibraries,
  parseLibrary,
  rememberLibraries,
  type GameLibrary,
} from '../src/engine/gameplay/library';
import { validateZoneAi } from '../src/engine/ai/content';
import { effectiveAiDefinitions } from '../src/engine/ai/definitions';
import { resolveEntityAffordances } from '../src/engine/ai/affordances';
import { openDirectoryPack } from '../src/resources/directory';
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
      if (rel !== 'engine/scene.lua') {
        stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
      }
    }
  }
})(luaRoot);

const yieldTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

async function sampleZone() {
  const pack = await openDirectoryPack('public/packs/vale', { allowServer: true });
  const libraryResource = pack.catalog.resources.find((resource) => resource.kind === 'library')!;
  const library: GameLibrary = parseLibrary(await (await pack.read(libraryResource)).text());
  const zone = await decode(Bun.file('public/starter.inkforge'));
  rememberLibraries(zone, [library]);
  const merged = applyLibraries(zone, [library]);
  validateZoneAi(merged);
  return { merged, library };
}

async function createSim(zone: Awaited<ReturnType<typeof sampleZone>>['merged']) {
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
    after: (seconds: number, fn: () => void) => clock.scheduleTimer(seconds, false, fn),
    every: (seconds: number, fn: () => void) => clock.scheduleTimer(seconds, true, fn),
    onTick: (fn: (dt: number) => void) => clock.onTick(fn),
    cancel: clock.cancelTimer,
  });
  const logs: string[] = [];
  const sim = new Simulation(zone, bridge, sceneLua, (line) => logs.push(line), undefined, {
    side: 'server',
    clock,
    stdlibModules,
  });
  return { bridge, clock, logs, sim };
}

test('M7 Amberwind sample content contains authored forager behaviour, profiles, Lua fact provider and ordinary AI entities', async () => {
  const { merged, library } = await sampleZone();
  const ai = effectiveAiDefinitions(merged.ai);
  expect(ai.channels?.warmth).toBeDefined();
  expect(ai.channels?.nourishment).toBeDefined();
  expect(ai.profiles?.vale_campfire?.values.warmth).toBe(0.95);
  expect(ai.profiles?.vale_berry_patch?.values.gathering).toBe(0.86);
  expect(ai.factProviders?.vale_foraging_urge).toMatchObject({
    module: 'vale_ai_facts',
    export: 'foraging_urge',
  });
  expect(ai.actions?.ForageBerries?.steps.map((step) => step.kind)).toEqual([
    'navigate',
    'face',
    'lua',
    'wait',
  ]);
  expect(ai.actions?.ForageBerries?.scoring.considerations[0]).toEqual({ ref: 'ForageDrive' });
  expect(ai.considerations?.ForageDrive?.operator).toBe('product');
  expect(ai.considerations?.ForageDrive?.terms).toHaveLength(3);
  expect(ai.situations?.vale_comfortable).toBeDefined();
  expect(library.ai?.behaviours?.vale_forager?.situations).toEqual(['vale_comfortable']);

  const forager = merged.entities.find((e) => e.name === 'Vale Forager')!;
  const herbalist = merged.entities.find((e) => e.name === 'Vale Herbalist')!;
  const campfire = merged.entities.find((e) => e.name === 'Trailside Campfire')!;
  const berries = merged.entities.find((e) => e.name === 'Wild Berry Bush')!;
  expect(forager.npc).toBeUndefined();
  for (const villager of [forager, herbalist]) {
    expect(villager.mesh).toBeUndefined();
    expect(villager.representation?.animationProfile).toBe('vale:shared/character-ual');
    expect(villager.interactions).toContainEqual({ id: 'greet', label: 'Greet' });
    expect(merged.scripts[villager.scripts[0]!.script]).toBeDefined();
  }
  expect(merged.assets[berries.mesh!]).toEqual({ kind: 'vale', source: 'berry_bush' });
  expect(forager.ai?.enabled).toBe(true);
  expect(forager.ai?.behaviour).toBe('vale_forager');
  expect(herbalist.npc).toBeUndefined();
  expect(herbalist.ai?.behaviour).toBe('vale_forager');
  expect(herbalist.ai?.personality).toBe('deliberate_forager');
  expect(forager.ai?.personality).toBe('curious_forager');
  expect(resolveEntityAffordances(merged, campfire).values).toMatchObject({
    warmth: 0.95,
    comfort: 0.8,
  });
  expect(resolveEntityAffordances(merged, berries).values).toMatchObject({
    gathering: 0.86,
    nourishment: 0.82,
  });
  const campfirePrefab = merged.prefabs.campfire?.nodes[0];
  expect(campfirePrefab?.mesh).toBe(campfire.mesh);
  expect(merged.assets[campfire.mesh!]).toEqual({ kind: 'vale', source: 'campfire' });
  expect(campfirePrefab?.affordanceProfile).toBe('vale_campfire');
  expect(merged.prefabs.vale_berry_bush?.nodes[0]?.affordanceProfile).toBe('vale_berry_patch');
});

test('M7 sample forager runtime executes authored composite consideration, Lua fact provider and Lua action callback', async () => {
  const { merged } = await sampleZone();
  const forager = merged.entities.find((e) => e.name === 'Vale Forager')!;
  const berries = merged.entities.find((e) => e.name === 'Wild Berry Bush')!;
  const { bridge, sim, logs } = await createSim(merged);
  try {
    sim.ai.setDiagnostics(forager.id, true);
    const agent = sim.ai.getAgent(forager.id)!;
    agent.traits = { greed: 40, curiosity: 25, industrious: 95, courage: 45, patience: 50, teamwork: 45 };
    agent.hpRatio = 1;
    agent.decisionDueAt = 0;
    let sawForageOutcome = false;
    let sawLuaCompletion = false;
    for (let i = 0; i < 220; i++) {
      sim.update(0.05);
      await yieldTurn();
      const diag = sim.ai.getDiagnostics(forager.id) as AiAgentDiagnostics | undefined;
      const outcomes = diag?.lastDecision?.outcomes ?? [];
      const forage = outcomes.find((outcome) => outcome.actionId === 'ForageBerries');
      if (forage?.status === 'eligible' && forage.breakdown?.considerations?.some((c) => c.id === 'ForageDrive')) {
        sawForageOutcome = true;
      }
      if (
        diag?.history?.some(
          (entry) =>
            entry.kind === 'action-result' &&
            (entry.actionId === 'ForageBerries' || entry.actionId === 'CallOfVale') &&
            entry.summary.includes('completed'),
        )
      ) {
        sawLuaCompletion = true;
        break;
      }
    }
    const diag = sim.ai.getDiagnostics(forager.id) as AiAgentDiagnostics;
    expect(diag.counters.luaFactCalls).toBeGreaterThan(0);
    expect(sawForageOutcome).toBe(true);
    expect(sawLuaCompletion).toBe(true);
    expect(diag.counters.actionsCompleted).toBeGreaterThan(0);
    const forage = diag.lastDecision?.outcomes?.find((outcome) => outcome.actionId === 'ForageBerries');
    if (forage?.breakdown) {
      const drive = forage.breakdown.considerations.find((c) => c.id === 'ForageDrive');
      expect(drive?.operator).toBe('product');
      expect(
        drive?.terms.some(
          (term) => term.input === 'fact.lua.vale_foraging_urge' && !term.missing && !term.invalid,
        ),
      ).toBe(true);
      expect(Number.isFinite(drive?.combined ?? NaN)).toBe(true);
    }
    expect(agent.currentAction?.actionId === 'ForageBerries' || agent.currentAction === undefined).toBe(true);
    expect(logs.some((line) => line.includes('fact provider'))).toBe(false);
  } finally {
    sim.dispose();
    bridge.close();
  }
}, 20000);
