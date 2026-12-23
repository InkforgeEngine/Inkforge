import { expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { World, Participant } from '../packages/server/world';
import { HostedAiDiagnosticsManager } from '../packages/server/aiDiagnostics';
import { encode, makeZone } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { Terrain, defaults } from '../../src/engine/terrain';
import { settings } from '../../src/engine/generator';
import { parseAiDefinitions } from '../../src/engine/ai/definitions';
import { canInspectHostedAi, combine, initialRoles } from '../packages/shared/permissions';
import type { Grant } from '../packages/shared/deployment';
import { channel as encodeChannel } from '../packages/shared/network';
import { Op, Reader } from '../packages/shared/protocol';
import { readNode } from '../packages/shared/entity';
import {
  AI_DIAG_CHANNEL,
  MAX_AI_DIAG_MESSAGE_BYTES,
  MAX_AI_DIAG_SNAPSHOT_BYTES,
  aiDiagnosticByteLength,
  aiDiagnosticMessageByteLength,
  boundAiDiagnosticSnapshot,
  type AiDiagnosticServerMessage,
  type AiDiagnosticSnapshot,
} from '../../src/engine/ai/diagnosticsContract';
import { HostedAiDiagnosticProvider, type HostedDiagnosticsTransport } from '../../src/multiplayer/hostedDiagnosticsProvider';
import { Network, WORLD_OWNER_ID } from '../packages/shared/network';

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

function makeParticipant(
  world: World,
  id: number,
  account: string,
  access: Grant['access'],
  lease = `lease-${id}`,
  canSend = () => true,
) {
  const packets: Uint8Array[] = [];
  const controls: AiDiagnosticServerMessage[] = [];
  const rawControls: string[] = [];
  const grant: Grant = {
    lease,
    account,
    state: { zone: world.content.zone.id },
    access,
  };
  const participant = new Participant(
    grant,
    world,
    id,
    (data) => packets.push(data.slice()),
    () => {},
    (ctrl) => {
      rawControls.push(ctrl);
      controls.push(JSON.parse(ctrl) as AiDiagnosticServerMessage);
    },
    canSend,
  );
  return { participant, packets, controls, rawControls };
}

test('permission helper honors developer.ai.inspect, developer.debug, admin wildcard, and explicit deny', () => {
  const player = combine(initialRoles, [], {});
  const gm = combine(initialRoles, ['gm'], {});
  const admin = combine(initialRoles, ['admin'], {});
  const devInspect = combine(initialRoles, [], { 'developer.ai.inspect': true });
  const devDebug = combine(initialRoles, [], { 'developer.debug': true });
  const adminDenied = combine(initialRoles, ['admin'], { 'developer.ai.inspect': false });
  const debugDenied = combine(initialRoles, [], { 'developer.debug': true, 'developer.ai.inspect': false });
  const channelsDenied = combine(initialRoles, [], {
    'server.channels': false,
    'developer.ai.inspect': true,
  });

  expect(canInspectHostedAi(player)).toBe(false);
  expect(canInspectHostedAi(gm)).toBe(false);
  expect(canInspectHostedAi(admin)).toBe(true);
  expect(canInspectHostedAi(devInspect)).toBe(true);
  expect(canInspectHostedAi(devDebug)).toBe(true);
  expect(canInspectHostedAi(adminDenied)).toBe(false);
  expect(canInspectHostedAi(debugDenied)).toBe(false);
  expect(canInspectHostedAi(channelsDenied)).toBe(false);
});

test('reserved ink:ai_diag channel cannot be configured or registered by authored scripts', () => {
  expect(() => new Network('server', [], () => {}, { [AI_DIAG_CHANNEL]: ['list'] })).toThrow(/Reserved/i);
  const net = new Network('server', [], () => {});
  expect(() => net.host(WORLD_OWNER_ID, 'allow', 0, AI_DIAG_CHANNEL, 'list')).toThrow(/Reserved/i);
  expect(() => net.allowChannel(AI_DIAG_CHANNEL, 'list')).toThrow(/Reserved/i);
  const actor = entity('Actor', { x: 0, z: 0 });
  const bound = new Network('server', [actor], () => {});
  expect(() => bound.host(actor.id, 'emit', 0, AI_DIAG_CHANNEL, 'snapshot', {})).toThrow(/Reserved/i);
  expect(() => bound.host(actor.id, 'emit', 0, 'workshop:channels', 'ping', {})).not.toThrow();
  expect(() =>
    new Network('client', [], () => {}).host(WORLD_OWNER_ID, 'request', 0, AI_DIAG_CHANNEL, 'list', {}),
  ).toThrow(/Reserved/i);
});

test('hosted diagnostics lifecycle: capture, multi-observer, privacy, revocation, limits, transfer, unload, dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inkforge-hosted-diag-'));
  let world: World | undefined;
  let manager: HostedAiDiagnosticsManager | undefined;
  try {
    const runtimeDir = stageRuntime(join(dir, 'runtime'));
    const zoneId = 'hosted_diag_zone';
    const grid = { ...defaults, width: 32, depth: 32 };
    const terrain = new Terrain(grid);
    terrain.heights.fill(0);
    terrain.materials.fill(0);
    const zone = makeZone(zoneId, testLib(), grid, settings, terrain);
    zone.id = zoneId;
    zone.ai = parseAiDefinitions(
      {
        actions: {
          PatrolWait: {
            name: 'Patrol wait',
            target: { kind: 'self' },
            scoring: { base: 20, considerations: [] },
            steps: [{ kind: 'wait', seconds: 0.15 }],
          },
          AltWait: {
            name: 'Alt wait',
            target: { kind: 'self' },
            scoring: { base: 8, considerations: [] },
            steps: [{ kind: 'wait', seconds: 0.15 }],
          },
        },
        behaviours: {
          patrol: { actions: [{ action: 'PatrolWait' }, { action: 'AltWait' }] },
        },
      },
      'zone.ai',
    );
    const npcA = entity('Guard Alpha', { x: 10, y: 0, z: 10 });
    npcA.ai = { enabled: true, behaviour: 'patrol', decisionCooldown: 0.1 };
    const npcB = entity('Guard Beta', { x: 16, y: 0, z: 10 });
    npcB.ai = { enabled: true, behaviour: 'patrol', decisionCooldown: 0.1 };
    zone.entities.push(npcA, npcB);
    await Bun.write(join(dir, `${zoneId}.inkforge`), encode(zone));

    manager = new HostedAiDiagnosticsManager({
      serverNode: 'node-test-1',
      maxObserversPerAgent: 2,
      maxTotalSubscriptionsPerZone: 3,
      rateLimitBurst: 6,
      rateLimitPerSec: 1,
      publishIntervalMs: 0,
    });
    const worlds = new Map<string, World>();

    world = await World.load(
      { id: zoneId, file: `${zoneId}.inkforge` },
      {
        runtimeDir,
        worldsDir: dir,
        database: join(dir, 'zone.sqlite'),
        onAiDiagnosticRequest: (p, evt, data) => manager!.handleRequest(p, evt, data, worlds.values()),
        onWorldUnloaded: (zid, w) => manager!.onZoneUnloaded(zid, w),
      },
    );
    worlds.set(zoneId, world);

    // 1. Capture is disabled without observers.
    for (let i = 0; i < 6; i++) world.tick();
    expect(world.sim.ai.getDiagnosticObserverCount()).toBe(0);
    expect(world.sim.ai.getDiagnostics()).toEqual({});

    const player = makeParticipant(world, 1, 'OrdinaryPlayer', combine(initialRoles, [], {}));
    const obs1 = makeParticipant(world, 2, 'InspectorOne', combine(initialRoles, [], { 'developer.ai.inspect': true }));
    const obs2 = makeParticipant(world, 3, 'InspectorTwo', combine(initialRoles, [], { 'developer.debug': true }));
    const obs3 = makeParticipant(world, 4, 'InspectorThree', combine(initialRoles, ['admin'], {}));

    world.attach(player.participant);
    world.attach(obs1.participant);
    world.attach(obs2.participant);
    world.attach(obs3.participant);

    // 2. Ordinary player cannot list or subscribe; capture stays disabled.
    world.receive(
      player.participant,
      new Reader(encodeChannel(AI_DIAG_CHANNEL, 'subscribe', { entityId: npcA.id, subscriptionId: 'sub-deny' })),
    );
    expect(player.controls.at(-1)).toMatchObject({ op: 'ai_diag', kind: 'status', status: 'denied' });
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(0);

    // 3. Authorised observer lists and subscribes via real Op.Channel packet.
    world.receive(obs1.participant, new Reader(encodeChannel(AI_DIAG_CHANNEL, 'list', { requestId: 'req-1' })));
    const listMsg = obs1.controls.at(-1);
    expect(listMsg?.kind).toBe('agents');
    if (listMsg?.kind === 'agents') {
      expect(listMsg.agents.some((a) => a.entityId === npcA.id)).toBe(true);
    }

    world.receive(
      obs1.participant,
      new Reader(encodeChannel(AI_DIAG_CHANNEL, 'subscribe', { entityId: npcA.id, subscriptionId: 'sub-1' })),
    );
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(1);

    // Tick and publish: check parity with local authoritative getDiagnostics().
    for (let i = 0; i < 6; i++) world.tick();
    const sent1 = manager.publish(Date.now(), worlds, 1.5, true);
    expect(sent1).toBe(1);
    const snapMsg1 = obs1.controls.filter((m): m is Extract<AiDiagnosticServerMessage, { kind: 'snapshot' }> => m.kind === 'snapshot').at(-1);
    expect(snapMsg1).toBeDefined();
    const hostedSnap = snapMsg1!.snapshot;
    const localDiag = world.sim.ai.getDiagnostics(npcA.id);
    expect(hostedSnap.source.kind).toBe('hosted');
    expect(hostedSnap.zoneId).toBe(zoneId);
    expect(hostedSnap.agent.config?.behaviour).toBe('patrol');
    expect(hostedSnap.agent.lastDecision?.outcomes?.length).toBe(
      (localDiag as { lastDecision?: { outcomes?: unknown[] } }).lastDecision?.outcomes?.length,
    );
    expect(aiDiagnosticByteLength(hostedSnap)).toBeLessThanOrEqual(MAX_AI_DIAG_SNAPSHOT_BYTES);
    expect(
      aiDiagnosticMessageByteLength({ op: 'ai_diag', kind: 'snapshot', snapshot: hostedSnap }),
    ).toBeLessThanOrEqual(MAX_AI_DIAG_MESSAGE_BYTES);
    expect(
      obs1.rawControls.some(
        (raw) => raw.includes('"kind":"snapshot"') && Buffer.byteLength(raw, 'utf8') > MAX_AI_DIAG_MESSAGE_BYTES,
      ),
    ).toBe(false);

    // 4. Publishing repeatedly without ticking produces zero additional AI evaluations.
    const evalsBefore = hostedSnap.agent.counters.decisions;
    manager.publish(Date.now() + 500, worlds, 1.2, true);
    const snapAfterPoll = obs1.controls.filter((m): m is Extract<AiDiagnosticServerMessage, { kind: 'snapshot' }> => m.kind === 'snapshot').at(-1)!;
    expect(snapAfterPoll.snapshot.agent.counters.decisions).toBe(evalsBefore);

    // 5. Ordinary entity replication packets contain ZERO diagnostic data.
    for (const pkt of player.packets) {
      const r = new Reader(pkt);
      if (r.op === Op.Node) {
        const decoded = readNode(r);
        expect('diagnostics' in (decoded.patch as Record<string, unknown>)).toBe(false);
        expect('lastDecision' in (decoded.patch as Record<string, unknown>)).toBe(false);
        expect('mind' in (decoded.patch as Record<string, unknown>)).toBe(false);
      }
    }
    expect(player.controls.some((m) => m.kind === 'snapshot')).toBe(false);

    // 6. Second observer shares the single agent capture; third observer hits maxObserversPerAgent=2.
    world.receive(
      obs2.participant,
      new Reader(encodeChannel(AI_DIAG_CHANNEL, 'subscribe', { entityId: npcA.id, subscriptionId: 'sub-2' })),
    );
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(2);
    world.receive(
      obs3.participant,
      new Reader(encodeChannel(AI_DIAG_CHANNEL, 'subscribe', { entityId: npcA.id, subscriptionId: 'sub-3' })),
    );
    expect(obs3.controls.at(-1)).toMatchObject({ kind: 'status', status: 'limit_reached' });

    // 7. Disconnect of obs1 leaves obs2's capture active!
    manager.onParticipantDisconnect(obs1.participant);
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(1);
    expect(world.sim.ai.getDiagnostics(npcA.id)).toBeDefined();

    // 8. Live permission revocation immediately cancels obs2's subscription and stops snapshots.
    obs2.participant.grant.access = combine(initialRoles, [], { 'developer.debug': true, 'developer.ai.inspect': false });
    manager.onParticipantAccessChanged(obs2.participant);
    expect(obs2.controls.at(-1)).toMatchObject({ kind: 'status', status: 'denied' });
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(0);
    const obs2CountBefore = obs2.controls.length;
    manager.publish(Date.now() + 1000, worlds, 1.0, true);
    expect(obs2.controls.length).toBe(obs2CountBefore);

    // 9. Rate limiting triggers status: 'rate_limited'.
    let sawRateLimited = false;
    for (let i = 0; i < 12; i++) {
      manager.handleRequest(obs3.participant, 'list', { requestId: `r-${i}` }, worlds.values());
      if (obs3.controls.at(-1)?.kind === 'status' && (obs3.controls.at(-1) as { status?: string }).status === 'rate_limited') {
        sawRateLimited = true;
        break;
      }
    }
    expect(sawRateLimited).toBe(true);

    // 9b. Rejected subscribe releases the observer's previous subscription.
    const managerLimited = new HostedAiDiagnosticsManager({
      serverNode: 'node-test-2',
      rateLimitBurst: 2,
      rateLimitPerSec: 0.0001,
      publishIntervalMs: 0,
    });
    const obsLimited = makeParticipant(world, 6, 'InspectorLimited', combine(initialRoles, ['admin'], {}));
    world.attach(obsLimited.participant);
    managerLimited.handleRequest(obsLimited.participant, 'subscribe', { entityId: npcA.id, subscriptionId: 's-1' }, worlds.values());
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(1);
    managerLimited.handleRequest(obsLimited.participant, 'subscribe', { entityId: npcB.id, subscriptionId: 's-2' }, worlds.values());
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(0);
    expect(world.sim.ai.getDiagnosticObserverCount(npcB.id)).toBe(1);
    managerLimited.handleRequest(obsLimited.participant, 'subscribe', { entityId: npcA.id, subscriptionId: 's-3' }, worlds.values());
    expect(obsLimited.controls.at(-1)).toMatchObject({
      kind: 'status',
      status: 'rate_limited',
      subscriptionId: 's-3',
    });
    expect(world.sim.ai.getDiagnosticObserverCount(npcB.id)).toBe(0);
    expect(world.sim.ai.getDiagnosticObserverCount(npcA.id)).toBe(0);
    expect(managerLimited.subscriptionCount).toBe(0);
    managerLimited.dispose(worlds.values());

    // 10. Zone transfer, entity removal, zone unload, and dispose all clean up state.
    const obs4 = makeParticipant(world, 5, 'InspectorFour', combine(initialRoles, ['admin'], {}));
    world.attach(obs4.participant);
    manager.handleRequest(obs4.participant, 'subscribe', { entityId: npcB.id, subscriptionId: 'sub-4' }, worlds.values());
    expect(world.sim.ai.getDiagnosticObserverCount(npcB.id)).toBe(1);
    manager.onParticipantZoneChange(obs4.participant);
    expect(obs4.controls.at(-1)).toMatchObject({ kind: 'status', status: 'zone_changed' });
    expect(world.sim.ai.getDiagnosticObserverCount(npcB.id)).toBe(0);

    manager.handleRequest(obs4.participant, 'subscribe', { entityId: npcB.id, subscriptionId: 'sub-5' }, worlds.values());
    world.sim.scene.nodes.delete(npcB.id);
    world.tick();
    manager.publish(Date.now() + 2000, worlds, 1.0, true);
    expect(obs4.controls.at(-1)).toMatchObject({ kind: 'status', status: 'entity_removed' });
    expect(manager.subscriptionCount).toBe(0);

    manager.handleRequest(obs4.participant, 'subscribe', { entityId: npcA.id, subscriptionId: 'sub-6' }, worlds.values());
    manager.onZoneUnloaded(zoneId, world);
    expect(obs4.controls.at(-1)).toMatchObject({ kind: 'status', status: 'unavailable' });
    expect(world.sim.ai.getDiagnosticObserverCount()).toBe(0);

    manager.dispose(worlds.values());
    expect(manager.subscriptionCount).toBe(0);
  } finally {
    world?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HostedAiDiagnosticProvider rejects stale subscription and out-of-order sequence snapshots', () => {
  let msgHandler: ((msg: AiDiagnosticServerMessage) => void) | undefined;
  let evtHandler: ((kind: 'zone_changed' | 'access_changed' | 'disconnected') => void) | undefined;
  const sent: { event: string; data: Record<string, unknown> }[] = [];
  let canInspect = true;

  const transport: HostedDiagnosticsTransport = {
    zoneId: 'zone-a',
    isReady: true,
    canInspectAi: () => canInspect,
    sendAiDiagnostic: (event, data) => sent.push({ event, data }),
    onAiDiagnostic: (fn, onEvt) => {
      msgHandler = fn;
      evtHandler = onEvt;
      return () => {};
    },
  };

  const provider = new HostedAiDiagnosticProvider(transport);
  const views: { state: string; seq?: number }[] = [];
  provider.subscribe((v) => views.push({ state: v.state, seq: v.snapshot?.sequence }));

  provider.selectAgent('agent-1');
  const sub1 = String(sent.at(-1)?.data.subscriptionId);
  const makeSnap = (subId: string, seq: number, z = 'zone-a'): AiDiagnosticSnapshot => ({
    schemaVersion: 1,
    source: { kind: 'hosted', zoneId: z },
    capturedAt: Date.now(),
    sequence: seq,
    subscriptionId: subId,
    zoneId: z,
    agent: {
      enabled: true,
      counters: {
        decisions: 0,
        deferredDecisions: 0,
        deferredAdmissions: 0,
        candidatesEvaluated: 0,
        luaFactCalls: 0,
        actionsStarted: 0,
        actionsCompleted: 0,
        actionsFailed: 0,
        actionsInterrupted: 0,
      },
    },
  });

  msgHandler!({ op: 'ai_diag', kind: 'snapshot', snapshot: makeSnap(sub1, 2) });
  expect(views.at(-1)?.seq).toBe(2);
  // Older sequence rejected.
  msgHandler!({ op: 'ai_diag', kind: 'snapshot', snapshot: makeSnap(sub1, 1) });
  expect(views.at(-1)?.seq).toBe(2);
  // Different zone rejected.
  msgHandler!({ op: 'ai_diag', kind: 'snapshot', snapshot: makeSnap(sub1, 3, 'zone-b') });
  expect(views.at(-1)?.seq).toBe(2);

  // Switch selection: stale sub1 snapshot rejected.
  provider.selectAgent('agent-2');
  const sub2 = String(sent.at(-1)?.data.subscriptionId);
  msgHandler!({ op: 'ai_diag', kind: 'snapshot', snapshot: makeSnap(sub1, 99) });
  expect(views.at(-1)?.seq).toBeUndefined();
  msgHandler!({ op: 'ai_diag', kind: 'snapshot', snapshot: makeSnap(sub2, 1) });
  expect(views.at(-1)?.seq).toBe(1);
  // A stale denial from the superseded subscription must not clear the new one.
  msgHandler!({
    op: 'ai_diag',
    kind: 'status',
    status: 'denied',
    subscriptionId: sub1,
    zoneId: 'zone-a',
  });
  expect(views.at(-1)?.state).toBe('active');
  expect(views.at(-1)?.seq).toBe(1);
  // Rate limiting the active subscribe clears the unusable subscription.
  msgHandler!({
    op: 'ai_diag',
    kind: 'status',
    status: 'rate_limited',
    subscriptionId: sub2,
    zoneId: 'zone-a',
  });
  expect(views.at(-1)?.state).toBe('error');
  expect(views.at(-1)?.seq).toBeUndefined();

  // Live permission revocation clears snapshot and marks denied.
  canInspect = false;
  evtHandler!('access_changed');
  expect(views.at(-1)?.state).toBe('denied');
  expect(views.at(-1)?.seq).toBeUndefined();

  provider.dispose();
});

test('boundAiDiagnosticSnapshot enforces MAX_AI_DIAG_SNAPSHOT_BYTES cleanly', () => {
  const hugeHistory = Array.from({ length: 32 }, (_, i) => ({
    id: i + 1,
    at: i,
    kind: 'decision' as const,
    summary: 'x'.repeat(2500),
  }));
  const raw: AiDiagnosticSnapshot = {
    schemaVersion: 1,
    source: { kind: 'hosted', zoneId: 'z' },
    capturedAt: 0,
    sequence: 1,
    zoneId: 'z',
    agent: {
      enabled: true,
      history: hugeHistory,
      counters: {
        decisions: 32,
        deferredDecisions: 0,
        deferredAdmissions: 0,
        candidatesEvaluated: 0,
        luaFactCalls: 0,
        actionsStarted: 0,
        actionsCompleted: 0,
        actionsFailed: 0,
        actionsInterrupted: 0,
      },
    },
  };
  expect(aiDiagnosticByteLength(raw)).toBeGreaterThan(MAX_AI_DIAG_SNAPSHOT_BYTES);
  const bounded = boundAiDiagnosticSnapshot(raw, MAX_AI_DIAG_SNAPSHOT_BYTES);
  expect(bounded.truncated).toBe(true);
  expect(aiDiagnosticByteLength(bounded)).toBeLessThanOrEqual(MAX_AI_DIAG_SNAPSHOT_BYTES);
});

test('diagnostic bounds account for multibyte UTF-8 and control envelope', () => {
  const multibyte = '😀'.repeat(16000);
  const raw: AiDiagnosticSnapshot = {
    schemaVersion: 1,
    source: { kind: 'hosted', zoneId: 'z' },
    capturedAt: 0,
    sequence: 1,
    zoneId: 'z',
    agent: {
      enabled: true,
      history: [{ id: 1, at: 0, kind: 'decision', summary: multibyte }],
      counters: {
        decisions: 1,
        deferredDecisions: 0,
        deferredAdmissions: 0,
        candidatesEvaluated: 0,
        luaFactCalls: 0,
        actionsStarted: 0,
        actionsCompleted: 0,
        actionsFailed: 0,
        actionsInterrupted: 0,
      },
    },
  };
  // Character count is under the snapshot limit; UTF-8 byte count is not.
  expect(JSON.stringify(raw).length).toBeLessThan(MAX_AI_DIAG_SNAPSHOT_BYTES);
  expect(aiDiagnosticByteLength(raw)).toBeGreaterThan(MAX_AI_DIAG_SNAPSHOT_BYTES);
  const bounded = boundAiDiagnosticSnapshot(raw, MAX_AI_DIAG_SNAPSHOT_BYTES);
  expect(bounded.truncated).toBe(true);
  expect(aiDiagnosticByteLength(bounded)).toBeLessThanOrEqual(MAX_AI_DIAG_SNAPSHOT_BYTES);
  const message = { op: 'ai_diag', kind: 'snapshot', snapshot: bounded } as const;
  expect(aiDiagnosticMessageByteLength(message)).toBeLessThanOrEqual(MAX_AI_DIAG_MESSAGE_BYTES);
});
