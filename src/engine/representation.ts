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
  offset?: RepresentationOffset;
  rotation?: RepresentationRotation;
  scale?: number;
  /** Material colour tint (#rrggbb). */
  color?: string;
  opacity?: number;
  roughness?: number;
  metalness?: number;
}

/**
 * Authored visual representation independent of entity transforms, collision,
 * control or runtime animation state. A null entity representation explicitly
 * clears an inherited representation.
 */
export interface ModelRepresentation {
  base?: string;
  parts?: ModelPart[];
  offset?: RepresentationOffset;
  rotation?: RepresentationRotation;
  scale?: number;
}

export interface EntityRepresentationSource {
  mesh?: string;
  representation?: ModelRepresentation | null;
}

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_PARTS = 32;
const MAX_OFFSET = 1024;
const MAX_SCALE = 1000;
/** Upper bound for a serialized representation carried by replication packets. */
export const MAX_REPRESENTATION_BYTES = 8192;
const LOCATOR = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::|:\/\/)?[A-Za-z0-9_\/.-]*$/;
const PART_ID = /^[A-Za-z0-9_-]{1,64}$/;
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
    typeof value !== 'string' ||
    !value ||
    value.length > 512 ||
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

function validatePart(raw: unknown, index: number): ModelPart {
  const label = `representation.parts[${index}]`;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(
    raw,
    ['id', 'mesh', 'visible', 'offset', 'rotation', 'scale', 'color', 'opacity', 'roughness', 'metalness'],
    label,
  );
  const mesh = validModelLocator(raw.mesh, `${label}.mesh`);
  const out: ModelPart = { mesh };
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

/** Structural validation shared by entities, prefabs and RPG definitions. */
export function validateModelRepresentation(
  raw: unknown,
  label = 'representation',
): ModelRepresentation | null {
  if (raw === null) return null;
  if (!plainRecord(raw)) throw Error(`Invalid ${label}`);
  checkKeys(raw, ['base', 'parts', 'offset', 'rotation', 'scale'], label);
  const out: ModelRepresentation = {};
  if (raw.base !== undefined) out.base = validModelLocator(raw.base, `${label}.base`);
  if (raw.parts !== undefined) {
    if (!Array.isArray(raw.parts) || raw.parts.length > MAX_PARTS) {
      throw Error(`Invalid ${label}.parts`);
    }
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const parts = raw.parts.map((part, index) => {
      const value = validatePart(part, index);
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
  if (JSON.stringify(out).length > MAX_REPRESENTATION_BYTES) {
    throw Error(`Invalid ${label}: exceeds maximum serialized size`);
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
