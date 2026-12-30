import type { Sheet } from '../../../src/engine/gameplay/catalog';
import type { DialogueView, JournalView } from '../../../src/engine/gameplay/library';
import type {
  ActorVitalsEvent,
  AudioEvent,
  ChatMessage,
  FeedbackEvent,
  HudConfig,
} from '../../../src/engine/simulation';
import type { Point } from '../../../src/engine/terrain';
import type { Ref } from '../../../src/resources/catalog';
import type { AiDiagnosticServerMessage } from '../../../src/engine/ai/diagnosticsContract';
import type { Access } from './permissions';
export type Capabilities = Pick<Access, 'roles' | 'effective'>;
export const version = 7;
export const step = 1 / 20;
/** At 20 Hz a held direction survives up to 300 ms without a renewal. */
export const intentTimeoutTicks = 6;
export const interactionRadius = 7;
export const maxPacket = 16384;
export type Route = { endpoint: string; ticket: string; zone: string };
export type Welcome = {
  op: 'zone';
  version: number;
  zone: string;
  player: number;
  spawn: Point;
  /** Gateway-admitted exact environment revision; replaces per-admission catalog delivery. */
  environment: { worldId: string; revision: string };
  /** Bundled engine content collection the server validates against. */
  engineContent: Ref;
  /** Opaque gateway appearance token for the joining player; null means procedural fallback. */
  playerAppearance: string | null;
  appearanceCleared?: boolean;
  exits: string[];
  capabilities: Capabilities;
};
import type { UiControlMessage } from '../../../src/ui/declarative/contracts';

export type WorldStatus = 'online' | 'closing' | 'maintenance';
export type Control =
  | Welcome
  | { op: 'character'; sheet: Sheet }
  | { op: 'access'; capabilities: Capabilities }
  | { op: 'redirect'; route: Route }
  | { op: 'vitals'; event: ActorVitalsEvent }
  | { op: 'feedback'; event: FeedbackEvent }
  | { op: 'audio'; event: AudioEvent }
  | { op: 'dialogue'; view: DialogueView | null }
  | { op: 'journal'; view: JournalView }
  | { op: 'hud'; config: HudConfig }
  | { op: 'ui'; message: UiControlMessage }
  | { op: 'chat'; message: ChatMessage }
  | {
      op: 'playerAppearance';
      playerId: number;
      appearance: string | null;
    }
  | AiDiagnosticServerMessage
  | {
      op: 'notice';
      kind: 'maintenance' | 'info';
      message: string;
      state?: WorldStatus;
      remainingSeconds?: number;
    }
  | { op: 'error'; reason: string };
export type Input = {
  seq: number;
  x: number;
  z: number;
  /** A click generates finite steps. Only keyboard directions can be held. */
  kind?: 'step' | 'direction' | 'stop';
  /** Server generation invalidating in-flight commands across relocations. */
  epoch?: number;
};
export type Avatar = Point & {
  id: number;
  yaw: number;
  moving: boolean;
  ack: number;
  tick: number;
  epoch: number;
};
export enum Op {
  Ready = 1,
  Move,
  Use,
  Travel,
  Call,
  Property,
  Channel,
  Player,
  Leave,
  Node,
  Destroy,
  Sync,
  Character,
  Chat,
  Anim,
  Ping,
  Pong,
}
export type Field = 'bool' | 'int' | 'float' | 'string';
export type Scalar = number | string | boolean;
export function check(ok: unknown, message = 'Invalid packet'): asserts ok {
  if (!ok) throw Error(message);
}
const encoder = new TextEncoder(),
  decoder = new TextDecoder('utf-8', { fatal: true });
export class Writer {
  private bytes: Uint8Array<ArrayBuffer>;
  private view: DataView;
  private offset = 0;
  constructor(op: Op, size = 64) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
    this.u8(version).u8(op);
  }
  private take(n: number) {
    const i = this.offset;
    this.offset += n;
    check(this.offset <= maxPacket);
    if (this.offset > this.bytes.length) {
      const b = new Uint8Array(Math.max(this.offset, this.bytes.length * 2));
      b.set(this.bytes);
      this.bytes = b;
      this.view = new DataView(b.buffer);
    }
    return i;
  }
  u8(x: number) {
    const i = this.take(1);
    check(Number.isInteger(x) && x >= 0 && x <= 255);
    this.view.setUint8(i, x);
    return this;
  }
  u32(x: number) {
    const i = this.take(4);
    check(x >>> 0 === x);
    this.view.setUint32(i, x, true);
    return this;
  }
  f32(x: number) {
    const i = this.take(4);
    check(typeof x === 'number' && Number.isFinite(Math.fround(x)));
    this.view.setFloat32(i, x, true);
    return this;
  }
  str(s: string, limit = 1024) {
    check(typeof s === 'string' && s.length <= limit);
    const bytes = encoder.encode(s);
    check(bytes.length <= limit);
    const i = this.take(2 + bytes.length);
    this.view.setUint16(i, bytes.length, true);
    this.bytes.set(bytes, i + 2);
    return this;
  }
  field(t: Field, v: Scalar) {
    switch (t) {
      case 'bool':
        check(typeof v === 'boolean');
        return this.u8(+v);
      case 'int':
        check((Number(v) | 0) === v);
        return this.u32(v >>> 0);
      case 'float':
        check(typeof v === 'number');
        return this.f32(v);
      case 'string':
        check(typeof v === 'string');
        return this.str(v);
    }
  }
  finish() {
    return this.bytes.subarray(0, this.offset);
  }
}
export class Reader {
  private view: DataView;
  private i = 0;
  readonly op: Op;
  constructor(b: Uint8Array) {
    check(b.byteLength <= maxPacket);
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    check(this.u8() === version);
    this.op = this.u8();
  }
  u8() {
    return this.view.getUint8(this.i++);
  }
  u32() {
    const n = this.view.getUint32(this.i, true);
    this.i += 4;
    return n;
  }
  f32() {
    const n = this.view.getFloat32(this.i, true);
    this.i += 4;
    check(Number.isFinite(n));
    return n;
  }
  str(limit = 1024) {
    const n = this.view.getUint16(this.i, true);
    this.i += 2;
    check(n <= limit && this.i + n <= this.view.byteLength);
    const s = decoder.decode(new Uint8Array(this.view.buffer, this.view.byteOffset + this.i, n));
    this.i += n;
    return s;
  }
  field(t: Field): Scalar {
    switch (t) {
      case 'bool': {
        const b = this.u8();
        check(b < 2);
        return !!b;
      }
      case 'int':
        return this.u32() | 0;
      case 'float':
        return this.f32();
      case 'string':
        return this.str();
    }
  }
  end() {
    check(this.i === this.view.byteLength);
  }
}
const kinds = ['step', 'direction', 'stop'] as const;
export const movement = ({ seq, x, z, kind = 'step', epoch = 0 }: Input) =>
  new Writer(Op.Move, 19).u32(seq).f32(x).f32(z).u8(kinds.indexOf(kind)).u32(epoch).finish();
export function readMove(r: Reader): Input {
  const seq = r.u32(),
    x = r.f32(),
    z = r.f32(),
    kind = kinds[r.u8()],
    epoch = r.u32();
  r.end();
  check(seq > 0 && Math.hypot(x, z) <= 1.000001);
  check(kind !== undefined);
  if (kind === 'stop') check(x === 0 && z === 0);
  if (kind === 'direction') check(Math.hypot(x, z) >= 0.999999);
  return { seq, x, z, kind, epoch };
}
export const player = ({ id, x, y, z, yaw, moving, ack, tick, epoch }: Avatar) =>
  new Writer(Op.Player, 35)
    .u32(id)
    .f32(x)
    .f32(y)
    .f32(z)
    .f32(yaw)
    .u8(+moving)
    .u32(ack)
    .u32(tick)
    .u32(epoch)
    .finish();
export function readPlayer(r: Reader): Avatar {
  const p = {
    id: r.u32(),
    x: r.f32(),
    y: r.f32(),
    z: r.f32(),
    yaw: r.f32(),
    moving: r.field('bool') as boolean,
    ack: r.u32(),
    tick: r.u32(),
    epoch: r.u32(),
  };
  r.end();
  return p;
}
export type CharacterIntent = {
  targetId?: string;
  aim?: { x: number; y: number; z: number };
  yaw?: number;
};

const INTENT_BYTES = 512;

export function writeCharacter(verb: string, id: string, uid: string, intent?: CharacterIntent) {
  const body = JSON.stringify(intent ?? {});
  return new Writer(Op.Character)
    .str(verb, 16)
    .str(id, 80)
    .str(uid, 100)
    .str(body, INTENT_BYTES)
    .finish();
}

export function readCharacter(r: Reader) {
  const verb = r.str(16),
    id = r.str(80),
    uid = r.str(100),
    raw = r.str(INTENT_BYTES);
  r.end();
  let intent: CharacterIntent = {};
  if (raw) {
    const parsed = JSON.parse(raw) as unknown;
    check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Invalid character intent');
    const rec = parsed as Record<string, unknown>;
    check(!['__proto__', 'prototype', 'constructor'].some((k) => Object.hasOwn(rec, k)));
    intent = parsed as CharacterIntent;
  }
  return { verb, id, uid, intent };
}

export function socketURL(origin: string, path: string) {
  const url = new URL(path, origin);
  check(['http:', 'https:'].includes(url.protocol));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}
