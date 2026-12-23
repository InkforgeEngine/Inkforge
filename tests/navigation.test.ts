import { test, expect } from 'bun:test';
import { entity, SceneData, type Entity } from '../src/engine/scene';
import { makeDimension, makeZone, type Zone } from '../src/engine/world';
import { HOLE, Terrain, defaults, type Point } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { support } from '../src/engine/surfaces';
import { advance, walk } from '../src/engine/movement';
import {
  CRITTER_PROFILE,
  HUMAN_PROFILE,
  LARGE_PROFILE,
  PROFILES,
} from '../src/engine/navigation/profiles';
import type { MovementProfile } from '../src/engine/navigation/types';
import { buildNavTile } from '../src/engine/navigation/geometry';
import { createNav, Nav } from '../src/engine/navigation/query';
import {
  NAV_TILE,
  columnAt,
  spanCeiling,
  spanClearanceAtHeight,
  spanClearanceM,
  spanCount,
  spanFloor,
  spanSlopeDeg,
  tileBytes,
  type NavTile,
} from '../src/engine/navigation/tile';
import {
  claimNavigationBudget,
  navigationBudgetDebtMs,
  navigationBudgetPerWindowMs,
  navigationBudgetStats,
  navigationBudgetWindowMs,
  reconcileNavigationBudget,
  resetNavigationBudget,
} from '../src/engine/navigation/budget';
import {
  acquirePooledNavigationWorker,
  navigationWorkerPoolStats,
  shutdownNavigationWorkerPool,
} from '../src/engine/navigation/worker-pool';

const library = {
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
};

/** Flat authored terrain zone (1 unit = 1 metre, 1 unit cells). */
function flatZone(name: string, width = 32, depth = 32, height = 0): Zone {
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

const sceneOf = (zone: Zone) => new SceneData(zone.entities);

/** Production pattern for bounded generation: query, and while the result is
 *  'budget' with queued tiles, drain the scheduler and retry. */
function settle<T extends { status: string }>(nav: Nav, run: () => T, maxRounds = 8): T {
  let result = run();
  let rounds = 0;
  while (result.status === 'budget' && nav.pending() > 0 && rounds++ < maxRounds) {
    while (nav.pending() > 0) nav.tick(8);
    result = run();
  }
  return result;
}

/** Drain the scheduler queue completely with the given per-tick budget. */
function drain(nav: Nav, budgetMs = 8): number {
  let ticks = 0;
  while (nav.pending() > 0 && ticks++ < 1000) nav.tick(budgetMs);
  return ticks;
}

/** X coordinates where the polyline crosses the horizontal line z = zLine. */
function crossingsAtZ(points: Point[], zLine: number): number[] {
  const out: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dz = b.z - a.z;
    if (Math.abs(dz) < 1e-9) continue;
    const t = (zLine - a.z) / dz;
    if (t < -1e-9 || t > 1 + 1e-9) continue;
    out.push(a.x + (b.x - a.x) * t);
  }
  return out;
}

/** True when the XZ segment a→b touches the closed XZ rectangle. */
function segmentHitsRectXZ(
  a: Point,
  b: Point,
  r: { minX: number; maxX: number; minZ: number; maxZ: number },
): boolean {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  let t0 = 0;
  let t1 = 1;
  for (const axis of [
    { p: a.x, d: dx, lo: r.minX, hi: r.maxX },
    { p: a.z, d: dz, lo: r.minZ, hi: r.maxZ },
  ]) {
    if (Math.abs(axis.d) < 1e-12) {
      if (axis.p < axis.lo || axis.p > axis.hi) return false;
      continue;
    }
    let ta = (axis.lo - axis.p) / axis.d;
    let tb = (axis.hi - axis.p) / axis.d;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }
  return true;
}

/** Generous default budgets so failure cases exhaust instead of hitting caps. */
function navOf(
  zone: Zone,
  scene: SceneData,
  options?: { maxExpansions?: number; maxTilesPerQuery?: number; tileRadius?: number },
): Nav {
  return createNav({ zone, scene }, { maxExpansions: 12000, maxTilesPerQuery: 64, ...options });
}

/** Column reader helper: (floor, ceiling, clearance, slope) list at a world position. */
function spansAt(tile: NavTile, x: number, z: number) {
  const col = columnAt(tile, x, z);
  const out: { floor: number; ceiling: number; clearance: number; slope: number }[] = [];
  for (let i = 0; i < spanCount(tile, col); i++)
    out.push({
      floor: spanFloor(tile, col, i),
      ceiling: spanCeiling(tile, col, i),
      clearance: spanClearanceM(tile, col, i),
      slope: spanSlopeDeg(tile, col, i),
    });
  return out;
}

/**
 * Corridor along z (3 wide interior, walls full z extent) with a slab whose
 * underside is at 1.4 m over z 26..38. The corridor is the only route.
 */
function lowCorridorZone(name = 'LowCorridor'): Zone {
  const zone = flatZone(name, 64, 64);
  addSolid(zone, 'wall-west', 29.8, 3, 32, 0.4, 3, 64);
  addSolid(zone, 'wall-east', 33.2, 3, 32, 0.4, 3, 64);
  addSolid(zone, 'ceiling', 31.5, 1.7, 32, 3, 0.3, 12);
  return zone;
}

/**
 * Interior (empty terrain) low chamber: 8×8 floor at 0 with a 1.4 m ceiling at
 * 1.4..1.7. Thin fins on the ceiling top keep the roof surface out of profile
 * clearance; columns outside the chamber footprint have no spans at all.
 */
function lowChamberZone(name = 'LowChamber'): Zone {
  const grid = { ...defaults, width: 64, depth: 64, empty: true };
  const zone = makeZone(name, library, grid, settings, new Terrain(grid));
  addSolid(zone, 'floor', 32, 0, 32, 8, 0.25, 8);
  addSolid(zone, 'ceiling', 32, 1.7, 32, 8, 0.3, 8);
  for (let k = 0; k < 16; k++) addSolid(zone, 'fin-' + k, 28.5 + 0.5 * k, 2.7, 32, 0.2, 1, 8);
  return zone;
}

/**
 * Follow a straight waypoint pair with the real movement primitive (`advance`
 * slides and substeps ≤ 0.1). Returns true when the next waypoint is reached
 * within tolerance without stalling.
 */
function walkSegment(zone: Zone, scene: SceneData, a: Point, b: Point, prof: MovementProfile): boolean {
  let p = { x: a.x, y: a.y, z: a.z };
  const total = Math.hypot(b.x - a.x, b.z - a.z);
  const limit = Math.ceil(total / 0.05) + 40;
  for (let i = 0; i < limit; i++) {
    const dx = b.x - p.x;
    const dz = b.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d < 0.12) return Math.abs(p.y - b.y) < 0.5;
    const step = Math.min(0.05, d);
    const bx = p.x;
    const bz = p.z;
    p = advance(zone, scene, p, (dx / d) * step, (dz / d) * step, prof.maxSlope, prof);
    if (Math.hypot(p.x - bx, p.z - bz) < 1e-6) return false;
  }
  return false;
}

test('flat terrain tile resolves one open span per column', () => {
  const zone = flatZone('FlatTile', 32, 32);
  const scene = sceneOf(zone);
  const tile = buildNavTile({ zone, scene }, 0, 0);
  let single = 0;
  let minClearance = Infinity;
  let nonZeroSlope = 0;
  for (let col = 0; col < 32 * 32; col++) {
    const n = spanCount(tile, col);
    if (n === 1) single++;
    for (let i = 0; i < n; i++) {
      minClearance = Math.min(minClearance, spanClearanceM(tile, col, i));
      if (spanSlopeDeg(tile, col, i) !== 0) nonZeroSlope++;
    }
  }
  expect(single).toBeGreaterThanOrEqual(Math.ceil(32 * 32 * 0.9));
  expect(minClearance).toBeGreaterThanOrEqual(1.0);
  expect(nonZeroSlope).toBe(0);
  expect(tileBytes(tile)).toBeGreaterThan(0);
  // tile origin is the tile corner at (0, 0) and column readers agree.
  expect(tile.originX).toBe(0);
  expect(tile.originZ).toBe(0);
  const spans = spansAt(tile, 4.25, 4.25);
  expect(spans).toHaveLength(1);
  expect(spans[0].floor).toBeCloseTo(0, 3);
  expect(spans[0].slope).toBe(0);
});

test('structural deck creates multi-span columns and grows tile bytes', () => {
  const zone = flatZone('DeckTile', 32, 32);
  const flatScene = sceneOf(zone);
  const flatTile = buildNavTile({ zone, scene: flatScene }, 0, 0);

  addSolid(zone, 'deck', 8, 3, 8, 4, 0.3, 4);
  const deckScene = sceneOf(zone);
  const deckTile = buildNavTile({ zone, scene: deckScene }, 0, 0);

  const under = spansAt(deckTile, 8.25, 8.25);
  expect(under).toHaveLength(2);
  // Ground span under the deck, then the deck top.
  expect(under[0].floor).toBeCloseTo(0, 3);
  expect(under[0].ceiling).toBeCloseTo(2.7, 2); // deck underside
  expect(under[1].floor).toBeCloseTo(3, 3);
  // The deck must add spans to the tile payload.
  expect(deckTile.spans).toBeGreaterThan(flatTile.spans);
  expect(tileBytes(deckTile)).toBeGreaterThan(tileBytes(flatTile));
  // Some column away from the deck stays single-span ground.
  expect(spansAt(deckTile, 2.25, 2.25)).toHaveLength(1);
});

test('low ceiling blocks humans but allows critters', () => {
  const zone = lowCorridorZone();
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 31.75, y: 0, z: 10.25 };
  const to = { x: 31.75, y: 0, z: 54.25 };
  expect(settle(nav, () => nav.findPath(from, to, 'critter')).status).toBe('complete');
  expect(nav.findPath(from, to, 'human').status).not.toBe('complete');
  nav.dispose();
});

test('narrow 1.2 opening fits humans but blocks large, which needs the 3-wide door', () => {
  // 1.2-unit gap centered on the x=12.25 column (x 11.65..12.85) in a full wall.
  const gapZone = flatZone('Gap', 32, 32);
  addSolid(gapZone, 'wall-west', 5.825, 3, 16.2, 11.65, 3, 0.4);
  addSolid(gapZone, 'wall-east', 22.425, 3, 16.2, 19.15, 3, 0.4);
  const gapScene = sceneOf(gapZone);
  const gapNav = navOf(gapZone, gapScene);
  const gapFrom = { x: 12.25, y: 0, z: 8.25 };
  const gapTo = { x: 12.25, y: 0, z: 24.25 };
  expect(gapNav.findPath(gapFrom, gapTo, 'human').status).toBe('complete');
  expect(gapNav.findPath(gapFrom, gapTo, 'large').status).not.toBe('complete');
  gapNav.dispose();

  // 3-wide doorway (x 13..16) in a full-width wall of the same kind.
  const doorZone = flatZone('Door3', 32, 32);
  addSolid(doorZone, 'wall-west', 6.5, 3, 16.2, 13, 3, 0.4);
  addSolid(doorZone, 'wall-east', 24, 3, 16.2, 16, 3, 0.4);
  const doorScene = sceneOf(doorZone);
  const doorNav = navOf(doorZone, doorScene);
  const doorFrom = { x: 14.25, y: 0, z: 8.25 };
  const doorTo = { x: 14.25, y: 0, z: 24.25 };
  expect(doorNav.findPath(doorFrom, doorTo, 'large').status).toBe('complete');
  doorNav.dispose();
});

test('human path crosses a normal 3-wide doorway and a 3×5 corridor', () => {
  const zone = flatZone('DoorAndCorridor', 64, 64);
  // Wall with a 3-wide doorway at x 43.5..46.5, z 20..20.4.
  addSolid(zone, 'wall-west', 21.75, 3, 20.2, 43.5, 3, 0.4);
  addSolid(zone, 'wall-east', 55.25, 3, 20.2, 17.5, 3, 0.4);
  // 3 wide × 5 high corridor along z 24..40, interior x 43.5..46.5.
  addSolid(zone, 'corr-west', 43.3, 5.5, 32, 0.4, 5.5, 16);
  addSolid(zone, 'corr-east', 46.7, 5.5, 32, 0.4, 5.5, 16);
  addSolid(zone, 'corr-ceiling', 45, 5, 32, 3, 0.3, 16);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 44.75, y: 0, z: 12.25 };
  const to = { x: 44.75, y: 0, z: 52.25 };
  const res = settle(nav, () => nav.findPath(from, to, 'human'));
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
});

test('two-storey building routes from outside to the upper floor with followable waypoints', () => {
  const zone = flatZone('TwoStorey', 64, 64, 2.1);
  const ground = 2.1;
  const upper = 6.1;
  // Perimeter walls, 4 m tall, 0.4 m thick; door 3 wide in the south wall (x 13.5..16.5).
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
  // 16 stair treads (3 × 0.25 × 0.5) rising 0.25 per step along +z.
  for (let i = 0; i < 16; i++)
    addSolid(zone, 'step-' + i, 12.5, ground + 0.25 * (i + 1), 10.25 + 0.5 * i, 3, 0.25, 0.5);

  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 15.25, y: ground, z: 4.25 };
  const goal = { x: 12.25, y: upper, z: 20.25 };
  const res = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
  const last = res.points[res.points.length - 1];
  expect(Math.hypot(last.x - goal.x, last.z - goal.z)).toBeLessThanOrEqual(1.0);
  expect(last.y).toBeCloseTo(upper, 1);
  nav.dispose();
});

test('bridge deck routes across a ravine at deck level but never from the bottom', () => {
  const zone = flatZone('Ravine', 64, 64);
  zone.environment.water = -100; // keep the deep ravine floor dry and walkable
  const t = zone.terrain;
  const stride = t.grid.width + 1;
  for (let z = 0; z <= t.grid.depth; z++) for (let x = 24; x <= 40; x++) t.heights[z * stride + x] = -9;
  addSolid(zone, 'bridge', 32, 8, 32, 16, 0.3, 3);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);

  // Across the ravine on the deck top (y = 8, underside 7.7).
  const deck = settle(nav, () =>
    nav.findPath({ x: 25.25, y: 8, z: 32.25 }, { x: 38.75, y: 8, z: 32.25 }, 'human'),
  );
  expect(deck.status).toBe('complete');
  expect(deck.points.length).toBeGreaterThan(0);
  for (const p of deck.points) expect(p.y).toBeGreaterThanOrEqual(7.5);

  // Across the ravine bottom at y = -9: must not climb onto the bridge.
  const bottom = settle(nav, () =>
    nav.findPath({ x: 26.25, y: -9, z: 32.25 }, { x: 37.75, y: -9, z: 32.25 }, 'human'),
  );
  expect(bottom.status).toBe('complete');
  expect(bottom.points.length).toBeGreaterThan(0);
  for (const p of bottom.points) expect(p.y).toBeLessThanOrEqual(-9 + 1.2);
  nav.dispose();
});

test('gentle terrain slope within maxSlope is traversable', () => {
  const zone = flatZone('Ramp', 64, 64);
  const t = zone.terrain;
  const stride = t.grid.width + 1;
  // Rise 0.6 per cell ≈ 31°, column-to-column rise 0.3 < human stepUp.
  for (let z = 0; z <= t.grid.depth; z++)
    for (let x = 0; x <= t.grid.width; x++) t.heights[z * stride + x] = x * 0.6;
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 8.25, y: t.sample(8.25, 32.25)!.y, z: 32.25 };
  const goal = { x: 40.25, y: t.sample(40.25, 32.25)!.y, z: 32.25 };
  expect(settle(nav, () => nav.findPath(from, goal, 'human')).status).toBe('complete');
  nav.dispose();
});

test('steep cliff above maxSlope blocks traversal', () => {
  const zone = flatZone('Cliff', 64, 64);
  const t = zone.terrain;
  const stride = t.grid.width + 1;
  // 3-unit step over one cell (≈ 72°) separates the two flats.
  for (let z = 0; z <= t.grid.depth; z++)
    for (let x = 32; x <= t.grid.width; x++) t.heights[z * stride + x] = 3;
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const res = settle(nav, () =>
    nav.findPath({ x: 20.25, y: 0, z: 32.25 }, { x: 44.25, y: 3, z: 32.25 }, 'human'),
  );
  expect(res.status).not.toBe('complete');
  expect(res.status).toBe('unreachable');
  nav.dispose();
});

test('terrain hole band is not traversable', () => {
  const zone = flatZone('Hole', 64, 64);
  const t = zone.terrain;
  for (let z = 0; z < t.grid.depth; z++)
    for (let x = 28; x < 36; x++) t.materials[z * t.grid.width + x] = HOLE;
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const res = nav.findPath({ x: 20.25, y: 0, z: 32.25 }, { x: 44.25, y: 0, z: 32.25 }, 'human');
  expect(res.status).not.toBe('complete');
  expect(['complete', 'partial', 'unreachable', 'budget', 'unavailable']).toContain(res.status);
  nav.dispose();
});

test('interior dimension navigates the foundation slab between wall solids', () => {
  const zone = makeDimension('Interior', library, 'interior', 64);
  expect(zone.terrain.grid.empty).toBe(true);
  addSolid(zone, 'wall-a', 32, 2, 60, 20, 2, 0.4);
  addSolid(zone, 'wall-b', 5, 2, 50, 0.4, 2, 20);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const res = settle(nav, () =>
    nav.findPath({ x: 10.25, y: 0, z: 32.25 }, { x: 54.25, y: 0, z: 32.25 }, 'human'),
  );
  expect(res.status).toBe('complete');
  const slabTop = support(zone, scene, { x: 32.25, y: 0, z: 32.25 });
  expect(slabTop).toBeCloseTo(0, 5);
  for (const p of res.points) expect(p.y).toBeCloseTo(slabTop!, 2);
  nav.dispose();
});

test('closestPoint snaps to ground and filters by profile ceiling clearance', () => {
  const flat = flatZone('SnapFlat', 32, 32);
  const flatScene = sceneOf(flat);
  const flatNav = navOf(flat, flatScene);
  const snapped = flatNav.closestPoint({ x: 20.1, y: 0, z: 30.2 });
  expect(snapped).toBeDefined();
  expect(Math.hypot(snapped!.x - 20.1, snapped!.z - 30.2)).toBeLessThanOrEqual(0.4);
  expect(snapped!.y).toBeCloseTo(0, 3);
  flatNav.dispose();

  const room = lowChamberZone();
  const roomScene = sceneOf(room);
  const roomNav = navOf(room, roomScene);
  const critter = roomNav.closestPoint({ x: 32.25, y: 0, z: 32.25 }, 'critter');
  expect(critter).toBeDefined();
  expect(critter!.y).toBeCloseTo(0, 2);
  expect(roomNav.closestPoint({ x: 32.25, y: 0, z: 32.25 }, 'human')).toBeUndefined();
  roomNav.dispose();
});

test('isReachable agrees with findPath complete status', () => {
  const open = flatZone('ReachOpen', 32, 32);
  const openScene = sceneOf(open);
  const openNav = navOf(open, openScene);
  const a = { x: 8.25, y: 0, z: 16.25 };
  const b = { x: 24.25, y: 0, z: 16.25 };
  expect(openNav.findPath(a, b, 'human').status).toBe('complete');
  expect(openNav.isReachable(a, b, 'human')).toBe(true);
  openNav.dispose();

  const walled = flatZone('ReachWalled', 32, 32);
  addSolid(walled, 'wall', 16, 3, 16.2, 32, 3, 0.4);
  const walledScene = sceneOf(walled);
  const walledNav = navOf(walled, walledScene);
  const c = { x: 8.25, y: 0, z: 8.25 };
  const d = { x: 8.25, y: 0, z: 24.25 };
  expect(walledNav.findPath(c, d, 'human').status).toBe('unreachable');
  expect(walledNav.isReachable(c, d, 'human')).toBe(false);
  walledNav.dispose();
});

test('randomPointNear returns grounded points within radius', () => {
  const zone = flatZone('RandomPoint', 64, 64);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const center = { x: 32, y: 0, z: 32 };
  for (let i = 0; i < 4; i++) {
    const p = nav.randomPointNear(center, 4);
    expect(p).toBeDefined();
    expect(Math.hypot(p!.x - center.x, p!.z - center.z)).toBeLessThanOrEqual(4 + 0.4);
    const floor = support(zone, scene, { x: p!.x, y: p!.y, z: p!.z }, 46);
    expect(floor).toBeDefined();
    expect(p!.y).toBeCloseTo(floor!, 2);
  }
  nav.dispose();
});

test('findPath reports unavailable for a target far outside the zone', () => {
  const zone = flatZone('Unavailable', 32, 32);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const res = nav.findPath({ x: 8.25, y: 0, z: 8.25 }, { x: 8.25, y: 0, z: 500 }, 'human');
  expect(res.status).toBe('unavailable');
  expect(res.points).toEqual([]);
  nav.dispose();
});

test('expansion budget caps long searches without claiming arrival', () => {
  const zone = flatZone('BudgetLong', 128, 128);
  const scene = sceneOf(zone);
  const nav = createNav({ zone, scene }, { maxTilesPerQuery: 200, tileRadius: 256 });
  const from = { x: 4.25, y: 0, z: 4.25 };
  const goal = { x: 124.25, y: 0, z: 124.25 };
  const res = nav.findPath(from, goal, 'human', { maxExpansions: 30 });
  expect(res.status).not.toBe('complete');
  expect(res.expansions).toBeLessThanOrEqual(30);
  if (res.points.length) {
    const last = res.points[res.points.length - 1];
    expect(Math.hypot(last.x - goal.x, last.z - goal.z)).toBeGreaterThan(1);
  }
  nav.dispose();
});

test('full-width wall yields unreachable rather than budget', () => {
  const zone = flatZone('UnreachableWall', 32, 32);
  addSolid(zone, 'wall', 16, 4, 16.2, 32, 4, 0.4);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene, { maxExpansions: 12000, maxTilesPerQuery: 64 });
  const res = nav.findPath({ x: 16.25, y: 0, z: 8.25 }, { x: 16.25, y: 0, z: 24.25 }, 'human');
  expect(res.status).toBe('unreachable');
  nav.dispose();
});

test('walk and advance preserve legacy player movement and match HUMAN_PROFILE', () => {
  const zone = flatZone('MoveLegacy', 32, 32);
  addSolid(zone, 'wall', 12.25, 2, 10, 0.5, 2, 5);
  addSolid(zone, 'ledge', 20, 0.1, 20, 4, 0.1, 4);
  const scene = sceneOf(zone);
  const from = { x: 10, y: 0, z: 10 };

  const flat = walk(zone, scene, from, 11, 10);
  expect(flat).toBeDefined();
  expect(flat!.y).toBeCloseTo(0, 5);
  expect(walk(zone, scene, from, 12.25, 10)).toBeUndefined();

  // Downward displacement is still clamped to 0.14 per call.
  const drop = walk(zone, scene, { x: 10, y: 1, z: 10 }, 11, 10);
  expect(drop).toBeDefined();
  expect(drop!.y).toBeCloseTo(0.86, 5);

  // Walking off a 0.1 ledge succeeds.
  const ledge = walk(zone, scene, { x: 21, y: 0.1, z: 20 }, 22.5, 20);
  expect(ledge).toBeDefined();
  expect(ledge!.y).toBeCloseTo(0, 5);

  // advance covers the full requested distance on flat ground.
  const moved = advance(zone, scene, { x: 6, y: 0, z: 6 }, 3, 0);
  expect(moved.x).toBeCloseTo(9, 5);

  // Explicit HUMAN_PROFILE matches the legacy no-profile path.
  expect(walk(zone, scene, from, 11, 10, 46, HUMAN_PROFILE)).toEqual(flat);
  expect(walk(zone, scene, from, 12.25, 10, 46, HUMAN_PROFILE)).toBeUndefined();
  expect(LARGE_PROFILE.radius).toBeGreaterThan(HUMAN_PROFILE.radius);
});

test('profile-aware advance lets critters under the low ceiling while humans stall', () => {
  const zone = lowCorridorZone('MoveCeiling');
  const scene = sceneOf(zone);
  const start = { x: 31.75, y: 0, z: 25.5 };
  const critter = advance(zone, scene, { ...start }, 0, 14, 46, CRITTER_PROFILE);
  expect(critter.z - start.z).toBeGreaterThanOrEqual(2);
  const human = advance(zone, scene, { ...start }, 0, 14, 46, HUMAN_PROFILE);
  expect(human.z - start.z).toBeLessThan(0.5);
});

test('tile generation and warmed pathfinding stay within performance bounds', () => {
  const zone = flatZone('Perf', 64, 64);
  const scene = sceneOf(zone);
  const nav = createNav({ zone, scene }, { maxExpansions: 12000, maxTilesPerQuery: 64 });

  const buildStart = performance.now();
  for (let tz = 0; tz < 4; tz++) for (let tx = 0; tx < 4; tx++) nav.ensureTile(tx, tz);
  const buildMs = performance.now() - buildStart;
  const stats = nav.stats();
  console.log(`nav build: 16 tiles in ${buildMs.toFixed(1)} ms`, stats);
  expect(stats.tiles).toBe(16);
  expect(stats.spans).toBeGreaterThan(0);
  expect(stats.bytes).toBeGreaterThan(0);
  expect(buildMs).toBeLessThan(20000);
  expect(nav.tileAt(8.25, 8.25)).toBeDefined();

  const from = { x: 8.25, y: 0, z: 32.25 };
  const goal = { x: 56.25, y: 0, z: 32.25 };
  const warm = nav.findPath(from, goal, 'human');
  expect(warm.status).toBe('complete');
  const pathStart = performance.now();
  const timed = nav.findPath(from, goal, 'human');
  const pathMs = performance.now() - pathStart;
  console.log(`nav warmed findPath (~48 m): ${pathMs.toFixed(1)} ms`, nav.stats());
  expect(timed.status).toBe('complete');
  expect(pathMs).toBeLessThan(250);
  nav.dispose();
});

test('identical X/Z on disconnected floors is unreachable rather than complete', () => {
  const zone = flatZone('DisconnectedFloors', 32, 32);
  // Upper slab top at y=4 over the same X/Z column as the ground below it.
  addSolid(zone, 'upper-slab', 16, 4, 16, 6, 0.3, 6);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const ground = { x: 16.25, y: 0, z: 16.25 };
  const upper = { x: 16.25, y: 4, z: 16.25 };
  const res = nav.findPath(ground, upper, 'human');
  expect(res.status).toBe('unreachable');
  expect(res.points).toEqual([]);
  expect(nav.isReachable(ground, upper, 'human')).toBe(false);
  nav.dispose();
});

test('nearby points separated by a thin wall are unreachable', () => {
  const zone = flatZone('ThinWall', 32, 32);
  // 0.1-thick wall centred on the x=16.25 column line, full z extent.
  addSolid(zone, 'thin-wall', 16.25, 3, 16, 0.1, 3, 32);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);

  // Direct dataset-level proof: the column inside the wall has zero clearance.
  const tile = nav.ensureTile(1, 1);
  const wallCol = columnAt(tile, 16.25, 16.25);
  expect(spanCount(tile, wallCol)).toBeGreaterThan(0);
  let minClearance = Infinity;
  for (let i = 0; i < spanCount(tile, wallCol); i++)
    minClearance = Math.min(minClearance, spanClearanceM(tile, wallCol, i));
  expect(minClearance).toBe(0);
  expect(minClearance).toBeLessThan(HUMAN_PROFILE.radius);

  // Points 0.3 apart across the wall snap to the 15.75 and 16.75 columns.
  const from = { x: 16.05, y: 0, z: 8.25 };
  const to = { x: 16.35, y: 0, z: 8.25 };
  expect(nav.findPath(from, to, 'human').status).toBe('unreachable');
  nav.dispose();
});

test('detour outside tile radius reports budget while a wide radius completes', () => {
  const zone = flatZone('DetourRadius', 64, 64);
  // Wall along z=32.2 spanning x 12..52; only the ends (x < 12 or x > 52) link the sides.
  addSolid(zone, 'long-wall', 32, 5, 32.2, 40, 5, 0.4);
  const scene = sceneOf(zone);
  const from = { x: 32.25, y: 0, z: 24.25 };
  const to = { x: 32.25, y: 0, z: 40.25 };

  const tight = createNav(
    { zone, scene },
    { maxExpansions: 50000, maxTilesPerQuery: 64, tileRadius: 8 },
  );
  const limited = tight.findPath(from, to, 'human');
  // The detour lies outside the 8-unit tile radius, so the search is constrained.
  expect(limited.status).toBe('budget');
  tight.dispose();

  const wide = createNav(
    { zone, scene },
    { maxExpansions: 50000, maxTilesPerQuery: 64, tileRadius: 64 },
  );
  const open = settle(wide, () => wide.findPath(from, to, 'human'));
  expect(open.status).toBe('complete');
  wide.dispose();
});

test('exhausted tile budget during endpoint snapping reports budget with tile accounting', () => {
  const zone = flatZone('SnapBudget', 32, 32);
  const scene = sceneOf(zone);
  const nav = createNav({ zone, scene }, { maxExpansions: 12000, maxTilesPerQuery: 1, tileRadius: 64 });
  const from = { x: 8.25, y: 0, z: 8.25 };
  const to = { x: 24.25, y: 0, z: 24.25 };
  const res = nav.findPath(from, to, 'human');
  expect(res.status).toBe('budget');
  expect(res.tiles).toBeGreaterThan(0);
  expect(res.tiles).toBe(1);
  expect(res.points).toEqual([from]);
  nav.dispose();
});

test('budget-limited long path stays walkable and never claims arrival', () => {
  const zone = flatZone('BudgetWalkable', 128, 128);
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    { maxTilesPerQuery: 200, tileRadius: 256, maxExpansions: 12000 },
  );
  const from = { x: 4.25, y: 0, z: 4.25 };
  const goal = { x: 124.25, y: 0, z: 124.25 };
  const res = nav.findPath(from, goal, 'human', { maxExpansions: 30 });
  expect(res.status).toBe('budget');
  expect(res.expansions).toBeLessThanOrEqual(30);
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
  const last = res.points[res.points.length - 1];
  expect(last).toBeDefined();
  expect(Math.hypot(last.x - goal.x, last.z - goal.z)).toBeGreaterThan(1.0);
  nav.dispose();
});

test('disconnected standable destinations are unreachable and random sampling never returns a non-complete point', () => {
  const zone = flatZone('DisconnectedSample', 32, 32);
  // Full-width wall across x 0..32 at z 16..16.4 splits the zone in two.
  addSolid(zone, 'full-wall', 16, 3, 16.2, 32, 3, 0.4);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const origin = { x: 16.25, y: 0, z: 8.25 };
  const farSide = { x: 16.25, y: 0, z: 24.25 };

  // The far-side point is standable/navigable but unreachable from the origin.
  const snapped = nav.closestPoint(farSide, 'human');
  expect(snapped).toBeDefined();
  expect(Math.hypot(snapped!.x - farSide.x, snapped!.z - farSide.z)).toBeLessThanOrEqual(0.4);
  const reach = nav.checkReachability(origin, farSide, 'human');
  expect(reach.status).toBe('unreachable');
  expect(reach.reachable).toBe(false);

  for (let i = 0; i < 8; i++) {
    const res = nav.randomReachablePointNear(origin, 12, 'human');
    if (res.point) {
      expect(res.status).toBe('complete');
      expect(nav.findPath(origin, res.point, 'human').status).toBe('complete');
    } else {
      expect(res.status).toBe('unreachable');
    }
  }
  nav.dispose();
});

test('randomPointNear enforces the sampling radius after snapping', () => {
  const zone = flatZone('SampleRadius', 64, 64);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const center = { x: 32.25, y: 0, z: 32.25 };
  for (let i = 0; i < 16; i++) {
    const p = nav.randomPointNear(center, 3, 'human');
    expect(p).toBeDefined();
    const d = Math.hypot(p!.x - center.x, p!.z - center.z);
    expect(d).toBeLessThanOrEqual(3 + 1e-9);
    expect(p!.y).toBeCloseTo(0, 3);
  }
  nav.dispose();
});

test('elevated platform 48 m above ground is indexed as a second span and traversable', () => {
  const zone = flatZone('ElevatedPlatform', 32, 32);
  // Platform top at 48 (underside 47.7), well past the old terrain+32 sweep bound.
  addSolid(zone, 'platform', 16, 48, 16, 10, 0.3, 10);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const tile = nav.ensureTile(0, 0);
  const col = columnAt(tile, 13.25, 13.25);
  expect(spanCount(tile, col)).toBe(2);
  expect(spanFloor(tile, col, 0)).toBeCloseTo(0, 3);
  expect(spanFloor(tile, col, 1)).toBeCloseTo(48, 3);

  const from = { x: 12.25, y: 48, z: 13.25 };
  const goal = { x: 20.25, y: 48, z: 13.25 };
  const res = nav.findPath(from, goal, 'human');
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(0);
  for (const p of res.points) expect(p.y).toBeGreaterThanOrEqual(47);
  nav.dispose();
});

test('profile clearance at different heights: lintel blocks humans but not critters', () => {
  const zone = lowCorridorZone('ClearanceLintel');
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);

  // Column just north of the 1.4 m lintel edge (lintel spans z 26..38, x 30..33).
  // Its span is open (floor 0, high ceiling) yet the band-2 probe at 1.6 hits the
  // lintel side 0.2 away, while the critter-height probe only uses band-0.
  const tile = nav.ensureTile(1, 1);
  const col = columnAt(tile, 31.75, 25.75);
  expect(spanCount(tile, col)).toBe(1);
  expect(spanFloor(tile, col, 0)).toBeCloseTo(0, 3);
  const critterClear = spanClearanceAtHeight(tile, col, 0, 0.8);
  const humanClear = spanClearanceAtHeight(tile, col, 0, 1.75);
  expect(humanClear).toBeLessThanOrEqual(critterClear);
  expect(humanClear).toBeLessThan(critterClear);
  // Critter clearance is not reduced by the overhead lintel.
  const open = nav.ensureTile(1, 0);
  const openCol = columnAt(open, 31.75, 8.25);
  expect(spanCount(open, openCol)).toBe(1);
  expect(critterClear).toBeCloseTo(spanClearanceAtHeight(open, openCol, 0, 0.8), 5);

  const from = { x: 31.75, y: 0, z: 10.25 };
  const to = { x: 31.75, y: 0, z: 54.25 };
  expect(settle(nav, () => nav.findPath(from, to, 'critter')).status).toBe('complete');
  // The corridor is the only route and humans are blocked by the 1.4 m lintel
  // (height and low band-2 clearance); the search exhausts its reachable region
  // within the default budgets without hitting radius/tile/expansion caps.
  const human = settle(nav, () => nav.findPath(from, to, 'human'));
  expect(human.status).toBe('unreachable');
  nav.dispose();
});

test('corner diagonal obstruction forces the orthogonal detour and succeeds', () => {
  const zone = flatZone('CornerGap', 32, 32);
  // Two walls leaving only a diagonal pinch between column centres (15.75,15.75)
  // and (16.25,16.25); the orthogonal neighbour cells are blocked.
  addSolid(zone, 'wall-east', 20.1, 3, 15.65, 8, 3, 0.5); // x 16.1..24.1, z 15.4..15.9
  addSolid(zone, 'wall-south', 15.65, 3, 20.1, 0.5, 3, 8); // x 15.4..15.9, z 16.1..24.1
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 15.75, y: 0, z: 15.75 };
  const to = { x: 16.25, y: 0, z: 16.25 };
  const res = nav.findPath(from, to, 'human');
  expect(res.status).toBe('complete');

  // Must reach beyond a wall end (x > 24 or z > 24) to get around.
  expect(res.points.some((p) => Math.abs(p.x - 16) > 8 || Math.abs(p.z - 16) > 8)).toBe(true);
  // And must not pass through the diagonal gap cell around the corner (16,16).
  const inGap = (p: Point) => Math.abs(p.x - 16) < 0.5 && Math.abs(p.z - 16) < 0.5;
  for (let i = 1; i < res.points.length - 1; i++) expect(inGap(res.points[i])).toBe(false);
  for (let i = 1; i < res.points.length; i++) {
    const a = res.points[i - 1];
    const b = res.points[i];
    for (let k = 0; k <= 10; k++) {
      const t = k / 10;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      expect(Math.hypot(x - 16, z - 16)).toBeGreaterThan(0.25);
    }
  }
  nav.dispose();
});

test('profile-less movement preserves legacy semantics while explicit profiles add lateral clearance', () => {
  const zone = flatZone('LegacyProfileless', 32, 32);
  addSolid(zone, 'lateral-wall', 16.15, 3, 16, 0.3, 3, 32); // x 16..16.3, z 0..32
  addSolid(zone, 'solid-block', 8.25, 2, 8, 0.5, 2, 5); // x 8..8.5, z 5.5..10.5
  addSolid(zone, 'ledge', 24, 0.1, 24, 4, 0.1, 4); // x 22..26, z 22..26
  const scene = sceneOf(zone);

  // Flat ground: exact position and y.
  const flat = walk(zone, scene, { x: 4, y: 0, z: 4 }, 6, 4);
  expect(flat).toBeDefined();
  expect(flat!.x).toBeCloseTo(6, 5);
  expect(flat!.y).toBeCloseTo(0, 5);
  expect(flat!.z).toBeCloseTo(4, 5);
  const moved = advance(zone, scene, { x: 2, y: 0, z: 2 }, 3, 0);
  expect(moved.x).toBeCloseTo(5, 5);
  expect(moved.y).toBeCloseTo(0, 5);
  expect(moved.z).toBeCloseTo(2, 5);

  // Walking into a solid still returns undefined.
  expect(walk(zone, scene, { x: 6, y: 0, z: 8 }, 8.25, 8)).toBeUndefined();

  // Downward displacement is still clamped to 0.14 per walk call.
  const drop = walk(zone, scene, { x: 4, y: 1, z: 4 }, 5, 4);
  expect(drop).toBeDefined();
  expect(drop!.y).toBeCloseTo(0.86, 5);

  // Stepping off a 0.1 ledge succeeds and lands on the ground.
  const ledge = walk(zone, scene, { x: 25, y: 0.1, z: 24 }, 27, 24);
  expect(ledge).toBeDefined();
  expect(ledge!.y).toBeCloseTo(0, 5);

  // Move parallel to the lateral wall at x=15.75 (wall face at x=16.0, 0.25 away):
  // without a profile the move is allowed, with an explicit profile the new
  // lateral clearance probe blocks it.
  const besideNoProfile = walk(zone, scene, { x: 15.75, y: 0, z: 8 }, 15.75, 9);
  expect(besideNoProfile).toBeDefined();
  expect(besideNoProfile!.z).toBeCloseTo(9, 5);
  expect(besideNoProfile!.y).toBeCloseTo(0, 5);
  expect(walk(zone, scene, { x: 15.75, y: 0, z: 8 }, 15.75, 9, 46, HUMAN_PROFILE)).toBeUndefined();
  // Critter radius 0.2 fits the 0.25 gap, so the critter profile is allowed.
  const besideCritter = walk(zone, scene, { x: 15.75, y: 0, z: 8 }, 15.75, 9, 52, CRITTER_PROFILE);
  expect(besideCritter).toBeDefined();
  expect(besideCritter!.z).toBeCloseTo(9, 5);

  const advNoProfile = advance(zone, scene, { x: 15.75, y: 0, z: 8 }, 0, 1);
  expect(advNoProfile.z).toBeCloseTo(9, 5);
  const advHuman = advance(zone, scene, { x: 15.75, y: 0, z: 8 }, 0, 1, 46, HUMAN_PROFILE);
  expect(advHuman.z).toBeCloseTo(8, 5);
});

test('a borderline-clearance column in front of a stair riser is still enterable for the human profile', () => {
  const zone = flatZone('StairApproachBorderline', 64, 64, 2.1);
  const ground = 2.1;
  const upper = 6.1;
  // Same two-storey shell as the existing test: 3-wide doorway in the south wall
  // (x 13.5..16.5) and a 16-step staircase (0.5 run, 0.25 rise) up the stair hole.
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
  // The unmodified shell yields >= 0.7 m stored clearance along the stair route
  // (the 0.25 risers sit below the 0.30 probe band), so we narrow the first step's
  // approach to a 0.58-wide slit centred on column x=12.25: faces at x 11.96 and
  // 12.54 sit 0.29 from the column centre -> stored human clearance quantises down
  // to 0.2 (< 0.28 radius, deficit 0.08 <= one 0.1 quantum) on the ground span at
  // (12.25, 9.75), immediately south of the first tread's step-up span (2.35).
  addSolid(zone, 'approach-west', 10.18, upper, 9.75, 3.56, 4, 0.3); // x 8.4..11.96
  addSolid(zone, 'approach-east', 17.07, upper, 9.75, 9.06, 4, 0.3); // x 12.54..21.6

  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 15.25, y: ground, z: 4.25 };
  const goal = { x: 12.25, y: upper, z: 20.25 };
  const res = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);

  // The gap column is genuinely borderline and is traversed by the reported route.
  const tile = nav.ensureTile(0, 0);
  const gapCol = columnAt(tile, 12.25, 9.75);
  expect(spanCount(tile, gapCol)).toBeGreaterThanOrEqual(1);
  expect(spanFloor(tile, gapCol, 0)).toBeCloseTo(ground, 2);
  const gapClear = spanClearanceAtHeight(tile, gapCol, 0, HUMAN_PROFILE.height);
  expect(gapClear).toBeLessThan(HUMAN_PROFILE.radius);
  expect(gapClear).toBeGreaterThanOrEqual(HUMAN_PROFILE.radius - 0.1 - 1e-9);
  // Its north neighbour is the first tread's climbable step-up span (rise 0.25).
  const stepCol = columnAt(tile, 12.25, 10.25);
  expect(spanCount(tile, stepCol)).toBeGreaterThanOrEqual(1);
  expect(spanFloor(tile, stepCol, 0)).toBeCloseTo(ground + 0.25, 2);
  expect(spanClearanceAtHeight(tile, stepCol, 0, HUMAN_PROFILE.height)).toBeGreaterThanOrEqual(
    HUMAN_PROFILE.radius,
  );
  let crossedGap = false;
  for (let i = 1; i < res.points.length; i++) {
    const a = res.points[i - 1];
    const b = res.points[i];
    if (Math.abs(b.z - a.z) < 1e-9) continue;
    const t = (9.75 - a.z) / (b.z - a.z);
    if (t < 0 || t > 1) continue;
    const x = a.x + (b.x - a.x) * t;
    if (Math.abs(x - 12.25) <= 0.25) crossedGap = true;
  }
  expect(crossedGap).toBe(true);
  nav.dispose();
});

test('the same exemption does not open a genuine narrow gap', () => {
  const zone = flatZone('NarrowGapNoStep', 32, 32);
  // Plain full-width wall at z 16..16.4 with a 1.0-unit opening x 15.75..16.75
  // centred on column x=16.25; there is no step-up span anywhere in the scene.
  addSolid(zone, 'wall-west', 7.875, 3, 16.2, 15.75, 3, 0.4);
  addSolid(zone, 'wall-east', 24.375, 3, 16.2, 15.25, 3, 0.4);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);

  const tile = nav.ensureTile(1, 1);
  const gapCol = columnAt(tile, 16.25, 16.25);
  expect(spanCount(tile, gapCol)).toBe(1);
  expect(spanFloor(tile, gapCol, 0)).toBeCloseTo(0, 3);
  const gapClear = spanClearanceAtHeight(tile, gapCol, 0, LARGE_PROFILE.height);
  expect(gapClear).toBeLessThan(LARGE_PROFILE.radius);

  const res = nav.findPath({ x: 16.25, y: 0, z: 8.25 }, { x: 16.25, y: 0, z: 24.25 }, 'large');
  // Without a step-up neighbour and with clearance far below the large radius,
  // the search exhausts the reachable side of the wall: proven unreachable.
  expect(res.status).toBe('unreachable');
  expect(res.points).toEqual([]);
  nav.dispose();
});

test('a snapped start across an obstruction yields partial with no verified points', () => {
  const walled = flatZone('SnapStartAcrossWall', 32, 32);
  // 0.1-thick full-depth wall centred on the x=16.25 column line: the column
  // centre sits inside the wall (same alignment as the thin-wall test above).
  addSolid(walled, 'thin-wall', 16.25, 3, 16, 0.1, 3, 32);
  const walledScene = sceneOf(walled);
  const walledNav = navOf(walled, walledScene);
  const from = { x: 16.25, y: 0, z: 8.25 };
  const goal = { x: 24.25, y: 0, z: 8.25 };
  // Confirm a standable column exists across the wall before asserting.
  const across = walledNav.closestPoint({ x: 15.75, y: 0, z: 8.25 }, 'human');
  expect(across).toBeDefined();
  expect(across!.x).toBeCloseTo(15.75, 3);
  expect(across!.y).toBeCloseTo(0, 3);
  // Original start lies on the wall column line, so the nearest standable
  // snapped column is 0.5 away across the wall (within the 2.0 strict window),
  // but the physical walk from start to snapped column crosses the wall.
  const blocked = walledNav.findPath(from, goal, 'human');
  expect(blocked.status).toBe('partial');
  expect(blocked.points).toEqual([]);
  walledNav.dispose();

  // Control: same geometry in a fresh zone without the wall.
  const open = flatZone('SnapStartAcrossOpen', 32, 32);
  const openScene = sceneOf(open);
  const openNav = navOf(open, openScene);
  const openRes = openNav.findPath(from, goal, 'human');
  expect(openRes.status).toBe('complete');
  expect(openRes.points.length).toBeGreaterThan(0);
  expect(Math.hypot(openRes.points[0].x - from.x, openRes.points[0].z - from.z)).toBeLessThanOrEqual(
    0.01,
  );
  openNav.dispose();
});

test('a goal blocked by an entity collider is partial, never complete', () => {
  const blockedZone = flatZone('GoalColliderBlocked', 32, 32);
  const start = { x: 8.25, y: 0, z: 16.25 };
  const goal = { x: 24.25, y: 0, z: 16.25 };
  // Collider-only entity 0.7 units before the goal along the approach line; the
  // tile dataset sees only terrain + solids, so the goal stays standable.
  const blocker = entity('collider-blocker', { x: 23.55, y: 0, z: 16.25 });
  blocker.collider = 0.3;
  blockedZone.entities.push(blocker);
  const blockedScene = sceneOf(blockedZone);
  const blockedNav = navOf(blockedZone, blockedScene);
  expect(blockedNav.closestPoint(goal, 'human')).toBeDefined();
  const blocked = blockedNav.findPath(start, goal, 'human');
  expect(blocked.status).toBe('partial');
  expect(blocked.points.length).toBeGreaterThanOrEqual(1);
  const lastBlocked = blocked.points[blocked.points.length - 1];
  expect(Math.hypot(lastBlocked.x - goal.x, lastBlocked.z - goal.z)).toBeGreaterThan(0.05);
  blockedNav.dispose();

  // Control: fresh zone/scene without the collider entity.
  const openZone = flatZone('GoalColliderOpen', 32, 32);
  const openScene = sceneOf(openZone);
  const openNav = navOf(openZone, openScene);
  const open = openNav.findPath(start, goal, 'human');
  expect(open.status).toBe('complete');
  expect(open.points.length).toBeGreaterThanOrEqual(1);
  const lastOpen = open.points[open.points.length - 1];
  expect(Math.hypot(lastOpen.x - goal.x, lastOpen.z - goal.z)).toBeLessThanOrEqual(0.75);
  openNav.dispose();
});

test('exhausted random reachable sampling reports budget, not unreachable', () => {
  const zone = flatZone('RandomReachableBudget', 32, 32);
  // Full-height wall at x 16.0..16.4 spanning the entire depth seals the left
  // side from the origin on the right.
  addSolid(zone, 'full-wall', 16.2, 3, 16, 0.4, 3, 32);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const origin = { x: 24.25, y: 0, z: 8.25 };
  const radius = 16;
  // With Math.random() = 0.5 every sample targets angle π and distance
  // radius * sqrt(0.5): one fixed standable point beyond the wall.
  const fixedAngle = 0.5 * Math.PI * 2;
  const fixedDist = radius * Math.sqrt(0.5);
  const candidate = {
    x: origin.x + Math.cos(fixedAngle) * fixedDist,
    y: origin.y,
    z: origin.z + Math.sin(fixedAngle) * fixedDist,
  };
  const direct = nav.findPath(origin, candidate, 'human');
  expect(direct.status).toBe('unreachable');

  const originalRandom = Math.random;
  try {
    Math.random = () => 0.5;
    const sampled = nav.randomReachablePointNear(origin, radius, 'human', { attempts: 3 });
    expect(sampled.status).toBe('budget');
    expect(sampled.point).toBeUndefined();
  } finally {
    Math.random = originalRandom;
  }
  nav.dispose();

  // Control: fresh open zone without the wall and without the mock. Pinned to
  // the strong form: a defined point is returned with status 'complete'.
  const openZone = flatZone('RandomReachableOpen', 32, 32);
  const openScene = sceneOf(openZone);
  const openNav = navOf(openZone, openScene);
  const openOrigin = { x: 16.25, y: 0, z: 16.25 };
  const openSampled = openNav.randomReachablePointNear(openOrigin, 6, 'human');
  expect(openSampled.status).toBe('complete');
  expect(openSampled.point).toBeDefined();
  expect(openNav.findPath(openOrigin, openSampled.point!, 'human').status).toBe('complete');
  openNav.dispose();
});

// ---------------------------------------------------------------------------
// Phase 2: bounded generation, scheduler, hierarchical corridors, blockers,
// dynamic geometry invalidation.
// ---------------------------------------------------------------------------

test('bounded generation returns budget on cold structural queries and completes after draining', () => {
  const zone = flatZone('BoundedCold', 64, 64);
  // Dense low pillars in the two route tiles keep the path along z=24.25 clear
  // while making the structural tile builds exceed the default 24 ms budget.
  let k = 0;
  for (let zi = 0; zi <= 11; zi++)
    for (let x = 17; x <= 47; x += 0.5)
      addSolid(zone, 'pillar-' + k++, x, 0.5, 17 + zi * 0.5, 0.35, 0.5, 0.35);
  for (let zi = 0; zi <= 7; zi++)
    for (let x = 17; x <= 47; x += 0.5)
      addSolid(zone, 'pillar-' + k++, x, 0.5, 27.5 + zi * 0.5, 0.35, 0.5, 0.35);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 24.25, y: 0, z: 24.25 };
  const goal = { x: 36.25, y: 0, z: 24.25 };

  const cold = nav.findPath(from, goal, 'human');
  expect(cold.status).toBe('budget');
  expect(nav.pending()).toBeGreaterThan(0);
  drain(nav);
  expect(nav.pending()).toBe(0);

  const res = nav.findPath(from, goal, 'human');
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
  nav.dispose();
});

test('tick respects its time budget', () => {
  const zone = flatZone('TickBudget', 64, 64);
  addSolid(zone, 'wall', 32, 3, 32.2, 64, 3, 0.4);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  // Radius 31 around the zone centre covers exactly the 16 zone tiles.
  nav.requestTilesAround(32, 32, 31, 1);
  expect(nav.pending()).toBe(16);

  const tickTimes: number[] = [];
  let guard = 0;
  while (nav.pending() > 0 && guard++ < 1000) {
    const t0 = performance.now();
    const built = nav.tick(2);
    tickTimes.push(performance.now() - t0);
    expect(built).toBeGreaterThan(0);
  }
  expect(nav.pending()).toBe(0);
  expect(nav.stats().tiles).toBe(16);
  expect(tickTimes.length).toBeGreaterThan(0);
  for (const ms of tickTimes) expect(ms).toBeLessThan(15);
  nav.dispose();
});

test('request priority ordering', () => {
  const zone = flatZone('PriorityOrder', 64, 64);
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    { maxExpansions: 12000, maxTilesPerQuery: 64, maxBuildMsPerQuery: 0 },
  );
  nav.requestTilesAround(52, 52, 1, 0);
  expect(nav.pending()).toBeGreaterThan(0);
  expect(nav.tileAt(52.25, 52.25)).toBeUndefined();

  const cold = nav.findPath({ x: 8.25, y: 0, z: 8.25 }, { x: 24.25, y: 0, z: 24.25 }, 'human');
  expect(cold.status).toBe('budget');
  expect(nav.pending()).toBeGreaterThan(0);
  expect(nav.tileAt(8.25, 8.25)).toBeUndefined();

  const built = nav.tick(0.001);
  expect(built).toBe(1);
  expect(nav.tileAt(8.25, 8.25)).toBeDefined();
  expect(nav.tileAt(52.25, 52.25)).toBeUndefined();
  nav.dispose();
});

test('long-distance route uses the corridor and completes', () => {
  const zone = flatZone('LongRoute', 128, 128);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 5, y: 0, z: 5 };
  const goal = { x: 120, y: 0, z: 120 };

  const res = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);

  const corridor = settle(nav, () => nav.corridorFor(from, goal, 'human'));
  expect(corridor.status).toBe('found');
  expect(corridor.corridor.length).toBeGreaterThan(0);
  const startTile = { tx: Math.floor(from.x / NAV_TILE), tz: Math.floor(from.z / NAV_TILE) };
  const goalTile = { tx: Math.floor(goal.x / NAV_TILE), tz: Math.floor(goal.z / NAV_TILE) };
  expect(corridor.corridor.some((t) => t.tx === startTile.tx && t.tz === startTile.tz)).toBe(true);
  expect(corridor.corridor.some((t) => t.tx === goalTile.tx && t.tz === goalTile.tz)).toBe(true);
  nav.dispose();
});

test('corridor-blocked long route is provably unreachable', () => {
  const zone = flatZone('CorridorBlocked', 64, 64);
  // Full-depth wall along x=32 splits the zone with no connecting crossing.
  addSolid(zone, 'wall', 32, 3, 32, 0.4, 3, 64);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  nav.requestTilesAround(32, 32, 31, 1);
  expect(nav.pending()).toBe(16);
  drain(nav);
  expect(nav.pending()).toBe(0);
  expect(nav.stats().tiles).toBe(16);

  const res = nav.findPath({ x: 8.25, y: 0, z: 32.25 }, { x: 56.25, y: 0, z: 32.25 }, 'human');
  expect(res.status).toBe('unreachable');
  nav.dispose();
});

test('temporary blocker reroutes through the alternative and removal restores the original', () => {
  const zone = flatZone('TwinDoor', 64, 64, 2.1);
  const ground = 2.1;
  const upper = 6.1;
  // Two 3-wide south doorways: A x 13.5..16.5, B x 18.5..21.5.
  addSolid(zone, 'wall-s-west', 10.75, upper, 8.2, 5.5, 4, 0.4);
  addSolid(zone, 'wall-s-mid', 17.5, upper, 8.2, 2.0, 4, 0.4);
  addSolid(zone, 'wall-north', 15, upper, 21.8, 14, 4, 0.4);
  addSolid(zone, 'wall-west', 8.2, upper, 15, 0.4, 4, 14);
  addSolid(zone, 'wall-east', 21.8, upper, 15, 0.4, 4, 14);
  addSolid(zone, 'upper-west', 9.5, upper, 15, 3, 0.3, 14);
  addSolid(zone, 'upper-east', 18, upper, 15, 8, 0.3, 14);
  addSolid(zone, 'upper-south', 12.5, upper, 9, 3, 0.3, 2);
  addSolid(zone, 'upper-north', 12.5, upper, 20, 3, 0.3, 4);
  for (let i = 0; i < 16; i++)
    addSolid(zone, 'step-' + i, 12.5, ground + 0.25 * (i + 1), 10.25 + 0.5 * i, 3, 0.25, 0.5);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 15.25, y: ground, z: 4.25 };
  const goal = { x: 12.25, y: upper, z: 20.25 };
  const wallLineZ = 8.25;

  const baseline = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(baseline.status).toBe('complete');
  expect(crossingsAtZ(baseline.points, wallLineZ).some((x) => x >= 13.5 && x <= 16.5)).toBe(true);

  const blocker = { minX: 13.25, maxX: 16.75, minZ: 7.8, maxZ: 8.6, minY: 0, maxY: 10 };
  const inBlocker = (p: Point) =>
    p.x >= blocker.minX &&
    p.x <= blocker.maxX &&
    p.y >= blocker.minY &&
    p.y <= blocker.maxY &&
    p.z >= blocker.minZ &&
    p.z <= blocker.maxZ;
  const rev0 = nav.blockerRevision;
  const tilesBefore = nav.stats().tiles;
  const ref = nav.addBlocker(blocker);
  expect(nav.blockerRevision).toBe(rev0 + 1);
  expect(nav.blockers()).toHaveLength(1);
  expect(nav.stats().tiles).toBe(tilesBefore);

  const blocked = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(blocked.status).toBe('complete');
  expect(crossingsAtZ(blocked.points, wallLineZ).some((x) => x >= 18.5 && x <= 21.5)).toBe(true);
  for (const p of blocked.points) expect(inBlocker(p)).toBe(false);
  for (let i = 1; i < blocked.points.length; i++)
    expect(segmentHitsRectXZ(blocked.points[i - 1], blocked.points[i], blocker)).toBe(false);

  expect(nav.removeBlocker(ref)).toBe(true);
  expect(nav.blockerRevision).toBe(rev0 + 2);
  expect(nav.blockers()).toHaveLength(0);
  const restored = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(restored.status).toBe('complete');
  expect(crossingsAtZ(restored.points, wallLineZ).some((x) => x >= 13.5 && x <= 16.5)).toBe(true);
  expect(restored.points.some((p) => p.x >= 13.5 && p.x <= 16.5)).toBe(true);
  nav.dispose();
});

test('a blocker above ground level does not affect ground routes', () => {
  const zone = flatZone('HighBlocker', 64, 64);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  const from = { x: 8.25, y: 0, z: 32.25 };
  const goal = { x: 24.25, y: 0, z: 32.25 };
  const baseline = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(baseline.status).toBe('complete');

  const blocker = { minX: 12, maxX: 20, minZ: 30, maxZ: 34, minY: 8, maxY: 12 };
  expect(
    baseline.points.some((p, i) => i > 0 && segmentHitsRectXZ(baseline.points[i - 1], p, blocker)),
  ).toBe(true);
  const ref = nav.addBlocker(blocker);
  expect(nav.blockers()).toHaveLength(1);
  const after = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(after.status).toBe('complete');
  expect(after.expansions).toBe(baseline.expansions);
  expect(after.points).toEqual(baseline.points);
  nav.removeBlocker(ref);
  nav.dispose();
});

test('sealing the only route proves unreachable', () => {
  const zone = flatZone('SealedDoor', 64, 64);
  // Full-width wall at z 31.5..32.5 with a single 3-wide doorway x 28.5..31.5.
  addSolid(zone, 'wall-west', 14.25, 3, 32, 28.5, 3, 1.0);
  addSolid(zone, 'wall-east', 47.75, 3, 32, 32.5, 3, 1.0);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  nav.requestTilesAround(32, 32, 31, 1);
  expect(nav.pending()).toBe(16);
  drain(nav);
  expect(nav.pending()).toBe(0);
  expect(nav.stats().tiles).toBe(16);

  const from = { x: 30.25, y: 0, z: 8.25 };
  const goal = { x: 30.25, y: 0, z: 56.25 };
  expect(nav.findPath(from, goal, 'human').status).toBe('complete');

  const ref = nav.addBlocker({
    minX: 28,
    maxX: 32,
    minZ: 31.5,
    maxZ: 32.5,
    minY: 0,
    maxY: 3,
  });
  expect(nav.findPath(from, goal, 'human').status).toBe('unreachable');

  expect(nav.removeBlocker(ref)).toBe(true);
  expect(nav.findPath(from, goal, 'human').status).toBe('complete');
  nav.dispose();
});

test('a newly placed bridge becomes routable after invalidation and unroutable after removal', () => {
  const zone = flatZone('DynamicBridge', 64, 64);
  zone.environment.water = -100;
  const t = zone.terrain;
  const stride = t.grid.width + 1;
  for (let z = 0; z <= t.grid.depth; z++) for (let x = 24; x <= 40; x++) t.heights[z * stride + x] = -9;
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const nav = createNav(source, { maxExpansions: 12000, maxTilesPerQuery: 64 });
  const from = { x: 12.25, y: 0, z: 20.25 };
  const goal = { x: 52.25, y: 0, z: 44.25 };

  nav.requestTilesAround(32, 32, 31, 1);
  expect(nav.pending()).toBe(16);
  drain(nav);
  expect(nav.pending()).toBe(0);
  const before = nav.findPath(from, goal, 'human');
  expect(before.status).toBe('unreachable');
  expect(nav.pending()).toBe(0);

  const bounds = { minX: 22, minZ: 30.5, maxX: 42, maxZ: 33.5 };
  addSolid(zone, 'bridge', 32, 0, 32, 20, 0.3, 3);
  const rev0 = nav.revision;
  source.scene = new SceneData(zone.entities);
  nav.invalidateGeometry(bounds);
  expect(nav.revision).toBe(rev0 + 1);

  const withBridge = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(withBridge.status).toBe('complete');
  expect(withBridge.points.length).toBeGreaterThan(1);
  for (const p of withBridge.points) expect(Math.abs(p.y)).toBeLessThanOrEqual(0.6);
  expect(withBridge.points.some((p) => p.x > 24 && p.x < 40 && Math.abs(p.y) <= 0.6)).toBe(true);
  for (let i = 1; i < withBridge.points.length; i++)
    expect(
      walkSegment(zone, source.scene, withBridge.points[i - 1], withBridge.points[i], HUMAN_PROFILE),
    ).toBe(true);

  zone.entities = zone.entities.filter((e) => e.name !== 'bridge');
  source.scene = new SceneData(zone.entities);
  nav.invalidateGeometry(bounds);
  expect(nav.revision).toBe(rev0 + 2);
  const removed = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(removed.status).toBe('unreachable');
  expect(nav.pending()).toBe(0);
  nav.dispose();
});

test('invalidateGeometry only rebuilds affected tiles', () => {
  const zone = flatZone('InvalidateScope', 64, 64);
  const scene = sceneOf(zone);
  const nav = navOf(zone, scene);
  for (let tz = 0; tz < 4; tz++) for (let tx = 0; tx < 4; tx++) nav.ensureTile(tx, tz);
  expect(nav.stats().tiles).toBe(16);

  const bounds = { minX: 10, minZ: 10, maxX: 30, maxZ: 30 };
  const minTx = Math.floor(Math.min(bounds.minX, bounds.maxX) / NAV_TILE);
  const maxTx = Math.floor(Math.max(bounds.minX, bounds.maxX) / NAV_TILE);
  const minTz = Math.floor(Math.min(bounds.minZ, bounds.maxZ) / NAV_TILE);
  const maxTz = Math.floor(Math.max(bounds.minZ, bounds.maxZ) / NAV_TILE);
  const affected = new Set<string>();
  for (let tz = minTz; tz <= maxTz; tz++)
    for (let tx = minTx; tx <= maxTx; tx++) affected.add(tx + ',' + tz);
  const expectedDropped = affected.size;
  expect(expectedDropped).toBe(4);

  const before: (NavTile | undefined)[] = [];
  for (let tz = 0; tz < 4; tz++)
    for (let tx = 0; tx < 4; tx++) before.push(nav.tileAt(tx * NAV_TILE + 8.25, tz * NAV_TILE + 8.25));
  expect(before.every((tile) => tile !== undefined)).toBe(true);

  const rev = nav.revision;
  nav.invalidateGeometry(bounds);
  expect(nav.revision).toBe(rev + 1);
  expect(nav.stats().tiles).toBe(16 - expectedDropped);
  let index = 0;
  for (let tz = 0; tz < 4; tz++) {
    for (let tx = 0; tx < 4; tx++) {
      const after = nav.tileAt(tx * NAV_TILE + 8.25, tz * NAV_TILE + 8.25);
      if (affected.has(tx + ',' + tz)) expect(after).toBeUndefined();
      else expect(after).toBe(before[index]);
      index++;
    }
  }
  nav.dispose();
});

test('short queries skip the hierarchy', () => {
  const zone = flatZone('ShortTwoStorey', 64, 64, 2.1);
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
  const scene = sceneOf(zone);
  const from = { x: 15.25, y: ground, z: 4.25 };
  const goal = { x: 12.25, y: upper, z: 20.25 };
  // Below the default 2-tile corridor threshold.
  expect(Math.hypot(goal.x - from.x, goal.z - from.z)).toBeLessThanOrEqual(2 * NAV_TILE);

  const nav = navOf(zone, scene);
  const res = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(res.status).toBe('complete');

  // Direct Phase 1-style result: the same query with the hierarchy disabled.
  const directNav = createNav(
    { zone, scene },
    { maxExpansions: 12000, maxTilesPerQuery: 64, corridorThreshold: 1e9 },
  );
  const direct = settle(directNav, () => directNav.findPath(from, goal, 'human'));
  expect(direct.status).toBe('complete');
  expect(res.expansions).toBe(direct.expansions);
  expect(res.expansions).toBe(215);
  expect(res.points.length).toBe(3);
  expect(res.points).toEqual(direct.points);
  directNav.dispose();
  nav.dispose();
});

// ---------------------------------------------------------------------------
// Phase 2 correction pass: per-level pair portal crossings, level-aware
// corridor caching, corridor-as-optimisation fallback, clearance-reach
// invalidation and the scheduled-only zero-budget path.
// ---------------------------------------------------------------------------

test('blocking one portal crossing leaves the pair connected via the other crossing', () => {
  const zone = flatZone('TwinPortalCrossing', 64, 64);
  // Full-width wall along z=32 (the tile row 1 | 2 boundary) with two doorways:
  // A x 13.75..17.25 and B x 21.75..25.75.
  addSolid(zone, 'wall-west', 6.875, 3, 32, 13.75, 3, 0.4); // x 0..13.75
  addSolid(zone, 'wall-mid', 19.5, 3, 32, 4.5, 3, 0.4); // x 17.25..21.75
  addSolid(zone, 'wall-east', 44.875, 3, 32, 38.25, 3, 0.4); // x 25.75..64
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    { maxExpansions: 12000, maxTilesPerQuery: 64, corridorThreshold: 0 },
  );
  nav.requestTilesAround(32, 32, 31, 1);
  drain(nav);

  const from = { x: 15.75, y: 0, z: 24.25 };
  const goal = { x: 15.75, y: 0, z: 40.25 };
  const baseline = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(baseline.status).toBe('complete');

  // Interior column centres (0.25 + 0.5k) inside each doorway, derived from the
  // wall geometry; the boundary tiles contribute edge columns z=31.75/32.25.
  const doorwayColumns = (lo: number, hi: number): number[] => {
    const xs: number[] = [];
    for (let x = 0.25; x < 64; x += 0.5) if (x > lo + 0.2 && x < hi - 0.2) xs.push(x);
    return xs;
  };
  const doorA = { lo: 13.75, hi: 17.25 };
  const doorB = { lo: 21.75, hi: 25.75 };
  const doorACols = doorwayColumns(doorA.lo, doorA.hi);
  const doorBCols = doorwayColumns(doorB.lo, doorB.hi);
  expect(doorACols.length).toBeGreaterThan(0);
  expect(doorBCols.length).toBeGreaterThan(0);

  const blockerA = {
    minX: doorA.lo - 0.25,
    maxX: doorA.hi + 0.25,
    minZ: 32 - 0.5,
    maxZ: 32 + 0.5,
    minY: 0,
    maxY: 3,
  };
  const inX = (x: number, r: { minX: number; maxX: number }) => x >= r.minX && x <= r.maxX;
  expect(doorACols.every((x) => inX(x, blockerA))).toBe(true);
  expect(doorBCols.some((x) => inX(x, blockerA))).toBe(false);
  expect(blockerA.minZ).toBeLessThanOrEqual(31.75);
  expect(blockerA.maxZ).toBeGreaterThanOrEqual(32.25);

  nav.addBlocker(blockerA);
  const corridor = nav.corridorFor(from, goal, 'human');
  expect(corridor.status).toBe('found');

  const res = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (const p of res.points)
    expect(inX(p.x, blockerA) && p.z >= blockerA.minZ && p.z <= blockerA.maxZ).toBe(false);
  for (let i = 1; i < res.points.length; i++)
    expect(segmentHitsRectXZ(res.points[i - 1], res.points[i], blockerA)).toBe(false);
  expect(crossingsAtZ(res.points, 32).some((x) => x >= doorB.lo && x <= doorB.hi)).toBe(true);

  // Seal the second doorway as well: both crossings blocked, the local search
  // exhausts and proves unreachable.
  const blockerB = {
    minX: doorB.lo - 0.25,
    maxX: doorB.hi + 0.25,
    minZ: 31.5,
    maxZ: 32.5,
    minY: 0,
    maxY: 3,
  };
  nav.addBlocker(blockerB);
  drain(nav);
  const sealed = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(sealed.status).toBe('unreachable');
  nav.dispose();
});

test('different floors between the same tile pair use distinct corridor results', () => {
  const zone = flatZone('DistinctCorridorLevels', 32, 32);
  // Upper slab top y=4 spanning x 8..24, z 8..24 (16×16 footprint) covering
  // both tiles of the (0,0)/(0,1) pair; no stairs connect the floors.
  addSolid(zone, 'upper-slab', 16, 4, 16, 16, 0.3, 16);
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    { maxExpansions: 12000, maxTilesPerQuery: 64, corridorThreshold: 0 },
  );
  nav.requestTilesAround(16, 16, 30, 1);
  drain(nav);
  expect(nav.pending()).toBe(0);

  const internals = nav as unknown as {
    runCorridorSearch: (...args: unknown[]) => unknown;
    corridorLru: Map<string, { status: string }>;
  };
  let corridorRuns = 0;
  const original = internals.runCorridorSearch.bind(nav);
  internals.runCorridorSearch = (...args: unknown[]) => {
    corridorRuns++;
    return original(...args);
  };

  const groundFrom = { x: 12.25, y: 0, z: 12.25 };
  const groundGoal = { x: 12.25, y: 0, z: 20.25 };
  const upperGoal = { x: 12.25, y: 4, z: 20.25 };
  expect(Math.floor(groundFrom.x / NAV_TILE)).toBe(0);
  expect(Math.floor(groundGoal.x / NAV_TILE)).toBe(0);
  expect(Math.floor(upperGoal.x / NAV_TILE)).toBe(0);
  expect(Math.floor(groundFrom.z / NAV_TILE)).toBe(0);
  expect(Math.floor(groundGoal.z / NAV_TILE)).toBe(1);
  expect(Math.floor(upperGoal.z / NAV_TILE)).toBe(1);

  // Query A: ground -> ground, completes and caches its corridor.
  const a1 = settle(nav, () => nav.findPath(groundFrom, groundGoal, 'human'));
  expect(a1.status).toBe('complete');
  expect(corridorRuns).toBe(1);
  const a2 = settle(nav, () => nav.findPath(groundFrom, groundGoal, 'human'));
  expect(a2.status).toBe('complete');
  expect(corridorRuns).toBe(1);
  expect(internals.corridorLru.size).toBe(1);

  // Query B: ground -> upper. Must not reuse A's corridor result.
  const beforeB = corridorRuns;
  const b1 = settle(nav, () => nav.findPath(groundFrom, upperGoal, 'human'));
  expect(b1.status).toBe('unreachable');
  expect(b1.expansions).toBeGreaterThan(1000);
  expect(corridorRuns).toBe(beforeB + 1);

  // Corridor lookups for B are recomputed per endpoint level and report blocked.
  const corridorB = nav.corridorFor(groundFrom, upperGoal, 'human');
  expect(corridorB.status).toBe('blocked');
  const beforeB2 = corridorRuns;
  const corridorB2 = nav.corridorFor(groundFrom, upperGoal, 'human');
  expect(corridorB2.status).toBe('blocked');
  expect(corridorRuns).toBe(beforeB2 + 1);

  // Only the successful ground corridor is cached.
  expect(internals.corridorLru.size).toBe(1);
  expect([...internals.corridorLru.values()].map((c) => c.status)).toEqual(['found']);

  // Query A again after B's failed corridor: still complete and still cached.
  const beforeA3 = corridorRuns;
  const a3 = nav.findPath(groundFrom, groundGoal, 'human');
  expect(a3.status).toBe('complete');
  expect(corridorRuns).toBe(beforeA3);
  nav.dispose();
});

test('a route using the step exemption across a tile boundary completes despite a blocked corridor', () => {
  const zone = flatZone('BoundaryStepExemption', 32, 32);
  // Tile boundary z=16: wall band z 16..16.5 with only a 0.58-wide slit at
  // x 11.96..12.54, and a first tread 0.25 high just north (z 16.5..17).
  addSolid(zone, 'wall-west', 5.98, 3, 16.25, 11.96, 3, 0.5); // x 0..11.96
  addSolid(zone, 'wall-east', 22.27, 3, 16.25, 19.46, 3, 0.5); // x 12.54..32
  addSolid(zone, 'tread', 12.25, 0.25, 16.75, 4, 0.25, 0.5); // x 10.25..14.25, z 16.5..17
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    { maxExpansions: 12000, maxTilesPerQuery: 64, corridorThreshold: 0 },
  );
  nav.requestTilesAround(16, 16, 30, 1);
  drain(nav);
  expect(nav.pending()).toBe(0);

  const from = { x: 12.25, y: 0, z: 8.25 };
  const goal = { x: 12.25, y: 0, z: 24.25 };
  const corridor = nav.corridorFor(from, goal, 'human');
  expect(corridor.status).toBe('blocked');

  const res = settle(nav, () => nav.findPath(from, goal, 'human'));
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
  expect(crossingsAtZ(res.points, 16.25).some((x) => x >= 11.96 - 1e-6 && x <= 12.54 + 1e-6)).toBe(true);
  nav.dispose();
});

test('a failed corridor constraint still finds the valid alternative outside its padding', () => {
  const zone = flatZone('CorridorFallbackPadding', 128, 128);
  // Vertical wall at x 51.8..52.2 covering z 0..31.75: the corridor row (tz=0)
  // plus its one-tile padding row (tz=1). The detour exists further north.
  addSolid(zone, 'block', 52, 3, 15.875, 0.4, 3, 31.75);
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    { maxExpansions: 40000, maxTilesPerQuery: 64, tileRadius: 256 },
  );
  for (let tz = 0; tz < 8; tz++) for (let tx = 0; tx < 8; tx++) nav.ensureTile(tx, tz);
  expect(nav.stats().tiles).toBe(64);

  const from = { x: 8.25, y: 0, z: 8.25 };
  const goal = { x: 120.25, y: 0, z: 8.25 };
  const corridor = nav.corridorFor(from, goal, 'human');
  expect(corridor.status).toBe('found');
  expect(corridor.corridor.every((t) => t.tz === 0)).toBe(true);

  const res = nav.findPath(from, goal, 'human');
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  for (let i = 1; i < res.points.length; i++)
    expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
  const maxCorridorTz = Math.max(...corridor.corridor.map((t) => t.tz));
  const paddedMaxZ = (maxCorridorTz + 2) * NAV_TILE;
  const maxRouteZ = Math.max(...res.points.map((p) => p.z));
  expect(maxRouteZ).toBeGreaterThan(paddedMaxZ);
  nav.dispose();
});

test("geometry change outside a tile still invalidates that tile's clearance via the expanded bounds", () => {
  const wideProfile: MovementProfile = {
    name: 'wide-invalidation',
    radius: 1.3,
    height: 1.0,
    stepUp: 0.4,
    stepDown: 1.1,
    maxSlope: 46,
  };
  PROFILES[wideProfile.name] = wideProfile;
  try {
    const zone = flatZone('ExpandedInvalidate', 64, 64);
    // Barrier across z 24..24.4 with a gap x 14.8..17.6 (straddling the
    // tile (0,1)/(1,1) boundary).
    addSolid(zone, 'barrier-west', 7.4, 3, 24.2, 14.8, 3, 0.4); // x 0..14.8
    addSolid(zone, 'barrier-east', 40.8, 3, 24.2, 46.4, 3, 0.4); // x 17.6..64
    const scene = sceneOf(zone);
    const source = { zone, scene };
    const nav = createNav(source, {
      maxExpansions: 16000,
      maxTilesPerQuery: 64,
      corridorThreshold: 1e9,
    });
    nav.requestTilesAround(32, 32, 31, 1);
    drain(nav);
    expect(nav.stats().tiles).toBe(16);

    const from = { x: 16.25, y: 0, z: 4.25 };
    const goal = { x: 16.25, y: 0, z: 44.25 };
    const before = nav.findPath(from, goal, wideProfile.name);
    expect(before.status).toBe('complete');

    const adjacentBefore = nav.tileAt(24.25, 24.25);
    expect(adjacentBefore).toBeDefined();
    const farBefore = nav.tileAt(56.25, 8.25);
    expect(farBefore).toBeDefined();
    const gapColBefore = columnAt(adjacentBefore!, 16.25, 24.25);
    const clearanceBefore = spanClearanceAtHeight(adjacentBefore!, gapColBefore, 0, wideProfile.height);
    expect(clearanceBefore).toBeGreaterThanOrEqual(wideProfile.radius);
    const tilesBeforeInvalidate = nav.stats().tiles;
    expect(tilesBeforeInvalidate).toBeGreaterThanOrEqual(16);

    // Wall face at x=15.0 sits exactly 1.0 outside tile (1,1)'s x=16 edge,
    // narrowing the gap within the adjacent tile's clearance sampling reach.
    addSolid(zone, 'wall-ext', 14.9, 3, 24.2, 0.2, 3, 0.4); // x 14.8..15.0
    const wallBounds = { minX: 14.8, maxX: 15.0, minZ: 24, maxZ: 24.4 };
    source.scene = sceneOf(zone);
    nav.invalidateGeometry(wallBounds);

    // Tile (1,1) hosts the gap column and is disposed even though the wall is
    // outside its bounds; tiles (0,1) and (1,1) are the two affected tiles.
    expect(nav.tileAt(24.25, 24.25)).toBeUndefined();
    expect(nav.tileAt(8.25, 24.25)).toBeUndefined();
    expect(nav.stats().tiles).toBeLessThanOrEqual(tilesBeforeInvalidate - 2);
    expect(nav.tileAt(56.25, 8.25)).toBe(farBefore);

    nav.requestTilesAround(32, 32, 31, 1);
    drain(nav);
    const adjacentAfter = nav.tileAt(24.25, 24.25);
    expect(adjacentAfter).toBeDefined();
    expect(adjacentAfter).not.toBe(adjacentBefore);
    const gapColAfter = columnAt(adjacentAfter!, 16.25, 24.25);
    const clearanceAfter = spanClearanceAtHeight(adjacentAfter!, gapColAfter, 0, wideProfile.height);
    expect(clearanceAfter).toBeLessThan(wideProfile.radius);
    expect(clearanceAfter).toBeLessThan(clearanceBefore);
    expect(nav.stats().tiles).toBe(tilesBeforeInvalidate);

    const after = nav.findPath(from, goal, wideProfile.name);
    expect(after.status).toBe('unreachable');

    // Move the wall 8 units east (old x 14.8..15.0 -> new x 22.8..23.0) and
    // pass both bounds: the old bounds still dispose tile (0,1) while only the
    // new bounds touch tile (1,1).
    const tilesBeforeMove = nav.stats().tiles;
    zone.entities = zone.entities.filter((e) => e.name !== 'wall-ext');
    addSolid(zone, 'wall-moved', 22.9, 3, 24.2, 0.2, 3, 0.4);
    const movedBounds = { minX: 22.8, maxX: 23.0, minZ: 24, maxZ: 24.4 };
    source.scene = sceneOf(zone);
    const farBeforeMove = nav.tileAt(56.25, 8.25);
    expect(farBeforeMove).toBeDefined();
    nav.invalidateGeometry(movedBounds, wallBounds);
    expect(nav.tileAt(8.25, 24.25)).toBeUndefined();
    expect(nav.tileAt(24.25, 24.25)).toBeUndefined();
    expect(nav.stats().tiles).toBeLessThanOrEqual(tilesBeforeMove - 2);
    expect(nav.tileAt(56.25, 8.25)).toBe(farBeforeMove);
    nav.dispose();
  } finally {
    delete PROFILES[wideProfile.name];
  }
});

test('scheduled-only generation with zero synchronous budget', () => {
  const zone = flatZone('ZeroBudgetScheduled', 32, 32);
  const scene = sceneOf(zone);
  const opts = { maxExpansions: 12000, maxTilesPerQuery: 64, maxBuildMsPerQuery: 0 };
  const from = { x: 8.25, y: 0, z: 8.25 };
  const goal = { x: 24.25, y: 0, z: 24.25 };

  const nav = createNav({ zone, scene }, opts);
  const cold = nav.findPath(from, goal, 'human');
  expect(cold.status).toBe('budget');
  expect(cold.tiles).toBe(0);
  expect(nav.stats().tiles).toBe(0);
  expect(nav.pending()).toBeGreaterThan(0);
  expect(nav.tileAt(8.25, 8.25)).toBeUndefined();
  nav.tick(8);
  drain(nav);
  expect(nav.pending()).toBe(0);
  const warm = nav.findPath(from, goal, 'human');
  expect(warm.status).toBe('complete');
  expect(warm.points.length).toBeGreaterThan(1);
  for (let i = 1; i < warm.points.length; i++)
    expect(walkSegment(zone, scene, warm.points[i - 1], warm.points[i], HUMAN_PROFILE)).toBe(true);
  nav.dispose();

  const navCorridor = createNav({ zone, scene }, opts);
  const coldCorridor = navCorridor.corridorFor(from, goal, 'human');
  expect(coldCorridor.status).toBe('budget');
  expect(navCorridor.stats().tiles).toBe(0);
  expect(navCorridor.pending()).toBeGreaterThan(0);
  drain(navCorridor);
  expect(navCorridor.pending()).toBe(0);
  const warmCorridor = navCorridor.corridorFor(from, goal, 'human');
  expect(warmCorridor.status).toBe('found');
  navCorridor.dispose();

  const navSnap = createNav({ zone, scene }, opts);
  const coldSnap = navSnap.closestPoint(from, 'human');
  expect(coldSnap).toBeUndefined();
  expect(navSnap.stats().tiles).toBe(0);
  expect(navSnap.pending()).toBeGreaterThan(0);
  drain(navSnap);
  expect(navSnap.pending()).toBe(0);
  const warmSnap = navSnap.closestPoint(from, 'human');
  expect(warmSnap).toBeDefined();
  expect(warmSnap!.y).toBeCloseTo(0, 3);
  navSnap.dispose();
});

// ---------------------------------------------------------------------------
// Worker-mode tile generation (async integration via the event loop).
// ---------------------------------------------------------------------------

/** Async drain for worker-mode Navs: results arrive through the event loop. */
async function workerDrain(nav: Nav, maxRounds = 5000): Promise<number> {
  let rounds = 0;
  while (nav.pending() > 0 && rounds++ < maxRounds) {
    nav.tick(8);
    await new Promise<void>((r) => setTimeout(r, 0));
  }
  // One more event-loop turn so trailing worker messages settle.
  await new Promise<void>((r) => setTimeout(r, 0));
  return rounds;
}

function sameBytes(a: ArrayBufferView, b: ArrayBufferView): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
}

/** Byte-identity of two nav tiles: spans + every typed array equal. */
function sameTileBytes(a: NavTile, b: NavTile): boolean {
  return (
    a.tx === b.tx &&
    a.tz === b.tz &&
    a.originX === b.originX &&
    a.originZ === b.originZ &&
    a.spans === b.spans &&
    sameBytes(a.floors, b.floors) &&
    sameBytes(a.ceilings, b.ceilings) &&
    sameBytes(a.clearance, b.clearance) &&
    sameBytes(a.slopes, b.slopes) &&
    sameBytes(a.counts, b.counts) &&
    sameBytes(a.offsets, b.offsets)
  );
}

/** Heavy structural fixture: dense 8×8 cluster in tile (0,0) + spread solids. */
function heavyWorkerZone(name: string): Zone {
  const zone = flatZone(name, 128, 128);
  let dense = 0;
  for (let j = 0; j < 8; j++)
    for (let i = 0; i < 8; i++) {
      const height = 3 + ((i + j) % 3);
      addSolid(zone, 'dense-' + dense++, 1 + 2 * i, height, 1 + 2 * j, 1.2, height, 1.2);
    }
  // Deterministic spread solids outside the fixed query corridor.
  let seed = 0x1a2b3c4d;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spread = 0;
  while (spread < 40) {
    const x = 44 + rnd() * 76;
    const z = 44 + rnd() * 76;
    const width = 1.5 + rnd() * 2;
    const depth = 1.5 + rnd() * 2;
    const height = 2 + rnd() * 4;
    addSolid(zone, 'spread-' + spread++, x, height, z, width, height, depth);
  }
  return zone;
}

/** Dense pillar bands fixture whose structural tile builds exceed a 24 ms budget. */
function pillarWorkerZone(name: string): Zone {
  const zone = flatZone(name, 64, 64);
  let k = 0;
  for (let zi = 0; zi <= 11; zi++)
    for (let x = 17; x <= 47; x += 0.5)
      addSolid(zone, 'pillar-' + k++, x, 0.5, 17 + zi * 0.5, 0.35, 0.5, 0.35);
  for (let zi = 0; zi <= 7; zi++)
    for (let x = 17; x <= 47; x += 0.5)
      addSolid(zone, 'pillar-' + k++, x, 0.5, 27.5 + zi * 0.5, 0.35, 0.5, 0.35);
  return zone;
}

/** Test-only Worker wrapper recording protocol traffic (deterministic ordering). */
function installWorkerRecorder(): {
  constructed: number;
  snapshotRevisions: number[];
  tilePosts: { revision: number; tx: number; tz: number }[];
  errors: string[];
  restore(): void;
} {
  const RealWorker = globalThis.Worker;
  const rec = {
    constructed: 0,
    snapshotRevisions: [] as number[],
    tilePosts: [] as { revision: number; tx: number; tz: number }[],
    errors: [] as string[],
    restore: () => {},
  };
  class RecordingWorker {
    private inner: Worker;
    private handler: ((ev: MessageEvent) => unknown) | null = null;
    private errorHandler: ((ev: unknown) => unknown) | null = null;

    constructor(url: string | URL, options?: WorkerOptions) {
      this.inner = new RealWorker(url, options);
      rec.constructed++;
      this.inner.onmessage = (ev: MessageEvent) => {
        const data = ev.data as { type?: string; message?: string };
        if (data?.type === 'error') rec.errors.push(String(data.message));
        this.handler?.(ev);
      };
      this.inner.onerror = (ev: unknown) => {
        rec.errors.push(String((ev as { message?: string })?.message ?? ev));
        this.errorHandler?.(ev);
      };
    }

    set onmessage(fn: ((ev: MessageEvent) => unknown) | null) {
      this.handler = fn;
    }
    get onmessage() {
      return this.handler;
    }
    set onerror(fn: ((ev: unknown) => unknown) | null) {
      this.errorHandler = fn;
    }
    get onerror() {
      return this.errorHandler;
    }
    postMessage(msg: unknown, options?: StructuredSerializeOptions) {
      const m = msg as {
        type?: string;
        revision?: number;
        snapshot?: { revision?: number };
        request?: { tx?: number; tz?: number };
      };
      if (m?.type === 'snapshot') {
        rec.snapshotRevisions.push(m.snapshot?.revision ?? -1);
      } else if (m?.type === 'tile') {
        rec.tilePosts.push({
          revision: m.revision ?? -1,
          tx: m.request?.tx ?? -1,
          tz: m.request?.tz ?? -1,
        });
      }
      this.inner.postMessage(msg as never, options as never);
    }
    terminate() {
      this.inner.terminate();
    }
  }
  (globalThis as unknown as { Worker: typeof Worker }).Worker =
    RecordingWorker as unknown as typeof Worker;
  rec.restore = () => {
    (globalThis as unknown as { Worker: typeof Worker }).Worker = RealWorker;
  };
  return rec;
}

test('worker mode completes cold queries with byte-identical tiles', async () => {
  const zone = heavyWorkerZone('WorkerHeavyCold');
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const nav = createNav(source, {
    generation: 'worker',
    maxExpansions: 12000,
    maxTilesPerQuery: 64,
    maxBuildMsPerQuery: 0,
  });
  try {
    expect(nav.stats().mode).toBe('worker');
    const from = { x: 4.25, y: 0, z: 20.25 };
    const to = { x: 28.25, y: 0, z: 20.25 };
    const cold = nav.findPath(from, to, 'human');
    expect(cold.status).toBe('budget');
    expect(cold.tiles).toBe(0);
    expect(nav.stats().tiles).toBe(0);
    expect(nav.pending()).toBeGreaterThan(0);
    expect(nav.stats().inFlight).toBe(0);

    await workerDrain(nav);
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);

    const warm = nav.findPath(from, to, 'human');
    expect(warm.status).toBe('complete');
    expect(warm.points.length).toBeGreaterThan(1);
    for (let i = 1; i < warm.points.length; i++)
      expect(walkSegment(zone, scene, warm.points[i - 1], warm.points[i], HUMAN_PROFILE)).toBe(true);

    // Every published tile must be byte-identical to an inline buildNavTile of
    // the same zone/scene (spans + all typed arrays equal).
    let compared = 0;
    for (let tz = 0; tz <= 3; tz++) {
      for (let tx = -1; tx <= 3; tx++) {
        const tile = nav.tileAt(tx * NAV_TILE + NAV_TILE / 2, tz * NAV_TILE + NAV_TILE / 2);
        if (!tile) continue;
        const ref = buildNavTile(source, tx, tz);
        expect(sameTileBytes(tile, ref)).toBe(true);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(0);
    const dense = nav.tileAt(8.25, 8.25);
    expect(dense).toBeDefined();
    expect(sameTileBytes(dense!, buildNavTile(source, 0, 0))).toBe(true);
  } finally {
    nav.dispose();
  }
});

test('invalidation during in-flight worker generation never publishes stale tiles', async () => {
  const zone = flatZone('WorkerStaleInvalidation', 64, 64);
  addSolid(zone, 'wall-old', 22, 3, 22, 4, 3, 4); // x 20..24, z 20..24, tile (1,1)
  const oldScene = sceneOf(zone);
  const source = { zone, scene: oldScene };
  const oldRefs = new Map<string, NavTile>();
  for (let tz = 0; tz < 4; tz++)
    for (let tx = 0; tx < 4; tx++)
      oldRefs.set(tx + ',' + tz, buildNavTile({ zone, scene: oldScene }, tx, tz));

  const rec = installWorkerRecorder();
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
    });
    expect(nav.stats().mode).toBe('worker');
    nav.requestTilesAround(24.25, 24.25, 10, 1);
    const queued = nav.pending();
    expect(queued).toBeGreaterThan(0);
    nav.tick(8); // snapshot rev 0 + dispatch in-flight tiles
    expect(rec.snapshotRevisions).toEqual([0]);
    expect(rec.tilePosts.length).toBe(queued);
    expect(nav.stats().inFlight).toBe(queued);

    // Mutate geometry BEFORE any event-loop turn: every rev-0 result is stale.
    zone.entities = zone.entities.filter((e) => e.name !== 'wall-old');
    addSolid(zone, 'wall-new', 20, 4, 20, 10, 4, 10); // x 15..25, z 15..25
    const newScene = sceneOf(zone);
    source.scene = newScene;
    const newRefs = new Map<string, NavTile>();
    for (let tz = 0; tz < 4; tz++)
      for (let tx = 0; tx < 4; tx++)
        newRefs.set(tx + ',' + tz, buildNavTile({ zone, scene: newScene }, tx, tz));
    expect(sameTileBytes(oldRefs.get('1,1')!, newRefs.get('1,1')!)).toBe(false);

    nav.invalidateGeometry({ minX: 15, minZ: 15, maxX: 25, maxZ: 25 });
    expect(nav.revision).toBe(1);
    expect(nav.stats().tiles).toBe(0);

    let maxInFlight = 0;
    let rounds = 0;
    while (nav.pending() > 0 && rounds++ < 5000) {
      nav.tick(8);
      maxInFlight = Math.max(maxInFlight, nav.stats().inFlight);
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(rec.errors).toEqual([]);
    // A second snapshot for the post-invalidation revision had to be posted:
    // byte-identical new-geometry results are only possible against it.
    expect(rec.snapshotRevisions).toEqual([0, 1]);

    let compared = 0;
    let affected = 0;
    for (let tz = 0; tz < 4; tz++) {
      for (let tx = 0; tx < 4; tx++) {
        const tile = nav.tileAt(tx * NAV_TILE + NAV_TILE / 2, tz * NAV_TILE + NAV_TILE / 2);
        if (!tile) continue;
        const key = tx + ',' + tz;
        const newRef = newRefs.get(key)!;
        expect(sameTileBytes(tile, newRef)).toBe(true);
        if (!sameTileBytes(oldRefs.get(key)!, newRef)) {
          // Geometry changed for this tile: the stale old-geometry bytes must
          // never have been published.
          expect(sameTileBytes(tile, oldRefs.get(key)!)).toBe(false);
          affected++;
        }
        compared++;
      }
    }
    expect(compared).toBe(queued);
    expect(affected).toBeGreaterThan(0);
    const published = nav.tileAt(24.25, 24.25);
    expect(published).toBeDefined();
    expect(sameTileBytes(published!, newRefs.get('1,1')!)).toBe(true);
    expect(sameTileBytes(published!, oldRefs.get('1,1')!)).toBe(false);
  } finally {
    nav?.dispose();
    rec.restore();
  }
});

test('worker dispatch follows priority and caps in-flight requests', async () => {
  const zone = flatZone('WorkerPriorityCap', 128, 128);
  const scene = sceneOf(zone);
  const rec = installWorkerRecorder();
  let nav: Nav | undefined;
  try {
    nav = createNav(
      { zone, scene },
      {
        generation: 'worker',
        maxExpansions: 12000,
        maxTilesPerQuery: 64,
        maxBuildMsPerQuery: 0,
      },
    );
    // Low-priority prefetch batch: 24 explicit tiles in rows tz 5..7.
    const lowKeys = new Set<string>();
    for (let tz = 5; tz <= 7; tz++) {
      for (let tx = 0; tx < 8; tx++) {
        if (lowKeys.size >= 24) break;
        nav.requestTilesAround(tx * NAV_TILE + NAV_TILE / 2, tz * NAV_TILE + NAV_TILE / 2, 0.5, 0);
        lowKeys.add(tx + ',' + tz);
      }
    }
    expect(nav.pending()).toBe(24);

    // Cold query needing tiles around (32.25, 20.25) (rows 0..2, disjoint from
    // the prefetch rows). Query-needed tiles queue at QUERY_PRIORITY.
    const cold = nav.findPath({ x: 32.25, y: 0, z: 20.25 }, { x: 40.25, y: 0, z: 28.25 }, 'human');
    expect(cold.status).toBe('budget');
    const queryTiles = nav.pending() - 24;
    expect(queryTiles).toBeGreaterThan(0);
    expect(queryTiles).toBeLessThan(16); // leaves room for prefetch in the first batch

    nav.tick(8);
    expect(rec.snapshotRevisions).toEqual([0]);
    expect(nav.stats().inFlight).toBeLessThanOrEqual(16);
    expect(nav.stats().inFlight).toBe(16);
    expect(rec.tilePosts.length).toBe(16);

    const isLow = (t: { tx: number; tz: number }) => lowKeys.has(t.tx + ',' + t.tz);
    const firstBatch = rec.tilePosts.map((t) => ({
      tx: t.tx,
      tz: t.tz,
      low: lowKeys.has(t.tx + ',' + t.tz),
    }));
    const firstLow = firstBatch.findIndex((t) => t.low);
    const lastHigh = firstBatch.reduce((acc, t, i) => (t.low ? acc : i), -1);
    expect(lastHigh).toBeGreaterThanOrEqual(0);
    expect(firstLow).toBeGreaterThan(0);
    expect(lastHigh).toBeLessThan(firstLow);
    expect(firstBatch.filter((t) => !t.low).length).toBe(queryTiles);

    // Drain: overall dispatch order keeps every query tile ahead of prefetch.
    let maxInFlight = 0;
    let rounds = 0;
    while (nav.pending() > 0 && rounds++ < 5000) {
      maxInFlight = Math.max(maxInFlight, nav.stats().inFlight);
      nav.tick(8);
      maxInFlight = Math.max(maxInFlight, nav.stats().inFlight);
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(rec.errors).toEqual([]);
    expect(rec.tilePosts.length).toBe(queryTiles + 24);
    const allHigh = rec.tilePosts.filter((t) => !isLow(t));
    const allLow = rec.tilePosts.filter((t) => isLow(t));
    expect(allHigh.length).toBe(queryTiles);
    expect(allLow.length).toBe(24);
    const lastAllHighIndex = rec.tilePosts.reduce((acc, t, i) => (isLow(t) ? acc : i), -1);
    const firstAllLowIndex = rec.tilePosts.findIndex((t) => isLow(t));
    expect(lastAllHighIndex).toBeLessThan(firstAllLowIndex);
    expect(nav.stats().tiles).toBe(queryTiles + 24);
    for (const t of rec.tilePosts) {
      expect(nav.tileAt(t.tx * NAV_TILE + NAV_TILE / 2, t.tz * NAV_TILE + NAV_TILE / 2)).toBeDefined();
    }
  } finally {
    nav?.dispose();
    rec.restore();
  }
});

test('scheduled-only worker generation performs zero synchronous work', async () => {
  const zone = flatZone('WorkerZeroBudget', 32, 32);
  const scene = sceneOf(zone);
  const nav = createNav(
    { zone, scene },
    {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
    },
  );
  try {
    expect(nav.stats().mode).toBe('worker');
    const from = { x: 8.25, y: 0, z: 8.25 };
    const goal = { x: 24.25, y: 0, z: 24.25 };
    const t0 = performance.now();
    const cold = nav.findPath(from, goal, 'human');
    const coldMs = performance.now() - t0;
    expect(cold.status).toBe('budget');
    expect(cold.tiles).toBe(0);
    expect(coldMs).toBeLessThan(5);
    expect(nav.stats().tiles).toBe(0);
    expect(nav.pending()).toBeGreaterThan(0);
    expect(nav.stats().inFlight).toBe(0);

    await workerDrain(nav);
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    const warm = nav.findPath(from, goal, 'human');
    expect(warm.status).toBe('complete');
    expect(warm.points.length).toBeGreaterThan(1);
  } finally {
    nav.dispose();
  }
});

test('inline remains the default and auto-fallback is silent', async () => {
  // Default (no generation option): inline mode and the Phase 2 bounded
  // incremental path — cold query returns budget, synchronous ticks drain, and
  // the retried query completes with walk-verified waypoints.
  {
    const zone = pillarWorkerZone('WorkerModesInline');
    const scene = sceneOf(zone);
    const nav = createNav({ zone, scene }, { maxExpansions: 12000, maxTilesPerQuery: 64 });
    try {
      expect(nav.stats().mode).toBe('inline');
      expect(nav.stats().inFlight).toBe(0);
      const from = { x: 24.25, y: 0, z: 24.25 };
      const to = { x: 36.25, y: 0, z: 24.25 };
      const cold = nav.findPath(from, to, 'human');
      expect(cold.status).toBe('budget');
      expect(nav.pending()).toBeGreaterThan(0);
      expect(drain(nav)).toBeGreaterThan(0);
      expect(nav.pending()).toBe(0);
      const res = nav.findPath(from, to, 'human');
      expect(res.status).toBe('complete');
      expect(res.points.length).toBeGreaterThan(1);
      for (let i = 1; i < res.points.length; i++)
        expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
    } finally {
      nav.dispose();
    }
  }

  // 'auto': starts the worker (constructible under bun test) and the same
  // query completes only after the asynchronous drain. Forcing worker
  // construction failure is not feasible without monkeypatching; the silent
  // fallback branch is therefore not exercised here.
  {
    const zone = pillarWorkerZone('WorkerModesAuto');
    const scene = sceneOf(zone);
    const nav = createNav(
      { zone, scene },
      { generation: 'auto', maxExpansions: 12000, maxTilesPerQuery: 64 },
    );
    try {
      expect(nav.stats().mode).toBe('worker');
      const from = { x: 24.25, y: 0, z: 24.25 };
      const to = { x: 36.25, y: 0, z: 24.25 };
      const cold = nav.findPath(from, to, 'human');
      expect(cold.status).toBe('budget');
      expect(nav.stats().tiles).toBe(0);
      await workerDrain(nav);
      expect(nav.pending()).toBe(0);
      expect(nav.stats().inFlight).toBe(0);
      const res = nav.findPath(from, to, 'human');
      expect(res.status).toBe('complete');
      expect(res.points.length).toBeGreaterThan(1);
      for (let i = 1; i < res.points.length; i++)
        expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
    } finally {
      nav.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// Worker lifecycle hardening: FakeWorker injected via NavOptions.workerFactory.
// ---------------------------------------------------------------------------

import {
  buildRawNavTile,
  surfacesFromFaceSoup,
  type NavGeometrySource,
} from '../src/engine/navigation/geometry';
import type {
  TileRequest,
  TileResult,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../src/engine/navigation/worker-protocol';

type FakeSnapshot = {
  revision: number;
  faces: Float32Array;
  water: number;
  surfaces: ReturnType<typeof surfacesFromFaceSoup>;
};

type FakeOptions = {
  /** Ack received snapshots (default true). */
  autoAck?: boolean;
  /** Respond to tile requests (default true). */
  autoTiles?: boolean;
  /** Hold tile responses until flushTiles() (default false). */
  holdTiles?: boolean;
  /** Never auto-respond to anything (hung worker). */
  stopResponding?: boolean;
};

/**
 * Complete FakeWorker covering the Worker interface subset Nav uses:
 * postMessage / onmessage / onerror / onmessageerror / terminate. Messages
 * are delivered explicitly (or via queueMicrotask for auto modes) so tests
 * drive every lifecycle transition deterministically.
 */
class FakeWorker {
  posted: WorkerInboundMessage[] = [];
  tilePosts: { tx: number; tz: number; revision: number }[] = [];
  heldResponses: WorkerOutboundMessage[] = [];
  terminateCount = 0;
  terminated = false;
  autoAck: boolean;
  autoTiles: boolean;
  holdTiles: boolean;
  stopResponding: boolean;
  errorTiles = new Set<string>();
  snapshot: FakeSnapshot | undefined;
  private _onmessage: ((event: MessageEvent) => void) | null = null;
  private savedOnMessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: unknown) => unknown) | null = null;
  onmessageerror: ((event: unknown) => unknown) | null = null;

  constructor(opts: FakeOptions = {}) {
    this.autoAck = opts.autoAck ?? true;
    this.autoTiles = opts.autoTiles ?? true;
    this.holdTiles = opts.holdTiles ?? false;
    this.stopResponding = opts.stopResponding ?? false;
  }

  get onmessage(): ((event: MessageEvent) => void) | null {
    return this._onmessage;
  }
  set onmessage(fn: ((event: MessageEvent) => void) | null) {
    this._onmessage = fn;
    if (fn) this.savedOnMessage = fn;
  }

  postMessage(msg: WorkerInboundMessage, _options?: { transfer?: unknown[] }): void {
    this.posted.push(msg);
    if (this.terminated) return;
    if (msg.type === 'snapshot') {
      const faces = msg.snapshot.faces;
      let srf: ReturnType<typeof surfacesFromFaceSoup> | undefined;
      try {
        srf = surfacesFromFaceSoup(faces);
      } catch {
        srf = undefined;
      }
      if (srf) {
        this.snapshot = {
          revision: msg.snapshot.revision,
          faces,
          water: msg.snapshot.water,
          surfaces: srf,
        };
      }
      if (!this.stopResponding && this.autoAck && srf) {
        const ack: WorkerOutboundMessage = {
          type: 'snapshot-ack',
          revision: msg.snapshot.revision,
          triangles: faces.length / 9,
          faces: srf.faces.length,
          buildMs: 0,
          bvhBuildMs: 0,
        };
        queueMicrotask(() => {
          if (!this.terminated && !this.stopResponding) this.deliver(ack);
        });
      }
      return;
    }
    if (msg.type === 'tile') {
      const req = msg.request;
      this.tilePosts.push({ tx: req.tx, tz: req.tz, revision: msg.revision });
      if (this.stopResponding) return;
      const key = req.tx + ',' + req.tz;
      if (this.errorTiles.has(key)) {
        const err: WorkerOutboundMessage = {
          type: 'error',
          kind: 'tile',
          tx: req.tx,
          tz: req.tz,
          revision: msg.revision,
          message: 'synthetic tile failure',
        };
        queueMicrotask(() => {
          if (!this.terminated && !this.stopResponding) this.deliver(err);
        });
        return;
      }
      if (!this.autoTiles) return;
      const result = this.computeResult(req, msg.revision);
      if (!result) return;
      const response: WorkerOutboundMessage = {
        type: 'tile',
        revision: msg.revision,
        result,
        workerMs: 0,
      };
      if (this.holdTiles) this.heldResponses.push(response);
      else {
        queueMicrotask(() => {
          if (!this.terminated && !this.stopResponding) this.deliver(response);
        });
      }
    }
  }

  private computeResult(req: TileRequest, revision: number): TileResult | undefined {
    const snap = this.snapshot;
    if (!snap) return undefined;
    const raw = {
      terrain: {
        heights: req.heights,
        width: req.heightWidth,
        depth: req.heightDepth,
        cell: req.cell,
        originX: req.originX,
        originZ: req.originZ,
        water: snap.water,
        holes: req.holes,
        diagonal: req.diagonal,
        gridWidth: req.gridWidth,
        gridDepth: req.gridDepth,
        gridEmpty: req.gridEmpty,
      },
      faces: snap.faces,
      surfaces: snap.surfaces,
    };
    const tile = buildRawNavTile(raw, req.tx, req.tz);
    return {
      tx: tile.tx,
      tz: tile.tz,
      revision,
      counts: tile.counts,
      floors: tile.floors,
      ceilings: tile.ceilings,
      clearance: tile.clearance,
      slopes: tile.slopes,
      spans: tile.spans,
    };
  }

  flushTiles(): void {
    const list = this.heldResponses;
    this.heldResponses = [];
    for (const r of list) this.deliver(r);
  }

  /** Deliver an outbound message to the attached handler (even after detaching). */
  deliver(msg: WorkerOutboundMessage): void {
    const handler = this._onmessage ?? this.savedOnMessage;
    if (handler) handler({ data: msg } as MessageEvent);
  }

  fireError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }

  fireMessageError(message: string): void {
    this.onmessageerror?.({ message } as unknown as MessageEvent);
  }

  terminate(): void {
    this.terminated = true;
    this.terminateCount++;
  }
}

const asWorker = (fake: FakeWorker): Worker => fake as unknown as Worker;

/** Construct a synthetic tile response from an inline reference tile. */
function tileResponseFrom(tile: NavTile, revision: number): WorkerOutboundMessage {
  return {
    type: 'tile',
    revision,
    result: {
      tx: tile.tx,
      tz: tile.tz,
      revision,
      counts: tile.counts,
      floors: tile.floors,
      ceilings: tile.ceilings,
      clearance: tile.clearance,
      slopes: tile.slopes,
      spans: tile.spans,
    },
    workerMs: 0,
  };
}

/** Busy-wait past the injected liveness window without timer flakiness. */
function waitPastLiveness(ms = 3): void {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    // spin deterministically past workerLivenessMs
  }
}

/** Compare every published tile in the grid against inline buildNavTile refs. */
function comparePublishedGrid(
  nav: Nav,
  source: NavGeometrySource,
  tx0: number,
  tx1: number,
  tz0: number,
  tz1: number,
): number {
  let compared = 0;
  for (let tz = tz0; tz <= tz1; tz++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const tile = nav.tileAt(tx * NAV_TILE + NAV_TILE / 2, tz * NAV_TILE + NAV_TILE / 2);
      if (!tile) continue;
      expect(sameTileBytes(tile, buildNavTile(source, tx, tz))).toBe(true);
      compared++;
    }
  }
  return compared;
}

const yieldMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

test('worker startup failure falls back to inline generation in auto mode', () => {
  const zone = flatZone('LifeAutoStartup', 64, 64);
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const fake = new FakeWorker({ autoAck: false, autoTiles: false });
  let factoryCalls = 0;
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'auto',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
      workerFactory: () => {
        factoryCalls++;
        return factoryCalls === 1 ? asWorker(fake) : undefined;
      },
    });
    expect(nav.stats().mode).toBe('worker');
    const from = { x: 24.25, y: 0, z: 24.25 };
    const to = { x: 40.25, y: 0, z: 40.25 };
    const cold = nav.findPath(from, to, 'human');
    expect(cold.status).toBe('budget');
    expect(nav.pending()).toBeGreaterThan(0);
    nav.tick(8);
    expect(nav.stats().inFlight).toBeGreaterThan(0);

    // Startup failure before any snapshot ack.
    fake.fireError('startup-oom');
    expect(nav.stats().mode).toBe('inline');
    expect(nav.stats().inFlight).toBe(0);
    expect(nav.pending()).toBeGreaterThan(0);
    expect(fake.terminateCount).toBe(1);

    // Synchronous incremental settle path (no awaits).
    const ticks = drain(nav);
    expect(ticks).toBeGreaterThan(0);
    expect(nav.pending()).toBe(0);
    const res = nav.findPath(from, to, 'human');
    expect(res.status).toBe('complete');
    expect(res.points.length).toBeGreaterThan(1);
    for (let i = 1; i < res.points.length; i++)
      expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
    expect(comparePublishedGrid(nav, source, 0, 2, 0, 2)).toBe(9);
  } finally {
    nav?.dispose();
  }
});

test('worker startup failure in explicit worker mode exposes unavailable instead of stalling', () => {
  const zone = flatZone('LifeWorkerStartup', 64, 64);
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const fakes: FakeWorker[] = [];
  let factoryCalls = 0;
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
      workerRetries: 2,
      workerFactory: () => {
        factoryCalls++;
        const f = new FakeWorker({ autoAck: false, autoTiles: false });
        fakes.push(f);
        return asWorker(f);
      },
    });
    const from = { x: 24.25, y: 0, z: 24.25 };
    const to = { x: 40.25, y: 0, z: 40.25 };
    const cold = nav.findPath(from, to, 'human');
    expect(cold.status).toBe('budget');
    expect(nav.pending()).toBeGreaterThan(0);
    nav.tick(8);
    expect(factoryCalls).toBe(1);
    expect(nav.stats().inFlight).toBeGreaterThan(0);

    // Failure 1: initial worker -> reconstruction attempt 1.
    fakes[0].fireError('startup-oom');
    expect(factoryCalls).toBe(2);
    expect(fakes[0].terminateCount).toBe(1);
    expect(nav.stats().mode).toBe('worker');
    expect(nav.stats().workerError).toBeUndefined();
    expect(nav.pending()).toBeGreaterThan(0);
    expect(fakes[1].posted.some((m) => m.type === 'snapshot')).toBe(true);

    // Failure 2: first replacement -> reconstruction attempt 2.
    fakes[1].fireError('retry-1-oom');
    expect(factoryCalls).toBe(3);
    expect(fakes[1].terminateCount).toBe(1);
    expect(nav.stats().mode).toBe('worker');
    expect(nav.stats().workerError).toBeUndefined();
    expect(nav.pending()).toBeGreaterThan(0);
    expect(fakes[2].posted.some((m) => m.type === 'snapshot')).toBe(true);

    // Failure 3: retries exhausted -> terminal worker failure.
    fakes[2].fireError('retry-2-oom');
    expect(factoryCalls - 1).toBe(2); // workerRetries-worth of reconstructions
    expect(factoryCalls).toBe(3);
    expect(fakes[2].terminateCount).toBe(1);
    expect(nav.stats().mode).toBe('worker');
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    const err = nav.stats().workerError;
    expect(typeof err).toBe('string');
    expect((err ?? '').length).toBeGreaterThan(0);

    const after = nav.findPath(from, to, 'human');
    expect(after.status).toBe('unavailable');
    expect(after.points).toEqual([]);
    expect(nav.closestPoint(from, 'human')).toBeUndefined();
    expect(nav.pending()).toBe(0);
    nav.requestTilesAround(24.25, 24.25, 2, 1);
    expect(nav.pending()).toBe(0);
    nav.tick(8);
    expect(nav.pending()).toBe(0);
    expect(nav.stats().mode).toBe('worker');
    expect(nav.tileAt(24.25, 24.25)).toBeUndefined();
  } finally {
    nav?.dispose();
  }
});

test('snapshot acknowledgement timeout recovers via the liveness watchdog', () => {
  // generation: 'auto' -> watchdog fallback to inline and exact completion.
  {
    const zone = flatZone('LifeAckTimeoutAuto', 64, 64);
    const scene = sceneOf(zone);
    const source = { zone, scene };
    const fake = new FakeWorker({ autoAck: false, autoTiles: false });
    let calls = 0;
    let nav: Nav | undefined;
    try {
      nav = createNav(source, {
        generation: 'auto',
        maxExpansions: 12000,
        maxTilesPerQuery: 64,
        maxBuildMsPerQuery: 0,
        workerLivenessMs: 1,
        workerFactory: () => (calls++ === 0 ? asWorker(fake) : undefined),
      });
      expect(nav.stats().mode).toBe('worker');
      const from = { x: 24.25, y: 0, z: 24.25 };
      const to = { x: 40.25, y: 0, z: 40.25 };
      expect(nav.findPath(from, to, 'human').status).toBe('budget');
      nav.tick(8); // posts snapshot rev 0 + tiles; fake accepts snapshot but never acks
      expect(fake.posted.filter((m) => m.type === 'snapshot').length).toBe(1);
      expect(fake.snapshot).toBeDefined();
      expect(fake.snapshot!.revision).toBe(0);
      expect(nav.stats().inFlight).toBeGreaterThan(0);

      waitPastLiveness(3);
      nav.tick(8); // lazy liveness check declares failure -> auto inline
      expect(nav.stats().mode).toBe('inline');
      expect(nav.stats().inFlight).toBe(0);
      expect(fake.terminateCount).toBe(1);
      drain(nav);
      expect(nav.pending()).toBe(0);
      const res = nav.findPath(from, to, 'human');
      expect(res.status).toBe('complete');
      expect(res.points.length).toBeGreaterThan(1);
      for (let i = 1; i < res.points.length; i++)
        expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
      expect(comparePublishedGrid(nav, source, 0, 2, 0, 2)).toBe(9);
    } finally {
      nav?.dispose();
    }
  }

  // generation: 'worker' -> same timeout exposes terminal unavailability.
  {
    const zone = flatZone('LifeAckTimeoutWorker', 64, 64);
    const scene = sceneOf(zone);
    const source = { zone, scene };
    const fake = new FakeWorker({ autoAck: false, autoTiles: false });
    let calls = 0;
    let nav: Nav | undefined;
    try {
      nav = createNav(source, {
        generation: 'worker',
        maxExpansions: 12000,
        maxTilesPerQuery: 64,
        maxBuildMsPerQuery: 0,
        workerLivenessMs: 1,
        workerFactory: () => (calls++ === 0 ? asWorker(fake) : undefined),
      });
      const from = { x: 24.25, y: 0, z: 24.25 };
      const to = { x: 40.25, y: 0, z: 40.25 };
      expect(nav.findPath(from, to, 'human').status).toBe('budget');
      nav.tick(8);
      expect(fake.posted.filter((m) => m.type === 'snapshot').length).toBe(1);
      expect(nav.stats().inFlight).toBeGreaterThan(0);

      waitPastLiveness(3);
      nav.tick(8); // declares failure; retries exhausted -> terminal
      expect(nav.stats().mode).toBe('worker');
      expect(nav.pending()).toBe(0);
      expect(nav.stats().inFlight).toBe(0);
      expect(typeof nav.stats().workerError).toBe('string');
      expect(fake.terminateCount).toBe(1);
      const res = nav.findPath(from, to, 'human');
      expect(res.status).toBe('unavailable');
      expect(res.points).toEqual([]);
      expect(nav.closestPoint(from, 'human')).toBeUndefined();
      expect(nav.pending()).toBe(0);
    } finally {
      nav?.dispose();
    }
  }
});

test('tile generation errors retry once then drop the entry without affecting others', async () => {
  const zone = flatZone('LifeTileErrors', 64, 64);
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const fake = new FakeWorker({ autoAck: true, autoTiles: true });
  // (3,3) is a remote prefetch tile, off the query route (rows 0..2).
  fake.errorTiles.add('3,3');
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
      workerFactory: () => asWorker(fake),
    });
    nav.requestTilesAround(56.25, 56.25, 0.5, 0); // queues only (3,3)
    expect(nav.pending()).toBe(1);
    const from = { x: 24.25, y: 0, z: 24.25 };
    const to = { x: 40.25, y: 0, z: 40.25 };
    expect(nav.findPath(from, to, 'human').status).toBe('budget');
    expect(nav.pending()).toBeGreaterThan(1);

    await workerDrain(nav);
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);

    const failedPosts = fake.tilePosts.filter((t) => t.tx === 3 && t.tz === 3);
    expect(failedPosts.length).toBe(2); // initial dispatch + exactly one retry
    expect(nav.stats().workerTileErrors).toBe(1);
    expect(nav.stats().workerError).toBeUndefined();
    expect(nav.stats().mode).toBe('worker');
    expect(nav.tileAt(56.25, 56.25)).toBeUndefined();

    // Surviving tiles published byte-identical and the route completes.
    expect(comparePublishedGrid(nav, source, 0, 2, 0, 2)).toBe(9);
    const warm = nav.findPath(from, to, 'human');
    expect(warm.status).toBe('complete');
    expect(warm.points.length).toBeGreaterThan(1);
    for (let i = 1; i < warm.points.length; i++)
      expect(walkSegment(zone, scene, warm.points[i - 1], warm.points[i], HUMAN_PROFILE)).toBe(true);
  } finally {
    nav?.dispose();
  }
});

test('worker termination with outstanding requests releases capacity and recovers', async () => {
  // generation: 'auto' -> liveness timeout releases capacity and recovers inline.
  {
    const zone = flatZone('LifeTermAuto', 64, 64);
    const scene = sceneOf(zone);
    const source = { zone, scene };
    const fake = new FakeWorker({ autoAck: true, autoTiles: false });
    let calls = 0;
    let nav: Nav | undefined;
    try {
      nav = createNav(source, {
        generation: 'auto',
        maxExpansions: 12000,
        maxTilesPerQuery: 64,
        maxBuildMsPerQuery: 0,
        workerLivenessMs: 1,
        workerFactory: () => (calls++ === 0 ? asWorker(fake) : undefined),
      });
      const from = { x: 24.25, y: 0, z: 24.25 };
      const to = { x: 40.25, y: 0, z: 40.25 };
      expect(nav.findPath(from, to, 'human').status).toBe('budget');
      nav.tick(8);
      await yieldMicrotasks(); // snapshot ack arrives; tile requests stay unanswered
      expect(fake.tilePosts.length).toBeGreaterThan(0);
      expect(nav.stats().inFlight).toBeGreaterThan(0);

      waitPastLiveness(3);
      nav.tick(0); // zero-budget tick still evaluates liveness
      expect(nav.stats().mode).toBe('inline');
      expect(nav.stats().inFlight).toBe(0);
      expect(nav.pending()).toBeGreaterThan(0);
      expect(fake.terminateCount).toBe(1);
      drain(nav);
      expect(nav.pending()).toBe(0);
      const res = nav.findPath(from, to, 'human');
      expect(res.status).toBe('complete');
      expect(res.points.length).toBeGreaterThan(1);
      for (let i = 1; i < res.points.length; i++)
        expect(walkSegment(zone, scene, res.points[i - 1], res.points[i], HUMAN_PROFILE)).toBe(true);
      expect(comparePublishedGrid(nav, source, 0, 2, 0, 2)).toBe(9);
    } finally {
      nav?.dispose();
    }
  }

  // generation: 'worker' -> liveness timeout exposes terminal unavailability.
  {
    const zone = flatZone('LifeTermWorker', 64, 64);
    const scene = sceneOf(zone);
    const source = { zone, scene };
    const fake = new FakeWorker({ autoAck: true, autoTiles: false });
    let calls = 0;
    let nav: Nav | undefined;
    try {
      nav = createNav(source, {
        generation: 'worker',
        maxExpansions: 12000,
        maxTilesPerQuery: 64,
        maxBuildMsPerQuery: 0,
        workerLivenessMs: 1,
        workerFactory: () => (calls++ === 0 ? asWorker(fake) : undefined),
      });
      const from = { x: 24.25, y: 0, z: 24.25 };
      const to = { x: 40.25, y: 0, z: 40.25 };
      expect(nav.findPath(from, to, 'human').status).toBe('budget');
      nav.tick(8);
      await yieldMicrotasks();
      expect(fake.tilePosts.length).toBeGreaterThan(0);
      expect(nav.stats().inFlight).toBeGreaterThan(0);

      waitPastLiveness(3);
      nav.tick(0);
      expect(nav.stats().mode).toBe('worker');
      expect(nav.stats().inFlight).toBe(0);
      expect(nav.pending()).toBe(0);
      expect(typeof nav.stats().workerError).toBe('string');
      expect(fake.terminateCount).toBe(1);
      expect(nav.findPath(from, to, 'human').status).toBe('unavailable');
      expect(nav.closestPoint(from, 'human')).toBeUndefined();
      expect(nav.pending()).toBe(0);
    } finally {
      nav?.dispose();
    }
  }
});

test('bounded retries recover when a replacement worker succeeds', async () => {
  const zone = flatZone('LifeRecovery', 64, 64);
  const oldScene = sceneOf(zone);
  const source = { zone, scene: oldScene };
  const first = new FakeWorker({ autoAck: false, autoTiles: false });
  const second = new FakeWorker({ autoAck: false, autoTiles: true });
  let factoryCalls = 0;
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
      workerLivenessMs: 10_000,
      workerRetries: 2,
      workerFactory: () => {
        const n = factoryCalls++;
        if (n === 0) return asWorker(first);
        if (n === 1) return asWorker(second);
        return undefined;
      },
    });
    nav.requestTilesAround(24.25, 24.25, 10, 1);
    const queued = nav.pending();
    expect(queued).toBe(5);
    nav.tick(8);
    expect(first.posted.filter((m) => m.type === 'snapshot').length).toBe(1);
    expect(first.tilePosts.length).toBe(5);
    expect(nav.stats().inFlight).toBe(5);

    // First worker fails asynchronously mid-generation with requests in flight.
    first.fireError('mid-generation-crash');
    expect(factoryCalls).toBe(2);
    expect(first.terminateCount).toBe(1);
    expect(second.terminated).toBe(false);
    expect(nav.stats().mode).toBe('worker');
    expect(nav.pending()).toBe(queued);
    expect(nav.stats().inFlight).toBe(0);

    // Replacement receives the snapshot; entries must NOT re-dispatch before ack.
    expect(second.posted.filter((m) => m.type === 'snapshot').length).toBe(1);
    expect(second.tilePosts.length).toBe(0);
    nav.tick(8);
    expect(second.tilePosts.length).toBe(0);
    expect(second.posted.filter((m) => m.type === 'snapshot').length).toBe(1);

    // Ack the replacement snapshot; entries re-dispatch only after it.
    second.deliver({
      type: 'snapshot-ack',
      revision: 0,
      triangles: 0,
      faces: 0,
      buildMs: 0,
      bvhBuildMs: 0,
    });
    nav.tick(8);
    expect(second.tilePosts.length).toBe(5);
    expect(second.posted[0].type).toBe('snapshot');

    await workerDrain(nav);
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    expect(nav.stats().mode).toBe('worker');
    expect(nav.stats().workerError).toBeUndefined();
    expect(nav.stats().workerTileErrors ?? 0).toBe(0);
    expect(comparePublishedGrid(nav, source, 0, 2, 0, 2)).toBe(5);

    const from = { x: 26.25, y: 0, z: 26.25 };
    const to = { x: 30.25, y: 0, z: 26.25 };
    const warm = nav.findPath(from, to, 'human');
    expect(warm.status).toBe('complete');
    expect(warm.points.length).toBeGreaterThan(1);
    for (let i = 1; i < warm.points.length; i++)
      expect(walkSegment(zone, oldScene, warm.points[i - 1], warm.points[i], HUMAN_PROFILE)).toBe(true);

    // Revision safety after recovery: stale old-revision result from the
    // terminated first worker publishes nothing; fresh revision publishes.
    const oldRef11 = buildNavTile({ zone, scene: oldScene }, 1, 1);
    addSolid(zone, 'wall-new', 20, 4, 20, 10, 4, 10); // x 15..25, z 15..25
    const newScene = sceneOf(zone);
    source.scene = newScene;
    const newRef11 = buildNavTile({ zone, scene: newScene }, 1, 1);
    expect(sameTileBytes(oldRef11, newRef11)).toBe(false);
    nav.invalidateGeometry({ minX: 15, minZ: 15, maxX: 25, maxZ: 25 });
    const rev1 = nav.revision;
    expect(rev1).toBe(1);
    nav.requestTilesAround(24.25, 24.25, 10, 1);
    expect(nav.pending()).toBeGreaterThan(0);
    second.holdTiles = true;
    nav.tick(8); // posts snapshot rev 1 + dispatches rev-1 tiles (held)
    const snapRevisions = second.posted
      .filter((m): m is Extract<WorkerInboundMessage, { type: 'snapshot' }> => m.type === 'snapshot')
      .map((m) => m.snapshot.revision);
    expect(snapRevisions).toEqual([0, 1]);
    expect(second.tilePosts.filter((t) => t.revision === rev1).length).toBeGreaterThan(0);

    // Late old-revision deliver from the first (terminated) worker.
    const tilesBeforeStale = nav.stats().tiles;
    first.deliver(tileResponseFrom(oldRef11, 0));
    expect(nav.tileAt(24.25, 24.25)).toBeUndefined();
    expect(nav.stats().tiles).toBe(tilesBeforeStale);
    expect(nav.pending()).toBeGreaterThan(0);

    // Release the current-revision results.
    second.flushTiles();
    await yieldMicrotasks();
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    const published = nav.tileAt(24.25, 24.25);
    expect(published).toBeDefined();
    expect(sameTileBytes(published!, newRef11)).toBe(true);
    expect(sameTileBytes(published!, oldRef11)).toBe(false);
  } finally {
    nav?.dispose();
  }
});

test('stale worker responses never publish', async () => {
  const zone = flatZone('LifeStaleResponse', 64, 64);
  addSolid(zone, 'wall-old', 22, 3, 22, 4, 3, 4); // tile (1,1)
  const oldScene = sceneOf(zone);
  const source = { zone, scene: oldScene };
  const oldRef = buildNavTile({ zone, scene: oldScene }, 1, 1);
  const fake = new FakeWorker({ autoAck: false, autoTiles: false });
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
      workerFactory: () => asWorker(fake),
    });
    nav.requestTilesAround(24.25, 24.25, 0.5, 1); // tile (1,1) only
    expect(nav.pending()).toBe(1);
    nav.tick(8);
    expect(fake.tilePosts.length).toBe(1);
    expect(fake.tilePosts[0]).toEqual({ tx: 1, tz: 1, revision: 0 });
    fake.deliver({
      type: 'snapshot-ack',
      revision: 0,
      triangles: 0,
      faces: 0,
      buildMs: 0,
      bvhBuildMs: 0,
    });
    expect(nav.stats().inFlight).toBe(1);

    // Geometry changes while the rev-0 request is outstanding.
    zone.entities = zone.entities.filter((e) => e.name !== 'wall-old');
    addSolid(zone, 'wall-new', 20, 4, 20, 10, 4, 10); // x 15..25, z 15..25
    const newScene = sceneOf(zone);
    source.scene = newScene;
    const newRef = buildNavTile({ zone, scene: newScene }, 1, 1);
    expect(sameTileBytes(oldRef, newRef)).toBe(false);
    nav.invalidateGeometry({ minX: 15, minZ: 15, maxX: 25, maxZ: 25 });
    expect(nav.revision).toBe(1);
    expect(nav.stats().tiles).toBe(0);

    // Stale rev-0 result carrying old-geometry bytes must not publish.
    fake.deliver(tileResponseFrom(oldRef, 0));
    expect(nav.stats().tiles).toBe(0);
    expect(nav.tileAt(24.25, 24.25)).toBeUndefined();
    expect(nav.pending()).toBe(1);

    // Current revision: tick posts the rev-1 snapshot + re-dispatches; the fake
    // computes the fresh result against the new snapshot.
    fake.autoTiles = true;
    nav.tick(8);
    expect(nav.stats().inFlight).toBe(1);
    await yieldMicrotasks();
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    expect(nav.stats().tiles).toBe(1);
    const published = nav.tileAt(24.25, 24.25);
    expect(published).toBeDefined();
    expect(sameTileBytes(published!, newRef)).toBe(true);
    expect(sameTileBytes(published!, oldRef)).toBe(false);
    expect(fake.tilePosts.length).toBe(2);
    expect(fake.tilePosts[1].revision).toBe(1);
  } finally {
    nav?.dispose();
  }
});

test('disposal during in-flight generation terminates cleanly', async () => {
  const zone = flatZone('LifeDispose', 64, 64);
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const fake = new FakeWorker({ autoAck: true, autoTiles: true, holdTiles: true });
  let nav: Nav | undefined;
  try {
    nav = createNav(source, {
      generation: 'worker',
      maxExpansions: 12000,
      maxTilesPerQuery: 64,
      maxBuildMsPerQuery: 0,
      workerFactory: () => asWorker(fake),
    });
    const from = { x: 24.25, y: 0, z: 24.25 };
    const to = { x: 40.25, y: 0, z: 40.25 };
    expect(nav.findPath(from, to, 'human').status).toBe('budget');
    nav.tick(8);
    await yieldMicrotasks(); // snapshot ack delivered; tile responses held in flight
    expect(fake.tilePosts.length).toBeGreaterThan(0);
    expect(nav.stats().inFlight).toBeGreaterThan(0);
    expect(nav.pending()).toBeGreaterThan(0);
    expect(fake.heldResponses.length).toBeGreaterThan(0);
    const tilesBefore = nav.stats().tiles;
    expect(tilesBefore).toBe(0);

    nav.dispose();
    expect(fake.terminateCount).toBe(1);
    expect(fake.terminated).toBe(true);
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);
    expect(nav.stats().tiles).toBe(tilesBefore);

    // Late deliveries after dispose publish nothing and do not requeue.
    const held = [...fake.heldResponses];
    for (const msg of held) fake.deliver(msg);
    fake.deliver({
      type: 'snapshot-ack',
      revision: 0,
      triangles: 0,
      faces: 0,
      buildMs: 0,
      bvhBuildMs: 0,
    });
    fake.deliver({ type: 'error', kind: 'tile', tx: 0, tz: 0, revision: 0, message: 'late' });
    expect(nav.stats().tiles).toBe(tilesBefore);
    expect(nav.tileAt(24.25, 24.25)).toBeUndefined();
    expect(nav.pending()).toBe(0);
    expect(nav.stats().inFlight).toBe(0);

    // Second dispose is safe and does not terminate again.
    expect(() => nav!.dispose()).not.toThrow();
    expect(fake.terminateCount).toBe(1);
    expect(nav.pending()).toBe(0);
  } finally {
    nav?.dispose();
  }
});

// ---------------------------------------------------------------------------
// Phase 3 correction regressions: time-limited queries, sliding burst budget
// and pooled worker idle release.
// ---------------------------------------------------------------------------

test('findPath timeLimitMs cuts a long constrained query and reports timeLimited', () => {
  const zone = flatZone('TimeLimitedQuery', 64, 64);
  // Sealed 6x6 room around (32, 32): the constrained long query exhausts its
  // expansions (or a wall-clock deadline) rather than reaching the goal.
  addSolid(zone, 'room-n', 32, 3, 29, 8, 3, 0.5);
  addSolid(zone, 'room-s', 32, 3, 35, 8, 3, 0.5);
  addSolid(zone, 'room-w', 28.5, 3, 32, 0.5, 3, 8);
  addSolid(zone, 'room-e', 35.5, 3, 32, 0.5, 3, 8);
  const source = { zone, scene: sceneOf(zone) };
  const nav = createNav(source, {
    maxExpansions: 12000,
    maxTilesPerQuery: 64,
    tileRadius: 64,
    maxBuildMsPerQuery: 0,
  });
  try {
    nav.requestTilesAround(32, 32, 64, 0);
    drain(nav);
    expect(nav.pending()).toBe(0);
    const from = { x: 10.25, y: 0, z: 32.25 };
    const to = { x: 32, y: 0, z: 32 };

    // A 2 ms wall-clock slice stops the long constrained search with 'budget'
    // and marks it timeLimited, finishing within a bounded wall time.
    let t0 = performance.now();
    const limited = nav.findPath(from, to, 'human', { timeLimitMs: 2 });
    const limitedMs = performance.now() - t0;
    expect(limited.status).toBe('budget');
    expect(limited.timeLimited).toBe(true);

    // A zero time limit is an immediate deadline cut.
    t0 = performance.now();
    const zero = nav.findPath(from, to, 'human', { timeLimitMs: 0 });
    const zeroMs = performance.now() - t0;
    expect(zero.status).toBe('budget');
    expect(zero.timeLimited).toBe(true);
    expect(zero.expansions).toBe(0);

    // Unrestricted, the same query exhausts the expansion cap: budget WITHOUT
    // timeLimited (no deadline was cut).
    t0 = performance.now();
    const unrestricted = nav.findPath(from, to, 'human');
    const unrestrictedMs = performance.now() - t0;
    expect(unrestricted.status).toBe('budget');
    expect(Boolean(unrestricted.timeLimited)).toBe(false);
    expect(unrestricted.expansions).toBeGreaterThan(0);

    // A normal fast query completes and is not time-limited.
    t0 = performance.now();
    const fast = nav.findPath({ x: 10.25, y: 0, z: 32.25 }, { x: 14.25, y: 0, z: 32.25 }, 'human', {
      timeLimitMs: 50,
    });
    const fastMs = performance.now() - t0;
    expect(fast.status).toBe('complete');
    expect(Boolean(fast.timeLimited)).toBe(false);
    expect(fastMs).toBeLessThan(20);

    // Generous wall-clock bounds: the deadline honored, not just reported.
    expect(limitedMs).toBeGreaterThanOrEqual(1);
    expect(limitedMs).toBeLessThan(30);
    expect(zeroMs).toBeLessThan(10);
    console.log(
      `[navigation] timeLimit: limited(status=${limited.status},timeLimited=${String(limited.timeLimited)},exp=${limited.expansions},ms=${limitedMs.toFixed(2)}) ` +
        `zero(status=${zero.status},timeLimited=${String(zero.timeLimited)},exp=${zero.expansions},ms=${zeroMs.toFixed(2)}) ` +
        `unrestricted(status=${unrestricted.status},timeLimited=${String(unrestricted.timeLimited)},exp=${unrestricted.expansions},ms=${unrestrictedMs.toFixed(2)}) ` +
        `fast(status=${fast.status},timeLimited=${String(fast.timeLimited)},ms=${fastMs.toFixed(2)})`,
    );
  } finally {
    nav.dispose();
  }
});

test('navigation budget slides on reconciled actual time with a burst ceiling', () => {
  const saved = {
    window: process.env.INK_NAV_BUDGET_WINDOW_MS,
    per: process.env.INK_NAV_BUDGET_PER_WINDOW_MS,
    debt: process.env.INK_NAV_BUDGET_DEBT_MS,
  };
  process.env.INK_NAV_BUDGET_WINDOW_MS = '50';
  process.env.INK_NAV_BUDGET_PER_WINDOW_MS = '12';
  process.env.INK_NAV_BUDGET_DEBT_MS = '24';
  resetNavigationBudget();
  try {
    expect(navigationBudgetWindowMs()).toBe(50);
    expect(navigationBudgetPerWindowMs()).toBe(12);
    expect(navigationBudgetDebtMs()).toBe(24);

    // Burst ceiling = per-window 12 + debt 24 = 36 ms.
    expect(claimNavigationBudget(12)).toBe(12);
    expect(claimNavigationBudget(24)).toBe(24);
    expect(claimNavigationBudget(1)).toBe(0);
    let stats = navigationBudgetStats();
    expect(stats.windowMs).toBe(50);
    expect(stats.budgetMs).toBe(12);
    expect(stats.burstMs).toBe(36);
    expect(stats.usedMs).toBeCloseTo(36, 9);
    expect(stats.remainingMs).toBeCloseTo(0, 9);

    // Reconciled actual overrun consumes the burst: reserve 12, spend 30 ->
    // used 30 (12 reserved + 18 overrun), remaining 6.
    resetNavigationBudget();
    expect(claimNavigationBudget(12)).toBe(12);
    reconcileNavigationBudget(12, 30);
    stats = navigationBudgetStats();
    expect(stats.usedMs).toBeCloseTo(30, 9);
    expect(stats.remainingMs).toBeCloseTo(6, 9);
    expect(stats.totalActualMs).toBeCloseTo(30, 9);
    expect(stats.totalGrantedMs).toBe(12);
    expect(stats.burstMs).toBe(36);
    expect(stats.budgetMs).toBe(12);
    expect(stats.windowMs).toBe(50);

    // The remaining 6 ms of burst headroom is claimable exactly, then exhausted.
    expect(claimNavigationBudget(5)).toBe(5);
    expect(claimNavigationBudget(5)).toBe(1);
    expect(claimNavigationBudget(1)).toBe(0);
    stats = navigationBudgetStats();
    expect(stats.usedMs).toBeCloseTo(36, 9);
    expect(stats.remainingMs).toBe(0);
    console.log(
      `[navigation] budget: windowMs=${stats.windowMs} budgetMs=${stats.budgetMs} debtMs=${navigationBudgetDebtMs()} ` +
        `burstMs=${stats.burstMs} usedMs=${stats.usedMs.toFixed(2)} remainingMs=${stats.remainingMs.toFixed(2)} ` +
        `totalActualMs=${stats.totalActualMs.toFixed(2)} totalGrantedMs=${stats.totalGrantedMs.toFixed(2)} windows=${stats.windows}`,
    );

    // Sliding window: once the reconciled charges age out (> 50 ms real time),
    // the budget is available again.
    const waitUntil = performance.now() + 70;
    while (performance.now() < waitUntil) {
      // spin the real clock past one window
    }
    expect(claimNavigationBudget(12)).toBe(12);
    const after = navigationBudgetStats();
    console.log(
      `[navigation] budget-slide: after 70ms wall claim(12)=12 usedMs=${after.usedMs.toFixed(2)} remainingMs=${after.remainingMs.toFixed(2)}`,
    );
  } finally {
    resetNavigationBudget();
    if (saved.window === undefined) delete process.env.INK_NAV_BUDGET_WINDOW_MS;
    else process.env.INK_NAV_BUDGET_WINDOW_MS = saved.window;
    if (saved.per === undefined) delete process.env.INK_NAV_BUDGET_PER_WINDOW_MS;
    else process.env.INK_NAV_BUDGET_PER_WINDOW_MS = saved.per;
    if (saved.debt === undefined) delete process.env.INK_NAV_BUDGET_DEBT_MS;
    else process.env.INK_NAV_BUDGET_DEBT_MS = saved.debt;
  }
});

test('idle worker-mode Navs release pooled workers and lazily re-acquire them', async () => {
  const prevCap = process.env.INK_NAV_WORKER_CAP;
  process.env.INK_NAV_WORKER_CAP = '1';
  shutdownNavigationWorkerPool();
  const zone = flatZone('WorkerIdleRelease', 64, 64);
  const scene = sceneOf(zone);
  const source = { zone, scene };
  const opts = {
    generation: 'worker' as const,
    maxExpansions: 12000,
    maxTilesPerQuery: 64,
    maxBuildMsPerQuery: 0,
    workerIdleReleaseMs: 40,
    workerFactory: () => acquirePooledNavigationWorker(),
  };
  const from = { x: 4.25, y: 0, z: 4.25 };
  const to = { x: 24.25, y: 0, z: 4.25 };
  const navA = createNav(source, opts);
  let navB: Nav | undefined;
  try {
    expect(navA.stats().mode).toBe('worker');
    // A leases the only pooled worker and beats a cold query to completion.
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 0, created: 1, cap: 1 });
    expect(navA.findPath(from, to, 'human').status).toBe('budget');
    await workerDrain(navA);
    const warmA = navA.findPath(from, to, 'human');
    expect(warmA.status).toBe('complete');
    // Warm queries may queue trailing tiles; drain them so A is truly idle.
    await workerDrain(navA);
    expect(navA.pending()).toBe(0);
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 0, created: 1 });

    // Idle beyond workerIdleReleaseMs: tick() releases the lease back to the pool
    // while the Nav's mode stays 'worker'.
    await new Promise<void>((r) => setTimeout(r, 90));
    navA.tick(8);
    const afterIdle = navigationWorkerPoolStats();
    expect(navA.stats().mode).toBe('worker');
    expect(afterIdle).toMatchObject({ live: 1, idle: 1, created: 1 });

    // Nav B leases the same pooled worker (no new worker created) and completes
    // the identical query with identical points.
    navB = createNav(source, opts);
    expect(navB.stats().mode).toBe('worker');
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 0, created: 1 });
    expect(navB.findPath(from, to, 'human').status).toBe('budget');
    await workerDrain(navB);
    const warmB = navB.findPath(from, to, 'human');
    expect(warmB.status).toBe('complete');
    await workerDrain(navB);
    expect(warmB.points).toEqual(warmA.points);
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 0, created: 1 });
    navB.dispose();
    navB = undefined;
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 1, created: 1 });

    // Nav A lazily re-acquires the pooled worker on new work (created stays 1)
    // and completes the original route byte-identically.
    navA.requestTilesAround(50, 50, 6, 0);
    expect(navA.pending()).toBeGreaterThan(0);
    navA.tick(8);
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 0, created: 1 });
    await workerDrain(navA);
    const second = navA.findPath({ x: 46.25, y: 0, z: 46.25 }, { x: 54.25, y: 0, z: 46.25 }, 'human');
    expect(second.status).toBe('complete');
    await workerDrain(navA);
    const again = navA.findPath(from, to, 'human');
    expect(again.status).toBe('complete');
    expect(again.points).toEqual(warmA.points);
    expect(navA.stats().mode).toBe('worker');
    expect(navigationWorkerPoolStats()).toMatchObject({ live: 1, idle: 0, created: 1 });
    console.log(
      `[navigation] worker-idle-release: afterIdle=${JSON.stringify(afterIdle)} afterReacquire=${JSON.stringify(navigationWorkerPoolStats())} ` +
        `mode=${navA.stats().mode} warmPts=${warmA.points.length} secondPts=${second.points.length} identical=true`,
    );
  } finally {
    navB?.dispose();
    navA.dispose();
    shutdownNavigationWorkerPool();
    if (prevCap === undefined) delete process.env.INK_NAV_WORKER_CAP;
    else process.env.INK_NAV_WORKER_CAP = prevCap;
  }
});
