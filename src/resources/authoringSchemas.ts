import { parse, stringify } from 'yaml';
import { parseModel } from '../vendor/yam';
import {
  readMaterials,
  type Region,
  type Surface,
} from '../engine/materials';
import {
  validateModelRepresentation,
  type ModelRepresentation,
} from '../engine/representation';
import {
  parseAiDefinitions,
  type AiDefinitions,
} from '../engine/ai/definitions';
import { parseCatalog, type Catalog, type Definition } from '../engine/gameplay/catalog';
import type { Prefab } from '../engine/scene';
import { validatePrefab } from './project';
import { resolveResourceId, type Kind, type ResourceId } from './catalog';

export type RequiredResource = { id: ResourceId; kind: Kind; field: string };

const NAMESPACE = /^[a-z][a-z0-9.-]*:/i;

function namespaceResource(value: unknown, label: string): ResourceId | undefined {
  if (typeof value !== 'string' || !value.trim() || !NAMESPACE.test(value.trim())) return undefined;
  try {
    return resolveResourceId(value.trim());
  } catch (error) {
    throw Error(`Invalid resource reference in ${label}: ${(error as Error).message}`);
  }
}

function pushReference(
  out: RequiredResource[],
  value: unknown,
  kind: Kind,
  field: string,
) {
  const id = namespaceResource(value, field);
  if (id) out.push({ id, kind, field });
}

function text(bytes: Uint8Array<ArrayBuffer>, id: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw Error(`${id} is not valid UTF-8 text`);
  }
}

export function parseMaterialPayload(source: string, id: string): Surface {
  const values = readMaterials(source);
  if (values.length !== 1) throw Error(`${id}: expected exactly one material per descriptor`);
  return { ...values[0]!, id };
}

export function parseRepresentationPayload(
  source: string,
  id: string,
): ModelRepresentation {
  let raw: unknown;
  try {
    raw = parse(source, { maxAliasCount: 30 });
  } catch (error) {
    throw Error(`${id}: ${(error as Error).message}`);
  }
  const value = validateModelRepresentation(raw, id);
  if (!value) throw Error(`${id}: representation cannot be null`);
  return value;
}

export function parseAiPayload(source: string, id: string): AiDefinitions {
  let raw: unknown;
  try {
    raw = parse(source, { maxAliasCount: 30 });
  } catch (error) {
    throw Error(`${id}: ${(error as Error).message}`);
  }
  return parseAiDefinitions(raw, id);
}

export function parseRpgPayload(source: string, id: string): Catalog {
  try {
    return parseCatalog(source);
  } catch (error) {
    throw Error(`${id}: ${(error as Error).message}`);
  }
}

export function parsePrefabPayload(source: string, id: string): Prefab {
  let raw: unknown;
  try {
    raw = source.trim().startsWith('{')
      ? JSON.parse(source)
      : parse(source, { maxAliasCount: 30 });
  } catch (error) {
    throw Error(`${id}: ${(error as Error).message}`);
  }
  try {
    validatePrefab(raw as Prefab);
  } catch (error) {
    throw Error(`${id}: ${(error as Error).message}`);
  }
  return raw as Prefab;
}

export function representationModelReferences(
  representation: ModelRepresentation | null | undefined,
  field = 'representation',
): { id: ResourceId; field: string }[] {
  if (!representation) return [];
  const out: { id: ResourceId; field: string }[] = [];
  pushRef(out, representation.base, `${field}.base`);
  for (const [index, part] of (representation.parts ?? []).entries()) {
    pushRef(out, part.mesh, `${field}.parts[${index}].mesh`);
  }
  return out;
}

function pushRef(out: { id: ResourceId; field: string }[], value: unknown, field: string) {
  const id = namespaceResource(value, field);
  if (id) out.push({ id, field });
}

export function prefabResourceReferences(prefab: Prefab): RequiredResource[] {
  const out: RequiredResource[] = [];
  for (const [index, node] of prefab.nodes.entries()) {
    const label = `nodes[${index}]`;
    pushReference(out, node.mesh, 'model', `${label}.mesh`);
    for (const ref of representationModelReferences(node.representation, `${label}.representation`)) {
      out.push({ id: ref.id, kind: 'model', field: ref.field });
    }
    if (node.solid?.material) {
      pushReference(out, node.solid.material, 'material', `${label}.solid.material`);
    }
    for (const attachment of node.scripts) {
      pushReference(out, attachment.script, 'script', `${label}.scripts`);
    }
  }
  return out;
}

export function materialTextureReferences(surface: Surface): RequiredResource[] {
  const out: RequiredResource[] = [];
  const visit = (region: Region | undefined, field: string) => {
    if (!region) return;
    for (const key of ['texture', 'normalTexture', 'emissiveTexture', 'heightTexture'] as const) {
      pushReference(out, region[key], 'texture', `${field}.${key}`);
    }
  };
  for (const [face, region] of Object.entries(surface.faces) as [string, Region | undefined][]) {
    visit(region, `faces.${face}`);
  }
  for (const [index, region] of (surface.variants ?? []).entries()) {
    visit(region, `variants[${index}]`);
  }
  return out;
}

export function modelMaterialReferences(asset: ReturnType<typeof parseModel>): RequiredResource[] {
  const out: RequiredResource[] = [];
  for (const [brushId, specification] of asset.brushes) {
    for (const rawToken of String(specification).split('+')) {
      const token = rawToken.trim();
      if (!token) continue;
      const base = token.split('#')[0]!.trim();
      pushReference(out, base, 'material', `brushes.${brushId}`);
    }
  }
  return out;
}

function rpgDefinitionReferences(
  definition: Definition,
  label: string,
): RequiredResource[] {
  const out: RequiredResource[] = [];
  pushReference(out, definition.model, 'model', `${label}.model`);
  pushReference(out, definition.deployPrefab, 'prefab', `${label}.deployPrefab`);
  pushReference(out, definition.script, 'script', `${label}.script`);
  for (const ref of representationModelReferences(definition.representation, `${label}.representation`)) {
    out.push({ id: ref.id, kind: 'model', field: ref.field });
  }
  return out;
}

export function rpgResourceReferences(catalog: Catalog): RequiredResource[] {
  const out: RequiredResource[] = [];
  out.push(...rpgDefinitionReferences(catalog.player, 'player'));
  for (const group of ['items', 'powers', 'effects', 'rarities', 'classes', 'npcs'] as const) {
    for (const [id, definition] of Object.entries(catalog[group] ?? {})) {
      out.push(...rpgDefinitionReferences(definition, `${group}.${id}`));
    }
  }
  return out;
}

function aiReferences(value: unknown, label: string, out: RequiredResource[], depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) aiReferences(item, `${label}[${index}]`, out, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const field = `${label}.${key}`;
    if (key === 'module' && typeof item === 'string' && NAMESPACE.test(item.trim())) {
      pushReference(out, item, 'script', field);
      continue;
    }
    if (key === 'script' && typeof item === 'string' && NAMESPACE.test(item.trim())) {
      pushReference(out, item, 'script', field);
      continue;
    }
    if (typeof item === 'string' && NAMESPACE.test(item.trim())) {
      // AI records normally reference sibling definitions by bare ID. A namespaced
      // string is treated as an explicit reusable script/content dependency.
      pushReference(out, item, 'script', field);
    } else {
      aiReferences(item, field, out, depth + 1);
    }
  }
}

export function aiResourceReferences(ai: AiDefinitions): RequiredResource[] {
  const out: RequiredResource[] = [];
  aiReferences(ai, 'ai', out);
  return out;
}

/** Derive exact dependency IDs from an authored payload without executing it. */
export function payloadRequiredReferences(
  kind: Kind,
  id: string,
  bytes: Uint8Array<ArrayBuffer>,
): RequiredResource[] {
  let required: RequiredResource[] = [];
  switch (kind) {
    case 'prefab': {
      const prefab = parsePrefabPayload(text(bytes, id), id);
      required = prefabResourceReferences(prefab);
      break;
    }
    case 'material': {
      const surface = parseMaterialPayload(text(bytes, id), id);
      required = materialTextureReferences(surface);
      break;
    }
    case 'representation': {
      const representation = parseRepresentationPayload(text(bytes, id), id);
      required = representationModelReferences(representation).map((ref) => ({
        id: ref.id,
        kind: 'model' as Kind,
        field: ref.field,
      }));
      break;
    }
    case 'rpg': {
      required = rpgResourceReferences(parseRpgPayload(text(bytes, id), id));
      break;
    }
    case 'ai': {
      required = aiResourceReferences(parseAiPayload(text(bytes, id), id));
      break;
    }
    case 'model': {
      const source = text(bytes, id);
      let asset;
      try {
        asset = parseModel(source);
      } catch {
        // glTF/GLB external dependencies are derived from headless inspection.
        return [];
      }
      required = modelMaterialReferences(asset);
      break;
    }
    default:
      return [];
  }
  return uniqueRequiredResources(required);
}

export function uniqueRequiredResources(refs: readonly RequiredResource[]): RequiredResource[] {
  const seen = new Map<string, RequiredResource>();
  for (const ref of refs) {
    const key = `${ref.id}:${ref.kind}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, ref);
    } else if (existing.kind !== ref.kind) {
      throw Error(`Resource ${ref.id} is required as both ${existing.kind} and ${ref.kind}`);
    }
  }
  return [...seen.values()];
}

export function serializeMaterial(surface: Surface): string {
  const region = (value: Region) => ({
    texture: value.texture,
    ...(value.atlasCols !== undefined ? { atlasCols: value.atlasCols } : {}),
    ...(value.atlasRows !== undefined ? { atlasRows: value.atlasRows } : {}),
    ...(value.tile !== undefined ? { tile: value.tile } : {}),
    ...(value.activeTile !== undefined ? { activeTile: value.activeTile } : {}),
    ...(value.rect !== undefined ? { rect: value.rect } : {}),
    ...(value.padding !== undefined ? { padding: value.padding } : {}),
    ...(value.spriteFrame !== undefined ? { spriteFrame: value.spriteFrame } : {}),
    ...(value.frameHeight !== undefined ? { frameHeight: value.frameHeight } : {}),
    ...(value.normalTexture !== undefined ? { normalTexture: value.normalTexture } : {}),
    ...(value.emissiveTexture !== undefined ? { emissiveTexture: value.emissiveTexture } : {}),
    ...(value.heightTexture !== undefined ? { heightTexture: value.heightTexture } : {}),
    ...(value.parallax !== undefined ? { parallax: value.parallax } : {}),
  });
  const textures: Record<string, unknown> = {};
  for (const [face, value] of Object.entries(surface.faces)) {
    if (value) textures[face] = region(value);
  }
  return stringify({
    id: surface.id,
    name: surface.name,
    role: surface.role,
    ...(surface.opacity !== undefined ? { opacity: surface.opacity } : {}),
    ...(surface.tint !== undefined ? { tint: surface.tint } : {}),
    ...(surface.roughness !== undefined ? { roughness: surface.roughness } : {}),
    ...(surface.canHostCover !== undefined ? { canHostCover: surface.canHostCover } : {}),
    ...(surface.canContainResource !== undefined
      ? { canContainResource: surface.canContainResource }
      : {}),
    ...(surface.allowedBlocks !== undefined ? { allowedBlocks: surface.allowedBlocks } : {}),
    ...(surface.darkenFactor !== undefined ? { darkenFactor: surface.darkenFactor } : {}),
    ...(surface.feather !== undefined ? { feather: surface.feather } : {}),
    ...(surface.blend !== undefined ? { blend: surface.blend } : {}),
    textures,
    ...(surface.variants !== undefined ? { variants: surface.variants.map(region) } : {}),
  });
}

export function serializeRepresentation(representation: ModelRepresentation): string {
  return JSON.stringify(representation, null, 2);
}

export function serializePrefab(prefab: Prefab): string {
  return JSON.stringify(prefab, null, 2);
}

export function serializeAiDefinitions(ai: AiDefinitions): string {
  return JSON.stringify(ai, null, 2);
}
