import { expect, test } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { entity, instantiate, SceneData, type Entity, type Prefab } from '../src/engine/scene';
import { decode, encode, makeZone, type Zone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import {
  availableAffordanceChannels,
  availableAffordanceProfiles,
  findChannelReferences,
  findProfileReferences,
  resolveAffordanceProfile,
  resolveEntityAffordances,
} from '../src/engine/ai/affordances';
import { validateLibraryChange, validateZoneAi } from '../src/engine/ai/content';
import { clientLibrary } from '../src/engine/gameplay/library';
import { librariesFor, rememberLibraries, type GameLibrary } from '../src/engine/gameplay/library';
import {
  AiReferenceError,
  createChannelInScope,
  createProfileInScope,
  deleteChannelInScope,
  deleteProfileInScope,
  renameChannelInScope,
  renameProfileInScope,
  updateProfileInScope,
} from '../src/editor/aiAuthoring';
import { clientZone } from '../src/resources/project';
import { applyAuthorDelta } from '../Server/packages/shared/authoring';
import type { WorldPermissionSet } from '../Server/packages/shared/permissions';

const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();
const allPermissions = {
  read: true,
  maintenance: true,
  edit: true,
  resources: true,
  scripts: true,
  'scripts.server': true,
  save: true,
  publish: true,
} as WorldPermissionSet;

const makeZoneBlank = () =>
  makeZone(
    'Affordance Test',
    {
      surfaces: ['grass'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 16, depth: 16 },
    { ...settings, range: 0, roughness: 0 },
  );

async function editor(zone: Zone, options?: ConstructorParameters<typeof Session>[7]) {
  const bridge = (await createLuaBridge()) as unknown as EngineBridge;
  const logs: string[] = [];
  let saved: Blob | undefined;
  const s = new Session(
    zone,
    new Modes(grants),
    bridge,
    bootstrap,
    {
      async save(target) {
        saved = encode(target);
      },
      async load() {
        return zone;
      },
    },
    () => {},
    undefined,
    options,
  );
  s.logs = logs;
  s.modeTo('editor');
  return {
    s,
    logs,
    getSaved: () => saved,
    dispose() {
      s.dispose();
      bridge.close();
    },
  };
}

function channelProfileZone() {
  const zone = makeZoneBlank();
  zone.ai = {
    channels: {
      warmth: { name: 'Warmth', description: 'Radiated heat' },
      light: { name: 'Light', description: 'Visible illumination' },
    },
    profiles: {
      campfire: { name: 'Campfire', description: 'A fire', values: { warmth: 0.8, light: 0.5 } },
      heater: { name: 'Heater', description: 'A stove', values: { warmth: 0.3, light: 0.1 } },
    },
  };
  return zone;
}

test('affordance resolution overlays direct values over profiles and preserves explicit zero', () => {
  const zone = channelProfileZone();
  const e = entity('Campfire');
  e.affordanceProfile = 'campfire';
  e.affordances = { warmth: 0, comfort: 0.2 };
  const resolved = resolveEntityAffordances(zone, e);
  expect(resolved.profileId).toBe('campfire');
  expect(resolved.inherited).toEqual({ warmth: 0.8, light: 0.5 });
  expect(resolved.direct).toEqual({ warmth: 0, comfort: 0.2 });
  expect(resolved.values.warmth).toBe(0);
  expect(resolved.values.light).toBe(0.5);
  expect(resolved.values.comfort).toBe(0.2);
  expect(resolved.errors).toEqual([]);

  const available = availableAffordanceChannels(zone).map((c) => c.id);
  expect(available).toContain('warmth');
  expect(available).toContain('social');
  expect(availableAffordanceChannels(zone).find((c) => c.id === 'social')?.builtin).toBe(true);
  expect(availableAffordanceProfiles(zone).map((p) => p.id)).toEqual(
    expect.arrayContaining(['campfire', 'heater']),
  );

  const missing = resolveEntityAffordances(zone, { affordanceProfile: 'missing' });
  expect(missing.errors[0]).toContain('Unknown affordance profile');
  expect(() =>
    resolveEntityAffordances(zone, { affordanceProfile: 'missing' }, { strict: true }),
  ).toThrow(/Unknown affordance profile/);
  expect(resolveAffordanceProfile(zone, 'campfire').values).toEqual({ warmth: 0.8, light: 0.5 });
});

test('local scope channel/profile authoring, save-as-profile values, explicit zero and undo/redo', async () => {
  const zone = makeZoneBlank();
  const e = entity('Campfire');
  zone.entities.push(e);
  const { s, dispose } = await editor(zone);
  try {
    await createChannelInScope(s, 'local', 'warmth', { name: 'Warmth' });
    await createChannelInScope(s, 'local', 'light', { name: 'Light' });
    await expect(createChannelInScope(s, 'local', 'social', { name: 'Shadow' })).rejects.toThrow(
      /reserved built-in/,
    );
    s.select(e.id);
    s.edit({ affordances: { warmth: 0.7, light: 0.2 } });

    const captured = resolveEntityAffordances(s.zone, s.current!).values;
    expect(captured).toEqual({ warmth: 0.7, light: 0.2 });
    await createProfileInScope(s, 'local', 'campfire', {
      name: 'Campfire',
      values: captured,
    });
    // Assigning a profile explicitly clears redundant direct values.
    s.edit({ affordanceProfile: 'campfire', affordances: undefined });
    expect(resolveEntityAffordances(s.zone, s.current!).values).toEqual({
      warmth: 0.7,
      light: 0.2,
    });

    // Profile change propagates; explicit direct zero suppresses inherited value.
    await updateProfileInScope(s, 'local', 'campfire', {
      name: 'Campfire',
      values: { warmth: 0.4, light: 0.2 },
    });
    expect(resolveEntityAffordances(s.zone, s.current!).values.warmth).toBe(0.4);
    s.edit({ affordances: { warmth: 0 } });
    expect(resolveEntityAffordances(s.zone, s.current!).values).toEqual({
      warmth: 0,
      light: 0.2,
    });

    // Undo last edit restores profile inheritance.
    s.step();
    expect(resolveEntityAffordances(s.zone, s.current!).values.warmth).toBe(0.4);
    // Undo profile value update restores the previous authored profile.
    s.step();
    expect(resolveEntityAffordances(s.zone, s.current!).values.warmth).toBe(0.7);
    s.step(true);
    expect(resolveEntityAffordances(s.zone, s.current!).values.warmth).toBe(0.4);

    const decoded = await decode(encode(s.zone));
    validateZoneAi(decoded);
    const restored = decoded.entities.find((n) => n.id === e.id)!;
    expect(resolveEntityAffordances(decoded, restored).values).toEqual({
      warmth: 0.4,
      light: 0.2,
    });
  } finally {
    dispose();
  }
});

test('prefab profile assignments and instance channel overrides survive profile and source updates', async () => {
  const zone = channelProfileZone();
  const root = entity('Camp Root');
  root.affordanceProfile = 'campfire';
  const prefab: Prefab = { name: 'Camp', nodes: [root] };
  zone.prefabs.camp = prefab;
  const a = instantiate(prefab, { x: 2, z: 2 }, 'camp');
  const b = instantiate(prefab, { x: 5, z: 2 }, 'camp');
  zone.entities.push(...a, ...b);
  const { s, dispose } = await editor(zone);
  try {
    const rootA = a[0],
      rootB = b[0];
    const find = (id: string) => s.zone.entities.find((e) => e.id === id)!;

    s.select(rootA.id);
    s.edit({ affordances: { warmth: 0 } });
    expect(find(rootA.id).prefabOverrides).toContainEqual({
      path: ['affordances', 'warmth'],
      value: 0,
    });
    expect(resolveEntityAffordances(s.zone, find(rootA.id)).values).toEqual({
      warmth: 0,
      light: 0.5,
    });
    expect(resolveEntityAffordances(s.zone, find(rootB.id)).values).toEqual({
      warmth: 0.8,
      light: 0.5,
    });

    await updateProfileInScope(s, 'local', 'campfire', {
      name: 'Campfire',
      values: { warmth: 0.9, light: 0.6 },
    });
    expect(resolveEntityAffordances(s.zone, find(rootA.id)).values).toEqual({
      warmth: 0,
      light: 0.6,
    });
    expect(resolveEntityAffordances(s.zone, find(rootB.id)).values).toEqual({
      warmth: 0.9,
      light: 0.6,
    });

    // Reset restores the current inherited value, not the original creation-time value.
    s.select(rootA.id);
    s.resetOverride(['affordances', 'warmth']);
    expect(resolveEntityAffordances(s.zone, find(rootA.id)).values).toEqual({
      warmth: 0.9,
      light: 0.6,
    });
    s.select(rootA.id);
    s.edit({ affordances: { warmth: 0.25 } });

    s.openPrefabEdit('camp');
    s.select(root.id);
    s.edit({ affordanceProfile: 'heater' });
    s.commitPrefabEdit();
    expect(find(rootA.id).affordanceProfile).toBe('heater');
    expect(find(rootA.id).prefabOverrides).toContainEqual({
      path: ['affordances', 'warmth'],
      value: 0.25,
    });
    expect(resolveEntityAffordances(s.zone, find(rootA.id)).values).toEqual({
      warmth: 0.25,
      light: 0.1,
    });
    expect(resolveEntityAffordances(s.zone, find(rootB.id)).values).toEqual({
      warmth: 0.3,
      light: 0.1,
    });

    const decoded = await decode(encode(s.zone));
    const restoredA = decoded.entities.find((e) => e.id === rootA.id)!;
    const restoredB = decoded.entities.find((e) => e.id === rootB.id)!;
    expect(resolveEntityAffordances(decoded, restoredA).values).toEqual({
      warmth: 0.25,
      light: 0.1,
    });
    expect(resolveEntityAffordances(decoded, restoredB).values).toEqual({
      warmth: 0.3,
      light: 0.1,
    });
  } finally {
    dispose();
  }
});

test('reference-aware local rename/delete updates definitions, values, considerations and overrides', async () => {
  const zone = channelProfileZone();
  zone.ai!.considerations = {
    seek_warmth: {
      name: 'Seek warmth',
      terms: [
        {
          input: { source: 'affordance', channel: 'warmth' },
          range: [0, 1],
          curve: { type: 'linear' },
        },
      ],
      weight: 1,
    },
  };
  zone.ai!.actions = {
    warm_up: {
      name: 'Warm up',
      target: { kind: 'self' },
      scoring: {
        base: 1,
        considerations: [
          {
            terms: [
              {
                input: { source: 'affordance', channel: 'warmth' },
                range: [0, 1],
                curve: { type: 'linear' },
              },
            ],
            weight: 1,
          },
        ],
      },
      steps: [],
    },
  };
  const root = entity('Source');
  root.affordances = { warmth: 0.4 };
  root.affordanceProfile = 'campfire';
  const prefab: Prefab = { name: 'Source', nodes: [root] };
  zone.prefabs.source = prefab;
  const placed = instantiate(prefab, { x: 2 }, 'source');
  const instance = placed[0];
  zone.entities.push(instance);
  const { s, dispose } = await editor(zone);
  try {
    s.select(instance.id);
    s.setOverride(['affordances', 'warmth'], 0.15);
    s.setOverride(['affordanceProfile'], 'campfire');
    expect(findChannelReferences(s.zone, 'warmth').map((r) => r.kind)).toEqual(
      expect.arrayContaining([
        'profile',
        'consideration',
        'action-consideration',
        'entity',
        'prefab',
        'prefab-override',
      ]),
    );
    expect(findProfileReferences(s.zone, 'campfire').map((r) => r.kind)).toEqual(
      expect.arrayContaining(['entity', 'prefab', 'prefab-override']),
    );

    await renameChannelInScope(s, 'local', 'warmth', 'heat');
    expect(s.zone.ai?.channels?.heat?.name).toBe('Warmth');
    expect(s.zone.ai?.channels?.warmth).toBeUndefined();
    expect(s.zone.ai?.profiles?.campfire.values.heat).toBe(0.8);
    expect(s.zone.ai?.profiles?.campfire.values.warmth).toBeUndefined();
    expect(s.zone.ai?.considerations?.seek_warmth.terms[0].input).toEqual({
      source: 'affordance',
      channel: 'heat',
    });
    const actionUse = s.zone.ai?.actions?.warm_up.scoring.considerations[0];
    expect(actionUse && 'terms' in actionUse ? actionUse.terms[0].input : undefined).toEqual({
      source: 'affordance',
      channel: 'heat',
    });
    expect(s.zone.entities.find((e) => e.id === instance.id)?.prefabOverrides).toContainEqual({
      path: ['affordances', 'heat'],
      value: 0.15,
    });
    expect(s.zone.prefabs.source.nodes[0].affordances?.heat).toBe(0.4);
    validateZoneAi(s.zone);

    await renameProfileInScope(s, 'local', 'campfire', 'hearth');
    expect(s.zone.ai?.profiles?.hearth?.name).toBe('Campfire');
    expect(s.zone.ai?.profiles?.campfire).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === instance.id)?.affordanceProfile).toBe('hearth');
    expect(s.zone.entities.find((e) => e.id === instance.id)?.prefabOverrides).toContainEqual({
      path: ['affordanceProfile'],
      value: 'hearth',
    });
    expect(s.zone.prefabs.source.nodes[0].affordanceProfile).toBe('hearth');

    // Unsafe consideration references block channel deletion.
    await expect(deleteChannelInScope(s, 'local', 'heat')).rejects.toBeInstanceOf(AiReferenceError);
    // Light is only stored in profiles/entities/prefabs and can be cleaned.
    await deleteChannelInScope(s, 'local', 'light');
    expect(s.zone.ai?.channels?.light).toBeUndefined();
    expect(s.zone.ai?.profiles?.hearth.values.light).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === instance.id)?.affordances?.light).toBeUndefined();

    await deleteProfileInScope(s, 'local', 'hearth');
    expect(s.zone.ai?.profiles?.hearth).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === instance.id)?.affordanceProfile).toBeUndefined();
    expect(s.zone.prefabs.source.nodes[0].affordanceProfile).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === instance.id)?.affordances?.heat).toBe(0.15);
  } finally {
    dispose();
  }
});

test('references in another resource scope block rename/delete with an explicit report', async () => {
  const zone = channelProfileZone();
  const lib: GameLibrary = {
    version: 1,
    id: 'game:shared/shared_scope',
    name: 'Shared Scope',
    rpg: '{}',
    ai: {
      profiles: { shared_fire: { name: 'Shared Fire', values: { warmth: 0.6 } } },
    },
    prefabs: {},
  };
  rememberLibraries(zone, [lib]);
  const entityWithProfile = entity('Local');
  entityWithProfile.affordanceProfile = 'shared_fire';
  zone.entities.push(entityWithProfile);
  const { s, dispose } = await editor(zone);
  try {
    await expect(renameChannelInScope(s, 'local', 'warmth', 'heat')).rejects.toBeInstanceOf(
      AiReferenceError,
    );
    expect(s.zone.ai?.channels?.warmth).toBeDefined();
    await expect(
      renameProfileInScope(s, 'game:shared/shared_scope', 'shared_fire', 'hearth'),
    ).rejects.toBeInstanceOf(AiReferenceError);
    expect(librariesFor(s.zone)?.[0].ai?.profiles?.shared_fire).toBeDefined();
  } finally {
    dispose();
  }
});

test('shared library changes that invalidate another dependent zone are rejected', () => {
  const libId = 'game:shared/dependent';
  const lib: GameLibrary = {
    version: 1,
    id: libId,
    rpg: '{}',
    ai: {
      channels: { warmth: { name: 'Warmth' } },
      profiles: { campfire: { name: 'Campfire', values: { warmth: 0.8 } } },
    },
  };
  const dependent = makeZoneBlank();
  dependent.libraryRefs = [libId];
  const entityNode = entity('Dependent Camp');
  entityNode.affordanceProfile = 'campfire';
  dependent.entities.push(entityNode);
  expect(() =>
    validateLibraryChange(lib, [{ id: 'dependent', zone: dependent, libraries: [lib] }]),
  ).not.toThrow();
  const unsafe: GameLibrary = {
    ...lib,
    ai: { channels: { warmth: { name: 'Warmth' } }, profiles: {} },
  };
  expect(() =>
    validateLibraryChange(unsafe, [{ id: 'dependent', zone: dependent, libraries: [lib] }]),
  ).toThrow(/invalidates dependent Zone "dependent".*unknown affordance profile/);
  const unsafeChannel: GameLibrary = {
    ...lib,
    ai: { profiles: { campfire: { name: 'Campfire', values: { warmth: 0.8 } } } },
  };
  expect(() =>
    validateLibraryChange(unsafeChannel, [
      { id: 'dependent', zone: dependent, libraries: [lib] },
    ]),
  ).toThrow(/unknown affordance channel/);
});

test('shared AI definitions persist to the owning library without creating a local shadow', async () => {
  const zone = makeZoneBlank();
  const libId = 'game:shared/ai_authoring';
  const lib: GameLibrary = {
    version: 1,
    id: libId,
    name: 'Shared AI',
    rpg: '{}',
    ai: { profiles: { base: { name: 'Base', values: {} } } },
    prefabs: {
      post: {
        name: 'Post',
        nodes: [{ ...entity('Post'), affordanceProfile: 'base' }],
      },
    },
  };
  rememberLibraries(zone, [lib]);
  const writes: { id: string; channels: string[]; profiles: string[] }[] = [];
  const { s, dispose } = await editor(zone, {
    persistSharedLibrary: async (session, id, library) => {
      writes.push({
        id,
        channels: Object.keys(library.ai?.channels ?? {}),
        profiles: Object.keys(library.ai?.profiles ?? {}),
      });
      rememberLibraries(session.zone, [library]);
      return { affectedZones: [{ id: 'other_zone', state: 'online' }], warning: 'snapshot' };
    },
  });
  try {
    const channel = await createChannelInScope(s, libId, 'warmth', { name: 'Warmth' });
    expect(channel.outcome?.affectedZones?.[0].id).toBe('other_zone');
    const profile = await createProfileInScope(s, libId, 'campfire', {
      name: 'Campfire',
      values: { warmth: 0.8 },
    });
    expect(profile.library?.ai?.profiles?.campfire?.values.warmth).toBe(0.8);
    expect(Object.hasOwn(s.zone.ai?.channels ?? {}, 'warmth')).toBe(false);
    expect(Object.hasOwn(s.zone.ai?.profiles ?? {}, 'campfire')).toBe(false);
    const shared = librariesFor(s.zone)?.[0];
    if (shared?.prefabs?.post) shared.prefabs.post.nodes[0].affordanceProfile = 'campfire';

    const local = entity('Local');
    local.affordanceProfile = 'campfire';
    zone.entities.push(local);
    s.scene = new SceneData(zone.entities);
    await expect(renameProfileInScope(s, libId, 'campfire', 'hearth')).rejects.toBeInstanceOf(
      AiReferenceError,
    );

    // With no local consumers, renaming updates the library's own prefab and persists.
    s.select(local.id);
    s.remove();
    const renamed = await renameProfileInScope(s, libId, 'campfire', 'hearth');
    expect(renamed.library?.prefabs?.post.nodes[0].affordanceProfile).toBe('hearth');
    expect(librariesFor(s.zone)?.[0].prefabs?.post.nodes[0].affordanceProfile).toBe('hearth');
    expect(writes.at(-1)?.profiles).toEqual(['base', 'hearth']);
    expect(s.zone.ai?.profiles?.hearth).toBeUndefined();

    const deleted = await deleteProfileInScope(s, libId, 'hearth');
    expect(deleted.library?.ai?.profiles?.hearth).toBeUndefined();
    expect(librariesFor(s.zone)?.[0].ai?.profiles?.hearth).toBeUndefined();
    const deletedChannel = await deleteChannelInScope(s, libId, 'warmth');
    expect(deletedChannel.library?.ai?.channels?.warmth).toBeUndefined();
  } finally {
    dispose();
  }
});

test('remote authoring validates AI references, preserves passive affordance permissions and publication filters', async () => {
  const zone = channelProfileZone();
  const e = entity('Fire');
  e.affordanceProfile = 'campfire';
  e.affordances = { warmth: 0.5 };
  zone.entities.push(e);
  const scene = new SceneData(zone.entities);
  const noScripts = { ...allPermissions, scripts: false };
  const apply = (entityValue: Entity, permissions = noScripts) =>
    applyAuthorDelta(
      zone,
      scene,
      { kind: 'entities', upsert: [entityValue] },
      { permissions, account: 'editor' },
    );

  await expect(apply({ ...e, affordanceProfile: 'missing' })).rejects.toThrow(
    /unknown affordance profile/,
  );
  const valid = await apply({ ...e, affordances: { warmth: 0.2 } });
  expect(valid.zone.entities.find((x) => x.id === e.id)?.affordances?.warmth).toBe(0.2);
  await expect(
    apply({ ...e, ai: { enabled: true } }),
  ).rejects.toThrow(/Requires script/);

  const invalidAi = {
    ...zone.ai!,
    considerations: {
      bad: {
        terms: [
          {
            input: { source: 'affordance', channel: 'missing' },
            range: [0, 1],
            curve: { type: 'linear' },
          },
        ],
        weight: 1,
      },
    },
  } as NonNullable<Zone['ai']>;
  await expect(
    applyAuthorDelta(
      zone,
      scene,
      { kind: 'field', field: 'ai', value: invalidAi },
      { permissions: allPermissions, account: 'editor' },
    ),
  ).rejects.toThrow(/unknown affordance channel/);

  const publish = makeZoneBlank();
  publish.ai = zone.ai;
  const pubEntity = entity('Publish Fire');
  pubEntity.affordanceProfile = 'campfire';
  pubEntity.affordances = { warmth: 0.7 };
  pubEntity.prefabOverrides = [
    { path: ['affordances', 'warmth'], value: 0.7 },
    { path: ['affordanceProfile'], value: 'campfire' },
    { path: ['ai', 'moveSpeed'], value: 5 },
    { path: ['name'], value: 'Public Name' },
  ];
  publish.entities.push(pubEntity);
  const projected = await decode(clientZone(publish));
  const projectedEntity = projected.entities.find((n) => n.id === pubEntity.id)!;
  expect(projected.ai).toBeUndefined();
  expect(projectedEntity.affordanceProfile).toBeUndefined();
  expect(projectedEntity.affordances).toBeUndefined();
  expect(projectedEntity.prefabOverrides).toEqual([{ path: ['name'], value: 'Public Name' }]);

  const projectedLib = clientLibrary({
    version: 1,
    id: 'game:shared/project',
    rpg: '{}',
    ai: zone.ai,
    prefabs: {
      fire: {
        name: 'Fire',
        nodes: [{ ...entity('Fire'), affordanceProfile: 'campfire', affordances: { warmth: 0.5 } }],
      },
    },
  });
  expect(projectedLib.ai).toBeUndefined();
  expect(projectedLib.prefabs?.fire.nodes[0].affordanceProfile).toBeUndefined();
  expect(projectedLib.prefabs?.fire.nodes[0].affordances).toBeUndefined();
});

test('runtime Lua GetAffordances consumes resolved built-in and custom channels', async () => {
  const zone = makeZoneBlank();
  zone.ai = {
    channels: { warmth: { name: 'Warmth' } },
    profiles: { campfire: { name: 'Campfire', values: { warmth: 0.8, comfort: 0.6 } } },
  };
  const fire = entity('Fire');
  fire.affordanceProfile = 'campfire';
  fire.affordances = { danger: 0 };
  zone.entities.push(fire);
  zone.scripts.probe = {
    kind: 'behaviour',
    defaults: {},
    source: `return { OnReady = function(self)
      local a = self.entity:GetAffordances()
      World.Log("AFF:warmth=" .. tostring(a.warmth) .. ":comfort=" .. tostring(a.comfort) .. ":danger=" .. tostring(a.danger))
    end }`,
  };
  fire.scripts = [{ script: 'probe', props: {} }];
  const { s, logs, dispose } = await editor(zone);
  try {
    s.modeTo('playtest');
    expect(s.mode).toBe('playtest');
    expect(s.logs.some((line) => line.includes('AFF:warmth=0.8:comfort=0.6:danger=0'))).toBe(true);
  } finally {
    dispose();
  }
});
