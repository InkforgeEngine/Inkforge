export type Grid = [number, number]
export type Corners = number[][]
export type Palette = Map<number, string>
export interface Cell {
  x: number
  z: number
}
export interface Layer {
  sourceId?: string
  id: string
  name: string
  rows: number[][]
  geometry?: Map<string, Corners>
}
export interface Asset {
  rig?: import('./rig').Rig
  base: Grid
  brushes: Palette
  layers: Layer[]
}
export const MAX = 64
export function defaultBrushes(): Palette {
  return new Map(names.map((n, i) => [i + 1, n]))
}
export const names = [
  'dirt+grass',
  'dirt',
  'stone',
  'stone+copper',
  'sand',
  'wood',
  'water',
  'lava',
]
export const isFluidBrush = (spec?: string) =>
  ['water', 'lava'].includes(
    spec
      ?.split('+')
      .map((t) => t.trim())
      .find(Boolean)
      ?.toLowerCase() ?? '',
  )
export const cellKey = (x: number, z: number) => x + ',' + z
export const cleanNum = (v: number) => Math.round(v * 1e7) / 1e7 || 0
export const size = (l: Layer): Grid => [l.rows[0].length, l.rows.length]
export const VALID_CELL_SIZES = [4, 2, 1, 0.5, 0.25, 0.125],
  MIN_CELL_SIZE = VALID_CELL_SIZES[VALID_CELL_SIZES.length - 1]
export function layerHeightForDims(gw: number, gd: number, baseSize: Readonly<Grid>) {
  return Math.min(baseSize[0] / Math.max(1, gw), baseSize[1] / Math.max(1, gd))
}
export function layerHeight(l: Layer, baseSize: Readonly<Grid>) {
  const [gw, gd] = size(l)
  return layerHeightForDims(gw, gd, baseSize)
}
export function layerYSpans(ls: readonly Layer[], baseSize: Readonly<Grid>) {
  let y = 0
  const spans = ls.map((l) => {
    const h = layerHeight(l, baseSize),
      y0 = y
    y += h
    return [y0, y, h]
  })
  return { spans, total: y }
}
export function layerY0(idx: number, ls: readonly Layer[], baseSize: Readonly<Grid>) {
  let y = 0
  for (let i = 0; i < idx; i++) y += layerHeight(ls[i], baseSize)
  return y
}
export function findCoarsestAlignedStep(
  cellSpanX: number,
  lh: number,
  cellSpanZ: number,
  y0: number,
) {
  const aligned = (v: number, s: number, minUnits = 1) => {
    const ratio = v / s,
      units = Math.round(ratio)
    return units >= minUnits && Math.abs(ratio - units) < 1e-4
  }
  for (const s of VALID_CELL_SIZES)
    if (aligned(cellSpanX, s) && aligned(lh, s) && aligned(cellSpanZ, s) && aligned(y0, s, 0))
      return s
  return 0
}
