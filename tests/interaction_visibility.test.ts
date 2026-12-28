import { describe, expect, test } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { entity, SceneData, type Entity } from '../src/engine/scene';
import { clearSight, entitySubtree, surfaces } from '../src/engine/surfaces';
import { instance, makeZone } from '../src/engine/world';
import { Simulation } from '../src/engine/simulation';
import { defaults, Terrain } from '../src/engine/terrain';

const library = {
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
};

function chestPrefab() {
  const root = entity('Chest', { x: 0, y: 0, z: 0 });
  root.interactive = true;
  root.interactions = [{ id: 'open', label: 'Open' }];
  const mount = entity('Chest Mount', { x: 0, y: 0, z: 0 });
  mount.parent = root.id;
  const solid = entity('Chest Solid', { x: 0, y: 2, z: 0 });
  solid.parent = mount.id;
  solid.solid = { width: 2, height: 2, depth: 2, color: '#8a7f70', hidden: true };
  return { root, mount, solid };
}

function wallBetween(): Entity {
  const wall = entity('Wall', { x: 0, y: 4, z: 3 });
  wall.solid = { width: 4, height: 4, depth: 0.3, color: '#998877' };
  return wall;
}

describe('interaction line of sight', () => {
  test('clearSight ignores target subtree solids only when requested', () => {
    const { root, mount, solid } = chestPrefab();
    const wall = wallBetween();
    const s = new SceneData([root, mount, solid, wall]);
    const actor = { x: 0, y: 0, z: 5 };
    const target = s.position(root.id);

    expect(entitySubtree(s, root.id)).toEqual(new Set([root.id, mount.id, solid.id]));
    expect(entitySubtree(s, 'missing-entity').size).toBe(0);

    // Default behavior still treats the target's own solid child as an obstruction.
    expect(clearSight(s, actor, target, 1)).toBe(false);
    // Ignoring the target entity ignores its descendants, but not unrelated walls.
    expect(clearSight(s, actor, target, 1, root.id)).toBe(false);
    // Removing the wall lets the target's own geometry be ignored.
    const withoutWall = new SceneData([root, mount, solid]);
    expect(clearSight(withoutWall, actor, target, 1)).toBe(false);
    expect(clearSight(withoutWall, actor, target, 1, root.id)).toBe(true);
    // Ignoring an entity ignores its own solids too, but an unrelated id does not.
    expect(clearSight(withoutWall, actor, target, 1, solid.id)).toBe(true);
    expect(clearSight(withoutWall, actor, target, 1, 'unrelated')).toBe(false);
  });

  test('clearSight can ignore a solid on the target root itself', () => {
    const root = entity('Block', { x: 0, y: 1, z: 0 });
    root.solid = { width: 2, height: 2, depth: 2, color: '#8a7f70' };
    const s = new SceneData([root]);
    const a = { x: 0, y: 0.5, z: 5 };
    const b = { x: 0, y: 0.5, z: 0 };

    expect(clearSight(s, a, b)).toBe(false);
    expect(clearSight(s, a, b, 0, root.id)).toBe(true);
  });

  test('a solid target prefab is listed and interacted with; a wall blocks both', async () => {
    const { root, mount, solid } = chestPrefab();
    const bridge = (await createLuaBridge()) as unknown as EngineBridge;
    try {
      const source = await Bun.file('src/scripting/lua/engine/scene.lua').text();
      const makeSim = (extra: Entity[] = []) => {
        const zone = makeZone('Visibility', library);
        zone.terrain = new Terrain({ ...defaults, empty: true });
        zone.entities.push(root, mount, solid, ...extra);
        return new Simulation(instance(zone), bridge, source, () => {}, {
          x: 0,
          y: 0,
          z: 5,
        });
      };

      const open = makeSim();
      try {
        expect(surfaces(open.scene).faces.length).toBeGreaterThan(0);
        expect(open.nearbyInteractions().map((option) => option.entityId)).toEqual([root.id]);
        expect(
          open.performActorInteraction(undefined, 'player:local', root.id, 'open', {
            actorPos: { x: 0, y: 0, z: 5 },
          }),
        ).toBe(true);
      } finally {
        open.dispose();
      }

      const blocked = makeSim([wallBetween()]);
      try {
        expect(blocked.nearbyInteractions()).toEqual([]);
        expect(
          blocked.performActorInteraction(undefined, 'player:local', root.id, 'open', {
            actorPos: { x: 0, y: 0, z: 5 },
          }),
        ).toBe('out-of-sight');
      } finally {
        blocked.dispose();
      }
    } finally {
      bridge.close();
    }
  });
});
