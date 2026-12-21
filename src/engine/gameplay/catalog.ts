import { parse } from 'yaml';
import { valeRpg } from '../../project/valeRpg';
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
  consume?: boolean;
  maxStack?: number;
  rarities?: string[];
  affixes?: string[];
  color?: string;
  weight?: number;
  rolls?: number;
  class?: string;
  items?: Stats;
  equip?: string[];
};
export type Catalog = Record<Group, Record<string, Definition>> & { player: Definition };
export type ItemStack = {
  id: string;
  count: number;
  index: number;
  uid?: string;
  rarity?: string;
  affixes?: string[];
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
  capacity: number;
  items: ItemStack[];
  stats: Stats;
  powers: Record<string, string[]>;
  cooldowns: Stats;
  active: Stats;
  error?: string;
  message?: string;
};
export const verbs = ['view', 'equip', 'unequip', 'use', 'alternate', 'activate'] as const;
export type Verb = (typeof verbs)[number];
export const sourceFor = (zone: Zone) => zone.rpg ?? (zone.metadata.project === 'vale' ? valeRpg : '{}');
export function parseCatalog(src: string): Catalog {
  if (typeof src !== 'string' || src.length > 262144) throw Error('Expected RPG YAML up to 256 KiB');
  const clean = parse(src, { maxAliasCount: 0, uniqueKeys: true });
  const dict = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  const key = (id: string) =>
    typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && !Object.hasOwn(Object.prototype, id);
  if (!dict(clean)) throw Error('Expected an RPG catalog');
  for (const key of Object.keys(clean))
    if (key !== 'player' && !(groups as readonly string[]).includes(key))
      throw Error('Unknown RPG group ' + key);
  const data: Catalog = { player: clean.player ?? {} } as Catalog;
  for (const group of groups) {
    const list = clean[group] ?? {};
    if (!dict(list) || Object.keys(list).length > 1024) throw Error('Invalid ' + group);
    data[group] = list;
  }
  function check(d: Definition, id: string, group: Group | 'player') {
    function fail(field: string): never {
      throw Error(group + '.' + id + ' — invalid ' + field);
    }
    if (!key(id) || !dict(d)) fail('definition or ID');
    for (const field of ['name', 'description', 'icon', 'script', 'model', 'equipSlot'] as const)
      if (d[field] !== undefined && (typeof d[field] !== 'string' || d[field]!.length > 1024))
        fail(field);
    if (d.script !== undefined && !d.script.trim()) fail('script');
    if (
      d.icon &&
      (!/^(?:\/(?!\/))?[\w./:-]+$/.test(d.icon) || d.icon.includes('..') || d.icon.includes('://'))
    )
      fail('icon path');
    if (d.color !== undefined && (typeof d.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(d.color)))
      fail('color');
    if (d.consume !== undefined && typeof d.consume !== 'boolean') fail('consume');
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
      (!dict(d.stats) || Object.entries(d.stats).some(([k, v]) => !key(k) || !Number.isFinite(v)))
    )
      fail('stats');
    if (
      d.ranges !== undefined &&
      (!dict(d.ranges) ||
        Object.entries(d.ranges).some(
          ([k, v]) =>
            !key(k) ||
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
      if (d[field] !== undefined && (!key(d[field]!) || !Object.hasOwn(data[list], d[field]!)))
        fail(field);
    for (const [field, list] of [
      ['grants', 'powers'],
      ['equip', 'items'],
      ['rarities', 'rarities'],
      ['affixes', 'effects'],
    ] as const) {
      const refs = d[field];
      if (
        refs !== undefined &&
        (!Array.isArray(refs) ||
          new Set(refs).size !== refs.length ||
          refs.some((k) => !key(k) || !Object.hasOwn(data[list], k)))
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
      fail('starting items');
    if (d.equipSlot !== undefined && (!(slots as readonly string[]).includes(d.equipSlot) || d.consume))
      fail('equipment slot');
  }
  check(data.player, 'default', 'player');
  for (const group of groups) for (const [id, d] of Object.entries(data[group])) check(d, id, group);
  for (const [id, d] of Object.entries(data.items))
    if (!d.equipSlot && (d.rarities?.length || d.grants?.length || d.affixes?.length))
      throw Error(id + ' needs an equipment slot');
  const occupied = new Set<string>();
  for (const id of data.player.equip ?? []) {
    const slot = data.items[id]?.equipSlot;
    if (!slot || !data.player.items?.[id] || occupied.has(slot))
      throw Error('Check starting equipment for ' + id);
    occupied.add(slot);
  }
  const size = Object.entries(data.player.items ?? {}).reduce(
    (count, [id, n]) =>
      count + Math.ceil(n / (data.items[id].equipSlot ? 1 : (data.items[id].maxStack ?? 64))),
    0,
  );
  if (size > 32) throw Error('Starting items exceed 32 inventory slots');
  return data;
}
export function isCallbackModule(zone: Zone, key: string) {
  const m = zone.scripts[key];
  return (
    m?.kind === 'module' &&
    m.profile !== 'restricted' &&
    !zone.imports?.[key] &&
    (m.audience === 'shared' || m.audience === 'server')
  );
}
export function validateBindings(data: Catalog, zone: Zone) {
  for (const group of [data.items, data.powers, data.effects])
    for (const [id, entry] of Object.entries(group)) {
      if (entry.script && !isCallbackModule(zone, entry.script))
        throw Error(id + ' needs a project module with server or shared audience');
      if (entry.model && !Object.hasOwn(zone.assets, entry.model))
        throw Error('Unknown model for ' + id);
    }
}
