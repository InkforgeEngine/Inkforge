import * as T from 'three';
import { triangleRanges, type ModelPart, type ModelRegion } from '../engine/representation';

const fingerprints = new WeakMap<T.BufferGeometry, string>();

// Face IDs are meaningful only for the original vertex and index order. Do not
// silently apply a saved selection to different geometry after a reimport.
function fingerprint(source: T.BufferGeometry): string {
  const cached = fingerprints.get(source);
  if (cached) return cached;
  const position = source.getAttribute('position');
  const float = new Float32Array(1);
  const bits = new Uint32Array(float.buffer);
  let hash = 2166136261;
  for (let i = 0; i < position.count; i++) {
    for (let axis = 0; axis < 3; axis++) {
      float[0] = position.getComponent(i, axis);
      hash = Math.imul(hash ^ bits[0]!, 16777619);
    }
  }
  if (source.index) {
    for (const index of source.index.array) hash = Math.imul(hash ^ index, 16777619);
  }
  const value = (hash >>> 0).toString(16).padStart(8, '0');
  fingerprints.set(source, value);
  return value;
}

interface CompositionMesh {
  key: string;
  mesh: T.Mesh;
  triangleCount: number;
}

/** Studio and runtime address the same primitives, including unnamed or duplicate nodes. */
export function compositionMeshes(root: T.Object3D, excluded?: ReadonlySet<T.Mesh>): CompositionMesh[] {
  const result: CompositionMesh[] = [];
  root.traverse((mesh) => {
    if (!(mesh instanceof T.Mesh) || excluded?.has(mesh)) return;
    const geometry = mesh.geometry;
    const triangleCount = Math.floor((geometry.index ?? geometry.getAttribute('position')).count / 3);
    result.push({ key: `mesh:${result.length}:${fingerprint(geometry)}`, mesh, triangleCount });
  });
  return result;
}

/** Keep the original draw and material boundaries, remapped into the retained index. */
function filteredGeometry(source: T.BufferGeometry, count: number, selections: string[]) {
  const view = new T.BufferGeometry();
  view.attributes = source.attributes;
  view.morphAttributes = source.morphAttributes;
  view.morphTargetsRelative = source.morphTargetsRelative;
  view.boundingBox = source.boundingBox;
  view.boundingSphere = source.boundingSphere;
  if (selections.includes('*')) {
    view.setIndex([]);
    return view;
  }
  // Prefix counts let groups share vertices and handle overlapping selections once.
  const retained = new Uint32Array(count + 1);
  for (const selection of selections) {
    for (const [first, last] of triangleRanges(selection, count)) retained.fill(1, first, last + 1);
  }
  let size = 0;
  for (let i = 0; i < count; i++) {
    const hide = retained[i];
    retained[i] = size;
    if (!hide) size += 3;
  }
  retained[count] = size;
  const Index = source.getAttribute('position').count >= 65535 ? Uint32Array : Uint16Array;
  const indices = new Index(size);
  const original = source.index?.array;
  for (let face = 0; face < count; face++) {
    const offset = retained[face]!;
    if (offset === retained[face + 1]) continue;
    for (let k = 0; k < 3; k++) indices[offset + k] = original?.[face * 3 + k] ?? face * 3 + k;
  }
  view.setIndex(new T.BufferAttribute(indices, 1));
  const remap = (offset: number) => retained[Math.min(count, Math.floor(offset / 3))]!;
  for (const group of source.groups) {
    const start = remap(group.start);
    view.addGroup(start, remap(group.start + group.count) - start, group.materialIndex);
  }
  const { start, count: length } = source.drawRange;
  view.setDrawRange(remap(start), remap(start + length) - remap(start));
  return view;
}

interface BaseMesh extends CompositionMesh {
  source: T.BufferGeometry;
  selection: string;
}

export class ModelComposition {
  private readonly meshes = new Map<string, BaseMesh>();

  constructor(root: T.Object3D, excluded: ReadonlySet<T.Mesh>) {
    for (const entry of compositionMeshes(root, excluded)) {
      this.meshes.set(entry.key, { ...entry, source: entry.mesh.geometry, selection: '' });
    }
  }

  sync(regions: readonly ModelRegion[], parts: Iterable<{ config: ModelPart }>): string[] {
    const errors: string[] = [];
    const masks = new Map<BaseMesh, Set<string>>();
    const byId = new Map(regions.map((region) => [region.id, region]));
    for (const { config } of parts) {
      if (config.mode !== 'replace') continue;
      for (const target of config.replaces!) {
        const region = byId.get(target);
        const entry = this.meshes.get(region?.mesh ?? target);
        const last = region?.triangles;
        const end = last ? Number(last.slice(Math.max(last.lastIndexOf(','), last.lastIndexOf('-')) + 1)) : -1;
        if (!entry || (region && end >= entry.triangleCount)) {
          errors.push(`part ${config.mesh}: replacement target ${target} does not match the base geometry`);
          continue;
        }
        let mask = masks.get(entry);
        if (!mask) masks.set(entry, (mask = new Set()));
        mask.add(region?.triangles ?? '*');
      }
    }
    for (const entry of this.meshes.values()) {
      const selections = masks.get(entry);
      const ranges = selections ? [...selections].sort() : [];
      const key = ranges.join(';');
      if (key === entry.selection) continue;
      const old = entry.mesh.geometry;
      entry.mesh.geometry = key ? filteredGeometry(entry.source, entry.triangleCount, ranges) : entry.source;
      entry.selection = key;
      if (old !== entry.source) {
        // Only the index belongs to this instance; Three otherwise releases shared GPU buffers.
        old.attributes = {};
        old.dispose();
      }
    }
    return errors;
  }
}
