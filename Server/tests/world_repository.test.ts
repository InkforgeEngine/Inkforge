import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ContentRepository } from '../packages/gateway/content';
import { WorldRepository } from '../packages/gateway/worlds';
import { prepare } from '../packages/server/content';
import type { GatewayNodeClient } from '../packages/server/gatewayContent';
import { runtimeResourceHandle } from '../../src/resources/runtimeRefs';
import { DEFAULT_SERVER_SETTINGS } from '../packages/shared/settings';
import { decode, encode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { Resources } from '../../src/resources/resolver';
import {
  reference,
  resourceId,
  validateCatalog,
  type Ref,
} from '../../src/resources/catalog';

const root = resolve(import.meta.dir, '../..');
const modelDir = join(root, 'public/content/models/characters/SuperheroBase');
const starter = join(root, 'public/starter.inkforge');

function bytes(value: Uint8Array) {
  const out = new Uint8Array(value.byteLength);
  out.set(value);
  return out;
}

test('world saves keep pinned baseline revisions and reject unauthorized new private references', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-world-auth-'));
  try {
    const db = new Database(':memory:');
    const content = new ContentRepository(db, 'repo-auth', join(dir, 'content'), DEFAULT_SERVER_SETTINGS.content);
    const worlds = new WorldRepository(db, 'repo-auth', join(dir, 'content'), content);
    const owner = {
      account: 'world_owner',
      access: {
        roles: ['admin'],
        permissions: {},
        effective: { permissions: { 'content.*': true, 'account.login': true } },
      },
    };
    const editor = {
      account: 'world_editor',
      access: { roles: ['player'], permissions: {}, effective: { permissions: {} } },
    };
    const putLibrary = async (name: string) => {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ version: 1, rpg: '{}', name }),
      ) as Uint8Array<ArrayBuffer>;
      const sha = await sha256For(new Blob([bytes]));
      await content.putBlob(owner, bytes, sha);
      return content.commit(owner, {
        path: 'libs/base',
        kind: 'library',
        audience: 'client',
        visibility: 'public',
        sha256: sha,
        dependencies: [],
        publish: true,
      });
    };
    const first = await putLibrary('Baseline V1');
    const libId = first.id;
    const other = await content.commit(
      owner,
      {
        path: 'libs/other',
        kind: 'library',
        audience: 'client',
        visibility: 'public',
        sha256: first.revisions[0]!.sha256,
        dependencies: [],
        publish: true,
      },
    );
    const starterBytes = bytes(await readFile(starter));
    const baseZone = await decode(new Blob([starterBytes]));
    baseZone.id = 'baseline';
    baseZone.name = 'Baseline';
    baseZone.libraryRefs = [];
    baseZone.transitions = {};
    const config = { id: 'baseline', file: 'baseline.inkforge', dependencies: [libId] };
    const v1Doc = bytes(new Uint8Array(await (await encode(baseZone)).arrayBuffer()));
    const v1 = await worlds.saveRevision({
      worldId: 'baseline',
      bytes: v1Doc,
      config,
      createdBy: 'migration',
      authorizeDeclared: true,
    });
    expect(v1.manifest.serverRoots).toEqual([
      expect.objectContaining({ id: libId, revision: '1' }),
    ]);

    // Publish a newer revision, then make the resource private. An editor without
    // content permission must not upgrade the baseline to that newer private rev.
    const second = await putLibrary('Baseline V2');
    expect(second.publishedRevision).toBe('2');
    await content.updateAccess(owner, libId, { visibility: 'private' });
    baseZone.name = 'Baseline edited by world editor';
    const v2Doc = bytes(new Uint8Array(await (await encode(baseZone)).arrayBuffer()));
    const v2 = await worlds.saveRevision({
      worldId: 'baseline',
      bytes: v2Doc,
      config,
      createdBy: editor.account,
      actor: editor,
    });
    expect(v2.manifest.serverRoots.find((ref) => ref.id === libId)?.revision).toBe('1');

    // A completely new private resource ID cannot be added by the world editor.
    await content.updateAccess(owner, other.id, { visibility: 'private' });
    baseZone.name = 'Baseline unauthorized';
    const v3Doc = bytes(new Uint8Array(await (await encode(baseZone)).arrayBuffer()));
    await expect(
      worlds.saveRevision({
        worldId: 'baseline',
        bytes: v3Doc,
        config: { ...config, dependencies: [libId, other.id] },
        createdBy: editor.account,
        actor: editor,
      }),
    ).rejects.toThrow(/Access denied/);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const sha256For = async (blob: Blob) => {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
};

test('publication pointer updates when reverting to an existing immutable document digest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-world-pointers-'));
  try {
    const db = new Database(':memory:');
    const content = new ContentRepository(db, 'pointers', join(dir, 'content'), DEFAULT_SERVER_SETTINGS.content);
    const worlds = new WorldRepository(db, 'pointers', join(dir, 'content'), content);
    const zone = await decode(new Blob([bytes(await readFile(starter))]));
    zone.id = 'roundtrip';
    zone.libraryRefs = [];
    zone.transitions = {};
    const config = { id: 'roundtrip', file: 'roundtrip.inkforge' };
    const docA = bytes(new Uint8Array(await (await encode(zone)).arrayBuffer()));
    const savedA = await worlds.saveRevision({ worldId: 'roundtrip', bytes: docA, config, createdBy: 'a' });
    zone.name = 'Second revision';
    const docB = bytes(new Uint8Array(await (await encode(zone)).arrayBuffer()));
    const savedB = await worlds.saveRevision({ worldId: 'roundtrip', bytes: docB, config, createdBy: 'a' });
    expect(worlds.bundleFor('roundtrip', 'published').revision).toBe(savedB.revision);
    expect(worlds.bundleFor('roundtrip', 'current').revision).toBe(savedA.revision);
    worlds.activate('roundtrip', savedB.revision);
    expect(worlds.bundleFor('roundtrip', 'current').revision).toBe(savedB.revision);
    const revert = await worlds.saveRevision({ worldId: 'roundtrip', bytes: docA, config, createdBy: 'a' });
    expect(revert.revision).toBe(savedA.revision);
    expect(worlds.bundleFor('roundtrip', 'published').revision).toBe(savedA.revision);
    expect(worlds.bundleFor('roundtrip', 'current').revision).toBe(savedB.revision);
    worlds.activate('roundtrip', savedA.revision);
    expect(worlds.bundleFor('roundtrip', 'current').revision).toBe(savedA.revision);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('gateway world manifests resolve concurrent exact resource revisions with real model and prefab bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-world-repo-'));
  try {
    const db = new Database(':memory:');
    const content = new ContentRepository(
      db,
      'repo-test',
      join(dir, 'content'),
      DEFAULT_SERVER_SETTINGS.content,
    );
    const worlds = new WorldRepository(db, 'repo-test', join(dir, 'content'), content);

    const textures = [
      'T_Hair_1_Normal.png',
      'T_Hair_1_BaseColor.png',
      'T_Eye_Normal.png',
      'T_Eye_Brown.png',
      'T_Superhero_Male_Normal.png',
      'T_Superhero_Male_Dark.png',
      'T_Superhero_Male_Roughness.png',
    ];
    const textureRefs: Ref[] = [];
    for (const name of textures) {
      const imported = await content.importLegacyResource({
        sourceKey: `model-dir:${name}`,
        id: `test:models/${name}`,
        kind: 'texture',
        audience: 'client',
        bytes: bytes(await readFile(join(modelDir, name))),
        dependencies: [],
        visibility: 'public',
      });
      textureRefs.push(reference(imported.descriptor));
    }
    const bin = await content.importLegacyResource({
      sourceKey: 'model-dir:bin',
      id: 'test:models/Superhero_Male_FullBody.bin',
      kind: 'binary',
      audience: 'client',
      bytes: bytes(await readFile(join(modelDir, 'Superhero_Male_FullBody.bin'))),
      dependencies: [],
      visibility: 'public',
    });
    const gltfRaw = await readFile(join(modelDir, 'Superhero_Male_FullBody.gltf'), 'utf8');
    const modelId = resourceId('test:models/Superhero_Male_FullBody.gltf');
    const modelDeps = [reference(bin.descriptor), ...textureRefs];
    const model1 = await content.importLegacyResource({
      sourceKey: 'model-dir:gltf:v1',
      id: modelId,
      kind: 'model',
      audience: 'client',
      bytes: bytes(new TextEncoder().encode(gltfRaw)),
      dependencies: modelDeps,
      visibility: 'public',
    });
    expect(model1.descriptor.sha256).toHaveLength(64);
    const gltfV2 = JSON.parse(gltfRaw) as { asset?: { generator?: string } };
    gltfV2.asset = { ...(gltfV2.asset ?? {}), generator: 'inkforge-m2-revision-two' };
    const model2 = await content.importLegacyResource({
      sourceKey: 'model-dir:gltf:v2',
      id: modelId,
      kind: 'model',
      audience: 'client',
      bytes: bytes(new TextEncoder().encode(JSON.stringify(gltfV2))),
      dependencies: modelDeps,
      visibility: 'public',
    });
    expect(model2.descriptor.revision).not.toBe(model1.descriptor.revision);
    expect(content.exactDescriptorSystem(modelId, model1.descriptor.revision).sha256).not.toBe(
      content.exactDescriptorSystem(modelId, model2.descriptor.revision).sha256,
    );

    const prefabId = (name: string) => `test:prefabs/${name}` as `${string}:${string}`;
    const prefab = (model: Ref, label: string) =>
      JSON.stringify({
        name: label,
        nodes: [
          {
            id: 'statue-root',
            name: label,
            enabled: true,
            transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
            mesh: model.id,
            scripts: [],
            wires: [],
          },
        ],
      });
    const prefab1 = await content.importLegacyResource({
      sourceKey: 'prefab:v1',
      id: prefabId('statue-v1'),
      kind: 'prefab',
      audience: 'client',
      bytes: bytes(new TextEncoder().encode(prefab(reference(model1.descriptor), 'Statue v1'))),
      dependencies: [reference(model1.descriptor)],
      visibility: 'public',
    });
    const prefab2 = await content.importLegacyResource({
      sourceKey: 'prefab:v2',
      id: prefabId('statue-v2'),
      kind: 'prefab',
      audience: 'client',
      bytes: bytes(new TextEncoder().encode(prefab(reference(model2.descriptor), 'Statue v2'))),
      dependencies: [reference(model2.descriptor)],
      visibility: 'public',
    });

    const starterBytes = bytes(await readFile(starter));
    const zone = await decode(new Blob([starterBytes]));
    zone.id = 'gallery';
    zone.name = 'Gallery';
    zone.libraryRefs = [];
    zone.rpg = undefined;
    zone.ai = undefined;
    zone.scripts = {};
    zone.prefabs = {};
    zone.assets = {};
    zone.dialogue = undefined;
    zone.narrative = undefined;
    zone.encounters = undefined;
    zone.factions = undefined;
    zone.transitions = {};
    zone.entities = [entity('start', zone.spawns.start)];
    zone.entities[0].spawn = 'start';
    zone.resourceRefs = [reference(prefab1.descriptor), reference(prefab2.descriptor)];
    const privateScript = await content.importLegacyResource({
      sourceKey: 'private-script',
      id: 'test:scripts/private.lua',
      kind: 'script',
      audience: 'server',
      bytes: bytes(new TextEncoder().encode('return { secret = true }\n')),
      dependencies: [],
      visibility: 'private',
    });
    zone.resourceRefs.push(reference(privateScript.descriptor));
    const doc = bytes(new Uint8Array(await (await encode(zone)).arrayBuffer()));
    const config = { id: 'gallery', file: 'gallery.inkforge' };
    const saved = await worlds.saveRevision({
      worldId: 'gallery',
      bytes: doc,
      config,
      createdBy: 'tester',
    });
    expect(saved.manifest.serverRoots.map((r) => r.id).sort()).toEqual([
      prefabId('statue-v1'),
      prefabId('statue-v2'),
      privateScript.descriptor.id,
    ]);
    expect(saved.manifest.client.some((d) => d.id === privateScript.descriptor.id)).toBe(false);
    const modelDescriptors = saved.manifest.server.filter((d) => d.id === modelId);
    expect(modelDescriptors.map((d) => d.revision).sort()).toEqual(
      [model1.descriptor.revision, model2.descriptor.revision].sort(),
    );
    expect(saved.manifest.metrics.revisionCount).toBeGreaterThan(10);

    const catalog = validateCatalog({
      format: 1,
      id: resourceId('environment:gallery/closure'),
      revision: saved.revision,
      requires: [],
      resources: saved.manifest.server,
    });
    const resolver = new Resources('server');
    resolver.mount({
      catalog,
      retention: 'transient',
      async read(ref) {
        return new Blob([content.readRevisionSystem(ref.id, ref.revision).bytes]);
      },
    });
    const r1 = reference(model1.descriptor);
    const r2 = reference(model2.descriptor);
    expect(resolver.describe(r1).sha256).toBe(model1.descriptor.sha256);
    expect(resolver.describe(r2).sha256).toBe(model2.descriptor.sha256);
    expect(resolver.plan(reference(prefab1.descriptor)).some((d) => d.id === modelId && d.revision === model1.descriptor.revision)).toBe(true);
    expect(resolver.plan(reference(prefab1.descriptor)).some((d) => d.id === modelId && d.revision === model2.descriptor.revision)).toBe(false);
    const resolvedBytes = new Uint8Array(await (await resolver.read(r1)).arrayBuffer());
    const expectedBytes = await readFile(join(modelDir, 'Superhero_Male_FullBody.gltf'));
    expect(Buffer.from(resolvedBytes).equals(expectedBytes)).toBe(true);

    const nodeContent = {
      loadDescriptor: async (
        _worldId: string,
        _worldRevision: string,
        descriptor: { id: string; revision: string },
      ) => content.readRevisionSystem(descriptor.id, descriptor.revision).bytes,
    } as unknown as GatewayNodeClient;
    const prepared = await prepare(config, {
      document: doc,
      manifest: saved.manifest,
      nodeContent,
    });
    expect(prepared.zone.assets[modelId]).toBeDefined();
    const scriptHandle = await runtimeResourceHandle(
      reference({
        id: privateScript.descriptor.id,
        revision: privateScript.descriptor.revision,
        ...(privateScript.descriptor.sha256 ? { sha256: privateScript.descriptor.sha256 } : {}),
      }),
    );
    expect(prepared.zone.scripts[scriptHandle]?.audience).toBe('server');
    expect(prepared.environment).toEqual({
      worldId: 'gallery',
      revision: saved.revision,
    });
    expect(prepared.catalogs.size).toBe(0);
    expect(prepared.downloads.size).toBe(0);
    const prefab1Handle = await runtimeResourceHandle(reference(prefab1.descriptor));
    const prefab2Handle = await runtimeResourceHandle(reference(prefab2.descriptor));
    const model1Handle = await runtimeResourceHandle(reference(model1.descriptor));
    const model2Handle = await runtimeResourceHandle(reference(model2.descriptor));
    expect(prepared.zone.prefabs[prefab1.descriptor.id]?.nodes[0]?.mesh).toBe(model1Handle);
    expect(prepared.zone.prefabs[prefab2.descriptor.id]?.nodes[0]?.mesh).toBe(model2Handle);
    expect(prepared.zone.assets[model1Handle]).toBeDefined();
    expect(prepared.zone.assets[model2Handle]).toBeDefined();
    expect(prefab1Handle).not.toBe(prefab2Handle);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
