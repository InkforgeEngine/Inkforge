import { describe, expect, test } from 'bun:test';
import {
  applyLibraries,
  effectiveZone,
  libraryResourceText,
  materializePaletteMaterial,
  materializeSurface,
  parseLibrary,
  rememberLibraries,
  type GameLibrary,
} from '../src/engine/gameplay/library';
import { parseCompositeSpec, type Library, type Surface } from '../src/engine/materials';
import { defaults, Stroke } from '../src/engine/terrain';
import { entity } from '../src/engine/scene';
import { decode, encode, makeZone } from '../src/engine/world';
import { Yam } from '../src/render/mesh';

function baseLibrary(): Library {
  const grass: Surface = {
    id: 'grass',
    name: 'Grass',
    role: 'base',
    canHostCover: true,
    faces: { all: { texture: 'grass.png' } },
  };
  const stone: Surface = {
    id: 'stone',
    name: 'Stone',
    role: 'base',
    canContainResource: true,
    faces: { all: { texture: 'stone.png' } },
  };
  return {
    surfaces: [grass, stone],
    images: { 'grass.png': 'data:grass', 'stone.png': 'data:stone' },
  };
}

describe('Shared GameLibrary (materials, models, prefabs, scripts)', () => {
  test('GameLibrary.materials round-trips through parseLibrary and libraryResourceText', () => {
    const lib: GameLibrary = {
      version: 1,
      id: 'game:shared/core',
      name: 'Shared Core',
      rpg: '{}',
      assets: {
        Tree: {
          kind: 'yam',
          source: 'gridsize: [1, 1]\nbrushes:\n  1: bark\nLayers:\n  l0:\n    content: "01"\n',
        },
      },
      scripts: {
        'shared/greet.lua': {
          source: 'return { hello = function() return "hi" end }',
          defaults: {},
          kind: 'module',
          audience: 'shared',
        },
      },
      prefabs: {
        tree_prop: { name: 'Nature/Tree', nodes: [entity('Tree', {}, 'Tree')] },
      },
      materials: {
        surfaces: [
          {
            id: 'bark_surf',
            name: 'Bark Surface',
            role: 'base',
            faces: { all: { texture: 'content://textures/bark.png' } },
          },
          {
            id: 'canopy_surf',
            name: 'Canopy Surface',
            role: 'cover',
            faces: { top: { texture: 'content://textures/canopy.png' } },
          },
        ],
        palette: [
          { id: 'bark', name: 'Bark', kind: 'plain', base: 'bark_surf', roughness: 0.9 },
          {
            id: 'canopy',
            name: 'Tree Canopy',
            kind: 'composite',
            base: 'bark_surf',
            cover: 'canopy_surf',
          },
        ],
        images: {
          'bark.png': 'data:bark',
          'canopy.png': 'data:canopy',
        },
      },
    };

    const parsed = parseLibrary(libraryResourceText(lib));
    expect(parsed.materials?.surfaces?.length).toBe(2);
    expect(parsed.materials?.palette?.map((p) => p.id)).toEqual(['bark', 'canopy']);
    expect(parsed.materials?.images?.['bark.png']).toBe('data:bark');
    expect(parsed.assets?.Tree.kind).toBe('yam');
    expect(parsed.prefabs?.tree_prop.name).toBe('Nature/Tree');
  });

  test('applyLibraries preserves local terrain surface indices 0..N-1 and merges shared content with local overrides', () => {
    const zoneA = makeZone('Zone A', baseLibrary(), { ...defaults, width: 16, depth: 16, chunk: 16 });
    const sharedLib: GameLibrary = {
      version: 1,
      id: 'game:shared/core',
      name: 'Shared Core',
      rpg: '{}',
      assets: {
        Tree: {
          kind: 'yam',
          source: 'gridsize: [1, 1]\nbrushes:\n  1: bark\nLayers:\n  l0:\n    content: "01"\n',
        },
      },
      scripts: {
        'shared/wave.lua': { source: 'return {}', defaults: {}, kind: 'behaviour', audience: 'shared' },
      },
      prefabs: {
        shared_tree: { name: 'Nature/Tree', nodes: [entity('Tree', {}, 'Tree')] },
      },
      materials: {
        surfaces: [
          // Duplicate ID should NOT overwrite index 0 (grass) in terrain buffers
          { id: 'grass', name: 'Shared Grass', role: 'base', faces: { all: { texture: 'shared_grass.png' } } },
          { id: 'bark_surf', name: 'Bark Surface', role: 'base', faces: { all: { texture: 'bark.png' } } },
          { id: 'canopy_surf', name: 'Canopy Surface', role: 'cover', faces: { top: { texture: 'canopy.png' } } },
        ],
        palette: [
          { id: 'bark', name: 'Bark', kind: 'plain', base: 'bark_surf' },
          { id: 'canopy', name: 'Tree Canopy', kind: 'composite', base: 'bark_surf', cover: 'canopy_surf' },
        ],
        images: { 'grass.png': 'data:shared_grass', 'bark.png': 'data:bark', 'canopy.png': 'data:canopy' },
      },
    };

    // Add a local override for 'bark' tint in zone A
    zoneA.library.palette = [{ id: 'bark', name: 'Local Dark Bark', kind: 'plain', tint: '#3b281c' }];

    const mergedA = applyLibraries(zoneA, [sharedLib]);
    // Local indices 0=grass, 1=stone stay untouched; new shared surfaces appended after
    expect(mergedA.library.surfaces[0].id).toBe('grass');
    expect(mergedA.library.surfaces[0].name).toBe('Grass');
    expect(mergedA.library.surfaces[1].id).toBe('stone');
    expect(mergedA.library.surfaces[2].id).toBe('bark_surf');
    expect(mergedA.library.surfaces[3].id).toBe('canopy_surf');
    // Local image wins
    expect(mergedA.library.images['grass.png']).toBe('data:grass');
    expect(mergedA.library.images['bark.png']).toBe('data:bark');
    // Local palette overrides shared 'bark', inherits shared 'canopy'
    const barkA = parseCompositeSpec('bark', mergedA.library.surfaces, mergedA.library.palette);
    expect(barkA.base.tint).toBe('#3b281c');
    const canopyA = parseCompositeSpec('canopy', mergedA.library.surfaces, mergedA.library.palette);
    expect(canopyA.cover?.id).toBe('canopy_surf');

    // Second zone with ONLY libraryRefs gets the exact shared Tree.yaml, prefab, script, and palette
    const zoneB = makeZone('Zone B', baseLibrary(), { ...defaults, width: 16, depth: 16, chunk: 16 });
    zoneB.libraryRefs = ['game:shared/core'];
    rememberLibraries(zoneB, [sharedLib]);

    const eff1 = effectiveZone(zoneB);
    const eff2 = effectiveZone(zoneB);
    expect(eff1).toBe(eff2); // Cached reference!
    expect(eff1.assets.Tree).toBeDefined();
    expect(eff1.prefabs.shared_tree).toBeDefined();
    expect(eff1.scripts['shared/wave.lua']).toBeDefined();
    expect(Yam.fromYaml(eff1.assets.Tree.source).brushes.get(1)).toBe('bark');
    expect(parseCompositeSpec('bark', eff1.library.surfaces, eff1.library.palette).base.id).toBe('bark_surf');

    // Updating rememberLibraries invalidates cache
    rememberLibraries(zoneB, [{ ...sharedLib, name: 'Updated' }]);
    const eff3 = effectiveZone(zoneB);
    expect(eff3).not.toBe(eff1);
  });

  test('materializing a shared terrain material appends only the selected surfaces and keeps terrain indices stable', async () => {
    const zone = makeZone('Zone C', baseLibrary(), { ...defaults, width: 16, depth: 16, chunk: 16 });
    const sharedLib: GameLibrary = {
      version: 1,
      id: 'game:shared/terrain',
      name: 'Shared Terrain',
      rpg: '{}',
      materials: {
        surfaces: [
          {
            id: 'moss_base',
            name: 'Moss Base',
            role: 'base',
            canHostCover: true,
            faces: { all: { texture: 'moss.png' } },
          },
          {
            id: 'flower_cover',
            name: 'Flowers',
            role: 'cover',
            faces: { top: { texture: 'flowers.png' } },
          },
          {
            id: 'unused_base',
            name: 'Unused Base',
            role: 'base',
            faces: { all: { texture: 'unused.png' } },
          },
        ],
        palette: [
          {
            id: 'mossy',
            name: 'Mossy',
            kind: 'composite',
            base: 'moss_base',
            cover: 'flower_cover',
          },
          { id: 'unused', name: 'Unused', kind: 'plain', base: 'unused_base' },
        ],
        images: {
          'moss.png': 'data:moss',
          'flowers.png': 'data:flowers',
          'unused.png': 'data:unused',
        },
      },
    };
    zone.libraryRefs = [sharedLib.id!];
    rememberLibraries(zone, [sharedLib]);
    expect(effectiveZone(zone).library.surfaces.map((s) => s.id)).toEqual([
      'grass',
      'stone',
      'moss_base',
      'flower_cover',
      'unused_base',
    ]);
    expect(zone.library.surfaces.map((s) => s.id)).toEqual(['grass', 'stone']);

    const next = materializePaletteMaterial(zone, 'mossy');
    expect(next.surfaces.map((s) => s.id)).toEqual([
      'grass',
      'stone',
      'moss_base',
      'flower_cover',
    ]);
    expect(next.palette?.map((m) => m.id)).toContain('mossy');
    expect(next.images['moss.png']).toBe('data:moss');
    expect(next.images['flowers.png']).toBe('data:flowers');
    expect(next.images['unused.png']).toBeUndefined();
    zone.library = next;

    // Effective and local indices agree for the materialized surfaces.
    expect(effectiveZone(zone).library.surfaces.map((s) => s.id)).toEqual([
      'grass',
      'stone',
      'moss_base',
      'flower_cover',
      'unused_base',
    ]);
    expect(materializePaletteMaterial(zone, 'mossy')).toBe(zone.library);

    const stroke = new Stroke(
      zone.terrain,
      {
        tool: 'Paint',
        radius: 1,
        strength: 1,
        falloff: 1,
        target: 0,
        material: 0,
        layer: 'base',
        paletteId: 'mossy',
      },
      zone.library.surfaces,
      zone.library.palette,
    );
    stroke.move({ x: 8, y: 0, z: 8 });
    stroke.apply();
    const cell = zone.terrain.cell(8, 8);
    expect(zone.terrain.getLayer('base', cell)).toBe(2);
    expect(zone.terrain.getLayer('cover', cell)).toBe(3);

    const reopened = await decode(await encode(zone));
    expect(reopened.library.surfaces.map((s) => s.id)).toEqual([
      'grass',
      'stone',
      'moss_base',
      'flower_cover',
    ]);
    expect(reopened.library.images['moss.png']).toBe('data:moss');
    expect(reopened.terrain.getLayer('base', cell)).toBe(2);
    expect(reopened.terrain.getLayer('cover', cell)).toBe(3);

    // Updating the attached shared library does not shift materialized local indices or override them.
    rememberLibraries(zone, [
      {
        ...sharedLib,
        materials: {
          ...sharedLib.materials,
          surfaces: [
            {
              ...sharedLib.materials!.surfaces![0]!,
              name: 'Updated Moss',
              faces: { all: { texture: 'moss2.png' } },
            },
            ...sharedLib.materials!.surfaces!.slice(1),
          ],
        },
      },
    ]);
    const effective = effectiveZone(zone).library;
    expect(effective.surfaces.map((s) => s.id)).toEqual([
      'grass',
      'stone',
      'moss_base',
      'flower_cover',
      'unused_base',
    ]);
    expect(effective.surfaces[2]?.name).toBe('Moss Base');
    expect(effective.surfaces[2]?.faces.all?.texture).toBe('moss.png');

    // Direct surface materialization uses only that surface and preserves existing indices.
    const other = makeZone('Zone D', baseLibrary(), { ...defaults, width: 16, depth: 16, chunk: 16 });
    other.libraryRefs = [sharedLib.id!];
    rememberLibraries(other, [sharedLib]);
    const materialized = materializeSurface(other, 'unused_base');
    expect(materialized.surfaces.map((s) => s.id)).toEqual(['grass', 'stone', 'unused_base']);
    expect(materialized.images['unused.png']).toBe('data:unused');
    expect(materialized.images['moss.png']).toBeUndefined();
  });
});
