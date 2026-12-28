import { parse } from 'yaml';
import { reference, type Ref } from '../../resources/catalog';
import { valeRpg } from '../../project/valeRpg';
import { validateAiAgentConfig } from '../ai/definitions';
import { isCallbackModule } from '../callbackModule';
import type { AiAgentConfig } from '../ai/types';
import type { ModelRepresentation } from '../representation';
import { validateModelRepresentation } from '../representation';
import type { Entity } from '../scene';
import type { Zone } from '../world';

export const slots = [
  'head',
  'neck',
  'chest',
  'hands',
  'legs',
  'feet',
  'mainHand',
  'offHand',
  'ring',
  'belt',
] as const;
export const groups = ['items', 'powers', 'effects', 'rarities', 'classes', 'npcs'] as const;
export type Group = (typeof groups)[number];
export type Stats = Record<string, number>;
export type Definition = {
  name?: string;
  description?: string;
  icon?: string;
  model?: string;
  /** Reusable modular model representation for player/NPC archetypes. */
  representation?: ModelRepresentation | null;
  representationRef?: Ref;
  equipSlot?: string;
  kind?: 'skill' | 'feat' | 'ability';
  stats?: Stats;
  ranges?: Record<string, [number, number]>;
  grants?: string[];
  effect?: string;
  teaches?: string;
  script?: string;
  duration?: number;
  cooldown?: number;
  toggle?: boolean;
  consume?: boolean;
  spawnable?: boolean;
  deployPrefab?: string;
  deployRange?: number;
  maxStack?: number;
  rarities?: string[];
  effects?: string[];
  color?: string;
  weight?: number;
  rolls?: number;
  class?: string;
  items?: Stats;
  equip?: string[];
  tags?: string[];
  ai?: AiAgentConfig;
};
export type Catalog = Record<Group, Record<string, Definition>> & { player: Definition };
export type ItemStack = {
  id: string;
  count: number;
  index: number;
  uid?: string;
  rarity?: string;
  effects?: string[];
  bonus?: Stats;
  equipped?: string;
  usable?: boolean;
  alternate?: boolean;
  name?: string;
  icon?: string;
  description?: string;
  equipSlot?: string;
};
export type Sheet = {
  actor: string;
  class?: string;
  archetype?: string;
  capacity: number;
  items: ItemStack[];
  stats: Stats;
  powers: Record<string, string[]>;
  cooldowns: Stats;
  active: Stats;
  toggles?: Record<string, boolean>;
  error?: string;
  message?: string;
  /** Present when a health-style pool has been registered for this actor. */
  vitals?: Record<string, { current: number; max: number }>;
  /** Saved data still references a definition that is no longer in the catalog. Inventory is left intact. */
  diagnostic?: string;
};
export const verbs = ['view', 'equip', 'unequip', 'use', 'alternate', 'activate'] as const;
export type Verb = (typeof verbs)[number];
export const sourceFor = (zone: Zone) =>
  zone.rpg ?? (zone.libraryRefs?.length ? '{}' : zone.metadata.project === 'vale' ? valeRpg : '{}');

function validateAiSpec(ai: unknown, fail: (field: string) => never) {
  try {
    validateAiAgentConfig(ai);
  } catch (err) {
    const message = (err as Error).message;
    const field = message.startsWith('ai.') ? message.slice(3).split(':')[0] : 'ai';
    fail('ai' + (field && field !== 'ai' ? '.' + field : ''));
  }
}

export function bagSlotCount(
  items: Stats | undefined,
  itemsCatalog: Record<string, Definition>,
): number {
  return Object.entries(items ?? {}).reduce((count, [id, n]) => {
    const item = itemsCatalog[id];
    if (!item || !Number.isFinite(n) || n <= 0) return count;
    return count + Math.ceil(n / (item.equipSlot ? 1 : (item.maxStack ?? 64)));
  }, 0);
}

function validateLoadout(def: Definition, data: Catalog, label: string) {
  const occupied = new Set<string>();
  for (const id of def.equip ?? []) {
    const slot = data.items[id]?.equipSlot;
    if (!slot || !def.items?.[id] || occupied.has(slot)) {
      throw Error(`Check equipment for ${label}: ${id}`);
    }
    occupied.add(slot);
  }
  if (bagSlotCount(def.items, data.items) > 32) {
    throw Error(`Loadout for ${label} exceeds 32 inventory slots`);
  }
}

export function parseCatalog(src: string): Catalog {
  if (typeof src !== 'string' || src.length > 8 * 1024 * 1024)
    throw Error('Expected RPG YAML up to 8 MiB');
  const clean = parse(src, { maxAliasCount: 0, uniqueKeys: true });
  const dict = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  const isKey = (id: string) =>
    typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && !Object.hasOwn(Object.prototype, id);
  if (!dict(clean)) throw Error('Expected an RPG catalog');
  for (const k of Object.keys(clean))
    if (k !== 'player' && !(groups as readonly string[]).includes(k))
      throw Error('Unknown RPG group ' + k);
  const data: Catalog = { player: clean.player ?? {} } as Catalog;
  for (const group of groups) {
    const list = clean[group] ?? {};
    if (!dict(list) || Object.keys(list).length > 8192) throw Error('Invalid ' + group);
    data[group] = list;
  }
  function check(d: Definition, id: string, group: Group | 'player') {
    function fail(field: string): never {
      throw Error(group + '.' + id + ' — invalid ' + field);
    }
    if (!isKey(id) || !dict(d)) fail('definition or ID');
    for (const field of ['name', 'description', 'icon', 'script', 'model', 'equipSlot'] as const)
      if (d[field] !== undefined && (typeof d[field] !== 'string' || d[field]!.length > 1024))
        fail(field);
    if (d.script !== undefined && !d.script.trim()) fail('script');
    if (
      d.icon &&
      (!/^([a-z][a-z0-9.-]*:[a-zA-Z0-9_-][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)*|[a-zA-Z0-9_][\w./-]*)$/.test(
        d.icon,
      ) ||
        d.icon.startsWith('/') ||
        d.icon.includes('..') ||
        d.icon.includes('://'))
    )
      fail('icon ID');
    if (d.color !== undefined && (typeof d.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(d.color)))
      fail('color');
    if (d.consume !== undefined && typeof d.consume !== 'boolean') fail('consume');
    if (d.spawnable !== undefined && typeof d.spawnable !== 'boolean') fail('spawnable');
    if (
      d.deployPrefab !== undefined &&
      (typeof d.deployPrefab !== 'string' || !d.deployPrefab.trim() || d.deployPrefab.length > 256)
    )
      fail('deployPrefab');
    if (
      d.deployRange !== undefined &&
      (typeof d.deployRange !== 'number' ||
        !Number.isFinite(d.deployRange) ||
        d.deployRange < 1 ||
        d.deployRange > 64)
    )
      fail('deployRange');
    if (d.toggle !== undefined && typeof d.toggle !== 'boolean') fail('toggle');
    if (group === 'powers' && !['feat', 'skill', 'ability'].includes(d.kind ?? '')) fail('kind');
    for (const field of ['duration', 'cooldown', 'maxStack', 'weight', 'rolls'] as const) {
      const n = d[field];
      if (
        n !== undefined &&
        (!Number.isSafeInteger(n) ||
          n < 0 ||
          n > 100000 ||
          (n < 1 && ['duration', 'maxStack', 'weight'].includes(field)))
      )
        fail(field);
    }
    if (d.effect && !d.duration) fail('duration');
    if (
      d.stats !== undefined &&
      (!dict(d.stats) || Object.entries(d.stats).some(([k, v]) => !isKey(k) || !Number.isFinite(v)))
    )
      fail('stats');
    if (
      d.ranges !== undefined &&
      (!dict(d.ranges) ||
        Object.entries(d.ranges).some(
          ([k, v]) =>
            !isKey(k) ||
            !Array.isArray(v) ||
            v.length !== 2 ||
            !v.every((n) => Number.isInteger(n) && Math.abs(n) <= 100000) ||
            v[0] > v[1],
        ))
    )
      fail('ranges');
    for (const [field, list] of [
      ['class', 'classes'],
      ['teaches', 'powers'],
      ['effect', 'effects'],
    ] as const)
      if (d[field] !== undefined && (!isKey(d[field]!) || !Object.hasOwn(data[list], d[field]!)))
        fail(field);
    for (const [field, list] of [
      ['grants', 'powers'],
      ['equip', 'items'],
      ['rarities', 'rarities'],
      ['effects', 'effects'],
    ] as const) {
      const refs = d[field];
      if (
        refs !== undefined &&
        (!Array.isArray(refs) ||
          new Set(refs).size !== refs.length ||
          refs.some((k) => !isKey(k) || !Object.hasOwn(data[list], k)))
      )
        fail(field);
    }
    if (
      d.items !== undefined &&
      (!dict(d.items) ||
        Object.entries(d.items).some(
          ([k, n]) => !Object.hasOwn(data.items, k) || !Number.isInteger(n) || n < 1 || n > 10000,
        ))
    )
      fail('items');
    if (d.equipSlot !== undefined && (!(slots as readonly string[]).includes(d.equipSlot) || d.consume))
      fail('equipment slot');
    if (d.tags !== undefined) {
      if (
        !Array.isArray(d.tags) ||
        d.tags.length > 32 ||
        d.tags.some((t) => typeof t !== 'string' || !t.trim() || t.length > 64)
      )
        fail('tags');
    }
    if (d.ai !== undefined) validateAiSpec(d.ai, fail);
    if (d.representationRef !== undefined) {
      if (group !== 'player' && group !== 'npcs') fail('representationRef');
      try {
        d.representationRef = reference(d.representationRef);
      } catch {
        fail('representationRef');
      }
    }
    if (d.representation !== undefined) {
      try {
        validateModelRepresentation(d.representation, group + '.' + id + ' representation');
      } catch {
        fail('representation');
      }
    }
  }
  check(data.player, 'default', 'player');
  for (const group of groups) for (const [id, d] of Object.entries(data[group])) check(d, id, group);
  for (const [id, d] of Object.entries(data.items))
    if (!d.equipSlot && (d.rarities?.length || d.grants?.length || d.effects?.length))
      throw Error(id + ' needs an equipment slot');
  validateLoadout(data.player, data, 'player');
  for (const [id, d] of Object.entries(data.npcs)) validateLoadout(d, data, 'npcs.' + id);
  return data;
}

export function validateBindings(data: Catalog, zone: Zone) {
  for (const group of [data.items, data.powers, data.effects, data.npcs])
    for (const [id, entry] of Object.entries(group)) {
      if (entry.script && !isCallbackModule(zone, entry.script))
        throw Error(id + ' needs a project module with server or shared audience');
      if (entry.model && !Object.hasOwn(zone.assets, entry.model))
        throw Error('Unknown model for ' + id);
    }
}

/** Sorted unique list of all stat IDs referenced anywhere in the catalog. */
export function collectKnownStats(data: Catalog): string[] {
  const set = new Set<string>();
  const scan = (d: Definition) => {
    for (const k of Object.keys(d.stats ?? {})) set.add(k);
    for (const k of Object.keys(d.ranges ?? {})) set.add(k);
  };
  scan(data.player);
  for (const group of groups) {
    for (const d of Object.values(data[group])) scan(d);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export interface RecordReference {
  page: Group | 'player';
  id: string;
  name: string;
  relation: string;
}

/** Structured cross-references for clickable "Used by" navigation and delete warnings. */
export function findTypedReferences(
  data: Catalog,
  group: Group,
  id: string,
  entities: readonly { id: string; name: string; npc?: string }[] = [],
): { catalogRefs: RecordReference[]; sceneEntities: { id: string; name: string }[] } {
  const catalogRefs: RecordReference[] = [];
  const checkDef = (page: Group | 'player', recId: string, name: string, d: Definition) => {
    if (group === 'classes' && d.class === id) {
      catalogRefs.push({ page, id: recId, name, relation: 'Class' });
    }
    if (group === 'powers') {
      if (d.teaches === id) catalogRefs.push({ page, id: recId, name, relation: 'Teaches' });
      if (d.grants?.includes(id)) catalogRefs.push({ page, id: recId, name, relation: 'Grants' });
    }
    if (group === 'effects') {
      if (d.effect === id) catalogRefs.push({ page, id: recId, name, relation: 'Timed effect' });
      if (d.effects?.includes(id))
        catalogRefs.push({ page, id: recId, name, relation: 'Possible effect' });
    }
    if (group === 'rarities' && d.rarities?.includes(id)) {
      catalogRefs.push({ page, id: recId, name, relation: 'Possible rarity' });
    }
    if (group === 'items') {
      if (d.items && Object.hasOwn(d.items, id)) {
        catalogRefs.push({ page, id: recId, name, relation: 'Loadout' });
      }
      if (d.equip?.includes(id)) {
        catalogRefs.push({ page, id: recId, name, relation: 'Equipped' });
      }
    }
  };
  checkDef('player', 'player', 'Starting loadout', data.player);
  for (const g of groups) {
    for (const [k, d] of Object.entries(data[g])) {
      if (g === group && k === id) continue;
      checkDef(g, k, d.name ?? k, d);
    }
  }
  const sceneEntities =
    group === 'npcs'
      ? entities.filter((e) => e.npc === id).map((e) => ({ id: e.id, name: e.name }))
      : [];
  return { catalogRefs, sceneEntities };
}

/** Human-readable list of catalog records (and scene entities for NPCs) referencing `(group, id)`. */
export function findReferences(
  data: Catalog,
  group: Group,
  id: string,
  entities: readonly Entity[] = [],
): string[] {
  const { catalogRefs, sceneEntities } = findTypedReferences(data, group, id, entities);
  const refs = catalogRefs.map((r) =>
    r.page === 'player'
      ? `${r.name} (${r.relation.toLowerCase()})`
      : `${r.page}.${r.name} (${r.relation.toLowerCase()})`,
  );
  for (const e of sceneEntities) refs.push(`Scene entity "${e.name}"`);
  return refs;
}

function cleanDefinitionRefs(d: Definition, group: Group, drop: Set<string>): Definition {
  const next: Definition = structuredClone(d);
  if (group === 'classes' && next.class && drop.has(next.class)) delete next.class;
  if (group === 'powers') {
    if (next.teaches && drop.has(next.teaches)) delete next.teaches;
    if (next.grants) {
      next.grants = next.grants.filter((x) => !drop.has(x));
      if (!next.grants.length) delete next.grants;
    }
  }
  if (group === 'effects') {
    if (next.effect && drop.has(next.effect)) {
      delete next.effect;
      delete next.duration;
    }
    if (next.effects) {
      next.effects = next.effects.filter((x) => !drop.has(x));
      if (!next.effects.length) delete next.effects;
    }
  }
  if (group === 'rarities' && next.rarities) {
    next.rarities = next.rarities.filter((x) => !drop.has(x));
    if (!next.rarities.length) delete next.rarities;
  }
  if (group === 'items') {
    if (next.items) {
      for (const id of drop) delete next.items[id];
      if (!Object.keys(next.items).length) delete next.items;
    }
    if (next.equip) {
      next.equip = next.equip.filter((x) => !drop.has(x));
      if (!next.equip.length) delete next.equip;
    }
  }
  return next;
}

/** Delete one or more records and strip all dangling references across the catalog. */
export function removeAndCleanReferences(data: Catalog, group: Group, ids: readonly string[]): Catalog {
  const drop = new Set(ids);
  const next: Catalog = {
    player: cleanDefinitionRefs(data.player, group, drop),
    items: {},
    powers: {},
    effects: {},
    rarities: {},
    classes: {},
    npcs: {},
  };
  for (const g of groups) {
    for (const [k, d] of Object.entries(data[g])) {
      if (g === group && drop.has(k)) continue;
      next[g][k] = cleanDefinitionRefs(d, group, drop);
    }
  }
  return next;
}

function rewriteDefinitionRefs(d: Definition, group: Group, oldId: string, newId: string): Definition {
  const next: Definition = structuredClone(d);
  const swap = (v: string) => (v === oldId ? newId : v);
  if (group === 'classes' && next.class === oldId) next.class = newId;
  if (group === 'powers') {
    if (next.teaches === oldId) next.teaches = newId;
    if (next.grants) next.grants = next.grants.map(swap);
  }
  if (group === 'effects') {
    if (next.effect === oldId) next.effect = newId;
    if (next.effects) next.effects = next.effects.map(swap);
  }
  if (group === 'rarities' && next.rarities) next.rarities = next.rarities.map(swap);
  if (group === 'items') {
    if (next.items && Object.hasOwn(next.items, oldId)) {
      const rebuilt: Stats = {};
      for (const [k, v] of Object.entries(next.items)) rebuilt[swap(k)] = v;
      next.items = rebuilt;
    }
    if (next.equip) next.equip = next.equip.map(swap);
  }
  return next;
}

/** Rename a record ID and atomically rewrite every reference to it inside the catalog. */
export function renameRecordId(data: Catalog, group: Group, oldId: string, newId: string): Catalog {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(newId) || Object.hasOwn(Object.prototype, newId)) {
    throw Error('ID must be 1–80 letters, numbers, underscores, or hyphens');
  }
  if (oldId === newId) return data;
  if (!Object.hasOwn(data[group], oldId)) throw Error(`Unknown record "${oldId}"`);
  if (Object.hasOwn(data[group], newId)) throw Error(`ID "${newId}" already exists`);
  const next: Catalog = {
    player: rewriteDefinitionRefs(data.player, group, oldId, newId),
    items: {},
    powers: {},
    effects: {},
    rarities: {},
    classes: {},
    npcs: {},
  };
  for (const g of groups) {
    for (const [k, d] of Object.entries(data[g])) {
      const key = g === group && k === oldId ? newId : k;
      next[g][key] = rewriteDefinitionRefs(d, group, oldId, newId);
    }
  }
  return next;
}

/** Compute live derived stats and granted powers for a class, NPC archetype, or starting loadout. */
export function computeEffectiveProfile(
  data: Catalog,
  spec: { class?: string; stats?: Stats; grants?: string[]; items?: Stats; equip?: string[] },
  baseSource = 'self',
): { stats: Stats; powers: { id: string; sources: string[] }[] } {
  const stats: Stats = {};
  const powerMap = new Map<string, string[]>();
  const addStats = (s?: Stats) => {
    for (const [k, v] of Object.entries(s ?? {})) stats[k] = (stats[k] ?? 0) + v;
  };
  const grant = (id: string, source: string) => {
    if (!data.powers[id]) return;
    const list = powerMap.get(id) ?? [];
    if (!list.includes(source)) list.push(source);
    powerMap.set(id, list);
  };
  if (spec.class && data.classes[spec.class]) {
    const cls = data.classes[spec.class];
    addStats(cls.stats);
    for (const p of cls.grants ?? []) grant(p, `class:${spec.class}`);
  }
  addStats(spec.stats);
  for (const p of spec.grants ?? []) grant(p, baseSource);
  for (const itemId of spec.equip ?? []) {
    const item = data.items[itemId];
    if (!item || !item.equipSlot) continue;
    addStats(item.stats);
    for (const p of item.grants ?? []) grant(p, `gear:${item.equipSlot}`);
  }
  for (const powerId of powerMap.keys()) {
    addStats(data.powers[powerId]?.stats);
  }
  const powers = [...powerMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, sources]) => ({ id, sources: [...sources].sort() }));
  return { stats, powers };
}

/**
 * Normalize list-shaped Sheet fields according to the declared Sheet schema.
 * Empty Lua tables serialize as `{}` instead of `[]`; object-typed maps
 * (stats, cooldowns, active, toggles, vitals, bonus) are preserved as objects.
 */
export function normalizeSheet(sheet: Sheet): Sheet {
  if (!Array.isArray(sheet.items)) sheet.items = [];
  for (const item of sheet.items) {
    if (item.effects !== undefined && !Array.isArray(item.effects)) item.effects = [];
  }
  if (!sheet.powers || typeof sheet.powers !== 'object' || Array.isArray(sheet.powers)) {
    sheet.powers = {};
  } else {
    for (const key of Object.keys(sheet.powers)) {
      if (!Array.isArray(sheet.powers[key])) sheet.powers[key] = [];
    }
  }
  return sheet;
}
