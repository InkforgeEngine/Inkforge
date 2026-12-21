import type { Entity } from '../../../src/engine/scene';
import { Op, Reader, Writer, check } from './protocol';

// Never serialize the original node. Attachments, overrides and author data may be private.
export function nodePacket(index: number, node: Entity, created: boolean) {
  const t = node.transform;
  const w = new Writer(Op.Node, 96).u32(index).u8(+created);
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
    .f32(node.trigger ?? -1);
  for (const s of [node.name, node.mesh, node.clip, node.light]) w.str(s ?? '');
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
    trigger = r.f32();
  check(transform.scale > 0 && active <= 2);
  const patch = {
    transform,
    enabled,
    active: active === 2 ? undefined : !!active,
    collider: collider < 0 ? undefined : collider,
    trigger: trigger < 0 ? undefined : trigger,
    name: r.str(),
    mesh: r.str() || undefined,
    clip: r.str() || undefined,
    light: r.str() || undefined,
  };
  r.end();
  return { index, id, patch };
}
