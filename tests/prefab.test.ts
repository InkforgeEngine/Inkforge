import { expect, test } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { entity, instantiate, SceneData, type Entity, type Prefab } from '../src/engine/scene';
import { decode, encode, instance, makeZone, type Zone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import {
  duplicateEntityBranch,
  formatPrefabDiagnostics,
  prefabSourceFor,
  syncAllPrefabInstances,
  syncPrefabInstances,
} from '../src/engine/prefab';
import { librariesFor, rememberLibraries, type GameLibrary } from '../src/engine/gameplay/library';
import { clientZone } from '../src/resources/project';
import { applyAuthorDelta, type AuthorDelta } from '../Server/packages/shared/authoring';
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
    'Prefab Test',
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
async function host() {
  return (await createLuaBridge()) as unknown as EngineBridge;
}
const ai = () => ({
  enabled: true,
  role: 'scout',
  dialogueRole: 'any',
  sightRadius: 18,
  hearingRadius: 28,
  moveSpeed: 3.6,
  decisionCooldown: 1.6,
  useBuiltInLocomotion: true,
});
function campPrefab() {
  const root = entity('Camp Root');
  root.ai = ai();
  root.affordances = { warmth: 0.4 };
  const child = entity('Camp Child', { x: 1, z: 1 });
  child.parent = root.id;
  child.mesh = 'panel';
  child.enabled = true;
  child.clip = 'idle';
  child.collider = 0.5;
  child.tags = ['fuel'];
  child.affordances = { warmth: 0.25, light: 0.5 };
  return { root, child, prefab: { name: 'Camp', nodes: [root, child] } satisfies Prefab };
}
function placeCamp(zone: Zone, prefab: Prefab, id = 'camp') {
  zone.prefabs[id] = prefab;
  const a = instantiate(prefab, { x: 2, z: 3 }, id);
  const b = instantiate(prefab, { x: 8, z: 4 }, id);
  zone.entities.push(...a, ...b);
  return { a, b };
}
async function editor(zone: Zone, options?: ConstructorParameters<typeof Session>[7]) {
  const bridge = await host();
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
  s.modeTo('editor');
  return {
    s,
    bridge,
    getSaved: () => saved,
    dispose() {
      s.dispose();
      bridge.close();
    },
  };
}

test('nested source removal preserves detached hierarchy, instance children and diagnostics', () => {
  const zone = makeZoneBlank();
  const root = entity('Root');
  const middle = entity('Middle', { x: 1 });
  middle.parent = root.id;
  const leaf = entity('Leaf', { x: 2 });
  leaf.parent = middle.id;
  const prefab: Prefab = { name: 'Nested', nodes: [root, middle, leaf] };
  zone.prefabs.nested = prefab;
  const placed = instantiate(prefab, { x: 3, y: 0, z: 4 }, 'nested');
  zone.entities.push(...placed);
  const [instanceRoot, instanceMiddle, instanceLeaf] = placed;
  instanceMiddle.name = 'Middle Standalone';
  instanceLeaf.name = 'Leaf Override';
  instanceLeaf.prefabOverrides = [{ path: ['name'], value: 'Leaf Override' }];
  const extra = entity('Instance Extra', { x: 0.5 });
  extra.parent = instanceMiddle.id;
  zone.entities.push(extra);
  const before = new SceneData(zone.entities).world.get(extra.id)!.elements.slice(12, 15);
  const removedSource: Prefab = { name: 'Nested', nodes: [{ ...root, name: 'Root Source' }] };
  const result = syncPrefabInstances(zone, 'nested', removedSource);
  expect(result.changed).toBe(true);
  expect(result.diagnostics.map((d) => d.kind).sort()).toEqual(['detached', 'detached']);
  expect(result.diagnostics.map((d) => d.reason)).toContain('children-preserved');
  expect(result.diagnostics.map((d) => d.reason)).toContain('overrides-preserved');
  expect(formatPrefabDiagnostics(result.diagnostics)).toContain('detached');
  const after = new SceneData(result.entities);
  const detachedMiddle = after.nodes.get(instanceMiddle.id)!;
  const detachedLeaf = after.nodes.get(instanceLeaf.id)!;
  expect(detachedMiddle.prefab).toBeUndefined();
  expect(detachedMiddle.template).toBeUndefined();
  expect(detachedMiddle.prefabOverrides).toBeUndefined();
  expect(detachedLeaf.prefab).toBeUndefined();
  expect(detachedLeaf.parent).toBe(detachedMiddle.id);
  expect(detachedMiddle.parent).toBe(instanceRoot.id);
  expect(after.nodes.get(extra.id)?.parent).toBe(detachedMiddle.id);
  expect(after.world.get(extra.id)!.elements.slice(12, 15)).toEqual(before);
  expect(after.nodes.get(instanceRoot.id)?.name).toBe('Root Source');

  // Reparenting a surviving source node does not leave its removed parent dangling.
  const zone2 = makeZoneBlank();
  const root2 = entity('Root');
  const middle2 = entity('Middle', { x: 1 });
  middle2.parent = root2.id;
  const leaf2 = entity('Leaf', { x: 2 });
  leaf2.parent = middle2.id;
  zone2.prefabs.nested = { name: 'Nested', nodes: [root2, middle2, leaf2] };
  const placed2 = instantiate(zone2.prefabs.nested, { x: 2 }, 'nested');
  zone2.entities.push(...placed2);
  placed2[1].name = 'Keep Middle';
  placed2[1].prefabOverrides = [{ path: ['name'], value: 'Keep Middle' }];
  placed2[2].name = 'Keep Leaf';
  placed2[2].prefabOverrides = [{ path: ['name'], value: 'Keep Leaf' }];
  const next = syncPrefabInstances(zone2, 'nested', {
    name: 'Nested',
    nodes: [root2, { ...leaf2, parent: root2.id }],
  });
  const after2 = new SceneData(next.entities);
  expect(after2.nodes.get(placed2[2].id)?.parent).toBe(placed2[0].id);
  expect(after2.nodes.get(placed2[2].id)?.name).toBe('Keep Leaf');
  expect(after2.nodes.get(placed2[1].id)?.parent).toBe(placed2[0].id);
  expect(after2.nodes.get(placed2[1].id)?.template).toBeUndefined();
});

test('rotated and scaled instance placement survives source root and child updates', () => {
  const zone = makeZoneBlank();
  const root = entity('Root');
  const child = entity('Child', { x: 1, z: 0 });
  child.parent = root.id;
  const prefab: Prefab = { name: 'Rotated', nodes: [root, child] };
  zone.prefabs.rotated = prefab;
  const a = instantiate(prefab, { x: 2, z: 3, yaw: 35, scale: 1.5 }, 'rotated');
  const b = instantiate(
    prefab,
    { x: 8, y: 0.5, z: 7, pitch: 10, yaw: 90, roll: 5, scale: 2 },
    'rotated',
  );
  zone.entities.push(...a, ...b);
  const source: Prefab = {
    name: 'Rotated',
    nodes: [
      { ...root, name: 'Moved Origin', transform: { ...root.transform, x: 9, yaw: 20, scale: 0.75 } },
      { ...child, transform: { ...child.transform, x: 2 }, name: 'Propagated Child' },
    ],
  };
  const result = syncPrefabInstances(zone, 'rotated', source);
  const scene = new SceneData(result.entities);
  for (const instance of [a, b]) {
    expect(scene.nodes.get(instance[0].id)?.transform).toEqual(instance[0].transform);
    expect(scene.nodes.get(instance[1].id)?.transform.x).toBe(2);
    expect(scene.nodes.get(instance[1].id)?.name).toBe('Propagated Child');
  }
});

test('Session constructed in editor mode and playtest transitions manage Simulation lifecycle', async () => {
  const zone = makeZoneBlank();
  const bridge = await host();
  const access = new Modes(grants);
  access.change('editor');
  const s = new Session(
    zone,
    access,
    bridge,
    bootstrap,
    { async save() {}, async load() { return zone; } },
    () => {},
  );
  try {
    expect(s.mode).toBe('editor');
    expect(s.sim).toBeUndefined();
    s.modeTo('playtest');
    expect(s.mode).toBe('playtest');
    expect(s.sim).toBeDefined();
    s.modeTo('editor');
    expect(s.mode).toBe('editor');
    expect(s.sim).toBeUndefined();
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('prefab source editing propagates nested changes and preserves placement, overrides and instance identity', async () => {
  const zone = makeZoneBlank();
  const { root, child, prefab } = campPrefab();
  const instances = placeCamp(zone, prefab);
  const rootA = instances.a[0],
    childA = instances.a[1],
    rootB = instances.b[0],
    childB = instances.b[1];
  const { s, dispose } = await editor(zone);
  try {
    const find = (id: string) => s.zone.entities.find((e) => e.id === id)!;
    s.select(rootA.id);
    s.edit({ name: 'Alpha' });
    s.edit({ ai: { ...find(rootA.id).ai!, moveSpeed: 9 } });
    s.edit({ transform: { ...find(rootA.id).transform, x: 4 } });
    expect(find(rootA.id).prefabOverrides).toContainEqual({ path: ['name'], value: 'Alpha' });
    expect(find(rootA.id).prefabOverrides).toContainEqual({ path: ['ai', 'moveSpeed'], value: 9 });
    expect(find(rootA.id).prefabOverrides?.some((o) => o.path[0] === 'transform')).toBe(false);
    s.select(childA.id);
    s.edit({ name: 'Child Override' });
    expect(s.current?.prefabOverrides).toContainEqual({ path: ['name'], value: 'Child Override' });

    // Explicit override equal to the inherited value must remain an authored override.
    s.select(rootA.id);
    s.setOverride(['name'], 'Camp Root');
    expect(s.current?.prefabOverrides).toContainEqual({ path: ['name'], value: 'Camp Root' });

    s.openPrefabEdit('camp');
    expect(s.zone.entities.map((e) => e.id).sort()).toEqual([root.id, child.id].sort());
    expect(s.prefabEdit?.owner).toBe('local');
    s.select(root.id);
    s.edit({ name: 'Camp Source', transform: { ...root.transform, x: 12 } });
    s.edit({ ai: { ...root.ai!, sightRadius: 30, moveSpeed: 4.5 } });
    s.select(child.id);
    s.edit({ mesh: 'heater', name: 'Source Child' });
    s.commitPrefabEdit();
    expect(s.prefabEdit).toBeUndefined();

    const afterRootA = s.zone.entities.find((e) => e.id === rootA.id)!;
    const afterRootB = s.zone.entities.find((e) => e.id === rootB.id)!;
    const afterChildA = s.zone.entities.find((e) => e.id === childA.id)!;
    const afterChildB = s.zone.entities.find((e) => e.id === childB.id)!;
    expect(afterRootA.name).toBe('Camp Root'); // explicit equal-value override remains
    expect(afterRootB.name).toBe('Camp Source');
    expect(afterRootA.transform.x).toBe(4); // placement remains instance-owned
    expect(afterRootB.transform.x).toBe(8);
    expect(afterRootA.ai?.moveSpeed).toBe(9); // nested override preserved
    expect(afterRootA.ai?.sightRadius).toBe(30); // sibling nested property inherited
    expect(afterRootB.ai?.moveSpeed).toBe(4.5);
    expect(afterChildA.name).toBe('Child Override');
    expect(afterChildB.name).toBe('Source Child');
    expect(afterChildA.mesh).toBe('heater');
    expect(afterChildB.mesh).toBe('heater');

    s.select(rootA.id);
    s.resetOverride(['name']);
    expect(s.current?.name).toBe('Camp Source');
    s.resetOverride(['ai', 'moveSpeed']);
    expect(s.current?.ai?.moveSpeed).toBe(4.5);
    s.resetOverride(['ai']);
    expect(s.current?.prefabOverrides?.some((o) => o.path[0] === 'ai')).toBe(false);

    // false, zero, null and explicit property removal survive a later source update.
    s.select(childB.id);
    s.setOverride(['enabled'], false);
    s.setOverride(['affordances', 'warmth'], 0);
    s.setOverride(['clip'], null);
    s.setOverride(['mesh'], undefined, true);
    expect(find(childB.id).enabled).toBe(false);
    expect(find(childB.id).affordances?.warmth).toBe(0);
    expect(find(childB.id).clip).toBeNull();
    expect('mesh' in find(childB.id)).toBe(false);

    s.openPrefabEdit('camp');
    s.select(child.id);
    s.edit({
      enabled: true,
      affordances: { warmth: 0.9, light: 0.5 },
      clip: 'walk',
      mesh: 'newmesh',
    });
    s.commitPrefabEdit();
    const childBAfter = s.zone.entities.find((e) => e.id === childB.id)!;
    expect(childBAfter.enabled).toBe(false);
    expect(childBAfter.affordances?.warmth).toBe(0);
    expect(childBAfter.clip).toBeNull();
    expect('mesh' in childBAfter).toBe(false);
    s.select(childB.id);
    s.resetOverride(['enabled']);
    s.resetOverride(['affordances', 'warmth']);
    s.resetOverride(['clip']);
    s.resetOverride(['mesh']);
    expect(s.current?.enabled).toBe(true);
    expect(s.current?.affordances?.warmth).toBe(0.9);
    expect(s.current?.clip).toBe('walk');
    expect(s.current?.mesh).toBe('newmesh');
  } finally {
    dispose();
  }
});

test('source node additions, removals, reparenting and overrides stay deterministic', async () => {
  const zone = makeZoneBlank();
  const { root, child, prefab } = campPrefab();
  const instances = placeCamp(zone, prefab);
  const rootA = instances.a[0],
    childA = instances.a[1],
    rootB = instances.b[0],
    childB = instances.b[1];
  const { s, dispose } = await editor(zone);
  try {
    // Reparent a child in the source while one instance has an explicit parent override.
    s.select(childA.id);
    s.edit({ name: 'Keep Parent' });
    s.setOverride(['parent'], rootA.id);
    s.openPrefabEdit('camp');
    const added = entity('Source Added', { x: 2 });
    added.parent = root.id;
    s.add([added]);
    s.select(child.id);
    s.edit({ parent: added.id });
    s.select(root.id);
    s.edit({ name: 'Renamed Source Root' });
    s.commitPrefabEdit();
    const belongs = (e: Entity, rootId: string) => {
      const map = new Map(s.zone.entities.map((n) => [n.id, n]));
      let cur: Entity | undefined = e;
      while (cur) {
        if (cur.id === rootId) return true;
        cur = cur.parent ? map.get(cur.parent) : undefined;
      }
      return false;
    };
    const addedA = s.zone.entities.find(
      (e) => e.prefab === 'camp' && e.template === added.id && belongs(e, rootA.id),
    );
    const addedB = s.zone.entities.find(
      (e) => e.prefab === 'camp' && e.template === added.id && belongs(e, rootB.id),
    );
    expect(addedA).toBeDefined();
    expect(addedB).toBeDefined();
    expect(addedA?.id).not.toBe(addedB?.id);
    const childAfterA = s.zone.entities.find((e) => e.id === childA.id)!;
    const childAfterB = s.zone.entities.find((e) => e.id === childB.id)!;
    expect(childAfterA.name).toBe('Keep Parent');
    expect(childAfterA.parent).toBe(rootA.id); // parent override
    expect(childAfterB.parent).toBe(addedB!.id); // source reparent inherited
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Renamed Source Root');

    // Removing a source node without overrides removes it from all instances.
    s.openPrefabEdit('camp');
    s.select(child.id);
    s.edit({ parent: root.id });
    s.select(added.id);
    s.remove();
    s.commitPrefabEdit();
    expect(s.zone.entities.some((e) => e.template === added.id)).toBe(false);

    // Removing a source node with an authored override detaches that instance node.
    s.openPrefabEdit('camp');
    s.select(child.id);
    s.remove();
    s.commitPrefabEdit();
    const detached = s.zone.entities.find((e) => e.id === childA.id)!;
    const removed = s.zone.entities.find((e) => e.id === childB.id);
    expect(removed).toBeUndefined();
    expect(detached.name).toBe('Keep Parent');
    expect(detached.prefab).toBeUndefined();
    expect(detached.template).toBeUndefined();
    expect(detached.prefabOverrides).toBeUndefined();
    expect(detached.parent).toBe(rootA.id);
  } finally {
    dispose();
  }
});

test('serialization, undo/redo, duplicate identity, source deletion, and runtime isolation', async () => {
  const zone = makeZoneBlank();
  const { root, child, prefab } = campPrefab();
  const instances = placeCamp(zone, prefab);
  const rootA = instances.a[0],
    childA = instances.a[1],
    rootB = instances.b[0],
    childB = instances.b[1];
  const { s, dispose } = await editor(zone);
  try {
    s.select(rootA.id);
    s.edit({ name: 'Serialized Override' });
    s.setOverride(['member_removed'], undefined, true);
    s.step(); // undo member_removed override
    s.step(true);
    const blob = encode(s.zone);
    const copy = await decode(blob);
    const copyRoot = copy.entities.find((e) => e.id === rootA.id)!;
    expect(copyRoot.prefab).toBe('camp');
    expect(copyRoot.template).toBe(root.id);
    expect(copyRoot.prefabOverrides).toContainEqual({ path: ['name'], value: 'Serialized Override' });
    expect(copyRoot.prefabOverrides).toContainEqual({ path: ['member_removed'], remove: true });
    const source = prefabSourceFor(copy, 'camp')!;
    const nextPrefab: Prefab = {
      name: 'Camp',
      nodes: source.prefab.nodes.map((n) => (n.id === root.id ? { ...n, name: 'From Reload' } : n)),
    };
    const synced = syncPrefabInstances(copy, 'camp', nextPrefab);
    const syncedA = synced.entities.find((e) => e.id === rootA.id)!;
    const syncedB = synced.entities.find((e) => e.id === rootB.id)!;
    expect(syncedA.name).toBe('Serialized Override');
    expect(syncedB.name).toBe('From Reload');

    // Source edit undo/redo is one authored history transaction.
    s.openPrefabEdit('camp');
    s.select(root.id);
    s.edit({ name: 'History Source' });
    s.commitPrefabEdit();
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('History Source');
    s.step();
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Camp Root');
    expect(s.zone.prefabs.camp.nodes.find((n) => n.id === root.id)?.name).toBe('Camp Root');
    s.step(true);
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('History Source');

    // Duplicate entity branch keeps independent identity and override list.
    s.select(rootA.id);
    const duplicate = duplicateEntityBranch(s.zone, rootA.id, 2);
    s.add(duplicate);
    const dupRoot = duplicate[0],
      dupChild = duplicate[1];
    expect(dupRoot.id).not.toBe(rootA.id);
    expect(dupChild.id).not.toBe(childA.id);
    expect(dupRoot.prefab).toBe('camp');
    expect(dupRoot.template).toBe(root.id);
    expect(dupRoot.prefabOverrides).toEqual(s.zone.entities.find((e) => e.id === rootA.id)?.prefabOverrides);
    s.select(dupRoot.id);
    s.edit({ name: 'Duplicate Only' });
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.name).toBe('Serialized Override');

    // Duplicate prefab source has a new source identity and node identities.
    const sourceKey = 'camp';
    const dupSourceId = s.duplicatePrefabSource(sourceKey);
    expect(dupSourceId).not.toBe(sourceKey);
    const origSource = prefabSourceFor(s.zone, sourceKey)!;
    const dupSource = prefabSourceFor(s.zone, dupSourceId)!;
    expect(dupSource.owner).toBe('local');
    expect(dupSource.prefab.nodes.some((n) => origSource.prefab.nodes.some((o) => o.id === n.id))).toBe(
      false,
    );
    const beforeDelete = s.zone.entities.find((e) => e.id === rootA.id)!;
    s.select(rootA.id);
    s.deletePrefabSource(sourceKey);
    expect(s.zone.prefabs[sourceKey]).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.prefab).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.prefabOverrides).toBeUndefined();
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.name).toBe(beforeDelete.name);
    s.step();
    expect(s.zone.prefabs[sourceKey]).toBeDefined();
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.prefab).toBe('camp');

    // Runtime mutation is not an authored override and is overwritten by source propagation.
    const runtime = instance(s.zone);
    const runtimeRoot = runtime.entities.find((e) => e.id === rootA.id)!;
    runtimeRoot.name = 'Runtime Changed';
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.name).toBe(beforeDelete.name);
    const direct = s.zone.entities.find((e) => e.id === childB.id)!;
    direct.mesh = 'runtime mesh';
    const updated: Prefab = {
      name: 'Camp',
      nodes: prefabSourceFor(s.zone, 'camp')!.prefab.nodes.map((n) => ({ ...n, mesh: 'propagated' })),
    };
    const propagated = syncPrefabInstances(s.zone, 'camp', updated);
    expect(propagated.entities.find((e) => e.id === childB.id)?.mesh).toBe('propagated');
    expect(propagated.entities.find((e) => e.id === rootA.id)?.prefabOverrides?.some((o) => o.path[0] === 'mesh')).toBe(
      false,
    );
  } finally {
    dispose();
  }
});

test('Session constructed with editor access does not start a runtime simulation', async () => {
  const zone = makeZoneBlank();
  const bridge = await host();
  const access = new Modes(grants);
  access.change('editor');
  const s = new Session(
    zone,
    access,
    bridge,
    bootstrap,
    { async save() {}, async load() { return zone; } },
    () => {},
  );
  try {
    expect(s.mode).toBe('editor');
    expect(s.sim).toBeUndefined();
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('detaching a shared library source preserves resolved instance fields deterministically', () => {
  const zone = makeZoneBlank();
  const { prefab } = campPrefab();
  const lib: GameLibrary = { version: 1, id: 'game:shared/detach', rpg: '{}', prefabs: { detach: prefab } };
  rememberLibraries(zone, [lib]);
  zone.entities.push(...instantiate(prefab, { x: 3, z: 3 }, 'detach'));
  const root = zone.entities.at(-2)!;
  root.name = 'Detached Value';
  rememberLibraries(zone, []);
  const synced = syncAllPrefabInstances(zone);
  expect(synced.changed).toBe(true);
  const detached = synced.entities.find((e) => e.id === root.id)!;
  expect(detached.name).toBe('Detached Value');
  expect(detached.prefab).toBeUndefined();
  expect(detached.template).toBeUndefined();
  expect(detached.prefabOverrides).toBeUndefined();
});

test('shared source undo/redo persists in order and converges on the active library revision', async () => {
  const zone = makeZoneBlank();
  const { root, prefab } = campPrefab();
  const lib: GameLibrary = {
    version: 1,
    id: 'game:shared/ordered',
    rpg: '{}',
    prefabs: { ordered: prefab },
  };
  rememberLibraries(zone, [lib]);
  zone.entities.push(...instantiate(prefab, { x: 1, z: 1 }, 'ordered'));
  const writes: string[] = [];
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  let first = true;
  const { s, dispose } = await editor(zone, {
    persistSharedLibrary: async (_session, _id, library) => {
      if (first) {
        first = false;
        await gate;
      }
      writes.push(library.prefabs!.ordered.nodes[0].name);
    },
  });
  try {
    s.openPrefabEdit('ordered');
    s.select(root.id);
    s.edit({ name: 'Ordered Source' });
    s.commitPrefabEdit();
    s.step();
    s.step(true);
    expect(writes).toEqual([]);
    release();
    await s.flushSharedPersistence();
    expect(writes).toEqual(['Ordered Source', 'Camp Root', 'Ordered Source']);
    expect(librariesFor(s.zone)?.[0].prefabs?.ordered.nodes[0].name).toBe('Ordered Source');
  } finally {
    dispose();
  }
});

test('authoritative overrides reject unsafe paths and allow passive affordance values without scripts', async () => {
  const zone = makeZoneBlank();
  zone.ai = { channels: { warmth: { name: 'Warmth' }, light: { name: 'Light' } } };
  const { root, prefab } = campPrefab();
  zone.prefabs = { camp: prefab };
  const placed = instantiate(prefab, { x: 2, z: 2 }, 'camp');
  zone.entities.push(...placed);
  const scene = new SceneData(zone.entities);
  const noScripts = { ...allPermissions, scripts: false };
  const apply = (entityValue: Entity) =>
    applyAuthorDelta(zone, scene, { kind: 'entities', upsert: [entityValue] }, {
      permissions: noScripts,
      account: 'editor',
    });
  await expect(
    apply({ ...placed[0], prefabOverrides: [{ path: ['__proto__', 'polluted'], value: 1 }] }),
  ).rejects.toThrow(/Invalid prefab override path/);
  await expect(
    apply({ ...placed[0], prefabOverrides: [{ path: ['template'], value: 'other' }] }),
  ).rejects.toThrow(/Invalid prefab override path/);
  const next = await apply({
    ...placed[0],
    prefabOverrides: [{ path: ['affordances', 'warmth'], value: 0.2 }],
  });
  expect(next.zone.entities.find((e) => e.id === placed[0].id)?.prefabOverrides).toEqual([
    { path: ['affordances', 'warmth'], value: 0.2 },
  ]);
});

test('shared-library prefab source resolves by effective scope, persists changes and supports undo/redo', async () => {
  const zone = makeZoneBlank();
  const { root, child, prefab } = campPrefab();
  const lib: GameLibrary = {
    version: 1,
    id: 'game:shared/camp',
    rpg: '{}',
    prefabs: { sharedCamp: prefab },
  };
  rememberLibraries(zone, [lib]);
  const a = instantiate(prefab, { x: 1, z: 1 }, 'sharedCamp');
  const b = instantiate(prefab, { x: 5, z: 1 }, 'sharedCamp');
  zone.entities.push(...a, ...b);
  const persisted: { id: string; name: string }[] = [];
  const { s, dispose } = await editor(zone, {
    persistSharedLibrary: (_session, id, library) => {
      persisted.push({ id, name: library.prefabs!.sharedCamp.nodes[0].name });
    },
  });
  try {
    const rootA = a[0],
      rootB = b[0];
    s.select(rootA.id);
    s.edit({ name: 'Shared A' });
    expect(prefabSourceFor(s.zone, 'sharedCamp')?.owner).toBe('library');
    s.openPrefabEdit('sharedCamp');
    expect(s.prefabEdit?.owner).toBe('library');
    expect(s.prefabEdit?.libraryId).toBe('game:shared/camp');
    s.select(root.id);
    s.edit({ name: 'Shared Source' });
    s.commitPrefabEdit();
    await s.flushSharedPersistence();
    expect(persisted.at(-1)).toEqual({ id: 'game:shared/camp', name: 'Shared Source' });
    expect(Object.hasOwn(s.zone.prefabs, 'sharedCamp')).toBe(false);
    expect(librariesFor(s.zone)?.[0].prefabs?.sharedCamp.nodes[0].name).toBe('Shared Source');
    expect(s.zone.entities.find((e) => e.id === rootA.id)?.name).toBe('Shared A');
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Shared Source');
    s.step();
    await s.flushSharedPersistence();
    expect(librariesFor(s.zone)?.[0].prefabs?.sharedCamp.nodes[0].name).toBe('Camp Root');
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Camp Root');
    expect(persisted.at(-1)).toEqual({ id: 'game:shared/camp', name: 'Camp Root' });
    s.step(true);
    await s.flushSharedPersistence();
    expect(librariesFor(s.zone)?.[0].prefabs?.sharedCamp.nodes[0].name).toBe('Shared Source');
    expect(s.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Shared Source');
    expect(persisted.at(-1)).toEqual({ id: 'game:shared/camp', name: 'Shared Source' });

    // Placing from a shared library resolves the effective source without creating a local prefab.
    s.placement = { prefab: prefabSourceFor(s.zone, 'sharedCamp')!.prefab, ref: 'sharedCamp' };
    s.place({ x: 12, y: 0, z: 6 });
    s.placement = undefined;
    const placed = s.zone.entities.filter((e) => e.prefab === 'sharedCamp' && e.template === root.id);
    expect(placed).toHaveLength(3);
    expect(Object.hasOwn(s.zone.prefabs, 'sharedCamp')).toBe(false);
  } finally {
    dispose();
  }
});

test('authoritative server validates and propagates prefab overrides with permission boundaries', async () => {
  const zone = makeZoneBlank();
  zone.ai = { channels: { warmth: { name: 'Warmth' }, light: { name: 'Light' } } };
  const { root, child, prefab } = campPrefab();
  zone.prefabs = { camp: prefab };
  const a = instantiate(prefab, { x: 2, z: 2 }, 'camp');
  const b = instantiate(prefab, { x: 6, z: 2 }, 'camp');
  zone.entities.push(...a, ...b);
  const rootA = a[0],
    rootB = b[0],
    childB = b[1];
  const scene = new SceneData(zone.entities);
  const noScripts = { ...allPermissions, scripts: false };
  const apply = (delta: AuthorDelta, permissions: WorldPermissionSet = allPermissions) =>
    applyAuthorDelta(zone, scene, delta, { permissions, account: 'editor' });

  // Protected AI override metadata requires script permission.
  const aiOverride = {
    ...rootA,
    prefabOverrides: [{ path: ['ai', 'moveSpeed'], value: 9 }],
  };
  await expect(
    apply({ kind: 'entities', upsert: [aiOverride] }, noScripts),
  ).rejects.toThrow(/Requires script/);
  await expect(
    apply({
      kind: 'entities',
      upsert: [{ ...rootA, prefabOverrides: [{ path: ['transform'], value: rootA.transform }] }],
    }),
  ).rejects.toThrow(/Placement/);
  const regular = await apply({
    kind: 'entities',
    upsert: [{ ...rootA, name: 'Server Override', prefabOverrides: [{ path: ['name'], value: 'Server Override' }] }],
  }, noScripts);
  const nextZone = regular.zone;
  const nextScene = regular.scene;

  // Source updates synchronize server instances while preserving explicit overrides.
  const updatedRoot = { ...prefab.nodes[0], name: 'Server Source' };
  const updatedChild = { ...prefab.nodes[1], mesh: 'server_mesh' };
  const result = await applyAuthorDelta(
    nextZone,
    nextScene,
    { kind: 'prefabs', upsert: { camp: { name: 'Camp', nodes: [updatedRoot, updatedChild] } } },
    { permissions: noScripts, account: 'editor' },
  );
  expect(result.zone.entities.find((e) => e.id === rootA.id)?.name).toBe('Server Override');
  expect(result.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Server Source');
  expect(result.zone.entities.find((e) => e.id === childB.id)?.mesh).toBe('server_mesh');

  // Source deletion detaches instances deterministically.
  const removed = await applyAuthorDelta(
    result.zone,
    result.scene,
    { kind: 'prefabs', remove: ['camp'] },
    { permissions: noScripts, account: 'editor' },
  );
  expect(removed.zone.prefabs.camp).toBeUndefined();
  expect(removed.zone.entities.find((e) => e.id === rootA.id)?.prefab).toBeUndefined();
  expect(removed.zone.entities.find((e) => e.id === rootB.id)?.name).toBe('Server Source');

  // Client publication strips authoritative AI/affordance override payloads.
  const publishZone = makeZoneBlank();
  const publish = campPrefab();
  publishZone.prefabs = { camp: publish.prefab };
  publishZone.entities.push(...instantiate(publish.prefab, { x: 1 }, 'camp'));
  publishZone.entities.at(-1)!.prefabOverrides = [
    { path: ['ai', 'moveSpeed'], value: 9 },
    { path: ['affordances', 'warmth'], value: 0.8 },
  ];
  publishZone.entities.at(-1)!.ai = { enabled: true };
  publishZone.entities.at(-1)!.affordances = { warmth: 0.8 };
  const projected = await decode(clientZone(publishZone));
  const node = projected.entities.at(-1)!;
  expect(node.ai).toBeUndefined();
  expect(node.affordances).toBeUndefined();
  expect(node.prefabOverrides).toBeUndefined();
});
