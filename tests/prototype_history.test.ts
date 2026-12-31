import { expect, test } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { entity, instantiate, SceneData, type Entity, type Prefab } from '../src/engine/scene';
import { decode, encode, makeZone, type Zone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { createPrototype, prototypes, type Prototype } from '../src/engine/prototypes';
import { duplicateEntityBranch, duplicatePrefabSource as clonePrefabSource } from '../src/engine/prefab';

const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();

function makeZoneBlank() {
  return makeZone(
    'Prototype History',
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
}

async function host() {
  return (await createLuaBridge()) as unknown as EngineBridge;
}

async function editor(zone: Zone) {
  const bridge = await host();
  const s = new Session(
    zone,
    new Modes(grants),
    bridge,
    bootstrap,
    {
      async save() {},
      async load() {
        return zone;
      },
    },
    () => {},
  );
  s.modeTo('editor');
  return {
    s,
    dispose() {
      s.dispose();
      bridge.close();
    },
  };
}

const find = (zone: Zone, id: string) => zone.entities.find((e) => e.id === id)!;

test('duplicatePrefabSource clears build ownership on every node', () => {
  const root = entity('Root');
  const child = entity('Child', { x: 1 });
  child.parent = root.id;
  root.build = { space: 'one', creator: 'a' };
  child.build = { space: 'one', creator: 'a' };
  const source: Prefab = { name: 'Owned', nodes: [root, child] };
  const copy = clonePrefabSource(source);
  expect(copy.nodes.every((n) => n.build === undefined)).toBe(true);
  expect(source.nodes.every((n) => n.build !== undefined)).toBe(true);
});

test('Session authors, parents, configures and serializes every scene prototype with undo/redo', async () => {
  const zone = makeZoneBlank();
  const { s, dispose } = await editor(zone);
  try {
    const parent = createPrototype('folder', s.zone, { x: 4, y: 0, z: 4 });
    s.add([parent]);
    expect(s.current?.id).toBe(parent.id);

    const added: Record<Prototype, Entity> = {} as Record<Prototype, Entity>;
    const kinds = Object.keys(prototypes) as Prototype[];
    let column = 0;
    for (const kind of kinds) {
      if (kind === 'folder') continue;
      const node = createPrototype(kind, s.zone, {
        x: 4 + (column % 4) * 0.5,
        y: 0,
        z: 4 + Math.floor(column / 4) * 0.5,
      });
      column++;
      // Mirror Scene.createNode: convert the world point into the parent's local space.
      const inverse = s.scene.world.get(parent.id)!.clone().invert().elements;
      const w = node.transform;
      node.parent = parent.id;
      node.transform = {
        ...node.transform,
        x: inverse[0] * w.x + inverse[4] * w.y + inverse[8] * w.z + inverse[12],
        y: inverse[1] * w.x + inverse[5] * w.y + inverse[9] * w.z + inverse[13],
        z: inverse[2] * w.x + inverse[6] * w.y + inverse[10] * w.z + inverse[14],
      };
      s.add([node]);
      added[kind] = find(s.zone, node.id);
      expect(s.current?.id).toBe(node.id);
    }

    // All prototypes are present, parented and part of the live SceneData graph.
    expect(s.zone.entities.filter((e) => Object.values(added).some((n) => n.id === e.id))).toHaveLength(
      kinds.length - 1,
    );
    for (const kind of kinds) {
      if (kind === 'folder') continue;
      const node = added[kind];
      expect(s.scene.nodes.get(node.id)?.parent).toBe(parent.id);
      expect(node.scripts).toEqual([]);
    }
    expect(s.scene.world.get(added.entity.id)!.elements.slice(12, 15)).toEqual([4, 0, 4]);

    // Configure each prototype through the same Session operations the inspector uses.
    s.select(parent.id);
    s.edit({ name: 'Camp Group' });
    s.select(added.entity.id);
    s.edit({ name: 'Camp Prop', tags: ['camp'], affordances: { warmth: 0.25 } });
    s.select(added.spawn.id);
    s.edit({ spawn: 'camp', name: 'Camp Spawn' });
    expect(s.zone.spawns.camp).toEqual(s.scene.position(added.spawn.id));
    s.select(added.respawn.id);
    s.edit({ respawnPool: 'camp' });
    s.change('respawn', { pool: 'camp', mode: 'random' }, 'editor.entities');
    s.select(added.transfer.id);
    s.edit({
      transfer: {
        key: 'to-camp',
        zone: s.zone.id,
        spawn: 'camp',
        menuTravel: true,
        requiresDiscovery: 'camp',
      },
    });
    expect(s.zone.transitions['to-camp']).toMatchObject({
      zone: s.zone.id,
      spawn: 'camp',
      menuTravel: true,
      requiresDiscovery: 'camp',
    });
    expect(s.zone.transitions['to-camp'].marker).toEqual(s.scene.position(added.transfer.id));
    s.select(added.npc.id);
    s.edit({
      spawner: { kind: 'npc', source: 'wolf', maxAlive: 3, radius: 6, respawnSeconds: 30 },
    });
    s.select(added.loot.id);
    s.edit({
      spawner: { kind: 'loot', source: '@item/coin', maxAlive: 2, radius: 0, respawnSeconds: 0 },
    });
    expect(s.scene.spawners.has(added.npc.id)).toBe(true);
    expect(s.scene.spawners.has(added.loot.id)).toBe(true);
    s.select(added.trigger.id);
    s.edit({ trigger: 3 });
    s.select(added.light.id);
    s.edit({ light: '#ffe3aa' });
    s.select(added.box.id);
    s.edit({ solid: { width: 2, height: 1, depth: 2, color: '#998774' } });
    expect(s.scene.spawners.size).toBe(2);
    expect(s.scene.nodes.get(added.trigger.id)?.trigger).toBe(3);
    expect(s.scene.nodes.get(added.light.id)?.light).toBe('#ffe3aa');
    expect(s.scene.nodes.get(added.box.id)?.solid).toEqual({
      width: 2,
      height: 1,
      depth: 2,
      color: '#998774',
    });

    // Invalid configurations are rejected by authoring validation without touching history.
    const revision = s.history.revision;
    s.select(added.npc.id);
    expect(() =>
      s.edit({ spawner: { kind: 'npc', source: 'wolf', maxAlive: 0, radius: 1, respawnSeconds: 1 } }),
    ).toThrow('Invalid spawner');
    expect(s.history.revision).toBe(revision);
    expect(find(s.zone, added.npc.id).spawner?.maxAlive).toBe(3);

    // Reparent through the graph and undo/redo through Session history.
    const beforeParent = find(s.zone, added.light.id);
    const { transform: movedTransform, parent: movedParent } = s.scene.reparent(
      added.light.id,
      added.entity.id,
    );
    s.editId(added.light.id, { transform: movedTransform, parent: movedParent });
    expect(s.scene.nodes.get(added.light.id)?.parent).toBe(added.entity.id);
    expect(s.scene.position(added.light.id).x).toBeCloseTo(5.5, 5);
    s.step();
    expect(s.scene.nodes.get(added.light.id)?.parent).toBe(parent.id);
    expect(s.scene.nodes.get(added.light.id)?.transform).toEqual(beforeParent.transform);
    s.step(true);
    expect(s.scene.nodes.get(added.light.id)?.parent).toBe(added.entity.id);

    // A nested duplicate stays under the same parent, with an offset in world space.
    const original = s.scene.position(added.light.id);
    const [copy] = duplicateEntityBranch(s.zone, added.light.id);
    s.add([copy]);
    expect(copy.parent).toBe(added.entity.id);
    expect(s.scene.position(copy.id).x).toBeCloseTo(original.x + 1);
    expect(s.scene.position(copy.id).z).toBeCloseTo(original.z);
    s.step();
    expect(s.scene.nodes.has(copy.id)).toBe(false);
    s.step(true);
    expect(s.scene.nodes.get(copy.id)?.parent).toBe(added.entity.id);

    // Removing a prototype restores everything on undo and redo keeps the same identity.
    s.select(added.trigger.id);
    s.remove();
    expect(s.zone.entities.some((e) => e.id === added.trigger.id)).toBe(false);
    s.step();
    expect(s.scene.nodes.get(added.trigger.id)?.trigger).toBe(3);
    s.step(true);
    expect(s.zone.entities.some((e) => e.id === added.trigger.id)).toBe(false);
    s.step();
    expect(s.zone.entities.some((e) => e.id === added.trigger.id)).toBe(true);

    // A newly added spawn point gets a unique key; undo/redo restores zone.spawns atomically.
    const spawn2 = createPrototype('spawn', s.zone, { x: 8, y: 0, z: 8 });
    expect(spawn2.spawn).toBe('spawn');
    s.add([spawn2]);
    expect(s.zone.spawns.spawn).toEqual(s.scene.position(spawn2.id));
    s.step();
    expect(s.zone.spawns.spawn).toBeUndefined();
    expect(s.scene.nodes.has(spawn2.id)).toBe(false);
    s.step(true);
    expect(s.zone.spawns.spawn).toEqual(s.scene.position(spawn2.id));
    expect(s.scene.nodes.get(spawn2.id)?.spawn).toBe('spawn');

    // Zone respawn setting participates in history.
    s.change('respawn', { pool: 'camp', mode: 'nearest' }, 'editor.entities');
    expect(s.zone.respawn).toEqual({ pool: 'camp', mode: 'nearest' });
    s.step();
    expect(s.zone.respawn).toEqual({ pool: 'camp', mode: 'random' });
    s.step(true);
    expect(s.zone.respawn).toEqual({ pool: 'camp', mode: 'nearest' });

    // Serialize and reload, including zone settings and all prototype fields/hierarchy.
    const saved = await decode(encode(s.zone));
    expect(saved.respawn).toEqual({ pool: 'camp', mode: 'nearest' });
    expect(saved.spawns.camp).toEqual(s.zone.spawns.camp);
    expect(saved.spawns.spawn).toEqual(s.zone.spawns.spawn);
    expect(saved.transitions['to-camp']).toMatchObject({
      zone: s.zone.id,
      spawn: 'camp',
      menuTravel: true,
      requiresDiscovery: 'camp',
    });
    const savedScene = new SceneData(saved.entities);
    expect(savedScene.nodes.get(added.light.id)?.parent).toBe(added.entity.id);
    expect(savedScene.nodes.get(added.respawn.id)?.respawnPool).toBe('camp');
    expect(savedScene.nodes.get(added.npc.id)?.spawner).toEqual({
      kind: 'npc',
      source: 'wolf',
      maxAlive: 3,
      radius: 6,
      respawnSeconds: 30,
    });
    expect(savedScene.nodes.get(added.loot.id)?.spawner).toEqual({
      kind: 'loot',
      source: '@item/coin',
      maxAlive: 2,
      radius: 0,
      respawnSeconds: 0,
    });
    expect(savedScene.nodes.get(added.trigger.id)?.trigger).toBe(3);
    expect(savedScene.nodes.get(added.light.id)?.light).toBe('#ffe3aa');
    expect(savedScene.nodes.get(added.box.id)?.solid).toEqual({
      width: 2,
      height: 1,
      depth: 2,
      color: '#998774',
    });
    expect(savedScene.nodes.get(parent.id)?.name).toBe('Camp Group');
    expect(savedScene.nodes.get(added.entity.id)?.affordances).toEqual({ warmth: 0.25 });
    expect(savedScene.nodes.get(added.transfer.id)?.transfer?.key).toBe('to-camp');
  } finally {
    dispose();
  }
});

test('duplicateEntityBranch and prefab source duplication keep identities and history deterministic', async () => {
  const zone = makeZoneBlank();
  const root = entity('Root', { x: 2, z: 2 });
  const child = entity('Child', { x: 1 });
  child.parent = root.id;
  const leaf = entity('Leaf', { x: 1 });
  leaf.parent = child.id;
  root.wires = [{ signal: 'changed', target: leaf.id, method: 'Ping' }];
  root.scripts = [{ script: 'main', props: { target: leaf.id, count: 1 } }];
  const prefab: Prefab = { name: 'Chain', nodes: [root, child, leaf] };
  zone.prefabs.chain = prefab;
  const placed = instantiate(prefab, { x: 4, z: 4 }, 'chain');
  zone.entities.push(...placed);
  const { s, dispose } = await editor(zone);
  try {
    const duplicate = duplicateEntityBranch(s.zone, placed[0].id, 2);
    expect(duplicate.map((n) => n.id)).not.toContain(placed[0].id);
    expect(duplicate[0].parent).toBeUndefined();
    expect(duplicate[1].parent).toBe(duplicate[0].id);
    expect(duplicate[2].parent).toBe(duplicate[1].id);
    expect(duplicate[0].wires[0].target).toBe(duplicate[2].id);
    expect(duplicate[0].scripts[0].props.target).toBe(duplicate[2].id);
    expect(duplicate[0].transform.x).toBe(6);
    // Original hierarchy, wires and script references stay untouched.
    expect(placed[0].parent).toBeUndefined();
    expect(placed[0].wires[0].target).toBe(placed[2].id);
    expect(placed[0].scripts[0].props.target).toBe(placed[2].id);

    s.select(placed[0].id);
    s.add(duplicate);
    expect(s.zone.entities.filter((e) => e.prefab === 'chain')).toHaveLength(6);
    s.step();
    expect(s.zone.entities.filter((e) => e.prefab === 'chain')).toHaveLength(3);
    s.step(true);
    expect(s.zone.entities.filter((e) => e.prefab === 'chain')).toHaveLength(6);
    expect(s.zone.entities.some((e) => e.id === duplicate[2].id)).toBe(true);

    // Duplicate the source, undo/redo, then verify instance propagation uses the copy's IDs.
    const copyId = s.duplicatePrefabSource('chain');
    const copy = s.zone.prefabs[copyId];
    expect(copy.name).toBe('Chain Copy');
    expect(copy.nodes.map((n) => n.id)).not.toContain(root.id);
    expect(copy.nodes[1].parent).toBe(copy.nodes[0].id);
    expect(copy.nodes[2].parent).toBe(copy.nodes[1].id);
    expect(copy.nodes[0].wires[0].target).toBe(copy.nodes[2].id);
    expect(copy.nodes[0].scripts[0].props.target).toBe(copy.nodes[2].id);
    s.step();
    expect(s.zone.prefabs[copyId]).toBeUndefined();
    s.step(true);
    expect(s.zone.prefabs[copyId].nodes[0].id).toBe(copy.nodes[0].id);
    expect(s.zone.prefabs[copyId].nodes[2].id).toBe(copy.nodes[2].id);

    // Source edit history must be deterministic across undo/redo even when a node is added.
    const before = s.zone.entities.map((e) => ({ id: e.id, template: e.template }));
    s.openPrefabEdit('chain');
    s.select(root.id);
    const added = entity('Added', { x: 2 });
    added.parent = child.id;
    s.add([added]);
    s.commitPrefabEdit();
    const afterCommit = s.zone.entities
      .filter((e) => e.prefab === 'chain')
      .map((e) => ({ id: e.id, template: e.template, parent: e.parent }))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(afterCommit.length).toBeGreaterThan(before.length);
    expect(afterCommit.filter((e) => e.template === added.id).length).toBeGreaterThanOrEqual(2);
    s.step();
    expect(s.zone.prefabs.chain.nodes.some((n) => n.id === added.id)).toBe(false);
    expect(s.zone.entities.some((e) => e.template === added.id)).toBe(false);
    s.step(true);
    const afterRedo = s.zone.entities
      .filter((e) => e.prefab === 'chain')
      .map((e) => ({ id: e.id, template: e.template, parent: e.parent }))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(afterRedo).toEqual(afterCommit);

    // Source deletion undo/redo keeps detached entities and restores linkage.
    s.deletePrefabSource('chain');
    expect(s.zone.prefabs.chain).toBeUndefined();
    expect(s.zone.entities.some((e) => e.prefab === 'chain')).toBe(false);
    s.step();
    expect(s.zone.prefabs.chain).toBeDefined();
    expect(s.zone.entities.filter((e) => e.prefab === 'chain')).toHaveLength(afterCommit.length);
    s.step(true);
    expect(s.zone.prefabs.chain).toBeUndefined();
    expect(s.zone.entities.some((e) => e.prefab === 'chain')).toBe(false);
  } finally {
    dispose();
  }
});

test('prefab source removal history preserves detached overridden nodes and redoes deterministically', async () => {
  const zone = makeZoneBlank();
  const root = entity('Root');
  const child = entity('Child', { x: 1 });
  child.parent = root.id;
  const prefab: Prefab = { name: 'Pair', nodes: [root, child] };
  zone.prefabs.pair = prefab;
  const a = instantiate(prefab, { x: 2, z: 2 }, 'pair');
  const b = instantiate(prefab, { x: 6, z: 2 }, 'pair');
  zone.entities.push(...a, ...b);
  const { s, dispose } = await editor(zone);
  try {
    s.select(a[1].id);
    s.edit({ name: 'Keep Override' });
    expect(find(s.zone, a[1].id).prefabOverrides).toContainEqual({
      path: ['name'],
      value: 'Keep Override',
    });
    s.openPrefabEdit('pair');
    s.select(child.id);
    s.remove();
    s.commitPrefabEdit();
    const detached = find(s.zone, a[1].id);
    expect(detached.prefab).toBeUndefined();
    expect(detached.template).toBeUndefined();
    expect(detached.name).toBe('Keep Override');
    expect(s.zone.entities.some((e) => e.id === b[1].id)).toBe(false);
    expect(s.zone.entities.some((e) => e.id === a[0].id && e.prefab === 'pair')).toBe(true);

    s.step();
    expect(s.zone.prefabs.pair.nodes.map((n) => n.id)).toEqual([root.id, child.id]);
    expect(find(s.zone, a[1].id).prefab).toBe('pair');
    expect(find(s.zone, a[1].id).prefabOverrides).toContainEqual({
      path: ['name'],
      value: 'Keep Override',
    });
    expect(find(s.zone, a[1].id).name).toBe('Keep Override');
    expect(find(s.zone, b[1].id).prefab).toBe('pair');

    s.step(true);
    const redetached = find(s.zone, a[1].id);
    expect(redetached).toEqual(detached);
    expect(s.zone.entities.some((e) => e.id === b[1].id)).toBe(false);
  } finally {
    dispose();
  }
});
