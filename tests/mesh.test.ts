import { test, expect } from 'bun:test';
import { MeshStandardMaterial, Raycaster, Vector3 } from 'three';
import { decode } from '../src/engine/world';
import { chunkMesh, disposeMeshes, Yam } from '../src/render/mesh';
test('rendered triangle intersections match CPU queries on both sides of a seam', async () => {
  const zone = await decode(Bun.file('public/starter.inkforge'));
  const m = new MeshStandardMaterial();
  for (const cx of [0, 1]) {
    const group = chunkMesh(zone.terrain, cx, 1, zone.library, () => m);
    group.updateMatrixWorld();
    for (const u of [0.001, 0.25, 0.86, 0.999]) {
      const x = 63 + cx + u,
        z = 80.65;
      const ray = new Raycaster(new Vector3(x, 90, z), new Vector3(0, -1, 0));
      const hit = ray.intersectObject(group, true)[0];
      const p = zone.terrain.sample(x, z)!;
      expect(hit.point.y).toBeCloseTo(p.y, 5);
      expect(hit.face!.normal.y).toBeCloseTo(p.normal.y, 5);
    }
    disposeMeshes(group);
  }
  const asset = Yam.fromYaml(zone.assets.waypost.source);
  const root = asset.build(zone.library, () => m, false);
  const hit = new Raycaster(new Vector3(-0.25, 10, 0.1), new Vector3(0, -1, 0));
  root.updateMatrixWorld();
  expect(hit.intersectObject(root, true)[0].point.y).toBeCloseTo(2.625);
  disposeMeshes(root);
  m.dispose();
});
