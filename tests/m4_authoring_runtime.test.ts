import { expect, test } from 'bun:test';
import { decode } from '../src/engine/world';
import { entity, instantiate, type Prefab } from '../src/engine/scene';
import { rememberResourceLibraries, resourceLibrariesFor } from '../src/engine/gameplay/library';
import { syncAllPrefabInstances } from '../src/engine/prefab';
import { clientEnvironmentDocument } from '../src/resources/project';
import { rewriteNodeReferences } from '../src/resources/environmentHydration';
import { payloadRequiredReferences } from '../src/resources/authoringSchemas';
import {
  hydrateAuthoringResources,
  projectAuthoringZone,
  referencedAuthoringResourceIds,
  type HydratedAuthoringResources,
} from '../src/resources/authoringHydration';
import type { Descriptor } from '../src/resources/catalog';

const starter = 'public/starter.inkforge';

test('client environment projection keeps client-visible gateway scripts and strips server-private ones', async () => {
  const zone = await decode(Bun.file(starter));
  zone.scripts = {
    local: { audience: 'client', source: 'return {}', defaults: {} },
    secret: { audience: 'server', source: 'return {}', defaults: {} },
  };
  const root = entity('Root', {}, 'demo:models/root.gltf');
  root.id = 'root';
  root.prefab = 'u:prefabs/bench.json';
  root.template = 'root';
  root.prefabOverrides = [
    { path: ['name'], value: 'Renamed Bench' },
    {
      path: ['scripts'],
      value: [
        { script: 'u:scripts/client.lua', props: {} },
        { script: 'u:scripts/server.lua', props: {} },
        { script: 'local', props: {} },
      ],
    },
    { path: ['mesh'], value: 'u:models/root.gltf' },
    { path: ['solid', 'material'], value: 'u:materials/paint.yaml' },
    { path: ['ai'], value: { enabled: true } },
  ];
  zone.entities = [root];
  zone.prefabs = {};
  zone.resourceRefs = [
    {
      id: 'u:prefabs/bench.json',
      revision: '1',
      sha256: 'a'.repeat(64),
    },
  ];
  zone.entities = zone.entities.map((entry) => ({
    ...entry,
    scripts: [{ script: 'u:scripts/client.lua', props: {} }],
  }));
  const encoded = clientEnvironmentDocument(zone, new Set(['u:scripts/client.lua']));
  const projected = await decode(encoded);
  expect(projected.resourceRefs).toBeUndefined();
  const entityProjected = projected.entities.find((entry) => entry.id === 'root')!;
  expect(entityProjected.scripts.map((entry) => entry.script)).toEqual(['u:scripts/client.lua']);
  const scriptsOverride = entityProjected.prefabOverrides?.find(
    (override) => override.path.length === 1 && override.path[0] === 'scripts',
  );
  expect(
    (scriptsOverride?.value as Array<{ script: string }>).map((entry) => entry.script),
  ).toEqual(['u:scripts/client.lua', 'local']);
  expect(
    entityProjected.prefabOverrides?.some((override) => override.path[0] === 'ai'),
  ).toBe(false);
  expect(
    entityProjected.prefabOverrides?.some(
      (override) => override.path.join('.') === 'solid.material',
    ),
  ).toBe(true);
});

test('runtime override rewriting preserves exact model, material and script references', () => {
  const root = entity('Root', {}, 'u:models/root.gltf');
  root.prefab = 'u:prefabs/bench.json';
  root.template = 'root';
  root.prefabOverrides = [
    { path: ['name'], value: 'Renamed Bench' },
    {
      path: ['scripts'],
      value: [
        { script: 'u:scripts/client.lua', props: {} },
        { script: 'local', props: {} },
      ],
    },
    { path: ['mesh'], value: 'u:models/root.gltf' },
    {
      path: ['solid'],
      value: { width: 1, height: 1, depth: 0.2, color: '#fff', material: 'u:materials/paint.yaml' },
    },
    { path: ['representation'], value: { base: 'u:models/base.gltf' } },
  ];
  const handles = new Map<string, string>([
    ['u:models/root.gltf', 'handle:model'],
    ['u:models/base.gltf', 'handle:base'],
    ['u:materials/paint.yaml', 'handle:material'],
    ['u:scripts/client.lua', 'handle:script'],
    ['local', 'local'],
  ]);
  const rewritten = rewriteNodeReferences(root, undefined, (id) => handles.get(id) ?? id);
  const scriptOverride = rewritten.prefabOverrides?.find(
    (override) => override.path.join('.') === 'scripts',
  );
  expect(
    (scriptOverride?.value as Array<{ script: string }>).map((entry) => entry.script),
  ).toEqual(['handle:script', 'local']);
  expect(
    rewritten.prefabOverrides?.find((override) => override.path.join('.') === 'mesh')?.value,
  ).toBe('handle:model');
  expect(
    rewritten.prefabOverrides?.find((override) => override.path.join('.') === 'solid')?.value,
  ).toMatchObject({ material: 'handle:material' });
  expect(
    rewritten.prefabOverrides?.find((override) => override.path.join('.') === 'representation')
      ?.value,
  ).toMatchObject({ base: 'handle:base' });
  // Rewriting is runtime-only and must not mutate the authored override values.
  expect(
    (root.prefabOverrides?.find((override) => override.path.join('.') === 'scripts')?.value as Array<{
      script: string;
    }>)[0]?.script,
  ).toBe('u:scripts/client.lua');
});

test('prefab composition overrides pin and resolve part resources but not geometry keys', async () => {
  const zone = await decode(Bun.file(starter));
  const node = entity('Console');
  const regionSet = 'u:regions/console.json';
  const part = {
    mesh: 'u:models/display.gltf',
    mode: 'replace',
    replaces: ['dial', 'mesh:1:abcdef12'],
  };
  node.prefabOverrides = [
    { path: ['representation', 'regionSet'], value: regionSet },
    { path: ['representation', 'parts'], value: [part] },
  ];
  zone.entities = [node];
  const ids = referencedAuthoringResourceIds(zone);
  expect(ids.has(part.mesh)).toBe(true);
  expect(ids.has(regionSet)).toBe(true);
  expect(ids.has(part.replaces[1])).toBe(false);
  const rewritten = rewriteNodeReferences(node, undefined, (id) => {
    if (id === regionSet) return 'handle:regions';
    expect(id).toBe(part.mesh);
    return 'handle:display';
  });
  expect(rewritten.prefabOverrides).toEqual([
    { path: ['representation', 'regionSet'], value: 'handle:regions' },
    { path: ['representation', 'parts'], value: [{ ...part, mesh: 'handle:display' }] },
  ]);
  expect(part.mesh).toBe('u:models/display.gltf');
});

test('region sets and representations declare their resource dependencies without treating mesh keys as resources', () => {
  const base = 'u:models/base.gltf';
  const regionSet = 'u:regions/body.json';
  const mesh = 'mesh:0:010a020b';
  const regions = { base, regions: [{ id: 'torso', mesh, triangles: '0-7,10' }] };
  const requiredRegions = payloadRequiredReferences('model-regions', regionSet, new TextEncoder().encode(JSON.stringify(regions)) as Uint8Array<ArrayBuffer>);
  expect(requiredRegions.map(({ id, kind }) => `${id}:${kind}`)).toEqual([`${base}:model`]);

  const representation = {
    base,
    regionSet,
    parts: [{ mesh: 'u:models/armor.gltf', mode: 'replace', replaces: ['torso', mesh] }],
  };
  const requiredRepresentation = payloadRequiredReferences(
    'representation',
    'u:representations/armor.json',
    new TextEncoder().encode(JSON.stringify(representation)) as Uint8Array<ArrayBuffer>,
  );
  expect(requiredRepresentation.map(({ id, kind }) => `${id}:${kind}`).sort()).toEqual([
    'u:models/armor.gltf:model',
    `${base}:model`,
    `${regionSet}:model-regions`,
  ].sort());
});

test('payload dependency derivation deduplicates repeated references across prefab nodes', () => {
  const prefab = {
    name: 'Two Panels',
    nodes: [
      {
        id: 'a',
        name: 'A',
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        solid: { width: 1, height: 1, depth: 1, color: '#ffffff', material: 'u:materials/paint.yaml' },
        scripts: [{ script: 'u:scripts/client.lua', props: {} }],
        wires: [],
      },
      {
        id: 'b',
        parent: 'a',
        name: 'B',
        enabled: true,
        transform: { x: 1, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        solid: { width: 1, height: 1, depth: 1, color: '#ffffff', material: 'u:materials/paint.yaml' },
        scripts: [{ script: 'u:scripts/client.lua', props: {} }],
        wires: [],
      },
    ],
  };
  const required = payloadRequiredReferences(
    'prefab',
    'u:prefabs/two.json',
    new TextEncoder().encode(JSON.stringify(prefab)) as Uint8Array<ArrayBuffer>,
  );
  expect(required.map((entry) => `${entry.id}:${entry.kind}`).sort()).toEqual([
    'u:materials/paint.yaml:material',
    'u:scripts/client.lua:script',
  ]);
});

test('Studio projection rewrites distinct prefab dependencies to their exact model revision handles', async () => {
  const zone = await decode(Bun.file(starter));
  zone.entities = [
    { ...entity('V1', { x: 1 }), prefab: 'test:prefabs/a', template: 'root', mesh: 'test:models/shared' },
    { ...entity('V2', { x: 3 }), prefab: 'test:prefabs/b', template: 'root', mesh: 'test:models/shared' },
  ];
  zone.prefabs = {};
  const model1 = { id: 'test:models/shared', revision: '1', sha256: '1'.repeat(64), kind: 'model', audience: 'client', size: 10, dependencies: [] } as unknown as Descriptor;
  const model2 = { id: 'test:models/shared', revision: '2', sha256: '2'.repeat(64), kind: 'model', audience: 'client', size: 10, dependencies: [] } as unknown as Descriptor;
  const prefab1 = { id: 'test:prefabs/a', revision: '1', sha256: '3'.repeat(64), kind: 'prefab', audience: 'client', size: 10, dependencies: [model1] } as unknown as Descriptor;
  const prefab2 = { id: 'test:prefabs/b', revision: '1', sha256: '4'.repeat(64), kind: 'prefab', audience: 'client', size: 10, dependencies: [model2] } as unknown as Descriptor;
  const handle1 = 'runtime:' + 'a'.repeat(64);
  const handle2 = 'runtime:' + 'b'.repeat(64);
  const hydrated: HydratedAuthoringResources = {
    descriptors: new Map([
      ['test:models/shared@1', model1],
      ['test:models/shared@2', model2],
      ['test:prefabs/a@1', prefab1],
      ['test:prefabs/b@1', prefab2],
    ]),
    descriptorsByLogical: new Map([
      ['test:models/shared', [model1, model2]],
      ['test:prefabs/a', [prefab1]],
      ['test:prefabs/b', [prefab2]],
    ]),
    refsById: new Map(),
    handlesByRef: new Map([
      ['test:models/shared@1', handle1],
      ['test:models/shared@2', handle2],
    ]),
    refsByHandle: new Map(),
    renderLibraries: [
      {
        version: 1,
        id: 'gateway:render-resources',
        rpg: '',
        prefabs: {
          'test:prefabs/a': {
            name: 'A',
            nodes: [{ ...entity('A'), id: 'root', mesh: handle1 }],
          },
          'test:prefabs/b': {
            name: 'B',
            nodes: [{ ...entity('B'), id: 'root', mesh: handle2 }],
          },
        },
        assets: {},
      },
    ],
  };
  const part = { mesh: 'test:models/shared', mode: 'replace', replaces: ['mesh:2:abcd1234'] };
  for (const node of zone.entities) {
    node.prefabOverrides = [{ path: ['representation', 'parts'], value: [part] }];
  }
  const projected = projectAuthoringZone(zone, hydrated);
  expect(projected.entities[0]?.mesh).toBe(handle1);
  expect(projected.entities[1]?.mesh).toBe(handle2);
  expect(projected.entities[0]?.prefabOverrides?.[0]?.value).toEqual([{ ...part, mesh: handle1 }]);
  expect(projected.entities[1]?.prefabOverrides?.[0]?.value).toEqual([{ ...part, mesh: handle2 }]);
  expect(JSON.stringify(zone)).not.toContain('runtime:');
});

test('prefab sync resolves resource libraries through a spread working zone and preserves overrides', async () => {
  const zone = await decode(Bun.file(starter));
  const source: Prefab = {
    name: 'Gateway Bench',
    nodes: [{ ...entity('Gateway Bench', {}, 'u:models/root.gltf'), id: 'root' }],
  };
  rememberResourceLibraries(zone, [
    {
      version: 1,
      id: 'gateway:test-prefabs',
      rpg: '',
      prefabs: { 'u:prefabs/bench.json': source },
    },
  ]);
  const placed = instantiate(source, { x: 2, z: 3 }, 'u:prefabs/bench.json');
  placed[0].prefabOverrides = [
    { path: ['name'], value: 'Bench Override' },
    {
      path: ['scripts'],
      value: [{ script: 'u:scripts/client.lua', props: {} }],
    },
  ];
  zone.entities = [placed[0]];
  zone.prefabs = {};
  const synced = syncAllPrefabInstances(zone);
  const root = synced.entities.find((entry) => entry.id === placed[0].id);
  expect(resourceLibrariesFor(zone)).toBeDefined();
  expect(root?.prefab).toBe('u:prefabs/bench.json');
  expect(root?.name).toBe('Bench Override');
  expect(root?.scripts).toEqual([{ script: 'u:scripts/client.lua', props: {} }]);
  expect(root?.prefabOverrides?.length).toBe(2);
});

test('one prefab at two revisions survives save, synchronization and Studio projection', async () => {
  const { encode } = await import('../src/engine/world');
  const { reference } = await import('../src/resources/catalog');
  const { exactPrefabs, prefabSourceFor, recordEntityOverrides } = await import('../src/engine/prefab');
  const zone = await decode(Bun.file(starter));
  const id = 'test:prefabs/same';
  const make = (revision: string) => reference({ id, revision });
  const pins = [make('1'), make('2')];
  const sources = pins.map(pin => ({
    name: pin.revision,
    nodes: [{ ...entity(pin.revision), id: 'root', mesh: 'test:models/shared' }],
  }));
  zone.resourceRefs = pins;
  zone.entities = sources.flatMap((source, i) => instantiate(source, { x: i }, id, pins[i]));
  zone.entities[0].prefabOverrides = [{ path: ['name'], value: 'Personal' }];
  const reopened = await decode(encode(zone));
  const lib = { version: 1 as const, rpg: '' };
  exactPrefabs.set(lib, new Map(sources.map((source, i) => [id + '@' + (i + 1), source])));
  rememberResourceLibraries(reopened, [lib]);
  // A pending refresh must not turn a transient inspector change into an untracked edit.
  const refresh = hydrateAuthoringResources(
    reopened,
    { clearPreferredExact() {} } as Parameters<typeof hydrateAuthoringResources>[1],
    { async resolveAuthoringRefs() { throw Error('simulated outage'); } } as unknown as Parameters<typeof hydrateAuthoringResources>[2],
  );
  const older = reopened.entities[0];
  const edited = recordEntityOverrides(reopened, older, { ...older, name: 'During refresh' });
  expect(edited.prefabOverrides).toContainEqual({ path: ['name'], value: 'During refresh' });
  await expect(refresh).rejects.toThrow('simulated outage');
  reopened.entities = syncAllPrefabInstances(reopened).entities;
  expect(reopened.entities.map(e => e.name)).toEqual(['Personal', '2']);
  expect(prefabSourceFor(reopened, id, pins[1])?.prefab.name).toBe('2');
  const models: Descriptor[] = pins.map(p => ({ ...p, id: 'test:models/shared', kind: 'model', audience: 'client', dependencies: [] }));
  const prefabs: Descriptor[] = pins.map((p, i) => ({ ...p, kind: 'prefab', audience: 'client', dependencies: [models[i]] }));
  const materials: Descriptor[] = models.map(m => ({ ...m, id: 'test:materials/shared', kind: 'material' }));
  const entries = [...models, ...prefabs, ...materials].map(d => [d.id + '@' + d.revision, d] as const);
  const hydrated: HydratedAuthoringResources = {
    descriptors: new Map(entries), descriptorsByLogical: new Map([[id, prefabs], [models[0].id, models], [materials[0].id, materials]]),
    handlesByRef: new Map(entries.map(([key], i) => [key, 'runtime:' + String(i).repeat(64)])),
    refsById: new Map(), refsByHandle: new Map(), renderLibraries: [],
  };
  const projected = projectAuthoringZone(reopened, hydrated);
  expect(projected.entities.map(e => e.mesh)).toEqual(['runtime:' + '0'.repeat(64), 'runtime:' + '1'.repeat(64)]);
  expect(projected.entities[0].prefab).not.toBe(projected.entities[1].prefab);
  expect(JSON.stringify(reopened.entities)).not.toContain('runtime:');
  const direct = {
    ...reopened,
    resourceRefs: [...models, ...materials].map((m) => reference(m)),
    entities: models.map((m, i) => ({
      ...entity('standalone', {}, m.id),
      meshRef: reference(m),
      solid: { width: 1, depth: 1, height: 1, color: '#ffffff', material: materials[i].id },
      materialRef: reference(materials[i]),
    })),
  };
  const directProjection = projectAuthoringZone(await decode(encode(direct)), hydrated);
  expect(directProjection.entities.map((e) => e.solid?.material)).toEqual([
    'runtime:' + '4'.repeat(64), 'runtime:' + '5'.repeat(64),
  ]);
  expect(directProjection.entities.map((e) => e.mesh)).toEqual(projected.entities.map((e) => e.mesh));
  expect(
    rewriteNodeReferences(
      direct.entities[0],
      undefined,
      (id, _field, deps) => deps?.find((d) => d.id === id)?.revision ?? 'missing',
    ).mesh,
  ).toBe('1');
  delete reopened.entities[0].prefabRef;
  expect(() => projectAuthoringZone(reopened, hydrated)).toThrow(/ambiguous/i);
  await expect(decode(encode(reopened))).rejects.toThrow(/ambiguous/i);
});

test('concurrent library exports can coexist and conflicting bare exports fail explicitly', async () => {
  const { libraryRevisionGuard } = await import('../src/engine/gameplay/library');
  const add = libraryRevisionGuard();
  const lib = { version: 1 as const, rpg: '' };
  add('test:library', { ...lib, prefabs: { chair: { name: 'Chair', nodes: [] } } });
  add('test:library', { ...lib, prefabs: { table: { name: 'Table', nodes: [] } } });
  expect(() => add('test:library', { ...lib, prefabs: { chair: { name: 'Other', nodes: [] } } })).toThrow(/ambiguous/i);
});
