/**
 * Tiled multi-span navigation data representation.
 *
 * A `NavTile` covers a NAV_TILE × NAV_TILE world-space square subdivided into
 * TILE_COLUMNS × TILE_COLUMNS sampling columns (NAV_CELL wide). Each column
 * stores a sorted list of vertical spans (floor → ceiling intervals of walkable
 * space) as parallel typed arrays, addressed through the `offsets` prefix-sum
 * table so the whole tile is pool/GC friendly with no per-span objects.
 *
 * Readers below are the only access path for query code: they hide the
 * column/offset addressing and decode packed values.
 */

export const NAV_CELL = 0.5; // sampling resolution (units/metres)
export const NAV_TILE = 16; // tile edge length in units
export const TILE_COLUMNS = NAV_TILE / NAV_CELL; // 32
export const MAX_COLUMN_SPANS = 16; // cap per column
export const CLEARANCE_QUANTUM = 0.1; // clearance stored in 0.1-unit steps
export const CLEARANCE_LIMIT = 1.6; // max horizontal clearance measured (units)
export const NO_CEILING = 1e3; // sentinel ceiling for open sky
export const CLEARANCE_BANDS = 3;
/** Probe heights above the span floor, in units (metres). */
export const CLEARANCE_BAND_HEIGHTS = [0.3, 0.9, 1.6];

export type NavTile = {
  tx: number;
  tz: number;
  /** World-space origin (corner); spans [originX, originX + NAV_TILE). */
  originX: number;
  originZ: number;
  /** Total span count across all columns. */
  spans: number;
  // Per-span parallel arrays (length = spans):
  floors: Float32Array;
  ceilings: Float32Array;
  /** Horizontal clearance quantized to 0.1 (0..254); 255 = >= CLEARANCE_LIMIT. Layout: span * CLEARANCE_BANDS + band. */
  clearance: Uint8Array;
  /** Ground slope in whole degrees 0..90. */
  slopes: Uint8Array;
  // Per-column arrays (length TILE_COLUMNS * TILE_COLUMNS, offsets is +1):
  /** Span count per column (0..MAX_COLUMN_SPANS). */
  counts: Uint8Array;
  /** Prefix sum: first span index of column c is offsets[c]. */
  offsets: Uint32Array;
};

export function tileKey(tx: number, tz: number): string {
  return tx + ',' + tz;
}

export function tileWorldX(tx: number): number {
  return tx * NAV_TILE;
}

export function tileWorldZ(tz: number): number {
  return tz * NAV_TILE;
}

/** Clamped column index for world coordinates inside (or near) a tile. */
export function columnAt(tile: NavTile, x: number, z: number): number {
  const cx = Math.min(TILE_COLUMNS - 1, Math.max(0, Math.floor((x - tile.originX) / NAV_CELL)));
  const cz = Math.min(TILE_COLUMNS - 1, Math.max(0, Math.floor((z - tile.originZ) / NAV_CELL)));
  return cz * TILE_COLUMNS + cx;
}

/** World x of a column center. */
export function columnX(tile: NavTile, col: number): number {
  return tile.originX + ((col % TILE_COLUMNS) + 0.5) * NAV_CELL;
}

/** World z of a column center. */
export function columnZ(tile: NavTile, col: number): number {
  return tile.originZ + (Math.floor(col / TILE_COLUMNS) + 0.5) * NAV_CELL;
}

export function spanCount(tile: NavTile, col: number): number {
  return tile.counts[col];
}

export function spanFloor(tile: NavTile, col: number, i: number): number {
  return tile.floors[tile.offsets[col] + i];
}

export function spanCeiling(tile: NavTile, col: number, i: number): number {
  return tile.ceilings[tile.offsets[col] + i];
}

/** Decoded horizontal clearance in metres (255 sentinel decodes to CLEARANCE_LIMIT). */
export function spanClearanceM(tile: NavTile, col: number, i: number): number {
  const base = (tile.offsets[col] + i) * CLEARANCE_BANDS;
  let q = 255;
  for (let b = 0; b < CLEARANCE_BANDS; b++) {
    const raw = tile.clearance[base + b];
    if (raw < q) q = raw;
  }
  return q >= 255 ? CLEARANCE_LIMIT : q * CLEARANCE_QUANTUM;
}

/** Decoded horizontal clearance in metres for one probe band. */
export function spanClearanceBandM(tile: NavTile, col: number, i: number, band: number): number {
  const q = tile.clearance[(tile.offsets[col] + i) * CLEARANCE_BANDS + band];
  return q >= 255 ? CLEARANCE_LIMIT : q * CLEARANCE_QUANTUM;
}

/**
 * Clearance usable by an actor of the given standing height: minimum over the
 * probe bands at or below the actor's head (probe height <= height + 0.05).
 * Falls back to band 0 when no band qualifies.
 */
export function spanClearanceAtHeight(tile: NavTile, col: number, i: number, height: number): number {
  const base = (tile.offsets[col] + i) * CLEARANCE_BANDS;
  const limit = height + 0.05;
  let q = 255;
  let any = false;
  for (let b = 0; b < CLEARANCE_BANDS; b++) {
    if (CLEARANCE_BAND_HEIGHTS[b] > limit) break;
    any = true;
    const raw = tile.clearance[base + b];
    if (raw < q) q = raw;
  }
  if (!any) q = tile.clearance[base];
  return q >= 255 ? CLEARANCE_LIMIT : q * CLEARANCE_QUANTUM;
}

export function spanSlopeDeg(tile: NavTile, col: number, i: number): number {
  return tile.slopes[tile.offsets[col] + i];
}

/** Approximate resident size of the typed-array payload. */
export function tileBytes(tile: NavTile): number {
  return (
    tile.floors.byteLength +
    tile.ceilings.byteLength +
    tile.clearance.byteLength +
    tile.slopes.byteLength +
    tile.counts.byteLength +
    tile.offsets.byteLength
  );
}

/**
 * No-op hook kept for API symmetry with a future tile pool; typed arrays are
 * simply reclaimed by the GC today.
 */
export function disposeTile(_tile: NavTile): void {}
