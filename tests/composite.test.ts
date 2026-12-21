import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeshStandardMaterial } from 'three';
import {
  allowsBlend,
  canApplyEffect,
  canHostCover,
  canHostResource,
  compositeKey,
  faceRegion,
  parseCompositeSpec,
  readMaterials,
  rectangle,
  resolveFeather,
  type CompositeSpec,
} from '../src/engine/materials';
import { generate, settings } from '../src/engine/generator';
import { Stroke, Terrain, defaults } from '../src/engine/terrain';
import { decode, encode, makeZone } from '../src/engine/world';
import { composeRgba, type RgbaImage } from '../src/render/composite';
import { chunkMesh, disposeMeshes, Yam } from '../src/render/mesh';

function solid(w: number, h: number, r: number, g: number, b: number, a = 255): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width: w, height: h, data };
}

function pixel(img: RgbaImage, x: number, y: number) {
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
}

const lunarRayLibrary = () =>
  readMaterials(`
materials:
  - id: dirt
    name: Dirt
    canHostCover: true
    canContainResource: true
    feather: short
    biomeBlend: true
    textures: { all: 'earth.png#0,0@2x2' }
  - id: stone
    name: Stone
    canHostCover: true
    canContainResource: true
    feather: short
    biomeBlend: false
    textures: { all: 'earth.png#0,1@2x2' }
  - id: sand
    name: Sand
    canHostCover: true
    canContainResource: false
    feather: medium
    biomeBlend: true
    textures: { all: 'arid.png#0,0@2x2' }
  - id: iron
    name: Iron Vein
    dropItem: iron_ore
    allowedBlocks: [stone]
    overlay: { all: 'ore.png#0,1@2x3' }
  - id: copper
    name: Copper Vein
    dropItem: copper_ore
    allowedBlocks: [stone]
    overlay: { all: 'ore.png#1,0@2x3' }
  - id: branches
    name: Branches
    dropItem: stick
    allowedBlocks: [wood, leaves]
  - id: grass
    name: Grass Cover
    feather: medium
    biomeBlend: true
    overlay: { top: 'meadow.png#0,0@2x2', sides: 'cover-sides.png#0,0@2x3' }
  - id: snow
    name: Snow Cover
    feather: medium
    biomeBlend: true
    overlay: { top: 'wilds.png#0,0@2x2', sides: 'cover-sides.png#0,2@2x3' }
  - id: wet
    name: Wet Surface
    darkenFactor: 0.72
  - id: crack
    name: Cracked Surface
    overlay: { all: 'crack.png', spriteFrame: 2, frameHeight: 32 }
`);

test('same transparent ore overlay composites cleanly over stone and dirt with no black background', () => {
  const stoneImg = solid(4, 4, 120, 120, 130, 255);
  const dirtImg = solid(4, 4, 140, 95, 55, 255);
  // Transparent ore tile: only pixel (1,1) is opaque orange ore; all other pixels are transparent.
  const oreImg = solid(4, 4, 0, 0, 0, 0);
  const o = (1 * 4 + 1) * 4;
  oreImg.data[o] = 220;
  oreImg.data[o + 1] = 120;
  oreImg.data[o + 2] = 40;
  oreImg.data[o + 3] = 255;

  const overStone = composeRgba(
    [
      { role: 'base', image: stoneImg, opacity: 'opaque' },
      { role: 'resource', image: oreImg },
    ],
    4,
    4,
    'color',
  );
  const overDirt = composeRgba(
    [
      { role: 'base', image: dirtImg, opacity: 'opaque' },
      { role: 'resource', image: oreImg },
    ],
    4,
    4,
    'color',
  );

  // Transparent pixel reveals stone vs. dirt (never black 0,0,0!).
  expect(pixel(overStone, 0, 0)).toEqual([120, 120, 130, 255]);
  expect(pixel(overDirt, 0, 0)).toEqual([140, 95, 55, 255]);
  // Opaque ore pixel appears on both bases identically.
  expect(pixel(overStone, 1, 1)).toEqual([220, 120, 40, 255]);
  expect(pixel(overDirt, 1, 1)).toEqual([220, 120, 40, 255]);

  // Wet darkenFactor applies cleanly over base + resource, and non-color channels use mask alpha.
  const darkened = composeRgba(
    [
      { role: 'base', image: stoneImg, opacity: 'opaque' },
      { role: 'resource', image: oreImg },
      { role: 'effect', darkenFactor: 0.5 },
    ],
    4,
    4,
    'color',
  );
  expect(pixel(darkened, 0, 0)).toEqual([60, 60, 65, 255]);
  expect(pixel(darkened, 1, 1)).toEqual([110, 60, 20, 255]);

  const oreNormal = solid(4, 4, 200, 100, 240, 255);
  const normalComp = composeRgba(
    [
      { role: 'base' },
      { role: 'resource', image: oreNormal, mask: oreImg },
    ],
    4,
    4,
    'normal',
  );
  expect(pixel(normalComp, 0, 0)).toEqual([128, 128, 255, 255]);
  expect(pixel(normalComp, 1, 1)).toEqual([200, 100, 240, 255]);
});

test('LunarRay YAML role inference, spriteFrame slicing, host rules, and feather/blend semantics', () => {
  const surfaces = lunarRayLibrary();
  const byId = (id: string) => surfaces.find((s) => s.id === id)!;

  expect(byId('dirt').role).toBe('base');
  expect(byId('iron').role).toBe('resource');
  expect(byId('branches').role).toBe('resource');
  expect(byId('branches').faces).toEqual({});
  expect(byId('grass').role).toBe('cover');
  expect(byId('snow').role).toBe('cover');
  expect(byId('wet').role).toBe('effect');
  expect(byId('wet').darkenFactor).toBe(0.72);
  expect(byId('crack').role).toBe('effect');

  expect(rectangle(byId('crack').faces.all!, 32, 320)).toEqual([0, 64, 32, 32]);
  // Covers declare top + sides only; bottom must not fall back to top.
  expect(faceRegion(byId('grass'), 'top')).toBeDefined();
  expect(faceRegion(byId('grass'), 'sides')).toBeDefined();
  expect(faceRegion(byId('grass'), 'bottom')).toBeUndefined();

  // Host rules
  expect(canHostResource(byId('stone'), byId('iron'))).toBe(true);
  expect(canHostResource(byId('dirt'), byId('iron'))).toBe(false);
  expect(canHostResource(byId('sand'), byId('iron'))).toBe(false);
  expect(canHostCover(byId('dirt'), byId('grass'))).toBe(true);
  expect(canApplyEffect(byId('stone'), byId('wet'))).toBe(true);
  expect(canApplyEffect(byId('iron'), byId('wet'))).toBe(false);

  // Blending rules: exposed resource veins stay crisp.
  expect(resolveFeather(byId('dirt'), undefined, byId('grass'))).toBe('medium');
  expect(allowsBlend(byId('dirt'), undefined, byId('grass'))).toBe(true);
  expect(resolveFeather(byId('stone'), byId('iron'))).toBe('none');
  expect(allowsBlend(byId('stone'), byId('iron'))).toBe(false);

  // Compound brush parsing
  const compound = parseCompositeSpec('stone+iron+wet', surfaces);
  expect(compound.base.id).toBe('stone');
  expect(compound.resource?.id).toBe('iron');
  expect(compound.effect?.id).toBe('wet');
  expect(compositeKey(compound, 'top')).toBe('layer:b=stone;r=iron;c=;e=wet;f=top;a=0;v=0');
});

test('generation, editing, undo/redo, and zone serialization preserve orthogonal layers', async () => {
  const surfaces = lunarRayLibrary();
  const idx = (id: string) => surfaces.findIndex((s) => s.id === id);
  const g = { ...settings, resourceDensity: 0.45, rockSlope: 25 };
  const t = generate({ ...defaults, width: 64, depth: 64 }, g, surfaces);

  let resourceCount = 0;
  let coverCount = 0;
  for (let i = 0; i < t.materials.length; i++) {
    const base = surfaces[t.materials[i]];
    expect(base.role).toBe('base');
    if (t.resources[i] > 0) {
      resourceCount++;
      const res = surfaces[t.resources[i] - 1];
      expect(canHostResource(base, res)).toBe(true);
      expect(t.covers[i]).toBe(0);
    }
    if (t.covers[i] > 0) {
      coverCount++;
      expect(canHostCover(base, surfaces[t.covers[i] - 1])).toBe(true);
    }
  }
  expect(resourceCount).toBeGreaterThan(0);
  expect(coverCount).toBeGreaterThan(0);

  // Edit test: stone cell + sand cell, painting iron only hits stone.
  const edit = new Terrain({ ...defaults, width: 4, depth: 4, chunk: 4 });
  edit.materials.fill(idx('sand'));
  edit.materials[edit.cell(1, 1)] = idx('stone');
  const paintIron = new Stroke(
    edit,
    { tool: 'Paint', layer: 'resource', radius: 3, strength: 1, falloff: 0, target: 0, material: idx('iron') },
    surfaces,
  );
  paintIron.move({ x: 1.5, y: 0, z: 1.5 });
  expect(edit.getLayer('resource', edit.cell(1, 1))).toBe(idx('iron'));
  expect(edit.getLayer('resource', edit.cell(0, 0))).toBe(-1);

  // Repainting stone to sand clears incompatible iron atomically, undo restores both.
  const paintSand = new Stroke(
    edit,
    { tool: 'Paint', layer: 'base', radius: 0.6, strength: 1, falloff: 0, target: 0, material: idx('sand') },
    surfaces,
  );
  paintSand.move({ x: 1.5, y: 0, z: 1.5 });
  expect(edit.materials[edit.cell(1, 1)]).toBe(idx('sand'));
  expect(edit.getLayer('resource', edit.cell(1, 1))).toBe(-1);
  paintSand.revert();
  expect(edit.materials[edit.cell(1, 1)]).toBe(idx('stone'));
  expect(edit.getLayer('resource', edit.cell(1, 1))).toBe(idx('iron'));
  paintSand.apply();
  expect(edit.getLayer('resource', edit.cell(1, 1))).toBe(-1);
  paintSand.revert();

  // encode/decode round-trip preserves all 4 layers.
  const zone = makeZone('Composite Test', { surfaces, images: {} }, edit.grid, g, edit);
  zone.terrain.setLayer('effect', edit.cell(1, 1), idx('wet'));
  const decoded = await decode(encode(zone));
  expect(decoded.terrain.materials).toEqual(zone.terrain.materials);
  expect(decoded.terrain.resources).toEqual(zone.terrain.resources);
  expect(decoded.terrain.covers).toEqual(zone.terrain.covers);
  expect(decoded.terrain.effects).toEqual(zone.terrain.effects);

  // tools/zone.ts unpack + pack round-trip preserves all 4 layers.
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-zone-layers-'));
  try {
    const srcFile = join(dir, 'src.inkforge');
    const unpacked = join(dir, 'unpacked');
    const repacked = join(dir, 'repacked.inkforge');
    await Bun.write(srcFile, encode(zone));
    const u = Bun.spawn([process.execPath, 'tools/zone.ts', 'unpack', srcFile, unpacked]);
    expect(await u.exited).toBe(0);
    const p = Bun.spawn([process.execPath, 'tools/zone.ts', 'pack', unpacked, repacked]);
    expect(await p.exited).toBe(0);
    const re = await decode(Bun.file(repacked));
    expect(re.terrain.resources).toEqual(zone.terrain.resources);
    expect(re.terrain.effects).toEqual(zone.terrain.effects);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('chunkMesh blends adjacent blendable cells and keeps resource veins crisp; Yam composes brushes', () => {
  const surfaces = lunarRayLibrary();
  const idx = (id: string) => surfaces.findIndex((s) => s.id === id);
  const t = new Terrain({ ...defaults, width: 3, depth: 1, chunk: 4 });
  t.materials[t.cell(0, 0)] = idx('dirt');
  t.materials[t.cell(1, 0)] = idx('sand');
  t.materials[t.cell(2, 0)] = idx('stone');
  t.setLayer('resource', t.cell(2, 0), idx('iron'));

  const baseMat = new MeshStandardMaterial();
  const blendMat = new MeshStandardMaterial();
  const blendedPairs: string[] = [];
  const mesh = chunkMesh(
    t,
    0,
    0,
    { surfaces, images: {} },
    () => baseMat,
    (a, b) => {
      blendedPairs.push(`${a.base.id}->${b.base.id}`);
      return blendMat;
    },
  );
  // dirt and sand blend with each other; stone+iron stays crisp in baseMat!
  expect(blendedPairs).toContain('dirt->sand');
  expect(blendedPairs).toContain('sand->dirt');
  expect(blendedPairs.some((p) => p.includes('stone'))).toBe(false);
  disposeMeshes(mesh);

  const seenSpecs: CompositeSpec[] = [];
  const yam = Yam.fromYaml(`gridsize: [1, 1]
brushes:
  1: stone+iron+wet
Layers:
  body: { content: "1" }`);
  const model = yam.build(
    { surfaces, images: {} },
    (spec) => {
      seenSpecs.push(spec);
      return baseMat;
    },
    false,
  );
  expect(seenSpecs.some((s) => s.base.id === 'stone' && s.resource?.id === 'iron' && s.effect?.id === 'wet')).toBe(
    true,
  );
  disposeMeshes(model);
  baseMat.dispose();
  blendMat.dispose();
});
