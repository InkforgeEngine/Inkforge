import { parse, stringify } from 'yaml';
import type { Asset, Zone } from '../world';
import type { Prefab, Properties, Script } from '../scene';
import { imageKey, type Library, type PaletteMaterial, type Surface } from '../materials';
import { groups, parseCatalog, type Catalog } from './catalog';
import {
  mergeAiDefinitions,
  parseAiDefinitions,
  stripAuthoritativeAiFields,
  type AiDefinitions,
} from '../ai/definitions';

export type DialogueRequirement = {
  key?: string;
  keyState?: 'normal' | 'burned' | 'consumed';
  loreKey?: string;
  actorState?: { section: string; key: string; op?: '==' | '!=' | '>=' | '<=' | '>' | '<'; value?: unknown };
  item?: string;
  itemCount?: number;
  relationship?: { npc: string; min: number };
  predicate?: string;
};

export type DialogueAction = {
  type:
    | 'key'
    | 'lore'
    | 'actor_state'
    | 'event'
    | 'give_item'
    | 'take_item'
    | 'relationship'
    | 'signal'
    | 'callback';
  id: string;
  value?: unknown;
  count?: number;
  state?: string;
};

export type DialogueChoice = {
  id: string;
  text: string;
  next?: string;
  end?: boolean;
  require?: DialogueRequirement;
  actions?: DialogueAction[];
};

export type DialogueNode = {
  speaker?: string;
  line: string;
  choices?: DialogueChoice[];
};

export type ConversationDef = {
  speaker?: string;
  start: string;
  nodes: Record<string, DialogueNode>;
};

export type NarrativeCondition = {
  loreKey?: string;
  key?: string;
  keyState?: 'normal' | 'burned' | 'consumed';
  event?: string;
  actorState?: { section: string; key: string; value?: unknown };
  item?: string;
  itemCount?: number;
};

export type NarrativeObjective = {
  id: string;
  text: string;
  loreKey?: string;
  key?: string;
  event?: string;
  actorState?: { section: string; key: string; value?: unknown };
  item?: string;
  itemCount?: number;
};

export type NarrativeDef = {
  title: string;
  description?: string;
  journal?: boolean;
  repeatable?: boolean;
  showWhen?: NarrativeCondition;
  objectives: NarrativeObjective[];
};

export type EncounterDef = {
  name?: string;
  prefab: string;
  count?: number;
  radius?: number;
  faction?: string;
  hostileTo?: string[];
  repeatable?: boolean;
  cooldown?: number;
  lootTable?: string;
};

export type PackScriptRef = {
  file: string;
  kind?: Script['kind'];
  audience?: Script['audience'];
  defaults?: Properties;
};

export type SharedMaterials = {
  surfaces?: Surface[];
  palette?: PaletteMaterial[];
  images?: Record<string, string>;
};

export type GameLibrary = {
  version: 1;
  id?: string;
  name?: string;
  rpg: string;
  ai?: AiDefinitions;
  scripts?: Record<string, Script>;
  scriptFiles?: Record<string, PackScriptRef>;
  prefabs?: Record<string, Prefab>;
  prefabFiles?: Record<string, string>;
  assets?: Record<string, Asset>;
  materials?: SharedMaterials;
  dialogue?: { conversations: Record<string, ConversationDef> };
  narrative?: { entries: Record<string, NarrativeDef> };
  encounters?: Record<string, EncounterDef>;
  factions?: Record<string, string[]>;
};

export type DialogueView = {
  conversationId: string;
  nodeId: string;
  speaker: string;
  line: string;
  choices: { id: string; text: string; enabled: boolean }[];
};

export type JournalView = {
  id: string;
  title: string;
  description?: string;
  state: 'active' | 'complete' | 'hidden';
  objectives: { id: string; text: string; done: boolean }[];
}[];

const LIBRARY_BYTES = 16 * 1024 * 1024;
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function badKey(key: string) {
  return BAD_KEYS.has(key) || key.includes('\0');
}

function plain(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid ' + label);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (badKey(key)) throw Error('Invalid library key ' + key);
    out[key] = (value as Record<string, unknown>)[key];
  }
  return out;
}

function optionalRecord(value: unknown, label: string) {
  if (value === undefined) return undefined;
  return plain(value, label);
}

/** Parse a library document from either JSON or YAML. Does not resolve resource ids. */
export function parseLibrary(raw: string): GameLibrary {
  if (typeof raw !== 'string' || !raw.trim()) throw Error('Expected a library document');
  if (raw.length > LIBRARY_BYTES) throw Error('Library document exceeds 16 MiB');
  const trimmed = raw.trim();
  const parsed = (
    trimmed.startsWith('{') ? JSON.parse(raw) : parse(raw, { maxAliasCount: 50, uniqueKeys: true })
  ) as unknown;
  const doc = plain(parsed, 'library');
  if (doc.version !== 1) throw Error('Unsupported library version');
  const rpgRaw =
    typeof doc.rpg === 'string'
      ? doc.rpg
      : doc.rpg && typeof doc.rpg === 'object' && !Array.isArray(doc.rpg)
        ? stringify(doc.rpg)
        : '';
  if (rpgRaw.length > 8 * 1024 * 1024) throw Error('Library rpg exceeds 8 MiB');
  const lib: GameLibrary = { version: 1, rpg: rpgRaw || '{}' };
  if (doc.ai !== undefined) lib.ai = parseAiDefinitions(doc.ai, 'ai');
  if (typeof doc.id === 'string' && doc.id.trim()) lib.id = doc.id.trim();
  if (typeof doc.name === 'string' && doc.name.trim()) lib.name = doc.name.trim();
  if (doc.scripts !== undefined)
    lib.scripts = optionalRecord(doc.scripts, 'scripts') as GameLibrary['scripts'];
  if (doc.scriptFiles !== undefined)
    lib.scriptFiles = optionalRecord(doc.scriptFiles, 'scriptFiles') as GameLibrary['scriptFiles'];
  if (doc.prefabs !== undefined)
    lib.prefabs = optionalRecord(doc.prefabs, 'prefabs') as GameLibrary['prefabs'];
  if (doc.prefabFiles !== undefined)
    lib.prefabFiles = optionalRecord(doc.prefabFiles, 'prefabFiles') as GameLibrary['prefabFiles'];
  if (doc.assets !== undefined)
    lib.assets = optionalRecord(doc.assets, 'assets') as GameLibrary['assets'];
  if (doc.materials !== undefined) {
    const rawMat = plain(doc.materials, 'materials');
    const materials: SharedMaterials = {};
    if (rawMat.surfaces !== undefined) {
      if (!Array.isArray(rawMat.surfaces)) throw Error('Invalid materials.surfaces');
      materials.surfaces = structuredClone(rawMat.surfaces) as Surface[];
    }
    if (rawMat.palette !== undefined) {
      if (!Array.isArray(rawMat.palette)) throw Error('Invalid materials.palette');
      materials.palette = structuredClone(rawMat.palette) as PaletteMaterial[];
    }
    if (rawMat.images !== undefined) {
      materials.images = optionalRecord(rawMat.images, 'materials.images') as Record<string, string>;
    }
    lib.materials = materials;
  }
  if (doc.dialogue !== undefined) {
    const dialogue = plain(doc.dialogue, 'dialogue');
    lib.dialogue = {
      conversations: (optionalRecord(dialogue.conversations, 'conversations') ??
        Object.create(null)) as Record<string, ConversationDef>,
    };
  }
  if (doc.narrative !== undefined) {
    const narrative = plain(doc.narrative, 'narrative');
    lib.narrative = {
      entries: (optionalRecord(narrative.entries, 'entries') ?? Object.create(null)) as Record<
        string,
        NarrativeDef
      >,
    };
  }
  if (doc.encounters !== undefined) {
    lib.encounters = optionalRecord(doc.encounters, 'encounters') as GameLibrary['encounters'];
  }
  if (doc.factions !== undefined) {
    const rawFactions = plain(doc.factions, 'factions');
    const factions: Record<string, string[]> = {};
    for (const [faction, list] of Object.entries(rawFactions)) {
      if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) {
        throw Error('Invalid faction hostility list for ' + faction);
      }
      factions[faction] = [...list];
    }
    lib.factions = factions;
  }
  return lib;
}

/**
 * Resolve `scriptFiles` and `prefabFiles` inside a pack-backed library using a caller-supplied
 * safe file reader (relative to the pack directory or URL base).
 */
export async function resolvePackLibrary(
  lib: GameLibrary,
  readText: (relPath: string) => Promise<string>,
): Promise<GameLibrary> {
  const next: GameLibrary = {
    version: 1,
    ...(lib.id ? { id: lib.id } : {}),
    ...(lib.name ? { name: lib.name } : {}),
    rpg: lib.rpg,
    ...(lib.ai ? { ai: structuredClone(lib.ai) } : {}),
    scripts: copyRecord(lib.scripts),
    prefabs: copyRecord(lib.prefabs),
    assets: copyRecord(lib.assets),
    ...(lib.materials ? { materials: structuredClone(lib.materials) } : {}),
    ...(lib.dialogue ? { dialogue: { conversations: copyRecord(lib.dialogue.conversations) } } : {}),
    ...(lib.narrative ? { narrative: { entries: copyRecord(lib.narrative.entries) } } : {}),
    ...(lib.encounters ? { encounters: copyRecord(lib.encounters) } : {}),
    ...(lib.factions ? { factions: copyRecord(lib.factions) } : {}),
  };
  for (const [id, spec] of Object.entries(lib.scriptFiles ?? {})) {
    const source = (await readText(spec.file)).replaceAll('\r\n', '\n');
    next.scripts![id] = {
      source,
      defaults: spec.defaults ? structuredClone(spec.defaults) : {},
      kind: spec.kind ?? 'behaviour',
      audience: spec.audience ?? 'server',
    };
  }
  for (const [id, file] of Object.entries(lib.prefabFiles ?? {})) {
    const raw = await readText(file);
    const trimmed = raw.trim();
    const prefab = (
      trimmed.startsWith('{') ? JSON.parse(raw) : parse(raw, { maxAliasCount: 30 })
    ) as Prefab;
    next.prefabs![id] = prefab;
  }
  return next;
}

function overlayCatalog(base: Catalog, over: Catalog): Catalog {
  const next = {
    player: { ...base.player, ...over.player },
  } as Catalog;
  for (const group of groups) next[group] = { ...base[group], ...over[group] };
  return next;
}

function catalogYaml(data: Catalog) {
  const body: Record<string, unknown> = { player: data.player };
  for (const group of groups) body[group] = data[group];
  return stringify(body);
}

function mergeRpg(current: string | undefined, incoming: string | undefined) {
  if (!incoming?.trim()) return current;
  const parsed = parseCatalog(incoming);
  if (!current?.trim()) return catalogYaml(parsed);
  const base = parseCatalog(current);
  return catalogYaml(overlayCatalog(base, parsed));
}

// A bare export name can have only one meaning. Disjoint exports and identical
// definitions can coexist across pinned versions of the same library.
export function libraryRevisionGuard() {
  const exports = new Map<string, string>();
  return (id: string, lib: GameLibrary) => {
    const record = (group: string, entries: object | undefined) => {
      for (const [name, value] of Object.entries(entries ?? {})) {
        const key = JSON.stringify([id, group, name]);
        const serialized = JSON.stringify(value);
        if (exports.has(key) && exports.get(key) !== serialized)
          throw Error('Ambiguous ' + group + ' export ' + name + ' across revisions of ' + id);
        exports.set(key, serialized);
      }
    };
    for (const group of ['scripts', 'assets', 'prefabs', 'encounters', 'factions'] as const)
      record(group, lib[group]);
    record('dialogue', lib.dialogue?.conversations);
    record('narrative', lib.narrative?.entries);
    record('images', lib.materials?.images);
    for (const item of lib.materials?.surfaces ?? []) record('surface', { [item.id]: item });
    for (const item of lib.materials?.palette ?? []) record('palette', { [item.id]: item });
    if (lib.rpg.trim()) {
      const catalog = parseCatalog(lib.rpg);
      for (const group of groups) record(group, catalog[group]);
      record('player', catalog.player);
    }
    for (const [group, defs] of Object.entries(lib.ai ?? {}))
      record('ai.' + group, { definitions: defs });
  };
}

function copyRecord<T>(value: Record<string, T> | undefined): Record<string, T> {
  return value ? structuredClone(value) : {};
}

/**
 * Runtime merge. Local zone definitions win by id. Does not mutate the authored zone
 * or its libraryRefs. Missing refs are ignored — this function does not resolve them.
 */
export function applyLibraries(zone: Zone, libraries: GameLibrary[]): Zone {
  const list = (libraries ?? []).filter((lib) => lib && lib.version === 1);
  const scripts: Record<string, Script> = {};
  const prefabs: Record<string, Prefab> = {};
  const assets: Record<string, Asset> = {};
  const conversations: Record<string, ConversationDef> = {};
  const entries: Record<string, NarrativeDef> = {};
  const encounters: Record<string, EncounterDef> = {};
  const factions: Record<string, string[]> = {};
  const sharedSurfaces: Surface[] = [];
  const sharedImages: Record<string, string> = {};
  const sharedPalette: PaletteMaterial[] = [];
  let hasSharedMaterials = false;
  let rpg: string | undefined;
  let ai: AiDefinitions | undefined;
  for (const lib of list) {
    Object.assign(scripts, copyRecord(lib.scripts));
    Object.assign(prefabs, copyRecord(lib.prefabs));
    Object.assign(assets, copyRecord(lib.assets));
    if (lib.materials) {
      hasSharedMaterials = true;
      for (const sf of lib.materials.surfaces ?? []) {
        const idx = sharedSurfaces.findIndex((x) => x.id === sf.id);
        if (idx >= 0) sharedSurfaces[idx] = structuredClone(sf);
        else sharedSurfaces.push(structuredClone(sf));
      }
      if (lib.materials.images) Object.assign(sharedImages, lib.materials.images);
      for (const pm of lib.materials.palette ?? []) {
        const idx = sharedPalette.findIndex((x) => x.id === pm.id);
        if (idx >= 0) sharedPalette[idx] = structuredClone(pm);
        else sharedPalette.push(structuredClone(pm));
      }
    }
    Object.assign(conversations, copyRecord(lib.dialogue?.conversations));
    Object.assign(entries, copyRecord(lib.narrative?.entries));
    Object.assign(encounters, copyRecord(lib.encounters));
    for (const [k, v] of Object.entries(lib.factions ?? {})) {
      factions[k] = [...new Set([...(factions[k] ?? []), ...v])];
    }
    rpg = mergeRpg(rpg, lib.rpg);
    ai = mergeAiDefinitions(ai, lib.ai);
  }
  const localScripts = copyRecord(zone.scripts);
  const localPrefabs = copyRecord(zone.prefabs);
  const localAssets = copyRecord(zone.assets);
  for (const [k, v] of Object.entries(zone.factions ?? {})) {
    factions[k] = [...new Set([...(factions[k] ?? []), ...v])];
  }
  rpg = mergeRpg(rpg, zone.rpg);
  ai = mergeAiDefinitions(ai, zone.ai);
  let mergedLibrary = zone.library;
  if (hasSharedMaterials) {
    // Keep zone-local surfaces first at indices 0..N-1 so terrain cell buffers never shift.
    const localIds = new Set(zone.library.surfaces.map((s) => s.id));
    const surfaces = [
      ...zone.library.surfaces,
      ...sharedSurfaces.filter((s) => !localIds.has(s.id)),
    ];
    const images = { ...sharedImages, ...zone.library.images };
    const paletteMap = new Map<string, PaletteMaterial>();
    for (const pm of sharedPalette) paletteMap.set(pm.id, pm);
    for (const pm of zone.library.palette ?? []) paletteMap.set(pm.id, pm);
    const palette = paletteMap.size > 0 ? [...paletteMap.values()] : undefined;
    mergedLibrary = {
      surfaces,
      images,
      ...(palette ? { palette } : {}),
    };
  }
  const next: Zone = {
    ...zone,
    libraryRefs: zone.libraryRefs ? [...zone.libraryRefs] : zone.libraryRefs,
    entities: zone.entities.slice(),
    scripts: { ...scripts, ...localScripts },
    prefabs: { ...prefabs, ...localPrefabs },
    assets: { ...assets, ...localAssets },
    library: mergedLibrary,
    rpg,
    ...(ai ? { ai } : {}),
  };
  if (Object.keys(conversations).length || zone.dialogue) {
    next.dialogue = {
      conversations: { ...conversations, ...copyRecord(zone.dialogue?.conversations) },
    };
  }
  if (Object.keys(entries).length || zone.narrative) {
    next.narrative = { entries: { ...entries, ...copyRecord(zone.narrative?.entries) } };
  }
  if (Object.keys(encounters).length || zone.encounters) {
    next.encounters = { ...encounters, ...copyRecord(zone.encounters) };
  }
  if (Object.keys(factions).length || zone.factions) {
    next.factions = factions;
  }
  return next;
}

/** Drop server-only script source before a library is offered to clients. */
export function clientLibrary(lib: GameLibrary): GameLibrary {
  const scripts: Record<string, Script> = {};
  for (const [id, script] of Object.entries(lib.scripts ?? {})) {
    if (script.audience === 'server') continue;
    scripts[id] = script;
  }
  const prefabs: Record<string, Prefab> = {};
  for (const [id, prefab] of Object.entries(lib.prefabs ?? {})) {
    prefabs[id] = {
      ...prefab,
      nodes: prefab.nodes.map((node) =>
        stripAuthoritativeAiFields({
          ...node,
          scripts: node.scripts.filter((attachment) => Object.hasOwn(scripts, attachment.script)),
        }),
      ),
    };
  }
  const out: GameLibrary = {
    version: 1,
    ...(lib.id ? { id: lib.id } : {}),
    ...(lib.name ? { name: lib.name } : {}),
    rpg: lib.rpg,
    scripts,
    prefabs,
    assets: copyRecord(lib.assets),
    ...(lib.materials ? { materials: structuredClone(lib.materials) } : {}),
  };
  if (lib.dialogue) out.dialogue = { conversations: copyRecord(lib.dialogue.conversations) };
  if (lib.narrative) out.narrative = { entries: copyRecord(lib.narrative.entries) };
  if (lib.encounters) out.encounters = copyRecord(lib.encounters);
  if (lib.factions) out.factions = copyRecord(lib.factions);
  return out;
}

export function libraryJson(lib: GameLibrary) {
  return JSON.stringify(clientLibrary(lib));
}

export function libraryResourceText(lib: GameLibrary) {
  return JSON.stringify(lib, null, 2);
}

type Readable = {
  describe(id: `${string}:${string}`): unknown;
  read(id: `${string}:${string}`): Promise<Blob>;
};

/** Resolve library refs. A missing or unreadable ref is logged and skipped. */
export async function loadLibraryRefs(
  resolvers: readonly Readable[],
  refs: readonly string[] | undefined,
  log: (message: string) => void,
): Promise<GameLibrary[]> {
  const out: GameLibrary[] = [];
  for (const id of refs ?? []) {
    if (typeof id !== 'string' || !id || !id.includes(':')) {
      log('Library ref missing or invalid: ' + id);
      continue;
    }
    const rid = id as `${string}:${string}`;
    let blob: Blob | undefined;
    let last = 'not mounted';
    for (const resolver of resolvers) {
      try {
        resolver.describe(rid);
        blob = await resolver.read(rid);
        break;
      } catch (err) {
        last = (err as Error).message;
      }
    }
    if (!blob) {
      log('Library ' + id + ' unavailable: ' + last);
      continue;
    }
    try {
      out.push(parseLibrary(await blob.text()));
    } catch (err) {
      log('Library ' + id + ' invalid: ' + (err as Error).message);
    }
  }
  return out;
}

const LIBRARY_SLOT = Symbol('inkforge.libraries');
const RESOURCE_SLOT = Symbol('inkforge.resourceLibraries');
type ZoneWithLibrarySlots = Zone & {
  [LIBRARY_SLOT]?: GameLibrary[];
  [RESOURCE_SLOT]?: GameLibrary[];
};
function setLibrarySlot(zone: Zone, slot: symbol, libraries: GameLibrary[] | undefined) {
  if (libraries?.length) {
    Object.defineProperty(zone, slot, {
      value: libraries,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  } else {
    delete (zone as ZoneWithLibrarySlots)[slot as typeof LIBRARY_SLOT];
  }
}
const prepared = new WeakMap<Zone, GameLibrary[]>();
const resourcePrepared = new WeakMap<Zone, GameLibrary[]>();
const effectiveCache = new WeakMap<
  Zone,
  {
    libs: GameLibrary[] | undefined;
    resourceLibs: GameLibrary[] | undefined;
    library: Zone['library'];
    assets: Zone['assets'];
    scripts: Zone['scripts'];
    prefabs: Zone['prefabs'];
    rpg: Zone['rpg'];
    ai: Zone['ai'];
    result: Zone;
  }
>();

export function rememberLibraries(zone: Zone, libraries: GameLibrary[]) {
  effectiveCache.delete(zone);
  if (libraries.length) prepared.set(zone, libraries);
  else prepared.delete(zone);
  setLibrarySlot(zone, LIBRARY_SLOT, libraries);
}

export function librariesFor(zone: Zone) {
  return prepared.get(zone) ?? (zone as ZoneWithLibrarySlots)[LIBRARY_SLOT];
}

/**
 * Runtime-only resource definitions hydrated from gateway references. These are
 * never serialized into the authored zone and remain separate from deliberate
 * attached library resources.
 */
export function rememberResourceLibraries(zone: Zone, libraries: GameLibrary[]) {
  effectiveCache.delete(zone);
  if (libraries.length) resourcePrepared.set(zone, libraries);
  else resourcePrepared.delete(zone);
  setLibrarySlot(zone, RESOURCE_SLOT, libraries);
}

export function resourceLibrariesFor(zone: Zone) {
  return resourcePrepared.get(zone) ?? (zone as ZoneWithLibrarySlots)[RESOURCE_SLOT];
}

export function clearResourceLibraries(zone: Zone) {
  effectiveCache.delete(zone);
  resourcePrepared.delete(zone);
  setLibrarySlot(zone, RESOURCE_SLOT, undefined);
}

function surfaceImageKeys(surface: Surface): string[] {
  const keys: string[] = [];
  for (const region of [...Object.values(surface.faces), ...(surface.variants ?? [])]) {
    if (!region) continue;
    for (const texture of [
      region.texture,
      region.normalTexture,
      region.emissiveTexture,
      region.heightTexture,
    ]) {
      if (!texture) continue;
      keys.push(texture, imageKey(texture));
    }
  }
  return keys;
}

function appendMaterialSurfaces(
  library: Library,
  effective: Library,
  surfaceIds: readonly (string | undefined)[],
): Library {
  const surfaces = [...library.surfaces];
  const images = { ...library.images };
  const localIds = new Set(surfaces.map((surface) => surface.id));
  let changed = false;
  for (const id of surfaceIds) {
    if (!id || localIds.has(id)) continue;
    const surface = effective.surfaces.find((entry) => entry.id === id);
    if (!surface) continue;
    // Append new surfaces after the existing local range so terrain cell indices never shift.
    surfaces.push(structuredClone(surface));
    localIds.add(id);
    changed = true;
    for (const key of surfaceImageKeys(surface)) {
      if (images[key] !== undefined) continue;
      const image = effective.images[key];
      if (image !== undefined) images[key] = image;
    }
  }
  return changed ? { ...library, surfaces, images } : library;
}

/**
 * Copy one surface from the effective (local + shared) library into the local library.
 * The surface is appended after existing local surfaces, keeping local terrain indices stable.
 */
export function materializeSurface(zone: Zone, surfaceId: string): Library {
  return appendMaterialSurfaces(zone.library, effectiveZone(zone).library, [surfaceId]);
}

/**
 * Copy a palette material and its referenced surfaces/images from the effective library
 * into the local library so it can be painted into terrain without unstable shared indices.
 */
export function materializePaletteMaterial(zone: Zone, paletteId: string): Library {
  const effective = effectiveZone(zone).library;
  const material = (effective.palette ?? []).find((entry) => entry.id === paletteId);
  if (!material) return zone.library;
  const withSurfaces = appendMaterialSurfaces(zone.library, effective, [
    material.base,
    material.resource,
    material.cover,
    material.effect,
    material.activeSurface,
  ]);
  if ((withSurfaces.palette ?? []).some((entry) => entry.id === material.id)) return withSurfaces;
  return {
    ...withSurfaces,
    palette: [...(withSurfaces.palette ?? []), structuredClone(material)],
  };
}

export function effectiveZone(zone: Zone): Zone {
  const attached = librariesFor(zone);
  const resources = resourceLibrariesFor(zone);
  if (!attached?.length && !resources?.length) return zone;
  const cached = effectiveCache.get(zone);
  if (
    cached &&
    cached.libs === attached &&
    cached.resourceLibs === resources &&
    cached.library === zone.library &&
    cached.assets === zone.assets &&
    cached.scripts === zone.scripts &&
    cached.prefabs === zone.prefabs &&
    cached.rpg === zone.rpg &&
    cached.ai === zone.ai
  ) {
    return cached.result;
  }
  const result = applyLibraries(zone, [...(attached ?? []), ...(resources ?? [])]);
  effectiveCache.set(zone, {
    libs: attached,
    resourceLibs: resources,
    library: zone.library,
    assets: zone.assets,
    scripts: zone.scripts,
    prefabs: zone.prefabs,
    rpg: zone.rpg,
    ai: zone.ai,
    result,
  });
  return result;
}

/** Definitions referenced by saved data that are no longer in the merged catalog. */
export function missingDefinitionIds(catalog: Catalog, ids: Iterable<string>) {
  const missing: string[] = [];
  for (const id of ids) {
    if (!id || catalog.items[id] || catalog.powers[id] || catalog.effects[id] || catalog.npcs[id])
      continue;
    if (!missing.includes(id)) missing.push(id);
  }
  return missing;
}
