import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkExternalNamespaces,
  contentPath,
  contentResourceId,
  reference,
  relativeContentPath,
  resolveResourceId,
  type Ref,
} from '../src/resources/catalog';
import {
  ENGINE_CONTENT_ID,
  emptyEngineContentIndex,
  engineContentCollection,
  engineContentMismatch,
  loadBundledEngineContent,
  metadataOnlyEngineContent,
  parseEngineContentIndexText,
} from '../src/resources/engineContent';
import {
  buildEngineContentIndex,
  readEngineContentIndexFile,
  writeEngineContentIndex,
} from '../src/resources/engineContentNode';
import { foundation } from '../src/resources/foundation';
import { clientLibrary, parseLibrary } from '../src/engine/gameplay/library';
import { clientZone, importContent } from '../src/resources/project';
import { publish, stageRevision } from '../src/resources/publication';
import { Resources } from '../src/resources/resolver';
import { decode, encode } from '../src/engine/world';
import { entity } from '../src/engine/scene';

function gltf(uri = 'body.bin', extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    asset: { version: '2.0', generator: 'Inkforge test fixture' },
    nodes: [{ name: 'root' }, { name: 'hand' }],
    meshes: [{ name: 'Body' }],
    skins: [{ joints: [0, 1] }],
    buffers: [{ uri, byteLength: 4 }],
    images: [{ uri: 'skin.png' }],
    accessors: [{ max: [1.5] }],
    animations: [
      {
        name: 'Walk_Loop',
        samplers: [{ input: 0, output: 0 }],
        channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
      },
    ],
    ...extra,
  });
}

function glb(document: Record<string, unknown>, binary = new Uint8Array([1, 2, 3, 4])) {
  const json = new TextEncoder().encode(JSON.stringify(document));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binLength = Math.ceil(binary.length / 4) * 4;
  const bytes = new Uint8Array(12 + 8 + jsonLength + 8 + binLength);
  const view = new DataView(bytes.buffer);
  bytes.set([0x67, 0x6c, 0x54, 0x46], 0);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20, 20 + jsonLength);
  bytes.set(json, 20);
  const binOffset = 20 + jsonLength;
  view.setUint32(binOffset, binLength, true);
  view.setUint32(binOffset + 4, 0x004e4942, true);
  bytes.set(binary, binOffset + 8);
  return bytes;
}

async function writeFixture(root: string) {
  const files: Record<string, string | Uint8Array> = {
    'models/character/body.gltf': gltf(),
    'models/character/body.bin': 'BIN!',
    'models/character/skin.png': 'PNG',
    'models/character/embedded.gltf': JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'data:application/octet-stream;base64,AA==', byteLength: 1 }],
      images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }],
      accessors: [{ max: [0.75] }],
      animations: [
        {
          name: 'OneShot',
          samplers: [{ input: 0, output: 0 }],
          channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        },
      ],
    }),
    'animations/Walk.glb': glb({
      asset: { version: '2.0', generator: 'fixture' },
      buffers: [{ byteLength: 4 }],
      accessors: [{ max: [2] }],
      nodes: [{ name: 'root' }, { name: 'hand' }],
      skins: [{ joints: [0, 1] }],
      animations: [
        {
          name: 'Idle_Loop',
          samplers: [{ input: 0, output: 0 }],
          channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
        },
      ],
    }),
    'text/readme.txt': 'unused reference text',
  };
  for (const [relative, data] of Object.entries(files)) {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  return files;
}

test('C1 engine content performs deterministic recursive indexing with canonical paths and dependencies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-content-'));
  const source = join(root, 'content');
  const output = join(root, 'content.index.json');
  try {
    await writeFixture(source);
    const first = await writeEngineContentIndex({ sourceDir: source, outputFile: output });
    expect(first.changed).toBe(true);
    expect(first.index.catalog.id).toBe(ENGINE_CONTENT_ID);
    const ids = first.index.catalog.resources.map((d) => d.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain('engine:models/character/body.gltf');
    expect(ids).toContain('engine:models/character/body.bin');
    expect(ids).toContain('engine:models/character/skin.png');
    expect(ids).toContain('engine:models/character/embedded.gltf');
    expect(ids).toContain('engine:animations/Walk.glb');
    expect(ids).toContain('engine:text/readme.txt');
    expect(ids.some((id) => id.endsWith('index.json'))).toBe(false);

    const model = first.index.catalog.resources.find(
      (d) => d.id === 'engine:models/character/body.gltf',
    )!;
    const bin = first.index.catalog.resources.find(
      (d) => d.id === 'engine:models/character/body.bin',
    )!;
    expect(model.kind).toBe('model');
    expect(bin.kind).toBe('binary');
    expect(model.dependencies.map((d) => d.id)).toEqual([
      'engine:models/character/body.bin',
      'engine:models/character/skin.png',
    ]);
    expect(model.dependencies[0]).toMatchObject({
      id: bin.id,
      revision: bin.revision,
      sha256: bin.sha256,
    });
    expect(model.dependencies.every((d) => d.sha256 && d.sha256.length === 64)).toBe(true);
    expect(first.index.metadata[model.id]).toMatchObject({
      revision: model.revision,
      sha256: model.sha256,
      format: 'gltf',
      mediaType: 'model/gltf+json',
    });
    expect(first.index.metadata[model.id]?.gltf).toMatchObject({
      version: 2,
      counts: { buffers: 1, images: 1, meshes: 1, skins: 1, animations: 1 },
      clips: [{ name: 'Walk_Loop', duration: 1.5, channels: 1 }],
      skeletons: [['root', 'hand']],
      embedded: { buffers: 0, images: 0 },
    });
    const embedded = first.index.metadata['engine:models/character/embedded.gltf'];
    expect(embedded?.gltf?.embedded).toEqual({ buffers: 1, images: 1 });
    expect(embedded?.gltf?.clips).toEqual([{ name: 'OneShot', duration: 0.75, channels: 1 }]);
    const glbEntry = first.index.metadata['engine:animations/Walk.glb'];
    expect(glbEntry?.format).toBe('glb');
    expect(glbEntry?.gltf?.embedded).toEqual({ buffers: 1, images: 0 });
    expect(glbEntry?.gltf?.clips).toEqual([{ name: 'Idle_Loop', duration: 2, channels: 1 }]);

    expect(resolveResourceId('engine://models/character/body.gltf')).toBe(
      'engine:models/character/body.gltf',
    );
    expect(contentPath('engine:models/character/body.gltf')).toBe(
      'engine://models/character/body.gltf',
    );
    expect(contentPath('engine://models/character/body.gltf')).toBe(
      'engine://models/character/body.gltf',
    );
    expect(relativeContentPath('engine://models/character/body.gltf')).toBe(
      'models/character/body.gltf',
    );
    expect(contentResourceId('models/character/body.gltf')).toBe(
      'engine:models/character/body.gltf',
    );
    for (const invalid of [
      'engine://models/../secret.gltf',
      'engine://models//secret.gltf',
      'engine://models/body.gltf?x=1',
      'engine://models/body.gltf#frag',
      'engine://models\\body.gltf',
      'engine:///models/body.gltf',
      'engine://',
      'https://example.com/body.gltf',
    ]) {
      expect(() => resolveResourceId(invalid)).toThrow();
    }
    expect(() => contentPath('other:models/body.gltf')).toThrow(/Not an engine content/);

    const second = await writeEngineContentIndex({ sourceDir: source, outputFile: output });
    expect(second.changed).toBe(false);
    expect(second.index.catalog.revision).toBe(first.index.catalog.revision);
    expect(await readEngineContentIndexFile(output)).toEqual(first.index);

    // The generated index is ignored even when it lives inside the scanned source tree.
    const inside = join(source, 'state/index.json');
    await writeEngineContentIndex({ sourceDir: source, outputFile: inside });
    const afterInside = await buildEngineContentIndex({ sourceDir: source, outputFile: inside });
    expect(afterInside.catalog.resources.some((d) => d.id.includes('index'))).toBe(false);
    expect(afterInside.catalog.resources).toHaveLength(first.index.catalog.resources.length);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C1 modification, removal and rename update revisions and dependency hashes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-content-change-'));
  const source = join(root, 'content');
  try {
    await writeFixture(source);
    const before = await buildEngineContentIndex({ sourceDir: source });
    await writeFile(join(source, 'models/character/skin.png'), 'PNX');
    const modified = await buildEngineContentIndex({ sourceDir: source });
    expect(modified.catalog.revision).not.toBe(before.catalog.revision);
    const oldSkin = before.catalog.resources.find((d) => d.id.endsWith('skin.png'))!;
    const newSkin = modified.catalog.resources.find((d) => d.id.endsWith('skin.png'))!;
    expect(newSkin.sha256).not.toBe(oldSkin.sha256);
    expect(newSkin.revision).not.toBe(oldSkin.revision);
    const modifiedModel = modified.metadata['engine:models/character/body.gltf']!;
    const modifiedDeps = modified.catalog.resources.find(
      (d) => d.id === 'engine:models/character/body.gltf',
    )!.dependencies;
    expect(modifiedDeps.find((d) => d.id === newSkin.id)?.sha256).toBe(newSkin.sha256);
    expect(JSON.stringify(modifiedModel)).not.toContain(oldSkin.sha256!);

    await rm(join(source, 'animations/Walk.glb'));
    const removed = await buildEngineContentIndex({ sourceDir: source });
    expect(removed.catalog.resources.some((d) => d.id === 'engine:animations/Walk.glb')).toBe(
      false,
    );
    expect(removed.metadata['engine:animations/Walk.glb']).toBeUndefined();
    expect(removed.catalog.revision).not.toBe(modified.catalog.revision);

    await renameFile(
      join(source, 'models/character/skin.png'),
      join(source, 'models/character/hide.png'),
    );
    await writeFile(join(source, 'models/character/body.gltf'), gltf('body.bin').replace('skin.png', 'hide.png'));
    const renamed = await buildEngineContentIndex({ sourceDir: source });
    expect(renamed.catalog.resources.some((d) => d.id.endsWith('skin.png'))).toBe(false);
    expect(renamed.catalog.resources.some((d) => d.id.endsWith('hide.png'))).toBe(true);
    expect(renamed.catalog.revision).not.toBe(removed.catalog.revision);

    // An old index cannot silently accept changed bytes with the old descriptor digest.
    const oldBlobs = new Map<string, Uint8Array>([
      ['models/character/body.gltf', new TextEncoder().encode(gltf())],
      ['models/character/body.bin', new TextEncoder().encode('BIN!')],
      ['models/character/skin.png', new TextEncoder().encode('PNX')],
    ]);
    const oldIndex = await readEngineContentIndexFromValue(before);
    const check = new Resources();
    check.mount(
      engineContentCollection(
        oldIndex,
        async (path) => new Blob([oldBlobs.get(path)! as unknown as BlobPart]),
      ),
    );
    await expect(
      check.resolve('engine://models/character/body.gltf'),
    ).rejects.toThrow(/Hash mismatch/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function renameFile(from: string, to: string) {
  const { rename } = await import('node:fs/promises');
  await rename(from, to);
}

async function readEngineContentIndexFromValue(index: unknown) {
  const parsed = await parseEngineContentIndexText(JSON.stringify(index));
  return parsed;
}

test('C1 malformed glTF dependencies, path traversal, remote URIs and corrupt binaries fail actionably', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-content-bad-'));
  const source = join(root, 'content');
  try {
    await writeFixture(source);
    const modelPath = join(source, 'models/character/body.gltf');
    const cases: Array<[string, string, RegExp]> = [
      ['remote', gltf('https://example.com/body.bin'), /Unsupported external/],
      ['protocol-relative', gltf('//cdn.example/body.bin'), /Unsupported external/],
      ['absolute', gltf('/tmp/body.bin'), /Unsupported external/],
      ['backslash', gltf('..\\body.bin'), /Unsupported external/],
      ['query', gltf('body.bin?version=1'), /Unsupported external/],
      ['traversal', gltf('../escape.bin'), /Invalid relative/],
      ['encoded-traversal', gltf('%2e%2e/escape.bin'), /Invalid relative/],
      ['nested-traversal', gltf('sub/../../escape.bin'), /Invalid relative/],
      ['bad-data-uri', gltf('data:application/octet-stream;base64,***'), /Malformed base64/],
      ['missing', gltf('missing.bin'), /dependency missing/],
    ];
    for (const [_name, content, pattern] of cases) {
      await writeFile(modelPath, content);
      await expect(buildEngineContentIndex({ sourceDir: source })).rejects.toThrow(pattern);
    }
    await writeFile(modelPath, gltf('missing.bin'));
    await expect(buildEngineContentIndex({ sourceDir: source })).rejects.toThrow(
      /models\/character\/body\.gltf.*missing\.bin/,
    );
    await writeFile(modelPath, '{"asset":');
    await expect(buildEngineContentIndex({ sourceDir: source })).rejects.toThrow(/Malformed glTF/);
    await writeFile(join(source, 'models/character/bad.glb'), new Uint8Array([1, 2, 3]));
    await writeFile(modelPath, gltf());
    await expect(buildEngineContentIndex({ sourceDir: source })).rejects.toThrow(/Truncated GLB|Invalid GLB/);
    await rm(join(source, 'models/character/bad.glb'));
    await writeFile(join(source, 'bad file.gltf'), gltf());
    await expect(buildEngineContentIndex({ sourceDir: source })).rejects.toThrow(/valid resource path/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C1 content is lazy, cached, integrity checked and metadata-only on servers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-content-runtime-'));
  const source = join(root, 'content');
  try {
    const files = await writeFixture(source);
    const index = await buildEngineContentIndex({ sourceDir: source });
    const blobs = new Map<string, Blob>();
    for (const [path, data] of Object.entries(files)) {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      blobs.set(path, new Blob([bytes as unknown as BlobPart]));
    }
    const reads: string[] = [];
    const resources = new Resources();
    resources.mount(
      await foundation(),
    );
    resources.mount(
      engineContentCollection(index, async (path) => {
        reads.push(path);
        return blobs.get(path)!;
      }),
    );
    const virtual = contentPath('engine:models/character/body.gltf');
    expect(reads).toEqual([]);
    expect(resources.plan(virtual).map((d) => d.id)).toEqual([
      'engine:models/character/body.bin',
      'engine:models/character/skin.png',
      'engine:models/character/body.gltf',
    ]);
    expect(reads).toEqual([]);
    expect(resources.describe(virtual).id).toBe('engine:models/character/body.gltf');
    expect(await (await resources.read(virtual)).text()).toBe(gltf());
    expect(reads).toEqual(['models/character/body.gltf']);
    await resources.resolve(virtual);
    expect(reads.sort()).toEqual([
      'models/character/body.bin',
      'models/character/body.gltf',
      'models/character/skin.png',
    ]);
    await resources.resolve(virtual);
    expect(reads).toHaveLength(3);
    expect(resources.catalog('engine:content')?.revision).toBe(index.catalog.revision);
    expect(resources.collection('engine:content')?.catalog.id).toBe('engine:content');

    const server = metadataOnlyEngineContent(index);
    const metadata = new Resources('server');
    metadata.mount(server.collection);
    expect(metadata.describe(virtual).kind).toBe('model');
    expect(metadata.plan(virtual).map((d) => d.id)).toContain('engine:models/character/body.bin');
    await expect(metadata.read(virtual)).rejects.toThrow(/metadata-only/);

    const fetched: string[] = [];
    const fetcher = async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      if (url === '/content.index.json') {
        return new Response(JSON.stringify(index), { status: 200 });
      }
      if (url.startsWith('/content/')) {
        const path = decodeURIComponent(url.slice('/content/'.length));
        const blob = blobs.get(path);
        return blob ? new Response(blob, { status: 200 }) : new Response('missing', { status: 404 });
      }
      return new Response('missing', { status: 404 });
    };
    const bundled = await loadBundledEngineContent({ fetcher });
    expect(bundled.ref).toMatchObject({
      id: 'engine:content',
      revision: index.catalog.revision,
    });
    expect(fetched).toEqual(['/content.index.json']);
    const client = new Resources();
    client.mount(bundled.collection);
    expect(await (await client.read('engine://models/character/skin.png')).text()).toBe('PNG');
    expect(fetched).toContain('/content/models/character/skin.png');
    const missing = engineContentCollection(index, async () => {
      throw Error('Bundled engine content missing for engine://models/character/body.bin (404)');
    });
    const missingResources = new Resources();
    missingResources.mount(missing);
    await expect(missingResources.read('engine://models/character/body.bin')).rejects.toThrow(
      /Bundled engine content missing for engine:\/\/models\/character\/body\.bin/,
    );

    await expect(
      loadBundledEngineContent({
        fetcher: async () => new Response('missing', { status: 404 }),
      }),
    ).rejects.toThrow(/content index unavailable/);

    // Metadata/index tampering is detected against the bound collection revision.
    const tampered = JSON.parse(JSON.stringify(index)) as {
      schema: 1;
      catalog: (typeof index)['catalog'];
      metadata: Record<string, { sha256: string; revision: string; format: string; mediaType: string; gltf?: unknown }>;
    };
    tampered.metadata['engine:models/character/body.gltf'] = {
      ...tampered.metadata['engine:models/character/body.gltf'],
      format: 'unknown',
    };
    await expect(parseEngineContentIndexText(JSON.stringify(tampered))).rejects.toThrow(
      /revision mismatch|glTF metadata mismatch/,
    );
    const wrongDigest = JSON.parse(JSON.stringify(index)) as typeof index;
    (wrongDigest.metadata['engine:models/character/body.bin'] as { sha256: string }).sha256 =
      '0'.repeat(64);
    await expect(parseEngineContentIndexText(JSON.stringify(wrongDigest))).rejects.toThrow(
      /does not match resource identity/,
    );
    expect(await emptyEngineContentIndex()).toMatchObject({
      schema: 1,
      catalog: { id: 'engine:content', resources: [] },
      metadata: {},
    });
    expect(
      engineContentMismatch(
        { id: 'engine:content', revision: 'a' },
        { id: 'engine:content', revision: 'b' },
      ),
    ).toMatch(/incompatible.*client a.*server b/i);
    expect(
      engineContentMismatch(undefined, { id: 'engine:content', revision: 'b' }),
    ).toMatch(/missing/i);
    expect(
      engineContentMismatch(
        { id: 'engine:content', revision: 'a' },
        { id: 'engine:content', revision: 'a' },
      ),
    ).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C1 engine references survive publication and serialization without copying bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-content-publish-'));
  const source = join(root, 'content');
  try {
    await writeFixture(source);
    const index = await buildEngineContentIndex({ sourceDir: source });
    const engine = metadataOnlyEngineContent(index);
    const modelId = 'engine:models/character/body.gltf' as const;
    const modelDescriptor = index.catalog.resources.find((d) => d.id === modelId)!;
    const modelRef: Ref = reference(modelDescriptor);
    const prefab = {
      name: 'Fixture Body',
      nodes: [
        {
          id: 'body',
          name: 'Body',
          enabled: true,
          transform: { x: 1, y: 0, z: 2, pitch: 0, yaw: 0, roll: 0, scale: 1 },
          mesh: modelId,
          scripts: [],
          wires: [],
        },
      ],
    };
    const prefabCollection = await publish(
      { id: 'test:engine-ref-pack', revision: '1' },
      [
        {
          id: 'test:prefabs/body',
          revision: '1',
          kind: 'prefab',
          audience: 'client',
          dependencies: [modelRef],
          data: new Blob([JSON.stringify(prefab)]),
        },
      ],
      [engine.ref],
    );
    const resources = new Resources();
    resources.mount(await foundation());
    resources.mount(engine.collection);
    resources.mount(prefabCollection);
    const staged = await stageRevision(prefabCollection, [engine.collection]);
    const stagedPrefab = staged.catalog.resources.find((d) => d.id === 'test:prefabs/body')!;
    expect(await (await staged.read(stagedPrefab)).text()).toContain(modelId);
    const zone = await decode(Bun.file('public/starter.inkforge'));
    zone.entities = [];
    zone.prefabs = {};
    zone.libraryRefs = [];
    zone.scripts = {};
    const content = await importContent(zone, resources, 'test:prefabs/body');
    expect(content.prefabs?.['test:prefabs/body']?.nodes[0]?.mesh).toBe(modelId);
    expect(content.imports?.['test:prefabs/body']).toBeDefined();
    expect(content.imports?.[modelId]).toBeUndefined();
    expect(content.assets?.[modelId]).toBeUndefined();
    await expect(importContent(zone, resources, modelId)).rejects.toThrow(
      /cannot be imported into authored content/,
    );

    const direct = entity('Direct Engine Model', { x: 3, z: 4 });
    direct.mesh = modelId;
    zone.entities = [direct];
    zone.prefabs = { ...zone.prefabs, ...(content.prefabs ?? {}) };
    const restored = await decode(encode(zone));
    expect(restored.entities[0]?.mesh).toBe(modelId);
    expect(restored.prefabs['test:prefabs/body']?.nodes[0]?.mesh).toBe(modelId);
    const projected = await decode(clientZone({ ...zone, imports: { ...content.imports } }));
    expect(projected.entities[0]?.mesh).toBe(modelId);
    expect(projected.prefabs['test:prefabs/body']?.nodes[0]?.mesh).toBe(modelId);

    const library = parseLibrary(
      JSON.stringify({
        version: 1,
        rpg: '{}',
        prefabs: { body: prefab },
      }),
    );
    const shared = clientLibrary(library);
    expect(shared.prefabs?.body.nodes[0]?.mesh).toBe(modelId);

    expect(() =>
      checkExternalNamespaces({
        format: 1,
        id: ENGINE_CONTENT_ID,
        revision: '1',
        requires: [],
        resources: [],
      }),
    ).toThrow(/Reserved namespace/);
    expect(() =>
      checkExternalNamespaces({
        format: 1,
        id: 'test:pack',
        revision: '1',
        requires: [],
        resources: [
          {
            id: modelId,
            revision: '1',
            kind: 'model',
            audience: 'client',
            dependencies: [],
          },
        ],
      }),
    ).toThrow(/Reserved namespace/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('C1 bundled LunarRay reference content index is complete and dependency-closed', async () => {
  const index = await readEngineContentIndexFile('public/content.index.json');
  expect(index.catalog.resources).toHaveLength(110);
  const byId = new Map(index.catalog.resources.map((d) => [d.id, d]));
  expect(byId.get('engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf')?.kind).toBe('model');
  expect(byId.get('engine:models/characters/SuperheroBase/Superhero_Male_FullBody.bin')?.kind).toBe('binary');
  expect(byId.get('engine:models/characters/SuperheroBase/T_Eye_Brown.png')?.kind).toBe('texture');
  expect(
    byId.get('engine:models/characters/Clothing/Modular_Parts/Female_Ranger_Body.gltf')?.kind,
  ).toBe('model');
  expect(
    byId.get('engine:models/characters/Clothing/Modular_Parts/Male_Peasant_Body.gltf')?.kind,
  ).toBe('model');
  expect(
    byId.get('engine:models/characters/Clothing/Outfits/Female_Ranger.gltf')?.kind,
  ).toBe('model');
  expect(byId.get('engine:animations/characters/UAL1_Standard.glb')?.kind).toBe('model');
  expect(byId.get('engine:animations/characters/UAL2_Standard.glb')?.kind).toBe('model');
  const body = byId.get('engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf')!;
  expect(body.dependencies.map((d) => d.id)).toEqual(
    expect.arrayContaining([
      'engine:models/characters/SuperheroBase/Superhero_Male_FullBody.bin',
      'engine:models/characters/SuperheroBase/T_Eye_Brown.png',
    ]),
  );
  expect(body.dependencies).toHaveLength(8);
  for (const descriptor of index.catalog.resources) {
    for (const dep of descriptor.dependencies) {
      expect(byId.has(dep.id)).toBe(true);
      expect(byId.get(dep.id)?.sha256).toBe(dep.sha256);
    }
  }
  const ual1 = index.metadata['engine:animations/characters/UAL1_Standard.glb']?.gltf;
  const ual2 = index.metadata['engine:animations/characters/UAL2_Standard.glb']?.gltf;
  expect(ual1?.clips).toHaveLength(43);
  expect(ual2?.clips).toHaveLength(43);
  expect(ual1?.skeletons[0]).toHaveLength(65);
  expect(ual2?.skeletons[0]).toHaveLength(65);
  expect(ual1?.capabilities).toMatchObject({
    renderable: false,
    animationOnly: true,
    skinned: false,
    static: false,
    clipCount: 43,
    jointCount: 65,
  });
  expect(ual2?.capabilities).toMatchObject({
    renderable: false,
    animationOnly: true,
    clipCount: 43,
    jointCount: 65,
  });
  expect(index.metadata[body.id]?.gltf?.capabilities).toMatchObject({
    renderable: true,
    animationOnly: false,
    skinned: true,
    static: false,
    jointCount: 65,
  });
});

test('C1 index writer and manifest digest remain deterministic across generated output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-content-json-'));
  const source = join(root, 'content');
  const output = join(root, 'out/index.json');
  try {
    const empty = await buildEngineContentIndex({ sourceDir: join(root, 'absent') });
    expect(empty.catalog.resources).toEqual([]);
    for (const [relative, text] of Object.entries({
      'readme.txt': 'hello',
      'blob.bin': 'abc',
      'image.jpg': 'jpeg',
    })) {
      const path = join(source, relative);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    }
    const first = await writeEngineContentIndex({ sourceDir: source, outputFile: output });
    const raw = JSON.parse(await readFile(output, 'utf8'));
    const parsed = await parseEngineContentIndexText(JSON.stringify(raw));
    expect(parsed.catalog.revision).toBe(first.index.catalog.revision);
    expect(parsed.catalog.resources.map((d) => d.kind)).toEqual([
      'binary',
      'texture',
      'content',
    ]);
    expect(raw.catalog.resources.every((d: { sha256?: string }) => /^[0-9a-f]{64}$/.test(d.sha256 ?? ''))).toBe(true);
    const second = await writeEngineContentIndex({ sourceDir: source, outputFile: output });
    expect(second.changed).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
