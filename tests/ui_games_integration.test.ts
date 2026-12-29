import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { Simulation } from '../src/engine/simulation';
import { decode } from '../src/engine/world';
import { createClock } from '../src/scripting/clock';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { compileUiDocument, extractUiDocumentDependencies } from '../src/ui/declarative/compiler';
import type { UiControlMessage } from '../src/ui/declarative/contracts';

const luaRoot = join(import.meta.dir, '../src/scripting/lua');
const sceneLua = readFileSync(join(luaRoot, 'engine/scene.lua'), 'utf8');
const stdlibModules: Record<string, string> = {};
(function walk(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.lua')) {
      const rel = relative(luaRoot, full).replaceAll('\\', '/');
      if (rel !== 'engine/scene.lua')
        stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
    }
  }
})(luaRoot);

async function makeBridge() {
  const bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
    { EngineInfo: ENGINE_INFO },
    {
      wasmUri: join(import.meta.dir, '../node_modules/wasmoon/dist/glue.wasm'),
      functionTimeout: 500,
      enableProxy: false,
      bindings: [jsonBindings],
    },
  );
  const clock = createClock();
  bridge.setGlobal('Clock', {
    now: clock.getClockTime,
    after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
    every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
    onTick: (f: (dt: number) => void) => clock.onTick(f),
    cancel: clock.cancelTimer,
  });
  return { bridge, clock };
}

describe('Beacon Rush & Cinderworks creator-authored UI integration', () => {
  test('Beacon Rush mounts authoritative HUD with late-join snapshot and client-local Controls Guide', async () => {
    const zone = await decode(Bun.file(join(import.meta.dir, '../public/beacon-rush.inkforge')));
    expect(zone.uiResources?.length).toBe(2);
    for (const res of zone.uiResources!) {
      const compiled = compileUiDocument(res.value, { source: res.id });
      expect(compiled.nodeCount).toBeGreaterThan(0);
    }

    // 1. Authoritative server simulation
    const { bridge, clock } = await makeBridge();
    const sent: Array<{ target: 'all' | string; message: UiControlMessage }> = [];
    const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
      side: 'server',
      clock,
      stdlibModules,
      onUiControl: (target, message) => sent.push({ target, message }),
      resolveUiActions: (docRef) => {
        const res = zone.uiResources?.find((r) => r.id === docRef);
        return res ? extractUiDocumentDependencies(res.value, res.id).actions : undefined;
      },
    });

    const hudOpen = sent.find(
      (s) => s.message.op === 'open' && s.message.docRef === 'project:ui/beacon_rush_hud',
    );
    expect(hudOpen).toBeDefined();
    expect(hudOpen!.target).toBe('all');

    const startEnt = zone.entities.find((e) => e.scripts?.some((s) => s.script === 'Rush.lua'))!;
    sim.emit(startEnt.id, 'interacted', 'alice', 'start');
    sim.update(0.05);

    const lateJoin = sim.getUiSnapshot('late_player');
    const rushSnap = lateJoin.find((s) => s.docRef === 'project:ui/beacon_rush_hud');
    expect(rushSnap).toBeDefined();
    expect(rushSnap!.state.phase).toBe('ACTIVE');
    expect(rushSnap!.state.timerVisible).toBe(true);
    expect(Number(rushSnap!.state.endsAtMs)).toBeGreaterThan(Date.now());

    // Light all stones -> victory state.
    const group = zone.entities.find((e) => e.name === 'Objectives')!;
    const stones = zone.entities.filter((e) => e.parent === group.id);
    for (const stone of stones) {
      sim.emit(stone.id, 'interacted', 'alice', 'tag');
    }
    sim.update(0.15);
    const doneSnap = sim.getUiSnapshot('late_player').find((s) => s.docRef === 'project:ui/beacon_rush_hud');
    expect(doneSnap?.state.phase).toBe('VICTORY');
    expect(doneSnap?.state.lit).toBe(stones.length);
    sim.dispose();

    // 2. Client-side simulation runs Guide.lua as non-authoritative local UI
    const clientSetup = await makeBridge();
    const localSent: UiControlMessage[] = [];
    const clientSim = new Simulation(zone, clientSetup.bridge, sceneLua, () => {}, undefined, {
      side: 'client',
      clock: clientSetup.clock,
      stdlibModules,
      localActorId: 'player:local',
      onLocalUiControl: (msg) => localSent.push(msg),
    });
    const guideOpen = localSent.find(
      (m) => m.op === 'open' && m.docRef === 'project:ui/beacon_rush_guide',
    );
    expect(guideOpen).toBeDefined();
    if (guideOpen && guideOpen.op === 'open') {
      expect(clientSim.ui.getInstance(guideOpen.instanceId)?.authoritative).toBe(false);
    }
    clientSim.dispose();
  });

  test('Cinderworks opens private Crucible modal, enforces continuous proximity, validates actions, and awards win', async () => {
    const zone = await decode(Bun.file(join(import.meta.dir, '../public/cinderworks.inkforge')));
    expect(zone.uiResources?.length).toBe(1);
    const compiled = compileUiDocument(zone.uiResources![0].value, {
      source: zone.uiResources![0].id,
    });
    expect(Object.keys(compiled.actions).sort()).toEqual(['cast', 'close', 'stoke', 'vent']);

    const { bridge, clock } = await makeBridge();
    const store = new PlayerDataStore();
    let inRange = true;
    const sent: Array<{ target: 'all' | string; message: UiControlMessage }> = [];
    const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
      side: 'server',
      clock,
      stdlibModules,
      playerData: store,
      onUiControl: (target, message) => sent.push({ target, message }),
      checkUiProximity: () => inRange,
      resolveUiActions: (docRef) => {
        const res = zone.uiResources?.find((r) => r.id === docRef);
        return res ? extractUiDocumentDependencies(res.value, res.id).actions : undefined;
      },
    });

    const crucible = zone.entities.find((e) => e.scripts?.some((s) => s.script === 'Foundry.lua'))!;
    sim.emit(crucible.id, 'interacted', 'alice', 'orders');

    const aliceOpen = sent.find(
      (s) => s.target === 'alice' && s.message.op === 'open' && s.message.docRef === 'project:ui/cinderworks_crucible',
    );
    expect(aliceOpen).toBeDefined();
    if (!aliceOpen || aliceOpen.message.op !== 'open') return;
    expect(aliceOpen.message.state.ventDisabled).toBe(true);

    // Bob joining late must NOT receive Alice's private modal.
    expect(sim.getUiSnapshot('bob')).toEqual([]);

    // Continuous proximity guard rejects out-of-range actions.
    inRange = false;
    expect(
      sim.handleUiAction('alice', {
        instanceId: aliceOpen.message.instanceId,
        generation: aliceOpen.message.generation,
        action: 'stoke',
      }),
    ).toBe(false);

    // Back in range: play a winning shift strictly through validated UI actions!
    inRange = true;
    for (const action of ['stoke', 'vent', 'cast', 'cast', 'cast', 'cast']) {
      expect(
        sim.handleUiAction('alice', {
          instanceId: aliceOpen.message.instanceId,
          generation: aliceOpen.message.generation,
          action,
        }),
      ).toBe(true);
    }
    const record = store.get('alice', 'foundry', 'world') as { wins?: number } | undefined;
    expect(record?.wins).toBe(1);
    sim.dispose();
  });
});
