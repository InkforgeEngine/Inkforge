export interface RepresentationOffset {
  x?: number;
  y?: number;
  z?: number;
}

export interface RepresentationRotation {
  x?: number;
  y?: number;
  z?: number;
}

/** Additional skinned/static part attached to a base model representation. */
export interface ModelPart {
  /** Optional stable creator-facing identifier; mesh remains the resource identity. */
  id?: string;
  mesh: string;
  visible?: boolean;
  /** Omitted means overlay. Replacement targets are base mesh keys or region IDs. */
  mode?: 'overlay' | 'replace';
  replaces?: string[];
  offset?: RepresentationOffset;
  rotation?: RepresentationRotation;
  scale?: number;
  /** Material colour tint (#rrggbb). */
  color?: string;
  opacity?: number;
  roughness?: number;
  metalness?: number;
}

/** A named selection in the original base mesh, before any parts are attached. */
export interface ModelRegion {
  id: string;
  mesh: string;
  /** Sorted, zero-based triangle IDs and inclusive ranges, e.g. "0-3,7". */
  triangles: string;
}

export interface ModelRegionSet {
  base: string;
  regions: ModelRegion[];
}

/**
 * Authored visual representation independent of entity transforms, collision,
 * control or runtime animation state. A null entity representation explicitly
 * clears an inherited representation.
 */
export interface ModelRepresentation {
  base?: string;
  parts?: ModelPart[];
  regionSet?: string;
  rigCalibration?: string;
  animationProfile?: string;
  offset?: RepresentationOffset;
  rotation?: RepresentationRotation;
  scale?: number;
}

export interface EntityRepresentationSource {
  mesh?: string;
  representation?: ModelRepresentation | null;
}

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
// Resource complexity limits, independent of replication (nodes carry an opaque ID).
// Each part can require another model lease, scene subtree and material clones per actor.
const MAX_PARTS = 32;
// Bound per-part mask lookups and the number of named selections indexed per base
// separately. A target can also be a whole mesh, not just a region.
const MAX_REPLACEMENT_TARGETS = 128;
const MAX_REGIONS = 128;
// Keep local transforms within usable scene bounds and avoid degenerate scales.
const MAX_OFFSET = 1024;
const MAX_SCALE = 1000;
// Locators and creator IDs (64 characters below) are repeated lookup keys.
const MAX_LOCATOR_LENGTH = 512;
const LOCATOR = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::|:\/\/)?[A-Za-z0-9_\/.-]*$/;
const PART_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MESH_KEY = /^mesh:(?:0|[1-9]\d{0,8}):[a-f0-9]{8}$/;
const COLOR = /^#[0-9a-f]{6}$/i;

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkKeys(record: Record<string, unknown>, allowed: readonly string[], label: string) {
  for (const key of Object.keys(record)) {
    if (BAD_KEYS.has(key) || !allowed.includes(key)) {
      throw Error(`Invalid ${label} field "${key}"`);
    }
  }
}

export function validModelLocator(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > MAX_LOCATOR_LENGTH ||
    value.includes('\0') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value.startsWith('/') ||
    value.includes('..') ||
    !LOCATOR.test(value)
  ) {
    throw Error(`Invalid ${label} model reference`);
  }
  return value;
}

function numberIn(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw Error(`Invalid ${label}`);
  }
  return value;
}

function offsetValue(raw: unknown, label: string): RepresentationOffset | undefined {
  if (raw === undefined) return undefined;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['x', 'y', 'z'], label);
  const out: RepresentationOffset = {};
  for (const axis of ['x', 'y', 'z'] as const) {
    const value = numberIn(raw[axis], `${label}.${axis}`, -MAX_OFFSET, MAX_OFFSET);
    if (value !== undefined) out[axis] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function rotationValue(raw: unknown, label: string): RepresentationRotation | undefined {
  if (raw === undefined) return undefined;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['x', 'y', 'z'], label);
  const out: RepresentationRotation = {};
  for (const axis of ['x', 'y', 'z'] as const) {
    const value = numberIn(raw[axis], `${label}.${axis}`, -360, 360);
    if (value !== undefined) out[axis] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function encodeTriangles(faces: Iterable<number>): string {
  const sorted = [...new Set(faces)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]!;
    while (sorted[i + 1] === sorted[i]! + 1) i++;
    ranges.push(start === sorted[i] ? String(start) : `${start}-${sorted[i]}`);
  }
  return ranges.join(',');
}

// Validate intervals without expanding untrusted resource data into millions of face IDs.
export function triangleRanges(text: string, triangleCount: number): [number, number][] {
  if (!text) throw Error('Invalid triangle selection');
  let previous = -1;
  return text.split(',').map((token) => {
    const match = /^(0|[1-9]\d{0,9})(?:-(0|[1-9]\d{0,9}))?$/.exec(token);
    if (!match) throw Error(`Invalid triangle range "${token}"`);
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start <= previous || end < start || end >= triangleCount) {
      throw Error(`Unsorted, overlapping or out-of-bounds triangle range "${token}"`);
    }
    previous = end;
    return [start, end];
  });
}

export function decodeTriangles(text: string, triangleCount: number): Set<number> {
  const faces = new Set<number>();
  for (const [start, end] of triangleRanges(text, triangleCount)) {
    for (let face = start; face <= end; face++) faces.add(face);
  }
  return faces;
}

function validatePart(raw: unknown, index: number, hasRegionSet: boolean): ModelPart {
  const label = `representation.parts[${index}]`;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(
    raw,
    ['id', 'mesh', 'visible', 'mode', 'replaces', 'offset', 'rotation', 'scale', 'color', 'opacity', 'roughness', 'metalness'],
    label,
  );
  const mesh = validModelLocator(raw.mesh, `${label}.mesh`);
  const out: ModelPart = { mesh };
  if (raw.mode !== undefined) {
    if (raw.mode !== 'overlay' && raw.mode !== 'replace') throw Error(`Invalid ${label}.mode`);
    out.mode = raw.mode;
  }
  if (out.mode === 'replace') {
    const targets = raw.replaces;
    if (!Array.isArray(targets) || !targets.length || targets.length > MAX_REPLACEMENT_TARGETS ||
        targets.some((key) => typeof key !== 'string' || (!MESH_KEY.test(key) && !(hasRegionSet && PART_ID.test(key)))) ||
        new Set(targets).size !== targets.length) {
      throw Error(`Invalid ${label}.replaces: select unique base meshes or defined regions`);
    }
    out.replaces = [...targets];
  } else if (raw.replaces !== undefined) {
    throw Error(`Invalid ${label}.replaces: only replacement parts have targets`);
  }
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || !PART_ID.test(raw.id)) throw Error(`Invalid ${label}.id`);
    out.id = raw.id;
  }
  if (raw.visible !== undefined) {
    if (typeof raw.visible !== 'boolean') throw Error(`Invalid ${label}.visible`);
    out.visible = raw.visible;
  }
  const offset = offsetValue(raw.offset, `${label}.offset`);
  if (offset) out.offset = offset;
  const rotation = rotationValue(raw.rotation, `${label}.rotation`);
  if (rotation) out.rotation = rotation;
  const scale = numberIn(raw.scale, `${label}.scale`, 0.001, MAX_SCALE);
  if (scale !== undefined) out.scale = scale;
  if (raw.color !== undefined) {
    if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) throw Error(`Invalid ${label}.color`);
    out.color = raw.color;
  }
  const opacity = numberIn(raw.opacity, `${label}.opacity`, 0, 1);
  if (opacity !== undefined) out.opacity = opacity;
  const roughness = numberIn(raw.roughness, `${label}.roughness`, 0, 1);
  if (roughness !== undefined) out.roughness = roughness;
  const metalness = numberIn(raw.metalness, `${label}.metalness`, 0, 1);
  if (metalness !== undefined) out.metalness = metalness;
  return out;
}

/** Validate authored region data separately from the representation that selects it. */
export function validateModelRegionSet(raw: unknown, label = 'model regions'): ModelRegionSet {
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['base', 'regions'], label);
  const base = validModelLocator(raw.base, `${label}.base`);
  if (!Array.isArray(raw.regions) || raw.regions.length > MAX_REGIONS) throw Error(`Invalid ${label}.regions`);
  const ids = new Set<string>();
  const regions = raw.regions.map((region, index) => {
    const field = `${label}.regions[${index}]`;
    if (!plainRecord(region)) throw Error(`Invalid ${field}`);
    checkKeys(region, ['id', 'mesh', 'triangles'], field);
    const { id, mesh, triangles } = region;
    if (typeof id !== 'string' || !PART_ID.test(id) || ids.has(id)) throw Error(`Invalid ${field}.id`);
    if (typeof mesh !== 'string' || !MESH_KEY.test(mesh)) throw Error(`Invalid ${field}.mesh`);
    if (typeof triangles !== 'string') throw Error(`Invalid ${field}.triangles`);
    triangleRanges(triangles, 0x100000000);
    ids.add(id);
    return { id, mesh, triangles };
  });
  return { base, regions };
}

/** Structural validation shared by entities, prefabs and RPG definitions. */
export function validateModelRepresentation(
  raw: unknown,
  label = 'representation',
): ModelRepresentation | null {
  if (raw === null) return null;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(
    raw,
    ['base', 'parts', 'offset', 'rotation', 'scale', 'regionSet', 'rigCalibration', 'animationProfile'],
    label,
  );
  const out: ModelRepresentation = {};
  if (raw.base !== undefined) out.base = validModelLocator(raw.base, `${label}.base`);
  if (raw.regionSet !== undefined) out.regionSet = validModelLocator(raw.regionSet, `${label}.regionSet`);
  if (raw.rigCalibration !== undefined) {
    out.rigCalibration = validModelLocator(raw.rigCalibration, `${label}.rigCalibration`);
  }
  if (raw.animationProfile !== undefined) {
    out.animationProfile = validModelLocator(raw.animationProfile, `${label}.animationProfile`);
  }
  if (raw.parts !== undefined) {
    if (!Array.isArray(raw.parts) || raw.parts.length > MAX_PARTS) {
      throw Error(`Invalid ${label}.parts`);
    }
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const parts = raw.parts.map((part, index) => {
      const value = validatePart(part, index, !!out.regionSet);
      const key = value.id ?? value.mesh;
      if (seenKeys.has(key)) {
        throw Error(
          value.id && seenIds.has(value.id)
            ? `Duplicate ${label}.parts id "${value.id}"`
            : `Duplicate ${label}.parts key "${key}"`,
        );
      }
      seenKeys.add(key);
      if (value.id) seenIds.add(value.id);
      return value;
    });
    if (parts.length) out.parts = parts;
  }
  const offset = offsetValue(raw.offset, `${label}.offset`);
  if (offset) out.offset = offset;
  const rotation = rotationValue(raw.rotation, `${label}.rotation`);
  if (rotation) out.rotation = rotation;
  const scale = numberIn(raw.scale, `${label}.scale`, 0.001, MAX_SCALE);
  if (scale !== undefined) out.scale = scale;
  if (out.base === undefined) {
    throw Error(`Invalid ${label}: base model is required`);
  }
  return out;
}

/** Resolve the effective authored representation from simple mesh-only or composite fields. */
export function resolveEntityRepresentation(
  entity: EntityRepresentationSource,
): ModelRepresentation | undefined {
  if (entity.representation === null) return undefined;
  const base = entity.representation?.base ?? entity.mesh;
  if (!base) return undefined;
  if (entity.representation) {
    return {
      base,
      ...(entity.representation.regionSet ? { regionSet: entity.representation.regionSet } : {}),
      ...(entity.representation.rigCalibration
        ? { rigCalibration: entity.representation.rigCalibration }
        : {}),
      ...(entity.representation.animationProfile
        ? { animationProfile: entity.representation.animationProfile }
        : {}),
      ...(entity.representation.parts?.length ? { parts: entity.representation.parts } : {}),
      ...(entity.representation.offset ? { offset: entity.representation.offset } : {}),
      ...(entity.representation.rotation ? { rotation: entity.representation.rotation } : {}),
      ...(entity.representation.scale !== undefined ? { scale: entity.representation.scale } : {}),
    };
  }
  return { base };
}

export function representationKey(representation: ModelRepresentation | undefined | null): string {
  return JSON.stringify(representation ?? null);
}

export function offsetVector(value: RepresentationOffset | undefined): [number, number, number] {
  return [value?.x ?? 0, value?.y ?? 0, value?.z ?? 0];
}

export function rotationRadians(value: RepresentationRotation | undefined): [number, number, number] {
  const deg = Math.PI / 180;
  return [(value?.x ?? 0) * deg, (value?.y ?? 0) * deg, (value?.z ?? 0) * deg];
}
