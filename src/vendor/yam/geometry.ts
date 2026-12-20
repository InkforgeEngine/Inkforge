import {
  type Layer,
  type Palette,
  type Grid,
  type Corners,
  cellKey,
  size,
  cleanNum,
  isFluidBrush,
  layerHeightForDims,
  layerHeight,
  layerYSpans,
  layerY0,
  findCoarsestAlignedStep,
} from './model'
export const DEFAULT_CORNERS = Array.from({ length: 8 }, (_, i) => [
  i & 1,
  (i >> 1) & 1,
  (i >> 2) & 1,
])
DEFAULT_CORNERS.forEach((p) => Object.freeze(p))
Object.freeze(DEFAULT_CORNERS)
// Corner index = x + 2*y + 4*z. Faces wind outwards.
export const FACE_DEFS = [
  { ids: [0, 4, 6, 2], axis: 0, sign: -1, light: 2 },
  { ids: [1, 3, 7, 5], axis: 0, sign: 1, light: 2 },
  { ids: [0, 1, 5, 4], axis: 1, sign: -1, light: 0 },
  { ids: [2, 6, 7, 3], axis: 1, sign: 1, light: 0 },
  { ids: [0, 2, 3, 1], axis: 2, sign: -1, light: 1 },
  { ids: [4, 5, 7, 6], axis: 2, sign: 1, light: 1 },
]
export const normalCorners = (c: Corners) =>
  c.every((p, i) => p.every((v, a) => Math.abs(v - DEFAULT_CORNERS[i][a]) < 1e-7))
export const copyCorners = (c: Corners) => c.map((p) => p.slice())
export const cellCorners = (l: Layer, x: number, z: number) =>
  l.geometry?.get(cellKey(x, z)) || DEFAULT_CORNERS
export function validateCellCorners(c: Corners) {
  if (!Array.isArray(c) || c.length !== 8) return false
  for (const p of c) {
    if (
      !Array.isArray(p) ||
      p.length !== 3 ||
      Array.from(p).some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)
    )
      return false
  }
  const sameCol = (a: number, b: number) => c[a][0] === c[b][0] && c[a][2] === c[b][2]
  const isVertical =
    c[2][0] < c[3][0] &&
    c[2][2] < c[6][2] &&
    c[2][0] === c[6][0] &&
    c[3][0] === c[7][0] &&
    c[2][2] === c[3][2] &&
    c[6][2] === c[7][2] &&
    sameCol(2, 0) &&
    sameCol(6, 4) &&
    sameCol(7, 5) &&
    sameCol(3, 1)
  if (isVertical)
    return c[2][1] >= c[0][1] && c[6][1] >= c[4][1] && c[7][1] >= c[5][1] && c[3][1] >= c[1][1]
  const center = [0, 0, 0]
  for (const p of c) {
    center[0] += p[0] / 8
    center[1] += p[1] / 8
    center[2] += p[2] / 8
  }
  const lerp3 = (a: number[], b: number[], t: number) => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ]
  const sub3 = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  for (const def of FACE_DEFS) {
    const A = c[def.ids[0]],
      B = c[def.ids[1]],
      C = c[def.ids[2]],
      D = c[def.ids[3]]
    const ba = sub3(B, A),
      cd = sub3(C, D),
      da = sub3(D, A),
      cb = sub3(C, B)
    for (let iu = 0; iu <= 2; iu++)
      for (let iv = 0; iv <= 2; iv++) {
        const u = iu / 2,
          v = iv / 2,
          pt = lerp3(lerp3(A, B, u), lerp3(D, C, u), v)
        const du = lerp3(ba, cd, v),
          dv = lerp3(da, cb, u)
        const nx = du[1] * dv[2] - du[2] * dv[1],
          ny = du[2] * dv[0] - du[0] * dv[2],
          nz = du[0] * dv[1] - du[1] * dv[0]
        if (nx * (pt[0] - center[0]) + ny * (pt[1] - center[1]) + nz * (pt[2] - center[2]) < -1e-9)
          return false
      }
  }
  return true
}
export function validateCellForLayer(
  gw: number,
  gd: number,
  x: number,
  z: number,
  c: Corners,
  baseSize: Grid,
  y0 = 0,
) {
  if (!validateCellCorners(c)) return false
  const lh = layerHeightForDims(gw, gd, baseSize),
    cellSpanX = baseSize[0] / Math.max(1, gw),
    cellSpanZ = baseSize[1] / Math.max(1, gd)
  const step = findCoarsestAlignedStep(cellSpanX, lh, cellSpanZ, y0)
  if (!step) return false
  if (
    Math.abs(cellSpanX - step) < 1e-6 &&
    Math.abs(cellSpanZ - step) < 1e-6 &&
    Math.abs(lh - step) < 1e-6
  )
    return true
  const x0 = x * cellSpanX,
    z0 = z * cellSpanZ,
    x1 = (x + 1) * cellSpanX,
    z1 = (z + 1) * cellSpanZ,
    y1 = y0 + lh
  const W = c.map((p) => [x0 + p[0] * cellSpanX, y0 + p[1] * lh, z0 + p[2] * cellSpanZ])
  const sample = (u: number, v: number, w: number) => {
    const p = [0, 0, 0]
    for (let i = 0; i < 8; i++) {
      const wt = (i & 1 ? u : 1 - u) * ((i >> 1) & 1 ? v : 1 - v) * ((i >> 2) & 1 ? w : 1 - w)
      for (let k = 0; k < 3; k++) p[k] += W[i][k] * wt
    }
    return p
  }
  const startSubX = Math.floor(x0 / step + 1e-4),
    endSubX = Math.max(startSubX + 1, Math.ceil(x1 / step - 1e-4))
  const startSubY = Math.floor(y0 / step + 1e-4),
    endSubY = Math.max(startSubY + 1, Math.ceil(y1 / step - 1e-4))
  const startSubZ = Math.floor(z0 / step + 1e-4),
    endSubZ = Math.max(startSubZ + 1, Math.ceil(z1 / step - 1e-4))
  for (let sz = startSubZ; sz < endSubZ; sz++)
    for (let sx = startSubX; sx < endSubX; sx++)
      for (let sy = startSubY; sy < endSubY; sy++) {
        const ox = sx * step,
          oy = sy * step,
          oz = sz * step
        const u0 = Math.max(0, Math.min(1, (ox - x0) / cellSpanX)),
          u1 = Math.max(0, Math.min(1, (ox + step - x0) / cellSpanX))
        const v0 = Math.max(0, Math.min(1, (oy - y0) / lh)),
          v1 = Math.max(0, Math.min(1, (oy + step - y0) / lh))
        const w0 = Math.max(0, Math.min(1, (oz - z0) / cellSpanZ)),
          w1 = Math.max(0, Math.min(1, (oz + step - z0) / cellSpanZ))
        const slice = DEFAULT_CORNERS.map((_, i) => {
          const a = i & 1,
            b = (i >> 1) & 1,
            d = (i >> 2) & 1,
            pt = sample(a ? u1 : u0, b ? v1 : v0, d ? w1 : w0)
          return [(pt[0] - ox) / step, (pt[1] - oy) / step, (pt[2] - oz) / step]
        })
        if (!validateCellCorners(slice)) return false
      }
  return true
}
export function validateLayerGeometry(candidate: Layer[], base: Grid) {
  const spans = layerYSpans(candidate, base).spans
  return candidate.every((l, i) => {
    if (!l.geometry?.size) return true
    const [gw, gd] = size(l)
    for (const [key, c] of l.geometry) {
      const [x, z] = key.split(',').map(Number)
      if (!validateCellForLayer(gw, gd, x, z, c, base, spans[i][0])) return false
    }
    return true
  })
}
export function setCorners(l: Layer, x: number, z: number, c: Corners, palette: Palette) {
  const k = cellKey(x, z),
    rounded = c.map((p) => p.map(cleanNum)),
    id = l.rows[z]?.[x]
  if (!id || normalCorners(rounded)) {
    l.geometry?.delete(k)
    return true
  }
  if (isFluidBrush(palette.get(id))) return false
  ;(l.geometry ??= new Map<string, Corners>()).set(k, rounded)
  return true
}
export function worldCorners(
  data: { readonly brushes?: ReadonlyMap<number, string>; readonly layers: readonly Layer[] } & (
    { base: Readonly<Grid> } | { gridSize: Readonly<Grid> }
  ),
  y: number,
  x: number,
  z: number,
  y0 = layerY0(y, data.layers, 'base' in data ? data.base : data.gridSize),
) {
  const layers = data.layers,
    base = 'base' in data ? data.base : data.gridSize
  const l = layers[y],
    [gw, gd] = size(l),
    sx = base[0] / gw,
    sy = layerHeight(l, base),
    sz = base[1] / gd
  return cellCorners(l, x, z).map((p) => [(x + p[0]) * sx, y0 + p[1] * sy, (z + p[2]) * sz])
}
