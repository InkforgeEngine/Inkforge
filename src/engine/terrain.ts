import type { Command } from './access';
import {
  canApplyEffect,
  canHostCover,
  canHostResource,
  findPaletteMaterial,
  surfaceRole,
  type PaletteMaterial,
  type Surface,
} from './materials';

export type Point = { x: number; y: number; z: number };
export type Grid = {
  empty?: boolean;
  width: number;
  depth: number;
  cell: number;
  chunk: number;
  diagonal: 'alternating' | 'forward' | 'backward';
};
export type TerrainLayer = 'base' | 'resource' | 'cover' | 'effect';
export const terrainLayers: readonly TerrainLayer[] = ['base', 'resource', 'cover', 'effect'];
export const defaults: Grid = { width: 128, depth: 128, cell: 1, chunk: 64, diagonal: 'alternating' };
export const HOLE = 65535;
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export const key = (x: number, z: number) => x + ',' + z;
export const forward = [0, 2, 1, 1, 2, 3],
  backward = [0, 2, 3, 0, 3, 1];

export class Terrain {
  readonly heights: Float32Array;
  /** Base surface index per cell (`HOLE` = empty cutout). */
  readonly materials: Uint16Array;
  /** Overlay layer indices per cell: `0` = none, `n > 0` = `library.surfaces[n - 1]`. */
  readonly resources: Uint16Array;
  readonly covers: Uint16Array;
  readonly effects: Uint16Array;
  readonly dirty = new Set<string>();
  constructor(public grid: Grid) {
    const { width: w, depth: d, cell, chunk } = grid;
    if (
      ![w, d, chunk].every((n) => Number.isInteger(n) && n > 0 && n <= 4096) ||
      chunk > 256 ||
      !(cell > 0 && Number.isFinite(cell))
    )
      throw Error('Invalid terrain dimensions');
    this.heights = new Float32Array(grid.empty ? 0 : (w + 1) * (d + 1));
    this.materials = new Uint16Array(grid.empty ? 0 : w * d);
    this.resources = new Uint16Array(grid.empty ? 0 : w * d);
    this.covers = new Uint16Array(grid.empty ? 0 : w * d);
    this.effects = new Uint16Array(grid.empty ? 0 : w * d);
  }
  clone() {
    const t = new Terrain({ ...this.grid });
    t.heights.set(this.heights);
    t.materials.set(this.materials);
    t.resources.set(this.resources);
    t.covers.set(this.covers);
    t.effects.set(this.effects);
    return t;
  }
  get width() {
    return this.grid.width * this.grid.cell;
  }
  get depth() {
    return this.grid.depth * this.grid.cell;
  }
  vertex(x: number, z: number) {
    return z * (this.grid.width + 1) + x;
  }
  cell(x: number, z: number) {
    return z * this.grid.width + x;
  }
  flip(x: number, z: number) {
    return (
      this.grid.diagonal === 'backward' || (this.grid.diagonal === 'alternating' && ((x + z) & 1) === 1)
    );
  }
  chunk(x: number, z: number) {
    return key(Math.floor(x / this.grid.chunk), Math.floor(z / this.grid.chunk));
  }
  inside(x: number, z: number) {
    return x >= 0 && z >= 0 && x <= this.width && z <= this.depth;
  }
  layerBuffer(layer: TerrainLayer): Uint16Array {
    switch (layer) {
      case 'base':
        return this.materials;
      case 'resource':
        return this.resources;
      case 'cover':
        return this.covers;
      case 'effect':
        return this.effects;
    }
  }
  /** Returns surface index (`-1` when an overlay layer is empty, `HOLE` for empty base). */
  getLayer(layer: TerrainLayer, index: number): number {
    if (layer === 'base') return this.materials[index];
    const encoded = this.layerBuffer(layer)[index];
    return encoded === 0 ? -1 : encoded - 1;
  }
  /** Writes raw buffer value (base: surface index or `HOLE`; overlays: `0` = none, `i + 1` = surface `i`). */
  writeLayerRaw(layer: TerrainLayer, index: number, value: number) {
    const x = index % this.grid.width;
    const z = Math.floor(index / this.grid.width);
    this.layerBuffer(layer)[index] = value;
    this.dirtyCell(x, z);
  }
  /** Writes surface index (`-1` clears an overlay layer) and invalidates incident + seam-adjacent chunks. */
  setLayer(layer: TerrainLayer, index: number, surfaceIndex: number) {
    if (layer === 'base') {
      this.writeLayerRaw('base', index, surfaceIndex);
      return;
    }
    this.writeLayerRaw(layer, index, surfaceIndex < 0 ? 0 : surfaceIndex + 1);
  }
  private dirtyCell(x: number, z: number) {
    const { width: w, depth: d, chunk: c } = this.grid;
    this.dirty.add(this.chunk(x, z));
    // Blending reads immediate neighbor cells across chunk seams.
    const lx = x % c;
    const lz = z % c;
    const dxs = lx === 0 ? [-1, 0] : lx === c - 1 ? [0, 1] : [0];
    const dzs = lz === 0 ? [-1, 0] : lz === c - 1 ? [0, 1] : [0];
    for (const dz of dzs) {
      for (const dx of dxs) {
        if (!dx && !dz) continue;
        const nx = x + dx;
        const nz = z + dz;
        if (nx >= 0 && nz >= 0 && nx < w && nz < d) this.dirty.add(this.chunk(nx, nz));
      }
    }
  }
  sample(x: number, z: number) {
    if (this.grid.empty || !this.inside(x, z)) return;
    const { cell: s, width: w, depth: d } = this.grid;
    const i = Math.min(w - 1, Math.floor(x / s)),
      j = Math.min(d - 1, Math.floor(z / s));
    return this.surface(i, j, x / s - i, z / s - j);
  }
  private surface(i: number, j: number, u: number, v: number) {
    const cellIdx = this.cell(i, j);
    const material = this.materials[cellIdx];
    if (material === HOLE) return;
    const k = this.vertex(i, j),
      h = this.heights;
    const a = h[k],
      b = h[k + 1],
      c = h[k + this.grid.width + 1],
      d = h[k + this.grid.width + 2];
    let dx = b - a,
      dz = c - a,
      base = a;
    if (this.flip(i, j)) {
      if (v > u) dx = d - c;
      else dz = d - b;
    } else if (u + v > 1) {
      dx = d - c;
      dz = d - b;
      base = b + c - d;
    }
    const s = this.grid.cell,
      len = Math.hypot(dx, s, dz);
    return {
      y: base + dx * u + dz * v,
      material,
      resource: this.resources[cellIdx] - 1,
      cover: this.covers[cellIdx] - 1,
      effect: this.effects[cellIdx] - 1,
      normal: { x: -dx / len, y: s / len, z: -dz / len },
      slope: (Math.acos(s / len) * 180) / Math.PI,
      i,
      j,
      chunk: this.chunk(i, j),
    };
  }
  depthAt(x: number, z: number, level: number) {
    const p = this.sample(x, z);
    return p ? Math.max(0, level - p.y) : 0;
  }

  /** Traverse XZ cells in ray order. Split each interval at its triangle diagonal. */
  raycast(o: Point, r: Point, limit = Infinity): Point | undefined {
    if (this.grid.empty) return;
    if (!r.x && !r.z && !r.y) return;
    let t = 0,
      end = limit;
    for (const [p, v, size] of [
      [o.x, r.x, this.width],
      [o.z, r.z, this.depth],
    ]) {
      if (!v) {
        if (p < 0 || p > size) return;
        continue;
      }
      const a = -p / v,
        b = (size - p) / v;
      t = Math.max(t, Math.min(a, b));
      end = Math.min(end, Math.max(a, b));
    }
    if (t > end) return;
    const { cell: s, width: w, depth: d } = this.grid;
    let i = clamp(Math.floor((o.x + t * r.x) / s), 0, w - 1),
      j = clamp(Math.floor((o.z + t * r.z) / s), 0, d - 1);
    while (i >= 0 && j >= 0 && i < w && j < d && t <= end) {
      const tx = r.x ? ((i + Number(r.x > 0)) * s - o.x) / r.x : Infinity;
      const tz = r.z ? ((j + Number(r.z > 0)) * s - o.z) / r.z : Infinity;
      const stop = Math.min(tx, tz, end);
      const sign = this.flip(i, j) ? -1 : 1;
      const split = ((i + sign * j + (sign === 1 ? 1 : 0)) * s - o.x - sign * o.z) / (r.x + sign * r.z);
      for (const until of split > t && split < stop ? [split, stop] : [stop]) {
        const m = Number.isFinite(until) ? (t + until) / 2 : t;
        const p = this.surface(i, j, (o.x + r.x * m) / s - i, (o.z + r.z * m) / s - j);
        if (p) {
          const n = p.normal,
            speed = r.x * n.x + r.y * n.y + r.z * n.z;
          const hit = m + ((p.y - o.y - m * r.y) * n.y) / speed;
          if (speed && hit >= t - 1e-7 && hit <= until + 1e-7)
            return { x: o.x + r.x * hit, y: o.y + r.y * hit, z: o.z + r.z * hit };
        }
        t = until;
      }
      if (stop >= end) break;
      if (tx <= tz) i += Math.sign(r.x);
      if (tz <= tx) j += Math.sign(r.z);
    }
  }

  write(paint: boolean, index: number, value: number) {
    if (paint) {
      this.writeLayerRaw('base', index, value);
      return;
    }
    const stride = this.grid.width + 1,
      x = index % stride,
      z = Math.floor(index / stride);
    this.heights[index] = value;
    for (let j = z - 1; j <= z; j++)
      for (let i = x - 1; i <= x; i++)
        if (i >= 0 && j >= 0 && i < this.grid.width && j < this.grid.depth)
          this.dirty.add(this.chunk(i, j));
  }
}

export const brushes = ['Raise', 'Lower', 'Flatten', 'Smooth', 'Terrace', 'Paint'] as const;
export type Brush = {
  tool: (typeof brushes)[number];
  radius: number;
  strength: number;
  falloff: number;
  target: number;
  material: number;
  layer?: TerrainLayer;
  paletteId?: string;
};

export class Stroke implements Command {
  grant = 'editor.terrain' as const;
  /** Height edits: vertex index -> [before, after]. */
  changes = new Map<number, [number, number]>();
  /** Cell layer edits: layer -> (cell index -> [beforeRaw, afterRaw]). */
  layerChanges = new Map<TerrainLayer, Map<number, [number, number]>>();
  last?: Point;
  constructor(
    private t: Terrain,
    readonly brush: Brush,
    private surfaces?: readonly Surface[],
    private palette?: readonly PaletteMaterial[],
  ) {}
  get paint() {
    return this.brush.tool === 'Paint';
  }
  get layer(): TerrainLayer {
    return this.brush.layer ?? 'base';
  }
  get hasChanges() {
    if (this.changes.size > 0) return true;
    for (const m of this.layerChanges.values()) if (m.size > 0) return true;
    return false;
  }
  private recordLayer(layer: TerrainLayer, cellIndex: number, nextRaw: number) {
    const buf = this.t.layerBuffer(layer);
    const prevRaw = buf[cellIndex];
    if (prevRaw === nextRaw) return;
    let map = this.layerChanges.get(layer);
    if (!map) {
      map = new Map();
      this.layerChanges.set(layer, map);
    }
    const existing = map.get(cellIndex);
    map.set(cellIndex, [existing ? existing[0] : prevRaw, nextRaw]);
    this.t.writeLayerRaw(layer, cellIndex, nextRaw);
  }
  move(p: Point) {
    const a = this.last ?? p;
    const steps = Math.max(1, Math.ceil(Math.hypot(a.x - p.x, a.z - p.z) / (this.brush.radius * 0.35)));
    for (let n = 1; n <= steps; n++)
      this.dab(a.x + ((p.x - a.x) * n) / steps, a.z + ((p.z - a.z) * n) / steps);
    this.last = p;
  }
  private dab(x: number, z: number) {
    const { radius, strength, falloff, target, material, tool } = this.brush;
    const t = this.t,
      { cell: s, width: w, depth: d } = t.grid,
      off = this.paint ? 0.5 : 0;
    const pendingHeights = new Map<number, number>();
    const paintCells: number[] = [];

    for (
      let j = Math.max(0, Math.floor((z - radius) / s));
      j <= Math.min(d - 2 * off, Math.ceil((z + radius) / s));
      j++
    )
      for (
        let i = Math.max(0, Math.floor((x - radius) / s));
        i <= Math.min(w - 2 * off, Math.ceil((x + radius) / s));
        i++
      ) {
        const r = Math.hypot((i + off) * s - x, (j + off) * s - z) / radius;
        if (r > 1) continue;
        const k = this.paint ? t.cell(i, j) : t.vertex(i, j);
        const f = strength * (1 - r) ** falloff;
        if (tool === 'Paint') {
          const threshold = (Math.imul(k + 1, 0x9e3779b1) >>> 0) / 4294967296;
          if (f > 0 && (r <= 0.45 || threshold < Math.min(1, f * 5))) paintCells.push(k);
          continue;
        }
        const h = t.heights[k];
        let next = h;
        switch (tool) {
          case 'Raise':
            next += f;
            break;
          case 'Lower':
            next -= f;
            break;
          case 'Flatten':
            next += (target - h) * f;
            break;
          case 'Terrace': {
            const step = Math.max(0.1, Math.abs(target));
            next += (Math.round(h / step) * step - h) * f;
            break;
          }
          case 'Smooth': {
            let total = 0;
            for (let dz = -1; dz <= 1; dz++)
              for (let dx = -1; dx <= 1; dx++)
                total += t.heights[t.vertex(clamp(i + dx, 0, w), clamp(j + dz, 0, d))];
            next += (total / 9 - h) * f;
          }
        }
        if (h !== next) {
          pendingHeights.set(k, next);
          this.changes.set(k, [this.changes.get(k)?.[0] ?? h, next]);
        }
      }

    if (tool === 'Paint') {
      const layer = this.layer;
      const surfaces = this.surfaces;
      const palMat = this.brush.paletteId
        ? findPaletteMaterial(this.palette, this.brush.paletteId)
        : undefined;
      if (palMat && surfaces) {
        const baseIdx = palMat.base
          ? surfaces.findIndex((s) => s.id === palMat.base && surfaceRole(s) === 'base')
          : -1;
        if (baseIdx < 0) return;
        const nextBase = surfaces[baseIdx];
        const resIdx =
          palMat.kind === 'composite' && palMat.resource
            ? surfaces.findIndex((s) => s.id === palMat.resource && surfaceRole(s) === 'resource')
            : -1;
        const covIdx =
          palMat.kind === 'composite' && palMat.cover
            ? surfaces.findIndex((s) => s.id === palMat.cover && surfaceRole(s) === 'cover')
            : -1;
        const effIdx =
          palMat.kind === 'composite' && palMat.effect
            ? surfaces.findIndex((s) => s.id === palMat.effect && surfaceRole(s) === 'effect')
            : -1;
        const resRaw = resIdx >= 0 && canHostResource(nextBase, surfaces[resIdx]) ? resIdx + 1 : 0;
        const covRaw = covIdx >= 0 && canHostCover(nextBase, surfaces[covIdx]) ? covIdx + 1 : 0;
        const effRaw = effIdx >= 0 && canApplyEffect(nextBase, surfaces[effIdx]) ? effIdx + 1 : 0;
        for (const k of paintCells) {
          this.recordLayer('base', k, baseIdx);
          this.recordLayer('resource', k, resRaw);
          this.recordLayer('cover', k, covRaw);
          this.recordLayer('effect', k, effRaw);
        }
        return;
      }
      for (const k of paintCells) {
        if (layer === 'base') {
          if (material !== HOLE && surfaces) {
            const nextBase = surfaces[material];
            if (!nextBase || surfaceRole(nextBase) !== 'base') continue;
            this.recordLayer('base', k, material);
            const curRes = t.resources[k];
            if (curRes > 0 && !canHostResource(nextBase, surfaces[curRes - 1])) {
              this.recordLayer('resource', k, 0);
            }
            const curCov = t.covers[k];
            if (curCov > 0 && !canHostCover(nextBase, surfaces[curCov - 1])) {
              this.recordLayer('cover', k, 0);
            }
          } else {
            this.recordLayer('base', k, material);
            if (material === HOLE) {
              this.recordLayer('resource', k, 0);
              this.recordLayer('cover', k, 0);
              this.recordLayer('effect', k, 0);
            }
          }
        } else if (material < 0) {
          this.recordLayer(layer, k, 0);
        } else {
          const baseIdx = t.materials[k];
          if (baseIdx === HOLE) continue;
          if (surfaces) {
            const base = surfaces[baseIdx];
            const overlay = surfaces[material];
            const allowed =
              layer === 'resource'
                ? canHostResource(base, overlay)
                : layer === 'cover'
                  ? canHostCover(base, overlay)
                  : canApplyEffect(base, overlay);
            if (!allowed) continue;
          }
          this.recordLayer(layer, k, material + 1);
        }
      }
      return;
    }

    for (const [k, v] of pendingHeights) t.write(false, k, v);
  }
  apply() {
    for (const [k, v] of this.changes) this.t.write(false, k, v[1]);
    for (const [layer, map] of this.layerChanges)
      for (const [k, v] of map) this.t.writeLayerRaw(layer, k, v[1]);
  }
  revert() {
    for (const [k, v] of this.changes) this.t.write(false, k, v[0]);
    for (const [layer, map] of this.layerChanges)
      for (const [k, v] of map) this.t.writeLayerRaw(layer, k, v[0]);
  }
}
