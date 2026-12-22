import { test, expect } from 'bun:test';
import { BackSide, FrontSide } from 'three';
import { entity, instantiate, SceneData } from '../src/engine/scene';
import { surfaces, support, clearSight, settle } from '../src/engine/surfaces';
import { advance, detour } from '../src/engine/movement';
import { encode, decode, makeZone, makeDimension } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import { stone } from '../src/render/stone';
const library = {
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
};
function box(x: number, y: number, z: number, width: number, height: number, depth: number, pitch = 0) {
  return { ...entity('kit', { x, y, z, pitch }), solid: { width, height, depth, color: '#998877' } };
}
test('multi-storey kit, walls, ceiling, ramp, sight, detour and fall', async () => {
  const zone = makeZone('Hall', library);
  zone.terrain = new Terrain({ ...defaults, empty: true });
  zone.entities.push(
    box(64, 0, 64, 32, 0.2, 32),
    box(64, 4, 64, 8, 0.2, 8),
    box(66, 3, 64, 0.2, 3, 4),
    box(58, 2, 64, 3, 0.2, Math.sqrt(80), (-Math.atan(0.5) * 180) / Math.PI),
  );
  const z = await decode(encode(zone)),
    s = new SceneData(z.entities),
    p = { x: 64, y: 0, z: 64 };
  expect(z.terrain.heights.length).toBe(0);
  expect(support(z, s, p)).toBeCloseTo(0);
  expect(support(z, s, { ...p, y: 4 })).toBeCloseTo(4);
  expect(advance(z, s, p, 4, 0).x).toBeLessThan(66);
  expect(advance(z, s, { ...p, y: 4 }, 3, 0).y).toBeCloseTo(4);
  expect(clearSight(s, p, { ...p, y: 5 }, 1)).toBe(false);
  expect(settle(z, s, { ...p, y: 2 }, 0.1).y).toBeCloseTo(1.1);
  expect(advance(z, s, { x: 58, y: 0, z: 60 }, 0, 7.9).y).toBeCloseTo(3.95, 1);
  expect(detour(z, s, p, { ...p, x: 68 }).at(-1)?.x).toBeGreaterThan(66);
});

test('authored presets preserve markers and optional terrain', async () => {
  for (const kind of ['interior', 'exterior'] as const) {
    const z = makeDimension('Annex', library, kind);
    z.transitions.return = { zone: 'mill', spawn: 'gate' };
    const saved = await decode(encode(z));
    expect(saved.dimension).toBe(kind);
    expect(saved.transitions.return.spawn).toBe('gate');
    expect(!!saved.terrain.sample(32, 32)).toBe(kind === 'exterior');
    expect(support(saved, new SceneData(saved.entities), saved.spawns.start)).toBeDefined();
  }
});
test('seeded dungeon joins and rising branches survive publication', async () => {
  const zone = makeDimension('Briar', library, 'dungeon');
  const d = zone.entities[1].dungeon!;
  const a = zone.spawns.start,
    b = { x: 48, y: 4, z: 32 };
  d.sections = [
    d.sections[0],
    { ...d.sections[0], width: 5, a, b },
    { ...d.sections[0], width: 5, a: b, b: { ...b, z: 48 } },
  ];
  const z = await decode(encode(zone)),
    s = new SceneData(z.entities);
  expect(z.entities[1].dungeon).toEqual(d);
  const turn = advance(z, s, a, 16, 0);
  expect(turn.x).toBeCloseTo(48);
  expect(turn.y).toBeCloseTo(4);
  expect(advance(z, s, turn, 0, 16).z).toBeCloseTo(48);
  expect(advance(z, s, a, -10, 0).x).toBeGreaterThan(26);
  expect(support(zone, new SceneData(zone.entities), a)).toBeCloseTo(0);
});

test('prefab stair kit leads to overlapping upper landing', async () => {
  const zone = makeDimension('Guildhall', library, 'interior');
  zone.entities.push(
    ...instantiate(zone.prefabs.structure_stairs, { x: 32, z: 32 }, 'structure_stairs'),
    ...instantiate(zone.prefabs.structure_floor, { x: 32, z: 42, y: 4 }, 'structure_floor'),
  );
  const restored = await decode(encode(zone)),
    s = new SceneData(restored.entities);
  const top = advance(restored, s, { x: 32, y: 0, z: 31 }, 0, 11);
  expect(top.z).toBeCloseTo(42);
  expect(top.y).toBeCloseTo(4);
  expect(support(restored, s, { x: 32, y: 0, z: 42 })).toBeCloseTo(0);
});

test('dungeon interior and skinned materials cull opposite faces and interior raycast passes near wall', () => {
  const zone = makeDimension('Crypt', library, 'dungeon');
  const d = zone.entities[1].dungeon!;
  const interior = stone(d, 'interior');
  const skinned = stone(d, 'skinned');
  expect(interior.side).toBe(FrontSide);
  expect(skinned.side).toBe(BackSide);
  expect(interior.customProgramCacheKey()).not.toBe(skinned.customProgramCacheKey());
  interior.dispose();
  skinned.dispose();

  // Single centered chamber so ray from outside clearly hits near wall first without culling,
  // and passes through it to hit the far interior wall with backface culling enabled.
  d.sections = [{ a: { x: 32, y: 0, z: 32 }, b: { x: 32, y: 0, z: 32 }, width: 10, height: 6, color: '#59647a' }];
  const s = new SceneData(zone.entities);
  const origin = { x: 32, y: 2, z: 0 };
  const dir = { x: 0, y: 0, z: 1 };
  const rawHit = surfaces(s).hit(origin, dir, Infinity, -2, false);
  const culledHit = surfaces(s).hit(origin, dir, Infinity, -2, true);
  expect(rawHit).toBeDefined();
  expect(culledHit).toBeDefined();
  expect(rawHit!.z).toBeLessThan(32);
  expect(culledHit!.z).toBeGreaterThan(32);
});
