import { check, Op, Reader, Writer, type Field, type Scalar } from './protocol';
import type { Entity } from '../../../src/engine/scene';
import { AI_DIAG_CHANNEL } from '../../../src/engine/ai/diagnosticsContract';
export const UI_CHANNEL = 'ink:ui';
type Declaration = {
  ServerMethods?: Record<string, Field[]>;
  ClientMethods?: Record<string, Field[]>;
  ServerProperties?: Record<string, Field>;
};
const fields = ['int', 'float', 'bool', 'string'];
const valid = (name: string) => typeof name === 'string' && /^[a-zA-Z][\w.:-]{0,63}$/.test(name);
function sorted(table: Record<string, Field[]> = {}) {
  const list = Object.keys(table)
    .sort()
    .map((name) => {
      const args = table[name];
      check(
        valid(name) &&
          (Array.isArray(args) || (typeof args === 'object' && args && Object.keys(args).length === 0)),
      );
      const types = Array.from(args);
      check(types.length <= 12 && types.every((t) => fields.includes(t)));
      return { name, types };
    });
  check(list.length <= 255);
  return list;
}
function schema(d: Declaration) {
  const props = sorted(
    Object.fromEntries(Object.entries(d.ServerProperties ?? {}).map(([k, t]) => [k, [t]])),
  );
  const layout = { server: sorted(d.ServerMethods), client: sorted(d.ClientMethods), props };
  // Layout guard, never used for authentication.
  let tag = 2166136261;
  for (const c of JSON.stringify(layout)) tag = Math.imul(tag ^ c.charCodeAt(0), 16777619);
  return { ...layout, tag: tag >>> 0, values: new Map<string, Scalar>() };
}
function validate(value: unknown, depth = 0) {
  check(depth <= 12);
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    Number.isFinite(value)
  )
    return;
  check(typeof value === 'object');
  for (const [k, v] of Object.entries(value)) {
    check(!['__proto__', 'prototype', 'constructor'].includes(k));
    validate(v, depth + 1);
  }
}
export const WORLD_OWNER_ID = '__world__';
export function channel(name: string, event: string, data: unknown, request = 0, response = false) {
  check(valid(name) && valid(event));
  validate(data);
  return new Writer(Op.Channel)
    .str(name, 64)
    .str(event, 64)
    .u32(request)
    .u8(+response)
    .str(JSON.stringify(data), 8192)
    .finish();
}
type Send = (packet: Uint8Array<ArrayBuffer>, recipient?: string) => void;
export type Dispatch = (op: string, ...args: unknown[]) => unknown;
/** One registry per simulation. Authored IDs are the immutable indices of the projected zone. */
export class Network {
  readonly ids = new Map<string, number>();
  readonly keys = new Map<number, string>();
  private schemas = new Map<number, Map<number, ReturnType<typeof schema>>>();
  private requests = new Map<number, { name: string; event: string; owner: string; expires: number }>();
  private serial = 0;
  dispatch: Dispatch = () => {};
  constructor(
    readonly side: 'client' | 'server',
    nodes: Entity[],
    private send: Send,
    private channels: Record<string, string[]> = {},
    private changed?: (id: string, slot: number, name: string, value: Scalar) => void,
    private restore?: (id: string, slot: number, name: string) => Scalar | undefined,
    private onSystemChannel?: (name: string, event: string, sender: string, data: unknown) => boolean,
  ) {
    if (side === 'server' && channels && Object.hasOwn(channels, AI_DIAG_CHANNEL)) {
      throw Error(`Reserved system channel "${AI_DIAG_CHANNEL}" cannot be configured by authored content`);
    }
    if (side === 'server' && channels && Object.hasOwn(channels, UI_CHANNEL)) {
      throw Error(`Reserved system channel "${UI_CHANNEL}" cannot be configured by authored content`);
    }
    // Clone zone channel declarations so internal system-channel registration never
    // mutates configuration reused across world reloads.
    this.channels = Object.fromEntries(
      Object.entries(channels ?? {}).map(([name, events]) => [name, [...events]]),
    );
    nodes.forEach((e, i) => this.bind(e.id, i + 1));
    if (side === 'server') {
      this.allowSystemChannel('ink:dialogue', 'choose');
      this.allowSystemChannel('ink:dialogue', 'close');
      this.allowSystemChannel('ink:journal', 'sync');
      this.allowSystemChannel('ink:vitals', 'request_sync');
      this.allowSystemChannel('ink:vitals', 'request_respawn');
      this.allowSystemChannel(AI_DIAG_CHANNEL, 'list');
      this.allowSystemChannel(AI_DIAG_CHANNEL, 'subscribe');
      this.allowSystemChannel(AI_DIAG_CHANNEL, 'unsubscribe');
      this.allowSystemChannel(UI_CHANNEL, 'action');
      this.allowSystemChannel(UI_CHANNEL, 'close');
    }
  }
  bind(id: string, index: number) {
    check(!this.keys.has(index) && !this.ids.has(id));
    this.ids.set(id, index);
    this.keys.set(index, id);
  }
  remove(id: string) {
    const index = this.ids.get(id)!;
    this.schemas.delete(index);
    this.keys.delete(index);
    this.ids.delete(id);
    for (const [n, r] of this.requests) if (r.owner === id) this.requests.delete(n);
  }
  tick() {
    for (const [n, r] of this.requests)
      if (r.expires <= Date.now()) {
        this.requests.delete(n);
        this.dispatch('response', n, undefined, 'timeout');
      }
  }
  private allowSystemChannel(name: string, event: string) {
    check(valid(name) && valid(event));
    if (!Object.hasOwn(this.channels, name)) this.channels[name] = [];
    if (!this.channels[name].includes(event)) this.channels[name].push(event);
  }
  allowChannel(name: string, event: string) {
    check(name !== AI_DIAG_CHANNEL, `Reserved system channel "${AI_DIAG_CHANNEL}" is not available to authored scripts`);
    check(name !== UI_CHANNEL, `Reserved system channel "${UI_CHANNEL}" is not available to authored scripts`);
    this.allowSystemChannel(name, event);
  }
  host = (id: string, op: string, slot: number, name: string, ...args: any[]) => {
    const isWorld = id === WORLD_OWNER_ID;
    const index = isWorld ? 0 : this.ids.get(id)!;
    if (!isWorld) check(index);
    if (op === 'allow') {
      check(name !== AI_DIAG_CHANNEL, `Reserved system channel "${AI_DIAG_CHANNEL}" is not available to authored scripts`);
      check(name !== UI_CHANNEL, `Reserved system channel "${UI_CHANNEL}" is not available to authored scripts`);
      if (this.side === 'server') this.allowChannel(name, String(args[0]));
      return true;
    }
    if (
      (name === AI_DIAG_CHANNEL || name === UI_CHANNEL) &&
      (op === 'emit' || op === 'request' || op === 'reply')
    ) {
      check(false, `Reserved system channel "${name}" is not available to authored scripts`);
    }
    if (op === 'expose') {
      check(!isWorld);
      check(Number.isInteger(slot) && slot >= 0 && slot <= 255);
      let slots = this.schemas.get(index);
      if (!slots) this.schemas.set(index, (slots = new Map()));
      check(!slots.has(slot));
      slots.set(slot, schema(args[0]));
      return true;
    }
    if (op === 'saved') {
      check(!isWorld);
      const value = this.restore?.(id, slot, name);
      if (value !== undefined) {
        const spec = this.schemas.get(index)!.get(slot)!;
        const field = spec.props.find((p) => p.name === name)!;
        new Writer(Op.Property).field(field.types[0], value);
        spec.values.set(name, value);
      }
      return value;
    }
    if (op === 'emit' || op === 'request' || op === 'reply') {
      const [event, data, target, request] = args;
      if (op === 'request') {
        check(this.side === 'client' && this.requests.size < 64);
        const n = ++this.serial;
        this.send(channel(name, event, data, n));
        this.requests.set(n, { owner: id, name, event, expires: Date.now() + 10000 });
        return n;
      }
      check(this.side === 'server' || (!target && op === 'emit'));
      this.send(channel(name, event, data, request ?? 0, op === 'reply'), target ?? undefined);
      return true;
    }
    check(!isWorld);
    const spec = this.schemas.get(index)?.get(slot);
    check(spec);
    const property = op === 'set';
    check(property ? this.side === 'server' : op === 'call');
    const methods = property ? spec.props : this.side === 'client' ? spec.server : spec.client;
    const number = methods.findIndex((m) => m.name === name);
    check(number >= 0 && methods[number].types.length === args.length);
    const w = new Writer(property ? Op.Property : Op.Call).u32(index).u8(slot).u32(spec.tag).u8(number);
    methods[number].types.forEach((t, i) => w.field(t, args[i]));
    if (property) {
      if (spec.values.get(name) === args[0]) return true;
      this.changed?.(id, slot, name, args[0]);
      spec.values.set(name, args[0]);
    }
    this.send(w.finish());
    return true;
  };
  snapshot(send: Send) {
    for (const [index, slots] of this.schemas)
      for (const [slot, spec] of slots)
        spec.props.forEach(({ name, types }, i) => {
          const value = spec.values.get(name);
          if (value !== undefined)
            send(
              new Writer(Op.Property)
                .u32(index)
                .u8(slot)
                .u32(spec.tag)
                .u8(i)
                .field(types[0], value)
                .finish(),
            );
        });
  }
  receive(
    r: Reader,
    sender: string,
    allowed: (id: string) => boolean,
    canChannel?: (name: string) => boolean,
  ) {
    if (r.op === Op.Channel) {
      const name = r.str(64),
        event = r.str(64),
        request = r.u32(),
        response = r.field('bool'),
        data = JSON.parse(r.str(8192));
      r.end();
      check(valid(name) && valid(event));
      if (canChannel && !canChannel(name)) return;
      validate(data);
      if (this.side === 'server')
        check(!response && Object.hasOwn(this.channels, name) && this.channels[name].includes(event));
      else check(response || request === 0);
      if (response) {
        const pending = this.requests.get(request);
        if (!pending) return;
        check(pending.name === name && pending.event === event);
        this.requests.delete(request);
        this.dispatch('response', request, data);
        return;
      }
      if (this.onSystemChannel?.(name, event, sender, data)) return;
      this.dispatch('channel', name, event, sender, data, request);
      return;
    }
    const prop = r.op === Op.Property;
    check(r.op === Op.Call || (prop && this.side === 'client'));
    const index = r.u32(),
      slot = r.u8(),
      tag = r.u32(),
      method = r.u8(),
      id = this.keys.get(index);
    const spec = this.schemas.get(index)?.get(slot);
    // A client may have declined a script. Do not run unapproved callbacks.
    if (this.side === 'client' && !spec) return;
    check(id && spec && spec.tag === tag && allowed(id));
    const action = (prop ? spec.props : spec[this.side])[method];
    check(action);
    const args = action.types.map((t) => r.field(t));
    r.end();
    if (prop) spec.values.set(action.name, args[0]);
    this.dispatch(prop ? 'property' : 'rpc', id, slot, action.name, sender, ...args);
  }
}
