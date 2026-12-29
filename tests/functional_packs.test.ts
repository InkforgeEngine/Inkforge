import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDirectoryPack } from '../src/resources/directory';
import { writePack } from '../src/resources/zip';
import { ResourceExportBlockedError } from '../src/resources/restrictions';
import { decode, encode } from '../src/engine/world';
import { instantiate } from '../src/engine/scene';
import { diffEntityOverrides } from '../src/engine/prefab';
import { parseLibrary, type GameLibrary } from '../src/engine/gameplay/library';
import { reference } from '../src/resources/catalog';

const packsDir = 'content/packs';
const sourceAvailable = ['fantasy-props', 'medieval-village', 'coop-salvage'].every((s) =>
  existsSync(join(packsDir, s, 'pack.yaml')),
);

async function readPackLibrary(slug: string): Promise<GameLibrary> {
  const col = await openDirectoryPack(join(packsDir, slug), { allowServer: true });
  const desc = col.catalog.resources.find((d) => d.kind === 'library')!;
  return parseLibrary(await (await col.read(desc)).text());
}

describe('functional prefab packs', () => {
  test('inkforge-behaviors is exportable and packages cleanly as a portable ZIP', async () => {
    const col = await openDirectoryPack(join(packsDir, 'inkforge-behaviors'), {
      allowServer: false,
    });
    expect(col.catalog.id).toBe('behaviors:shared');
    const zip = await writePack(col);
    expect(zip.size).toBeGreaterThan(1000);
  });

  test('fantasy-functional and medieval-functional declare only behaviors + CC0 source deps', async () => {
    const ff = await openDirectoryPack(join(packsDir, 'fantasy-functional'));
    expect(ff.catalog.id).toBe('fantasyfunc:shared');
    const ffLib = ff.catalog.resources.find((d) => d.kind === 'library')!;
    expect(ffLib.dependencies.some((d) => d.id === 'behaviors:shared/library')).toBe(true);
    expect(ffLib.dependencies.every((d) => !d.id.startsWith('salvage:'))).toBe(true);
    expect(Object.keys((await readPackLibrary('fantasy-functional')).prefabs ?? {}).length).toBe(6);

    const mf = await openDirectoryPack(join(packsDir, 'medieval-functional'));
    expect(mf.catalog.id).toBe('medievalfunc:shared');
    const mfLib = mf.catalog.resources.find((d) => d.kind === 'library')!;
    expect(mfLib.dependencies.some((d) => d.id === 'behaviors:shared/library')).toBe(true);
    expect(mfLib.dependencies.every((d) => !d.id.startsWith('salvage:'))).toBe(true);
    expect(Object.keys((await readPackLibrary('medieval-functional')).prefabs ?? {}).length).toBe(2);
  });

  test('salvage-functional declares exact salvage:models dependencies and stays separate from source pack', async () => {
    const sf = await openDirectoryPack(join(packsDir, 'salvage-functional'));
    expect(sf.catalog.id).toBe('salvagefunc:shared');
    const sfLib = sf.catalog.resources.find((d) => d.kind === 'library')!;
    expect(sfLib.dependencies.some((d) => d.id === 'behaviors:shared/library')).toBe(true);
    expect(
      sfLib.dependencies.some((d) => d.id === 'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf'),
    ).toBe(true);
    expect(sfLib.dependencies.some((d) => d.id === 'salvage:models/SM_Loot_BrassCompass.gltf')).toBe(
      true,
    );
    // Portable standalone export must fail closed because external salvage deps are unresolved.
    await expect(writePack(sf)).rejects.toThrow();
    expect(Object.keys((await readPackLibrary('salvage-functional')).prefabs ?? {}).length).toBe(2);
  });

  test.skipIf(!sourceAvailable)(
    'prefab prop overrides on functional prefabs survive encode/decode round-trip',
    async () => {
      const ffLib = await readPackLibrary('fantasy-functional');
      const torchPrefab = ffLib.prefabs!['fantasyfunc:prefabs/lighting/wall_torch']!;
      const zone = await decode(Bun.file('public/content-demo.inkforge'));
      const [placed] = instantiate(
        torchPrefab,
        { x: 10, y: 1.4, z: 10 },
        'fantasyfunc:prefabs/lighting/wall_torch',
        reference({ id: 'fantasyfunc:prefabs/lighting/wall_torch', revision: '1' }),
      );
      const modified = structuredClone(placed);
      modified.scripts[0]!.props.lightColor = '#44ccff';
      modified.scripts[0]!.props.labelOn = 'Ignite Blue';
      placed.prefabOverrides = diffEntityOverrides(torchPrefab.nodes[0]!, modified, true);
      placed.scripts = modified.scripts;
      zone.entities.push(placed);

      const reopened = await decode(encode(zone));
      const found = reopened.entities.find((e) => e.id === placed.id)!;
      expect(found.scripts[0]!.props.lightColor).toBe('#44ccff');
      expect(found.scripts[0]!.props.labelOn).toBe('Ignite Blue');
      expect(found.prefabOverrides?.some((o) => o.path[0] === 'scripts')).toBe(true);
    },
  );
});
void ResourceExportBlockedError;
