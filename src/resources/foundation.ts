import { entity } from '../engine/scene';
import type { Draft } from './catalog';
import { publish } from './publication';

export const core = { id: 'engine:foundation', revision: '1' } as const;
const plinth = { id: 'engine:models/plinth', revision: '1' } as const;
const stone = { id: 'engine:models/marker', revision: '1' } as const;
const prefab = { id: 'engine:prefabs/marker', revision: '1' } as const;
const base = entity('Plinth', {}, plinth.id);
base.id = 'base';
const top = entity('Marker', { y: 1, scale: 0.68 }, stone.id);
top.id = 'marker';
top.parent = 'base';
const entries: Draft[] = [
  {
    ...plinth,
    kind: 'model',
    audience: 'client',
    dependencies: [],
    data: new Blob(['gridsize: [1, 1]\nLayers: {base: {content: "3"}}']),
  },
  {
    ...stone,
    kind: 'model',
    audience: 'client',
    dependencies: [],
    data: new Blob(['gridsize: [1, 1]\nLayers: {base: {content: "6"}, cap: {content: "4"}}']),
  },
  {
    ...prefab,
    kind: 'prefab',
    audience: 'client',
    dependencies: [plinth, stone],
    data: new Blob([JSON.stringify({ name: 'Survey marker', nodes: [base, top] })]),
  },
];
export const foundation = () => publish(core, entries);
