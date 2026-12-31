import { support } from '../../../src/engine/surfaces';
import { Box3, Vector3 } from 'three';
import { SceneData, type Entity } from '../../../src/engine/scene';
import { carve } from '../../../src/engine/dungeon';
import type { Zone } from '../../../src/engine/world';
import type { WorldSpaceConfig } from './permissions';
import { check } from './protocol';

// Draft edits may temporarily remove the floor. Durable snapshots must be mountable.
export function checkPocketStart(zone: Zone, scene = new SceneData(zone.entities)) {
  check(
    zone.spawns.start && support(zone, scene, zone.spawns.start) !== undefined,
    'Place a walkable surface under the start spawn before saving',
  );
}

export function validatePassiveNode(e: Entity) {
  check(
    !e.scripts.length &&
      !e.wires.length &&
      !e.npc &&
      !e.ai &&
      !e.transfer &&
      !e.spawner &&
      !e.interactions?.length &&
      !e.interactive &&
      !e.faction,
    'Runtime behaviour disabled in pockets',
  );
  for (const entry of e.prefabOverrides ?? []) {
    check(
      !['scripts', 'wires', 'npc', 'ai', 'spawner', 'transfer', 'interactions', 'interactive', 'faction'].includes(
        String(entry.path[0]),
      ),
      'Executable override disabled in pockets',
    );
  }
}

export function validatePocket(
  z: Zone,
  space: WorldSpaceConfig,
  scene = new SceneData(z.entities),
  projected = false,
) {
  const p = space.pocket;
  if (!p) return;
  const { limits, bounds } = space;
  check(bounds && z.terrain.width <= p.extent && z.terrain.depth <= p.extent, 'Terrain exceeds bounds');
  check(
    z.terrain.heights.every((y) => y >= bounds.min.y && y <= bounds.max.y),
    'Height outside bounds',
  );
  check(
    !Object.keys(z.scripts).length &&
      !z.libraryRefs?.length &&
      !z.rpg &&
      !z.ai &&
      !Object.keys(z.imports ?? {}).length,
    'Pocket content cannot import code or libraries',
  );
  if (!projected)
    check(
      new TextEncoder().encode(JSON.stringify([z.library, z.assets, z.prefabs])).length <=
        (limits.maxAssetBytes ?? 2097152),
      'Resource budget exceeded',
    );
  check(scene.nodes.size <= limits.entities, 'Pocket entity quota exceeded');
  const allowed = new Box3(new Vector3().copy(bounds.min), new Vector3().copy(bounds.max));
  check(
    !z.camera ||
      ([z.camera.pitch, z.camera.yaw, z.camera.distance, z.camera.min, z.camera.max].every(
        (n) => Number.isFinite(n) && Math.abs(n) <= 1000,
      ) &&
        z.camera.min > 0 &&
        z.camera.min <= z.camera.max),
    'Invalid camera',
  );
  const env = z.environment;
  check(
    [env.water, env.ambient, env.sun, env.distance, env.lantern ?? 0].every(
      (v) => Number.isFinite(v) && Math.abs(v) <= 1200,
    ) &&
      env.distance > 0 &&
      [env.sky, env.fog, env.waterColor].every((c) => /^#[a-f0-9]{6}$/i.test(c)),
    'Invalid lighting',
  );
  let sections = 0,
    lights = 0;
  const declared = new Set<string>(z.resourceRefs?.map((r) => r.id));
  for (const e of scene.nodes.values()) {
    check(
      typeof e.id === 'string' &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(e.id) &&
        typeof e.name === 'string' &&
        e.name.length <= 160 &&
        typeof e.enabled === 'boolean',
      'Invalid pocket entity',
    );
    check(
      !e.light || (/^#[0-9a-f]{6}$/i.test(e.light) && ++lights <= 12),
      'Invalid light or lighting budget exceeded',
    );
    check(
      [e.collider, e.trigger].every((v) => v === undefined || (Number.isFinite(v) && v >= 0)),
      'Invalid collision radius',
    );
    check(
      Array.isArray(e.scripts) &&
        Array.isArray(e.wires) &&
        (!e.spawn || /^[a-zA-Z0-9_-]{1,64}$/.test(e.spawn)),
      'Invalid entity bindings',
    );
    const m = scene.world.get(e.id)!,
      scale = m.getMaxScaleOnAxis();
    check(Number.isFinite(scale) && scale > 0 && scale <= limits.scale, 'Scale limit exceeded');
    validatePassiveNode(e);
    // Exact dependency and source checks follow at the gateway, before accepting the edit.
    check(
      projected ||
        !e.mesh ||
        (typeof e.mesh === 'string' &&
          (Object.hasOwn(z.assets, e.mesh) ||
            e.mesh.startsWith('engine:') ||
            (/^[a-z][a-z0-9.-]*:/i.test(e.mesh) && (declared.has(e.mesh) || !!e.prefabRef)))),
      'Unapproved mesh',
    );
    check(
      !e.prefab ||
        z.prefabs[e.prefab]?.nodes.some((n) => n.id === e.template) ||
        (e.prefabRef?.id === e.prefab && declared.has(e.prefabRef.id)),
      'Unknown prefab',
    );
    const radius = Math.max(e.collider ?? 0, e.trigger ?? 0);
    check(Number.isFinite(radius) && radius >= 0, 'Invalid radius');
    const box = new Box3(new Vector3().setScalar(-radius), new Vector3().setScalar(radius));
    if (e.solid) {
      const { width, height, depth } = e.solid;
      box.union(
        new Box3(new Vector3(-width / 2, -height, -depth / 2), new Vector3(width / 2, 0, depth / 2)),
      );
    }
    if (e.dungeon) {
      sections += e.dungeon.sections.length;
      check(p.allowGeometry && sections <= p.sections, 'Dungeon section limit exceeded');
      const mesh = carve(e.dungeon);
      mesh.computeBoundingBox();
      box.union(mesh.boundingBox!);
      mesh.dispose();
    }
    check(allowed.containsBox(box.applyMatrix4(m)), 'Outside pocket bounds');
  }
  check(JSON.stringify(z.entities).length <= 1024 * 1024, 'Scene data budget exceeded');
}
