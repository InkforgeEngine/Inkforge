import { test, expect } from 'bun:test';
import { entity, SceneData, type Entity } from '../src/engine/scene';
import { makeDimension, makeZone, type Zone } from '../src/engine/world';
import { HOLE, Terrain, defaults, type Point } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { support } from '../src/engine/surfaces';
import { advance, walk } from '../src/engine/movement';
import { CRITTER_PROFILE, HUMAN_PROFILE, LARGE_PROFILE } from '../src/engine/navigation/profiles';
import type { MovementProfile } from '../src/engine/navigation/types';
import { buildNavTile } from '../src/engine/navigation/geometry';
import { createNav, Nav } from '../src/engine/navigation/query';
import {
  columnAt,
  spanCeiling,
  spanClearanceM,
  spanCount,
  spanFloor,
  spanSlopeDeg,
  tileBytes,
  type NavTile,
} from '../src/engine/navigation/tile';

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
  expect(nav.findPath(from, to, 'critter').status).toBe('complete');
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
  const res = nav.findPath(from, to, 'human');
  expect(res.status).toBe('complete');
  expect(res.points.length).toBeGreaterThan(1);
  nav.dispose();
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
  const res = nav.findPath(from, goal, 'human');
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
  const deck = nav.findPath({ x: 25.25, y: 8, z: 32.25 }, { x: 38.75, y: 8, z: 32.25 }, 'human');
  expect(deck.status).toBe('complete');
  expect(deck.points.length).toBeGreaterThan(0);
  for (const p of deck.points) expect(p.y).toBeGreaterThanOrEqual(7.5);

  // Across the ravine bottom at y = -9: must not climb onto the bridge.
  const bottom = nav.findPath({ x: 26.25, y: -9, z: 32.25 }, { x: 37.75, y: -9, z: 32.25 }, 'human');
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
  expect(nav.findPath(from, goal, 'human').status).toBe('complete');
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
  const res = nav.findPath({ x: 20.25, y: 0, z: 32.25 }, { x: 44.25, y: 3, z: 32.25 }, 'human');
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
  const res = nav.findPath({ x: 10.25, y: 0, z: 32.25 }, { x: 54.25, y: 0, z: 32.25 }, 'human');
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
