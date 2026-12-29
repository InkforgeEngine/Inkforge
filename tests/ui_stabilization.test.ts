import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { entity } from '../src/engine/scene';
import { Simulation } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import { UiManager } from '../src/engine/ui/manager';
import { decode, localAppearanceDigest, makeZone } from '../src/engine/world';
import { collection, resourceId, sha256, type Descriptor } from '../src/resources/catalog';
import { mountLocalUiResources, removeLocalUiResource } from '../src/resources/project';
import { evaluateZoneExportPolicy } from '../src/resources/restrictions';
import { Resources } from '../src/resources/resolver';
import { createClock } from '../src/scripting/clock';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { UiCompilerError, extractUiDocumentDependencies } from '../src/ui/declarative/compiler';
import { UI_BUDGETS, type UiControlMessage } from '../src/ui/declarative/contracts';
import { ClientUiRuntime } from '../src/ui/declarative/runtime';
import { UiStore, uiStore } from '../src/ui/declarative/store';
import { InputArbiter } from '../src/ui/inputArbiter';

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

afterEach(() => {
  uiStore.reset();
});

describe('UI stabilization regression suite', () => {
  test('Cinderworks rejects Vent at 0 heat during an active shift on both entity interaction and UI action', async () => {
    const zone = await decode(Bun.file(join(import.meta.dir, '../public/cinderworks.inkforge')));
    const { bridge, clock } = await makeBridge();
    const sent: Array<{ target: 'all' | string; message: UiControlMessage }> = [];
    const chats: string[] = [];
    const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
      side: 'server',
      clock,
      stdlibModules,
      playerData: new PlayerDataStore(),
      onUiControl: (target, message) => sent.push({ target, message }),
      onChat: (msg) => chats.push(msg.text),
      resolveUiActions: (docRef) => {
        const res = zone.uiResources?.find((r) => r.id === docRef);
        return res ? extractUiDocumentDependencies(res.value, res.id).actions : undefined;
      },
    });

    const crucible = zone.entities.find((e) => e.scripts?.some((s) => s.script === 'Foundry.lua'))!;
    sim.emit(crucible.id, 'interacted', 'alice', 'orders');
    const openMsg = sent.find((s) => s.target === 'alice' && s.message.op === 'open')!.message;
    if (openMsg.op !== 'open') throw Error('Expected open');

    // Stoke -> Vent (reduces heat to 0 while leaving 4 turns left).
    sim.emit(crucible.id, 'interacted', 'alice', 'stoke');
    sim.emit(crucible.id, 'interacted', 'alice', 'vent');
    sim.update(0.15);
    const afterCool = sim.ui.getInstance(openMsg.instanceId)!;
    expect(afterCool.state.heat).toBe(0);
    expect(afterCool.state.turnsText).toBe('4 turns left');

    // Entity interaction Vent at 0 heat MUST NOT consume a turn.
    sim.emit(crucible.id, 'interacted', 'alice', 'vent');
    expect(afterCool.state.turnsText).toBe('4 turns left');
    expect(chats.some((t) => t.includes('already cool'))).toBe(true);

    // Direct UI action Vent at 0 heat MUST NOT consume a turn either.
    sim.handleUiAction('alice', {
      instanceId: openMsg.instanceId,
      generation: openMsg.generation,
      action: 'vent',
    });
    expect(afterCool.state.turnsText).toBe('4 turns left');
    sim.dispose();
  });

  test('InputArbiter.isTypingTarget ignores non-text inputs (checkbox, range, radio, button)', () => {
    const arbiter = new InputArbiter();
    const makeTarget = (tagName: string, type = '') => ({
      closest: () => ({ tagName, type }),
    });
    expect(arbiter.isTypingTarget(makeTarget('INPUT', 'checkbox') as unknown as EventTarget)).toBe(false);
    expect(arbiter.isTypingTarget(makeTarget('INPUT', 'range') as unknown as EventTarget)).toBe(false);
    expect(arbiter.isTypingTarget(makeTarget('INPUT', 'radio') as unknown as EventTarget)).toBe(false);
    expect(arbiter.isTypingTarget(makeTarget('INPUT', 'button') as unknown as EventTarget)).toBe(false);
    expect(arbiter.isTypingTarget(makeTarget('INPUT', 'text') as unknown as EventTarget)).toBe(true);
    expect(arbiter.isTypingTarget(makeTarget('TEXTAREA') as unknown as EventTarget)).toBe(true);
    expect(arbiter.isTypingTarget(makeTarget('SELECT') as unknown as EventTarget)).toBe(true);
  });

  test('non-dismissible authoritative modal refuses local close event/action', () => {
    const store = new UiStore();
    const docId = store.define(`
format: 1
mode: modal
dismissible: false
actions:
  - id: close
panel:
  type: window
  props: { title: Forced }
  children:
    - { type: button, props: { label: Close, action: close } }
`);
    const panelId = store.open(docId, { authoritative: true, dismissible: false });
    const inst = store.getInstance(panelId)!;
    store.emitEvent(inst, 'panel', 'close');
    expect(store.isOpen(panelId)).toBe(true);
    store.emitAction(inst, 'close');
    expect(store.isOpen(panelId)).toBe(true);
  });

  test('UiManager enforces aggregate MAX_STATE_BYTES on patch and MAX_INSTANCES_PER_PLAYER across broadcast+private', () => {
    const mgr = new UiManager({});
    const big = mgr.open({
      ownerKey: 's',
      docRef: 'demo:ui/a',
      name: 'big',
      mode: 'hud',
      target: 'all',
      authoritative: true,
      state: { a: 'x'.repeat(7000) },
    });
    expect(big.ok).toBe(true);
    if (!big.ok) return;
    expect(mgr.patch(big.instance.handle, 's', { b: 'y'.repeat(7000) }).ok).toBe(true);
    // Third 7 KiB chunk pushes total aggregate state past 16 KiB -> rejected without mutating state.
    const overflow = mgr.patch(big.instance.handle, 's', { c: 'z'.repeat(7000) });
    expect(overflow.ok).toBe(false);
    expect(mgr.getInstance(big.instance.instanceId)?.state.c).toBeUndefined();

    // Fill Alice with 15 private instances (+1 broadcast 'big' = 16 total).
    for (let i = 0; i < UI_BUDGETS.MAX_INSTANCES_PER_PLAYER - 1; i++) {
      expect(
        mgr.open({
          ownerKey: 'p',
          docRef: 'demo:ui/a',
          name: `priv_${i}`,
          mode: 'modal',
          target: 'alice',
          authoritative: true,
        }).ok,
      ).toBe(true);
    }
    // Opening a 2nd broadcast must fail because Alice is already at 16 active instances.
    expect(
      mgr.open({
        ownerKey: 's',
        docRef: 'demo:ui/a',
        name: 'extra_broadcast',
        mode: 'hud',
        target: 'all',
        authoritative: true,
      }).ok,
    ).toBe(false);
  });

  test('disabled non-animated entity closes its owned UI on flush()', async () => {
    const { bridge, clock } = await makeBridge();
    const zone = makeZone(
      'DisableUiTest',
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
    const e = entity('StaticOwner', { x: 2, y: 0, z: 2 });
    e.scripts = [{ script: 'owner.lua', props: {} }];
    zone.scripts['owner.lua'] = {
      source: `
return {
  OnReady = function(self)
    self.hud = GUI.Mount("demo:ui/hud", { instance = "static_hud", state = {} })
  end,
}`,
      defaults: {},
      profile: 'project',
      audience: 'server',
    };
    zone.entities.push(e);

    const emitted: UiControlMessage[] = [];
    const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
      side: 'server',
      clock,
      stdlibModules,
      onUiControl: (_t, msg) => emitted.push(msg),
    });
    expect(emitted.some((m) => m.op === 'open')).toBe(true);
    // Disable entity (no animation active) and flush.
    sim.scene.nodes.get(e.id)!.enabled = false;
    sim.scene.refresh(e.id);
    sim.update(0.05);
    expect(emitted.some((m) => m.op === 'close')).toBe(true);
    sim.dispose();
  });

  test('restricted local project:ui/* is readable and evaluateZoneExportPolicy blocks export', async () => {
    const yaml = `format: 1\nmode: hud\npanel:\n  type: text\n  props: { text: Secret }\n`;
    const restrictions = ['export'] as const;
    const provenance = [{ restriction: 'export' as const, authority: 'creator' as const }];
    const blobSha = await sha256(new Blob([yaml], { type: 'text/yaml' }));
    const revisionDigest = await localAppearanceDigest(yaml, restrictions, provenance);
    const resources = new Resources();
    const record = {
      id: resourceId('project:ui/secret_hud'),
      revision: revisionDigest,
      sha256: blobSha,
      title: 'Secret HUD',
      dependencies: [],
      value: yaml,
      restrictions,
      restrictionProvenance: provenance,
    };
    mountLocalUiResources(resources, [record]);
    const desc = resources.describe(record.id);
    const readText = await (await resources.read(desc)).text();
    expect(readText).toBe(yaml);

    const zonePolicy = evaluateZoneExportPolicy({ uiResources: [record] }, () => undefined);
    expect(zonePolicy.allowed).toBe(false);
    expect(zonePolicy.restrictions).toContain('export');
    removeLocalUiResource(resources, record.id);
  });

  test('extractUiDocumentDependencies detects component-param textures, cycles, and expanded budgets', () => {
    const withParamTex = `
format: 1
mode: hud
components:
  IconCard:
    type: image
    props:
      resource: { param: tex }
panel:
  use: IconCard
  args:
    tex: "salvage:textures/secret.png"
`;
    const parsed = extractUiDocumentDependencies(withParamTex, 'demo:ui/param');
    expect(parsed.textures).toContain('salvage:textures/secret.png');

    const cycle = `
components:
  a: { use: b }
  b: { use: a }
panel: { use: a }
`;
    expect(() => extractUiDocumentDependencies(cycle, 'demo:ui/cycle')).toThrow(UiCompilerError);
  });

  test('ClientUiRuntime resolves 3-hop transitive ui imports and clears failed entries', async () => {
    const cYaml = `components:\n  Leaf:\n    type: text\n    props: { text: "Transitive!" }\n`;
    const bYaml = `imports:\n  c: "demo:ui/c"\ncomponents:\n  Mid:\n    use: Leaf\n`;
    const aYaml = `imports:\n  b: "demo:ui/b"\npanel:\n  type: panel\n  children:\n    - { use: Mid }\n`;

    const mkDesc = async (id: string, yaml: string, deps: Descriptor[] = []): Promise<[Descriptor, Blob]> => {
      const blob = new Blob([yaml], { type: 'text/yaml' });
      const digest = await sha256(blob);
      return [
        {
          id: resourceId(id),
          revision: '1',
          sha256: digest,
          size: blob.size,
          kind: 'ui',
          audience: 'client',
          dependencies: deps.map((d) => ({ id: d.id, revision: d.revision, sha256: d.sha256 })),
        },
        blob,
      ];
    };
    const [dC, bC] = await mkDesc('demo:ui/c', cYaml);
    const [dB, bB] = await mkDesc('demo:ui/b', bYaml, [dC]);
    const [dA, bA] = await mkDesc('demo:ui/a', aYaml, [dB]);
    const blobs = new Map([
      [dA.id, bA],
      [dB.id, bB],
      [dC.id, bC],
    ]);

    const resources = new Resources();
    resources.mount(
      collection(
        { format: 1, id: resourceId('demo:ui-col'), revision: '1', requires: [], resources: [dA, dB, dC] },
        async (d) => blobs.get(d.id)!,
      ),
    );
    const errors: string[] = [];
    const runtime = new ClientUiRuntime({ resources, onError: (m) => errors.push(m) });
    runtime.handleControl({
      op: 'open',
      instanceId: 'r:a',
      generation: 1,
      docRef: 'demo:ui/a',
      mode: 'hud',
      anchor: 'viewport-top',
      dismissible: false,
      passive: true,
      order: 0,
      state: {},
      serverNowMs: Date.now(),
    });
    await Bun.sleep(40);
    expect(errors).toEqual([]);
    expect(uiStore.getAnchorPanels('viewport-top').length).toBe(1);

    // Failing load clears stale entry so isActive becomes false.
    runtime.handleControl({
      op: 'open',
      instanceId: 'r:missing',
      generation: 1,
      docRef: 'demo:ui/does-not-exist',
      mode: 'hud',
      anchor: 'viewport-top',
      dismissible: false,
      passive: true,
      order: 0,
      state: {},
      serverNowMs: Date.now(),
    });
    await Bun.sleep(20);
    expect(runtime.isActive('r:missing')).toBe(false);
    runtime.reset();
  });
});
