import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collection,
  reference,
  resourceId,
  sha256,
  validateCatalog,
  type Descriptor,
  type Ref,
} from '../src/resources/catalog';
import {
  evaluateEmbeddedExportPolicy,
  evaluateExportPolicySync,
  evaluateZoneExportPolicy,
  ResourceExportBlockedError,
  normalizeDeclaredPolicy,
} from '../src/resources/restrictions';
import { Resources } from '../src/resources/resolver';
import { openDirectoryPack } from '../src/resources/directory';
import { openPack, writePack } from '../src/resources/zip';
import { projectPack } from '../src/resources/project';
import { buildEngineContentIndex } from '../src/resources/engineContentNode';
import {
  engineContentCollection,
  parseEngineContentIndexText,
} from '../src/resources/engineContent';
import { ZipWriter, BlobReader, BlobWriter } from '@zip.js/zip.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function revisionOf(value: string) {
  const blob = new Blob([value]);
  return { sha256: await sha256(blob), size: blob.size };
}

async function descriptor(
  id: string,
  kind: Descriptor['kind'],
  options: {
    data?: string;
    dependencies?: Ref[];
    restrictions?: Descriptor['restrictions'];
    restrictionProvenance?: Descriptor['restrictionProvenance'];
    audience?: Descriptor['audience'];
  } = {},
): Promise<Descriptor> {
  const data = options.data ?? id + ' body';
  const digest = await revisionOf(data);
  return {
    id: resourceId(id),
    revision: '1',
    sha256: digest.sha256,
    kind,
    audience: options.audience ?? 'client',
    size: digest.size,
    dependencies: options.dependencies ?? [],
    ...(options.restrictions?.length ? { restrictions: options.restrictions } : {}),
    ...(options.restrictionProvenance?.length
      ? { restrictionProvenance: options.restrictionProvenance }
      : {}),
  };
}

function catalogOf(id: string, resources: Descriptor[]) {
  return validateCatalog({
    format: 1,
    id: resourceId(id),
    revision: '1',
    requires: [],
    resources,
  });
}

test('catalog validation preserves declared restrictions and provenance, and rejects malformed policy', async () => {
  const restricted = await descriptor('policy:assets/one', 'content', {
    data: 'one',
    restrictions: ['export'],
    restrictionProvenance: [
      { restriction: 'export', authority: 'creator', source: 'alice' },
    ],
  });
  const catalog = catalogOf('policy:assets', [restricted]);
  expect(catalog.resources[0]!.restrictions).toEqual(['export']);
  expect(catalog.resources[0]!.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'creator', source: 'alice' },
  ]);

  expect(() =>
    validateCatalog({
      format: 1,
      id: resourceId('policy:bad'),
      revision: '1',
      requires: [],
      resources: [{ ...restricted, restrictions: ['not-a-right'] as never }],
    }),
  ).toThrow(/Invalid restrictions/);
  expect(() =>
    validateCatalog({
      format: 1,
      id: resourceId('policy:bad-provenance'),
      revision: '1',
      requires: [],
      resources: [
        {
          ...restricted,
          restrictions: undefined,
          restrictionProvenance: restricted.restrictionProvenance,
        } as never,
      ],
    }),
  ).toThrow(/Invalid/);

  const normalized = validateCatalog({
    format: 1,
    id: resourceId('policy:shorthand'),
    revision: '1',
    requires: [],
    resources: [{ ...restricted, restrictions: undefined, noExport: true } as never],
  });
  expect(normalized.resources[0]!.restrictions).toEqual(['export']);
});

test('dependency restrictions propagate along exact edges, do not bleed sideways, and recompute on a new revision', async () => {
  const open = await descriptor('policy:model/open', 'model', { data: 'open-model' });
  const restricted = await descriptor('policy:model/restricted', 'model', {
    data: 'restricted-model',
    restrictions: ['export'],
    restrictionProvenance: [{ restriction: 'export', authority: 'creator', source: 'alice' }],
  });
  const openRef = reference(open);
  const restrictedRef = reference(restricted);
  const uses = await descriptor('policy:prefab/uses', 'prefab', {
    data: 'uses',
    dependencies: [restrictedRef],
  });
  const usesAgain = await descriptor('policy:prefab/uses-again', 'prefab', {
    data: 'uses-again',
    dependencies: [reference(uses)],
  });
  const unrelated = await descriptor('policy:prefab/unrelated', 'prefab', {
    data: 'unrelated',
    dependencies: [openRef],
  });
  const usesV2 = { ...uses, revision: '2', dependencies: [openRef], data: 'uses-v2' };
  const resources = new Resources('client');
  resources.mount(
    collection(catalogOf('policy:graph', [open, restricted, uses, usesAgain, unrelated]), async (d) =>
      new Blob([d.id === uses.id ? 'uses' : d.id === unrelated.id ? 'unrelated' : d.id]),
    ),
  );
  resources.mount(
    collection(catalogOf('policy:graph-v2', [open, usesV2]), async () => new Blob(['uses-v2'])),
  );

  const blocked = resources.exportPolicy('policy:prefab/uses');
  expect(blocked.allowed).toBe(false);
  expect(blocked.restrictions).toEqual(['export']);
  expect(blocked.blockers).toHaveLength(1);
  expect(blocked.blockers[0]).toMatchObject({
    restriction: 'export',
    authority: 'creator',
    inherited: true,
    source: 'alice',
    resource: { id: 'policy:model/restricted' },
    path: [
      { id: 'policy:prefab/uses', revision: '1' },
      { id: 'policy:model/restricted', revision: '1' },
    ],
    reason: 'restriction',
  });

  const unrelatedPolicy = resources.exportPolicy('policy:prefab/unrelated');
  expect(unrelatedPolicy.allowed).toBe(true);
  expect(unrelatedPolicy.restrictions).toEqual([]);

  const transitive = resources.exportPolicy('policy:prefab/uses-again');
  expect(transitive.allowed).toBe(false);
  expect(transitive.blockers[0]!.path.map((entry) => entry.id)).toEqual([
    'policy:prefab/uses-again',
    'policy:prefab/uses',
    'policy:model/restricted',
  ]);
  expect(transitive.blockers[0]!.inherited).toBe(true);

  expect(
    resources.exportPolicy(reference({ id: resourceId('policy:prefab/uses'), revision: '2' }))
      .allowed,
  ).toBe(true);
  expect(resources.exportPolicy('policy:prefab/uses').allowed).toBe(false);
});

test('missing, invalid and cyclic dependency information fails closed with structured blockers', async () => {
  const root = await descriptor('policy:root', 'content', {
    data: 'root',
    dependencies: [
      reference({ id: resourceId('policy:missing'), revision: '1' }),
      reference({ id: resourceId('policy:wrong'), revision: '1' }),
    ],
  });
  const wrong = await descriptor('policy:wrong', 'content', { data: 'wrong' });
  const policy = evaluateExportPolicySync(
    root,
    (ref) => {
      if (ref.id === 'policy:wrong') return { ...wrong, revision: '9' };
      return undefined;
    },
  );
  expect(policy.allowed).toBe(false);
  expect(policy.restrictions).toEqual(['export']);
  expect(policy.blockers.map((entry) => entry.reason)).toEqual([
    'missing-dependency',
    'invalid-dependency',
  ]);
  expect(policy.blockers[0]!.path.map((entry) => entry.id)).toEqual([
    'policy:root',
    'policy:missing',
  ]);
  expect(policy.blockers[0]!.authority).toBe('unknown');

  const rootRef = reference({
    id: resourceId('policy:cycle-root'),
    revision: '1',
  });
  const cycle = await descriptor('policy:cycle-root', 'content', {
    data: 'cycle-root',
    dependencies: [reference({ id: resourceId('policy:cycle-child'), revision: '1' })],
  });
  const child = await descriptor('policy:cycle-child', 'content', {
    data: 'cycle-child',
    dependencies: [rootRef],
  });
  const cyclic = evaluateExportPolicySync(cycle, (ref) =>
    ref.id === 'policy:cycle-child' ? child : ref.id === 'policy:cycle-root' ? cycle : undefined,
  );
  expect(cyclic.allowed).toBe(false);
  expect(cyclic.blockers.some((entry) => entry.reason === 'cyclic-dependency')).toBe(true);
});

test('pack-wide restrictions apply to every member and member declarations cannot weaken them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-policy-pack-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  await writeFile(join(dir, 'a.txt'), 'alpha');
  await writeFile(join(dir, 'b.txt'), 'beta');
  await writeFile(
    join(dir, 'pack.yaml'),
    `format: 1
id: policy:pack
revision: "1"
restrictions:
  - export
resources:
  - id: policy:pack/a
    revision: "1"
    kind: content
    file: a.txt
  - id: policy:pack/b
    revision: "1"
    kind: content
    file: b.txt
`,
  );
  const pack = await openDirectoryPack(dir);
  for (const entry of pack.catalog.resources) {
    expect(entry.restrictions).toEqual(['export']);
    expect(entry.restrictionProvenance).toEqual([
      { restriction: 'export', authority: 'pack', source: 'policy:pack' },
    ]);
  }
  expect(evaluateExportPolicySync(pack.catalog.resources[0]!, () => undefined).allowed).toBe(false);

  const overrideDir = await mkdtemp(join(tmpdir(), 'inkforge-policy-override-'));
  cleanup.push(() => rm(overrideDir, { recursive: true, force: true, maxRetries: 3 }));
  await writeFile(join(overrideDir, 'a.txt'), 'alpha');
  await writeFile(
    join(overrideDir, 'pack.yaml'),
    `format: 1
id: policy:override-pack
revision: "1"
restrictions: [export]
resources:
  - id: policy:override-pack/a
    revision: "1"
    kind: content
    file: a.txt
    no-export: false
`,
  );
  await expect(openDirectoryPack(overrideDir)).rejects.toThrow(/cannot override mandatory pack restriction/);

  const memberDir = await mkdtemp(join(tmpdir(), 'inkforge-policy-member-'));
  cleanup.push(() => rm(memberDir, { recursive: true, force: true, maxRetries: 3 }));
  await writeFile(join(memberDir, 'a.txt'), 'alpha');
  await writeFile(
    join(memberDir, 'pack.yaml'),
    `format: 1
id: policy:member-pack
revision: "1"
resources:
  - id: policy:member-pack/a
    revision: "1"
    kind: content
    file: a.txt
    no-export: true
`,
  );
  const member = await openDirectoryPack(memberDir);
  expect(member.catalog.resources[0]!.restrictions).toEqual(['export']);
  expect(member.catalog.resources[0]!.restrictionProvenance?.[0]).toMatchObject({
    restriction: 'export',
    authority: 'pack',
  });
});

test('portable projectPack preserves pack and member restrictions', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/pack.yaml') {
        return new Response(`format: 1
id: policy:http-pack
revision: "1"
restrictions: [export]
resources:
  - id: policy:http-pack/a
    revision: "1"
    kind: content
    file: a.txt
`);
      }
      if (url.pathname === '/a.txt') return new Response('alpha');
      return new Response('missing', { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  const pack = await projectPack(`http://127.0.0.1:${server.port}/pack.yaml`);
  expect(pack.catalog.resources[0]!.restrictions).toEqual(['export']);
  expect(pack.catalog.resources[0]!.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'pack', source: 'policy:http-pack' },
  ]);
});

test('writePack rejects restricted content before reading payload bytes and pack round trips preserve policy', async () => {
  const restricted = await descriptor('policy:packed/restricted', 'content', {
    data: 'secret',
    restrictions: ['export'],
    restrictionProvenance: [{ restriction: 'export', authority: 'creator', source: 'alice' }],
  });
  const catalog = catalogOf('policy:packed', [restricted]);
  let reads = 0;
  const source = collection(catalog, async () => {
    reads++;
    return new Blob(['secret']);
  });
  let thrown: unknown;
  try {
    await writePack(source);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ResourceExportBlockedError);
  expect((thrown as ResourceExportBlockedError).policy.blockers[0]).toMatchObject({
    restriction: 'export',
    authority: 'creator',
    source: 'alice',
    path: [{ id: 'policy:packed/restricted', revision: '1' }],
  });
  expect(reads).toBe(0);

  // A hand-built restricted archive still validates and preserves provenance.
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  const member = 'resources/0';
  await writer.add(
    'manifest.json',
    new BlobReader(
      new Blob([
        JSON.stringify({
          ...catalog,
          resources: catalog.resources.map((entry) => ({ ...entry, file: member })),
        }),
      ]),
    ),
  );
  await writer.add(member, new BlobReader(new Blob(['secret'])));
  const archive = await writer.close();
  const opened = await openPack(archive);
  expect(opened.catalog.resources[0]!.restrictions).toEqual(['export']);
  expect(opened.catalog.resources[0]!.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'creator', source: 'alice' },
  ]);
  const mounted = new Resources('client');
  mounted.mount(opened);
  expect(mounted.exportPolicy('policy:packed/restricted').allowed).toBe(false);
});

test('unrestricted pack round trip remains exportable', async () => {
  const plain = await descriptor('policy:plain/item', 'content', { data: 'plain' });
  const catalog = catalogOf('policy:plain', [plain]);
  const source = collection(catalog, async () => new Blob(['plain']));
  const archive = await writePack(source);
  const opened = await openPack(archive);
  const mounted = new Resources('client');
  mounted.mount(opened);
  expect(mounted.exportPolicy('policy:plain/item').allowed).toBe(true);
});

test('engine content index binds operator restrictions and exposes them through Resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-engine-policy-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(dir, 'content');
  await mkdir(join(source, 'text'), { recursive: true });
  await writeFile(join(source, 'text', 'open.txt'), 'open');
  await writeFile(join(source, 'text', 'limited.txt'), 'limited');
  const built = await buildEngineContentIndex({
    sourceDir: source,
    restrictions: { 'text/limited.txt': ['export'] },
  });
  const parsed = await parseEngineContentIndexText(JSON.stringify(built));
  const limited = parsed.catalog.resources.find((entry) => entry.id === 'engine:text/limited.txt')!;
  expect(limited.restrictions).toEqual(['export']);
  expect(limited.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'operator', source: 'engine:content' },
  ]);
  const unrestricted = await buildEngineContentIndex({ sourceDir: source });
  expect(unrestricted.catalog.revision).not.toBe(built.catalog.revision);

  const resources = new Resources('client');
  resources.mount(
    engineContentCollection(parsed, async (relativePath) =>
      new Blob([await Bun.file(join(source, relativePath)).arrayBuffer()]),
    ),
  );
  const blocked = resources.exportPolicy(limited.id);
  expect(blocked.allowed).toBe(false);
  expect(blocked.blockers[0]).toMatchObject({
    restriction: 'export',
    authority: 'operator',
    inherited: false,
  });
  expect(resources.exportPolicy('engine:text/open.txt').allowed).toBe(true);
});

test('embedded local resource export policy blocks explicit and inherited restrictions', async () => {
  const restrictedModel = await descriptor('policy:local/restricted-model', 'model', {
    data: 'local-model',
    restrictions: ['export'],
    restrictionProvenance: [{ restriction: 'export', authority: 'creator', source: 'alice' }],
  });
  const modelRef = reference(restrictedModel);
  const explicit = evaluateEmbeddedExportPolicy(
    [
      {
        id: resourceId('project:representations/explicit'),
        revision: '1',
        sha256: 'a'.repeat(64),
        kind: 'representation',
        dependencies: [],
        restrictions: ['export'],
        restrictionProvenance: [{ restriction: 'export', authority: 'creator', source: 'alice' }],
      },
    ],
    () => undefined,
  );
  expect(explicit.allowed).toBe(false);
  expect(explicit.blockers[0]).toMatchObject({
    authority: 'creator',
    inherited: false,
    resource: { id: 'project:representations/explicit' },
  });

  const inherited = evaluateEmbeddedExportPolicy(
    [
      {
        id: resourceId('project:representations/inherited'),
        revision: '1',
        sha256: 'b'.repeat(64),
        kind: 'representation',
        dependencies: [modelRef],
      },
    ],
    (ref) => (ref.id === restrictedModel.id ? restrictedModel : undefined),
  );
  expect(inherited.allowed).toBe(false);
  expect(inherited.blockers[0]).toMatchObject({
    inherited: true,
    authority: 'creator',
    source: 'alice',
    resource: { id: restrictedModel.id },
    path: [
      { id: 'project:representations/inherited', revision: '1' },
      { id: restrictedModel.id, revision: '1' },
    ],
  });
  const open = evaluateEmbeddedExportPolicy(
    [
      {
        id: resourceId('project:representations/open'),
        revision: '1',
        sha256: 'c'.repeat(64),
        kind: 'representation',
        dependencies: [],
      },
    ],
    () => undefined,
  );
  expect(open.allowed).toBe(true);
});

test('writePack rejects unresolved non-engine dependency information', async () => {
  const root = await descriptor('policy:missing/root', 'content', {
    data: 'root',
    dependencies: [{ id: resourceId('policy:missing/dep'), revision: '1' }],
  });
  const source = collection(catalogOf('policy:missing', [root]), async () => new Blob(['root']));
  await expect(writePack(source)).rejects.toMatchObject({
    code: 'export_restricted',
    policy: {
      blockers: [
        {
          reason: 'missing-dependency',
          resource: { id: 'policy:missing/dep' },
        },
      ],
    },
  });
});

test('zone export policy blocks materialized restricted imports but allows reference-only imports', async () => {
  const restrictedPrefab = await descriptor('policy:imports/restricted-prefab', 'prefab', {
    data: 'restricted prefab body',
    restrictions: ['export'],
    restrictionProvenance: [{ restriction: 'export', authority: 'pack', source: 'policy:pack' }],
  });
  const prefabRef = reference(restrictedPrefab);
  const resolve = (ref: Ref) =>
    ref.id === restrictedPrefab.id ? restrictedPrefab : undefined;
  const embedded = evaluateZoneExportPolicy(
    {
      imports: { [restrictedPrefab.id]: prefabRef },
      prefabs: { [restrictedPrefab.id]: { name: 'Copy' } },
    },
    resolve,
  );
  expect(embedded.allowed).toBe(false);
  expect(embedded.blockers[0]).toMatchObject({
    authority: 'pack',
    source: 'policy:pack',
    inherited: false,
    resource: { id: restrictedPrefab.id },
    path: [{ id: restrictedPrefab.id, revision: '1' }],
  });

  const restrictedModel = await descriptor('policy:imports/restricted-gltf', 'model', {
    data: 'gltf body',
    restrictions: ['export'],
  });
  const referenceOnly = evaluateZoneExportPolicy(
    {
      imports: { [restrictedModel.id]: reference(restrictedModel) },
    },
    (ref) => (ref.id === restrictedModel.id ? restrictedModel : undefined),
  );
  expect(referenceOnly.allowed).toBe(true);

  const missingBody = evaluateZoneExportPolicy(
    {
      imports: {
        'policy:imports/missing': reference({ id: resourceId('policy:imports/missing'), revision: '1' }),
      },
      scripts: { 'policy:imports/missing': { source: 'return {}', defaults: {} } },
    },
    () => undefined,
  );
  expect(missingBody.allowed).toBe(false);
  expect(missingBody.blockers[0]).toMatchObject({
    reason: 'missing-dependency',
    resource: { id: 'policy:imports/missing' },
  });
});

test('normalizeDeclaredPolicy fills legacy source provenance instead of trusting missing origins', () => {
  const normalized = normalizeDeclaredPolicy(['export'], []);
  expect(normalized.restrictions).toEqual(['export']);
  expect(normalized.restrictionProvenance).toEqual([
    { restriction: 'export', authority: 'source' },
  ]);
});
