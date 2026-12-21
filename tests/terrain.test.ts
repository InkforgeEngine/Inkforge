import { expect, test } from 'bun:test';
import { Terrain, defaults, Stroke } from '../src/engine/terrain';
import { settings, generate } from '../src/engine/generator';
import { readMaterials, rectangle } from '../src/engine/materials';
test('diagonals agree with heights and rays, including outside entry', () => {
  const t = new Terrain({ ...defaults, width: 1, depth: 1 });
  t.heights.set([0, 0, 0, 8]);
  expect(t.sample(0.25, 0.25)?.y).toBe(0);
  expect(t.sample(0.75, 0.75)?.y).toBe(4);
  expect(t.sample(1, 1)?.y).toBe(8);
  expect(t.raycast({ x: -1, y: 2, z: 0.5 }, { x: 1, y: 0, z: 0 })?.x).toBeCloseTo(0.75);
  t.grid.diagonal = 'backward';
  expect(t.sample(0.25, 0.25)?.y).toBe(2);
  expect(t.raycast({ x: 0.25, y: 20, z: 0.25 }, { x: 0, y: -1, z: 0 })?.y).toBeCloseTo(2);
});
test('one sample at chunk intersection invalidates four meshes, stroke replays', () => {
  const t = new Terrain({ ...defaults });
  const b = new Stroke(t, {
    tool: 'Raise',
    radius: 0.6,
    strength: 1,
    falloff: 1,
    material: 1,
    target: 0,
  });
  b.move({ x: 64, y: 0, z: 64 });
  expect(t.dirty.size).toBe(4);
  expect(t.sample(64, 64)?.y).toBe(1);
  b.revert();
  expect(t.sample(64, 64)?.y).toBe(0);
  b.apply();
  expect(t.sample(64, 64)?.y).toBe(1);
});
test('seeded, editable, finite generation', () => {
  const a = generate(defaults, settings),
    b = generate(defaults, settings);
  expect(a.heights).toEqual(b.heights);
  expect(a.materials).toEqual(b.materials);
  expect(a.sample(-0.1, 5)).toBeUndefined();
});
test('LunarRay block, overlay, visual and custom regions', () => {
  const [m, n, o] = readMaterials(`
atlases:
  many:
    texture: large.png
    padding: 1
    regions: {a: {rect: [10, 20, 64, 128]}}
materials:
  - id: plank
    textures: {top: 'b.png#1,2@2x3', sides: {atlas: many, region: a}}
  - id: light
    visual: {texture: buttons.png, atlasCols: 2, atlasRows: 4, tile: [0, 3], activeTile: [1, 3]}
  - id: ore
    overlay: {all: 'ore.png#0,1@2x3'}`);
  expect(rectangle(m.faces.top!, 512, 768)).toEqual([256, 512, 256, 256]);
  expect(rectangle(n.faces.all!, 512, 1024, true)).toEqual([256, 768, 256, 256]);
  expect(rectangle(m.faces.sides!, 512, 768)).toEqual([11, 21, 62, 126]);
  expect(rectangle(o.faces.all!, 512, 768)).toEqual([0, 256, 256, 256]);
  expect(o.role).toBe('resource');
  expect(() => rectangle({ ...n.faces.all!, tile: [2, 3] }, 512, 1024)).toThrow();
});
