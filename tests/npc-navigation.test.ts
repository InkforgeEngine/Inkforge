/**
 * NPC navigation behaviour tests through the integrated authoritative stack:
 * Simulation (server side) -> utility AI decisions -> NavDirector (scheduled-only
 * tile generation, pooled worker, shared budget) -> generated nav tiles.
 *
 * Follows the bridge/clock/stdlib fixture conventions of tests/gameplay.test.ts
 * and the flat-zone/solid-box recipes of tests/navigation.test.ts.
 *
 * Every tick loop is async with an event-loop yield because worker tile
 * generation completes across event-loop turns. All fixtures are authored
 * geometry on flat terrain with fixed positions; assertions are on final states
 * and bounded counters, never exact tick counts.
 */
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { entity, SceneData, type Entity } from '../src/engine/scene';
import { makeZone, type Zone } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { Simulation } from '../src/engine/simulation';
import { createClock } from '../src/scripting/clock';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { NavDirector, type NavEvent } from '../src/engine/navigation/director';
import {
  navigationBudgetDebtMs,
  navigationBudgetStats,
  resetNavigationBudget,
} from '../src/engine/navigation/budget';
import { navigationWorkerPoolStats } from '../src/engine/navigation/worker-pool';

// ---------------------------------------------------------------------------
// Fixture helpers (gameplay.test.ts bridge/clock/stdlib conventions)
// ---------------------------------------------------------------------------

const luaRoot = join(import.meta.dir, '../src/scripting/lua');
const sceneLua = readFileSync(join(luaRoot, 'engine/scene.lua'), 'utf8');
const stdlibModules: Record<string, string> = {};
(function walk(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.lua')) {
      const rel = relative(luaRoot, full).replaceAll('\\', '/');
      if (rel !== 'engine/scene.lua')
        stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
    }
  }
})(luaRoot);

async function makeBridge() {
  return createLuaBridge<EngineGlobals, EngineEvents>(
    { EngineInfo: ENGINE_INFO },
    {
      wasmUri: join(import.meta.dir, '../node_modules/wasmoon/dist/glue.wasm'),
      functionTimeout: 500,
      enableProxy: false,
      bindings: [jsonBindings],
    },
  );
}

type Bridge = Awaited<ReturnType<typeof makeBridge>>;

function bindClock(bridge: Bridge, clock: ReturnType<typeof createClock>) {
  bridge.setGlobal('Clock', {
    now: clock.getClockTime,
    after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
    every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
    onTick: (f: (dt: number) => void) => clock.onTick(f),
    cancel: clock.cancelTimer,
  });
}

const yieldTurn = () => new Promise((r) => setTimeout(r, 0));

const library = {
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
};

/** Flat authored terrain zone (1 unit = 1 metre, 0.5 unit nav cells). */
function flatZone(name: string, width = 64, depth = 64, height = 0): Zone {
  const grid = { ...defaults, width, depth };
  const terrain = new Terrain(grid);
  terrain.heights.fill(height);
  terrain.materials.fill(0);
  return makeZone(name, library, grid, settings, terrain);
}

/** Structural solid box; `top` is the top face y (entity transform y semantics). */
function addSolid(
  zone: Zone,
  name: string,
  x: number,
  top: number,
  z: number,
  width: number,
  height: number,
  depth: number,
): Entity {
  const e = entity(name, { x, y: top, z });
  e.solid = { width, height, depth, color: '#84786e' };
  zone.entities.push(e);
  return e;
}

/** Authoritative server simulation over a zone with its own Lua bridge + clock. */
async function createSim(zone: Zone) {
  const bridge = await makeBridge();
  const clock = createClock();
  bindClock(bridge, clock);
  const logs: string[] = [];
  const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
    side: 'server',
    clock,
    stdlibModules,
  });
  return { bridge, clock, logs, sim };
}

/** Tick the simulation (`dt` per call) and yield so worker tile results arrive. */
async function tick(sim: Simulation, updates: number, dt = 0.05) {
  for (let i = 0; i < updates; i++) {
    sim.update(dt);
    await yieldTurn();
  }
}

/**
 * Director-only fixture (no Lua bridge / AI): NavDirector with no worker so
 * scheduled inline tile drains run deterministically inside `tick()`.
 */
function inlineDir(zone: Zone, opts: ConstructorParameters<typeof NavDirector>[2] = {}): NavDirector {
  return new NavDirector(zone, new SceneData(zone.entities), {
    workerFactory: () => undefined,
    ...opts,
  });
}

/** Drain the owned Nav's scheduled tile queue directly (test-side warm-up). */
function drainNav(dir: NavDirector, budgetMs = 8, maxRounds = 500): number {
  let rounds = 0;
  while (dir.nav.pending() > 0 && rounds++ < maxRounds) dir.nav.tick(budgetMs);
  return rounds;
}

/**
 * Run a director-only regression with a generous shared budget window so the
 * test exercises its own semantics deterministically instead of racing the
 * real-time cross-zone budget (which has its own dedicated tests).
 */
async function withGenerousNavBudget<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevWindow = process.env.INK_NAV_BUDGET_WINDOW_MS;
  const prevPer = process.env.INK_NAV_BUDGET_PER_WINDOW_MS;
  const prevDebt = process.env.INK_NAV_BUDGET_DEBT_MS;
  process.env.INK_NAV_BUDGET_WINDOW_MS = '600000';
  process.env.INK_NAV_BUDGET_PER_WINDOW_MS = '100000';
  resetNavigationBudget();
  try {
    return await fn();
  } finally {
    resetNavigationBudget();
    if (prevWindow === undefined) delete process.env.INK_NAV_BUDGET_WINDOW_MS;
    else process.env.INK_NAV_BUDGET_WINDOW_MS = prevWindow;
    if (prevPer === undefined) delete process.env.INK_NAV_BUDGET_PER_WINDOW_MS;
    else process.env.INK_NAV_BUDGET_PER_WINDOW_MS = prevPer;
    if (prevDebt === undefined) delete process.env.INK_NAV_BUDGET_DEBT_MS;
    else process.env.INK_NAV_BUDGET_DEBT_MS = prevDebt;
  }
}

/**
 * Self-drive progress per tick for an intent owned by a non-AI entity (the
 * director's selfDrive path), measured after the path is established.
 */
function maxSelfDriveStep(
  dir: NavDirector,
  id: string,
  entityRef: Entity,
  dt: number,
  maxTicks = 400,
): { step: number; status: string } {
  for (let i = 0; i < maxTicks; i++) {
    dir.tick(dt);
    const st = dir.state(id)!;
    if (st.status === 'moving' && st.path.length) break;
    if (st.status === 'failed') throw new Error(`self-drive intent failed: ${st.failureReason}`);
  }
  let maxStep = 0;
  let status = dir.state(id)!.status;
  for (let i = 0; i < 8; i++) {
    const before = { x: entityRef.transform.x, z: entityRef.transform.z };
    dir.tick(dt);
    status = dir.state(id)!.status;
    if (status !== 'moving') break;
    const step = Math.hypot(entityRef.transform.x - before.x, entityRef.transform.z - before.z);
    if (step > maxStep) maxStep = step;
  }
  return { step: maxStep, status };
}

function addAgent(zone: Zone, name: string, x: number, y: number, z: number): Entity {
  const e = entity(name, { x, y, z });
  zone.entities.push(e);
  return e;
}

/**
 * Two-storey building recipe from tests/navigation.test.ts on a 64×64 zone whose
 * terrain floor sits at 2.1: walls with a 3-wide stair hole, upper slabs top at
 * 6.1 and 16 stair treads rising 0.25 per step along +z.
 */
function twoStoreyZone(name: string): { zone: Zone; ground: number; upper: number } {
  const zone = flatZone(name, 64, 64, 2.1);
  const ground = 2.1;
  const upper = 6.1;
  addSolid(zone, 'wall-s-west', 10.75, upper, 8.2, 5.5, 4, 0.4);
  addSolid(zone, 'wall-s-east', 19.25, upper, 8.2, 5.5, 4, 0.4);
  addSolid(zone, 'wall-north', 15, upper, 21.8, 14, 4, 0.4);
  addSolid(zone, 'wall-west', 8.2, upper, 15, 0.4, 4, 14);
  addSolid(zone, 'wall-east', 21.8, upper, 15, 0.4, 4, 14);
  addSolid(zone, 'upper-west', 9.5, upper, 15, 3, 0.3, 14);
  addSolid(zone, 'upper-east', 18, upper, 15, 8, 0.3, 14);
  addSolid(zone, 'upper-south', 12.5, upper, 9, 3, 0.3, 2);
  addSolid(zone, 'upper-north', 12.5, upper, 20, 3, 0.3, 4);
  for (let i = 0; i < 16; i++)
    addSolid(zone, 'step-' + i, 12.5, ground + 0.25 * (i + 1), 10.25 + 0.5 * i, 3, 0.25, 0.5);
  return { zone, ground, upper };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('a wandering scout reaches its destination across generated terrain', async () => {
  const zone = flatZone('WanderZone', 64, 64);
  const scout = entity('Scout', { x: 20, y: 0, z: 20 });
  scout.tags = ['npc:scout'];
  scout.ai = {
    enabled: true,
    role: 'scout',
    moveSpeed: 4,
    decisionCooldown: 0.4,
    traitBiases: { curiosity: 30 },
  };
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    const navEvents: { entityId: string; kind: string; reason?: string }[] = [];
    const previous = director.onNavEvent;
    director.onNavEvent = (id, event) => {
      navEvents.push({ entityId: id, kind: event.kind, reason: event.reason });
      previous?.(id, event);
    };
    const start = { ...sim.scene.position(scout.id) };
    let maxDisplacement = 0;
    const actionSequence: string[] = [];
    let ticks = 0;
    const startedAt = performance.now();
    const maxTicks = 1600;
    // Intent tracking: the NPC must actually reach a Wander destination, not
    // merely have a moving path at some sample.
    let arrivedObserved = false;
    let arrivedDestinationDistance = Infinity;
    let minActiveDistance = Infinity;
    let movingTicks = 0;
    let destinationChanges = 0;
    let lastDestKey = '';
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
      maxDisplacement = Math.max(maxDisplacement, Math.hypot(pos.x - start.x, pos.z - start.z));
      const snap = sim.ai.getAgentStateSnapshot(scout.id);
      const label = `${snap?.actionId ?? 'none'}:${snap?.actionLabel ?? ''}`;
      if (actionSequence[actionSequence.length - 1] !== label) actionSequence.push(label);
      const state = director.state(scout.id);
      if (state?.destination) {
        const key = `${state.destination.x.toFixed(3)},${state.destination.y.toFixed(3)},${state.destination.z.toFixed(3)}`;
        if (key !== lastDestKey) {
          lastDestKey = key;
          destinationChanges++;
        }
        const d = Math.hypot(pos.x - state.destination.x, pos.z - state.destination.z);
        if (state.status === 'pending' || state.status === 'moving' || state.status === 'arrived') {
          minActiveDistance = Math.min(minActiveDistance, d);
          if (state.status === 'moving' && state.path.length > 0) movingTicks++;
        }
        if (state.status === 'arrived') {
          arrivedObserved = true;
          arrivedDestinationDistance = Math.min(arrivedDestinationDistance, d);
        }
      }
      if (arrivedObserved && maxDisplacement > 2) break;
    }
    const end = sim.scene.position(scout.id);
    const finalState = director.state(scout.id);
    const finalDistance = finalState?.destination
      ? Math.hypot(end.x - finalState.destination.x, end.z - finalState.destination.z)
      : Infinity;
    console.log(
      `[npc-navigation] wander: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `maxDisplacement=${maxDisplacement.toFixed(2)} actions=${JSON.stringify(actionSequence)} ` +
        `status=${finalState?.status ?? 'none'} end=(${end.x.toFixed(1)},${end.z.toFixed(1)}) ` +
        `movingTicks=${movingTicks} destinationChanges=${destinationChanges} ` +
        `minActiveDistance=${minActiveDistance.toFixed(3)} arrivedDistance=${arrivedDestinationDistance.toFixed(3)} ` +
        `finalDistance=${finalDistance.toFixed(3)} stopDistance=${finalState?.stopDistance} ` +
        `arrivedEvents=${navEvents.filter((e) => e.entityId === scout.id && e.kind === 'arrived').length}`,
    );
    expect(maxDisplacement).toBeGreaterThan(2);
    expect(actionSequence.some((a) => a.startsWith('Wander'))).toBe(true);
    expect(movingTicks).toBeGreaterThan(10);
    // Actual arrival at a Wander destination: status arrived was observed, the
    // entity came within the intent stop distance (+tolerance) of the active
    // destination, and the final resolved destination is reached.
    expect(arrivedObserved).toBe(true);
    const stopDistance = finalState?.stopDistance ?? 0.7;
    expect(minActiveDistance).toBeLessThanOrEqual(stopDistance + 0.15);
    expect(arrivedDestinationDistance).toBeLessThanOrEqual(stopDistance + 0.15);
    expect(finalState?.status).toBe('arrived');
    expect(finalDistance).toBeLessThanOrEqual(stopDistance + 0.15);
    expect(navEvents.some((e) => e.entityId === scout.id && e.kind === 'arrived')).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('an NPC approaches and interacts with a chest behind a wall through a doorway', async () => {
  const zone = flatZone('ChestDoorway', 64, 64);
  // Full-height wall across z 32..32.4 with a 3-unit doorway at x 30.5..33.5.
  addSolid(zone, 'wall-west', 15.25, 3, 32.2, 30.5, 3, 0.4);
  addSolid(zone, 'wall-east', 48.75, 3, 32.2, 30.5, 3, 0.4);
  const scout = entity('Scout', { x: 20, y: 0, z: 20 });
  scout.tags = ['npc:scout'];
  scout.ai = {
    enabled: true,
    role: 'scout',
    moveSpeed: 4,
    decisionCooldown: 0.4,
    traitBiases: { curiosity: 30 },
  };
  scout.scripts = [{ script: 'scout.lua', props: {} }];
  const chest = entity('Treasure', { x: 26, y: 0, z: 42 });
  chest.affordances = { reward: 0.95, curiosity: 0.8, interaction: 0.9 };
  chest.scripts = [{ script: 'chest.lua', props: {} }];
  zone.entities.push(scout, chest);
  zone.scripts = {
    'scout.lua': {
      kind: 'behaviour',
      audience: 'server',
      defaults: {},
      source: `
        local S = {}
        function S:OnAiCandidates(ctx)
          ctx:AddCandidate("ApproachEntity", "Check Chest", 999, { targetEntityId = World.Find("Treasure").id, duration = 2 })
        end
        function S:OnAiDecision(ctx)
          World.Log("DECIDE:" .. tostring(ctx.action.label))
        end
        return S
      `,
    },
    'chest.lua': {
      kind: 'behaviour',
      audience: 'server',
      defaults: {},
      source: `
        local C = {}
        function C:OnReady()
          self.entity:Connect("interacted", function(actor)
            World.Log("CHEST_INTERACTED:" .. tostring(actor))
          end)
        end
        return C
      `,
    },
  };
  const { bridge, sim, logs } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    const wallViolations: string[] = [];
    const maxTicks = 700;
    let ticks = 0;
    let arrived = false;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
      // Inside either wall solid: z in (32, 32.4) and x outside the 30.5..33.5 doorway.
      if (pos.z > 32 && pos.z < 32.4 && (pos.x < 30.5 || pos.x > 33.5)) {
        wallViolations.push(`tick ${ticks} (${pos.x.toFixed(2)},${pos.z.toFixed(2)})`);
      }
      if (director.state(scout.id)?.status === 'arrived') {
        arrived = true;
        break;
      }
    }
    const end = sim.scene.position(scout.id);
    const endDistance = Math.hypot(end.x - 26, end.z - 42);
    const interacted = logs.filter((l) => l.includes('CHEST_INTERACTED'));
    console.log(
      `[npc-navigation] chest: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `arrived=${arrived} endDistance=${endDistance.toFixed(2)} interactions=${interacted.length} ` +
        `wallViolations=${wallViolations.length}`,
    );
    expect(arrived).toBe(true);
    expect(endDistance).toBeLessThanOrEqual(1.8 + 1e-6);
    expect(wallViolations).toEqual([]);
    expect(interacted).toHaveLength(1);
    expect(interacted[0]).toContain(scout.id);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('an NPC climbs stairs to an upper floor via the director', async () => {
  const zone = flatZone('TwoStorey', 64, 64, 2.1);
  const ground = 2.1;
  const upper = 6.1;
  // Two-storey building recipe from tests/navigation.test.ts.
  addSolid(zone, 'wall-s-west', 10.75, upper, 8.2, 5.5, 4, 0.4);
  addSolid(zone, 'wall-s-east', 19.25, upper, 8.2, 5.5, 4, 0.4);
  addSolid(zone, 'wall-north', 15, upper, 21.8, 14, 4, 0.4);
  addSolid(zone, 'wall-west', 8.2, upper, 15, 0.4, 4, 14);
  addSolid(zone, 'wall-east', 21.8, upper, 15, 0.4, 4, 14);
  // Upper floor slabs top at 6.1 leaving the stair hole x 11..14, z 10..18.
  addSolid(zone, 'upper-west', 9.5, upper, 15, 3, 0.3, 14);
  addSolid(zone, 'upper-east', 18, upper, 15, 8, 0.3, 14);
  addSolid(zone, 'upper-south', 12.5, upper, 9, 3, 0.3, 2);
  addSolid(zone, 'upper-north', 12.5, upper, 20, 3, 0.3, 4);
  // 16 stair treads (3 x 0.25 x 0.5) rising 0.25 per step along +z.
  for (let i = 0; i < 16; i++)
    addSolid(zone, 'step-' + i, 12.5, ground + 0.25 * (i + 1), 10.25 + 0.5 * i, 3, 0.25, 0.5);

  const scout = entity('Scout', { x: 15.25, y: ground, z: 4.25 });
  const chest = entity('UpstairsChest', { x: 12.25, y: upper, z: 20.25 });
  zone.entities.push(scout, chest);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    // Direct director intent keeps AI decisions out of timing; the director's
    // own tick drives the intent to the upstairs entity target.
    expect(director.moveToEntity(scout.id, chest.id)).toBe(true);
    let ticks = 0;
    const maxTicks = 1000;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const status = director.state(scout.id)?.status;
      if (status === 'arrived' || status === 'failed') break;
    }
    const end = sim.scene.position(scout.id);
    const state = director.state(scout.id);
    console.log(
      `[npc-navigation] stairs: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `status=${state?.status} end=(${end.x.toFixed(2)},${end.y.toFixed(2)},${end.z.toFixed(2)}) ` +
        `requests=${state?.requests} replans=${state?.replans}`,
    );
    expect(state?.status).toBe('arrived');
    expect(Math.abs(end.y - upper)).toBeLessThanOrEqual(1);
    expect(Math.hypot(end.x - chest.transform.x, end.z - chest.transform.z)).toBeLessThanOrEqual(
      1.8 + 1e-3,
    );
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('a fleeing NPC moves away from danger', async () => {
  const zone = flatZone('FleeZone', 64, 64);
  const scout = entity('Scout', { x: 32, y: 0, z: 32 });
  scout.tags = ['npc:scout'];
  scout.ai = {
    enabled: true,
    role: 'scout',
    moveSpeed: 4,
    decisionCooldown: 0.3,
    softmaxTemperature: 2,
    sightRadius: 20,
    hearingRadius: 30,
    traitBiases: { curiosity: -45, courage: -45 },
  };
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    const threat = { x: 30, y: 0, z: 32 };
    // Warm up tile generation and let the first Idle/Wander decision settle.
    await tick(sim, 40);
    sim.ai.emitStimulus('danger', {
      worldPos: threat,
      radius: 12,
      intensity: 1,
      tags: ['threat'],
      actorId: 'threat',
    });
    const taskSequence: string[] = [];
    const fleeDistances: number[] = [];
    let sawFlee = false;
    let ticks = 0;
    const maxTicks = 600;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const snap = sim.ai.getAgentStateSnapshot(scout.id);
      const task = snap?.actionId ?? 'None';
      if (taskSequence[taskSequence.length - 1] !== task) taskSequence.push(task);
      const pos = sim.scene.position(scout.id);
      if (task === 'FleeDanger') {
        sawFlee = true;
        if (director.state(scout.id)?.status === 'moving') {
          fleeDistances.push(Math.hypot(pos.x - threat.x, pos.z - threat.z));
        }
      } else if (sawFlee) {
        break;
      }
    }
    const end = sim.scene.position(scout.id);
    const endDistance = Math.hypot(end.x - threat.x, end.z - threat.z);
    console.log(
      `[npc-navigation] flee: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `tasks=${JSON.stringify(taskSequence)} movingSamples=${fleeDistances.length} ` +
        `startDist=${fleeDistances[0]?.toFixed(2)} endDist=${endDistance.toFixed(2)}`,
    );
    expect(sawFlee).toBe(true);
    expect(taskSequence).toContain('FleeDanger');
    expect(fleeDistances.length).toBeGreaterThan(10);
    // Distance from the threat never decreases while fleeing and ends clearly farther away.
    for (let i = 1; i < fleeDistances.length; i++) {
      expect(fleeDistances[i]).toBeGreaterThanOrEqual(fleeDistances[i - 1] - 1e-6);
    }
    expect(fleeDistances[fleeDistances.length - 1]).toBeGreaterThan(fleeDistances[0] + 8);
    expect(endDistance).toBeGreaterThan(10);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

const BLOCKER = { x: 32.25, z: 20.25, top: 3, width: 4, height: 3, depth: 8 };

function spawnCampBlocker(sim: Simulation): Entity {
  const camp = entity('Camp', { x: BLOCKER.x, y: BLOCKER.top, z: BLOCKER.z });
  camp.solid = { width: BLOCKER.width, height: BLOCKER.height, depth: BLOCKER.depth, color: '#7a5b3a' };
  // Same production path as prefab spawns: scene change + structural nav invalidation.
  sim.replicate([camp], []);
  return camp;
}

function insideBlocker(pos: { x: number; z: number }): boolean {
  const minX = BLOCKER.x - BLOCKER.width / 2;
  const maxX = BLOCKER.x + BLOCKER.width / 2;
  const minZ = BLOCKER.z - BLOCKER.depth / 2;
  const maxZ = BLOCKER.z + BLOCKER.depth / 2;
  return pos.x > minX + 0.01 && pos.x < maxX - 0.01 && pos.z > minZ + 0.01 && pos.z < maxZ - 0.01;
}

test('an NPC replans around a camp placed in its path', async () => {
  const zone = flatZone('ReplanZone', 64, 64);
  const scout = entity('Scout', { x: 10.25, y: 0, z: 20.25 });
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    expect(director.moveToPoint(scout.id, 54.25, 0, 20.25, { stopDistance: 0.7 })).toBe(true);
    let spawned = false;
    let blockerViolations = 0;
    const violationSamples: string[] = [];
    let ticks = 0;
    const maxTicks = 1800;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
      const state = director.state(scout.id);
      if (!spawned && pos.x > 26 && pos.x < 28) {
        spawnCampBlocker(sim);
        spawned = true;
        continue;
      }
      if (spawned && insideBlocker(pos)) {
        blockerViolations++;
        if (violationSamples.length < 5)
          violationSamples.push(`tick ${ticks} (${pos.x.toFixed(2)},${pos.z.toFixed(2)})`);
      }
      if (state?.status === 'arrived' || state?.status === 'failed') break;
    }
    const end = sim.scene.position(scout.id);
    const state = director.state(scout.id);
    const stats = director.stats();
    console.log(
      `[npc-navigation] replan: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `spawned=${spawned} status=${state?.status} replans=${state?.replans} totalReplans=${stats.replans} ` +
        `end=(${end.x.toFixed(2)},${end.z.toFixed(2)}) blockerViolations=${blockerViolations}` +
        (violationSamples.length ? ` samples=${JSON.stringify(violationSamples)}` : ''),
    );
    expect(spawned).toBe(true);
    expect(state?.status).toBe('arrived');
    expect(state?.replans ?? 0).toBeGreaterThanOrEqual(1);
    expect(stats.replans).toBeGreaterThanOrEqual(1);
    expect(blockerViolations).toBe(0);
    expect(Math.hypot(end.x - 54.25, end.z - 20.25)).toBeLessThanOrEqual(0.7 + 0.05);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('removing the obstruction restores the direct route', async () => {
  const zone = flatZone('RestoreRoute', 64, 64);
  const start = { x: 10.25, z: 20.25 };
  const goal = { x: 54.25, z: 20.25 };
  const scout = entity('Scout', { x: start.x, y: 0, z: start.z });
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    expect(director.moveToPoint(scout.id, goal.x, 0, goal.z, { stopDistance: 0.7 })).toBe(true);
    let spawned = false;
    let blockerId: string | undefined;
    let arrivedOut = false;
    let arrivedBack = false;
    let blockedDistance = 0;
    let returnDistance = 0;
    const previous = { ...sim.scene.position(scout.id) };
    let ticks = 0;
    const maxTicks = 2400;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
      const state = director.state(scout.id);
      const moved = Math.hypot(pos.x - previous.x, pos.z - previous.z);
      if (!arrivedOut) blockedDistance += moved;
      else if (!arrivedBack) returnDistance += moved;
      previous.x = pos.x;
      previous.z = pos.z;
      if (!spawned && pos.x > 26 && pos.x < 28) {
        blockerId = spawnCampBlocker(sim).id;
        spawned = true;
        continue;
      }
      if (!arrivedOut && state?.status === 'arrived') {
        arrivedOut = true;
        expect(director.stats().replans).toBeGreaterThanOrEqual(1);
        // Remove the obstruction through the scene change path; the sim invalidates
        // the changed structural bounds and rebuilds the affected tiles on demand.
        sim.replicate([], [blockerId!]);
        expect(sim.scene.nodes.has(blockerId!)).toBe(false);
        expect(director.moveToPoint(scout.id, start.x, 0, start.z, { stopDistance: 0.7 })).toBe(true);
        continue;
      }
      if (arrivedOut && state?.status === 'arrived') {
        arrivedBack = true;
        break;
      }
    }
    const end = sim.scene.position(scout.id);
    console.log(
      `[npc-navigation] restore: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `out=${arrivedOut} back=${arrivedBack} blockedDistance=${blockedDistance.toFixed(2)} ` +
        `returnDistance=${returnDistance.toFixed(2)} end=(${end.x.toFixed(2)},${end.z.toFixed(2)})`,
    );
    expect(spawned).toBe(true);
    expect(arrivedOut).toBe(true);
    expect(arrivedBack).toBe(true);
    expect(blockedDistance).toBeGreaterThan(46);
    // Return leg with the camp gone takes the direct route: shorter than the detour run.
    expect(returnDistance).toBeLessThan(blockedDistance - 2);
    expect(returnDistance).toBeLessThan(46);
    expect(Math.hypot(end.x - start.x, end.z - start.z)).toBeLessThanOrEqual(0.7 + 0.05);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('an unreachable target fails without a retry storm', async () => {
  await withGenerousNavBudget(() => {
    // 32x32 keeps the reachable region inside the 12000-expansion proof budget so
    // findPath resolves 'unreachable' rather than exhaustions reporting 'budget'.
    // The generous director query budget (queryBudgetMs 64, queryMaxMs 256,
    // maxTimeRetries 8) keeps the exhaustive unreachability proof from being cut
    // by the wall-clock time slice under full-suite CPU load.
    const zone = flatZone('SealedRoom', 32, 32);
    // Sealed 5x5 room interior around (16, 16): walls on all four sides.
    addSolid(zone, 'room-n', 16, 3, 13.5, 6, 3, 0.5);
    addSolid(zone, 'room-s', 16, 3, 18.5, 6, 3, 0.5);
    addSolid(zone, 'room-w', 13.5, 3, 16, 0.5, 3, 6);
    addSolid(zone, 'room-e', 18.5, 3, 16, 0.5, 3, 6);
    const scout = entity('Scout', { x: 4.25, y: 0, z: 16.25 });
    zone.entities.push(scout);
    const director = inlineDir(zone, {
      queryBudgetMs: 64,
      queryMaxMs: 256,
      maxTimeRetries: 8,
      maxConstrainedRetries: 6,
    });
    try {
      expect(director.moveToPoint(scout.id, 16, 0, 16, { stopDistance: 0.7 })).toBe(true);
      const startPos = { ...scout.transform };
      let failedAt = -1;
      let ticks = 0;
      const maxTicks = 800;
      const startedAt = performance.now();
      for (; ticks < maxTicks; ticks++) {
        director.tick(0.05);
        drainNav(director, 8, 40);
        if (director.state(scout.id)?.status === 'failed') {
          failedAt = ticks;
          break;
        }
      }
      const failedState = director.state(scout.id)!;
      const failedRequests = failedState.requests;
      const failedTotal = director.stats().requests;
      const failedReason = failedState.failureReason;
      // Re-submitting the same sealed destination during cooldown is refused.
      const cooldownRefused = director.moveToPoint(scout.id, 16, 0, 16, { stopDistance: 0.7 });
      // Further simulation time (well past the 5 s failure cooldown length) must not
      // trigger more requests for the failed intent.
      for (let i = 0; i < 200; i++) {
        director.tick(0.05);
        drainNav(director, 8, 40);
      }
      const laterState = director.state(scout.id)!;
      const pos = scout.transform;
      console.log(
        `[npc-navigation] unreachable: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
          `status=${failedState.status} reason=${failedReason} requests=${failedRequests} ` +
          `totalRequests=${failedTotal} cooldownRefused=${String(cooldownRefused)} ` +
          `laterRequests=${laterState.requests} laterTotal=${director.stats().requests}`,
      );
      expect(failedAt).toBeGreaterThanOrEqual(0);
      expect(failedState.status).toBe('failed');
      expect(failedReason).toBe('unreachable');
      // Bounded request count: the generous query budget lets the exhaustive
      // proof finish on the first post-pending attempt. A retry storm would be
      // hundreds of requests, and the no-growth-after-failure assertions below
      // are the stronger anti-storm check.
      expect(failedRequests).toBeLessThanOrEqual(7);
      expect(failedTotal).toBeLessThanOrEqual(7);
      expect(cooldownRefused).toBe(false);
      expect(laterState.status).toBe('failed');
      expect(laterState.failureReason).toBe('unreachable');
      expect(laterState.requests).toBe(failedRequests);
      expect(director.stats().requests).toBe(failedTotal);
      expect(Math.hypot(pos.x - startPos.x, pos.z - startPos.z)).toBeLessThan(0.05);
    } finally {
      director.dispose();
    }
  });
});

test('a constrained search budget degrades to a bounded failure, not a retry storm', async () => {
  // 64x64 open field: findPath honestly exhausts its expansion cap against the sealed
  // room and reports 'budget' (with no tiles pending) — the director must retry only on
  // the request backoff, bound the retries, and fail with reason 'budget' instead of
  // re-issuing every tick or staying pending forever.
  const zone = flatZone('ConstrainedField', 64, 64);
  // Sealed 6x6 room around (32, 32).
  addSolid(zone, 'room-n', 32, 3, 29, 8, 3, 0.5);
  addSolid(zone, 'room-s', 32, 3, 35, 8, 3, 0.5);
  addSolid(zone, 'room-w', 28.5, 3, 32, 0.5, 3, 8);
  addSolid(zone, 'room-e', 35.5, 3, 32, 0.5, 3, 8);
  const scout = entity('Scout', { x: 10.25, y: 0, z: 32.25 });
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    // Warm the tiles first so the constrained-retry policy is isolated from the
    // legitimate scheduled tile-generation stages (mirrors the storm scratch).
    director.nav.requestTilesAround(32, 32, 64, 0);
    while (director.nav.pending() > 0) {
      director.nav.tick(8);
      await yieldTurn();
    }
    expect(director.moveToPoint(scout.id, 32, 0, 32, { stopDistance: 0.7 })).toBe(true);
    let failed: ReturnType<typeof director.state> = undefined;
    let ticks = 0;
    for (; ticks < 400; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const st = director.state(scout.id);
      if (st?.status === 'failed') {
        failed = st;
        break;
      }
    }
    expect(failed).toBeDefined();
    expect(failed!.failureReason).toBe('budget');
    // Policy-derived bound for one intent: 1 initial attempt + up to
    // maxTimeRetries (3) slice-grown retries + up to 6 truncated-window waits;
    // the no-growth-after-failure assertion below is the anti-storm check.
    expect(failed!.requests).toBeLessThanOrEqual(10);
    const totalAtFail = director.stats().requests;
    // Cooldown refuses an immediate resubmit to the same destination.
    expect(director.moveToPoint(scout.id, 32, 0, 32, { stopDistance: 0.7 })).toBe(false);
    // No post-failure request growth across distant windows (past the cooldown too —
    // the intent is gone, so nothing re-issues it even when the cooldown lapses).
    await tick(sim, 150);
    expect(director.stats().requests).toBe(totalAtFail);
    console.log(
      `[npc-navigation] constrained: ticks=${ticks} reason=${failed!.failureReason} ` +
        `requests=${failed!.requests} total=${totalAtFail}`,
    );
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('moved NPCs are marked for replication via scene.changed', async () => {
  // The authoritative replication path (World.changes broadcasts Op.Node for every
  // scene.changed id) starts here: a locomoting NPC must be marked changed each tick
  // it moves, so connected clients receive its transform.
  const zone = flatZone('ReplicationMark', 64, 64);
  const scout = entity('Scout', { x: 10.25, y: 0, z: 10.25 });
  scout.ai = { enabled: true, role: 'scout', moveSpeed: 4, decisionCooldown: 0.4 };
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    expect(director.moveToPoint(scout.id, 30.25, 0, 10.25, { stopDistance: 0.7 })).toBe(true);
    let changedWhileMoving = 0;
    let movingTicks = 0;
    for (let i = 0; i < 400; i++) {
      sim.update(0.05);
      await yieldTurn();
      const st = director.state(scout.id);
      if (st?.status === 'moving') {
        movingTicks++;
        if (sim.scene.changed.has(scout.id)) changedWhileMoving++;
      }
      if (st?.status === 'arrived') break;
    }
    expect(movingTicks).toBeGreaterThan(10);
    // Every moving tick must carry the replication mark (scene.refresh marks the node).
    expect(changedWhileMoving).toBe(movingTicks);
    expect(director.state(scout.id)?.status).toBe('arrived');
    console.log(
      `[npc-navigation] replication: movingTicks=${movingTicks} changedWhileMoving=${changedWhileMoving}`,
    );
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('Lua drives movement, cancellation and arrival signals', async () => {
  // Lua surface (src/scripting/lua/engine/scene.lua): entity:NavigateTo(x,y,z) -> boolean,
  // entity:StopNavigation() -> boolean, entity:GetNavigationState() -> table, plus
  // navigation.arrived / navigation.interrupted / navigation.failed entity signals.
  const zone = flatZone('LuaSignals', 64, 64);
  const scout = entity('Scout', { x: 10.25, y: 0, z: 20.25 });
  scout.scripts = [{ script: 'nav.lua', props: {} }];
  zone.entities.push(scout);
  zone.scripts = {
    'nav.lua': {
      kind: 'behaviour',
      audience: 'server',
      defaults: {},
      source: `
        local N = {}
        function N:OnReady()
          self.entity:Connect("navigation.arrived", function(x, y, z)
            local st = self.entity:GetNavigationState()
            World.Log(string.format("ARRIVED:%.2f,%.2f,%.2f:STATE:%s", x or -1, y or -1, z or -1, tostring(st and st.status)))
          end)
          self.entity:Connect("navigation.interrupted", function()
            World.Log("INTERRUPTED")
          end)
          self.entity:Connect("navigation.failed", function(reason)
            World.Log("FAILED:" .. tostring(reason))
          end)
          local ok = self.entity:NavigateTo(50.25, 0, 20.25)
          local st = self.entity:GetNavigationState()
          World.Log("NAV1:" .. tostring(ok) .. ":STATE:" .. tostring(st and st.status))
        end
        return N
      `,
    },
    'main.lua': {
      kind: 'main',
      audience: 'server',
      defaults: {},
      source: `
        local M = { phase = 0, wait = 0 }
        function M:OnWorldReady()
          World.OnTick(function()
            local scout = World.Find("Scout")
            if not scout then return end
            if M.phase == 0 then
              local st = scout:GetNavigationState()
              local pos = scout:Position()
              if st and st.status == "moving" and pos and pos.x > 13.5 then
                local ok = scout:StopNavigation()
                local after = scout:GetNavigationState()
                World.Log("CANCEL_CALL:" .. tostring(ok) .. ":STATE:" .. tostring(after and after.status))
                M.phase = 1
              end
            elseif M.phase == 1 then
              M.wait = M.wait + 1
              if M.wait >= 20 then
                local pos = scout:Position()
                local st = scout:GetNavigationState()
                World.Log(string.format("PRE_RELEG:STATE:%s:X:%.2f:Z:%.2f", tostring(st and st.status), pos.x, pos.z))
                local ok = scout:NavigateTo(10.25, 0, 40.25)
                World.Log("RELEG:" .. tostring(ok))
                M.phase = 2
              end
            end
          end)
        end
        return M
      `,
    },
  };
  const { bridge, sim, logs } = await createSim(zone);
  try {
    const start = { ...sim.scene.position(scout.id) };
    let ticks = 0;
    let interruptedAtX = 0;
    let stoppedAt: { x: number; z: number } | undefined;
    let maxStopDrift = 0;
    let stopSamples = 0;
    let arrived = false;
    let arrivalScenePos: { x: number; y: number; z: number } | undefined;
    let previousPos = { ...start };
    let maxStep = 0;
    const startedAt = performance.now();
    const maxTicks = 800;
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
      maxStep = Math.max(maxStep, Math.hypot(pos.x - previousPos.x, pos.z - previousPos.z));
      previousPos = { x: pos.x, y: pos.y, z: pos.z };
      const idxCancel = logs.findIndex((l) => l.includes('CANCEL_CALL'));
      const idxReleg = logs.findIndex((l) => l.includes('RELEG:'));
      if (idxCancel >= 0 && !stoppedAt) {
        stoppedAt = { x: pos.x, z: pos.z };
        interruptedAtX = pos.x - start.x;
      }
      if (stoppedAt && logs.some((l) => l.includes('INTERRUPTED')) && idxReleg < 0) {
        maxStopDrift = Math.max(maxStopDrift, Math.hypot(pos.x - stoppedAt.x, pos.z - stoppedAt.z));
        stopSamples++;
      }
      if (logs.some((l) => l.includes('nav.lua · ARRIVED'))) {
        arrived = true;
        arrivalScenePos = { x: pos.x, y: pos.y, z: pos.z };
        break;
      }
      if (logs.some((l) => l.includes('FAILED'))) break;
    }
    const end = sim.scene.position(scout.id);
    const endDistance = Math.hypot(end.x - 10.25, end.z - 40.25);
    const luaLogs = logs.filter((l) => l.includes('nav.lua') || l.includes('main.lua'));
    const idx = (needle: string) => logs.findIndex((l) => l.includes(needle));
    console.log(
      `[npc-navigation] lua-nav: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `interruptedAtX=${interruptedAtX.toFixed(2)} stopSamples=${stopSamples} stopDrift=${maxStopDrift.toFixed(4)} ` +
        `arrived=${arrived} endDistance=${endDistance.toFixed(2)} status=${sim.navDirector!.state(scout.id)?.status} ` +
        `maxStep=${maxStep.toFixed(4)} arrivalScene=${arrivalScenePos ? `(${arrivalScenePos.x.toFixed(2)},${arrivalScenePos.y.toFixed(2)},${arrivalScenePos.z.toFixed(2)})` : 'none'} ` +
        `signals=${JSON.stringify(luaLogs)}`,
    );
    expect(logs.some((l) => l.includes('NAV1:true'))).toBe(true);
    expect(logs.filter((l) => l.includes('INTERRUPTED'))).toHaveLength(1);
    expect(logs.some((l) => l.includes('CANCEL_CALL:true:STATE:cancelled'))).toBe(true);
    expect(logs.some((l) => l.includes('PRE_RELEG:STATE:cancelled'))).toBe(true);
    expect(logs.some((l) => l.includes('RELEG:true'))).toBe(true);
    expect(logs.some((l) => l.includes('FAILED'))).toBe(false);
    // Ordering: cancel -> interrupted signal -> stay stopped -> re-navigate -> arrive.
    expect(idx('CANCEL_CALL')).toBeGreaterThan(idx('INTERRUPTED'));
    expect(idx('RELEG:')).toBeGreaterThan(idx('CANCEL_CALL'));
    expect(idx('nav.lua · ARRIVED')).toBeGreaterThan(idx('RELEG:'));
    expect(interruptedAtX).toBeGreaterThan(2);
    expect(stopSamples).toBeGreaterThan(3);
    expect(maxStopDrift).toBeLessThan(1e-6);
    expect(arrived).toBe(true);
    expect(sim.navDirector!.state(scout.id)?.status).toBe('arrived');
    // Movement speed: the Scout has no ai.moveSpeed spec, so the director uses
    // the default 3.6 u/s; dt=0.05 caps per-tick progress at 0.18 units.
    expect(maxStep).toBeGreaterThanOrEqual(0.12);
    expect(maxStep).toBeLessThanOrEqual(3.6 * 0.05 + 0.02);
    const arrivedLogs = logs.filter((l) => l.includes('nav.lua · ARRIVED'));
    expect(arrivedLogs).toHaveLength(1);
    // The arrival signal now carries the entity's ACTUAL position at arrival,
    // not the requested destination: it must be within stopDistance of the
    // request, equal the scout's scene position when the signal fired, and
    // carry STATE:arrived.
    const arrivedMatch = arrivedLogs[0].match(/ARRIVED:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+):STATE:(\w+)/);
    expect(arrivedMatch).not.toBeNull();
    const arrivalX = Number(arrivedMatch![1]);
    const arrivalY = Number(arrivedMatch![2]);
    const arrivalZ = Number(arrivedMatch![3]);
    expect(arrivedMatch![4]).toBe('arrived');
    const arrivalToDestination = Math.hypot(arrivalX - 10.25, arrivalZ - 40.25);
    expect(arrivalToDestination).toBeLessThanOrEqual(0.7 + 0.05);
    expect(arrivalScenePos).toBeDefined();
    const arrivalToScene = Math.hypot(
      arrivalX - arrivalScenePos!.x,
      arrivalY - arrivalScenePos!.y,
      arrivalZ - arrivalScenePos!.z,
    );
    expect(arrivalToScene).toBeLessThanOrEqual(0.05);
    console.log(
      `[npc-navigation] lua-arrival: signal=(${arrivalX},${arrivalY},${arrivalZ}) ` +
        `toDestination=${arrivalToDestination.toFixed(3)} toScene=${arrivalToScene.toFixed(4)}`,
    );
    expect(endDistance).toBeLessThanOrEqual(0.7 + 0.05);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('zone disposal during pending navigation is clean', async () => {
  const zone = flatZone('DisposeCold', 128, 128);
  const scout = entity('Scout', { x: 10.25, y: 0, z: 20.25 });
  zone.entities.push(scout);
  const first = await createSim(zone);
  try {
    const director = first.sim.navDirector!;
    expect(director.moveToPoint(scout.id, 120.25, 0, 120.25, { stopDistance: 0.7 })).toBe(true);
    // Tick until cold tile generation is provably queued/in-flight (the shared
    // cross-zone budget may delay the first request by a few ticks when the
    // previous zone just spent the window), then dispose while pending > 0.
    let ticks = 0;
    let pending = 0;
    while (ticks < 200) {
      first.sim.update(0.05);
      ticks++;
      pending = director.nav.pending();
      if (pending > 0 && ticks >= 3) break;
      await yieldTurn();
    }
    const navStats = director.nav.stats();
    const poolDuring = navigationWorkerPoolStats();
    expect(pending).toBeGreaterThan(0);
    expect(director.state(scout.id)?.status).toBe('pending');
    // Dispose is idempotent and must not throw with queued/in-flight tiles.
    expect(() => {
      first.sim.dispose();
      first.sim.dispose();
    }).not.toThrow();
    const poolAfter = navigationWorkerPoolStats();
    if (navStats.mode === 'worker') {
      // The director's leased navigation worker is released back to the shared pool.
      expect(poolAfter.idle).toBeGreaterThan(poolDuring.idle);
      expect(poolAfter.live).toBeGreaterThanOrEqual(1);
    }
    console.log(
      `[npc-navigation] dispose-cold: ticks=${ticks} pendingAtDispose=${pending} mode=${navStats.mode} ` +
        `inFlight=${navStats.inFlight} poolDuring=${JSON.stringify(poolDuring)} ` +
        `poolAfter=${JSON.stringify(poolAfter)}`,
    );
  } finally {
    first.sim.dispose();
    first.bridge.close();
  }

  // A fresh simulation constructs and navigates normally after the cold disposal.
  const secondZone = flatZone('AfterDispose', 32, 32);
  const scout2 = entity('Scout2', { x: 4.25, y: 0, z: 16.25 });
  secondZone.entities.push(scout2);
  const second = await createSim(secondZone);
  try {
    const director2 = second.sim.navDirector!;
    expect(director2.moveToPoint(scout2.id, 24.25, 0, 16.25, { stopDistance: 0.7 })).toBe(true);
    let arrived = false;
    let ticks = 0;
    for (; ticks < 300; ticks++) {
      second.sim.update(0.05);
      await yieldTurn();
      if (director2.state(scout2.id)?.status === 'arrived') {
        arrived = true;
        break;
      }
    }
    const end = second.sim.scene.position(scout2.id);
    console.log(
      `[npc-navigation] after-dispose: ticks=${ticks} arrived=${arrived} mode=${director2.nav.stats().mode} ` +
        `end=(${end.x.toFixed(2)},${end.z.toFixed(2)})`,
    );
    expect(arrived).toBe(true);
    expect(end.x).toBeGreaterThan(20);
  } finally {
    second.sim.dispose();
    second.bridge.close();
  }
});

test('multiple NPCs navigate concurrently across two zones within the shared budget', async () => {
  const zoneA = flatZone('ZoneA', 32, 32);
  const zoneB = flatZone('ZoneB', 32, 32);
  const scoutA = entity('ScoutA', { x: 4.25, y: 0, z: 8.25 });
  const scoutB = entity('ScoutB', { x: 4.25, y: 0, z: 24.25 });
  zoneA.entities.push(scoutA);
  zoneB.entities.push(scoutB);
  const a = await createSim(zoneA);
  let b: Awaited<ReturnType<typeof createSim>> | undefined;
  try {
    b = await createSim(zoneB);
    const dirA = a.sim.navDirector!;
    const dirB = b.sim.navDirector!;
    resetNavigationBudget();
    expect(dirA.moveToPoint(scoutA.id, 28.25, 0, 24.25, { stopDistance: 0.7 })).toBe(true);
    expect(dirB.moveToPoint(scoutB.id, 28.25, 0, 8.25, { stopDistance: 0.7 })).toBe(true);
    const budgetBefore = navigationBudgetStats();
    let maxUsedInWindow = 0;
    let maxUsedSample = '';
    let arrivedA = false;
    let arrivedB = false;
    let ticks = 0;
    const maxTicks = 800;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      a.sim.update(0.05);
      await yieldTurn();
      const afterA = navigationBudgetStats();
      if (afterA.usedMs > maxUsedInWindow) {
        maxUsedInWindow = afterA.usedMs;
        maxUsedSample = `A tick ${ticks}`;
      }
      b.sim.update(0.05);
      await yieldTurn();
      const afterB = navigationBudgetStats();
      if (afterB.usedMs > maxUsedInWindow) {
        maxUsedInWindow = afterB.usedMs;
        maxUsedSample = `B tick ${ticks}`;
      }
      arrivedA = dirA.state(scoutA.id)?.status === 'arrived';
      arrivedB = dirB.state(scoutB.id)?.status === 'arrived';
      if (arrivedA && arrivedB) break;
    }
    const elapsedMs = performance.now() - startedAt;
    const budgetAfter = navigationBudgetStats();
    const posA = a.sim.scene.position(scoutA.id);
    const posB = b.sim.scene.position(scoutB.id);
    const tilesA = dirA.stats().nav.tiles;
    const tilesB = dirB.stats().nav.tiles;
    const statsA = dirA.stats();
    const statsB = dirB.stats();
    const debtMs = navigationBudgetDebtMs();
    const deltaGranted = budgetAfter.totalGrantedMs - budgetBefore.totalGrantedMs;
    const deltaActual = budgetAfter.totalActualMs - budgetBefore.totalActualMs;
    const windowDelta = budgetAfter.windows - budgetBefore.windows;
    const requestDelta = statsA.requests + statsB.requests;
    console.log(
      `[npc-navigation] two-zones: ticks=${ticks} ms=${elapsedMs.toFixed(1)} arrived=(${arrivedA},${arrivedB}) ` +
        `tiles=(${tilesA},${tilesB}) requests=${requestDelta} replans=${statsA.replans + statsB.replans} ` +
        `grantedDelta=${deltaGranted.toFixed(2)}ms actualDelta=${deltaActual.toFixed(2)}ms windowsDelta=${windowDelta} ` +
        `windowMs=${budgetAfter.windowMs} budgetMs=${budgetAfter.budgetMs} debtMs=${debtMs} burstMs=${budgetAfter.burstMs} ` +
        `usedMs=${budgetAfter.usedMs.toFixed(2)} remainingMs=${budgetAfter.remainingMs.toFixed(2)} ` +
        `maxUsedSampled=${maxUsedInWindow.toFixed(2)}ms@${maxUsedSample} ` +
        `totalActual=${budgetAfter.totalActualMs.toFixed(2)}ms totalGranted=${budgetAfter.totalGrantedMs.toFixed(2)}ms ` +
        `windows=${budgetAfter.windows} endA=(${posA.x.toFixed(2)},${posA.z.toFixed(2)}) ` +
        `endB=(${posB.x.toFixed(2)},${posB.z.toFixed(2)})`,
    );
    expect(arrivedA).toBe(true);
    expect(arrivedB).toBe(true);
    expect(tilesA).toBeGreaterThan(0);
    expect(tilesB).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(30000);
    expect(Math.hypot(posA.x - 28.25, posA.z - 24.25)).toBeLessThanOrEqual(0.7 + 0.05);
    expect(Math.hypot(posB.x - 28.25, posB.z - 8.25)).toBeLessThanOrEqual(0.7 + 0.05);
    // Shared budget (sliding window of reconciled ACTUAL work, with burst):
    // the burst ceiling is budgetMs + debtMs, usedMs and every sampled window
    // stay under it, and remaining headroom is never negative.
    expect(budgetAfter.burstMs).toBeCloseTo(budgetAfter.budgetMs + debtMs, 9);
    expect(budgetAfter.burstMs).toBe(budgetAfter.budgetMs + debtMs);
    expect(maxUsedInWindow).toBeLessThanOrEqual(budgetAfter.burstMs + 1e-6);
    expect(budgetAfter.usedMs).toBeLessThanOrEqual(budgetAfter.burstMs + 1e-6);
    expect(budgetAfter.remainingMs).toBeGreaterThanOrEqual(0);
    // The accounting is of real measured execution time, not just reservations:
    // substantial nav work happened, and actual time can never exceed the wall
    // clock the loop actually ran for.
    expect(requestDelta).toBeGreaterThanOrEqual(2);
    expect(deltaGranted).toBeGreaterThan(0);
    expect(deltaActual).toBeGreaterThan(0.5);
    expect(deltaActual).toBeLessThanOrEqual(elapsedMs + 1);
  } finally {
    b?.sim.dispose();
    b?.bridge.close();
    a.sim.dispose();
    a.bridge.close();
  }
});

// ---------------------------------------------------------------------------
// Phase 3 correction regressions
// ---------------------------------------------------------------------------

test('useBuiltInLocomotion: false keeps AI decisions hands-off for submitted and Lua intents', async () => {
  const spec = {
    enabled: true,
    role: 'scout',
    moveSpeed: 5,
    decisionCooldown: 0.2,
    softmaxTemperature: 0.01,
    useBuiltInLocomotion: false,
    traitBiases: { curiosity: 90, patience: -50 },
  } as const;

  function watchDirector(director: NavDirector, entityId: string) {
    const calls: { method: string; owner?: string; result: boolean }[] = [];
    const origPoint = director.moveToPoint.bind(director);
    const origEntity = director.moveToEntity.bind(director);
    const origCancel = director.cancel.bind(director);
    director.moveToPoint = (id, x, y, z, opts) => {
      const result = origPoint(id, x, y, z, opts);
      if (id === entityId) calls.push({ method: 'moveToPoint', owner: opts?.owner, result });
      return result;
    };
    director.moveToEntity = (id, target, opts) => {
      const result = origEntity(id, target, opts);
      if (id === entityId) calls.push({ method: 'moveToEntity', owner: opts?.owner, result });
      return result;
    };
    director.cancel = (id, owner) => {
      const result = origCancel(id, owner);
      if (id === entityId) calls.push({ method: 'cancel', owner, result });
      return result;
    };
    return calls;
  }

  // (i) No Lua intent: AI decisions run, but nothing is submitted and the entity stays put.
  {
    const zone = flatZone('OwnNoLocomotion', 64, 64);
    const scout = entity('Scout', { x: 20, y: 0, z: 20 });
    scout.tags = ['npc:scout'];
    scout.ai = { ...spec };
    zone.entities.push(scout);
    const { bridge, sim } = await createSim(zone);
    try {
      const director = sim.navDirector!;
      const calls = watchDirector(director, scout.id);
      const start = { ...sim.scene.position(scout.id) };
      let sawNonIdle = false;
      const tasks = new Set<string>();
      for (let i = 0; i < 120; i++) {
        sim.update(0.05);
        await yieldTurn();
        const task = sim.ai.getAgent(scout.id)?.currentAction?.actionId;
        if (task) {
          tasks.add(task);
          if (task !== 'Idle') sawNonIdle = true;
        }
      }
      const end = sim.scene.position(scout.id);
      const state = director.state(scout.id);
      const cancels = calls.filter((c) => c.method === 'cancel');
      console.log(
        `[npc-navigation] owns-no-loco: tasks=${JSON.stringify([...tasks])} moveCalls=${calls.filter((c) => c.method !== 'cancel').length} ` +
          `cancels=${cancels.length} cancelsAiScopedFalse=${cancels.every((c) => c.owner === 'ai' && c.result === false)} ` +
          `state=${state ? JSON.stringify({ owner: state.owner, status: state.status }) : 'none'} ` +
          `moved=${Math.hypot(end.x - start.x, end.z - start.z).toFixed(4)}`,
      );
      expect(sawNonIdle).toBe(true);
      // No intent submitted (moveToPoint/moveToEntity) by the AI lane at all.
      expect(calls.filter((c) => c.method !== 'cancel')).toEqual([]);
      // Any cancel is owner-scoped to 'ai' and affects nothing (there is no AI intent).
      expect(cancels.every((c) => c.owner === 'ai' && c.result === false)).toBe(true);
      expect(state).toBeUndefined();
      expect(Math.hypot(end.x - start.x, end.z - start.z)).toBeLessThan(1e-6);
    } finally {
      sim.dispose();
      bridge.close();
    }
  }

  // (ii) A Lua-owned intent is active: AI decisions run but never submit, replace or cancel it.
  {
    const zone = flatZone('OwnWithLua', 64, 64);
    const scout = entity('Scout', { x: 20, y: 0, z: 20 });
    scout.tags = ['npc:scout'];
    scout.ai = { ...spec };
    zone.entities.push(scout);
    const { bridge, sim } = await createSim(zone);
    try {
      const director = sim.navDirector!;
      expect(director.moveToPoint(scout.id, 44.25, 0, 20.25, { stopDistance: 0.7 })).toBe(true);
      const calls = watchDirector(director, scout.id);
      let sawNonIdle = false;
      let replansBefore = 0;
      for (let i = 0; i < 120; i++) {
        sim.update(0.05);
        await yieldTurn();
        const task = sim.ai.getAgent(scout.id)?.currentAction?.actionId;
        if (task && task !== 'Idle') sawNonIdle = true;
        const st = director.state(scout.id)!;
        expect(st.owner).toBe('lua');
        expect(st.destination!.x).toBeCloseTo(44.25, 1);
        expect(st.destination!.z).toBeCloseTo(20.25, 1);
        replansBefore = Math.max(replansBefore, st.replans);
      }
      const st = director.state(scout.id)!;
      const pos = sim.scene.position(scout.id);
      const moveCalls = calls.filter((c) => c.method !== 'cancel');
      const cancels = calls.filter((c) => c.method === 'cancel');
      console.log(
        `[npc-navigation] owns-lua-owned: sawNonIdle=${sawNonIdle} moveCalls=${moveCalls.length} ` +
          `cancels=${cancels.length} cancelsAiScopedFalse=${cancels.every((c) => c.owner === 'ai' && c.result === false)} ` +
          `owner=${st.owner} dest=(${st.destination!.x.toFixed(2)},${st.destination!.y.toFixed(2)},${st.destination!.z.toFixed(2)}) ` +
          `pos=(${pos.x.toFixed(2)},${pos.z.toFixed(2)}) replans=${st.replans}`,
      );
      expect(sawNonIdle).toBe(true);
      expect(st.owner).toBe('lua');
      expect(st.destination).toEqual({ x: 44.25, y: 0, z: 20.25 });
      expect(replansBefore).toBe(0);
      // useBuiltInLocomotion:false means the AI submits no intent at all, even
      // with a Lua-owned intent present; any cancel is AI-scoped and a no-op.
      expect(moveCalls).toEqual([]);
      expect(cancels.every((c) => c.owner === 'ai' && c.result === false)).toBe(true);
      // The Lua intent stayed active and moved the entity (self-driven) to/at its destination.
      expect(['moving', 'arrived']).toContain(st.status);
      expect(pos.x).toBeGreaterThan(23);
      if (st.status === 'arrived')
        expect(Math.hypot(pos.x - 44.25, pos.z - 20.25)).toBeLessThanOrEqual(0.7 + 0.05);
    } finally {
      sim.dispose();
      bridge.close();
    }
  }
});

test('owner gating: AI owns after Lua cancel and Lua-owned events never drive an AI action', async () => {
  // (i) AI moveToPoint is refused while Lua owns the intent; after cancel the AI can own one.
  {
    resetNavigationBudget();
    const zone = flatZone('OwnGate', 64, 64);
    const scout = entity('Scout', { x: 20, y: 0, z: 20 });
    scout.tags = ['npc:scout'];
    scout.ai = {
      enabled: true,
      role: 'scout',
      moveSpeed: 4,
      decisionCooldown: 0.3,
      softmaxTemperature: 0.01,
      traitBiases: { curiosity: 90, patience: -50 },
    };
    zone.entities.push(scout);
    const { bridge, sim } = await createSim(zone);
    try {
      const director = sim.navDirector!;
      const calls: { method: string; owner?: string; result: boolean }[] = [];
      const origPoint = director.moveToPoint.bind(director);
      const origEntity = director.moveToEntity.bind(director);
      director.moveToPoint = (id, x, y, z, opts) => {
        const result = origPoint(id, x, y, z, opts);
        if (id === scout.id) calls.push({ method: 'moveToPoint', owner: opts?.owner, result });
        return result;
      };
      director.moveToEntity = (id, target, opts) => {
        const result = origEntity(id, target, opts);
        if (id === scout.id) calls.push({ method: 'moveToEntity', owner: opts?.owner, result });
        return result;
      };
      const luaDest = { x: 52.25, y: 0, z: 20.25 };
      expect(
        director.moveToPoint(scout.id, luaDest.x, luaDest.y, luaDest.z, {
          stopDistance: 0.7,
          owner: 'lua',
        }),
      ).toBe(true);
      // Direct API: an AI-owned intent is refused while the Lua intent is active.
      expect(director.moveToPoint(scout.id, 30, 0, 30, { owner: 'ai' })).toBe(false);
      // A Lua-owned cancel of the AI intent does nothing; AI cannot cancel the Lua intent either.
      expect(director.cancel(scout.id, 'ai')).toBe(false);
      let refusedAi = 0;
      for (let i = 0; i < 100; i++) {
        sim.update(0.05);
        await yieldTurn();
        const st = director.state(scout.id)!;
        expect(st.owner).toBe('lua');
        expect(st.destination!.x).toBe(luaDest.x);
        expect(st.destination!.z).toBe(luaDest.z);
        refusedAi = calls.filter((c) => c.owner === 'ai' && c.method !== 'cancel' && !c.result).length;
      }
      expect(refusedAi).toBeGreaterThan(0);
      expect(calls.some((c) => c.owner === 'ai' && c.result === true)).toBe(false);
      const mid = director.state(scout.id)!;
      expect(mid.owner).toBe('lua');
      expect(sim.scene.position(scout.id).x).toBeGreaterThan(21);
      // Cancel (any owner): the AI may now own a new intent.
      expect(director.cancel(scout.id)).toBe(true);
      expect(director.state(scout.id)!.status).toBe('cancelled');
      let aiOwned = false;
      let aiTicks = 0;
      for (; aiTicks < 400; aiTicks++) {
        sim.update(0.05);
        await yieldTurn();
        const st = director.state(scout.id);
        if (st?.owner === 'ai' && (st.status === 'pending' || st.status === 'moving')) {
          aiOwned = true;
          break;
        }
      }
      const owned = director.state(scout.id);
      console.log(
        `[npc-navigation] owner-gate: refusedAiAttempts=${refusedAi} midX=${sim.scene.position(scout.id).x.toFixed(2)} ` +
          `aiOwned=${aiOwned} aiTicks=${aiTicks} owner=${owned?.owner} status=${owned?.status} ` +
          `dest=${owned?.destination ? `(${owned.destination.x.toFixed(2)},${owned.destination.y.toFixed(2)},${owned.destination.z.toFixed(2)})` : 'none'}`,
      );
      expect(aiOwned).toBe(true);
      expect(owned!.owner).toBe('ai');
    } finally {
      sim.dispose();
      bridge.close();
    }
  }

  // (ii) Lua-owned arrived/failed/replanned events never switch a concurrent AI action
  //      or trigger interaction; an AI-owned arrival does.
  {
    const zone = flatZone('OwnEvents', 64, 64);
    const scout = entity('Scout', { x: 20, y: 0, z: 20 });
    scout.tags = ['npc:scout'];
    scout.ai = { enabled: true, role: 'scout', decisionCooldown: 1.6 };
    const chest = entity('Treasure', { x: 24, y: 0, z: 20 });
    chest.affordances = { reward: 0.95, curiosity: 0.8, interaction: 0.9 };
    zone.entities.push(scout, chest);
    const { bridge, sim } = await createSim(zone);
    try {
      const director = sim.navDirector!;
      const host = (
        sim.ai as unknown as { host: { onInteract: (actor: string, target: string) => void } }
      ).host;
      const interacts: [string, string][] = [];
      const originalInteract = host.onInteract;
      host.onInteract = (actor, target) => {
        interacts.push([actor, target]);
        originalInteract(actor, target);
      };
      const agent = sim.ai.getAgent(scout.id)!;
      agent.currentAction = {
        executionId: 1,
        actionId: 'ApproachEntity',
        label: 'Check Chest',
        score: 1,
        rawScore: 1,
        target: {
          key: `ApproachEntity|entity:${chest.id}`,
          entityId: chest.id,
          point: { x: 24, y: 0, z: 20 },
          distance: 4,
          source: 'entity',
        },
        definition: {
          target: { kind: 'self' },
          scoring: { base: 1, considerations: [] },
          steps: [{ kind: 'navigate', to: 'target' }, { kind: 'interact' }],
        },
        source: 'authored',
        startedAt: 0,
        stepIndex: 0,
        stepStartedAt: 0,
        animationTokens: [],
        nextInterruptCheckAt: Number.POSITIVE_INFINITY,
        step: {
          kind: 'navigate',
          token: '1:0',
          started: true,
          completed: false,
          navExpected: { x: 24, y: 0, z: 20 },
        },
      };
      agent.decisionDueAt = Number.POSITIVE_INFINITY;
      const fire = director.onNavEvent!;
      const arrival = { x: 24, y: 0, z: 20 };
      const destination = { x: 24, y: 0, z: 20 };
      fire(scout.id, { kind: 'arrived', owner: 'lua', arrival, destination });
      fire(scout.id, { kind: 'failed', owner: 'lua', reason: 'unreachable', destination });
      fire(scout.id, { kind: 'replanned', owner: 'lua', destination });
      expect(agent.currentAction?.actionId).toBe('ApproachEntity');
      expect(interacts).toEqual([]);
      // AI-owned arrival completes navigate and dispatches the next authored interact step.
      fire(scout.id, { kind: 'arrived', owner: 'ai', arrival, destination });
      expect(interacts).toEqual([[scout.id, chest.id]]);
      expect(agent.currentAction).toBeUndefined();
      // Duplicate AI-owned arrival does not interact again.
      fire(scout.id, { kind: 'arrived', owner: 'ai', arrival, destination });
      expect(interacts).toHaveLength(1);
      console.log(
        `[npc-navigation] event-owner-gate: luaEventsAction=${'unchanged'} interacts=${JSON.stringify(interacts)} ` +
          `finalAction=${agent.currentAction?.actionId ?? 'none'}`,
      );
    } finally {
      sim.dispose();
      bridge.close();
    }
  }
});

test('multi-storey floors: upper-floor destinations, mid-air failure and floor-aware cooldown', async () => {
  await withGenerousNavBudget(() => {
    // (1) Explicit upper-floor destination is preserved exactly and the agent arrives upstairs.
    {
      const { zone, ground, upper } = twoStoreyZone('FloorUpper');
      const scout = addAgent(zone, 'Scout', 15.25, ground, 4.25);
      // Deterministic multi-storey query: avoid wall-clock budget retries under full-suite CPU load.
      const dir = inlineDir(zone, {
        queryBudgetMs: 64,
        queryMaxMs: 256,
        maxTimeRetries: 8,
        maxConstrainedRetries: 6,
      });
      try {
        const gp = dir.groundPoint(12.25, 20.25, upper);
        expect(Math.abs(gp.y - upper)).toBeLessThan(1e-3);
        expect(dir.moveToPoint(scout.id, 12.25, upper, 20.25, { stopDistance: 0.7 })).toBe(true);
        const initial = dir.state(scout.id)!;
        expect(initial.destination).toEqual({ x: 12.25, y: upper, z: 20.25 });
        expect(initial.destination!.y).toBe(upper);
        let ticks = 0;
        let status = initial.status;
        for (; ticks < 1200; ticks++) {
          dir.tick(0.05);
          drainNav(dir, 8, 40);
          status = dir.state(scout.id)!.status;
          if (status === 'arrived' || status === 'failed') break;
        }
        const finalState = dir.state(scout.id)!;
        const end = scout.transform;
        console.log(
          `[npc-navigation] floors-upper: ticks=${ticks} status=${status} reason=${finalState.failureReason ?? '-'} ` +
            `requests=${finalState.requests} replans=${finalState.replans} end=(${end.x.toFixed(2)},${end.y.toFixed(2)},${end.z.toFixed(2)}) ` +
            `destY=${finalState.destination?.y.toFixed(2)} gpY=${gp.y.toFixed(2)}`,
        );
        expect(status).toBe('arrived');
        // The intent was created at the exact caller y; after the path resolves the
        // destination is the snapped waypoint (float32 tile floor precision).
        expect(finalState.destination!.y).toBeCloseTo(upper, 2);
        expect(Math.abs(end.y - upper)).toBeLessThanOrEqual(0.4 + 1e-3);
        expect(Math.hypot(end.x - 12.25, end.z - 20.25)).toBeLessThanOrEqual(0.7 + 0.05);
      } finally {
        dir.dispose();
      }
    }

    // (2) A mid-air y fails 'no-data' without silently replacing the destination.
    {
      const { zone, ground, upper } = twoStoreyZone('FloorMidAir');
      const scout = addAgent(zone, 'Scout', 15.25, ground, 4.25);
      const dir = inlineDir(zone, { replanCooldownMs: 100 });
      const events: NavEvent[] = [];
      dir.onNavEvent = (_id, ev) => events.push(ev);
      try {
        const bogusY = upper + 4;
        expect(dir.moveToPoint(scout.id, 12.25, bogusY, 20.25, { stopDistance: 0.7 })).toBe(true);
        expect(dir.state(scout.id)!.destination!.y).toBe(bogusY);
        let ticks = 0;
        let status = dir.state(scout.id)!.status;
        for (; ticks < 600; ticks++) {
          dir.tick(0.05);
          drainNav(dir, 8, 40);
          status = dir.state(scout.id)!.status;
          if (status === 'failed' || status === 'arrived') break;
        }
        const st = dir.state(scout.id)!;
        console.log(
          `[npc-navigation] floors-midair: ticks=${ticks} status=${status} reason=${st.failureReason ?? '-'} ` +
            `destY=${st.destination?.y} requests=${st.requests} events=${JSON.stringify(events.map((e) => e.kind + (e.reason ? ':' + e.reason : '')))}`,
        );
        expect(status).toBe('failed');
        expect(st.failureReason).toBe('no-data');
        expect(st.destination!.y).toBe(bogusY);
        expect(st.destination!.x).toBe(12.25);
        expect(events.some((e) => e.kind === 'failed' && e.reason === 'no-data')).toBe(true);
      } finally {
        dir.dispose();
      }
    }

    // (3) A ground failure cooldown blocks a same-XZ same-floor request but allows
    //     an upper-floor destination at the same XZ.
    {
      const zone = flatZone('FloorCooldown', 64, 64);
      addSolid(zone, 'arena-n', 32, 3, 20.2, 24, 3, 0.4);
      addSolid(zone, 'arena-s', 32, 3, 43.8, 24, 3, 0.4);
      addSolid(zone, 'arena-w', 20.2, 3, 32, 0.4, 3, 24);
      addSolid(zone, 'arena-e', 43.8, 3, 32, 0.4, 3, 24);
      addSolid(zone, 'room-w', 34.2, 3, 32, 0.4, 3, 8);
      addSolid(zone, 'room-e', 37.8, 3, 32, 0.4, 3, 8);
      addSolid(zone, 'room-n', 36, 3, 28.2, 4, 3, 0.4);
      addSolid(zone, 'room-s', 36, 3, 35.8, 4, 3, 0.4);
      const agent = addAgent(zone, 'Seeker', 26, 0, 32);
      const dir = inlineDir(zone, { queryBudgetMs: 32 });
      try {
        expect(dir.moveToPoint(agent.id, 36, 0, 32, { stopDistance: 0.7 })).toBe(true);
        let ticks = 0;
        let status = '';
        for (; ticks < 800; ticks++) {
          dir.tick(0.05);
          drainNav(dir, 8, 4);
          status = dir.state(agent.id)!.status;
          if (status === 'failed' || status === 'arrived') break;
        }
        const failedState = dir.state(agent.id)!;
        console.log(
          `[npc-navigation] floors-cooldown: ticks=${ticks} status=${failedState.status} reason=${failedState.failureReason ?? '-'} ` +
            `requests=${failedState.requests}`,
        );
        expect(status).toBe('failed');
        expect(failedState.failureReason).toBe('unreachable');
        // Same floor near the failed ground destination: refused during cooldown.
        expect(dir.moveToPoint(agent.id, 36.8, 0, 32.5, { stopDistance: 0.7 })).toBe(false);
        expect(dir.state(agent.id)!.status).toBe('failed');
        expect(dir.state(agent.id)!.destination).toEqual({ x: 36, y: 0, z: 32 });
        // Different floor at the same XZ: allowed.
        expect(dir.moveToPoint(agent.id, 36, 6.1, 32, { stopDistance: 0.7 })).toBe(true);
        const upperState = dir.state(agent.id)!;
        console.log(
          `[npc-navigation] floors-cooldown-upper: status=${upperState.status} dest=${JSON.stringify(upperState.destination)} owner=${upperState.owner}`,
        );
        expect(upperState.status).toBe('pending');
        expect(upperState.owner).toBe('lua');
        expect(upperState.destination).toEqual({ x: 36, y: 6.1, z: 32 });
      } finally {
        dir.dispose();
      }
    }
  });
});

test('invalidation between waypoints replans around a new blocker; far bounds do not', async () => {
  await withGenerousNavBudget(() => {
    // (1) Bounds intersecting a route segment between waypoints (no waypoint inside).
    {
      const zone = flatZone('InvalidateSegment', 32, 32);
      const agent = addAgent(zone, 'Walker', 6.25, 0, 16.25);
      const dir = inlineDir(zone);
      const events: NavEvent[] = [];
      dir.onNavEvent = (_id, ev) => events.push(ev);
      try {
        expect(dir.moveToPoint(agent.id, 26.25, 0, 16.25, { stopDistance: 0.5 })).toBe(true);
        let st = dir.state(agent.id)!;
        for (let i = 0; i < 400; i++) {
          dir.tick(0.05);
          drainNav(dir);
          st = dir.state(agent.id)!;
          if (st.status === 'moving' && st.path.length >= 2) break;
        }
        expect(st.status).toBe('moving');
        expect(st.path.length).toBeGreaterThanOrEqual(2);
        const scene0 = (dir as unknown as { scene: SceneData }).scene;
        const pos0 = scene0.position(agent.id);
        const pts = [{ x: pos0.x, z: pos0.z }, ...st.path.map((p) => ({ x: p.x, z: p.z }))];
        let segIndex = -1;
        let segLen = 0;
        for (let i = 1; i < pts.length; i++) {
          const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
          if (len > segLen) {
            segLen = len;
            segIndex = i;
          }
        }
        expect(segLen).toBeGreaterThan(4);
        const a = pts[segIndex - 1];
        const b = pts[segIndex];
        const mx = (a.x + b.x) / 2;
        const mz = (a.z + b.z) / 2;
        // Blocker perpendicular to the segment: thin along the route, wide across it.
        const alongX = Math.abs(b.x - a.x) >= Math.abs(b.z - a.z);
        const halfX = alongX ? 0.75 : 2;
        const halfZ = alongX ? 2 : 0.75;
        const rect = { minX: mx - halfX, maxX: mx + halfX, minZ: mz - halfZ, maxZ: mz + halfZ };
        for (const p of pts) {
          const inside = p.x >= rect.minX && p.x <= rect.maxX && p.z >= rect.minZ && p.z <= rect.maxZ;
          expect(inside).toBe(false);
        }
        addSolid(zone, 'new-blocker', mx, 3, mz, rect.maxX - rect.minX, 3, rect.maxZ - rect.minZ);
        const nextScene = new SceneData(zone.entities);
        dir.setScene(nextScene);
        dir.invalidate(rect);
        const trigger = (
          dir as unknown as { agents: Map<string, { pendingTrigger?: string }> }
        ).agents.get(agent.id)!.pendingTrigger;
        let replanned = false;
        let violations = 0;
        let ticks = 0;
        for (; ticks < 1000; ticks++) {
          dir.tick(0.05);
          drainNav(dir);
          const pos = nextScene.position(agent.id);
          if (
            pos.x > rect.minX + 0.01 &&
            pos.x < rect.maxX - 0.01 &&
            pos.z > rect.minZ + 0.01 &&
            pos.z < rect.maxZ - 0.01
          )
            violations++;
          const s = dir.state(agent.id)!;
          if (events.some((e) => e.kind === 'replanned' && e.reason === 'invalidated')) replanned = true;
          if (s.status === 'arrived' || s.status === 'failed') break;
        }
        const end = nextScene.position(agent.id);
        const finalState = dir.state(agent.id)!;
        console.log(
          `[npc-navigation] invalidation-hit: segLen=${segLen.toFixed(2)} mid=(${mx.toFixed(2)},${mz.toFixed(2)}) ` +
            `trigger=${String(trigger)} ticks=${ticks} status=${finalState.status} replans=${finalState.replans} ` +
            `requests=${finalState.requests} violations=${violations} end=(${end.x.toFixed(2)},${end.z.toFixed(2)}) ` +
            `events=${JSON.stringify(events.map((e) => e.kind + (e.reason ? ':' + e.reason : '')))}`,
        );
        expect(trigger).toBe('invalidated');
        expect(replanned).toBe(true);
        expect(finalState.replans).toBeGreaterThanOrEqual(1);
        expect(dir.stats().replans).toBeGreaterThanOrEqual(1);
        expect(finalState.status).toBe('arrived');
        expect(violations).toBe(0);
        expect(Math.hypot(end.x - 26.25, end.z - 16.25)).toBeLessThanOrEqual(0.5 + 0.05);
      } finally {
        dir.dispose();
      }
    }

    // (2) Far-away bounds: no invalidated mark, no replan.
    {
      const zone = flatZone('InvalidateFar', 32, 32);
      const agent = addAgent(zone, 'Walker', 6.25, 0, 16.25);
      const dir = inlineDir(zone);
      const events: NavEvent[] = [];
      dir.onNavEvent = (_id, ev) => events.push(ev);
      try {
        expect(dir.moveToPoint(agent.id, 26.25, 0, 16.25, { stopDistance: 0.5 })).toBe(true);
        let st = dir.state(agent.id)!;
        for (let i = 0; i < 400; i++) {
          dir.tick(0.05);
          drainNav(dir);
          st = dir.state(agent.id)!;
          if (st.status === 'moving' && st.path.length >= 2) break;
        }
        expect(st.status).toBe('moving');
        // Route runs along z = 16.25; bounds sit in the far corner near (1..2, 1..2).
        dir.invalidate({ minX: 1, maxX: 2, minZ: 1, maxZ: 2 });
        const trigger = (
          dir as unknown as { agents: Map<string, { pendingTrigger?: string }> }
        ).agents.get(agent.id)!.pendingTrigger;
        expect(trigger).toBeUndefined();
        const replansBefore = dir.state(agent.id)!.replans;
        for (let i = 0; i < 8; i++) {
          dir.tick(0.05);
          drainNav(dir);
        }
        const after = dir.state(agent.id)!;
        console.log(
          `[npc-navigation] invalidation-far: trigger=${String(trigger)} replansBefore=${replansBefore} ` +
            `replansAfter=${after.replans} status=${after.status} invalidatedEvents=${events.filter((e) => e.kind === 'replanned' && e.reason === 'invalidated').length}`,
        );
        expect(after.replans).toBe(replansBefore);
        expect(events.some((e) => e.kind === 'replanned' && e.reason === 'invalidated')).toBe(false);
      } finally {
        dir.dispose();
      }
    }
  });
});

test('removing an entity prunes its navigation record on the next tick', () => {
  const zone = flatZone('EntityCleanup', 32, 32);
  const ghost = addAgent(zone, 'Ghost', 10, 0, 10);
  const scene = new SceneData(zone.entities);
  const dir = new NavDirector(zone, scene, { workerFactory: () => undefined });
  try {
    expect(dir.moveToPoint(ghost.id, 20, 0, 10)).toBe(true);
    expect(dir.stats().agents).toBe(1);
    // Still listed in zone.entities (so the record is kept even if the scene
    // node is missing): only the zone+scene removal prunes it.
    scene.nodes.delete(ghost.id);
    dir.tick(0.05);
    expect(dir.state(ghost.id)).toBeDefined();
    expect(dir.stats().agents).toBe(1);
    zone.entities = zone.entities.filter((e) => e.id !== ghost.id);
    dir.tick(0.05);
    const after = dir.state(ghost.id);
    const stats = dir.stats();
    console.log(
      `[npc-navigation] cleanup: state=${after ? after.status : 'undefined'} agents=${stats.agents} ` +
        `remainingStateIds=${JSON.stringify([...(dir as unknown as { agents: Map<string, unknown> }).agents.keys()])}`,
    );
    expect(after).toBeUndefined();
    expect(stats.agents).toBe(0);
  } finally {
    dir.dispose();
  }
});

test('separation pushes same-floor movers apart but ignores actors on other floors', async () => {
  await withGenerousNavBudget(() => {
    // Same floor: coincident movers are pushed apart.
    {
      const zone = flatZone('SepSameFloor', 64, 64);
      const a = addAgent(zone, 'SameA', 20, 0, 20);
      const b = addAgent(zone, 'SameB', 20, 0, 20);
      const dir = inlineDir(zone);
      try {
        expect(dir.moveToPoint(a.id, 40, 0, 20)).toBe(true);
        expect(dir.moveToPoint(b.id, 40, 0, 20)).toBe(true);
        const recs = (dir as unknown as { agents: Map<string, { state: { status: string } }> }).agents;
        recs.get(a.id)!.state.status = 'moving';
        recs.get(b.id)!.state.status = 'moving';
        (dir as unknown as { applySeparation: (dt: number) => void }).applySeparation(0.05);
        const movedA = Math.hypot(a.transform.x - 20, a.transform.z - 20);
        const movedB = Math.hypot(b.transform.x - 20, b.transform.z - 20);
        const gap = Math.hypot(a.transform.x - b.transform.x, a.transform.z - b.transform.z);
        console.log(
          `[npc-navigation] separation-same: movedA=${movedA.toFixed(3)} movedB=${movedB.toFixed(3)} gap=${gap.toFixed(3)}`,
        );
        expect(movedA).toBeGreaterThan(0.05);
        expect(movedB).toBeGreaterThan(0.05);
        expect(gap).toBeGreaterThan(0.1);
      } finally {
        dir.dispose();
      }
    }
    // Different floors (Δy 2.0 > max(1.2, human height 1.75)): no push.
    {
      const zone = flatZone('SepFloors', 64, 64);
      const low = addAgent(zone, 'Low', 20, 0, 20);
      const high = addAgent(zone, 'High', 20, 2.0, 20);
      const dir = inlineDir(zone);
      try {
        expect(dir.moveToPoint(low.id, 40, 0, 20)).toBe(true);
        expect(dir.moveToPoint(high.id, 40, 2.0, 20)).toBe(true);
        const recs = (dir as unknown as { agents: Map<string, { state: { status: string } }> }).agents;
        recs.get(low.id)!.state.status = 'moving';
        recs.get(high.id)!.state.status = 'moving';
        (dir as unknown as { applySeparation: (dt: number) => void }).applySeparation(0.05);
        const movedLow = Math.hypot(low.transform.x - 20, low.transform.z - 20);
        const movedHigh = Math.hypot(high.transform.x - 20, high.transform.z - 20);
        console.log(
          `[npc-navigation] separation-floors: dy=${Math.abs(high.transform.y - low.transform.y).toFixed(2)} ` +
            `movedLow=${movedLow.toFixed(6)} movedHigh=${movedHigh.toFixed(6)}`,
        );
        expect(movedLow).toBeLessThan(1e-9);
        expect(movedHigh).toBeLessThan(1e-9);
        expect(high.transform.y).toBe(2.0);
      } finally {
        dir.dispose();
      }
    }
  });
});

test('movement speed resolves from ai.moveSpeed, intent speed and explicit follow override', async () => {
  await withGenerousNavBudget(() => {
    const dt = 0.05;
    // (1) Self-driven entity with ai.moveSpeed 2.0 (no intent speed) moves 2.0*dt/tick.
    {
      const zone = flatZone('SpeedAi', 64, 64);
      const a = addAgent(zone, 'AiSpeed', 10, 0, 10);
      a.ai = { enabled: true, useBuiltInLocomotion: false, moveSpeed: 2.0, role: 'scout' };
      const dir = inlineDir(zone);
      try {
        expect(dir.moveToPoint(a.id, 50, 0, 10)).toBe(true);
        const { step, status } = maxSelfDriveStep(dir, a.id, a, dt);
        console.log(
          `[npc-navigation] speed-ai: step=${step.toFixed(4)} expected=${(2.0 * dt).toFixed(4)} status=${status} lastSpeed=${dir.state(a.id)?.lastSpeed}`,
        );
        expect(status).toBe('moving');
        expect(Math.abs(step - 2.0 * dt)).toBeLessThan(0.02);
        expect(Math.abs(step - 3.6 * dt)).toBeGreaterThan(0.05);
        expect(dir.state(a.id)?.lastSpeed).toBeCloseTo(2.0, 6);
      } finally {
        dir.dispose();
      }
    }
    // (2) Intent speed (opts.speed) wins over ai.moveSpeed.
    {
      const zone = flatZone('SpeedIntent', 64, 64);
      const b = addAgent(zone, 'IntentSpeed', 10, 0, 10);
      b.ai = { enabled: true, useBuiltInLocomotion: false, moveSpeed: 5, role: 'scout' };
      const dir = inlineDir(zone);
      try {
        expect(dir.moveToPoint(b.id, 50, 0, 10, { speed: 1.5 })).toBe(true);
        const { step, status } = maxSelfDriveStep(dir, b.id, b, dt);
        console.log(
          `[npc-navigation] speed-intent: step=${step.toFixed(4)} expected=${(1.5 * dt).toFixed(4)} status=${status} lastSpeed=${dir.state(b.id)?.lastSpeed}`,
        );
        expect(status).toBe('moving');
        expect(Math.abs(step - 1.5 * dt)).toBeLessThan(0.02);
        expect(dir.state(b.id)?.lastSpeed).toBeCloseTo(1.5, 6);
      } finally {
        dir.dispose();
      }
    }
    // (3) Explicit follow() speed override wins over intent and ai.moveSpeed.
    {
      const zone = flatZone('SpeedOverride', 64, 64);
      const c = addAgent(zone, 'OverrideSpeed', 10, 0, 10);
      c.ai = { enabled: true, useBuiltInLocomotion: false, moveSpeed: 1.0, role: 'scout' };
      const dir = inlineDir(zone);
      try {
        expect(dir.moveToPoint(c.id, 50, 0, 10, { speed: 1.5 })).toBe(true);
        let status = '';
        let maxStep = 0;
        for (let i = 0; i < 400; i++) {
          dir.follow(c.id, c, dt, 4);
          dir.tick(dt);
          const st = dir.state(c.id)!;
          status = st.status;
          if (status === 'moving') break;
          if (status === 'failed') throw new Error(`override speed intent failed: ${st.failureReason}`);
        }
        expect(status).toBe('moving');
        for (let i = 0; i < 10; i++) {
          const before = { x: c.transform.x, z: c.transform.z };
          dir.follow(c.id, c, dt, 4);
          dir.tick(dt);
          const st = dir.state(c.id)!;
          if (st.status !== 'moving') break;
          const step = Math.hypot(c.transform.x - before.x, c.transform.z - before.z);
          if (step > maxStep) maxStep = step;
        }
        console.log(
          `[npc-navigation] speed-override: step=${maxStep.toFixed(4)} expected=${(4 * dt).toFixed(4)} lastSpeed=${dir.state(c.id)?.lastSpeed}`,
        );
        expect(Math.abs(maxStep - 4 * dt)).toBeLessThan(0.03);
        expect(dir.state(c.id)?.lastSpeed).toBeCloseTo(4, 6);
      } finally {
        dir.dispose();
      }
    }
  });
});

test('a Lua NavigateTo on a critter-profile NPC reports the critter profile and actual arrival position', async () => {
  resetNavigationBudget();
  const zone = flatZone('LuaCritterProfile', 64, 64);
  const critter = entity('Critter', { x: 10.25, y: 0, z: 20.25 });
  critter.ai = { enabled: true, role: 'critter', moveSpeed: 4, movementProfile: 'critter' };
  critter.scripts = [{ script: 'critter_nav.lua', props: {} }];
  zone.entities.push(critter);
  zone.scripts = {
    'critter_nav.lua': {
      kind: 'behaviour',
      audience: 'server',
      defaults: {},
      source: `
        local C = {}
        function C:OnReady()
          self.entity:Connect("navigation.arrived", function(x, y, z)
            local p = self.entity:Position()
            World.Log(string.format(
              "CRIT_ARRIVED:%.2f,%.2f,%.2f:POS:%.2f,%.2f,%.2f",
              x or -1, y or -1, z or -1,
              p and p.x or -1, p and p.y or -1, p and p.z or -1
            ))
          end)
          local ok = self.entity:NavigateTo(50.25, 0, 20.25)
          local st = self.entity:GetNavigationState()
          World.Log("CRIT_NAV:" .. tostring(ok) .. ":PROFILE:" .. tostring(st and st.profile) .. ":STATUS:" .. tostring(st and st.status))
        end
        return C
      `,
    },
  };
  const { bridge, sim, logs } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    let ticks = 0;
    let arrivalScenePos: { x: number; y: number; z: number } | undefined;
    for (; ticks < 800; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      if (logs.some((l) => l.includes('CRIT_ARRIVED:'))) {
        const p = sim.scene.position(critter.id);
        arrivalScenePos = { x: p.x, y: p.y, z: p.z };
        break;
      }
    }
    const logLine = logs.find((l) => l.includes('CRIT_ARRIVED:'));
    const state = director.state(critter.id)!;
    console.log(
      `[npc-navigation] lua-critter: ticks=${ticks} profile=${state.profileName} status=${state.status} ` +
        `destination=${JSON.stringify(state.destination)} arrivalScene=${arrivalScenePos ? `(${arrivalScenePos.x.toFixed(2)},${arrivalScenePos.y.toFixed(2)},${arrivalScenePos.z.toFixed(2)})` : 'none'} ` +
        `logs=${JSON.stringify(logs.filter((l) => l.includes('critter_nav')))}`,
    );
    expect(logs.some((l) => l.includes('CRIT_NAV:true:PROFILE:critter'))).toBe(true);
    expect(state.profileName).toBe('critter');
    expect(state.status).toBe('arrived');
    expect(state.destination).toEqual({ x: 50.25, y: 0, z: 20.25 });
    expect(logLine).toBeDefined();
    const m = logLine!.match(
      /CRIT_ARRIVED:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+):POS:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)/,
    );
    expect(m).not.toBeNull();
    const sig = { x: Number(m![1]), y: Number(m![2]), z: Number(m![3]) };
    const posInLua = { x: Number(m![4]), y: Number(m![5]), z: Number(m![6]) };
    // Signal coordinates are the actual position (same as the entity Position() read
    // in the handler and the scene position when the log appeared), within stopDistance.
    expect(Math.hypot(sig.x - posInLua.x, sig.y - posInLua.y, sig.z - posInLua.z)).toBeLessThanOrEqual(
      0.05,
    );
    expect(arrivalScenePos).toBeDefined();
    expect(
      Math.hypot(sig.x - arrivalScenePos!.x, sig.y - arrivalScenePos!.y, sig.z - arrivalScenePos!.z),
    ).toBeLessThanOrEqual(0.05);
    expect(Math.hypot(sig.x - 50.25, sig.z - 20.25)).toBeLessThanOrEqual(0.7 + 0.05);
  } finally {
    sim.dispose();
    bridge.close();
    resetNavigationBudget();
  }
});

test('a same-XZ different-floor path end accumulates stuck time and resolves bounded', async () => {
  await withGenerousNavBudget(() => {
    const zone = flatZone('StuckSameXZ', 32, 32);
    const agent = addAgent(zone, 'StuckAgent', 10, 0, 10);
    const dir = inlineDir(zone);
    const events: NavEvent[] = [];
    dir.onNavEvent = (_id, ev) => events.push(ev);
    try {
      // Intent to a point whose last waypoint has the actor's XZ but an unreachable y.
      expect(dir.moveToPoint(agent.id, 10, 2.0, 10, { stopDistance: 0.5 })).toBe(true);
      const rec = (
        dir as unknown as {
          agents: Map<
            string,
            {
              state: {
                status: string;
                destination?: { x: number; y: number; z: number };
                path: unknown[];
                waypoint: number;
              };
              wantRequest: boolean;
              waiting: boolean;
              stuckTimer: number;
            }
          >;
        }
      ).agents.get(agent.id)!;
      rec.state.status = 'moving';
      rec.state.destination = { x: 10, y: 2.0, z: 10 };
      rec.state.path = [{ x: 10, y: 2.0, z: 10 }];
      rec.state.waypoint = 0;
      rec.wantRequest = false;
      rec.waiting = false;
      const stuckBefore = rec.stuckTimer;
      for (let i = 0; i < 10; i++) dir.tick(0.05);
      const stuckAfter = rec.stuckTimer;
      let ticks = 0;
      for (; ticks < 800; ticks++) {
        dir.tick(0.05);
        drainNav(dir, 8, 4);
        const s = dir.state(agent.id)!;
        if (s.status === 'failed' || s.status === 'arrived') break;
      }
      const st = dir.state(agent.id)!;
      const stuckEvents = events.filter((e) => e.kind === 'replanned' && e.reason === 'stuck');
      console.log(
        `[npc-navigation] stuck: stuckTimer ${stuckBefore.toFixed(2)}->${stuckAfter.toFixed(2)} ticks=${ticks} ` +
          `status=${st.status} reason=${st.failureReason ?? '-'} replans=${st.replans} requests=${st.requests} ` +
          `stuckReplans=${stuckEvents.length} events=${JSON.stringify(events.map((e) => e.kind + (e.reason ? ':' + e.reason : '')))}`,
      );
      expect(stuckAfter).toBeGreaterThan(stuckBefore);
      expect(stuckEvents.length).toBeGreaterThanOrEqual(1);
      expect(st.replans).toBeGreaterThanOrEqual(1);
      // Bounded resolution: never left silently pending/moving forever.
      expect(['failed', 'arrived']).toContain(st.status);
      expect(ticks).toBeLessThan(800);
    } finally {
      dir.dispose();
    }
  });
});

test('samplePointNear is undefined while tiles are pending and proven reachable after drain', () => {
  resetNavigationBudget();
  const zone = flatZone('SampleReachable', 64, 64);
  addAgent(zone, 'Sampler', 32, 0, 32);
  const dir = inlineDir(zone);
  try {
    // Tiles are cold: the sample must not trigger synchronous generation and is undefined.
    const pendingSample = dir.samplePointNear(32, 32, 6);
    const pendingCount = dir.nav.pending();
    expect(pendingSample).toBeUndefined();
    expect(pendingCount).toBeGreaterThan(0);
    // Build the tiles around the disc, then sample: every returned point is proven reachable.
    dir.nav.requestTilesAround(32, 32, 16, 1);
    const rounds = drainNav(dir, 8, 2000);
    expect(dir.nav.pending()).toBe(0);
    const origin = dir.groundPoint(32, 32, 0);
    const samples: { x: number; y: number; z: number }[] = [];
    for (let i = 0; i < 3; i++) {
      let sampled = dir.samplePointNear(32, 32, 6);
      let retries = 0;
      while (!sampled && retries++ < 20) {
        drainNav(dir, 8, 500);
        sampled = dir.samplePointNear(32, 32, 6);
      }
      expect(sampled).toBeDefined();
      const d = Math.hypot(sampled!.x - 32, sampled!.z - 32);
      expect(d).toBeLessThanOrEqual(6 + 1e-6);
      const path = dir.nav.findPath(origin, sampled!, 'human');
      expect(path.status).toBe('complete');
      samples.push(sampled!);
    }
    console.log(
      `[npc-navigation] samplePointNear: pendingSample=undefined pendingTiles=${pendingCount} drainRounds=${rounds} ` +
        `tiles=${dir.nav.stats().tiles} samples=${JSON.stringify(samples.map((p) => ({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) })))} allComplete=true`,
    );
  } finally {
    dir.dispose();
    resetNavigationBudget();
  }
});

test('Lua World.FindReachableNear returns nil while tiles are pending and a point once reachable', async () => {
  resetNavigationBudget();
  const zone = flatZone('LuaReachableNear', 64, 64);
  zone.scripts = {
    'main.lua': {
      kind: 'main',
      audience: 'server',
      defaults: {},
      source: `
        local M = { tries = 0, got = false }
        function M:OnWorldReady()
          World.OnTick(function()
            if M.got then return end
            M.tries = M.tries + 1
            local x, y, z = World.FindReachableNear(32, 32, 6)
            if x then
              M.got = true
              World.Log(string.format("REACHABLE:%.2f,%.2f,%.2f:TRY:%d", x, y, z, M.tries))
            elseif M.tries == 1 then
              World.Log("REACHABLE_NIL_FIRST")
            end
          end)
        end
        return M
      `,
    },
  };
  const { bridge, sim, logs } = await createSim(zone);
  try {
    let ticks = 0;
    for (; ticks < 600; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      if (logs.some((l) => l.includes('REACHABLE:'))) break;
    }
    const firstNil = logs.find((l) => l.includes('REACHABLE_NIL_FIRST'));
    const hit = logs.find((l) => l.includes('REACHABLE:'));
    console.log(
      `[npc-navigation] lua-reachable-near: ticks=${ticks} firstNil=${Boolean(firstNil)} hit=${hit ?? 'none'} ` +
        `pending=${sim.navDirector!.nav.pending()}`,
    );
    expect(firstNil).toBeDefined();
    expect(hit).toBeDefined();
    const m = hit!.match(/REACHABLE:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+):TRY:(\d+)/);
    expect(m).not.toBeNull();
    const [x, y, z, tries] = [Number(m![1]), Number(m![2]), Number(m![3]), Number(m![4])];
    expect(tries).toBeGreaterThan(1);
    expect(Math.hypot(x - 32, z - 32)).toBeLessThanOrEqual(6 + 0.01);
    expect(Math.abs(y)).toBeLessThanOrEqual(0.1);
  } finally {
    sim.dispose();
    bridge.close();
    resetNavigationBudget();
  }
});
