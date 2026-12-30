import { parse, stringify } from 'yaml';
import { parseModel } from '../vendor/yam';
import {
  readMaterials,
  type Region,
  type Surface,
} from '../engine/materials';
import {
  validateModelRepresentation,
  validateModelRegionSet,
  type ModelRepresentation,
} from '../engine/representation';
import {
  parseRigCalibrationPayload,
  type RigCalibration,
} from '../engine/animation/calibration';
import {
  animationProfileBankReferences,
  parseAnimationProfilePayload,
  type AnimationProfile,
} from '../engine/animation/profile';
import { extractUiDocumentDependencies } from '../ui/declarative/compiler';
import {
  parseAiDefinitions,
  type AiDefinitions,
} from '../engine/ai/definitions';
import { parseCatalog, type Catalog, type Definition } from '../engine/gameplay/catalog';
import type { Prefab } from '../engine/scene';
import { validatePrefab } from './project';
import { parseLibrary, type GameLibrary } from '../engine/gameplay/library';
import { reference, resolveResourceId, type Kind, type Ref, type ResourceId } from './catalog';

export type RequiredResource = {
  id: ResourceId;
  kind: Kind;
  field: string;
  pin?: Ref;
  regionBase?: ResourceId;
  targets?: string[];
};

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

export function parseModelRegionsPayload(source: string, id: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw Error(`${id}: ${(error as Error).message}`);
  }
  return validateModelRegionSet(raw, id);
}

export function parseRigCalibrationResourcePayload(
  source: string,
  id: string,
): RigCalibration {
  return parseRigCalibrationPayload(source, id);
}

export function parseAnimationProfileResourcePayload(
  source: string,
  id: string,
): AnimationProfile {
  return parseAnimationProfilePayload(source, id);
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

function appearanceReferences(
  out: RequiredResource[],
  source: { representation?: ModelRepresentation | null; representationRef?: Ref },
  field: string,
) {
  if (source.representationRef !== undefined) {
    const pin = reference(source.representationRef);
    out.push({ id: pin.id, kind: 'representation', field: `${field}Ref`, pin });
  }
  const value = source.representation;
  if (!value) return;
  for (const ref of representationModelReferences(value, field)) {
    out.push({ ...ref, kind: 'model' });
  }
  if (value.regionSet) {
    out.push({
      id: resolveResourceId(value.regionSet),
      kind: 'model-regions',
      field: `${field}.regionSet`,
      regionBase: resolveResourceId(value.base!),
      targets: (value.parts ?? []).flatMap(part => part.replaces ?? []).filter(id => !id.startsWith('mesh:')),
    });
  }
  if (value.rigCalibration) {
    out.push({
      id: resolveResourceId(value.rigCalibration),
      kind: 'rig-calibration',
      field: `${field}.rigCalibration`,
    });
  }
  if (value.animationProfile) {
    out.push({
      id: resolveResourceId(value.animationProfile),
      kind: 'animation-profile',
      field: `${field}.animationProfile`,
    });
  }
}

export function prefabResourceReferences(prefab: Prefab): RequiredResource[] {
  const out: RequiredResource[] = [];
  for (const [index, node] of prefab.nodes.entries()) {
    const label = `nodes[${index}]`;
    pushReference(out, node.mesh, 'model', `${label}.mesh`);
    appearanceReferences(out, node, `${label}.representation`);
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
  appearanceReferences(out, definition, `${label}.representation`);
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

function libraryReferences(library: GameLibrary, id: string): RequiredResource[] {
  const refs = rpgResourceReferences(parseRpgPayload(library.rpg, id));
  for (const prefab of Object.values(library.prefabs ?? {})) {
    validatePrefab(prefab);
    refs.push(...prefabResourceReferences(prefab));
  }
  for (const surface of library.materials?.surfaces ?? []) refs.push(...materialTextureReferences(surface));
  if (library.ai) refs.push(...aiResourceReferences(library.ai));
  // Definitions provided by this library are not external dependencies.
  return refs.filter(ref => {
    switch (ref.kind) {
      case 'script': return !Object.hasOwn(library.scripts ?? {}, ref.id);
      case 'prefab': return !Object.hasOwn(library.prefabs ?? {}, ref.id);
      case 'model': return !Object.hasOwn(library.assets ?? {}, ref.id);
      case 'texture': return !Object.hasOwn(library.materials?.images ?? {}, ref.id);
      case 'material': return !library.materials?.surfaces?.some(surface => surface.id === ref.id);
      default: return true;
    }
  });
}

export function parseUiResourcePayload(raw: string, id = 'ui') {
  const info = extractUiDocumentDependencies(raw, id);
  if (!info.hasPanel) {
    // Component-only libraries are valid ui resources (imported by other ui documents).
    return info;
  }
  return info;
}

/** Derive exact dependency IDs from an authored payload without executing it. */
export function payloadRequiredReferences(
  kind: Kind,
  id: string,
  bytes: Uint8Array<ArrayBuffer>,
): RequiredResource[] {
  let required: RequiredResource[] = [];
  switch (kind) {
    case 'library':
      required = libraryReferences(parseLibrary(text(bytes, id)), id);
      break;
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
      appearanceReferences(required, { representation }, 'representation');
      if (required.filter(ref => ref.kind === 'model').length !== 1 + (representation.parts?.length ?? 0))
        throw Error(`${id}: representation models must be resource IDs`);
      break;
    }
    case 'model-regions': {
      const regions = parseModelRegionsPayload(text(bytes, id), id);
      required.push({ id: resolveResourceId(regions.base), kind: 'model', field: 'model-regions.base' });
      break;
    }
    case 'rig-calibration': {
      parseRigCalibrationResourcePayload(text(bytes, id), id);
      break;
    }
    case 'animation-profile': {
      const profile = parseAnimationProfileResourcePayload(text(bytes, id), id);
      for (const bank of animationProfileBankReferences(profile)) {
        required.push({ id: resolveResourceId(bank), kind: 'model', field: 'animation-profile.bank' });
      }
      break;
    }
    case 'ui': {
      const ui = parseUiResourcePayload(text(bytes, id), id);
      for (const tex of ui.textures) {
        required.push({ id: resolveResourceId(tex), kind: 'texture', field: 'ui.image' });
      }
      for (const imp of ui.imports) {
        required.push({ id: resolveResourceId(imp), kind: 'ui', field: 'ui.import' });
      }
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
    const existing = seen.get(ref.id);
    if (!existing) {
      seen.set(ref.id, ref);
    } else if (existing.kind !== ref.kind) {
      throw Error(`Resource ${ref.id} is required as both ${existing.kind} and ${ref.kind}`);
    } else if (existing.regionBase !== ref.regionBase) {
      throw Error(`Region set ${ref.id} is used with different base models`);
    } else if (ref.pin) {
      const prior = existing.pin;
      if (prior && (prior.revision !== ref.pin.revision ||
          (prior.sha256 && ref.pin.sha256 && prior.sha256 !== ref.pin.sha256)))
        throw Error(`Conflicting exact revisions for ${ref.id}`);
      if (!prior?.sha256) seen.set(ref.id, ref);
    } else if (ref.targets?.length) {
      seen.set(ref.id, { ...existing, targets: [...new Set([...(existing.targets ?? []), ...ref.targets])] });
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
