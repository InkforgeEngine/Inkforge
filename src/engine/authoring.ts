import type { Modes } from './access';
import { instantiate, SceneData, type Entity, type Transform } from './scene';
import { prefabSourceFor } from './prefab';
import type { Point } from './terrain';
import type { Zone } from './world';

export type BuildGrant =
  'build.place' | 'build.transform' | 'build.remove' | 'build.configure' | 'build.scripts';
export interface BuildSpace {
  id: string;
  zone: string;
  /** Omit bounds for the whole finite zone. Coordinates and radii are in world units. */
  bounds?: { min: Point; max: Point };
  limits: { entities: number; scripts: number; scale: number };
  prefabs: readonly string[];
  permissions: Readonly<Record<string, readonly BuildGrant[]>>;
}
/** A trusted caller supplies this context separately from the requested operation. */
export type Author =
  { role: 'developer'; access: Modes } | { role: 'player'; actor: string; space: BuildSpace };
export type Operation =
  | { op: 'place'; prefab: string; pin?: Entity['prefabRef']; at: Partial<Transform> }
  | { op: 'add'; nodes: Entity[] }
  | { op: 'edit'; id: string; changes: Partial<Entity> }
  | { op: 'remove'; id: string };

function requireBuild(author: Extract<Author, { role: 'player' }>, grant: BuildGrant) {
  const { space, actor } = author;
  if (
    !actor ||
    !space.id ||
    !Object.hasOwn(space.permissions, actor) ||
    !space.permissions[actor].includes(grant)
  )
    throw Error('Requires ' + grant);
}
function validateSpace(zone: Zone, scene: SceneData, space: BuildSpace) {
  const { limits, bounds } = space;
  if (
    !Number.isSafeInteger(limits.entities) ||
    !Number.isSafeInteger(limits.scripts) ||
    !Number.isFinite(limits.scale) ||
    limits.scale <= 0 ||
    limits.entities < 0 ||
    limits.scripts < 0
  )
    throw Error('Invalid quota');
  let count = 0,
    scripts = 0;
  for (const e of scene.nodes.values()) {
    if (e.build?.space !== space.id) continue;
    count++;
    scripts += e.scripts.length;
    const p = scene.position(e.id),
      scale = scene.world.get(e.id)!.getMaxScaleOnAxis();
    if (!(scale > 0 && scale <= limits.scale)) throw Error('Scale quota exceeded');
    const radius = Math.max(e.collider ?? 0, e.trigger ?? 0) * scale;
    if (
      !zone.terrain.inside(p.x - radius, p.z - radius) ||
      !zone.terrain.inside(p.x + radius, p.z + radius) ||
      !Number.isFinite(p.y) ||
      (bounds &&
        (['x', 'y', 'z'] as const).some(
          (k) => !(p[k] - radius >= bounds.min[k] && p[k] + radius <= bounds.max[k]),
        ))
    )
      throw Error('Outside build space');
    const sameOwner = (id: string) => {
      const target = scene.nodes.get(id)?.build;
      return target?.space === space.id && target.creator === e.build!.creator;
    };
    if ((e.parent && !sameOwner(e.parent)) || e.wires.some((w) => !sameOwner(w.target)))
      throw Error('Cross-owner relationship');
    for (const a of e.scripts) {
      const script = zone.scripts[a.script];
      if (script?.profile !== 'restricted' || script.audience === 'server')
        throw Error('Only restricted behaviours allowed');
    }
  }
  if (count > limits.entities || scripts > limits.scripts) throw Error('Build quota exceeded');
}
/** Validate a proposed transaction in isolation. The caller commits only the successful result. */
export function authorEntities(zone: Zone, author: Author, request: Operation) {
  if (author.role !== 'developer' && author.role !== 'player') throw Error('Unknown author');
  const player = author.role === 'player' ? author : undefined;
  if (author.role === 'developer') author.access.edit('editor.entities');
  if (player && player.space.zone !== zone.id) throw Error('Wrong zone');
  let nodes = zone.entities,
    selected = '';
  switch (request.op) {
    case 'add':
    case 'place': {
      let added: Entity[];
      if (request.op === 'place') {
        if (player) {
          requireBuild(player, 'build.place');
          if (!player.space.prefabs.includes(request.prefab))
            throw Error('Prefab unavailable in this space');
        }
        const candidates = zone.resourceRefs?.filter(r => r.id === request.prefab);
        const pin = request.pin ?? (candidates?.length === 1 ? candidates[0] : undefined);
        const source = prefabSourceFor(zone, request.prefab, pin);
        if (!source) throw Error('Unknown prefab');
        const prefab = source.prefab;
        if (
          !request.at ||
          Object.keys(request.at).some((k) => !Object.hasOwn(prefab.nodes[0].transform, k))
        )
          throw Error('Invalid placement transform');
        added = instantiate(prefab, request.at, request.prefab, pin);
      } else {
        if (player) throw Error('Players must use approved prefabs');
        added = structuredClone(request.nodes);
      }
      if (!added.length) throw Error('Empty placement');
      if (added.some((n) => n.scripts.length || n.wires.length)) {
        if (player) requireBuild(player, 'build.scripts');
        else if (author.role === 'developer') author.access.edit('editor.scripts');
      }
      if (player) for (const e of added) e.build = { space: player.space.id, creator: player.actor };
      nodes = nodes.concat(added);
      selected = added[0].id;
      break;
    }
    case 'remove':
    case 'edit': {
      const before = new SceneData(zone.entities);
      if (!before.nodes.has(request.id)) throw Error('Unknown entity');
      const branch = before.branch(request.id);
      if (
        player &&
        branch.some((e) => e.build?.space !== player.space.id || e.build.creator !== player.actor)
      )
        throw Error('Cannot edit another owner');
      if (request.op === 'remove') {
        if (player) requireBuild(player, 'build.remove');
        const ids = new Set(branch.map((e) => e.id));
        nodes = nodes
          .filter((e) => !ids.has(e.id))
          .map((e) => {
            if (!e.wires.some((w) => ids.has(w.target))) return e;
            if (player && (e.build?.creator !== player.actor || e.build.space !== player.space.id))
              throw Error('Cannot disconnect another owner');
            return { ...e, wires: e.wires.filter((w) => !ids.has(w.target)) };
          });
      } else {
        const patch = structuredClone(request.changes);
        if ('id' in patch || 'build' in patch) throw Error('Immutable identity');
        if (player) {
          if (!Object.keys(patch).length) throw Error('Empty player edit');
          for (const key of Object.keys(patch)) {
            if (key === 'transform') requireBuild(player, 'build.transform');
            else if (key === 'active' || key === 'name') requireBuild(player, 'build.configure');
            else throw Error('Unsupported player edit');
          }
          if (
            ('name' in patch && (typeof patch.name !== 'string' || patch.name.length > 128)) ||
            ('active' in patch && typeof patch.active !== 'boolean')
          )
            throw Error('Invalid configuration');
        } else if (author.role === 'developer' && ('scripts' in patch || 'wires' in patch))
          author.access.edit('editor.scripts');
        selected = request.id;
        nodes = nodes.map((e) => {
          if (e.id !== request.id) return e;
          const next = { ...e, ...patch };
          for (const key of Object.keys(patch) as (keyof Entity)[]) {
            if (patch[key] === undefined) delete next[key];
          }
          return next;
        });
      }
      break;
    }
    default:
      throw Error('Unsupported authoring operation');
  }
  const scene = new SceneData(nodes);
  if (author.role === 'developer') {
    const spawns = new Set<string>();
    const transfers = new Set<string>();
    for (const e of nodes) {
      if (e.spawn !== undefined) {
        const key = e.spawn.trim();
        if (!key) throw Error('Spawn name cannot be empty');
        if (spawns.has(key)) throw Error('Duplicate spawn name: ' + key);
        spawns.add(key);
        const p = scene.position(e.id);
        if (!zone.terrain.inside(p.x, p.z)) throw Error('Spawn must stay inside terrain bounds');
      }
      if (e.transfer !== undefined) {
        const key = e.transfer.key.trim();
        if (!key) throw Error('Transfer key cannot be empty');
        if (transfers.has(key)) throw Error('Duplicate transfer key: ' + key);
        transfers.add(key);
      }
    }
    if (zone.entities.some((e) => e.spawn === 'start') && !nodes.some((e) => e.spawn === 'start'))
      throw Error("Cannot remove the 'start' spawn");
  }
  if (player) validateSpace(zone, scene, player.space);
  return { nodes, scene, selected };
}
