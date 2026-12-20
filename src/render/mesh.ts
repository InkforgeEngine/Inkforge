import * as T from 'three';
import { Terrain, forward, backward, HOLE } from '../engine/terrain';
import { hash } from '../engine/generator';
import { VoxelAsset, FACE_DEFS, layerYSpans, worldCorners, type VoxelMeshData } from '../vendor/yam';
import type { Face, Library, Surface } from '../engine/materials';

export type Resolve = (surface: Surface, face: Face, active?: boolean, variant?: number) => T.Material;
class Batch {
  positions: number[] = [];
  uv: number[] = [];
  color: number[] = [];
  indices: number[] = [];
  quad(points: number[][], ids: number[], color: T.Color) {
    const i = this.positions.length / 3;
    for (const point of points) {
      this.positions.push(...point);
      this.color.push(color.r, color.g, color.b);
    }
    this.uv.push(0, 1, 1, 1, 0, 0, 1, 0);
    for (const index of ids) this.indices.push(index + i);
  }
  geometry() {
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(this.positions, 3));
    g.setAttribute('uv', new T.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new T.Float32BufferAttribute(this.color, 3));
    g.setIndex(this.indices);
    g.computeVertexNormals();
    return g;
  }
}
class Batches {
  map = new Map<T.Material, Batch>();
  get(m: T.Material) {
    let batch = this.map.get(m);
    if (!batch) {
      batch = new Batch();
      this.map.set(m, batch);
    }
    return batch;
  }
  build() {
    const root = new T.Group();
    for (const [m, b] of this.map) {
      const mesh = new T.Mesh(b.geometry(), m);
      mesh.receiveShadow = true;
      root.add(mesh);
    }
    return root;
  }
}
export function chunkMesh(t: Terrain, cx: number, cz: number, library: Library, resolve: Resolve) {
  const { chunk: n, width: w, depth: d, cell: s } = t.grid,
    h = t.heights;
  const batches = new Batches(),
    color = new T.Color();
  for (let z = cz * n; z < Math.min(d, (cz + 1) * n); z++)
    for (let x = cx * n; x < Math.min(w, (cx + 1) * n); x++) {
      const id = t.materials[t.cell(x, z)];
      if (id === HOLE) continue;
      const surface = library.surfaces[id],
        rand = hash(x, z, 23);
      const mat = resolve(
        surface,
        'top',
        false,
        Math.floor(rand * ((surface.variants?.length ?? 0) + 1)),
      );
      const k = t.vertex(x, z),
        a = x * s,
        b = z * s;
      const tint = 0.91 + rand * 0.16;
      batches.get(mat).quad(
        [
          [a, h[k], b],
          [a + s, h[k + 1], b],
          [a, h[k + w + 1], b + s],
          [a + s, h[k + w + 2], b + s],
        ],
        t.flip(x, z) ? backward : forward,
        color.setScalar(tint),
      );
    }
  return batches.build();
}
export class Yam extends VoxelAsset<T.Group> {
  resolve!: Resolve;
  library!: Library;
  active = false;
  protected createMesh(data: VoxelMeshData) {
    const { spans } = layerYSpans(data.layers, data.gridSize);
    const batches = new Batches();
    const colors = new T.Color(0xffffff);
    data.layers.forEach((layer, y) =>
      layer.rows.forEach((row, z) =>
        row.forEach((brush, x) => {
          if (!brush) return;
          const corners = worldCorners(data, y, x, z, spans[y][0]);
          const spec = data.brushes.get(brush) ?? '';
          const [base, cover] = spec.split('+');
          for (const face of FACE_DEFS) {
            const side = face.axis === 1 ? (face.sign === 1 ? 'top' : 'bottom') : 'sides';
            const entry = (id: string) => this.library.surfaces.find((s) => s.id === id);
            const surface =
              entry(spec) ??
              (cover && side !== 'bottom' ? entry(cover) : undefined) ??
              entry(base) ??
              this.library.surfaces[0];
            const [a, b, c, d] = face.ids;
            batches
              .get(this.resolve(surface, side, this.active))
              .quad([corners[a], corners[b], corners[d], corners[c]], [0, 1, 3, 0, 3, 2], colors);
          }
        }),
      ),
    );
    return batches.build();
  }
  build(library: Library, resolve: Resolve, active: boolean, clip?: string) {
    this.library = library;
    this.resolve = resolve;
    this.active = active;
    const root = new T.Group(),
      model = new T.Group();
    root.add(model);
    model.position.set(-this.gridSize[0] / 2, 0, -this.gridSize[1] / 2);
    const fixed = this.toUngroupedMesh();
    if (fixed) model.add(fixed);
    const parts = this.toMeshes();
    for (const part of parts.values()) model.add(part);
    const name = clip || this.animations.keys().next().value;
    if (name && this.animations.has(name))
      root.userData.animate = (time: number) => {
        const pose = this.getPose(name, time);
        for (const [id, part] of parts) {
          const fn = pose.get(id)!;
          const p = new T.Vector3(...fn([0, 0, 0]));
          const axis = (v: [number, number, number]) => new T.Vector3(...fn(v)).sub(p);
          part.matrixAutoUpdate = false;
          part.matrix.makeBasis(axis([1, 0, 0]), axis([0, 1, 0]), axis([0, 0, 1])).setPosition(p);
          part.matrixWorldNeedsUpdate = true;
        }
      };
    return root;
  }
}
export function disposeMeshes(root: T.Object3D) {
  root.traverse((o) => {
    if (o instanceof T.Mesh) o.geometry.dispose();
  });
  root.removeFromParent();
}
