import type { Command } from './access';
export type Point = { x: number; y: number; z: number };
export type Grid = {
  width: number;
  depth: number;
  cell: number;
  chunk: number;
  diagonal: 'alternating' | 'forward' | 'backward';
};
export const defaults: Grid = { width: 128, depth: 128, cell: 1, chunk: 64, diagonal: 'alternating' };
export const HOLE = 65535;
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export const key = (x: number, z: number) => x + ',' + z;
export const forward = [0, 2, 1, 1, 2, 3],
  backward = [0, 2, 3, 0, 3, 1];
export class Terrain {
  readonly heights: Float32Array;
  readonly materials: Uint16Array;
  readonly dirty = new Set<string>();
  constructor(public grid: Grid) {
    const { width: w, depth: d, cell, chunk } = grid;
    if (
      ![w, d, chunk].every((n) => Number.isInteger(n) && n > 0 && n <= 4096) ||
      chunk > 256 ||
      !(cell > 0 && Number.isFinite(cell))
    )
      throw Error('Invalid terrain dimensions');
    this.heights = new Float32Array((w + 1) * (d + 1));
    this.materials = new Uint16Array(w * d);
  }
  clone() {
    const t = new Terrain({ ...this.grid });
    t.heights.set(this.heights);
    t.materials.set(this.materials);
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
  sample(x: number, z: number) {
    if (!this.inside(x, z)) return;
    const { cell: s, width: w, depth: d } = this.grid;
    const i = Math.min(w - 1, Math.floor(x / s)),
      j = Math.min(d - 1, Math.floor(z / s));
    return this.surface(i, j, x / s - i, z / s - j);
  }
  private surface(i: number, j: number, u: number, v: number) {
    const material = this.materials[this.cell(i, j)];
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
    const stride = this.grid.width + Number(!paint),
      x = index % stride,
      z = Math.floor(index / stride);
    (paint ? this.materials : this.heights)[index] = value;
    for (let j = z - Number(!paint); j <= z; j++)
      for (let i = x - Number(!paint); i <= x; i++)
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
};
export class Stroke implements Command {
  grant = 'editor.terrain' as const;
  changes = new Map<number, [number, number]>();
  last?: Point;
  constructor(
    private t: Terrain,
    readonly brush: Brush,
  ) {}
  get paint() {
    return this.brush.tool === 'Paint';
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
    const pending = new Map<number, number>();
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
        const k = this.paint ? t.cell(i, j) : t.vertex(i, j),
          h = this.paint ? t.materials[k] : t.heights[k];
        const f = strength * (1 - r) ** falloff;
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
          case 'Paint': {
            // Material IDs are discrete. Dither only the feathered part of the brush.
            const threshold = (Math.imul(k + 1, 0x9e3779b1) >>> 0) / 4294967296;
            if (f > 0 && (r <= 0.45 || threshold < Math.min(1, f * 5))) next = material;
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
          pending.set(k, next);
          this.changes.set(k, [this.changes.get(k)?.[0] ?? h, next]);
        }
      }
    for (const [k, v] of pending) t.write(this.paint, k, v);
  }
  apply() {
    for (const [k, v] of this.changes) this.t.write(this.paint, k, v[1]);
  }
  revert() {
    for (const [k, v] of this.changes) this.t.write(this.paint, k, v[0]);
  }
}
