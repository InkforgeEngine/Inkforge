import { entity, type Entity } from './scene';
import type { Point } from './terrain';
import type { Zone } from './world';

export function uniqueKey(base: string, existing: Record<string, unknown>) {
  const clean = base.trim() || 'item';
  if (!Object.hasOwn(existing, clean)) return clean;
  let i = 2;
  while (Object.hasOwn(existing, clean + '_' + i)) i++;
  return clean + '_' + i;
}

/** Built-in scene objects share transforms, parenting and persistence with ordinary entities. */
export const prototypes = {
  entity: 'Entity',
  folder: 'Folder',
  spawn: 'Player spawn',
  respawn: 'Respawn point',
  transfer: 'Portal / zone transfer',
  npc: 'NPC spawner',
  loot: 'Loot spawner',
  trigger: 'Trigger volume',
  light: 'Point light',
  box: 'Solid box',
} as const;

export type Prototype = keyof typeof prototypes;

export function createPrototype(kind: Prototype, zone: Zone, at: Point): Entity {
  const node = entity(prototypes[kind], at);
  switch (kind) {
    case 'folder':
      node.name = 'Group';
      break;
    case 'spawn':
    case 'respawn':
      node.name = node.spawn = uniqueKey(kind, zone.spawns);
      if (kind === 'respawn') node.respawnPool = zone.respawn?.pool ?? 'default';
      break;
    case 'transfer':
      node.name = uniqueKey('transfer', zone.transitions);
      node.transfer = { key: node.name, zone: zone.id, spawn: 'start' };
      break;
    case 'npc':
    case 'loot':
      node.spawner = { kind, source: '', maxAlive: 1, radius: 0, respawnSeconds: 30 };
      break;
    case 'trigger':
      node.trigger = 2;
      break;
    case 'light':
      node.light = '#ffe3aa';
      break;
    case 'box':
      node.transform.y += 1;
      node.solid = { width: 1, height: 1, depth: 1, color: '#998774' };
      break;
  }
  return node;
}
