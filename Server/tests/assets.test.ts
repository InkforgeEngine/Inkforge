import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { discoverAssetDirectory, openDirectoryPack, orderCollections } from '../../src/resources/directory';
import { publish } from '../../src/resources/publication';
import { writePack } from '../../src/resources/zip';
import { prepare } from '../packages/server/content';

test('openDirectoryPack supports pack.yaml and manifest.json and rejects traversal', async () => {
  const prefix = join(tmpdir(), 'inkforge-assets-');
  const dir = await mkdtemp(prefix);
  try {
    const yamlPack = join(dir, 'yaml-pack');
    await mkdir(yamlPack, { recursive: true });
    await Bun.write(join(yamlPack, 'hello.lua'), 'return {}');
    await Bun.write(
      join(yamlPack, 'pack.yaml'),
      `id: demo:loose
revision: "1"
requires:
  - {id: engine:foundation, revision: "1"}
resources:
  - id: demo:hello
    revision: "1"
    kind: script
    file: hello.lua
    dependencies: []
`,
    );
    const openedYaml = await openDirectoryPack(yamlPack);
    expect(openedYaml.catalog.id).toBe('demo:loose');
    expect(await (await openedYaml.read({ id: 'demo:hello', revision: '1' })).text()).toBe('return {}');

    const badPack = join(dir, 'bad-pack');
    await mkdir(badPack, { recursive: true });
    await Bun.write(
      join(badPack, 'pack.yaml'),
      `id: demo:bad
revision: "1"
resources:
  - id: demo:escape
    revision: "1"
    kind: script
    file: ../yaml-pack/hello.lua
    dependencies: []
`,
    );
    await expect(openDirectoryPack(badPack)).rejects.toThrow();

    const manifestPack = join(dir, 'manifest-pack');
    await mkdir(manifestPack, { recursive: true });
    const bytes = new Blob(['return { ok = true }']);
    const pub = await publish(
      { id: 'demo:manifest', revision: '1' },
      [
        {
          id: 'demo:mod',
          revision: '1',
          kind: 'script',
          audience: 'client',
          dependencies: [],
          data: bytes,
        },
      ],
      [{ id: 'engine:foundation', revision: '1' }],
    );
    await Bun.write(join(manifestPack, 'mod.lua'), bytes);
    await Bun.write(
      join(manifestPack, 'manifest.json'),
      JSON.stringify({
        ...pub.catalog,
        resources: pub.catalog.resources.map((r) => ({ ...r, file: 'mod.lua' })),
      }),
    );
    const openedManifest = await openDirectoryPack(manifestPack);
    expect(openedManifest.catalog.id).toBe('demo:manifest');
    expect(await (await openedManifest.read({ id: 'demo:mod', revision: '1' })).text()).toBe(
      'return { ok = true }',
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('discoverAssetDirectory loads nested loose and ZIP packs in dependency order and content.prepare exposes only needed catalogs', async () => {
  const prefix = join(tmpdir(), 'inkforge-discover-');
  const dir = await mkdtemp(prefix);
  const assetsDir = join(dir, 'assets');
  try {
    await mkdir(join(assetsDir, 'nested', 'base-pack'), { recursive: true });
    await Bun.write(join(assetsDir, 'nested', 'base-pack', 'base.lua'), '-- base\nreturn {}');
    await Bun.write(
      join(assetsDir, 'nested', 'base-pack', 'pack.yaml'),
      `id: shared:base
revision: "1"
requires:
  - {id: engine:foundation, revision: "1"}
resources:
  - id: shared:base/script
    revision: "1"
    kind: script
    file: base.lua
    dependencies: []
`,
    );

    const depZip = await publish(
      { id: 'shared:top', revision: '1' },
      [
        {
          id: 'shared:top/script',
          revision: '1',
          kind: 'script',
          audience: 'client',
          dependencies: [{ id: 'shared:base/script', revision: '1' }],
          data: new Blob(['-- top\nreturn {}']),
        },
      ],
      [{ id: 'shared:base', revision: '1' }],
    );
    await Bun.write(join(assetsDir, 'top.zip'), await writePack(depZip));

    const unusedZip = await publish(
      { id: 'shared:unused', revision: '1' },
      [
        {
          id: 'shared:unused/script',
          revision: '1',
          kind: 'script',
          audience: 'client',
          dependencies: [],
          data: new Blob(['-- unused\nreturn {}']),
        },
      ],
      [{ id: 'engine:foundation', revision: '1' }],
    );
    await Bun.write(join(assetsDir, 'unused.zip'), await writePack(unusedZip));

    const { cp } = await import('node:fs/promises');
    const valeSrc = resolve(import.meta.dir, '../../public/packs/vale');
    await cp(valeSrc, join(assetsDir, 'vale'), { recursive: true });
    const discovered = await discoverAssetDirectory(assetsDir, { allowServer: true });
    const ids = discovered.map((c) => c.catalog.id);
    expect(ids.indexOf('shared:base')).toBeLessThan(ids.indexOf('shared:top'));
    expect(ids).toContain('shared:unused');

    const worldsDir = join(dir, 'worlds');
    await mkdir(worldsDir, { recursive: true });
    const starter = resolve(import.meta.dir, '../../public/starter.inkforge');
    await Bun.write(join(worldsDir, 'amberwind.inkforge'), Bun.file(starter));

    const { parseLibrary } = await import('../../src/engine/gameplay/library');
    const { sha256 } = await import('../../src/resources/catalog');
    const valeCol = discovered.find((c) => c.catalog.id === 'vale:shared')!;
    const libEntry = valeCol.catalog.resources.find((r) => r.kind === 'library')!;
    const valeLib = parseLibrary(await (await valeCol.read(libEntry)).text());
    const approve = await Promise.all(
      Object.values(valeLib.scripts ?? {})
        .filter((s) => s.audience !== 'client')
        .map((s) => sha256(new Blob([s.source]))),
    );
    const prepared = await prepare(
      {
        id: 'amberwind',
        file: 'amberwind.inkforge',
        dependencies: ['shared:top/script'],
        approve,
      },
      { worldsDir, assetsDir, sharedAssets: discovered },
    );
    expect(prepared.catalogs.has('shared:base')).toBe(true);
    expect(prepared.catalogs.has('shared:top')).toBe(true);
    expect(prepared.catalogs.has('shared:unused')).toBe(false);
    expect(prepared.zone.scripts['shared:top/script']).toBeDefined();
    expect(prepared.zone.scripts['shared:base/script']).toBeDefined();

    // Missing prerequisite error is caught cleanly by orderCollections.
    expect(() => orderCollections([discovered.find((c) => c.catalog.id === 'shared:top')!])).toThrow(
      'missing collection',
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
