/**
 * Real NPC replication reception test: an authoritative World with an
 * AI-enabled NPC on flat terrain, a Participant attached with a packet-capturing
 * send(), and the compiled Node packets decoded with the shared protocol Reader.
 *
 * The NPC is moved through the world's own navigation director while
 * `world.tick()` runs; the test asserts the captured Node packets start at the
 * spawn transform and then carry the moved NPC's transform to the client.
 */
import { expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { World, Participant } from '../packages/server/world';
import { encode, makeZone } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { Terrain, defaults } from '../../src/engine/terrain';
import { settings } from '../../src/engine/generator';
import { combine, initialRoles } from '../packages/shared/permissions';
import type { Grant } from '../packages/shared/deployment';
import { Op, Reader } from '../packages/shared/protocol';
import { readNode } from '../packages/shared/entity';

const repoRoot = resolve(import.meta.dir, '../..');

const testLib = () => ({
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
});

function stageRuntime(targetDir: string) {
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(repoRoot, 'src/scripting/lua/engine/scene.lua'), join(targetDir, 'scene.lua'));
  cpSync(join(repoRoot, 'src/scripting/lua'), join(targetDir, 'lua'), { recursive: true });
  copyFileSync(join(repoRoot, 'node_modules/wasmoon/dist/glue.wasm'), join(targetDir, 'glue.wasm'));
  return targetDir;
}

type SeenNode = {
  index: number;
  id?: string;
  transform: { x: number; y: number; z: number };
};

test('a moving NPC is replicated to an attached participant through World Node packets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inkforge-npcrep-'));
  let world: World | undefined;
  try {
    const runtimeDir = stageRuntime(join(dir, 'runtime'));
    const zoneId = 'npc_replication';
    const grid = { ...defaults, width: 32, depth: 32 };
    const terrain = new Terrain(grid);
    terrain.heights.fill(0);
    terrain.materials.fill(0);
    const zone = makeZone(zoneId, testLib(), grid, settings, terrain);
    zone.id = zoneId;
    const npc = entity('Scout', { x: 8, y: 0, z: 16 });
    npc.tags = ['npc:scout'];
    npc.ai = { enabled: true, role: 'scout', moveSpeed: 4 };
    zone.entities.push(npc);
    await Bun.write(join(dir, `${zoneId}.inkforge`), encode(zone));

    world = await World.load(
      { id: zoneId, file: `${zoneId}.inkforge` },
      { runtimeDir, worldsDir: dir, database: join(dir, 'zone.sqlite') },
    );
    const grant: Grant = {
      lease: 'test-lease-1',
      account: 'Alice',
      state: { zone: zoneId },
      access: combine(initialRoles, [], {}),
    };
    const packets: Uint8Array[] = [];
    const participant = new Participant(
      grant,
      world,
      1,
      (data) => {
        packets.push(data.slice());
      },
      () => {},
    );
    world.attach(participant);

    // Decode every packet: the attach handshake sends Op.Sync (the initial zone
    // document itself is delivered by the gateway), and movement is replicated as
    // update-form Op.Node packets (no id string for authored entities), so the
    // NPC's wire index is its 1-based position in the zone's entity list.
    const expectedIndex = world.sim.zone.entities.findIndex((e) => e.id === npc.id) + 1;
    expect(expectedIndex).toBeGreaterThan(0);
    let cursor = 0;
    let sawSync = false;
    const nodes: SeenNode[] = [];
    let updates: SeenNode[] = [];
    let firstNode: SeenNode | undefined;
    const decodeNew = () => {
      for (; cursor < packets.length; cursor++) {
        const r = new Reader(packets[cursor]);
        if (r.op === Op.Sync) {
          sawSync = true;
          continue;
        }
        if (r.op !== Op.Node) continue;
        const node = readNode(r);
        if (node.index !== expectedIndex) continue;
        expect(node.actor).toBe(true);
        expect(node.tick).toBeGreaterThan(0);
        const seen: SeenNode = { index: node.index, id: node.id, transform: node.patch.transform! };
        nodes.push(seen);
        if (!firstNode) firstNode = seen;
        else updates.push(seen);
      }
    };
    decodeNew();
    const spawn = { ...world.sim.scene.position(npc.id) };
    // The attach handshake delivered an initial packet (Sync); the first Node
    // packet for the NPC arrives when it first moves, near the spawn transform.
    expect(sawSync).toBe(true);

    const destX = 24.25;
    const destZ = 16.25;
    expect(world.sim.navDirector!.moveToPoint(npc.id, destX, 0, destZ, { stopDistance: 0.7 })).toBe(
      true,
    );

    const startedAt = performance.now();
    let ticks = 0;
    let moved = 0;
    let latest: SeenNode | undefined;
    let matchedTick = -1;
    for (; ticks < 400; ticks++) {
      world.tick();
      await new Promise<void>((r) => setTimeout(r, 0));
      decodeNew();
      const pos = world.sim.scene.position(npc.id);
      moved = Math.hypot(pos.x - spawn.x, pos.z - spawn.z);
      latest = nodes.length ? nodes[nodes.length - 1] : undefined;
      if (
        moved > 1 &&
        latest &&
        Math.hypot(latest.transform.x - pos.x, latest.transform.z - pos.z) <= 0.05
      ) {
        matchedTick = ticks;
        break;
      }
    }
    const elapsedMs = performance.now() - startedAt;
    const finalPos = world.sim.scene.position(npc.id);
    const finalState = world.sim.navDirector!.state(npc.id);
    const firstToSpawn = firstNode
      ? Math.hypot(firstNode.transform.x - spawn.x, firstNode.transform.z - spawn.z)
      : Infinity;
    console.log(
      `[npc-replication] ticks=${ticks} ms=${elapsedMs.toFixed(1)} npc=${npc.id} index=${expectedIndex} ` +
        `spawn=(${spawn.x.toFixed(2)},${spawn.y.toFixed(2)},${spawn.z.toFixed(2)}) ` +
        `final=(${finalPos.x.toFixed(2)},${finalPos.y.toFixed(2)},${finalPos.z.toFixed(2)}) ` +
        `moved=${moved.toFixed(2)} navStatus=${finalState?.status} requests=${finalState?.requests} ` +
        `packets=${packets.length} nodePackets=${nodes.length} updatePackets=${updates.length} sync=${sawSync} ` +
        `firstNode=(${firstNode?.transform.x.toFixed(3)},${firstNode?.transform.z.toFixed(3)}) firstToSpawn=${firstToSpawn.toFixed(3)} ` +
        `latest=(${latest?.transform.x.toFixed(3)},${latest?.transform.z.toFixed(3)}) matchedTick=${matchedTick}`,
    );

    // Real movement happened and was replicated before the loop ended.
    expect(matchedTick).toBeGreaterThanOrEqual(0);
    expect(ticks).toBeLessThan(400);
    expect(moved).toBeGreaterThan(1);
    expect(firstNode).toBeDefined();
    expect(nodes.length).toBeGreaterThan(1);
    expect(updates.length).toBeGreaterThan(0);
    expect(latest).toBeDefined();
    // The first Node packet carries the near-spawn starting transform of the
    // path; the latest decoded Node transform matches the authoritative NPC
    // transform within float32 wire precision and differs clearly from spawn.
    expect(firstToSpawn).toBeLessThan(0.6);
    expect(
      Math.hypot(latest!.transform.x - finalPos.x, latest!.transform.z - finalPos.z),
    ).toBeLessThanOrEqual(0.05);
    expect(Math.abs(latest!.transform.y - finalPos.y)).toBeLessThanOrEqual(0.05);
    expect(Math.hypot(latest!.transform.x - spawn.x, latest!.transform.z - spawn.z)).toBeGreaterThan(
      0.5,
    );
    expect(latest!.index).toBe(expectedIndex);
  } finally {
    world?.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows SQLite WAL handle may release asynchronously.
    }
  }
});
