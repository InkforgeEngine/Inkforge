import { expect, test } from 'bun:test';
import { authorEntities, type BuildSpace, type Author, type Operation } from '../src/engine/authoring';
import { entity, origin } from '../src/engine/scene';
import { decode } from '../src/engine/world';
import { Modes } from '../src/engine/access';

async function setup() {
  const z = await decode(Bun.file('public/starter.inkforge'));
  const a = entity('root'),
    b = entity('child', { x: 1 });
  b.parent = a.id;
  b.enabled = false;
  b.collider = 0.5;
  z.entities = [];
  z.prefabs = { post: { name: 'Post', nodes: [a, b] } };
  const space: BuildSpace = {
    id: 'plot',
    zone: z.id,
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } },
    limits: { entities: 2, scripts: 0, scale: 2 },
    prefabs: ['post'],
    permissions: {
      alice: ['build.place', 'build.transform', 'build.remove', 'build.configure'],
      bob: ['build.remove'],
    },
  };
  const alice: Author = { role: 'player', actor: 'alice', space };
  const place: Operation = { op: 'place', prefab: 'post', at: { x: 5, y: 2, z: 5 } };
  return { z, space, alice, place, a, b };
}
test('scoped transactions enforce membership, quotas, branch ownership and transformed extents', async () => {
  const { z, space, alice, place } = await setup();
  const apply = (request: Operation) => authorEntities(z, alice, request);
  expect(() => apply({ op: 'add', nodes: [entity('foreign')] })).toThrow();
  expect(() => apply({ ...place, prefab: 'other' })).toThrow();
  expect(() => authorEntities(z, { ...alice, actor: 'bob' }, place)).toThrow(/build.place/);
  expect(() => apply({ ...place, at: { ...place.at, x: 9 } })).toThrow(/Outside/);
  expect(() => apply({ ...place, at: { ...place.at, scale: 3 } })).toThrow(/Scale/);
  expect(() => apply({ ...place, at: { ...place.at, x: NaN } })).toThrow(/transform/);
  expect(z.entities).toHaveLength(0);
  const { nodes, selected } = apply(place);
  expect(nodes.every((n) => n.build?.creator === 'alice')).toBe(true);
  z.entities = nodes;
  expect(() => apply(place)).toThrow(/quota/);
  const edit: Operation = { op: 'edit', id: selected, changes: { name: 'Updated' } };
  expect(apply(edit).nodes[0].name).toBe('Updated');
  expect(z.entities[0].name).toBe('root');
  expect(() =>
    apply({ ...edit, changes: { transform: { ...origin(), x: 8, y: 2, z: 5, scale: 2 } } }),
  ).toThrow(/Outside/);
  expect(() => apply({ ...edit, changes: { mesh: 'foreign' } })).toThrow();
  expect(() => apply({ ...edit, changes: { build: { creator: 'alice', space: 'other' } } })).toThrow();
  const remove: Operation = { op: 'remove', id: selected };
  expect(() => authorEntities(z, { ...alice, actor: 'bob' }, remove)).toThrow(/owner/);
  expect(apply(remove).nodes).toHaveLength(0);
  space.zone = 'elsewhere';
  expect(() => apply(remove)).toThrow(/Wrong zone/);
});
test('shared authoring operations check developer and player script permissions independently', async () => {
  const { z, space, alice, place, a } = await setup();
  z.scripts.test = { source: 'return {}', defaults: {} };
  a.scripts = [{ script: 'test', props: {} }];
  const access = new Modes(['editor.access', 'editor.entities']);
  access.change('editor');
  expect(() => authorEntities(z, { role: 'developer', access }, place)).toThrow(/editor.scripts/);
  expect(() => authorEntities(z, alice, place)).toThrow(/build.scripts/);
  space.permissions = { alice: ['build.place', 'build.scripts'] };
  expect(() => authorEntities(z, alice, place)).toThrow(/restricted/);
  z.scripts.test.profile = 'restricted';
  expect(() => authorEntities(z, alice, place)).toThrow(/quota/);
  space.limits.scripts = 1;
  expect(authorEntities(z, alice, place).nodes).toHaveLength(2);
  z.scripts.test.audience = 'server';
  expect(() => authorEntities(z, alice, place)).toThrow(/restricted/);
});
