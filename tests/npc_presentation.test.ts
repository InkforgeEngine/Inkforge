import { describe, expect, test } from 'bun:test';
import * as T from 'three';
import { entity, SceneData } from '../src/engine/scene';
import { Visuals } from '../src/render/entities';
import type { Atlas } from '../src/render/atlas';
import type { Zone } from '../src/engine/world';

describe('NPC presentation rendering', () => {
  test('applies sampled local transform as a render-only world transform', () => {
    const parent = entity('parent', { x: 10, z: 4, yaw: 90 });
    const npc = entity('npc', { x: 2, z: 0, yaw: 0 });
    npc.parent = parent.id;
    npc.solid = { width: 1, height: 1, depth: 1, color: '#ffffff' };
    const child = entity('attachment', { x: 1, y: 2, z: 0 });
    child.parent = npc.id;
    child.solid = npc.solid;
    const scene = new SceneData([parent, npc, child]);
    const visuals = new Visuals(
      { assets: {}, library: {} } as unknown as Zone,
      {} as Atlas,
      () => {},
      new Map(),
    );

    visuals.sync(scene, 0);
    visuals.sync(scene, 0.05, new Map([[npc.id, { x: 3, y: 1, z: 2, yaw: Math.PI / 2, speed: 2 }]]));
    const attachment = new T.Vector3().setFromMatrixPosition(visuals.objectFor(child.id)!.matrix);
    expect(attachment.x).toBeCloseTo(11);
    expect(attachment.y).toBeCloseTo(3);

    const object = visuals.objectFor(npc.id)!;
    const position = new T.Vector3();
    const rotation = new T.Quaternion();
    const scale = new T.Vector3();
    object.matrix.decompose(position, rotation, scale);
    expect(position.x).toBeCloseTo(12);
    expect(position.y).toBeCloseTo(1);
    expect(position.z).toBeCloseTo(1);
    expect(scene.nodes.get(npc.id)!.transform).toMatchObject({ x: 2, y: 0, z: 0, yaw: 0 });
    visuals.dispose();
  });
});
