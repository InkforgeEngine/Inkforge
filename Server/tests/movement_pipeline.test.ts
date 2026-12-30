/**
 * Exercises the real Multiplayer input encoder and authoritative World with a
 * deterministic delayed/batched packet link. This covers the gameplay path
 * without relying on wall-clock sleeps or a second server process.
 */
import { expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Multiplayer } from '../../src/multiplayer/client';
import type { Session } from '../../src/engine/session';
import { World, Participant } from '../packages/server/world';
import { encode, makeZone } from '../../src/engine/world';
import { Terrain, defaults } from '../../src/engine/terrain';
import { settings } from '../../src/engine/generator';
import { combine, initialRoles } from '../packages/shared/permissions';
import type { Grant } from '../packages/shared/deployment';
import { intentTimeoutTicks, movement, Op, Reader, readMove } from '../packages/shared/protocol';

const repoRoot = resolve(import.meta.dir, '../..');

function stageRuntime(targetDir: string) {
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(repoRoot, 'src/scripting/lua/engine/scene.lua'), join(targetDir, 'scene.lua'));
  cpSync(join(repoRoot, 'src/scripting/lua'), join(targetDir, 'lua'), { recursive: true });
  copyFileSync(join(repoRoot, 'node_modules/wasmoon/dist/glue.wasm'), join(targetDir, 'glue.wasm'));
}

const testLib = () => ({
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
});

test('direction intent survives batched delivery, acknowledges, expires, stops, and respects authority', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inkforge-movement-pipeline-'));
  let world: World | undefined;
  try {
    const runtimeDir = join(dir, 'runtime');
    stageRuntime(runtimeDir);
    const grid = { ...defaults, width: 32, depth: 32 };
    const terrain = new Terrain(grid);
    terrain.heights.fill(0);
    terrain.materials.fill(0);
    const zone = makeZone('movement_pipeline', testLib(), grid, settings, terrain);
    zone.id = 'movement_pipeline';
    await Bun.write(join(dir, 'movement_pipeline.inkforge'), encode(zone));
    world = await World.load(
      { id: zone.id, file: 'movement_pipeline.inkforge' },
      { runtimeDir, worldsDir: dir, database: join(dir, 'zone.sqlite') },
    );

    const sentToServer: Uint8Array[] = [];
    const sentToClient: Uint8Array[] = [];
    const grant: Grant = {
      lease: 'movement-test-lease',
      account: 'walker',
      state: { zone: zone.id },
      access: combine(initialRoles, [], {}),
    };
    const participant = new Participant(
      grant,
      world,
      1,
      (packet) => sentToClient.push(packet.slice()),
      () => {},
    );
    world.attach(participant);
    sentToClient.length = 0;

    const session = {
      resources: { catalog: () => undefined },
      leave: () => {},
      playerAppearance: null,
    } as unknown as Session;
    const client = new Multiplayer(session, { name: 'integration', url: 'http://localhost' });
    const socket = {
      readyState: 1,
      bufferedAmount: 0,
      send: (bytes: Uint8Array) => sentToServer.push(bytes.slice()),
      close: () => {},
    };
    const start = { ...participant.avatar };
    const clientSim = {
      player: { x: start.x, y: start.y, z: start.z },
      speed: world.sim.speed,
      zone: world.sim.zone,
      scene: world.sim.scene,
      goal: undefined as { x: number; y: number; z: number } | undefined,
    };
    Object.assign(client as unknown as Record<string, unknown>, {
      ready: true,
      ws: socket,
      sim: clientSim,
      self: participant.avatar.id,
      capabilities: grant.access,
    });

    const deliverClientBatch = () => {
      for (const bytes of sentToServer.splice(0)) world!.receive(participant, new Reader(bytes));
    };
    const receive = (bytes: Uint8Array) =>
      (client as unknown as { packet(r: Reader): void }).packet(new Reader(bytes));
    const deliverLatestServerState = () => {
      for (const bytes of sentToClient) if (bytes[1] === Op.Pong) receive(bytes);
      const latest = [...sentToClient].reverse().find((bytes) => bytes[1] === Op.Player);
      if (latest) receive(latest);
      sentToClient.length = 0;
    };

    // A 150 ms delivery cadence batches three 20 Hz renewals. The authoritative
    // player should still move continuously between those delivery points.
    const ackJumps: number[] = [];
    let priorAck = 0;
    client.setDirection(1, 0);
    for (let frame = 0; frame < 12; frame++) {
      client.update(1 / 20);
      if (frame % 3 === 2) deliverClientBatch();
      world.tick();
      if (participant.avatar.ack > priorAck + 1) ackJumps.push(participant.avatar.ack - priorAck);
      priorAck = participant.avatar.ack;
      deliverLatestServerState();
      if (frame >= 2) {
        expect(participant.avatar.moving).toBe(true);
        expect(clientSim.player.x).toBeCloseTo(participant.avatar.x, 4);
      }
    }
    deliverClientBatch();
    const held = Math.abs(participant.avatar.x - start.x);
    expect(held).toBeGreaterThan(world.sim.speed * 0.35);
    expect(participant.avatar.ack).toBeGreaterThan(0);
    expect(ackJumps.some((jump) => jump > 1)).toBe(true);
    expect(client.networkDiagnostics.pendingInputs).toBe(0);
    expect(client.networkDiagnostics.rttMs).toBeGreaterThan(0);

    // One direction packet followed by a client stall is bounded by the server
    // intent lease; no movement continues indefinitely after renewals stop.
    client.setDirection(0, 0);
    client.update(1 / 20);
    deliverClientBatch();
    world.tick();
    const stoppedAt = participant.avatar.x;
    client.setDirection(1, 0);
    client.update(1 / 20);
    deliverClientBatch();
    world.tick();
    for (let i = 0; i < intentTimeoutTicks + 3; i++) world.tick();
    const expiredAt = participant.avatar.x;
    for (let i = 0; i < 3; i++) world.tick();
    expect(expiredAt - stoppedAt).toBeCloseTo((world.sim.speed * intentTimeoutTicks) / 20, 4);
    expect(participant.avatar.x).toBeCloseTo(expiredAt, 5);

    // Explicit stop clears a held direction immediately, including queued input.
    client.setDirection(1, 0);
    client.update(1 / 20);
    deliverClientBatch();
    world.tick();
    client.cancelMovement();
    client.update(1 / 20);
    deliverClientBatch();
    world.tick();
    const stopX = participant.avatar.x;
    for (let i = 0; i < 3; i++) world.tick();
    expect(participant.avatar.x).toBeCloseTo(stopX, 5);
    expect(participant.avatar.moving).toBe(false);
    deliverLatestServerState();

    // One frame spans three prediction ticks. The server consumes the latest
    // direction once, without applying the batched commands as extra speed.
    const beforeHitch = clientSim.player;
    client.setDirection(-1, 1);
    client.update(0.15);
    expect(client.networkDiagnostics.pendingInputs).toBe(3);
    expect(
      Math.hypot(clientSim.player.x - beforeHitch.x, clientSim.player.z - beforeHitch.z),
    ).toBeCloseTo(world.sim.speed * 0.15);
    deliverClientBatch();
    world.tick();
    expect(
      Math.hypot(participant.avatar.x - beforeHitch.x, participant.avatar.z - beforeHitch.z),
    ).toBeCloseTo(world.sim.speed / 20);
    deliverLatestServerState();
    expect(client.networkDiagnostics.pendingInputs).toBe(0);
    client.cancelMovement();

    // Click-to-move keeps its finite step semantics; changing to directional
    // input clears the destination and the following command is a direction.
    clientSim.goal = { x: participant.avatar.x + 3, y: participant.avatar.y, z: participant.avatar.z };
    client.update(1 / 20);
    const stepPacket = sentToServer.at(-1)!;
    expect(readMove(new Reader(stepPacket)).kind).toBe('step');
    deliverClientBatch();
    world.tick();
    deliverLatestServerState();
    client.setDirection(0, 1);
    client.update(1 / 20);
    expect(clientSim.goal).toBeUndefined();
    expect(readMove(new Reader(sentToServer.at(-1)!)).kind).toBe('direction');
    deliverClientBatch();
    world.tick();
    deliverLatestServerState();
    client.cancelMovement();
    client.update(1 / 20);
    deliverClientBatch();
    world.tick();
    deliverLatestServerState();

    // Saturate the client's in-flight window while the connection is stalled.
    // A release still gets through, replacing queued direction intent at server.
    client.setDirection(1, 0);
    for (let i = 0; i < 16; i++) client.update(1 / 20);
    expect(client.networkDiagnostics.pendingInputs).toBe(16);
    client.cancelMovement();
    expect(readMove(new Reader(sentToServer.at(-1)!)).kind).toBe('stop');
    const beforeSaturatedStop = participant.avatar.x;
    deliverClientBatch();
    world.tick();
    expect(participant.avatar.x).toBeCloseTo(beforeSaturatedStop, 5);
    expect(participant.avatar.moving).toBe(false);
    deliverLatestServerState();

    // Server move permission remains authoritative even for a valid sequenced
    // direction command, and a teleport advances epoch to invalidate old intent.
    const beforeDenied = participant.avatar.x;
    const allowed = participant.grant.access;
    participant.grant.access = combine(initialRoles, [], { 'server.move': false });
    const deniedSeq = participant.seq + 1;
    world.receive(
      participant,
      new Reader(
        movement({ seq: deniedSeq, x: 1, z: 0, kind: 'direction', epoch: participant.avatar.epoch }),
      ),
    );
    world.tick();
    expect(participant.avatar.x).toBeCloseTo(beforeDenied, 5);
    participant.grant.access = allowed;
    world.receive(
      participant,
      new Reader(
        movement({
          seq: participant.seq + 1,
          x: 1,
          z: 0,
          kind: 'direction',
          epoch: participant.avatar.epoch,
        }),
      ),
    );
    world.tick();
    expect(participant.avatar.moving).toBe(true);
    const preTeleportEpoch = participant.avatar.epoch;
    expect(
      world.teleportPlayerLocal('walker', {
        zone: zone.id,
        point: { x: start.x + 2, y: 0, z: start.z },
      }),
    ).toBe(true);
    expect(participant.avatar.epoch).toBe(preTeleportEpoch + 1);
    expect(participant.directionIntent).toBeUndefined();
    const teleportX = participant.avatar.x;
    const oldEpochAck = participant.seq + 1;
    world.receive(
      participant,
      new Reader(
        movement({
          seq: oldEpochAck,
          x: 1,
          z: 0,
          kind: 'direction',
          epoch: preTeleportEpoch,
        }),
      ),
    );
    world.tick();
    expect(participant.avatar.x).toBeCloseTo(teleportX, 5);
    expect(participant.avatar.ack).toBe(oldEpochAck);
    deliverLatestServerState();
    expect(client.renderPlayer?.x).toBeCloseTo(teleportX, 5);
    expect(client.localSpeed).toBe(0);

    // If the gateway rejects a transfer, resume the same ordered input stream.
    const moveNext = () =>
      new Reader(
        movement({
          seq: participant.seq + 1,
          x: 1,
          z: 0,
          kind: 'direction',
          epoch: participant.avatar.epoch,
        }),
      );
    world.receive(participant, moveNext());
    world.invalidateMovement(participant);
    world.receive(participant, moveNext(), true);
    world.tick();
    expect(participant.avatar.x).toBeCloseTo(teleportX, 5);
    expect(participant.avatar.ack).toBe(participant.seq);
    world.receive(participant, moveNext());
    world.tick();
    expect(participant.avatar.x).toBeGreaterThan(teleportX);
    client.dispose();
  } finally {
    world?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
