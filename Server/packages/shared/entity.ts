import type { Entity, InteractionAction } from '../../../src/engine/scene';
import {
  ANIMATION_MAX_CLIP_NAME_LENGTH,
  ANIMATION_MAX_FADE,
  ANIMATION_MAX_SPEED,
  ANIMATION_MIN_FADE,
  ANIMATION_MIN_SPEED,
} from '../../../src/engine/animation/profile';
import { Op, Reader, Writer, check } from './protocol';

export const AnimFlag = {
  Active: 1 << 0,
  Playing: 1 << 1,
  Loop: 1 << 2,
  Hold: 1 << 3,
  HasSpeed: 1 << 4,
  HasPhase: 1 << 5,
  HasDuration: 1 << 6,
  HasFade: 1 << 7,
} as const;

export interface AnimPacketData {
  readonly index: number;
  readonly revision: number;
  readonly active: boolean;
  readonly playing: boolean;
  readonly loop: boolean;
  readonly hold: boolean;
  readonly clip?: string;
  readonly speed?: number;
  readonly phase?: number;
  readonly duration?: number;
  readonly fade?: number;
}

/**
 * Bounded server -> client animation state transition packet (Op.Anim).
 * Never streams bone transforms or raw frame-by-frame time.
 */
export function animPacket(data: AnimPacketData): Uint8Array<ArrayBuffer> {
  check(Number.isInteger(data.index) && data.index >>> 0 === data.index, 'Invalid anim node index');
  check(
    Number.isInteger(data.revision) && data.revision >>> 0 === data.revision,
    'Invalid anim revision',
  );
  let flags = 0;
  if (data.active) {
    flags |= AnimFlag.Active;
    check(
      typeof data.clip === 'string' &&
        data.clip.length > 0 &&
        data.clip.length <= ANIMATION_MAX_CLIP_NAME_LENGTH,
      'Invalid anim clip name',
    );
  }
  if (data.playing) flags |= AnimFlag.Playing;
  if (data.loop) flags |= AnimFlag.Loop;
  if (data.hold) flags |= AnimFlag.Hold;
  if (data.active && data.speed !== undefined) {
    check(
      Number.isFinite(data.speed) &&
        data.speed >= ANIMATION_MIN_SPEED &&
        data.speed <= ANIMATION_MAX_SPEED,
      'Invalid anim speed',
    );
    flags |= AnimFlag.HasSpeed;
  }
  if (data.active && data.phase !== undefined) {
    check(Number.isFinite(data.phase) && data.phase >= 0 && data.phase <= 36000, 'Invalid anim phase');
    flags |= AnimFlag.HasPhase;
  }
  if (data.active && data.duration !== undefined) {
    check(
      Number.isFinite(data.duration) && data.duration >= 0 && data.duration <= 36000,
      'Invalid anim duration',
    );
    flags |= AnimFlag.HasDuration;
  }
  if (data.active && data.fade !== undefined) {
    check(
      Number.isFinite(data.fade) &&
        data.fade >= ANIMATION_MIN_FADE &&
        data.fade <= ANIMATION_MAX_FADE,
      'Invalid anim fade',
    );
    flags |= AnimFlag.HasFade;
  }
  const w = new Writer(Op.Anim, 64).u32(data.index).u32(data.revision).u8(flags);
  if (flags & AnimFlag.Active) w.str(data.clip!, ANIMATION_MAX_CLIP_NAME_LENGTH);
  if (flags & AnimFlag.HasSpeed) w.f32(data.speed!);
  if (flags & AnimFlag.HasPhase) w.f32(data.phase!);
  if (flags & AnimFlag.HasDuration) w.f32(data.duration!);
  if (flags & AnimFlag.HasFade) w.f32(data.fade!);
  return w.finish();
}

export function readAnim(r: Reader): AnimPacketData {
  const index = r.u32();
  const revision = r.u32();
  const flags = r.u8();
  const active = Boolean(flags & AnimFlag.Active);
  const playing = Boolean(flags & AnimFlag.Playing);
  const loop = Boolean(flags & AnimFlag.Loop);
  const hold = Boolean(flags & AnimFlag.Hold);
  const hasSpeed = Boolean(flags & AnimFlag.HasSpeed);
  const hasPhase = Boolean(flags & AnimFlag.HasPhase);
  const hasDuration = Boolean(flags & AnimFlag.HasDuration);
  const hasFade = Boolean(flags & AnimFlag.HasFade);
  if (!active) {
    check(
      !playing && !loop && !hold && !hasSpeed && !hasPhase && !hasDuration && !hasFade,
      'Inactive Op.Anim packet must not carry playback flags',
    );
  }
  const clip = active ? r.str(ANIMATION_MAX_CLIP_NAME_LENGTH) : undefined;
  if (active) check(clip!.length > 0, 'Empty anim clip name');
  const speed = hasSpeed ? r.f32() : undefined;
  if (speed !== undefined) {
    check(
      Number.isFinite(speed) && speed >= ANIMATION_MIN_SPEED && speed <= ANIMATION_MAX_SPEED,
      'Invalid anim speed',
    );
  }
  const phase = hasPhase ? r.f32() : undefined;
  if (phase !== undefined) {
    check(Number.isFinite(phase) && phase >= 0 && phase <= 36000, 'Invalid anim phase');
  }
  const duration = hasDuration ? r.f32() : undefined;
  if (duration !== undefined) {
    check(Number.isFinite(duration) && duration >= 0 && duration <= 36000, 'Invalid anim duration');
  }
  const fade = hasFade ? r.f32() : undefined;
  if (fade !== undefined) {
    check(
      Number.isFinite(fade) && fade >= ANIMATION_MIN_FADE && fade <= ANIMATION_MAX_FADE,
      'Invalid anim fade',
    );
  }
  r.end();
  return {
    index,
    revision,
    active,
    playing,
    loop,
    hold,
    ...(clip !== undefined ? { clip } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(fade !== undefined ? { fade } : {}),
  };
}

// Never serialize the original node. Attachments, overrides and author data may be private.
export function nodePacket(
  index: number,
  node: Entity,
  created: boolean,
  appearanceId?: string | null,
  appearanceReset = false,
  tick = 0,
) {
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
  // 0 = retain hydrated visual, 1 = explicit no visual, 2 = opaque appearance
  // reference, 3 = use the entity's simple mesh/fallback after clearing an
  // earlier appearance reference.
  w.u8(appearanceReset ? 3 : appearanceId === undefined ? 0 : appearanceId === null ? 1 : 2);
  if (typeof appearanceId === 'string' && !appearanceReset) {
    check(/^[A-Za-z0-9_-]{1,128}$/.test(appearanceId));
    w.str(appearanceId, 128);
  }
  const interactionsJson = node.interactions?.length ? JSON.stringify(node.interactions.slice(0, 16)) : '';
  // An AI agent need not have an RPG archetype. Keep its authored behaviour private.
  w.str(interactionsJson, 1024).u32(tick).u8(Number(Boolean(node.npc || node.ai?.enabled)));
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
  const visual = r.u8();
  check(visual <= 3);
  const appearanceReset = visual === 3;
  const appearanceId = visual === 2 ? r.str(128) : visual === 1 ? null : undefined;
  if (typeof appearanceId === 'string') check(/^[A-Za-z0-9_-]{1,128}$/.test(appearanceId));
  const rawInteractions = r.str(1024);
  const tick = r.u32();
  const actor = r.field('bool') as boolean;
  r.end();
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
    interactions,
  };
  return { index, id, patch, appearanceId, appearanceReset, tick, actor };
}
