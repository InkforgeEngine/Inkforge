import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  collection,
  matches,
  reference,
  resolveResourceId,
  resourceId,
  sha256,
  validateCatalog,
  validateResourceCapabilities,
  type Catalog,
  type Collection,
  type Descriptor,
  type Draft,
  type Ref,
  type ResourceCapabilities,
  type ResourceId,
} from '../src/resources/catalog';
import { capabilitiesEqual, capabilitiesForBlob, verifyDescriptorCapabilities } from '../src/resources/capabilities';
import {
  collectionSource,
  createContentSource,
  httpPublisherSource,
  localPackSource,
  parseContentSourceConfigs,
  validateSourceTrust,
  validateTrustedSources,
  type ContentSource,
  type SourceTrust,
} from '../src/resources/sources';
import {
  ContentScope,
  collectionAccessDecision,
  memoryCacheStore,
} from '../src/resources/contentScope';
import { writeStaticPublisher } from '../src/resources/staticPublisher';
import { openPack, writePack } from '../src/resources/zip';
import { openDirectoryPack } from '../src/resources/directory';
import { publish, stageRevision } from '../src/resources/publication';
import { Resources, ResourceSharedCache } from '../src/resources/resolver';
import { DownloadCache } from '../src/resources/cache';
import {
  emptyEngineContentRuntime,
  parseEngineContentIndexText,
} from '../src/resources/engineContent';
import { readEngineContentIndexFile } from '../src/resources/engineContentNode';
import { modelEntriesFromDescriptors } from '../src/editor/modelPickerData';

const PUBLISHER = 'publisher.example';
const NAMESPACE = 'pubdemo';

function gltfDocument(
  options: {
    generator?: string;
    bin?: string;
    image?: string;
    animated?: boolean;
    skinned?: boolean;
  } = {},
): string {
  const doc: Record<string, unknown> = {
    asset: { version: '2.0', generator: options.generator ?? 'inkforge-r1-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'root', children: [1] }, { name: 'hand' }],
    meshes: [{ name: 'Body', primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [-0.5, 0, 0],
        max: [0.5, 1, 0],
        maxTime: 0.5,
      },
    ],
    buffers: [{ uri: options.bin ?? 'hero.bin', byteLength: 4 }],
    images: [{ uri: options.image ?? 'skin.png' }],
  };
  if (options.skinned !== false) doc.skins = [{ joints: [0, 1] }];
  if (options.animated !== false) {
    doc.animations = [
      {
        name: 'Idle',
        samplers: [{ input: 0, output: 0 }],
        channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
      },
    ];
  }
  return JSON.stringify(doc);
}

async function makeLazyCollection(options: {
  collectionRevision?: string;
  modelRevision?: string;
  generator?: string;
  bin?: string;
  skin?: string;
  access?: Catalog['access'];
  title?: string;
  publisher?: string;
  dependencies?: (base: {
    namespace: string;
    modelBlob: Blob;
    modelId: ResourceId;
    modelDeps: Ref[];
  }) => Ref[];
} = {}): Promise<{
  collection: Collection;
  catalog: Catalog;
  modelId: ResourceId;
  modelBlob: Blob;
  binId: ResourceId;
  skinId: ResourceId;
  collectionRef: Ref;
}> {
  const namespace = NAMESPACE;
  const modelId = resourceId(`${namespace}:models/hero.gltf`);
  const binId = resourceId(`${namespace}:models/hero.bin`);
  const skinId = resourceId(`${namespace}:textures/skin.png`);
  const binBlob = new Blob([options.bin ?? 'BIN1']);
  const skinBlob = new Blob([options.skin ?? 'PNG1']);
  const modelBlob = new Blob([
    JSON.stringify({
      ...JSON.parse(gltfDocument({ generator: options.generator ?? 'inkforge-r1-test' })),
    }),
  ]);
  const binRevision = options.collectionRevision === 'r2' ? '2' : '1';
  const skinRevision = '1';
  const modelRevision = options.modelRevision ?? (options.collectionRevision === 'r2' ? '2' : '1');
  const binSha = await sha256(binBlob);
  const skinSha = await sha256(skinBlob);
  const modelDeps: Ref[] = [
    { id: binId, revision: binRevision, sha256: binSha },
    { id: skinId, revision: skinRevision, sha256: skinSha },
  ];
  const deps = options.dependencies
    ? options.dependencies({ namespace, modelBlob, modelId, modelDeps })
    : modelDeps;
  const drafts: Draft[] = [
    {
      id: modelId,
      revision: modelRevision,
      kind: 'model',
      audience: 'client',
      dependencies: deps,
      data: modelBlob,
    },
    {
      id: binId,
      revision: binRevision,
      kind: 'binary',
      audience: 'client',
      dependencies: [],
      data: binBlob,
    },
    {
      id: skinId,
      revision: skinRevision,
      kind: 'texture',
      audience: 'client',
      dependencies: [],
      data: skinBlob,
    },
  ];
  const catalog = await publish(
    {
      id: resourceId(`${namespace}:characters`),
      revision: options.collectionRevision ?? 'r1',
    },
    drafts,
    [],
    {
      publisher: options.publisher ?? PUBLISHER,
      title: options.title ?? 'Demo character collection',
      access: options.access ?? { visibility: 'public' },
    },
  );
  return {
    collection: catalog,
    catalog: catalog.catalog,
    modelId,
    modelBlob,
    binId,
    skinId,
    collectionRef: reference(catalog.catalog),
  };
}

async function writeSyntheticPack(root: string, zip = false) {
  const dir = join(root, 'pack');
  await mkdir(join(dir, 'models'), { recursive: true });
  await writeFile(join(dir, 'models', 'hero.gltf'), gltfDocument());
  await writeFile(join(dir, 'models', 'hero.bin'), 'PACKBIN');
  await writeFile(join(dir, 'models', 'skin.png'), 'PACKPNG');
  const packYaml = [
    'format: 1',
    'id: pubdemo:pack',
    'revision: "r1"',
    `publisher: ${PUBLISHER}`,
    'title: Packaged character',
    'access:',
    '  visibility: public',
    'resources:',
    '  - id: pubdemo:models/hero.gltf',
    '    revision: "1"',
    '    kind: model',
    '    audience: client',
    '    file: models/hero.gltf',
    '    dependencies:',
    '      - { id: "pubdemo:models/hero.bin", revision: "1" }',
    '      - { id: "pubdemo:models/skin.png", revision: "1" }',
    '  - id: pubdemo:models/hero.bin',
    '    revision: "1"',
    '    kind: binary',
    '    audience: client',
    '    file: models/hero.bin',
    '    dependencies: []',
    '  - id: pubdemo:models/skin.png',
    '    revision: "1"',
    '    kind: texture',
    '    audience: client',
    '    file: models/skin.png',
    '    dependencies: []',
    '',
  ].join('\n');
  await writeFile(join(dir, 'pack.yaml'), packYaml);
  if (!zip) return dir;
  const source = await openDirectoryPack(dir);
  const archive = await writePack(source);
  const zipPath = join(root, 'pack.zip');
  await writeFile(zipPath, new Uint8Array(await archive.arrayBuffer()));
  return zipPath;
}

interface TestServer {
  url: string;
  requests: string[];
  stop(): void;
}

async function serveStatic(root: string, routes?: (pathname: string) => Response | undefined): Promise<TestServer> {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      const special = routes?.(pathname);
      if (special) return special;
      let relative: string;
      try {
        relative = decodeURIComponent(pathname.replace(/^\/+/, ''));
      } catch {
        return new Response('bad path', { status: 400 });
      }
      if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
        return new Response('not found', { status: 404 });
      }
      const file = Bun.file(join(root, relative));
      if (!(await file.exists())) return new Response('not found', { status: 404 });
      return new Response(file);
    },
  });
  const port = server.port;
  if (typeof port !== 'number') throw Error('Test HTTP server did not bind a port');
  return {
    url: `http://127.0.0.1:${port}/`,
    requests,
    stop: () => server.stop(true),
  };
}

async function actualModelCollection(): Promise<{
  collection: Collection;
  modelId: ResourceId;
  modelDescriptor: Descriptor;
  engineIndex: Awaited<ReturnType<typeof parseEngineContentIndexText>>;
  engineModelId: ResourceId;
}> {
  const engineIndex = await readEngineContentIndexFile('public/content.index.json');
  const engineModelId = resourceId(
    'engine:models/characters/SuperheroBase/Hair_SimpleParted.gltf',
  );
  const base = 'engine:models/characters/SuperheroBase/';
  const wanted = [
    base + 'Hair_SimpleParted.gltf',
    base + 'Hair_SimpleParted.bin',
    base + 'T_Hair_1_BaseColor.png',
    base + 'T_Hair_1_Normal.png',
  ];
  const mapId = (id: string) => resourceId(id.replace('engine:', `${NAMESPACE}:`));
  const drafts: Draft[] = [];
  for (const id of wanted) {
    const descriptor = engineIndex.catalog.resources.find((entry) => entry.id === id)!;
    const relative = id.slice('engine:'.length);
    const data = new Blob([await Bun.file(join('public/content', relative)).arrayBuffer()]);
    drafts.push({
      id: mapId(id),
      revision: descriptor.revision,
      kind: descriptor.kind,
      audience: 'client',
      dependencies: descriptor.dependencies.map((dep) => ({
        ...dep,
        id: mapId(dep.id),
      })),
      data,
    });
  }
  const collection = await publish(
    { id: resourceId(`${NAMESPACE}:actual-characters`), revision: 'r1' },
    drafts,
    [],
    {
      publisher: PUBLISHER,
      title: 'Independent skeletal character publisher',
      description: 'Actual bundled skeletal model and dependencies under an independent identity',
      access: { visibility: 'public' },
    },
  );
  const modelId = mapId(engineModelId);
  return {
    collection,
    modelId,
    modelDescriptor: collection.catalog.resources.find((d) => d.id === modelId)!,
    engineIndex,
    engineModelId,
  };
}

test('catalog metadata, publisher authority and generalized capability binding', async () => {
  const modelBlob = new Blob([gltfDocument()]);
  const binBlob = new Blob(['BIN1']);
  const binSha = await sha256(binBlob);
  const collection = await publish(
    { id: resourceId('pubdemo:capabilities'), revision: '1' },
    [
      {
        id: resourceId('pubdemo:models/hero.gltf'),
        revision: '1',
        kind: 'model',
        audience: 'client',
        dependencies: [{ id: resourceId('pubdemo:models/hero.bin'), revision: '1', sha256: binSha }],
        data: modelBlob,
      },
      {
        id: resourceId('pubdemo:models/hero.bin'),
        revision: '1',
        kind: 'binary',
        audience: 'client',
        dependencies: [],
        data: binBlob,
      },
    ],
    [],
    { publisher: PUBLISHER, access: { visibility: 'public' }, title: 'Capabilities' },
  );
  expect(collection.catalog.publisher).toBe(PUBLISHER);
  expect(collection.catalog.access).toEqual({ visibility: 'public' });
  const model = collection.catalog.resources.find((d) => d.id === 'pubdemo:models/hero.gltf')!;
  expect(model.capabilities?.format).toBe('gltf');
  expect(model.capabilities?.gltf?.capabilities).toMatchObject({
    renderable: true,
    skinned: true,
    animationOnly: false,
    jointCount: 2,
  });
  expect(model.capabilities?.gltf?.skeletonParents).toEqual([[null, 'root']]);
  expect(model.capabilities?.gltf?.bounds).toEqual({
    min: [-0.5, 0, 0],
    max: [0.5, 1, 0],
  });
  expect(model.capabilities?.gltf?.clips).toEqual([{ name: 'Idle', duration: 0.5, channels: 1 }]);

  // Publisher-supplied capability claims must match the immutable payload.
  await expect(
    publish(
      { id: resourceId('pubdemo:bad-claims'), revision: '1' },
      [
        {
          id: resourceId('pubdemo:models/bad.gltf'),
          revision: '1',
          kind: 'model',
          audience: 'client',
          dependencies: [],
          capabilities: {
            format: 'gltf',
            mediaType: 'model/gltf+json',
            gltf: {
              ...model.capabilities!.gltf!,
              capabilities: { ...model.capabilities!.gltf!.capabilities, skinned: false, static: true },
            },
          },
          data: modelBlob,
        },
      ],
    ),
  ).rejects.toThrow(/Capability metadata mismatch|Invalid model capabilities/);

  for (const bad of [
    { format: 1, id: 'pubdemo:x', revision: '1', requires: [], resources: [], publisher: 'BAD PUBLISHER' },
    {
      format: 1,
      id: 'pubdemo:x',
      revision: '1',
      requires: [],
      resources: [],
      access: { visibility: 'hidden' },
    },
    {
      format: 1,
      id: 'pubdemo:x',
      revision: '1',
      requires: [],
      resources: [],
      access: { visibility: 'private', accounts: ['bad user'] },
    },
  ]) {
    expect(() => validateCatalog(bad as unknown as Catalog)).toThrow();
  }
  const tamperedCapabilities = {
    ...model.capabilities!,
    gltf: {
      ...model.capabilities!.gltf!,
      capabilities: { ...model.capabilities!.gltf!.capabilities, clipCount: 99 },
    },
  };
  expect(() =>
    validateResourceCapabilities(tamperedCapabilities, 'tampered capabilities'),
  ).toThrow(/Invalid model capabilities/);

  // A model descriptor with no recognized suffix cannot smuggle forged claims.
  await expect(
    publish(
      { id: resourceId('pubdemo:forged-extension'), revision: '1' },
      [
        {
          id: resourceId('pubdemo:models/forged.bin'),
          revision: '1',
          kind: 'model',
          audience: 'client',
          dependencies: [],
          capabilities: model.capabilities,
          data: new Blob(['not a model payload']),
        },
      ],
    ),
  ).rejects.toThrow(/Capability metadata mismatch/);
});

test('trusted sources enforce namespace/publisher authority, server resource policy and config validation', async () => {
  const base = await makeLazyCollection();
  expect(() =>
    collectionSource({
      id: 'wrong-publisher',
      collection: base.collection,
      trust: { publisher: 'other.publisher', namespaces: [NAMESPACE] },
    }),
  ).toThrow(/Publisher mismatch/);
  expect(() =>
    collectionSource({
      id: 'wrong-namespace',
      collection: base.collection,
      trust: { publisher: PUBLISHER, namespaces: ['elsewhere'] },
    }),
  ).toThrow(/not authorized for collection namespace/);

  const serverScriptBlob = new Blob(['return {}']);
  const serverCollection = await publish(
    { id: resourceId('pubdemo:server-pack'), revision: '1' },
    [
      {
        id: resourceId('pubdemo:scripts/server'),
        revision: '1',
        kind: 'script',
        audience: 'server',
        dependencies: [],
        data: serverScriptBlob,
      },
    ],
    [],
    { publisher: PUBLISHER },
  );
  expect(() =>
    collectionSource({
      id: 'no-server',
      collection: serverCollection,
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
    }),
  ).toThrow(/not authorized to publish server resource/);
  const serverSource = collectionSource({
    id: 'server-source',
    collection: serverCollection,
    trust: {
      publisher: PUBLISHER,
      namespaces: [NAMESPACE],
      allowServerResources: true,
    },
  });
  expect((await serverSource.catalog(reference(serverCollection.catalog))).id).toBe(
    'pubdemo:server-pack',
  );

  const otherPublisherCollection = await makeLazyCollection({
    collectionRevision: 'r9',
    publisher: 'different.publisher',
  });
  expect(() =>
    validateTrustedSources([
      collectionSource({
        id: 'one',
        collection: base.collection,
        trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
      }),
      collectionSource({
        id: 'two',
        collection: otherPublisherCollection.collection,
        trust: { publisher: 'different.publisher', namespaces: [NAMESPACE] },
      }),
    ]),
  ).toThrow(/Conflicting namespace authority/);

  expect(() => validateSourceTrust({ publisher: 'not valid', namespaces: ['pubdemo'] })).toThrow();
  expect(() =>
    validateSourceTrust({ publisher: 'someone.else', namespaces: ['engine'] }),
  ).toThrow(/reserved/);

  const configs = parseContentSourceConfigs([
    { id: 'engine', kind: 'engine' },
    {
      id: 'local',
      kind: 'local',
      path: 'assets/pack',
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
    },
    {
      id: 'http',
      kind: 'http',
      baseUrl: 'https://publisher.example/content/',
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
      timeoutMs: 2500,
    },
  ]);
  expect(configs.map((config) => config.kind)).toEqual(['engine', 'local', 'http']);
  expect(() => parseContentSourceConfigs([{ id: 'bad', kind: 'http', baseUrl: '' }])).toThrow();
  // Source creation does not fetch anything yet.
  const engineSource = createContentSource(
    { id: 'no-fetch-engine', kind: 'engine' },
    { engineContent: await emptyEngineContentRuntime() },
  );
  expect(engineSource.publisher).toBe('inkforge');
});

test('independent static HTTP publisher supports lazy discovery, verified dependencies, cache reuse and portable packs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-r1-http-'));
  let server: TestServer | undefined;
  try {
    const { collection, modelId, modelDescriptor, engineIndex, engineModelId } =
      await actualModelCollection();
    const engineDescriptor = engineIndex.catalog.resources.find((d) => d.id === engineModelId)!;
    expect(capabilitiesEqual(modelDescriptor.capabilities, engineDescriptor.capabilities)).toBe(true);
    expect(modelDescriptor.capabilities?.gltf?.capabilities.skinned).toBe(true);
    expect(modelDescriptor.dependencies).toHaveLength(3);
    await expect(stageRevision(collection)).resolves.toBeDefined();

    const publisherRoot = join(root, 'publisher');
    const index = await writeStaticPublisher(publisherRoot, {
      publisher: PUBLISHER,
      collections: [collection],
    });
    expect(index.collections).toHaveLength(1);
    expect(index.collections[0]?.id).toBe(collection.catalog.id);
    expect(index.collections[0]?.revision).toBe('r1');
    server = await serveStatic(publisherRoot);
    const baseUrl = server.url;

    const trust = {
      publisher: PUBLISHER,
      namespaces: [NAMESPACE],
      collections: [collection.catalog.id],
    } as const;
    const hostCache = new DownloadCache(memoryCacheStore());
    const shared = new ResourceSharedCache(8 * 1024 * 1024);
    const sourceA = httpPublisherSource({ id: 'publisher-a', baseUrl, trust });
    const scopeA = new ContentScope({
      sources: [sourceA],
      cache: hostCache,
      shared,
      consumer: { realm: 'realm-a', deployment: 'deployment-a' },
    });
    const scopeB = new ContentScope({
      sources: [httpPublisherSource({ id: 'publisher-b', baseUrl, trust })],
      cache: hostCache,
      shared,
      consumer: { realm: 'realm-b', deployment: 'deployment-b' },
    });

    expect(server.requests).toEqual([]);
    const discovered = await scopeA.discover();
    expect(discovered.errors).toEqual([]);
    expect(discovered.collections).toHaveLength(1);
    expect(discovered.collections[0]).toMatchObject({
      ref: { id: collection.catalog.id, revision: 'r1' },
      publisher: PUBLISHER,
      title: expect.stringContaining('Independent skeletal'),
      access: { visibility: 'public' },
      resourceCount: 4,
    });
    expect(server.requests.some((path) => path.startsWith('/resources/'))).toBe(false);
    expect(server.requests).toContain('/index.json');
    expect(server.requests.some((path) => path.startsWith('/catalogs/'))).toBe(true);

    const beforeResolveRequests = server.requests.length;
    const resolutionA = await scopeA.resolve(reference(collection.catalog));
    expect(server.requests.length).toBe(beforeResolveRequests);
    expect(resolutionA.resources.plan(modelId).map((d) => d.id)).toEqual([
      'pubdemo:models/characters/SuperheroBase/Hair_SimpleParted.bin',
      'pubdemo:models/characters/SuperheroBase/T_Hair_1_BaseColor.png',
      'pubdemo:models/characters/SuperheroBase/T_Hair_1_Normal.png',
      'pubdemo:models/characters/SuperheroBase/Hair_SimpleParted.gltf',
    ]);
    expect(server.requests.some((path) => path.startsWith('/resources/'))).toBe(false);
    const modelBytes = await resolutionA.resources.read(modelId);
    expect(modelDescriptor.size).toBeDefined();
    expect(modelBytes.size).toBe(modelDescriptor.size!);
    const modelHash = modelDescriptor.sha256!;
    expect(
      server.requests.filter((path) => path === `/resources/${modelHash}`),
    ).toHaveLength(1);
    expect(server.requests.some((path) => path !== `/resources/${modelHash}` && path.startsWith('/resources/'))).toBe(false);

    await resolutionA.resources.resolve(modelId);
    const resourcePathsAfterDeps = server.requests.filter((path) => path.startsWith('/resources/'));
    expect(resourcePathsAfterDeps).toHaveLength(4);
    const resolved = await resolutionA.resources.resolve(modelId);
    expect(server.requests.filter((path) => path.startsWith('/resources/'))).toHaveLength(4);
    const bin = resolved.find((item) => item.descriptor.kind === 'binary')!;
    expect(bin.data.size).toBeGreaterThan(0);

    // A second independently configured consumer resolves the same logical collection.
    const discoveredB = await scopeB.discover();
    expect(discoveredB.collections[0]?.ref).toEqual(discovered.collections[0]?.ref);
    const resolutionB = await scopeB.resolve(reference(collection.catalog));
    const beforeBRead = server.requests.filter((path) => path.startsWith('/resources/')).length;
    const modelBytesB = await resolutionB.resources.read(modelId);
    expect(await modelBytesB.text()).toBe(await modelBytes.text());
    expect(
      server.requests.filter((path) => path.startsWith('/resources/')).length,
    ).toBe(beforeBRead);
    expect(resolutionB.resources.describe(modelId).sha256).toBe(modelDescriptor.sha256);
    expect(resolutionB.resources.describe(modelId).id).toBe(resolutionA.resources.describe(modelId).id);
    expect(shared.stats().used).toBeGreaterThan(0);

    // The same published collection round-trips through the portable pack format.
    const archive = await writePack(collection);
    const unpacked = await openPack(archive);
    expect(unpacked.catalog.publisher).toBe(PUBLISHER);
    expect(unpacked.catalog.access).toEqual({ visibility: 'public' });
    const unpackedModel = unpacked.catalog.resources.find((d) => d.id === modelId)!;
    expect(capabilitiesEqual(unpackedModel.capabilities, modelDescriptor.capabilities)).toBe(true);
    expect(unpackedModel.dependencies).toEqual(modelDescriptor.dependencies);
    const zipPath = join(root, 'actual-pack.zip');
    await writeFile(zipPath, new Uint8Array(await archive.arrayBuffer()));
    const zipScope = new ContentScope({
      sources: [
        localPackSource({
          id: 'portable-pack',
          path: zipPath,
          trust,
          trustDeclaredCapabilities: false,
        }),
      ],
    });
    const zipResolution = await zipScope.resolve(reference(collection.catalog));
    expect(zipResolution.resources.describe(modelId).sha256).toBe(modelDescriptor.sha256);
    expect((await zipResolution.resources.read(modelId)).size).toBe(modelBytes.size);

    // The generated generic metadata also feeds Studio's model picker.
    const picker = modelEntriesFromDescriptors(collection.catalog.resources, {
      group: 'Published',
    });
    expect(picker.info.get(modelId)?.capabilities.skinned).toBe(true);
    expect(picker.info.get(modelId)?.skeletons[0]?.length).toBeGreaterThan(10);

    // Cached index/catalog metadata still honors a new caller's cancellation.
    const aborted = new AbortController();
    aborted.abort(Error('caller cancelled'));
    await expect(sourceA.discover(aborted.signal)).rejects.toThrow(/caller cancelled/);
    await expect(
      sourceA.catalog(reference(collection.catalog), aborted.signal),
    ).rejects.toThrow(/caller cancelled/);

    resolutionA.release();
    resolutionB.release();
    zipResolution.release();
    scopeA.dispose();
    scopeB.dispose();
    zipScope.dispose();
  } finally {
    server?.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('revision-aware resolution supports multiple immutable revisions simultaneously with independent decoded caches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-r1-revisions-'));
  let server: TestServer | undefined;
  try {
    const first = await makeLazyCollection({
      collectionRevision: 'r1',
      generator: 'first-revision',
      bin: 'BIN-ONE',
      title: 'Revision one',
    });
    const second = await makeLazyCollection({
      collectionRevision: 'r2',
      generator: 'second-revision',
      bin: 'BIN-TWO',
      title: 'Revision two',
    });
    expect(first.modelId).toBe(second.modelId);
    const firstModel = first.catalog.resources.find((d) => d.id === first.modelId)!;
    const secondModel = second.catalog.resources.find((d) => d.id === second.modelId)!;
    expect(firstModel.revision).not.toBe(secondModel.revision);
    expect(firstModel.sha256).not.toBe(secondModel.sha256);

    const publisherRoot = join(root, 'publisher');
    await writeStaticPublisher(publisherRoot, {
      publisher: PUBLISHER,
      collections: [first.collection, second.collection],
    });
    server = await serveStatic(publisherRoot);
    const source = httpPublisherSource({
      id: 'revisions',
      baseUrl: server.url,
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
    });
    const scope = new ContentScope({ sources: [source] });
    const discovered = await scope.discover();
    expect(discovered.errors).toEqual([]);
    expect(discovered.collections.map((c) => c.ref.revision).sort()).toEqual(['r1', 'r2']);

    // Source-level catalog metadata caching is LRU-bounded.
    const lruSource = httpPublisherSource({
      id: 'lru-revisions',
      baseUrl: server.url,
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
      maxCachedCatalogs: 1,
    });
    const catalogRequestCount = () =>
      server!.requests.filter((path) => path.startsWith('/catalogs/')).length;
    const beforeLru = catalogRequestCount();
    await lruSource.catalog(reference(first.catalog));
    await lruSource.catalog(reference(second.catalog));
    expect(catalogRequestCount() - beforeLru).toBe(2);
    await lruSource.catalog(reference(first.catalog));
    expect(catalogRequestCount() - beforeLru).toBe(3);
    lruSource.clearCache?.();

    const [r1, r2] = await Promise.all([
      scope.resolve(reference(first.catalog)),
      scope.resolve(reference(second.catalog)),
    ]);
    expect(r1.resources.describe(first.modelId)).toMatchObject({
      id: first.modelId,
      revision: '1',
      sha256: firstModel.sha256,
    });
    expect(r2.resources.describe(second.modelId)).toMatchObject({
      id: second.modelId,
      revision: '2',
      sha256: secondModel.sha256,
    });
    const decoder = async ({ data }: { data: Blob }) => ({ text: await data.text() });
    const [text1, text2] = await Promise.all([
      r1.resources.decode(first.modelId, decoder),
      r2.resources.decode(second.modelId, decoder),
    ]);
    expect(text1.text).toContain('first-revision');
    expect(text2.text).toContain('second-revision');
    expect(text1.text).not.toBe(text2.text);
    const [again1, again2] = await Promise.all([
      r1.resources.decode(first.modelId, decoder),
      r2.resources.decode(second.modelId, decoder),
    ]);
    expect(again1.text).toBe(text1.text);
    expect(again2.text).toBe(text2.text);
    // Independent resolution contexts retain independent dependency versions.
    const r1Bin = r1.resources.describe(first.binId);
    const r2Bin = r2.resources.describe(second.binId);
    expect(r1Bin.sha256).not.toBe(r2Bin.sha256);
    expect(await (await r1.resources.read(first.binId)).text()).toBe('BIN-ONE');
    expect(await (await r2.resources.read(second.binId)).text()).toBe('BIN-TWO');

    expect(scope.stats().activeResolutions).toBe(2);
    const loaded = scope.stats().locatedCatalogs;
    r1.release();
    expect(r1.released).toBe(true);
    expect(scope.stats().activeResolutions).toBe(1);
    r1.release();
    r2.release();
    expect(scope.stats().activeResolutions).toBe(0);
    expect(scope.stats().locatedCatalogs).toBe(loaded);
    scope.dispose();
    expect(scope.stats().disposed).toBe(true);
    await expect(scope.resolve(reference(first.catalog))).rejects.toThrow(/disposed/i);
  } finally {
    server?.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('source failures, malformed paths, oversized reads, digest mismatches, redirects and cancellation fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-r1-security-'));
  let server: TestServer | undefined;
  try {
    const { collection, modelId, collectionRef } = await makeLazyCollection();
    const publisherRoot = join(root, 'publisher');
    await writeStaticPublisher(publisherRoot, { publisher: PUBLISHER, collections: [collection] });
    const trust = { publisher: PUBLISHER, namespaces: [NAMESPACE] } as const;

    // Malformed index JSON.
    const badIndexRoot = join(root, 'bad-index');
    await mkdir(badIndexRoot, { recursive: true });
    await writeFile(join(badIndexRoot, 'index.json'), '{not json');
    let badServer = await serveStatic(badIndexRoot);
    try {
      const source = httpPublisherSource({
        id: 'bad-index',
        baseUrl: badServer.url,
        trust,
      });
      await expect(source.discover()).rejects.toThrow(/Malformed publisher index JSON/);
    } finally {
      badServer.stop();
    }

    // Traversal and remote catalog paths are rejected before requests escape.
    const traversalRoot = join(root, 'traversal');
    await mkdir(traversalRoot, { recursive: true });
    await writeFile(
      join(traversalRoot, 'index.json'),
      JSON.stringify({
        schema: 1,
        publisher: PUBLISHER,
        collections: [
          {
            id: 'pubdemo:characters',
            revision: 'r1',
            catalog: '../outside.json',
            catalogSha256: '0'.repeat(64),
          },
        ],
      }),
    );
    badServer = await serveStatic(traversalRoot);
    try {
      const source = httpPublisherSource({ id: 'traversal', baseUrl: badServer.url, trust });
      await expect(source.catalog(collectionRef)).rejects.toThrow(/Invalid catalog|escapes/);
    } finally {
      badServer.stop();
    }

    // Static publisher index with wrong publisher identity is rejected.
    const wrongPublisherRoot = join(root, 'wrong-publisher');
    await mkdir(wrongPublisherRoot, { recursive: true });
    await writeFile(
      join(wrongPublisherRoot, 'index.json'),
      JSON.stringify({ schema: 1, publisher: 'someone.else', collections: [] }),
    );
    badServer = await serveStatic(wrongPublisherRoot);
    try {
      const source = httpPublisherSource({ id: 'wrong-publisher', baseUrl: badServer.url, trust });
      await expect(source.discover()).rejects.toThrow(/Publisher index claims/);
    } finally {
      badServer.stop();
    }

    // Digest mismatch, oversized responses, and redirects.
    server = await serveStatic(publisherRoot, (pathname) => {
      if (pathname === '/index.json') {
        return new Response(null, { status: 302, headers: { Location: 'https://elsewhere.invalid/index.json' } });
      }
      return undefined;
    });
    const redirectSource = httpPublisherSource({
      id: 'redirect',
      baseUrl: server.url,
      trust,
      allowSameOriginRedirects: true,
    });
    await expect(redirectSource.discover()).rejects.toThrow(/redirect escapes|redirect/i);
    server.stop();

    const corruptModel = collection.catalog.resources.find((d) => d.id === modelId)!;
    server = await serveStatic(publisherRoot, (pathname) => {
      if (pathname === `/resources/${corruptModel.sha256}`) {
        return new Response(new Uint8Array(corruptModel.size!).fill(0x20), { status: 200 });
      }
      return undefined;
    });
    {
      const source = httpPublisherSource({ id: 'corrupt', baseUrl: server.url, trust });
      const scope = new ContentScope({ sources: [source] });
      const resolution = await scope.resolve(collectionRef);
      await expect(resolution.resources.read(modelId)).rejects.toThrow(/Hash mismatch/);
      await expect(resolution.resources.read(modelId)).rejects.toThrow(/Hash mismatch/);
      scope.dispose();
    }
    server.stop();

    server = await serveStatic(publisherRoot, (pathname) => {
      if (pathname.startsWith('/resources/')) {
        return new Response('x'.repeat(2048), { status: 200 });
      }
      return undefined;
    });
    {
      const source = httpPublisherSource({
        id: 'oversize',
        baseUrl: server.url,
        trust,
        maxResourceBytes: 128,
      });
      const scope = new ContentScope({ sources: [source] });
      const resolution = await scope.resolve(collectionRef);
      await expect(resolution.resources.read(modelId)).rejects.toThrow(/exceeds 128 byte limit/);
      scope.dispose();
    }
    server.stop();

    // Unavailable publisher: discovery reports errors; resolution fails clearly.
    badServer = await serveStatic(publisherRoot);
    const deadUrl = badServer.url;
    badServer.stop();
    const deadSource = httpPublisherSource({ id: 'dead', baseUrl: deadUrl, trust, timeoutMs: 500 });
    const deadScope = new ContentScope({ sources: [deadSource] });
    const failedDiscovery = await deadScope.discover();
    expect(failedDiscovery.collections).toEqual([]);
    expect(failedDiscovery.errors[0]?.sourceId).toBe('dead');
    await expect(deadScope.resolve(collectionRef)).rejects.toThrow(/unavailable/i);
    deadScope.dispose();

    // Cancellation is honored by discovery and catalog reads.
    const slowServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        await Bun.sleep(1000);
        return new Response('{}');
      },
    });
    try {
      const slowPort = slowServer.port;
      if (typeof slowPort !== 'number') throw Error('Slow HTTP server did not bind a port');
      const slowSource = httpPublisherSource({
        id: 'slow',
        baseUrl: `http://127.0.0.1:${slowPort}/`,
        trust,
        timeoutMs: 150,
      });
      await expect(slowSource.discover()).rejects.toThrow(/timed out|failed/i);
      const controller = new AbortController();
      controller.abort(Error('test abort'));
      await expect(slowSource.discover(controller.signal)).rejects.toThrow(/abort/i);
    } finally {
      slowServer.stop(true);
    }

    // Invalid source URL configurations.
    expect(() => httpPublisherSource({ id: 'x', baseUrl: 'file:///tmp/x', trust })).toThrow(/http/);
    expect(() =>
      httpPublisherSource({ id: 'x', baseUrl: 'https://publisher.example/a', trust, indexFile: '../index.json' }),
    ).toThrow(/Invalid publisher index path/);
  } finally {
    server?.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('authorization, restricted/private collections, execution separation, cache revocation and conflicting publication', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-r1-auth-'));
  let server: TestServer | undefined;
  try {
    const publicCollection = await makeLazyCollection({ title: 'Public' });
    const restrictedCollection = await makeLazyCollection({
      collectionRevision: 'r2',
      title: 'Restricted',
      access: { visibility: 'restricted', accounts: ['alice'] },
    });
    const privateCollection = await makeLazyCollection({
      collectionRevision: 'r3',
      title: 'Private',
      access: { visibility: 'private', accounts: ['alice'] },
    });
    const conflictingCollection = await makeLazyCollection({
      collectionRevision: 'r1',
      generator: 'conflicting-content',
      bin: 'BIN-CONFLICT',
      title: 'Different r1 content',
    });

    const sharedTrust: SourceTrust = { publisher: PUBLISHER, namespaces: [NAMESPACE] };
    const publicSource = collectionSource({
      id: 'public',
      collection: publicCollection.collection,
      trust: sharedTrust,
    });
    const restrictedSource = collectionSource({
      id: 'restricted',
      collection: restrictedCollection.collection,
      trust: sharedTrust,
    });
    const privateSource = collectionSource({
      id: 'private',
      collection: privateCollection.collection,
      trust: sharedTrust,
    });

    const alice = new ContentScope({
      sources: [publicSource, restrictedSource, privateSource],
      consumer: { account: 'alice', realm: 'r1', deployment: 'd1' },
    });
    const bob = new ContentScope({
      sources: [publicSource, restrictedSource, privateSource],
      consumer: { account: 'bob', realm: 'r1', deployment: 'd1' },
    });

    const aliceDiscovery = await alice.discover();
    expect(aliceDiscovery.errors).toEqual([]);
    expect(aliceDiscovery.collections.map((c) => c.ref.id)).toContain('pubdemo:characters');
    // Private collections are never listed; restricted collections are only
    // visible to matching subjects. Revision r2/r3 share IDs so test access directly.
    expect(aliceDiscovery.collections.find((c) => c.ref.revision === 'r2')?.access.visibility).toBe(
      'restricted',
    );
    expect(aliceDiscovery.collections.find((c) => c.ref.revision === 'r3')).toBeUndefined();

    const bobDiscovery = await bob.discover();
    expect(bobDiscovery.collections.some((c) => c.ref.revision === 'r2')).toBe(false);
    expect(
      (
        await bob.authorizeCollection({ id: 'pubdemo:characters', revision: 'r2' }, 'read')
      ).allowed,
    ).toBe(false);
    await expect(
      bob.resolve({ id: 'pubdemo:characters', revision: 'r2' }),
    ).rejects.toThrow(/requires authorized restricted access/);
    expect(
      (
        await alice.resolve({ id: 'pubdemo:characters', revision: 'r2' })
      ).released,
    ).toBe(false);
    expect(
      (await alice.authorizeCollection({ id: 'pubdemo:characters', revision: 'r3' }, 'read'))
        .allowed,
    ).toBe(true);
    expect(
      (await bob.authorizeCollection({ id: 'pubdemo:characters', revision: 'r3' }, 'read'))
        .allowed,
    ).toBe(false);

    // Content readability does not grant executable use.
    const script = await publish(
      { id: resourceId('pubdemo:scripts'), revision: '1' },
      [
        {
          id: resourceId('pubdemo:scripts/hello'),
          revision: '1',
          kind: 'script',
          audience: 'client',
          dependencies: [],
          data: new Blob(['return 1']),
        },
      ],
      [],
      { publisher: PUBLISHER },
    );
    const scriptSource = collectionSource({ id: 'scripts', collection: script, trust: sharedTrust });
    const scriptScope = new ContentScope({
      sources: [scriptSource],
      policy: { allowExecution: false },
    });
    const scriptDesc = script.catalog.resources[0]!;
    expect(
      (await scriptScope.authorizeResource(reference(script.catalog), scriptDesc, 'read')).allowed,
    ).toBe(true);
    expect(
      (await scriptScope.authorizeResource(reference(script.catalog), scriptDesc, 'execute'))
        .allowed,
    ).toBe(false);
    const enabledScope = new ContentScope({
      sources: [
        collectionSource({
          id: 'scripts-exec',
          collection: script,
          trust: { ...sharedTrust, allowExecution: true },
        }),
      ],
      policy: { allowExecution: true },
    });
    expect(
      (await enabledScope.authorizeResource(reference(script.catalog), scriptDesc, 'execute'))
        .allowed,
    ).toBe(true);

    // Cached bytes do not bypass authorization for a different consumer/policy.
    const cache = new DownloadCache(memoryCacheStore());
    const allowedScope = new ContentScope({
      sources: [restrictedSource],
      cache,
      consumer: { account: 'alice' },
    });
    const firstResolution = await allowedScope.resolve({
      id: 'pubdemo:characters',
      revision: 'r2',
    });
    const firstBytes = await firstResolution.resources.read(restrictedCollection.modelId);
    expect(firstBytes.size).toBeGreaterThan(0);
    const deniedScope = new ContentScope({
      sources: [restrictedSource],
      cache,
      consumer: { account: 'bob' },
    });
    await expect(
      deniedScope.resolve({ id: 'pubdemo:characters', revision: 'r2' }),
    ).rejects.toThrow(/requires authorized restricted access/);
    await expect(
      deniedScope.resolve({
        id: 'pubdemo:characters',
        revision: 'r2',
      }),
    ).rejects.toThrow(/requires authorized restricted access/);

    // Operator policy can restrict formats and model capability classes.
    const modelDescriptor = publicCollection.catalog.resources.find((d) => d.kind === 'model')!;
    const capabilityDenied = new ContentScope({
      sources: [publicSource],
      policy: { allowedModelCapabilities: ['static'] },
    });
    expect(
      (await capabilityDenied.authorizeResource(publicCollection.collectionRef, modelDescriptor, 'use'))
        .allowed,
    ).toBe(false);
    capabilityDenied.dispose();
    const formatDenied = new ContentScope({
      sources: [publicSource],
      policy: { deniedFormats: ['gltf'] },
    });
    expect(
      (await formatDenied.authorizeResource(publicCollection.collectionRef, modelDescriptor, 'use'))
        .allowed,
    ).toBe(false);
    formatDenied.dispose();
    const opaqueBytes = new Blob(['opaque model payload']);
    const opaqueSha = await sha256(opaqueBytes);
    const opaqueCatalog = validateCatalog({
      format: 1,
      id: resourceId('pubdemo:opaque'),
      revision: '1',
      publisher: PUBLISHER,
      access: { visibility: 'public' },
      requires: [],
      resources: [
        {
          id: resourceId('pubdemo:models/opaque'),
          revision: '1',
          kind: 'model',
          audience: 'client',
          dependencies: [],
          size: opaqueBytes.size,
          sha256: opaqueSha,
        },
      ],
    });
    const opaqueCollection = collection(opaqueCatalog, async () => opaqueBytes);
    const opaqueScope = new ContentScope({
      sources: [
        collectionSource({
          id: 'opaque',
          collection: opaqueCollection,
          trust: sharedTrust,
        }),
      ],
      policy: { deniedFormats: ['gltf'] },
    });
    expect(
      (
        await opaqueScope.authorizeResource(
          reference(opaqueCatalog),
          opaqueCatalog.resources[0]!,
          'use',
        )
      ).allowed,
    ).toBe(false);
    opaqueScope.dispose();

    // Policy denial and missing publisher/collection allowlists.
    const deniedByPolicy = new ContentScope({
      sources: [publicSource],
      policy: { deniedCollections: [publicCollection.catalog.id] },
    });
    expect((await deniedByPolicy.discover()).collections).toEqual([]);
    await expect(
      deniedByPolicy.resolve(reference(publicCollection.catalog)),
    ).rejects.toThrow(/denied/);

    // Conflicting publication for the same collection identity/revision.
    const conflictRoot = join(root, 'conflict');
    const conflictA = join(conflictRoot, 'a');
    const conflictB = join(conflictRoot, 'b');
    await writeStaticPublisher(conflictA, { publisher: PUBLISHER, collections: [publicCollection.collection] });
    await writeStaticPublisher(conflictB, {
      publisher: PUBLISHER,
      collections: [conflictingCollection.collection],
    });
    server = await serveStatic(conflictA);
    const conflictServerB = await serveStatic(conflictB);
    try {
      const conflictScope = new ContentScope({
        sources: [
          httpPublisherSource({ id: 'a', baseUrl: server.url, trust: sharedTrust }),
          httpPublisherSource({ id: 'b', baseUrl: conflictServerB.url, trust: sharedTrust }),
        ],
      });
      await expect(conflictScope.resolve(reference(publicCollection.catalog))).rejects.toThrow(
        /Conflicting publication/,
      );
    } finally {
      conflictServerB.stop();
    }

    // A trusted source cannot smuggle resources from another namespace.
    const smuggledRoot = join(root, 'smuggled');
    await mkdir(join(smuggledRoot, 'catalogs'), { recursive: true });
    const smuggledCatalog = validateCatalog({
      ...publicCollection.catalog,
      resources: publicCollection.catalog.resources.map((descriptor, index) =>
        index === 0
          ? { ...descriptor, id: resourceId('other:models/smuggled.gltf') }
          : descriptor,
      ),
    });
    const smuggledText = JSON.stringify(smuggledCatalog);
    await writeFile(join(smuggledRoot, 'smuggled.json'), smuggledText);
    await writeFile(
      join(smuggledRoot, 'index.json'),
      JSON.stringify({
        schema: 1,
        publisher: PUBLISHER,
        collections: [
          {
            id: publicCollection.catalog.id,
            revision: 'r1',
            catalog: 'smuggled.json',
            catalogSha256: await sha256(new Blob([smuggledText])),
          },
        ],
      }),
    );
    const smuggleServer = await serveStatic(smuggledRoot);
    try {
      const smuggleSource = httpPublisherSource({
        id: 'smuggler',
        baseUrl: smuggleServer.url,
        trust: sharedTrust,
      });
      // Index discovery itself only verifies collection refs; catalog validation rejects impersonation.
      await expect(
        smuggleSource.catalog(reference(publicCollection.catalog)),
      ).rejects.toThrow(/not authorized for resource namespace|Publisher mismatch/);
    } finally {
      smuggleServer.stop();
    }

    // Pure collection access helper reports discoverability separately from readability.
    const decision = collectionAccessDecision(
      restrictedCollection.catalog,
      PUBLISHER,
      { account: 'bob' },
      {},
    );
    expect(decision.decision.allowed).toBe(false);
    expect(decision.discoverable).toBe(false);

    firstResolution.release();
    allowedScope.dispose();
    deniedByPolicy.dispose();
    alice.dispose();
    bob.dispose();
    scriptScope.dispose();
    enabledScope.dispose();
  } finally {
    server?.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('server/client parity resolves the same client-safe dependency closure and excludes private resources', async () => {
  const privateScript = new Blob(['return "server-only"']);
  const modelBlob = new Blob([gltfDocument({ image: 'skin.png' })]);
  const skinBlob = new Blob(['PNG']);
  const skinSha = await sha256(skinBlob);
  const scriptSha = await sha256(privateScript);
  const privateScriptId = resourceId('pubdemo:scripts/private');
  const modelId = resourceId('pubdemo:models/hero.gltf');

  const serverPack = await publish(
    { id: resourceId('pubdemo:server-pack'), revision: '1' },
    [
      {
        id: modelId,
        revision: '1',
        kind: 'model',
        audience: 'client',
        dependencies: [{ id: resourceId('pubdemo:textures/skin.png'), revision: '1', sha256: skinSha }],
        data: modelBlob,
      },
      {
        id: resourceId('pubdemo:textures/skin.png'),
        revision: '1',
        kind: 'texture',
        audience: 'client',
        dependencies: [],
        data: skinBlob,
      },
      {
        id: privateScriptId,
        revision: '1',
        kind: 'script',
        audience: 'server',
        dependencies: [],
        data: privateScript,
      },
    ],
    [],
    { publisher: PUBLISHER },
  );
  const source = collectionSource({
    id: 'server-content',
    collection: serverPack,
    trust: {
      publisher: PUBLISHER,
      namespaces: [NAMESPACE],
      allowServerResources: true,
      allowExecution: true,
    },
  });
  const serverScope = new ContentScope({
    sources: [source],
    audience: 'server',
    policy: { allowExecution: true },
  });
  const serverResolution = await serverScope.resolve(reference(serverPack.catalog));
  expect(serverResolution.resources.describe(privateScriptId).audience).toBe('server');
  expect(await (await serverResolution.resources.read(privateScriptId)).text()).toContain('server-only');

  const clientClosure = await serverScope.validateClientClosure(reference(serverPack.catalog));
  expect(clientClosure.resources.list().map((d) => d.id).sort()).toEqual([
    modelId,
    'pubdemo:textures/skin.png',
  ]);
  expect(clientClosure.resources.list('script')).toEqual([]);
  expect(clientClosure.resources.describe(modelId).id).toBe(modelId);
  await expect(clientClosure.resources.read(privateScriptId)).rejects.toThrow(/Unavailable resource/);
  expect((await (await clientClosure.resources.read(modelId)).size)).toBe(modelBlob.size);
  clientClosure.release();
  serverResolution.release();
  serverScope.dispose();

  // A client resource depending on a server-private resource fails the closure contract.
  const brokenPack = await publish(
    { id: resourceId('pubdemo:broken-pack'), revision: '1' },
    [
      {
        id: modelId,
        revision: '2',
        kind: 'model',
        audience: 'client',
        dependencies: [{ id: privateScriptId, revision: '1', sha256: scriptSha }],
        data: modelBlob,
      },
      {
        id: privateScriptId,
        revision: '1',
        kind: 'script',
        audience: 'server',
        dependencies: [],
        data: privateScript,
      },
    ],
    [],
    { publisher: PUBLISHER },
  );
  const brokenScope = new ContentScope({
    sources: [
      collectionSource({
        id: 'broken',
        collection: brokenPack,
        trust: {
          publisher: PUBLISHER,
          namespaces: [NAMESPACE],
          allowServerResources: true,
        },
      }),
    ],
    audience: 'server',
  });
  await expect(
    brokenScope.validateClientClosure(reference(brokenPack.catalog)),
  ).rejects.toThrow(/Missing or incompatible dependency|Client cannot depend on private/);
  brokenScope.dispose();

  // Payload-bound capability verification catches forged metadata claims.
  const forgedCapabilities: ResourceCapabilities = {
    format: 'gltf',
    mediaType: 'model/gltf+json',
    gltf: {
      ...serverPack.catalog.resources.find((d) => d.id === modelId)!.capabilities!.gltf!,
      clips: [],
      skeletons: [],
      skeletonParents: [],
      capabilities: {
        renderable: true,
        animationOnly: false,
        skinned: true,
        static: false,
        clipCount: 0,
        jointCount: 0,
      },
    },
  };
  for (const field of [
    { format: 'gltf', mediaType: 'model/gltf+json', gltf: forgedCapabilities.gltf },
  ]) {
    expect(validateResourceCapabilities(field)).toBeDefined();
  }
  const forgedCatalog = {
    ...serverPack.catalog,
    resources: serverPack.catalog.resources.map((descriptor) =>
      descriptor.id === modelId ? { ...descriptor, capabilities: forgedCapabilities } : descriptor,
    ),
  } as Catalog;
  const forged = collection(forgedCatalog, (d) => serverPack.read(d));
  const forgedResources = new Resources('server');
  forgedResources.mount(forged);
  await expect(
    forgedResources.capabilities(modelId, { verify: true }),
  ).rejects.toThrow(/Capability metadata mismatch|Invalid model capabilities/);
  expect(forgedCatalog.resources.find((d) => d.id === modelId)?.capabilities).toBeDefined();
});

test('portable pack.yaml metadata, shared resolver cache bounds and memory/lifecycle metrics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-r1-pack-'));
  try {
    const packDir = await writeSyntheticPack(root, false);
    const packCollection = await openDirectoryPack(packDir);
    expect(packCollection.catalog.publisher).toBe(PUBLISHER);
    expect(packCollection.catalog.title).toBe('Packaged character');
    expect(packCollection.catalog.access).toEqual({ visibility: 'public' });
    const model = packCollection.catalog.resources.find((d) => d.kind === 'model')!;
    expect(model.capabilities?.gltf?.capabilities.skinned).toBe(true);
    expect(model.dependencies).toHaveLength(2);
    const zipPath = await writeSyntheticPack(root, true);
    const localSource = localPackSource({
      id: 'local-pack',
      path: zipPath,
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
    });
    const scope = new ContentScope({ sources: [localSource] });
    const discovered = await scope.discover();
    expect(discovered.errors).toEqual([]);
    expect(discovered.collections[0]?.ref.id).toBe('pubdemo:pack');
    const resolution = await scope.resolve(discovered.collections[0]!.ref);
    expect(resolution.resources.describe(model.id).capabilities?.format).toBe('gltf');
    expect((await resolution.resources.read(model.id)).size).toBe(model.size!);
    resolution.release();
    scope.dispose();

    // Explicitly trusted local unpublished collections remain usable without digests.
    const localEditable = collection(
      {
        format: 1,
        id: resourceId('localworkspace:work'),
        revision: 'working',
        publisher: 'local.publisher',
        access: { visibility: 'private', accounts: ['local-author'] },
        requires: [],
        resources: [
          {
            id: resourceId('localworkspace:notes/readme'),
            revision: 'working',
            kind: 'content',
            audience: 'client',
            dependencies: [],
            sha256: await sha256(new Blob(['local unpublished note'])),
          },
        ],
      },
      async () => new Blob(['local unpublished note']),
    );
    const editableScope = new ContentScope({
      sources: [
        collectionSource({
          id: 'local-unpublished',
          collection: localEditable,
          trust: { publisher: 'local.publisher', namespaces: ['localworkspace'] },
          allowEditable: true,
        }),
      ],
      consumer: { account: 'local-author' },
    });
    const editableResolution = await editableScope.resolve(reference(localEditable.catalog));
    const editableDescriptor = editableResolution.resources.describe(
      resourceId('localworkspace:notes/readme'),
    );
    expect(editableDescriptor.size).toBeUndefined();
    expect(editableDescriptor.sha256).toHaveLength(64);
    expect(await (await editableResolution.resources.read(editableDescriptor)).text()).toBe(
      'local unpublished note',
    );
    editableResolution.release();
    editableScope.dispose();

    // Shared digest cache bounds retention, coalesces concurrent loads, and never caches failures.
    const shared = new ResourceSharedCache(8);
    let loads = 0;
    const load = async () => {
      loads++;
      await Bun.sleep(5);
      return new Blob(['12345']);
    };
    const [a, b] = await Promise.all([
      shared.get('a'.repeat(64), load, 5),
      shared.get('a'.repeat(64), load, 5),
    ]);
    expect(loads).toBe(1);
    expect(a.size).toBe(5);
    expect(b.size).toBe(5);
    await shared.get('b'.repeat(64), async () => new Blob(['6789012345']), 10);
    expect(shared.stats().used).toBeLessThanOrEqual(8);
    expect(shared.stats().entries).toBe(1);
    let failed = 0;
    await expect(
      shared.get('c'.repeat(64), async () => {
        failed++;
        throw Error('network down');
      }),
    ).rejects.toThrow(/network down/);
    await expect(
      shared.get('c'.repeat(64), async () => {
        failed++;
        throw Error('network down');
      }),
    ).rejects.toThrow(/network down/);
    expect(failed).toBe(2);
    expect(shared.stats().inflight).toBe(0);
    shared.clear();
    expect(shared.stats().used).toBe(0);

    // Resolver shared cache is reused across separate resolution objects and avoids duplicate reads.
    const base = await makeLazyCollection();
    let reads = 0;
    const counted = collection(base.catalog, async (descriptor) => {
      reads++;
      return base.collection.read(descriptor);
    });
    const resolverShared = new ResourceSharedCache();
    const mountSource = collectionSource({
      id: 'counted',
      collection: counted,
      trust: { publisher: PUBLISHER, namespaces: [NAMESPACE] },
    });
    const countedScope = new ContentScope({
      sources: [mountSource],
      shared: resolverShared,
    });
    const first = await countedScope.resolve(base.collectionRef);
    const second = await countedScope.resolve(base.collectionRef);
    await Promise.all([
      first.resources.read(base.modelId),
      second.resources.read(base.modelId),
    ]);
    expect(reads).toBe(1);
    first.release();
    second.release();
    countedScope.dispose();
    // An externally owned shared cache outlives the scope; the host clears it.
    expect(resolverShared.stats().used).toBeGreaterThan(0);
    resolverShared.clear();
    expect(resolverShared.stats().used).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
