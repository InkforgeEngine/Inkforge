import * as T from 'three';
import { Terrain, forward, backward, HOLE } from '../engine/terrain';
import { hash } from '../engine/generator';
import { VoxelAsset, FACE_DEFS, layerYSpans, worldCorners, type VoxelMeshData } from '../vendor/yam';
import {
  allowsBlend,
  compositeKey,
  parseCompositeSpec,
  resolveFeather,
  surfaceRole,
  type CompositeSpec,
  type Face,
  type FeatherMode,
  type Library,
} from '../engine/materials';

export type Resolve = (spec: CompositeSpec, face: Face, active?: boolean, variant?: number) => T.Material;
export type ResolveBlend = (
  specA: CompositeSpec,
  specB: CompositeSpec,
  face: Face,
  variantA?: number,
  variantB?: number,
) => T.Material;

class Batch {
  positions: number[] = [];
  uv: number[] = [];
  color: number[] = [];
  blend: number[] = [];
  indices: number[] = [];
  quad(points: number[][], ids: number[], color: T.Color, weights: readonly number[] = [0, 0, 0, 0]) {
    const i = this.positions.length / 3;
    for (let k = 0; k < points.length; k++) {
      this.positions.push(...points[k]);
      this.color.push(color.r, color.g, color.b);
      this.blend.push(weights[k]);
    }
    this.uv.push(0, 1, 1, 1, 0, 0, 1, 0);
    for (const index of ids) this.indices.push(index + i);
  }
  geometry() {
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(this.positions, 3));
    g.setAttribute('uv', new T.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new T.Float32BufferAttribute(this.color, 3));
    g.setAttribute('aBlend', new T.Float32BufferAttribute(this.blend, 1));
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

function cellComposite(t: Terrain, x: number, z: number, library: Library): CompositeSpec | undefined {
  if (x < 0 || z < 0 || x >= t.grid.width || z >= t.grid.depth) return undefined;
  const idx = t.cell(x, z);
  const baseId = t.materials[idx];
  if (baseId === HOLE) return undefined;
  const base = library.surfaces[baseId];
  if (!base || surfaceRole(base) !== 'base') return undefined;
  const resIdx = t.resources[idx] - 1;
  const covIdx = t.covers[idx] - 1;
  const fxIdx = t.effects[idx] - 1;
  const resource = resIdx >= 0 ? library.surfaces[resIdx] : undefined;
  const cover = covIdx >= 0 ? library.surfaces[covIdx] : undefined;
  const effect = fxIdx >= 0 ? library.surfaces[fxIdx] : undefined;
  return {
    base,
    ...(resource ? { resource } : {}),
    ...(cover ? { cover } : {}),
    ...(effect ? { effect } : {}),
  };
}

function variantFor(spec: CompositeSpec, x: number, z: number): number {
  const rand = hash(x, z, 23);
  return Math.floor(rand * ((spec.base.variants?.length ?? 0) + 1));
}

function edgeWeight(a: FeatherMode, b: FeatherMode): number {
  if (a === 'none' || b === 'none') return 0;
  return a === 'medium' && b === 'medium' ? 0.5 : 0.35;
}

function isBlendable(spec: CompositeSpec): boolean {
  return (
    allowsBlend(spec.base, spec.resource, spec.cover) &&
    resolveFeather(spec.base, spec.resource, spec.cover) !== 'none'
  );
}

// Corner offsets corresponding to quad vertex order: [0]=(0,0), [1]=(1,0), [2]=(0,1), [3]=(1,1).
const CORNER_NEIGHBORS: readonly (readonly [number, number][])[] = [
  [
    [-1, 0],
    [0, -1],
    [-1, -1],
  ],
  [
    [1, 0],
    [0, -1],
    [1, -1],
  ],
  [
    [-1, 0],
    [0, 1],
    [-1, 1],
  ],
  [
    [1, 0],
    [0, 1],
    [1, 1],
  ],
];

export function chunkMesh(
  t: Terrain,
  cx: number,
  cz: number,
  library: Library,
  resolve: Resolve,
  resolveBlend?: ResolveBlend,
) {
  const { chunk: n, width: w, depth: d, cell: s } = t.grid,
    h = t.heights;
  const batches = new Batches(),
    color = new T.Color();
  for (let z = cz * n; z < Math.min(d, (cz + 1) * n); z++)
    for (let x = cx * n; x < Math.min(w, (cx + 1) * n); x++) {
      const specA = cellComposite(t, x, z, library);
      if (!specA) continue;
      const rand = hash(x, z, 23);
      const variantA = variantFor(specA, x, z);
      const k = t.vertex(x, z),
        a = x * s,
        b = z * s;
      const tint = 0.91 + rand * 0.16;
      const points = [
        [a, h[k], b],
        [a + s, h[k + 1], b],
        [a, h[k + w + 1], b + s],
        [a + s, h[k + w + 2], b + s],
      ];
      const triIds = t.flip(x, z) ? backward : forward;

      if (resolveBlend && isBlendable(specA)) {
        const keyA = compositeKey(specA, 'top', false, variantA);
        const featherA = resolveFeather(specA.base, specA.resource, specA.cover);
        // Pick the dominant blendable neighbor touching this cell's corners.
        const counts = new Map<string, { spec: CompositeSpec; variant: number; count: number; weight: number }>();
        for (let ci = 0; ci < 4; ci++) {
          for (const [dx, dz] of CORNER_NEIGHBORS[ci]) {
            const nx = x + dx;
            const nz = z + dz;
            const specB = cellComposite(t, nx, nz, library);
            if (!specB || !isBlendable(specB)) continue;
            const variantB = variantFor(specB, nx, nz);
            const keyB = compositeKey(specB, 'top', false, variantB);
            if (keyB === keyA) continue;
            const wEdge = edgeWeight(featherA, resolveFeather(specB.base, specB.resource, specB.cover));
            if (wEdge <= 0) continue;
            const existing = counts.get(keyB);
            if (existing) existing.count++;
            else counts.set(keyB, { spec: specB, variant: variantB, count: 1, weight: wEdge });
          }
        }
        if (counts.size > 0) {
          let chosenKey = '';
          let chosen!: { spec: CompositeSpec; variant: number; count: number; weight: number };
          for (const [keyB, info] of counts) {
            if (!chosen || info.count > chosen.count || (info.count === chosen.count && keyB < chosenKey)) {
              chosen = info;
              chosenKey = keyB;
            }
          }
          const weights = [0, 0, 0, 0];
          for (let ci = 0; ci < 4; ci++) {
            for (const [dx, dz] of CORNER_NEIGHBORS[ci]) {
              const specB = cellComposite(t, x + dx, z + dz, library);
              if (!specB || !isBlendable(specB)) continue;
              const variantB = variantFor(specB, x + dx, z + dz);
              if (compositeKey(specB, 'top', false, variantB) === chosenKey) {
                weights[ci] = chosen.weight;
                break;
              }
            }
          }
          const blendMat = resolveBlend(specA, chosen.spec, 'top', variantA, chosen.variant);
          batches.get(blendMat).quad(points, triIds, color.setScalar(tint), weights);
          continue;
        }
      }

      const mat = resolve(specA, 'top', false, variantA);
      batches.get(mat).quad(points, triIds, color.setScalar(tint));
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
          const parsed = parseCompositeSpec(spec, this.library.surfaces, this.library.palette, this.active);
          for (const face of FACE_DEFS) {
            const side: Face = face.axis === 1 ? (face.sign === 1 ? 'top' : 'bottom') : 'sides';
            const faceSpec: CompositeSpec =
              side === 'bottom' && parsed.cover
                ? {
                    base: parsed.base,
                    ...(parsed.resource ? { resource: parsed.resource } : {}),
                    ...(parsed.effect ? { effect: parsed.effect } : {}),
                  }
                : parsed;
            const [a, b, c, d] = face.ids;
            batches
              .get(this.resolve(faceSpec, side, this.active))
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
