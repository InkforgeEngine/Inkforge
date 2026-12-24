import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { entity } from '../../src/engine/scene';
import { decode, encode } from '../../src/engine/world';
import { metadataOnlyEngineContent } from '../../src/resources/engineContent';
import { buildEngineContentIndex } from '../../src/resources/engineContentNode';
import { ValidationError, prepare } from '../packages/server/content';
import { loadServerEngineContent } from '../packages/server/engineContent';
import { ContentScope } from '../../src/resources/contentScope';
import { localPackSource } from '../../src/resources/sources';
import { resourceId } from '../../src/resources/catalog';

function fixtureGltf() {
  return JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ uri: 'item.bin', byteLength: 4 }],
    images: [{ uri: 'skin.png' }],
    meshes: [{ name: 'Item' }],
  });
}

async function fixtureContent(root: string) {
  const source = join(root, 'content');
  for (const [name, data] of Object.entries({
    'models/item.gltf': fixtureGltf(),
    'models/item.bin': 'BIN!',
    'models/skin.png': 'PNG',
    'animations/bank.gltf': JSON.stringify({
      asset: { version: '2.0' },
      animations: [{ name: 'Wave', channels: [] }],
    }),
  })) {
    const path = join(source, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  return metadataOnlyEngineContent(await buildEngineContentIndex({ sourceDir: source }));
}

test('C1 server preparation mounts metadata-only engine content and publishes references without copying bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-server-content-'));
  const worlds = join(root, 'worlds');
  try {
    await mkdir(worlds, { recursive: true });
    const engineContent = await fixtureContent(root);
    const model = 'engine:models/item.gltf';
    const modelDescriptor = engineContent.index.catalog.resources.find((d) => d.id === model)!;
    const zone = await decode(Bun.file('public/starter.inkforge'));
    zone.id = 'content-world';
    zone.entities = [];
    zone.prefabs = {};
    zone.scripts = {};
    zone.libraryRefs = [];
    const direct = entity('Bundled Model', { x: 4, z: 4 });
    direct.mesh = model;
    zone.entities.push(direct);
    zone.prefabs.embedded = {
      name: 'Bundled Prefab',
      nodes: [
        {
          id: 'root',
          name: 'Bundled Prefab',
          enabled: true,
          transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
          mesh: model,
          scripts: [],
          wires: [],
        },
      ],
    };
    await Bun.write(join(worlds, 'content-world.inkforge'), encode(zone));
    const prepared = await prepare(
      { id: 'content-world', file: 'content-world.inkforge' },
      { worldsDir: worlds, engineContent },
    );
    expect(prepared.engineContent).toEqual({
      id: 'engine:content',
      revision: engineContent.index.catalog.revision,
    });
    expect(prepared.zone.entities.find((e) => e.name === 'Bundled Model')?.mesh).toBe(model);
    expect(prepared.zone.prefabs.embedded.nodes[0].mesh).toBe(model);
    expect(prepared.catalogs.has('engine:content')).toBe(false);
    expect(prepared.downloads.has(modelDescriptor.sha256!)).toBe(false);
    const zonePackage = [...prepared.catalogs.values()].find((c) =>
      c.id.startsWith('world:packages/'),
    )!;
    expect(zonePackage.requires).toContainEqual({
      id: 'engine:content',
      revision: engineContent.index.catalog.revision,
    });
    expect(JSON.stringify(zonePackage)).not.toContain('models/item.gltf');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C1 server preparation rejects missing or non-model engine references with actionable diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-server-content-bad-'));
  const worlds = join(root, 'worlds');
  try {
    await mkdir(worlds, { recursive: true });
    const engineContent = await fixtureContent(root);
    const source = await decode(Bun.file('public/starter.inkforge'));
    source.id = 'bad-content';
    source.entities = [];
    source.prefabs = {};
    source.scripts = {};
    source.libraryRefs = [];
    const missing = entity('Missing Model', { x: 4, z: 4 });
    missing.mesh = 'engine:models/absent.gltf';
    const binary = entity('Binary Not Model', { x: 6, z: 4 });
    binary.mesh = 'engine:models/item.bin';
    const animationBank = entity('Animation Bank Not Model', { x: 8, z: 4 });
    animationBank.mesh = 'engine:animations/bank.gltf';
    source.entities.push(missing, binary, animationBank);
    await Bun.write(join(worlds, 'bad-content.inkforge'), encode(source));
    let caught: unknown;
    try {
      await prepare(
        { id: 'bad-content', file: 'bad-content.inkforge' },
        { worldsDir: worlds, engineContent },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    const diagnostics = (caught as ValidationError).diagnostics;
    expect(diagnostics.some((line) => line.includes('engine:models/absent.gltf'))).toBe(true);
    expect(diagnostics.some((line) => line.includes('engine:models/item.bin') && line.includes('binary, not a model'))).toBe(true);
    expect(
      diagnostics.some(
        (line) =>
          line.includes('engine:animations/bank.gltf') && line.includes('animation-only'),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C3 server preparation validates authored representation references including RPG defaults and prefab nodes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-server-representation-'));
  const worlds = join(root, 'worlds');
  try {
    await mkdir(worlds, { recursive: true });
    const engineContent = await fixtureContent(root);
    const source = await decode(Bun.file('public/starter.inkforge'));
    source.id = 'representation-bad';
    source.entities = [];
    source.prefabs = {};
    source.scripts = {};
    source.libraryRefs = [];
    const nodeEntity = entity('Bad Representation Entity', { x: 1, z: 1 });
    nodeEntity.representation = {
      base: 'engine:models/item.gltf',
      parts: [{ id: 'bad', mesh: 'engine:animations/bank.gltf' }],
    };
    source.entities.push(nodeEntity);
    source.prefabs.bad = {
      name: 'Bad Representation Prefab',
      nodes: [
        {
          id: 'root',
          name: 'Bad Representation Prefab',
          enabled: true,
          transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
          representation: { base: 'engine:models/absent.gltf' },
          scripts: [],
          wires: [],
        },
      ],
    };
    source.rpg = [
      'npcs:',
      '  bad_npc:',
      '    name: Bad NPC',
      '    representation:',
      '      base: engine:animations/bank.gltf',
      '',
    ].join('\n');
    await Bun.write(join(worlds, 'representation-bad.inkforge'), encode(source));
    let caught: unknown;
    try {
      await prepare(
        { id: 'representation-bad', file: 'representation-bad.inkforge' },
        { worldsDir: worlds, engineContent },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    const diagnostics = (caught as ValidationError).diagnostics;
    expect(
      diagnostics.some(
        (line) =>
          line.includes('representation-bad') ||
          line.includes('animation-only') ||
          line.includes('absent.gltf'),
      ),
    ).toBe(true);
    expect(
      diagnostics.some(
        (line) => line.includes('parts[0].mesh') && line.includes('animation-only'),
      ),
    ).toBe(true);
    expect(
      diagnostics.some(
        (line) => line.includes('rpg.npcs.bad_npc') && line.includes('animation-only'),
      ),
    ).toBe(true);
    expect(diagnostics.some((line) => line.includes('absent.gltf'))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C1 packaged server rejects missing or invalid engine content metadata while development may fall back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-server-content-load-'));
  const indexFile = join(root, 'content', 'index.json');
  try {
    const warnings: string[] = [];
    const devMissing = await loadServerEngineContent({
      indexFile,
      development: true,
      onFallback: (message) => warnings.push(message),
    });
    expect(devMissing.index.catalog.resources).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(indexFile);
    expect(warnings[0]).toContain('development fallback');

    await expect(
      loadServerEngineContent({ indexFile, development: false }),
    ).rejects.toThrow(/Engine content metadata index .* is missing or invalid/);

    await mkdir(dirname(indexFile), { recursive: true });
    await writeFile(indexFile, '{"schema":1,"catalog":{},"metadata":{}}');
    const devInvalid = await loadServerEngineContent({
      indexFile,
      development: true,
      onFallback: (message) => warnings.push(message),
    });
    expect(devInvalid.index.catalog.resources).toEqual([]);
    expect(warnings).toHaveLength(2);
    await expect(
      loadServerEngineContent({ indexFile, development: false }),
    ).rejects.toThrow(/Engine content metadata index .* is missing or invalid/);

    await rm(join(root, 'content'), { recursive: true, force: true });
    const fixture = await fixtureContent(root);
    await Bun.write(indexFile, JSON.stringify(fixture.index));
    const packaged = await loadServerEngineContent({ indexFile, development: false });
    expect(packaged.ref.revision).toBe(fixture.ref.revision);
    expect(packaged.index.catalog.resources.map((resource) => resource.id).sort()).toEqual([
      'engine:animations/bank.gltf',
      'engine:models/item.bin',
      'engine:models/item.gltf',
      'engine:models/skin.png',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R1 server preparation optionally verifies explicit packs through an authorized client scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-server-scope-'));
  const worlds = join(root, 'worlds');
  const packDir = join(root, 'pack');
  try {
    await mkdir(worlds, { recursive: true });
    await mkdir(packDir, { recursive: true });
    await writeFile(
      join(packDir, 'pack.yaml'),
      [
        'format: 1',
        'id: fixtures:scope-pack',
        'revision: "1"',
        'publisher: fixture.publisher',
        'access:',
        '  visibility: public',
        'resources:',
        '  - id: fixtures:scripts/client',
        '    revision: "1"',
        '    kind: script',
        '    audience: client',
        '    file: client.lua',
        '    dependencies: []',
        '',
      ].join('\n'),
    );
    await writeFile(join(packDir, 'client.lua'), 'return {}');
    const source = await decode(Bun.file('public/starter.inkforge'));
    source.id = 'scope-world';
    source.entities = [];
    source.prefabs = {};
    source.scripts = {};
    source.libraryRefs = [];
    await Bun.write(join(worlds, 'scope-world.inkforge'), encode(source));
    const engineContent = await fixtureContent(join(root, 'engine'));
    const trust = {
      publisher: 'fixture.publisher',
      namespaces: ['fixtures'],
    } as const;
    const allowedScope = new ContentScope({
      sources: [localPackSource({ id: 'pack', path: packDir, trust })],
    });
    const prepared = await prepare(
      { id: 'scope-world', file: 'scope-world.inkforge', packs: [packDir] },
      { worldsDir: worlds, engineContent, contentScope: allowedScope },
    );
    expect(prepared.catalogs.has('fixtures:scope-pack')).toBe(true);
    allowedScope.dispose();

    const deniedScope = new ContentScope({
      sources: [localPackSource({ id: 'pack', path: packDir, trust })],
      policy: { deniedCollections: [resourceId('fixtures:scope-pack')] },
    });
    let caught: unknown;
    try {
      await prepare(
        { id: 'scope-world', file: 'scope-world.inkforge', packs: [packDir] },
        { worldsDir: worlds, engineContent, contentScope: deniedScope },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    expect(
      (caught as ValidationError).diagnostics.some((line) =>
        line.includes('client content closure failed'),
      ),
    ).toBe(true);
    deniedScope.dispose();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
