import { test, expect } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { decode, encode, makeZone, type Zone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import type { ChatMessage } from '../src/engine/simulation';
import { entity } from '../src/engine/scene';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { getClockTime, scheduleTimer, cancelTimer } from '../src/scripting/clock';
import { Resources } from '../src/resources/resolver';
import { reference, resourceId } from '../src/resources/catalog';
import { loadModelRegions } from '../src/editor/modelRegionResources';
import { publish } from '../src/resources/publication';
const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();
const blank = () =>
  makeZone(
    'Test',
    {
      surfaces: ['grass', 'sand', 'rock', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 16, depth: 16 },
    { ...settings, range: 0, roughness: 0 },
  );
async function host() {
  const b = (await createLuaBridge()) as unknown as EngineBridge;
  b.setGlobal('Clock', {
    now: getClockTime,
    after: (n: number, fn: () => void) => scheduleTimer(n, false, fn),
    cancel: cancelTimer,
  });
  return b;
}

test('keeps chat message ids unique when a replacement simulation reuses its sequence', async () => {
  const bridge = await host();
  const session = new Session(
    blank(),
    new Modes(grants),
    bridge,
    bootstrap,
    { async save() {}, async load() { throw Error('Missing'); } },
    () => {},
  );
  const message: ChatMessage = {
    id: 'chat_1',
    channel: 'zone',
    sender: 'alice',
    text: 'Hello',
    timestamp: 1,
  };
  try {
    session.handleChatMessage(message);
    session.handleChatMessage(message);
    expect(session.chatMessages.map((entry) => entry.id)).toEqual(['chat_1', 'chat_1_1']);
  } finally {
    session.dispose();
    bridge.close();
  }
});

test('editing, history, save, isolation and asynchronous zone transfer', async () => {
  const bridge = await host();
  let saved: Blob | undefined;
  const dest = blank(),
    z = blank();
  const access = new Modes(grants);
  const session = new Session(
    z,
    access,
    bridge,
    bootstrap,
    {
      async save(zone) {
        saved = encode(zone);
      },
      async load(id) {
        if (id !== dest.id) throw Error('Missing');
        return dest;
      },
    },
    () => {},
  );
  try {
    expect(() => session.paint({ x: 2, y: 2, z: 2 })).toThrow();
    session.modeTo('editor');
    const a = entity('scripted');
    session.add([a]);
    session.edit({ collider: 1.3 });
    session.step();
    expect(session.current?.collider).toBeUndefined();
    session.step(true);
    expect(session.current?.collider).toBe(1.3);
    session.drafts.set('Test', { source: 'this is a syntax error', defaults: '{}' });
    session.modeTo('playtest');
    expect(session.mode).toBe('editor');
    session.drafts.set('Test', {
      source: 'return {OnReady=function(self) self.entity:Set("name","Running") end}',
      defaults: '{}',
    });
    session.edit({ scripts: [{ script: 'Test', props: {} }] });
    await session.save();
    expect(session.dirty).toBe(false);
    session.replace(await decode(saved!));
    session.modeTo('playtest');
    expect(session.active.entities.find((e) => !e.spawn)?.name).toBe('Running');
    expect(session.zone.entities.find((e) => !e.spawn)?.name).toBe('scripted');
    session.active.terrain.heights[0] = 99;
    const events: string[] = [];
    for (const name of ['loading', 'loaded', 'loaderror'])
      session.addEventListener(name, () => events.push(name));
    await session.transition({ zone: 'missing' });
    expect(session.active.id).toBe(z.id);
    await session.transition({ zone: dest.id, spawn: 'start' });
    expect(session.active.id).toBe(dest.id);
    expect(events).toEqual(['loading', 'loaderror', 'loading', 'loaded']);
    session.modeTo('editor');
    expect(session.zone.id).toBe(z.id);
    expect(session.zone.terrain.heights[0]).toBe(3);
    expect(session.current).toBeUndefined();
    session.modeTo('runtime');
    expect(session.active.entities.find((e) => !e.spawn)?.name).toBe('Running');
  } finally {
    session.dispose();
    bridge.close();
  }
});
test('local model regions survive save, export and reopen and can be reused and resaved', async () => {
  const bridge = await host();
  const modelId = resourceId('test:models/base.gltf');
  const models = await publish(
    { id: resourceId('test:models'), revision: '1' },
    [{
      id: modelId,
      revision: '1',
      kind: 'model',
      audience: 'client',
      data: new Blob([JSON.stringify({ asset: { version: '2.0' }, scenes: [{ nodes: [] }], scene: 0 })]),
      dependencies: [],
    }],
  );
  const resources = new Resources();
  resources.mount(models);
  let saved: Blob | undefined;
  const stored: unknown[] = [];
  const store = {
    async save(zone: Zone) { saved = encode(zone); },
    async load() { return decode(saved!); },
    async saveModelRegions(record: unknown) { stored.push(structuredClone(record)); },
  };
  const session = new Session(blank(), new Modes(grants), bridge, bootstrap, store, () => {}, resources);
  let reopened: Session | undefined;
  try {
    session.modeTo('editor');
    const regions = [{
      id: 'panel',
      mesh: 'mesh:0:abcd1234',
      triangles: Array.from({ length: 4000 }, (_, i) => String(i * 2)).join(','),
    }];
    expect(new TextEncoder().encode(JSON.stringify(regions)).byteLength).toBeGreaterThan(8192);
    const baseHandle = await resources.bindRuntime(reference(resources.describe(modelId)));
    const regionSet = await session.upsertModelRegions(baseHandle, regions);
    expect(await loadModelRegions(session, regionSet, baseHandle)).toEqual(regions);
    expect(regionSet).toStartWith('project:model-regions/');
    expect(resources.describe(regionSet).kind).toBe('model-regions');
    expect(JSON.parse(await (await resources.read(regionSet)).text())).toEqual({ base: modelId, regions });

    const one = entity('One');
    const two = entity('Two');
    one.representation = {
      base: modelId,
      regionSet,
      parts: [{ mesh: modelId, mode: 'replace', replaces: ['panel'] }],
    };
    two.representation = { base: modelId, regionSet };
    session.add([one, two]);
    await session.save();
    expect(stored).toHaveLength(1);
    const exported = await decode(saved!);
    expect(exported.entities.find((node) => node.id === one.id)?.representation).toEqual(one.representation);
    expect(exported.entities.find((node) => node.id === two.id)?.representation).toEqual(two.representation);
    session.dispose();

    const reopenedResources = new Resources();
    reopenedResources.mount(models);
    reopened = new Session(exported, new Modes(grants), bridge, bootstrap, store, () => {}, reopenedResources);
    reopened.modeTo('editor');
    expect(reopenedResources.describe(regionSet).kind).toBe('model-regions');
    expect(JSON.parse(await (await reopenedResources.read(regionSet)).text())).toEqual({ base: modelId, regions });
    const revised = [{ ...regions[0]!, triangles: '1-4,8' }];
    expect(await reopened.upsertModelRegions(modelId, revised, regionSet)).toBe(regionSet);
    await reopened.save();
    expect(stored).toHaveLength(2);
    const resaved = await decode(saved!);
    expect(resaved.entities.find((node) => node.id === one.id)?.representation?.regionSet).toBe(regionSet);
    expect(resaved.entities.find((node) => node.id === two.id)?.representation?.regionSet).toBe(regionSet);
    const resavedResources = new Resources();
    resavedResources.mount(models);
    const again = new Session(resaved, new Modes(grants), bridge, bootstrap, store, () => {}, resavedResources);
    try {
      expect(JSON.parse(await (await resavedResources.read(regionSet)).text())).toEqual({ base: modelId, regions: revised });
    } finally {
      again.dispose();
    }
  } finally {
    if (reopened) reopened.dispose();
    else session.dispose();
    bridge.close();
  }
});

test('timers, script failure reporting, trigger edges, colliders and water', async () => {
  const bridge = await host(),
    z = blank();
  const a = entity('Probe', { x: 10, z: 8 });
  a.trigger = 2.5;
  a.collider = 0.4;
  a.scripts = [
    { script: 'Fault', props: {} },
    { script: 'Valid', props: {} },
  ];
  z.scripts.Fault = { defaults: {}, source: 'return {OnReady=function(self) error("intentional") end}' };
  z.scripts.Valid = {
    defaults: {},
    source: `
 return {OnReady=function(self)
    Clock.after(0.02,function() print("timer") end)
    self.entity:Connect("entered",function() print("entered") end)
    self.entity:Connect("exited",function() print("exited") end)
 end}`,
  };
  z.entities = [a];
  const s = new Session(
    z,
    new Modes(grants),
    bridge,
    bootstrap,
    {
      async save() {},
      async load() {
        return z;
      },
    },
    () => {},
  );
  try {
    s.sim!.update(1 / 20);
    expect(s.logs[0]).toContain('Probe · Fault · OnReady');
    expect(s.logs).toContain('Probe · Valid · timer');
    expect(s.logs.filter((l) => l.endsWith('entered'))).toHaveLength(1);
    expect(s.sim!.walk(10, 8)).toBe(false);
    s.active.environment.water = 8;
    expect(s.sim!.walk(6, 8)).toBe(true);
    expect(s.sim!.player.y).toBeCloseTo(7.35);
    s.sim!.update(1 / 60);
    expect(s.logs.at(-1)).toContain('exited');
    s.modeTo('editor');
    expect(getClockTime()).toBe(0);
  } finally {
    s.dispose();
    bridge.close();
  }
});
test('restrict partial editor capabilities at operation level', async () => {
  const bridge = await host(),
    z = blank();
  const s = new Session(
    z,
    new Modes(['editor.access']),
    bridge,
    bootstrap,
    {
      async save() {},
      async load() {
        return z;
      },
    },
    () => {},
  );
  try {
    s.modeTo('editor');
    expect(() => s.add([entity('Denied')])).toThrow();
    expect(() => s.change('scripts', {}, 'editor.access')).toThrow();
    expect(() => s.paint({ x: 2, y: 0, z: 2 })).toThrow();
    expect(() => s.diagnostics()).toThrow();
    await expect(s.save()).rejects.toThrow();
  } finally {
    s.dispose();
    bridge.close();
  }
});
test('restricted playtest requires local review, runs isolated signals and timers, skips private code', async () => {
  const bridge = await host(),
    zone = blank();
  const node = entity('Probe');
  node.scripts = [
    { script: 'pack:logic', props: { seconds: 0.1 } },
    { script: 'trusted', props: {} },
    { script: 'server', props: {} },
  ];
  zone.entities = [node];
  zone.scripts = {
    trusted: {
      source:
        'return {OnReady=function(self) self.entity:Connect("pulse", function() self.entity:Set("name","leak") end) end}',
      defaults: {},
    },
    server: {
      source: 'return {OnReady=function(self) self.entity:Set("name","server") end}',
      defaults: {},
      audience: 'server',
    },
    'pack:logic': {
      profile: 'restricted',
      defaults: {},
      source: `
   return { OnReady=function(self)
      assert(not io and not os and not debug and not require and not load and not GUI and not InkforgeHost)
      assert(not World.Create and not World.Find and not self.entity.Parent and not self.entity.Destroy)
      assert(not pcall(function() self.entity:Set("name","bypass") end))
      self.entity:Connect("interacted",function()
         self.entity:Set("active",true)
         self.entity:EmitSignal("pulse",true)
         Clock.after(self.props.seconds,function() self.entity:Set("active",false) end)
      end)
      self.entity:Connect("pulse",function(value) print("scoped",value) end)
   end }
  `,
    },
  };
  const s = new Session(
    zone,
    new Modes(grants),
    bridge,
    bootstrap,
    {
      async save() {},
      async load() {
        return zone;
      },
    },
    () => {},
  );
  try {
    // Standalone Playtest runs both client and server scripts; restricted pack:logic requires approval.
    expect(s.sim!.count).toBe(2);
    expect(() => s.approve('pack:logic', true)).toThrow();
    s.modeTo('editor');
    s.approve('pack:logic', true);
    s.modeTo('playtest');
    expect(s.sim!.count).toBe(3);
    s.sim!.interact(node.id);
    expect(s.logs).toContain('server · pack:logic · scoped true');
    expect(s.active.entities[0].active).toBe(true);
    expect(s.active.entities[0].name).toBe('server');
    s.sim!.update(0.15);
    expect(s.active.entities[0].active).toBe(false);
    expect(node.active).toBeUndefined();
    s.modeTo('editor');
    s.drafts.set('pack:logic', { source: 'return {}', defaults: '{}' });
    s.modeTo('playtest');
    expect(s.sim!.count).toBe(2);
    expect(s.approved('pack:logic')).toBe(false);
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('spawn and transfer entities sync with world transforms, folder moves, validation, and undo/redo', async () => {
  const bridge = await host(),
    z = blank();
  const s = new Session(
    z,
    new Modes(['developer.console', 'editor.access', 'editor.entities', 'editor.scripts']),
    bridge,
    bootstrap,
    { async save() {}, async load() { return z; } },
    () => {},
  );
  try {
    s.modeTo('editor');
    const startEntity = z.entities.find((e) => e.spawn === 'start')!;
    expect(startEntity).toBeDefined();

    // Cannot delete the required 'start' spawn.
    s.select(startEntity.id);
    expect(() => s.remove()).toThrow(/start/);

    // Cannot move a spawn outside terrain bounds.
    expect(() => s.edit({ transform: { ...startEntity.transform, x: -5 } })).toThrow(/bounds/);

    // Create a folder and a child spawn + transfer, then move the folder.
    const folder = entity('Landmarks', { x: 10, y: 0, z: 10 });
    const camp = entity('camp', { x: 2, y: 1, z: 3 });
    camp.spawn = 'camp';
    camp.parent = folder.id;
    const gate = entity('gate', { x: 4, y: 2, z: 1 });
    gate.transfer = { key: 'gate', zone: z.id, spawn: 'camp' };
    gate.parent = folder.id;
    s.add([folder, camp, gate]);

    expect(s.zone.spawns.camp).toEqual({ x: 12, y: 1, z: 13 });
    expect(s.zone.transitions.gate).toEqual({
      zone: z.id,
      spawn: 'camp',
      marker: { x: 14, y: 2, z: 11 },
    });

    // Moving the parent folder updates child spawn & transfer world positions.
    s.select(folder.id);
    s.edit({ transform: { ...folder.transform, x: 11, z: 11 } });
    expect(s.zone.spawns.camp).toEqual({ x: 13, y: 1, z: 14 });
    expect(s.zone.transitions.gate.marker).toEqual({ x: 15, y: 2, z: 12 });

    // Undo restores previous world positions atomically.
    s.step();
    expect(s.zone.spawns.camp).toEqual({ x: 12, y: 1, z: 13 });
    expect(s.zone.transitions.gate.marker).toEqual({ x: 14, y: 2, z: 11 });

    // Undo again removes the folder, camp, and gate landmarks.
    s.step();
    expect(s.zone.spawns.camp).toBeUndefined();
    expect(s.zone.transitions.gate).toBeUndefined();

    // Redo restores them.
    s.step(true);
    expect(s.zone.spawns.camp).toEqual({ x: 12, y: 1, z: 13 });
    expect(s.zone.transitions.gate.marker).toEqual({ x: 14, y: 2, z: 11 });

    // Duplicate spawn key rejected.
    const dup = entity('dup', { x: 5, y: 0, z: 5 });
    dup.spawn = 'camp';
    expect(() => s.add([dup])).toThrow(/Duplicate spawn/);
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('VFS folder tree and atomic script/model rename & delete update references', async () => {
  const { buildFolderTree, renameScript, deleteScript, renameModel } = await import('../src/editor/vfs');
  const tree = buildFolderTree('', 'Scripts', ['AI/Enemy.lua', 'AI/Patrol.lua', 'Gameplay/Signal.lua']);
  expect(tree.children.map((c) => c.name)).toEqual(['AI', 'Gameplay']);
  expect(tree.children[0].count).toBe(2);

  const bridge = await host(),
    z = blank();
  z.assets = { crate: { kind: 'vale', source: 'crate' } };
  z.scripts = { 'Signal.lua': { source: 'return {}', defaults: {} } };
  const e = entity('Box', { x: 10, z: 8 }, 'crate');
  e.scripts = [{ script: 'Signal.lua', props: {} }];
  z.entities.push(e);
  z.prefabs = { p1: { name: 'Props/Box', nodes: [structuredClone(e)] } };

  const s = new Session(
    z,
    new Modes(['editor.access', 'editor.entities', 'editor.scripts']),
    bridge,
    bootstrap,
    { async save() {}, async load() { return z; } },
    () => {},
  );
  try {
    s.modeTo('editor');
    s.drafts.set('Signal.lua', { source: 'return { v = 1 }', defaults: '{}' });
    const nextScript = renameScript(s, 'Signal.lua', 'Gameplay/Signal.lua');
    expect(nextScript).toBe('Gameplay/Signal.lua');
    expect(s.zone.scripts['Signal.lua']).toBeUndefined();
    expect(s.zone.scripts['Gameplay/Signal.lua']).toBeDefined();
    expect(s.zone.entities.find((n) => n.id === e.id)?.scripts[0].script).toBe('Gameplay/Signal.lua');
    expect(s.zone.prefabs.p1.nodes[0].scripts[0].script).toBe('Gameplay/Signal.lua');
    expect(s.drafts.has('Gameplay/Signal.lua')).toBe(true);

    s.step(); // Undo rename
    expect(s.zone.scripts['Signal.lua']).toBeDefined();
    expect(s.drafts.has('Signal.lua')).toBe(true);
    s.step(true); // Redo rename

    renameModel(s, 'crate', 'Props/crate');
    expect(s.zone.assets['Props/crate']).toBeDefined();
    expect(s.zone.entities.find((n) => n.id === e.id)?.mesh).toBe('Props/crate');
    expect(s.zone.prefabs.p1.nodes[0].mesh).toBe('Props/crate');

    deleteScript(s, 'Gameplay/Signal.lua');
    expect(s.zone.scripts['Gameplay/Signal.lua']).toBeUndefined();
    expect(s.zone.entities.find((n) => n.id === e.id)?.scripts).toEqual([]);
    expect(s.drafts.has('Gameplay/Signal.lua')).toBe(false);
  } finally {
    s.dispose();
    bridge.close();
  }
});
test('server execution context omits client behaviour', async () => {
  const { Simulation } = await import('../src/engine/simulation');
  const bridge = await host(),
    z = blank(),
    node = entity('Test');
  node.scripts = [
    { script: 'client', props: {} },
    { script: 'server', props: {} },
  ];
  z.entities = [node];
  z.scripts = {
    server: {
      source: 'return {OnReady=function(self) self.entity:Set("name","Authoritative") end}',
      audience: 'server',
      defaults: {},
    },
    client: { source: 'return {}', defaults: {} },
  };
  const sim = new Simulation(z, bridge, bootstrap, () => {}, undefined, { side: 'server' });
  try {
    expect(sim.count).toBe(1);
    expect(node.name).toBe('Authoritative');
  } finally {
    sim.dispose();
    bridge.close();
  }
});
