import type { Entity, InteractionAction } from '../../../src/engine/scene';
import {
  MAX_REPRESENTATION_BYTES,
  validateModelRepresentation,
  type ModelRepresentation,
} from '../../../src/engine/representation';
import { Op, Reader, Writer, check } from './protocol';

// Never serialize the original node. Attachments, overrides and author data may be private.
export function nodePacket(index: number, node: Entity, created: boolean) {
  const t = node.transform;
  const w = new Writer(Op.Node, 128).u32(index).u8(+created);
  if (created) w.str(node.id);
  w.f32(t.x)
    .f32(t.y)
    .f32(t.z)
    .f32(t.pitch)
    .f32(t.yaw)
    .f32(t.roll)
    .f32(t.scale)
    .u8(+node.enabled)
    .u8(node.active === undefined ? 2 : +node.active)
    .f32(node.collider ?? -1)
    .f32(node.trigger ?? -1)
    .u8(+(node.interactive ?? false));
  for (const s of [
    node.name,
    node.mesh,
    node.clip,
    node.light,
    node.parent,
    node.faction,
    node.npc,
    node.prefab,
  ]) {
    w.str(s ?? '');
  }
  let representationJson = '';
  if (node.representation !== undefined) {
    const representation = validateModelRepresentation(node.representation, 'node representation');
    representationJson = JSON.stringify(representation);
  }
  w.str(representationJson, MAX_REPRESENTATION_BYTES);
  const interactionsJson = node.interactions?.length ? JSON.stringify(node.interactions.slice(0, 16)) : '';
  w.str(interactionsJson, 1024);
  return w.finish();
}

export function readNode(r: Reader) {
  const index = r.u32(),
    id = r.field('bool') ? r.str() : undefined;
  const transform = {
    x: r.f32(),
    y: r.f32(),
    z: r.f32(),
    pitch: r.f32(),
    yaw: r.f32(),
    roll: r.f32(),
    scale: r.f32(),
  };
  const enabled = r.field('bool') as boolean,
    active = r.u8(),
    collider = r.f32(),
    trigger = r.f32(),
    interactive = r.field('bool') as boolean;
  check(transform.scale > 0 && active <= 2);
  const name = r.str();
  const mesh = r.str() || undefined;
  const clip = r.str() || undefined;
  const light = r.str() || undefined;
  const parent = r.str() || undefined;
  const faction = r.str() || undefined;
  const npc = r.str() || undefined;
  const prefab = r.str() || undefined;
  const rawRepresentation = r.str(MAX_REPRESENTATION_BYTES);
  const rawInteractions = r.str(1024);
  r.end();
  let representation: ModelRepresentation | null | undefined;
  if (rawRepresentation) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawRepresentation);
      representation = validateModelRepresentation(parsed, 'node representation');
    } catch {
      throw Error('Invalid representation');
    }
  }
  let interactions: InteractionAction[] | undefined;
  if (rawInteractions) {
    const parsed = JSON.parse(rawInteractions) as unknown;
    check(Array.isArray(parsed) && parsed.length <= 16, 'Invalid interactions');
    interactions = parsed.filter(
      (a): a is InteractionAction =>
        !!a && typeof a === 'object' && typeof a.id === 'string' && typeof a.label === 'string',
    );
  }
  const patch: Partial<Entity> & Pick<Entity, 'transform' | 'enabled' | 'name'> = {
    transform,
    enabled,
    active: active === 2 ? undefined : !!active,
    collider: collider < 0 ? undefined : collider,
    trigger: trigger < 0 ? undefined : trigger,
    interactive: interactive || undefined,
    name,
    mesh,
    clip,
    light,
    parent,
    faction,
    npc,
    prefab,
    representation,
    interactions,
  };
  return { index, id, patch };
}
