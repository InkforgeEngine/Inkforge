import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDirectoryPack } from '../src/resources/directory';
import { writePack } from '../src/resources/zip';
import { ResourceExportBlockedError } from '../src/resources/restrictions';
import { parseLibrary, resolvePackLibrary } from '../src/engine/gameplay/library';
import { parseCatalog } from '../src/engine/gameplay/catalog';
import { validatePrefab } from '../src/resources/project';
import { decode } from '../src/engine/world';

const contentRoot = 'content/packs';
const packDir = (slug: string) => join(contentRoot, slug);
const hasSalvage = existsSync(join(packDir('coop-salvage'), 'pack.yaml'));
const hasProps = existsSync(join(packDir('fantasy-props'), 'pack.yaml'));
const hasVillage = existsSync(join(packDir('medieval-village'), 'pack.yaml'));
const hasDemo = existsSync(join(packDir('contentdemo'), 'pack.yaml'));

async function readPack(slug: string) {
  const collection = await openDirectoryPack(packDir(slug), { allowServer: true });
  const libraryDescriptor = collection.catalog.resources.find((d) => d.kind === 'library')!;
  const library = parseLibrary(await (await collection.read(libraryDescriptor)).text());
  return { collection, library, libraryDescriptor };
}

describe('prepared content packs', () => {
  test.skipIf(!hasProps)(
    'Fantasy Props contains 94 exportable models, 94 buffers, 13 textures and 94 prefabs',
    async () => {
      const { collection, library } = await readPack('fantasy-props');
      expect(collection.catalog.id).toBe('fantasyprops:shared');
      const kinds = Object.fromEntries(
        ['model', 'binary', 'texture', 'library'].map((kind) => [
          kind,
          collection.catalog.resources.filter((d) => d.kind === kind).length,
        ]),
      );
      expect(kinds).toEqual({ model: 94, binary: 94, texture: 13, library: 1 });
      expect(collection.catalog.resources.every((d) => d.restrictions === undefined)).toBe(true);
      const prefabs = Object.values(library.prefabs ?? {});
      expect(prefabs.length).toBe(94);
      for (const prefab of prefabs) validatePrefab(prefab);
      const chest = library.prefabs!['fantasyprops:prefabs/containers/chest_wood']!;
      expect(chest.nodes[0].mesh).toBe('fantasyprops:models/Chest_Wood.gltf');
      expect(chest.nodes[1].solid).toEqual({
        width: 1.276,
        height: 0.715,
        depth: 0.755,
        color: '#8a7f70',
        hidden: true,
      });
      expect(chest.nodes[1].transform.y).toBe(0.693);
      expect(chest.nodes.some((n) => n.collider !== undefined)).toBe(false);
      const model = collection.catalog.resources.find(
        (d) => d.id === 'fantasyprops:models/Chest_Wood.gltf',
      )!;
      expect(model.dependencies.map((d) => d.id)).toEqual([
        'fantasyprops:models/Chest_Wood.bin',
        'fantasyprops:models/T_Trim_Furniture_BaseColor.png',
        'fantasyprops:models/T_Trim_Furniture_Normal.png',
        'fantasyprops:models/T_Trim_Furniture_ORM.png',
        'fantasyprops:models/T_Trim_Metal_BaseColor.png',
        'fantasyprops:models/T_Trim_Metal_Normal.png',
        'fantasyprops:models/T_Trim_Metal_ORM.png',
      ]);
      expect((await writePack(collection)).size).toBeGreaterThan(0);
    },
  );

  test.skipIf(!hasVillage)(
    'Medieval Village contains 176 exportable structural and prop prefabs with authored collision',
    async () => {
      const { collection, library } = await readPack('medieval-village');
      expect(collection.catalog.id).toBe('medievalvillage:shared');
      const kinds = Object.fromEntries(
        ['model', 'binary', 'texture', 'library'].map((kind) => [
          kind,
          collection.catalog.resources.filter((d) => d.kind === kind).length,
        ]),
      );
      expect(kinds).toEqual({ model: 176, binary: 176, texture: 22, library: 1 });
      expect(collection.catalog.resources.every((d) => d.restrictions === undefined)).toBe(true);
      const prefabs = Object.values(library.prefabs ?? {});
      expect(prefabs.length).toBe(176);
      for (const prefab of prefabs) validatePrefab(prefab);

      const straight = library.prefabs!['medievalvillage:prefabs/structure/wall/wall_plaster_straight']!;
      expect(straight.nodes).toHaveLength(2);
      expect(straight.nodes[1].solid).toMatchObject({
        width: 2,
        height: 3.125,
        depth: 0.406,
        hidden: true,
      });
      expect(straight.nodes.some((n) => n.collider !== undefined)).toBe(false);

      const doorway = library.prefabs!['medievalvillage:prefabs/structure/wall/wall_plaster_door_round']!;
      expect(doorway.nodes).toHaveLength(4);
      expect(doorway.nodes[1].solid?.width).toBe(0.44);
      expect(doorway.nodes[2].solid?.width).toBe(0.44);
      expect(doorway.nodes[3].solid?.width).toBe(1.12);
      expect(doorway.nodes[3].solid?.height).toBe(0.803);

      const floor = library.prefabs!['medievalvillage:prefabs/structure/floor/floor_wood_light']!;
      expect(floor.nodes[1].solid).toMatchObject({ width: 2, height: 0.02, depth: 2 });

      const stairs =
        library.prefabs!['medievalvillage:prefabs/structure/stairs/stairs_exterior_straight']!;
      expect(stairs.nodes).toHaveLength(5);
      expect(stairs.nodes.slice(1).map((n) => n.solid?.height)).toEqual([0.25, 0.5, 0.75, 1]);
      expect(stairs.nodes.slice(1).map((n) => n.transform.z)).toEqual([0.75, 0.25, -0.25, -0.75]);

      expect((await writePack(collection)).size).toBeGreaterThan(0);
    },
  );

  test.skipIf(!hasSalvage)(
    'Salvage pack preserves condition variants, sockets and mandatory export restriction',
    async () => {
      const { collection, library } = await readPack('coop-salvage');
      expect(collection.catalog.id).toBe('salvage:shared');
      const kinds = Object.fromEntries(
        ['model', 'binary', 'texture', 'library'].map((kind) => [
          kind,
          collection.catalog.resources.filter((d) => d.kind === kind).length,
        ]),
      );
      expect(kinds).toEqual({ model: 96, binary: 96, texture: 13, library: 1 });
      for (const descriptor of collection.catalog.resources) {
        expect(descriptor.restrictions).toEqual(['export']);
        expect(descriptor.restrictionProvenance).toEqual([
          { restriction: 'export', authority: 'pack', source: 'salvage:shared' },
        ]);
      }
      const prefabs = Object.values(library.prefabs ?? {});
      expect(prefabs.length).toBe(96);
      for (const prefab of prefabs) validatePrefab(prefab);

      for (const state of ['intact', 'cracked', 'broken']) {
        const prefab = library.prefabs![`salvage:prefabs/loot/antique_mantel_clock_${state}`]!;
        expect(prefab.nodes[0].tags).toContain('family/antique_mantel_clock');
        expect(prefab.nodes[0].tags).toContain(`condition/${state}`);
      }
      expect(library.prefabs!['salvage:prefabs/loot/brass_compass']!.nodes[0].tags).toContain(
        'socket/Socket_Grab_1H',
      );
      expect(library.prefabs!['salvage:prefabs/debris/ceramic_shard']!.nodes[0].mesh).toBe(
        'salvage:models/SM_Debris_CeramicShard.gltf',
      );

      const gltf = readFileSync(join(packDir('coop-salvage'), 'models/SM_Loot_BrassCompass.gltf'), 'utf8');
      expect(gltf).toContain('"uri": "T_SLV_AntiqueCurio_Albedo.png"');
      expect(gltf).not.toContain('../Textures/');
      await expect(writePack(collection)).rejects.toBeInstanceOf(ResourceExportBlockedError);
      await expect(writePack(collection)).rejects.toThrow('salvage:shared');
    },
  );

  test.skipIf(!hasDemo)(
    'demo shared library provides one copy of generic behaviours and the demo RPG/narrative definitions',
    async () => {
      const { collection, library } = await readPack('contentdemo');
      expect(collection.catalog.resources.map((d) => d.id)).toEqual([
        'contentdemo:shared/library',
        'contentdemo:animations/character_ual.json',
      ]);
      const resolved = await resolvePackLibrary(library, (rel) =>
        Bun.file(join(packDir('contentdemo'), rel)).text(),
      );
      expect(Object.keys(resolved.scripts ?? {}).sort()).toEqual([
        'contentdemo:scripts/anim_trigger',
        'contentdemo:scripts/container',
        'contentdemo:scripts/init',
        'contentdemo:scripts/interact',
        'contentdemo:scripts/pickup',
      ]);
      expect(
        Object.values(resolved.scripts ?? {}).every((script) => script.audience === 'server'),
      ).toBe(true);
      const catalog = parseCatalog(resolved.rpg);
      expect(catalog.items.fp_gold_key?.name).toBe('Brass Key');
      expect(catalog.items.fp_scroll?.name).toBe('Sealed Scroll');
      expect(catalog.items.slv_antique_mantel_clock_intact?.name).toBe('Antique Mantel Clock (Intact)');
      expect(catalog.items.slv_antique_mantel_clock_cracked?.name).toBe('Antique Mantel Clock (Cracked)');
      expect(catalog.items.slv_antique_mantel_clock_broken?.name).toBe('Antique Mantel Clock (Broken)');
      expect(Object.keys(library.narrative?.entries ?? {})).toEqual(['appraisal_ledger']);
    },
  );

  test('demo zone attaches the libraries, keeps functional prefabs separate, and encodes a flat yard', async () => {
    const zone = await decode(Bun.file('public/content-demo.inkforge'));
    expect(zone.id).toBe('contentdemo');
    expect(zone.libraryRefs).toEqual([
      'fantasyprops:shared/library',
      'medievalvillage:shared/library',
      'salvage:shared/library',
      'contentdemo:shared/library',
      'behaviors:shared/library',
      'fantasyfunc:shared/library',
      'medievalfunc:shared/library',
      'salvagefunc:shared/library',
    ]);
    expect(Object.keys(zone.prefabs).length).toBe(15);
    expect(zone.prefabs['contentdemo:prefabs/animated_chest']).toBeDefined();
    expect(zone.prefabs['contentdemo:prefabs/chest_wood']).toBeDefined();
    expect(zone.prefabs['contentdemo:prefabs/pickup_clock_intact']).toBeDefined();
    expect(
      zone.entities.filter((e) => e.scripts.some((s) => s.script === 'contentdemo:scripts/container'))
        .length,
    ).toBe(6);
    const yardChest = zone.entities.find((e) => e.name === 'Yard Treasure Chest');
    expect(yardChest?.scripts[0]?.props?.toggleOpenClose).toBe(true);
    expect(yardChest?.scripts[0]?.props?.openAnim).toBe('Chest_Open');
    expect(yardChest?.scripts[0]?.props?.closeAnim).toBe('Chest_Close');
    expect(yardChest?.scripts[0]?.props?.openedAnim).toBe('Chest_Opened');
    expect(yardChest?.scripts[0]?.props?.closedAnim).toBe('Chest_Closed');
    const qm = zone.entities.find((e) => e.id === 'yard_quartermaster');
    const mara = zone.entities.find((e) => e.id === 'appraiser_mara');
    expect(qm?.representation?.animationProfile).toBe('contentdemo:animations/character_ual.json');
    expect(mara?.representation?.animationProfile).toBe('contentdemo:animations/character_ual.json');
    expect(qm?.representation?.base).not.toBe(mara?.representation?.base);
    expect(zone.ai?.behaviours?.yard_patrol).toBeDefined();
    expect(zone.ai?.behaviours?.yard_appraiser).toBeDefined();
    expect(zone.terrain.heights.every((height) => height === 0)).toBe(true);
    expect(zone.library?.images?.['field.svg']).toBeDefined();
    expect(zone.narrative).toBeUndefined();
  });
});
