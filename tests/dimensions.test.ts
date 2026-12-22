import { test, expect } from 'bun:test';
import { BackSide, FrontSide, Vector3 } from 'three';
import { entity, instantiate, SceneData } from '../src/engine/scene';
import { surfaces, support, clearSight, settle } from '../src/engine/surfaces';
import { advance, detour } from '../src/engine/movement';
import { encode, decode, makeZone, makeDimension } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import {
  addConnectedSection,
  addTunnel,
  carve,
  generateDungeon,
  removeSection,
  removeTunnel,
  routeTunnel,
  sectionLocalHit,
  tunnelLocalHit,
} from '../src/engine/dungeon';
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

test('section-based dungeon generation, sloped move, resize, loop tunnels, cut, delete and persistence', async () => {
  const zone = makeDimension('Briar', library, 'dungeon');
  const d0 = generateDungeon(80, {
    seed: 77,
    sections: 5,
    minSize: 6,
    maxSize: 10,
    minHeight: 4,
    maxHeight: 6,
    tunnelWidth: 4,
    tunnelHeight: 4,
    connectivity: 0.4,
    rise: 0.18,
    roughness: 0.5,
  });
  expect(d0.sections.length).toBe(5);
  expect(d0.tunnels.length).toBeGreaterThanOrEqual(4);
  carve(d0).dispose();

  // Manual deterministic 2-section dungeon with sloped connecting tunnel.
  const base = {
    ...d0,
    sections: [
      {
        id: 'sec_a',
        name: 'Lower',
        position: { x: 32, y: 0, z: 32 },
        width: 8,
        length: 8,
        height: 5,
        yaw: 0,
        color: '#59647a',
        seed: 1,
      },
    ],
    tunnels: [],
  };
  const added = addConnectedSection(base, 'sec_a', {
    width: 8,
    length: 8,
    height: 5,
    tunnelWidth: 5,
    tunnelHeight: 4,
  });
  // Reposition second section to (+18, +4, 0) and resize without losing connection.
  const moved = {
    ...added.dungeon,
    sections: added.dungeon.sections.map((sec) =>
      sec.id === added.sectionId
        ? { ...sec, position: { x: 50, y: 4, z: 32 }, width: 10, length: 9, height: 6 }
        : sec,
    ),
  };
  zone.entities[1].dungeon = moved;
  const saved = await decode(encode(zone));
  expect(saved.entities[1].dungeon).toEqual(moved);

  const s = new SceneData(saved.entities);
  const start = { x: 32, y: 0, z: 32 };
  expect(support(saved, s, start)).toBeCloseTo(0);
  // Walk up the sloped tunnel to the raised section.
  const climbed = advance(saved, s, start, 18, 0);
  expect(climbed.x).toBeCloseTo(50, 0);
  expect(climbed.y).toBeCloseTo(4, 0);

  // Add a third section right between two sections to test mind-map curved detour routing.
  const withMiddle = {
    ...moved,
    sections: [
      ...moved.sections,
      {
        id: 'sec_c',
        name: 'Center',
        position: { x: 41, y: 0, z: 32 },
        width: 6,
        length: 6,
        height: 6,
        yaw: 0,
        color: '#59647a',
        seed: 3,
      },
      {
        id: 'sec_d',
        name: 'Far',
        position: { x: 56, y: 0, z: 32 },
        width: 8,
        length: 8,
        height: 5,
        yaw: 0,
        color: '#59647a',
        seed: 4,
      },
    ],
    tunnels: [],
  };
  const loop = addTunnel(withMiddle, 'sec_a', 'sec_d', { width: 4, height: 4 });
  const routed = routeTunnel(loop.dungeon.tunnels[0], loop.dungeon.sections);
  // Curved detour creates intermediate waypoints that swing around the blocking middle section.
  expect(routed.length).toBeGreaterThan(2);
  expect(routed.some((p) => Math.abs(p.z - 32) > 4)).toBe(true);
  carve(loop.dungeon).dispose();

  // Picking hits both sections and tunnels.
  const secHit = sectionLocalHit(new Vector3(32, 2, 10), new Vector3(0, 0, 1), loop.dungeon.sections[0]);
  expect(secHit).toBeDefined();
  const tunHit = tunnelLocalHit(
    new Vector3(routed[1].x, 2, routed[1].z - 10),
    new Vector3(0, 0, 1),
    loop.dungeon.tunnels[0],
    loop.dungeon.sections,
  );
  expect(tunHit).toBeDefined();

  // Cut tunnel preserves both sections.
  const cut = removeTunnel(loop.dungeon, loop.tunnelId);
  expect(cut.tunnels.length).toBe(0);
  expect(cut.sections.length).toBe(loop.dungeon.sections.length);

  // Delete section removes only that section and its attached tunnels.
  const third = addConnectedSection(added.dungeon, 'sec_a', {
    width: 6,
    length: 6,
    height: 4,
    tunnelWidth: 3,
    tunnelHeight: 4,
  });
  const pruned = removeSection(third.dungeon, added.sectionId);
  expect(pruned.sections.length).toBe(2);
  expect(pruned.tunnels.length).toBe(1);
  expect(pruned.tunnels[0].id).toBe(third.tunnelId);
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
  d.sections = [
    {
      id: 'sec_1',
      name: 'Hall',
      position: { x: 32, y: 0, z: 32 },
      width: 10,
      length: 10,
      height: 6,
      yaw: 0,
      color: '#59647a',
    },
  ];
  d.tunnels = [];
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

test('overlapping sections at different heights merge via CSG union into a multi-level space', () => {
  const zone = makeDimension('MultiLevel', library, 'dungeon');
  const d = zone.entities[1].dungeon!;
  d.sections = [
    {
      id: 'low',
      name: 'Lower Hall',
      position: { x: 32, y: 0, z: 32 },
      width: 10,
      length: 10,
      height: 6,
      yaw: 0,
      color: '#59647a',
      roughness: 0.2,
      seed: 1,
    },
    {
      id: 'high',
      name: 'Upper Mezzanine',
      position: { x: 37, y: 3, z: 32 },
      width: 10,
      length: 10,
      height: 6,
      yaw: 0,
      color: '#59647a',
      roughness: 0.2,
      seed: 2,
    },
  ];
  d.tunnels = [];
  const mesh = carve(d);
  expect(mesh.attributes.position.count).toBeGreaterThan(0);
  mesh.dispose();
  const s = new SceneData(zone.entities);
  expect(support(zone, s, { x: 30, y: 0, z: 32 })).toBeCloseTo(0);
  expect(support(zone, s, { x: 39, y: 3, z: 32 })).toBeCloseTo(3);
  expect(clearSight(s, { x: 30, y: 4, z: 32 }, { x: 39, y: 4, z: 32 }, 0)).toBe(true);
});
