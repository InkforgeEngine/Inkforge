import { describe, expect, test } from 'bun:test';
import { parse } from 'yaml';
import {
  maps,
  paletteHasActiveVariant,
  parseCompositeSpec,
  type Library,
  type PaletteMaterial,
  type Surface,
} from '../src/engine/materials';
import { Stroke, Terrain, defaults } from '../src/engine/terrain';
import { decode, encode, makeZone } from '../src/engine/world';
import { SceneData } from '../src/engine/scene';
import { encodeRgbaToPngBase64, exportPaletteYaml } from '../src/render/paletteExport';
import type { RgbaImage } from '../src/render/composite';
import { applyAuthorDelta } from '../Server/packages/shared/authoring';

function solidImage(w: number, h: number, r: number, g: number, b: number, a = 255): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width: w, height: h, data };
}

function twoTileAtlas(): RgbaImage {
  // 2x1 atlas: left tile red, right tile green
  const data = new Uint8ClampedArray(2 * 1 * 4);
  data.set([220, 40, 40, 255, 40, 220, 80, 255], 0);
  return { width: 2, height: 1, data };
}

function makeFixture() {
  const stone: Surface = {
    id: 'stone',
    name: 'Stone',
    role: 'base',
    canContainResource: true,
    canHostCover: true,
    roughness: 0.85,
    faces: { all: { texture: 'stone.png' } },
  };
  const basalt: Surface = {
    id: 'basalt',
    name: 'Basalt',
    role: 'base',
    canContainResource: true,
    canHostCover: true,
    roughness: 0.9,
    faces: {
      top: { texture: 'basalt_top.png' },
      sides: { texture: 'basalt_side.png' },
      bottom: { texture: 'basalt_side.png' },
    },
  };
  const switchSurf: Surface = {
    id: 'switch_surf',
    name: 'Switch Tile',
    role: 'base',
    faces: {
      all: { texture: 'switch.png', atlasCols: 2, atlasRows: 1, tile: [0, 0], activeTile: [1, 0] },
    },
  };
  const ironOre: Surface = {
    id: 'iron_ore',
    name: 'Iron Ore',
    role: 'resource',
    allowedBlocks: ['stone', 'basalt'],
    faces: { all: { texture: 'iron.png' } },
  };
  const moss: Surface = {
    id: 'moss',
    name: 'Moss',
    role: 'cover',
    faces: { top: { texture: 'moss.png' } },
  };
  const damp: Surface = {
    id: 'damp',
    name: 'Damp',
    role: 'effect',
    darkenFactor: 0.7,
    faces: {},
  };

  const surfaces = [stone, basalt, switchSurf, ironOre, moss, damp];
  const imgMap = new Map<string, RgbaImage>([
    ['data:stone', solidImage(4, 4, 140, 140, 145)],
    ['data:basalt_top', solidImage(4, 4, 60, 60, 70)],
    ['data:basalt_side', solidImage(4, 4, 90, 90, 100)],
    ['data:switch', twoTileAtlas()],
    ['data:iron', (() => {
      const im = solidImage(4, 4, 0, 0, 0, 0);
      im.data.set([200, 110, 60, 255], 0);
      return im;
    })()],
    ['data:moss', solidImage(4, 4, 50, 160, 60, 180)],
  ]);

  const palette: PaletteMaterial[] = [
    {
      id: 'mossy_iron_stone',
      name: 'Mossy Iron Stone',
      kind: 'composite',
      base: 'stone',
      resource: 'iron_ore',
      cover: 'moss',
      effect: 'damp',
      roughness: 0.7,
    },
    {
      id: 'tinted_gold',
      name: 'Tinted Gold',
      kind: 'plain',
      tint: '#d9a441',
      activeTint: '#ffe875',
      opacity: 'opaque',
    },
    {
      id: 'power_switch',
      name: 'Power Switch',
      kind: 'plain',
      base: 'switch_surf',
    },
    {
      id: 'basalt_block',
      name: 'Basalt Block',
      kind: 'plain',
      base: 'basalt',
    },
    {
      id: 'lamp_swap',
      name: 'Lamp Swap',
      kind: 'plain',
      base: 'stone',
      activeSurface: 'basalt',
    },
  ];

  const library: Library = {
    surfaces,
    images: {
      'stone.png': 'data:stone',
      'basalt_top.png': 'data:basalt_top',
      'basalt_side.png': 'data:basalt_side',
      'switch.png': 'data:switch',
      'iron.png': 'data:iron',
      'moss.png': 'data:moss',
    },
    palette,
  };

  const decodeImage = async (uri: string) => imgMap.get(uri);
  return { library, surfaces, palette, decodeImage };
}

describe('Material Palette & palette.yaml export', () => {
  test('parseCompositeSpec resolves registered plain, composite, tint, activeSurface, activeTint, and fallback', () => {
    const { surfaces, palette } = makeFixture();

    const comp = parseCompositeSpec('mossy_iron_stone', surfaces, palette, false);
    expect(comp.base.id).toBe('pal:mossy_iron_stone');
    expect(comp.base.roughness).toBe(0.7);
    expect(comp.resource?.id).toBe('iron_ore');
    expect(comp.cover?.id).toBe('moss');
    expect(comp.effect?.id).toBe('damp');

    // Case-insensitive name lookup + solid-color plain + activeTint
    const goldInactive = parseCompositeSpec('tinted gold', surfaces, palette, false);
    const goldActive = parseCompositeSpec('tinted gold', surfaces, palette, true);
    expect(goldInactive.base.tint).toBe('#d9a441');
    expect(goldActive.base.tint).toBe('#ffe875');
    expect(goldInactive.base.id).not.toBe(goldActive.base.id);

    // activeSurface override
    const swapOff = parseCompositeSpec('lamp_swap', surfaces, palette, false);
    const swapOn = parseCompositeSpec('lamp_swap', surfaces, palette, true);
    expect(swapOff.base.faces.all?.texture).toBe('stone.png');
    expect(swapOn.base.faces.top?.texture).toBe('basalt_top.png');

    // Fallback to raw surface when not in palette
    const raw = parseCompositeSpec('stone', surfaces, palette, false);
    expect(raw.base.id).toBe('stone');
    expect(raw.resource).toBeUndefined();

    // hasActiveVariant detection
    expect(paletteHasActiveVariant(palette[0], surfaces)).toBe(false); // mossy_iron_stone
    expect(paletteHasActiveVariant(palette[1], surfaces)).toBe(true); // tinted_gold (activeTint)
    expect(paletteHasActiveVariant(palette[2], surfaces)).toBe(true); // power_switch (activeTile)
    expect(paletteHasActiveVariant(palette[4], surfaces)).toBe(true); // lamp_swap (activeSurface)
  });

  test('encodeRgbaToPngBase64 produces valid PNG header', () => {
    const b64 = encodeRgbaToPngBase64(solidImage(2, 2, 255, 128, 0));
    expect(b64.startsWith('iVBORw0KGgo')).toBe(true);
  });

  test('exportPaletteYaml emits parseable YAML with base64 PNGs, distinct active variants, and per-face images', async () => {
    const { library, decodeImage } = makeFixture();
    const yamlText = await exportPaletteYaml(library, {
      zoneName: 'Test Vale',
      includeSurfaces: false,
      size: 16,
      decodeImage,
    });
    const doc = parse(yamlText) as {
      version: number;
      zone: string;
      materials: Record<string, any>;
    };

    expect(doc.version).toBe(1);
    expect(doc.zone).toBe('Test Vale');
    expect(Object.keys(doc.materials)).toEqual([
      'mossy_iron_stone',
      'tinted_gold',
      'power_switch',
      'basalt_block',
      'lamp_swap',
    ]);

    for (const [id, entry] of Object.entries(doc.materials)) {
      expect(entry.inactive.image.startsWith('data:image/png;base64,iVBORw0KGgo')).toBe(true);
      expect(entry.active.image.startsWith('data:image/png;base64,iVBORw0KGgo')).toBe(true);
      expect(typeof entry.hasActiveVariant).toBe('boolean');
      if (id === 'tinted_gold' || id === 'power_switch' || id === 'lamp_swap') {
        expect(entry.hasActiveVariant).toBe(true);
        expect(entry.active.image).not.toBe(entry.inactive.image);
      } else {
        expect(entry.hasActiveVariant).toBe(false);
        expect(entry.active.image).toBe(entry.inactive.image);
      }
    }

    // Distinct top/sides/bottom faces should emit faces map
    expect(doc.materials.basalt_block.inactive.faces).toBeDefined();
    expect(doc.materials.basalt_block.inactive.faces.top).not.toBe(
      doc.materials.basalt_block.inactive.faces.sides,
    );
    // Uniform material omits redundant faces map
    expect(doc.materials.tinted_gold.inactive.faces).toBeUndefined();
  });

  test('Stroke paints composite PaletteMaterial across all layers and reverts cleanly', () => {
    const { library } = makeFixture();
    const t = new Terrain({ ...defaults, width: 16, depth: 16, chunk: 16 });
    const stroke = new Stroke(
      t,
      {
        tool: 'Paint',
        radius: 3,
        strength: 1,
        falloff: 1,
        target: 0,
        material: 0,
        layer: 'base',
        paletteId: 'mossy_iron_stone',
      },
      library.surfaces,
      library.palette,
    );
    stroke.move({ x: 8, y: 0, z: 8 });
    expect(stroke.hasChanges).toBe(true);

    const k = t.cell(8, 8);
    expect(t.materials[k]).toBe(0); // stone
    expect(t.resources[k]).toBe(4); // iron_ore index 3 + 1
    expect(t.covers[k]).toBe(5); // moss index 4 + 1
    expect(t.effects[k]).toBe(6); // damp index 5 + 1

    stroke.revert();
    expect(t.resources[k]).toBe(0);
    expect(t.covers[k]).toBe(0);
    expect(t.effects[k]).toBe(0);

    stroke.apply();
    expect(t.resources[k]).toBe(4);
    expect(t.covers[k]).toBe(5);
    expect(t.effects[k]).toBe(6);
  });

  test('.inkforge encode/decode round-trip preserves library.palette', async () => {
    const { library } = makeFixture();
    const zone = makeZone('Palette Test', library, { ...defaults, width: 16, depth: 16, chunk: 16 });
    const decoded = await decode(encode(zone));
    expect(decoded.library.palette).toEqual(library.palette);
  });

  test('applyAuthorDelta preserves palette on library update', async () => {
    const { library } = makeFixture();
    const zone = makeZone('Remote Palette', library, { ...defaults, width: 16, depth: 16, chunk: 16 });
    const scene = new SceneData(zone.entities);
    const updatedPalette: PaletteMaterial[] = [
      ...library.palette!,
      { id: 'obsidian', name: 'Obsidian', kind: 'plain', tint: '#1b1824' },
    ];

    const res = await applyAuthorDelta(
      zone,
      scene,
      {
        kind: 'library',
        surfaces: library.surfaces,
        imageHashes: {},
        palette: updatedPalette,
      },
      {
        account: 'alice',
        permissions: {
          read: true,
          edit: true,
          resources: true,
          scripts: true,
          'scripts.server': true,
          save: true,
          publish: true,
          maintenance: true,
        },
      },
    );
    expect(res.zone.library.palette).toEqual(updatedPalette);
  });

  test('PBR channel maps (normal/emissive/height/parallax) resolve explicitly, auto-detect siblings, and survive .inkforge round-trip', async () => {
    const pbrSurface: Surface = {
      id: 'panel',
      name: 'Panel',
      role: 'base',
      faces: {
        all: {
          texture: 'panel.png',
          atlasCols: 2,
          atlasRows: 2,
          tile: [0, 0],
          activeTile: [1, 0],
          normalTexture: 'custom_normal.png',
          parallax: 0.025,
        },
      },
    };
    const library: Library = {
      surfaces: [pbrSurface],
      images: {
        'panel.png': 'data:panel',
        'custom_normal.png': 'data:custom_nrm',
        'panel_em.png': 'data:sibling_em',
        'panel_height.png': 'data:sibling_height',
      },
      palette: [{ id: 'panel_mat', name: 'Panel Mat', kind: 'plain', base: 'panel' }],
    };

    const resolved = maps(pbrSurface.faces.all!, library.images);
    expect(resolved.color).toBe('data:panel');
    expect(resolved.normal).toBe('data:custom_nrm');
    expect(resolved.emissive).toBe('data:sibling_em');
    expect(resolved.height).toBe('data:sibling_height');

    const zone = makeZone('PBR Test', library, { ...defaults, width: 16, depth: 16, chunk: 16 });
    const decoded = await decode(encode(zone));
    const face = decoded.library.surfaces[0].faces.all!;
    expect(face.normalTexture).toBe('custom_normal.png');
    expect(face.parallax).toBe(0.025);
    expect(maps(face, decoded.library.images).emissive).toBe('data:sibling_em');
    expect(maps(face, decoded.library.images).height).toBe('data:sibling_height');
    expect(decoded.library.palette).toEqual(library.palette);
  });
});
