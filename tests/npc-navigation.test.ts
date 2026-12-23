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
import { entity, type Entity } from '../src/engine/scene';
import { makeZone, type Zone } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { Simulation } from '../src/engine/simulation';
import { createClock } from '../src/scripting/clock';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { navigationBudgetStats } from '../src/engine/navigation/budget';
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
    let sawMovingPath = false;
    const actionSequence: string[] = [];
    let ticks = 0;
    const startedAt = performance.now();
    const maxTicks = 800;
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
      maxDisplacement = Math.max(maxDisplacement, Math.hypot(pos.x - start.x, pos.z - start.z));
      const snap = sim.ai.getAgentStateSnapshot(scout.id);
      const label = `${snap?.task ?? 'none'}:${snap?.actionLabel ?? ''}`;
      if (actionSequence[actionSequence.length - 1] !== label) actionSequence.push(label);
      const state = director.state(scout.id);
      if (state?.status === 'moving' && state.path.length > 0) sawMovingPath = true;
      const arrived = navEvents.some((e) => e.entityId === scout.id && e.kind === 'arrived');
      if (arrived && maxDisplacement > 2) break;
    }
    const end = sim.scene.position(scout.id);
    const finalState = director.state(scout.id);
    console.log(
      `[npc-navigation] wander: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `maxDisplacement=${maxDisplacement.toFixed(2)} actions=${JSON.stringify(actionSequence)} ` +
        `status=${finalState?.status ?? 'none'} end=(${end.x.toFixed(1)},${end.z.toFixed(1)})`,
    );
    expect(maxDisplacement).toBeGreaterThan(2);
    const arrived =
      navEvents.some((e) => e.entityId === scout.id && e.kind === 'arrived') ||
      finalState?.status === 'arrived';
    expect(arrived || sawMovingPath).toBe(true);
    expect(actionSequence.some((a) => a.startsWith('Wander'))).toBe(true);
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
      const task = snap?.task ?? 'None';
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
  // 32x32 keeps the reachable region inside the 12000-expansion proof budget so
  // findPath resolves 'unreachable' rather than exhaustions reporting 'budget'.
  const zone = flatZone('SealedRoom', 32, 32);
  // Sealed 5x5 room interior around (16, 16): walls on all four sides.
  addSolid(zone, 'room-n', 16, 3, 13.5, 6, 3, 0.5);
  addSolid(zone, 'room-s', 16, 3, 18.5, 6, 3, 0.5);
  addSolid(zone, 'room-w', 13.5, 3, 16, 0.5, 3, 6);
  addSolid(zone, 'room-e', 18.5, 3, 16, 0.5, 3, 6);
  const scout = entity('Scout', { x: 4.25, y: 0, z: 16.25 });
  zone.entities.push(scout);
  const { bridge, sim } = await createSim(zone);
  try {
    const director = sim.navDirector!;
    expect(director.moveToPoint(scout.id, 16, 0, 16, { stopDistance: 0.7 })).toBe(true);
    const startPos = { ...sim.scene.position(scout.id) };
    let failedAt = -1;
    let ticks = 0;
    const maxTicks = 800;
    const startedAt = performance.now();
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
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
    await tick(sim, 200);
    const laterState = director.state(scout.id)!;
    const pos = sim.scene.position(scout.id);
    console.log(
      `[npc-navigation] unreachable: ticks=${ticks} ms=${Math.round(performance.now() - startedAt)} ` +
        `status=${failedState.status} reason=${failedReason} requests=${failedRequests} ` +
        `totalRequests=${failedTotal} cooldownRefused=${String(cooldownRefused)} ` +
        `laterRequests=${laterState.requests} laterTotal=${director.stats().requests}`,
    );
    expect(failedAt).toBeGreaterThanOrEqual(0);
    expect(failedState.status).toBe('failed');
    expect(failedReason).toBe('unreachable');
    expect(failedRequests).toBeLessThanOrEqual(4);
    expect(failedTotal).toBeLessThanOrEqual(4);
    expect(cooldownRefused).toBe(false);
    expect(laterState.status).toBe('failed');
    expect(laterState.failureReason).toBe('unreachable');
    expect(laterState.requests).toBe(failedRequests);
    expect(director.stats().requests).toBe(failedTotal);
    expect(Math.hypot(pos.x - startPos.x, pos.z - startPos.z)).toBeLessThan(0.05);
  } finally {
    sim.dispose();
    bridge.close();
  }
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
    expect(failed!.requests).toBeLessThanOrEqual(4);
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
    const startedAt = performance.now();
    const maxTicks = 800;
    for (; ticks < maxTicks; ticks++) {
      sim.update(0.05);
      await yieldTurn();
      const pos = sim.scene.position(scout.id);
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
    const arrivedLogs = logs.filter((l) => l.includes('nav.lua · ARRIVED'));
    expect(arrivedLogs).toHaveLength(1);
    expect(arrivedLogs[0]).toContain('ARRIVED:10.25,0.00,40.25:STATE:arrived');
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
    expect(dirA.moveToPoint(scoutA.id, 28.25, 0, 24.25, { stopDistance: 0.7 })).toBe(true);
    expect(dirB.moveToPoint(scoutB.id, 28.25, 0, 8.25, { stopDistance: 0.7 })).toBe(true);
    const budgetBefore = navigationBudgetStats();
    let maxUsedInWindow = 0;
    let arrivedA = false;
    let arrivedB = false;
    let ticks = 0;
    const maxTicks = 800;
    const startedAt = Date.now();
    for (; ticks < maxTicks; ticks++) {
      a.sim.update(0.05);
      await yieldTurn();
      b.sim.update(0.05);
      await yieldTurn();
      arrivedA = dirA.state(scoutA.id)?.status === 'arrived';
      arrivedB = dirB.state(scoutB.id)?.status === 'arrived';
      maxUsedInWindow = Math.max(maxUsedInWindow, navigationBudgetStats().usedMs);
      if (arrivedA && arrivedB) break;
    }
    const elapsedMs = Date.now() - startedAt;
    const budgetAfter = navigationBudgetStats();
    const posA = a.sim.scene.position(scoutA.id);
    const posB = b.sim.scene.position(scoutB.id);
    const tilesA = dirA.stats().nav.tiles;
    const tilesB = dirB.stats().nav.tiles;
    const grantedDelta = budgetAfter.totalGrantedMs - budgetBefore.totalGrantedMs;
    const windowDelta = budgetAfter.windows - budgetBefore.windows;
    console.log(
      `[npc-navigation] two-zones: ticks=${ticks} ms=${elapsedMs} arrived=(${arrivedA},${arrivedB}) ` +
        `tiles=(${tilesA},${tilesB}) grantedDelta=${grantedDelta.toFixed(2)}ms windowsDelta=${windowDelta} ` +
        `windowMs=${budgetAfter.windowMs} budgetMs=${budgetAfter.budgetMs} ` +
        `totalGranted=${budgetAfter.totalGrantedMs.toFixed(2)}ms windows=${budgetAfter.windows} ` +
        `maxUsedInWindow=${maxUsedInWindow.toFixed(2)}ms endA=(${posA.x.toFixed(2)},${posA.z.toFixed(2)}) ` +
        `endB=(${posB.x.toFixed(2)},${posB.z.toFixed(2)})`,
    );
    expect(arrivedA).toBe(true);
    expect(arrivedB).toBe(true);
    expect(tilesA).toBeGreaterThan(0);
    expect(tilesB).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(30000);
    expect(Math.hypot(posA.x - 28.25, posA.z - 24.25)).toBeLessThanOrEqual(0.7 + 0.05);
    expect(Math.hypot(posB.x - 28.25, posB.z - 8.25)).toBeLessThanOrEqual(0.7 + 0.05);
    // Shared sliding-window budget: no sample exceeds the per-window cap, and the
    // lifetime grant never exceeds cap * windows across the observed span.
    expect(maxUsedInWindow).toBeLessThanOrEqual(budgetAfter.budgetMs + 1e-6);
    expect(budgetAfter.usedMs).toBeLessThanOrEqual(budgetAfter.budgetMs + 1e-6);
    expect(budgetAfter.remainingMs).toBeGreaterThanOrEqual(0);
    expect(grantedDelta).toBeGreaterThan(0);
    expect(grantedDelta).toBeLessThanOrEqual((windowDelta + 1) * budgetAfter.budgetMs + 1e-6);
  } finally {
    b?.sim.dispose();
    b?.bridge.close();
    a.sim.dispose();
    a.bridge.close();
  }
});
