import { expect, test } from 'bun:test';
import { decode } from '../src/engine/world';
import { entity, instantiate, type Prefab } from '../src/engine/scene';
import { rememberResourceLibraries, resourceLibrariesFor } from '../src/engine/gameplay/library';
import { syncAllPrefabInstances } from '../src/engine/prefab';
import { clientEnvironmentDocument } from '../src/resources/project';
import { rewriteNodeReferences } from '../src/resources/environmentHydration';
import { payloadRequiredReferences } from '../src/resources/authoringSchemas';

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
