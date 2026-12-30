import { expect, test } from 'bun:test';
import { Reader, Writer, Op, maxPacket, readMove, movement, version } from '../packages/shared/protocol';
import { Network, channel } from '../packages/shared/network';
import { entity, SceneData } from '../../src/engine/scene';
import { makeZone } from '../../src/engine/world';
import { defaults, HOLE, Terrain } from '../../src/engine/terrain';
import { advance } from '../../src/engine/movement';
import { nodePacket, readNode } from '../packages/shared/entity';
import { createClock } from '../../src/scripting/clock';

test('movement frames reject truncation, extra fields, NaN, invalid direction, version and oversize', () => {
  const valid = movement({ seq: 1, x: 0, z: -1 });
  expect(valid.byteLength).toBe(19);
  expect(readMove(new Reader(valid))).toEqual({ seq: 1, x: 0, z: -1, kind: 'step', epoch: 0 });
  const held = { seq: 2, x: 1, z: 0, kind: 'direction' as const, epoch: 3 };
  expect(readMove(new Reader(movement(held)))).toEqual(held);
  expect(() => readMove(new Reader(movement({ ...held, kind: 'stop' })))).toThrow();
  expect(() => readMove(new Reader(movement({ ...held, x: 0 })))).toThrow();
  const unknown = movement(held);
  unknown[14] = 255;
  expect(() => readMove(new Reader(unknown))).toThrow();
  for (let i = 0; i < valid.length; i++)
    expect(() => readMove(new Reader(valid.subarray(0, i)))).toThrow();
  expect(() => readMove(new Reader(new Uint8Array([...valid, 0])))).toThrow();
  expect(() => readMove(new Reader(movement({ seq: 1, x: 1, z: 1 })))).toThrow();
  new DataView(valid.buffer).setFloat32(6, NaN, true);
  expect(() => readMove(new Reader(valid))).toThrow();
  expect(() => new Reader(new Uint8Array([version + 1, Op.Move]))).toThrow();
  expect(() => new Reader(new Uint8Array(maxPacket + 1))).toThrow();
  expect(() => new Reader(new Uint8Array([version, Op.Travel, 1, 0, 255])).str()).toThrow();
});
test('typed RPCs, authority, late property snapshots, method direction, proximity and removal', () => {
  const node = entity('Switch'),
    layout = {
      ServerMethods: { Tune: ['int', 'float', 'bool', 'string'] },
      ClientMethods: { Play: ['string'] },
      ServerProperties: { locked: 'bool' },
    };
  let packet: Uint8Array<ArrayBuffer>;
  const server = new Network('server', [node], (v) => (packet = v)),
    client = new Network('client', [node], (v) => (packet = v));
  const calls: unknown[][] = [];
  server.dispatch = client.dispatch = (...args) => calls.push(args);
  for (const net of [client, server]) net.host(node.id, 'expose', 2, '', layout);
  expect(() => client.host(node.id, 'call', 2, 'Play', 'open')).toThrow();
  expect(() => client.host(node.id, 'set', 2, 'locked', true)).toThrow();
  expect(() => client.host(node.id, 'call', 2, 'Tune', 1.5, 2, true, 'open')).toThrow();
  client.host(node.id, 'call', 2, 'Tune', -2, 1.5, true, 'open');
  expect(() => server.receive(new Reader(packet), 'walker', () => false)).toThrow();
  const bad = packet!.slice();
  bad[11] = 255;
  expect(() => server.receive(new Reader(bad), 'walker', () => true)).toThrow();
  expect(calls).toHaveLength(0);
  server.receive(new Reader(packet!), 'walker', () => true);
  expect(calls[0]).toEqual(['rpc', node.id, 2, 'Tune', 'walker', -2, 1.5, true, 'open']);
  const rpc = packet!;
  server.host(node.id, 'set', 2, 'locked', false);
  expect(() => server.receive(new Reader(packet), 'walker', () => true)).toThrow();
  server.snapshot((p) => client.receive(new Reader(p), 'server', () => true));
  expect(calls[1]).toEqual(['property', node.id, 2, 'locked', 'server', false]);
  server.remove(node.id);
  expect(() => server.receive(new Reader(rpc), 'walker', () => true)).toThrow();
});
test('channel requests are scoped, single-use and never trusted as a sender', () => {
  const e = entity('listener'),
    calls: unknown[][] = [];
  const client = new Network('client', [e], () => {}),
    server = new Network('server', [e], () => {}, { chat: ['hello'] });
  server.dispatch = client.dispatch = (...args) => calls.push(args);
  const receive = (net: Network, p: Uint8Array) =>
    net.receive(new Reader(p), net === server ? 'verified' : 'server', () => true);
  const payload = { sender: 'forged', items: [1, true, 'nested'] };
  receive(server, channel('chat', 'hello', payload));
  expect(calls[0]).toEqual(['channel', 'chat', 'hello', 'verified', payload, 0]);
  expect(() => receive(server, channel('chat', 'admin', {}))).toThrow();
  expect(() => receive(server, channel('chat', 'hello', {}, 1, true))).toThrow();
  expect(() => channel('chat', 'hello', 'a'.repeat(8193))).toThrow();
  expect(() => channel('chat', 'hello', JSON.parse('{"__proto__":1}'))).toThrow();
  const n = client.host(e.id, 'request', 0, 'chat', 'hello', payload) as number;
  expect(() => receive(client, channel('chat', 'other', {}, n, true))).toThrow();
  const reply = channel('chat', 'hello', { ok: true }, n, true);
  receive(client, reply);
  receive(client, reply);
  expect(calls).toHaveLength(2);
  const m = client.host(e.id, 'request', 0, 'chat', 'hello', payload) as number;
  client.remove(e.id);
  receive(client, channel('chat', 'hello', {}, m, true));
  expect(calls).toHaveLength(2);
});
test('movement cannot cross holes, colliders, steep slopes or map edges', () => {
  const terrain = new Terrain({ ...defaults, width: 8, depth: 8 });
  const z = makeZone('walk', { images: {}, surfaces: [] }, terrain.grid, undefined, terrain);
  z.environment.water = -1;
  const e = entity('rock', { x: 3, z: 2 });
  e.collider = 0.5;
  const scene = new SceneData([e]);
  const p = { x: 1, y: 0, z: 2 };
  expect(advance(z, scene, p, 4, 0).x).toBeLessThan(2.3);
  e.enabled = false;
  scene.refresh(e.id);
  expect(advance(z, scene, p, 4, 0).x).toBeCloseTo(5);
  terrain.materials[terrain.cell(3, 2)] = HOLE;
  expect(advance(z, scene, p, 4, 0).x).toBeLessThan(3);
  terrain.heights[terrain.vertex(2, 2)] = 10;
  expect(advance(z, scene, p, 1, 0).x).toBe(1);
  expect(advance(z, scene, p, -3, 0).x).toBeGreaterThanOrEqual(0);
});
test('node lifecycle packets carry only opaque appearance changes, independent of authored size', () => {
  const e = entity('represented', { x: 1, y: 2, z: 3 });
  const token = 'a'.repeat(72);
  e.representation = { base: 'engine://models/ship.gltf' };
  const spawn = nodePacket(3, e, true, token);
  const update = nodePacket(3, e, false, token);
  e.representation.regionSet = 'engine://regions/ship.json';
  e.representation.parts = Array.from({ length: 32 }, (_, i) => ({
    id: `shield-${i}`,
    mesh: 'engine://models/shield.gltf',
    mode: 'replace' as const,
    replaces: Array.from({ length: 32 }, (_, j) => `panel-${j}`),
  }));
  expect(JSON.stringify(e.representation).length).toBeGreaterThan(8192);
  expect(nodePacket(3, e, true, token)).toEqual(spawn);
  expect(nodePacket(3, e, false, token)).toEqual(update);
  const created = readNode(new Reader(spawn));
  expect(created.index).toBe(3);
  expect(created.id).toBe(e.id);
  expect(created.appearanceId).toBe(token);
  expect(created.patch).not.toHaveProperty('representation');
  expect(new TextDecoder().decode(spawn)).not.toContain('engine://');
  const replacement = 'b'.repeat(72);
  expect(readNode(new Reader(nodePacket(3, e, false, replacement))).appearanceId).toBe(replacement);
  expect(readNode(new Reader(nodePacket(3, e, false, null)))).toMatchObject({
    appearanceId: null,
    appearanceReset: false,
  });
  // No appearance id without reset retains the hydrated visual.
  expect(readNode(new Reader(nodePacket(3, e, false)))).toMatchObject({
    appearanceId: undefined,
    appearanceReset: false,
  });
  // Reset clears an earlier appearance and falls back to the entity's simple mesh.
  expect(readNode(new Reader(nodePacket(3, e, false, token, true)))).toMatchObject({
    appearanceId: undefined,
    appearanceReset: true,
  });
  for (const invalid of ['', 'engine://models/ship.gltf', 'x'.repeat(129)]) {
    expect(() => nodePacket(3, e, true, invalid)).toThrow();
  }
  const corrupted = update.slice();
  const offset = Buffer.from(update.buffer, update.byteOffset, update.byteLength).indexOf(token);
  expect(offset).toBeGreaterThan(0);
  corrupted[offset] = '/'.charCodeAt(0);
  expect(() => readNode(new Reader(corrupted))).toThrow();

  // Client packets cannot be Node/Destroy packets: only the server owns node replication.
  const net = new Network('server', [e], () => {});
  const forged = nodePacket(1, e, false, token);
  expect(() => net.receive(new Reader(forged), 'client', () => true)).toThrow();
});

test('node lifecycle payloads exclude scripts, author metadata and private props', () => {
  const e = entity('gate', { yaw: 70, pitch: 25 }, 'door');
  e.scripts = [{ script: 'private', props: { secret: 'hidden' } }];
  e.active = true;
  e.collider = 2;
  e.build = { creator: 'user', space: 'room' };
  const bytes = nodePacket(15, e, true),
    created = readNode(new Reader(bytes));
  expect(created.id).toBe(e.id);
  expect(created.patch.transform.yaw).toBe(70);
  expect(created.patch.active).toBe(true);
  expect(created.patch.collider).toBe(2);
  expect(new TextDecoder().decode(bytes)).not.toMatch(/hidden|private|room/);
  expect(readNode(new Reader(nodePacket(15, e, false))).id).toBeUndefined();
});
test('zone clocks advance and dispose independently', () => {
  const a = createClock(),
    b = createClock();
  let ticks = 0;
  b.scheduleTimer(1, true, () => ticks++);
  a.tickClock(5);
  a.clearClock();
  expect(ticks).toBe(0);
  b.tickClock(2);
  expect(ticks).toBe(2);
});
