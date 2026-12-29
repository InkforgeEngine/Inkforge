import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Network, UI_CHANNEL } from '../Server/packages/shared/network';
import { Reader, Writer, Op } from '../Server/packages/shared/protocol';
import { ENGINE_INFO } from '../src/config';
import { Simulation } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import { UiManager } from '../src/engine/ui/manager';
import { makeZone } from '../src/engine/world';
import { entity } from '../src/engine/scene';
import { collection, resourceId, sha256, type Descriptor } from '../src/resources/catalog';
import { Resources } from '../src/resources/resolver';
import { createClock } from '../src/scripting/clock';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import type { UiControlMessage } from '../src/ui/declarative/contracts';
import { ClientUiRuntime } from '../src/ui/declarative/runtime';
import { uiStore } from '../src/ui/declarative/store';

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

function makeTestZone() {
  return makeZone(
    'UiRuntimeTest',
    {
      surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 64, depth: 64 },
  );
}

afterEach(() => {
  uiStore.reset();
});

describe('UiManager lifecycle, ownership, coalescing, proximity, and late join', () => {
  test('owner isolation, generation replacement, and stale action rejection', () => {
    const sent: Array<{ target: 'all' | string; message: UiControlMessage }> = [];
    const manager = new UiManager({
      onControl: (target, message) => sent.push({ target, message }),
      resolveActions: () => ({
        cast: { id: 'cast', payload: { count: { type: 'integer', required: true, min: 1, max: 5 } } },
      }),
    });

    const a1 = manager.open({
      ownerKey: 'scriptA',
      docRef: 'demo:ui/panel',
      name: 'hud',
      mode: 'hud',
      target: 'all',
      authoritative: true,
      state: { v: 1 },
    }, 1000);
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;

    const b1 = manager.open({
      ownerKey: 'scriptB',
      docRef: 'demo:ui/panel',
      name: 'hud',
      mode: 'hud',
      target: 'all',
      authoritative: true,
      state: { v: 2 },
    }, 1000);
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;

    // Script A cannot patch or close Script B's instance even with the same authored name.
    expect(manager.patch(b1.instance.handle, 'scriptA', { v: 99 }, 1200).ok).toBe(false);
    expect(manager.close(b1.instance.handle, 'scriptA')).toBe(false);

    // Reopening Script A's named instance closes gen 1 and creates a new generation.
    const a2 = manager.open({
      ownerKey: 'scriptA',
      docRef: 'demo:ui/panel',
      name: 'hud',
      mode: 'hud',
      target: 'all',
      authoritative: true,
      state: { v: 10 },
    }, 1200);
    expect(a2.ok).toBe(true);
    if (!a2.ok) return;
    expect(a2.instance.generation).toBeGreaterThan(a1.instance.generation);

    // Stale handle & stale action generation are rejected.
    expect(manager.patch(a1.instance.handle, 'scriptA', { v: 42 }, 1400).ok).toBe(false);
    expect(
      manager.handleAction('alice', {
        instanceId: a1.instance.instanceId,
        generation: a1.instance.generation,
        action: 'cast',
        payload: { count: 1 },
      }).ok,
    ).toBe(false);

    // Current generation validates typed action payload.
    expect(
      manager.handleAction('alice', {
        instanceId: a2.instance.instanceId,
        generation: a2.instance.generation,
        action: 'cast',
        payload: { count: 9 },
      }).ok,
    ).toBe(false);
    expect(
      manager.handleAction('alice', {
        instanceId: a2.instance.instanceId,
        generation: a2.instance.generation,
        action: 'cast',
        payload: { count: 2 },
      }).ok,
    ).toBe(true);
  });

  test('10 Hz patch coalescing preserves latest values and never crosses close/set lifecycle ops', () => {
    const sent: UiControlMessage[] = [];
    const manager = new UiManager({
      onControl: (_t, msg) => sent.push(msg),
    });

    const opened = manager.open({
      ownerKey: 'rush',
      docRef: 'rush:ui/hud',
      name: 'main',
      mode: 'hud',
      target: 'all',
      authoritative: true,
      state: { lit: 0, msg: 'start' },
    }, 1000);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const h = opened.instance.handle;

    // Within 100ms window: updates coalesce into a single pending patch.
    manager.patch(h, 'rush', { lit: 1, msg: 'one' }, 1010);
    manager.patch(h, 'rush', { lit: 2 }, 1020);
    manager.patch(h, 'rush', { msg: 'two' }, 1030);
    expect(sent.length).toBe(1); // Only 'open' so far.

    manager.tick(1050);
    expect(sent.length).toBe(1);

    manager.tick(1105);
    expect(sent.length).toBe(2);
    expect(sent[1]).toEqual({
      op: 'patch',
      instanceId: opened.instance.instanceId,
      generation: opened.instance.generation,
      patch: { lit: 2, msg: 'two' },
    });

    // Pending patch is discarded when `set` replaces state atomically.
    manager.patch(h, 'rush', { lit: 3 }, 1120);
    manager.set(h, 'rush', { lit: 0, msg: 'reset' }, 1130);
    manager.tick(1300);
    expect(sent.length).toBe(3);
    expect(sent[2].op).toBe('set');
  });

  test('late join receives broadcast HUD but NOT another player private modal; playerLeft cleans up', () => {
    const manager = new UiManager({});
    manager.open({
      ownerKey: 'world',
      docRef: 'rush:ui/hud',
      name: 'hud',
      mode: 'hud',
      target: 'all',
      authoritative: true,
      state: { lit: 1 },
    });
    manager.open({
      ownerKey: 'crucible',
      docRef: 'cinder:ui/crucible',
      name: 'workbench',
      mode: 'modal',
      target: 'alice',
      authoritative: true,
      state: { heat: 3 },
    });

    const bobSnap = manager.snapshotForPlayer('bob');
    expect(bobSnap.map((s) => s.docRef)).toEqual(['rush:ui/hud']);

    const aliceSnap = manager.snapshotForPlayer('alice');
    expect(aliceSnap.map((s) => s.docRef).sort()).toEqual(['cinder:ui/crucible', 'rush:ui/hud']);

    manager.playerLeft('alice');
    expect(manager.snapshotForPlayer('alice').map((s) => s.docRef)).toEqual(['rush:ui/hud']);
  });

  test('proximity policy open-only vs continuous', () => {
    let inRange = true;
    const manager = new UiManager({
      checkProximity: () => inRange,
    });

    const openOnly = manager.open({
      ownerKey: 'bench',
      docRef: 'demo:ui/bench',
      name: 'oo',
      mode: 'modal',
      target: 'alice',
      entityId: 'e1',
      proximityPolicy: 'open-only',
      authoritative: true,
    });
    const cont = manager.open({
      ownerKey: 'bench',
      docRef: 'demo:ui/bench',
      name: 'cc',
      mode: 'modal',
      target: 'alice',
      entityId: 'e1',
      proximityPolicy: 'continuous',
      authoritative: true,
    });
    expect(openOnly.ok && cont.ok).toBe(true);
    if (!openOnly.ok || !cont.ok) return;

    inRange = false;
    expect(
      manager.handleAction('alice', {
        instanceId: openOnly.instance.instanceId,
        generation: openOnly.instance.generation,
        action: 'craft',
      }).ok,
    ).toBe(true);
    expect(
      manager.handleAction('alice', {
        instanceId: cont.instance.instanceId,
        generation: cont.instance.generation,
        action: 'craft',
      }).ok,
    ).toBe(false);
  });
});

describe('ClientUiRuntime async load race safety', () => {
  test('merges patches arriving before resource finishes loading, cancels on close, ignores stale generations', async () => {
    const yaml = `
format: 1
mode: hud
panel:
  type: panel
  children:
    - { type: text, props: { text: { bind: status } } }
`;
    const blob = new Blob([yaml], { type: 'text/yaml' });
    const sha = await sha256(blob);
    let resolveLoad!: (b: Blob) => void;
    let loadCount = 0;

    const resources = new Resources();
    const desc: Descriptor = {
      id: resourceId('demo:ui/async.yaml'),
      revision: '1',
      sha256: sha,
      size: blob.size,
      kind: 'ui',
      audience: 'client',
      dependencies: [],
    };
    resources.mount(
      collection(
        { format: 1, id: resourceId('demo:col'), revision: '1', requires: [], resources: [desc] },
        async () => {
          loadCount += 1;
          if (loadCount === 1) {
            return await new Promise<Blob>((resolve) => {
              resolveLoad = resolve;
            });
          }
          return blob;
        },
      ),
    );

    const runtime = new ClientUiRuntime({ resources });
    runtime.handleControl({
      op: 'open',
      instanceId: 's:hud',
      generation: 1,
      docRef: 'demo:ui/async.yaml',
      mode: 'hud',
      anchor: 'viewport-top',
      dismissible: false,
      passive: false,
      order: 0,
      state: { status: 'initial' },
      serverNowMs: Date.now(),
    });
    // Patch arrives while load #1 is still pending.
    runtime.handleControl({
      op: 'patch',
      instanceId: 's:hud',
      generation: 1,
      patch: { status: 'patched-while-loading' },
    });
    // Close arrives before load #1 finishes -> load #1 must be discarded!
    runtime.handleControl({ op: 'close', instanceId: 's:hud', generation: 1 });
    resolveLoad(blob);
    await Bun.sleep(20);
    expect(uiStore.getAnchorPanels('viewport-top').length).toBe(0);

    // Reopen as gen 2, patch while loading, and confirm mounted panel gets merged latest state.
    runtime.handleControl({
      op: 'open',
      instanceId: 's:hud',
      generation: 2,
      docRef: 'demo:ui/async.yaml',
      mode: 'hud',
      anchor: 'viewport-top',
      dismissible: false,
      passive: false,
      order: 0,
      state: { status: 'gen2' },
      serverNowMs: Date.now(),
    });
    runtime.handleControl({
      op: 'patch',
      instanceId: 's:hud',
      generation: 2,
      patch: { status: 'gen2-merged' },
    });
    // Local open cannot overwrite authoritative instance.
    runtime.handleLocalControl({
      op: 'open',
      instanceId: 's:hud',
      generation: 99,
      docRef: 'demo:ui/async.yaml',
      mode: 'hud',
      anchor: 'viewport-top',
      dismissible: false,
      passive: false,
      order: 0,
      state: { status: 'spoofed' },
      serverNowMs: Date.now(),
    });
    await Bun.sleep(20);
    const panels = uiStore.getAnchorPanels('viewport-top');
    expect(panels.length).toBe(1);
    expect(panels[0].replicatedState.status).toBe('gen2-merged');
    expect(panels[0].authoritative).toBe(true);
    runtime.reset();
  });
});

describe('Simulation + Lua GUI parity & reserved channel security', () => {
  test('standalone Lua GUI lifecycle, action dispatch, entity cleanup, and restricted script isolation', async () => {
    const { bridge, clock } = await makeBridge();
    const zone = makeTestZone();
    const hostEntity = entity('PanelOwner', { x: 2, y: 0, z: 2 });
    hostEntity.scripts = [
      {
        script: 'panel.lua',
        props: {},
      },
    ];
    zone.scripts['panel.lua'] = {
      source: `
return {
  OnReady = function(self)
    self.count = 0
    self.handle = GUI.Mount("demo:ui/counter", {
      instance = "counter",
      anchor = "viewport-top",
      state = { count = 0 },
      onAction = function(actor, action, payload)
        if action == "inc" then
          self.count = self.count + (payload.step or 1)
          GUI.Patch(self.handle, { count = self.count })
        end
      end,
    })
    GUI.SetHud({ vitals = false })
    GUI.Feedback("Ready", "info")
  end,
}
`,
      defaults: {},
      profile: 'project',
      audience: 'server',
    };
    const restrictedEntity = entity('Restricted', { x: 4, y: 0, z: 2 });
    restrictedEntity.scripts = [{ script: 'restricted.lua', props: {} }];
    zone.scripts['restricted.lua'] = {
      source: `return { OnReady = function(self) assert(GUI == nil, "restricted must not see GUI") end }`,
      defaults: {},
      profile: 'restricted',
      audience: 'client',
    };
    zone.entities.push(hostEntity, restrictedEntity);

    const emitted: UiControlMessage[] = [];
    const feedbacks: string[] = [];
    const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      localActorId: 'player:local',
      onUiControl: (_t, msg) => emitted.push(msg),
      onFeedback: (evt) => feedbacks.push(evt.text),
      resolveUiActions: () => ({
        inc: { id: 'inc', payload: { step: { type: 'integer', min: 1, max: 5 } } },
      }),
    });

    const openMsg = emitted.find((m) => m.op === 'open');
    expect(openMsg && openMsg.op === 'open').toBe(true);
    if (!openMsg || openMsg.op !== 'open') return;
    expect(feedbacks).toContain('Ready');
    expect(sim.getHudConfig().vitals).toBe(false);

    // Trigger validated action.
    expect(
      sim.handleUiAction('player:local', {
        instanceId: openMsg.instanceId,
        generation: openMsg.generation,
        action: 'inc',
        payload: { step: 3 },
      }),
    ).toBe(true);
    expect(sim.ui.getInstance(openMsg.instanceId)?.state.count).toBe(3);

    // Disposing simulation closes all instances cleanly.
    sim.dispose();
    expect(emitted.some((m) => m.op === 'close' && m.instanceId === openMsg.instanceId)).toBe(true);
  });

  test('Network rejects authored ink:ui channel config and enforces canChannel predicate', () => {
    expect(
      () => new Network('server', [], () => {}, { [UI_CHANNEL]: ['action'] }),
    ).toThrow(/reserved system channel/i);

    const received: string[] = [];
    const net = new Network('server', [], () => {}, {}, undefined, undefined, (name, event) => {
      received.push(`${name}:${event}`);
      return true;
    });
    const packet = new Writer(Op.Channel)
      .str(UI_CHANNEL, 64)
      .str('action', 64)
      .u32(0)
      .u8(0)
      .str('{}', 8192)
      .finish();
    // Denied by predicate
    net.receive(new Reader(packet), 'player', () => false, () => false);
    expect(received.length).toBe(0);
    // Allowed by predicate (e.g. server.interact without server.channels)
    net.receive(new Reader(packet), 'player', () => false, (name) => name === UI_CHANNEL);
    expect(received).toEqual(['ink:ui:action']);
  });
});
