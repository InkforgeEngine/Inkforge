import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { publish } from '../../src/resources/publication';
import { resourceId, sha256 } from '../../src/resources/catalog';
import { libraryResourceText, parseLibrary, type GameLibrary } from '../../src/engine/gameplay/library';
import { makeZone, encode, decode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { defaults } from '../../src/engine/terrain';
import type { Library } from '../../src/engine/materials';
import { prepare } from '../packages/server/content';

const library: Library = {
  surfaces: [{ id: 'grass', name: 'Grass', role: 'base', faces: {} }],
  images: {},
};

test('server publication projects pack and zone libraries and strips AI from client zone/prefabs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkforge-ai-publication-'));
  const worldsDir = join(root, 'worlds');
  await mkdir(worldsDir, { recursive: true });
  try {
    const libraryId = resourceId('test:ai-publication/library');
    const markerId = resourceId('test:ai-publication/marker');
    const prefabId = resourceId('test:ai-publication/prefab');
    const serverScriptId = resourceId('test:ai-publication/server-script');
    const rawPrefab = JSON.stringify({
      name: 'Pack Trap',
      nodes: [
        {
          ...entity('Pack Trap'),
          ai: { enabled: true },
          affordances: { warmth: 0.4 },
          scripts: [{ script: serverScriptId, props: {} }],
        },
      ],
    });
    const rawPrefabSha = await sha256(new Blob([rawPrefab]));
    const serverScriptBytes = 'local Secret = true\nreturn {}';
    const serverScriptSha = await sha256(new Blob([serverScriptBytes]));
    const lib: GameLibrary = {
      version: 1,
      id: libraryId,
      rpg: '{}',
      ai: {
        channels: { warmth: { name: 'Warmth' } },
        profiles: { campfire: { values: { warmth: 0.8 } } },
        personalities: { bold: { traitBiases: { courage: 10 } } },
        behaviours: {
          smith: {
            defaultPersonality: 'bold',
            actions: [{ action: 'forge' }],
          },
        },
        actions: {
          forge: {
            target: { kind: 'self' },
            scoring: { base: 1, considerations: [] },
            steps: [{ kind: 'lua', module: 'ai/forge.lua', export: 'onForge' }],
          },
        },
      },
      scripts: {
        'ai/forge.lua': {
          source: 'local Secret = true\nreturn {}',
          defaults: {},
          kind: 'module',
          audience: 'server',
        },
        'ai/shared.lua': { source: 'return {}', defaults: {}, kind: 'module', audience: 'shared' },
      },
      prefabs: {
        trap: {
          name: 'Trap',
          nodes: [
            {
              ...entity('Trap'),
              ai: { enabled: true, behaviour: 'smith' },
              affordanceProfile: 'campfire',
              affordances: { warmth: 0.5 },
              scripts: [{ script: 'ai/forge.lua', props: {} }],
            },
          ],
        },
      },
    };
    const rawLibrary = libraryResourceText(lib);
    const rawSha = await sha256(new Blob([rawLibrary]));
    const pack = await publish(
      { id: resourceId('test:ai-publication'), revision: '1' },
      [
        {
          id: libraryId,
          revision: '1',
          kind: 'library',
          audience: 'client',
          dependencies: [],
          data: new Blob([rawLibrary]),
        },
        {
          id: markerId,
          revision: '1',
          kind: 'script',
          audience: 'client',
          dependencies: [],
          data: new Blob(['return {}']),
        },
        {
          id: serverScriptId,
          revision: '1',
          kind: 'script',
          audience: 'server',
          dependencies: [],
          data: new Blob([serverScriptBytes]),
        },
        {
          id: prefabId,
          revision: '1',
          kind: 'prefab',
          audience: 'client',
          dependencies: [{ id: libraryId, revision: '1', sha256: rawSha }],
          data: new Blob([rawPrefab]),
        },
      ],
      [{ id: 'engine:foundation', revision: '1' }],
    );

    const zone = makeZone('AI Publication', library, { ...defaults, width: 8, depth: 8 });
    zone.id = 'ai_publication';
    zone.libraryRefs = [libraryId];
    zone.entities[0].ai = { enabled: true, behaviour: 'smith' };
    zone.entities[0].affordanceProfile = 'campfire';
    zone.entities[0].affordances = { warmth: 0.6 };
    zone.prefabs = {
      trap: {
        name: 'Trap',
        nodes: [
          {
            ...entity('Trap'),
            ai: { enabled: true },
            affordances: { warmth: 0.3 },
          },
        ],
      },
    };
    await Bun.write(join(worldsDir, 'ai_publication.inkforge'), encode(zone));

    const prepared = await prepare(
      { id: 'ai_publication', file: 'ai_publication.inkforge', dependencies: [markerId] },
      { worldsDir, sharedAssets: [pack] },
    );

    expect(prepared.zone.ai?.channels?.warmth.name).toBe('Warmth');
    expect(prepared.downloads.has(rawSha)).toBe(false);

    const packCatalog = prepared.catalogs.get('test:ai-publication');
    const publishedLibrary = packCatalog?.resources.find((resource) => resource.id === libraryId);
    expect(publishedLibrary).toBeDefined();
    expect(publishedLibrary?.sha256).not.toBe(rawSha);
    const projectedLibrary = parseLibrary(
      await (await prepared.downloads.get(publishedLibrary!.sha256!)!()).text(),
    );
    expect(projectedLibrary.ai).toBeUndefined();
    expect(projectedLibrary.scripts?.['ai/forge.lua']).toBeUndefined();
    expect(projectedLibrary.scripts?.['ai/shared.lua']).toBeDefined();
    const projectedNode = projectedLibrary.prefabs?.trap.nodes[0];
    expect(projectedNode?.ai).toBeUndefined();
    expect(projectedNode?.affordances).toBeUndefined();
    expect(projectedNode?.affordanceProfile).toBeUndefined();
    expect(projectedNode?.scripts.map((a) => a.script)).toEqual([]);

    const publishedPrefab = packCatalog?.resources.find((resource) => resource.id === prefabId);
    expect(publishedPrefab?.sha256).not.toBe(rawPrefabSha);
    expect(
      publishedPrefab?.dependencies.find((dependency) => dependency.id === libraryId)?.sha256,
    ).toBe(publishedLibrary?.sha256);
    expect(
      publishedPrefab?.dependencies.some((dependency) => dependency.id === serverScriptId),
    ).toBe(false);
    const projectedPrefab = JSON.parse(
      await (await prepared.downloads.get(publishedPrefab!.sha256!)!()).text(),
    ) as { nodes: Array<Record<string, unknown>> };
    expect(projectedPrefab.nodes[0].ai).toBeUndefined();
    expect(projectedPrefab.nodes[0].affordances).toBeUndefined();
    expect(projectedPrefab.nodes[0].scripts).toEqual([]);

    for (const rawDigest of [rawSha, rawPrefabSha, serverScriptSha]) {
      expect(prepared.downloads.get(rawDigest)).toBeUndefined();
      for (const catalog of prepared.catalogs.values()) {
        expect(catalog.resources.some((resource) => resource.sha256 === rawDigest)).toBe(false);
      }
    }

    let clientZoneBlob: Blob | undefined;
    for (const catalog of prepared.catalogs.values()) {
      const descriptor = catalog.resources.find(
        (resource) => resource.kind === 'zone' && resource.id === 'world:zones/ai_publication',
      );
      if (descriptor?.sha256) {
        clientZoneBlob = await prepared.downloads.get(descriptor.sha256)!();
        break;
      }
    }
    expect(clientZoneBlob).toBeDefined();
    const publishedZone = await decode(clientZoneBlob!);
    expect(publishedZone.ai).toBeUndefined();
    expect(publishedZone.entities[0].ai).toBeUndefined();
    expect(publishedZone.entities[0].affordances).toBeUndefined();
    expect(publishedZone.entities[0].affordanceProfile).toBeUndefined();
    expect(publishedZone.prefabs.trap.nodes[0].ai).toBeUndefined();
    expect(publishedZone.prefabs.trap.nodes[0].affordances).toBeUndefined();
    for (const catalog of prepared.catalogs.values()) {
      for (const resource of catalog.resources) {
        for (const dependency of resource.dependencies) {
          expect([rawSha, rawPrefabSha, serverScriptSha]).not.toContain(dependency.sha256);
        }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
