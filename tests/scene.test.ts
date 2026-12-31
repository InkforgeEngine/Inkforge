import { createPrototype, prototypes, type Prototype } from '../src/engine/prototypes';
import { test, expect } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import { entity, instantiate, isSpawnerPrefab, SceneData } from '../src/engine/scene';
import { encode, decode, makeZone, instance } from '../src/engine/world';
import { Simulation } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import type { EngineBridge } from '../src/scripting/runtime';
const make = () =>
  makeZone(
    'Vale',
    {
      surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 8, depth: 8 },
  );
test('reparenting, spatial indexing, cycles', () => {
  const a = entity('root', { x: 8, scale: 2, yaw: 90 }),
    b = entity('child', { z: 2 });
  b.parent = a.id;
  const s = new SceneData([b, a]);
  expect(s.position(b.id).x).toBeCloseTo(12);
  expect(s.spatial.near(12, 0, 0.1)).toEqual([b.id]);
  expect(s.reparent(b.id).transform.x).toBeCloseTo(12);
  expect(() => s.reparent(a.id, b.id)).toThrow();
  a.parent = b.id;
  expect(() => new SceneData([a, b])).toThrow();
});
test('binary terrain and isolated prefab overrides survive load', async () => {
  const zone = make(),
    e = entity('Marker', {}, 'box');
  e.scripts = [{ script: 'main', props: { x: 1 } }];
  zone.prefabs.marker = { name: 'Marker', nodes: [e] };
  zone.entities = [
    ...instantiate(zone.prefabs.marker, { x: 1 }, 'marker'),
    ...instantiate(zone.prefabs.marker, { x: 4 }, 'marker'),
  ];
  zone.entities[0].scripts[0].props.x = 3;
  delete zone.entities[0].mesh;
  zone.terrain.heights[0] = 3.625;
  const blob = encode(zone),
    copy = await decode(blob);
  expect(copy.terrain.heights).toEqual(zone.terrain.heights);
  expect(copy.terrain.materials).toEqual(zone.terrain.materials);
  expect(copy.entities[0].mesh).toBeUndefined();
  expect(copy.entities[0].scripts[0].props.x).toBe(3);
  expect(copy.entities[1].scripts[0].props.x).toBe(1);
  expect(copy.entities[1].id).not.toBe(copy.entities[0].id);
  await expect(decode(blob.slice(0, -1))).rejects.toThrow();
});
test('actual WebLuaBridge isolates attachment state, dispatches local signals and cleans up', async () => {
  const bridge = (await createLuaBridge()) as unknown as EngineBridge;
  try {
    const source = await Bun.file('src/scripting/lua/engine/scene.lua').text();
    const z = make(),
      logs: string[] = [];
    const a = entity('A'),
      b = entity('B');
    z.entities = [a, b];
    z.scripts.main = {
      defaults: { step: 1 },
      source: `
 local counter=0
 local Obj={}
 function Obj:OnReady()
   assert(os==nil and io==nil and type(require)=="function")
   print("ready")
   self.entity:Connect("interacted",function()
      counter=counter+self.props.step
      self.entity:Set("active",true)
      self.entity:EmitSignal("change",counter)
      print(counter)
   end)
   World.Find("A"):Connect("pulse",function()print("listener") end)
 end
 function Obj:OnEnable() print("enabled") end
 function Obj:Changed(x) print("got"..x) end
 function Obj:OnDisable() print("disabled") end
 function Obj:OnDestroy() print("destroyed") end
 function Obj:OnFixedUpdate() if self.props.step==2 then self.entity:Destroy() end end
 return Obj`,
    };
    a.scripts = [{ script: 'main', props: {} }];
    b.scripts = [{ script: 'main', props: { step: 2 } }];
    a.wires = [{ signal: 'change', target: b.id, method: 'Changed' }];
    const sim = new Simulation(instance(z), bridge, source, (msg) => logs.push(msg));
    expect(logs.map((l) => l.split(' · ').at(-1))).toEqual(['ready', 'ready', 'enabled', 'enabled']);
    sim.interact(a.id);
    sim.interact(b.id);
    expect(logs.slice(4)).toEqual(['B · main · got1', 'A · main · 1', 'B · main · 2']);
    expect(a.active).toBeUndefined();
    expect(sim.scene.nodes.get(a.id)?.active).toBe(true);
    sim.update(1 / 60);
    sim.emit(a.id, 'pulse');
    expect(logs.slice(7)).toEqual([
      'B · main · disabled',
      'B · main · destroyed',
      'A · main · listener',
    ]);
    sim.dispose();
    expect(logs.slice(-2)).toEqual(['A · main · disabled', 'A · main · destroyed']);
  } finally {
    bridge.close();
  }
});

test('built-in scene objects survive zone save and reload without script attachments', async () => {
  const zone = make();
  zone.respawn = { pool: 'camp', mode: 'random' };
  const at = { x: 2, y: 1, z: 2 };
  for (const kind of Object.keys(prototypes) as Prototype[]) {
    const node = createPrototype(kind, zone, at);
    if (node.spawner) node.spawner.source = kind === 'npc' ? 'wolf' : '@item/coin';
    expect(node.scripts).toEqual([]);
    zone.entities.push(node);
  }
  const saved = await decode(encode(zone));
  expect(saved.respawn).toEqual(zone.respawn);
  expect(saved.spawns.respawn).toEqual(at);
  expect(saved.entities.find((e) => e.spawn === 'respawn')?.respawnPool).toBe('camp');
  expect(createPrototype('respawn', saved, at).spawn).toBe('respawn_2');
  expect(saved.transitions.transfer.spawn).toBe('start');
  expect(saved.entities.filter((e) => e.spawner).map((e) => e.spawner?.source)).toEqual([
    'wolf',
    '@item/coin',
  ]);
  const invalid = createPrototype('npc', saved, at);
  invalid.spawner!.maxAlive = -1;
  expect(() => new SceneData([invalid])).toThrow('Invalid spawner');
});

test('reopened built-ins drive the live graph, signals, portal, light and walkable box', async () => {
  const { Visuals } = await import('../src/render/entities');
  const { Atlas } = await import('../src/render/atlas');
  const { support } = await import('../src/engine/surfaces');
  const { PointLight, Vector3 } = await import('three');
  const z = make();
  const origin = { x: 2, y: 50, z: 2 };
  const folder = createPrototype('folder', z, origin);
  folder.transform.scale = 2;
  const child = (kind: Prototype, x: number) => {
    const node = createPrototype(kind, z, { x, y: 0, z: 0 });
    node.parent = folder.id;
    return node;
  };
  const receiver = child('entity', 0);
  receiver.scripts = [{ script: 'switch', props: {} }];
  z.scripts.switch = {
    defaults: {},
    source: `
      return {
        Enter = function(self) self.entity:Set("active", true) end,
        Leave = function(self) self.entity:Set("active", false) end
      }
    `,
  };
  const trigger = child('trigger', 0);
  trigger.trigger = 0.75;
  trigger.wires = [
    { signal: 'entered', target: receiver.id, method: 'Enter' },
    { signal: 'exited', target: receiver.id, method: 'Leave' },
  ];
  const light = child('light', 1);
  light.light = '#c6ae88';
  light.lightOffsetY = 1;
  const box = child('box', 2);
  box.solid!.width = 1.5;
  const spawn = child('spawn', 1);
  spawn.spawn = 'gate';
  const portal = child('transfer', 0);
  portal.transfer!.spawn = 'gate';
  z.entities.push(folder, receiver, trigger, light, box, spawn, portal);
  const zone = await decode(encode(z));
  const bridge = (await createLuaBridge()) as unknown as EngineBridge;
  const source = await Bun.file('src/scripting/lua/engine/scene.lua').text();
  const sim = new Simulation(zone, bridge, source, () => {}, zone.spawns.gate);
  const atlas = new Atlas(zone.library, () => {});
  const visuals = new Visuals(zone, atlas, () => {}, new Map());
  try {
    expect(zone.spawns.gate).toEqual({ x: 4, y: 50, z: 2 });
    expect(sim.player).toEqual({ x: 4, y: support(zone, sim.scene, zone.spawns.gate)!, z: 2 });
    expect(sim.scene.position(box.id)).toEqual({ x: 6, y: 52, z: 2 });
    expect(support(zone, sim.scene, { x: 7, y: 52, z: 2 })).toBeCloseTo(52);
    const inside = sim.checkTriggers('player:local', { ...origin, x: 3.25 }, new Set());
    expect(sim.scene.nodes.get(receiver.id)?.active).toBe(true);
    expect(sim.checkTriggers('player:local', sim.player, inside).size).toBe(0);
    expect(sim.scene.nodes.get(receiver.id)?.active).toBe(false);
    sim.player = origin;
    sim.interact(portal.id);
    expect(sim.transfer?.spawn).toBe('gate');
    expect(sim.transfer?.zone).toBe(zone.id);
    visuals.sync(sim.scene, 0);
    visuals.root.updateMatrixWorld(true);
    const lamps: import('three').PointLight[] = [];
    visuals.root.traverse((o) => {
      if (o instanceof PointLight) lamps.push(o);
    });
    expect(lamps).toHaveLength(1);
    expect(lamps[0].color.getHexString()).toBe('c6ae88');
    expect(lamps[0].getWorldPosition(new Vector3()).toArray()).toEqual([4, 52, 2]);
  } finally {
    visuals.dispose();
    atlas.dispose();
    sim.dispose();
    bridge.close();
  }
});

test('each spawner prefab slot owns one actor root and its visual children', () => {
  const root = entity('Actor');
  const child = entity('Hat');
  const prefab = { name: 'Actor', nodes: [root, child] };
  expect(isSpawnerPrefab(prefab)).toBe(false);
  child.parent = root.id;
  expect(isSpawnerPrefab(prefab)).toBe(true);
  child.npc = 'wolf';
  expect(isSpawnerPrefab(prefab)).toBe(false);
  delete child.npc;
  child.spawner = { kind: 'npc', source: 'Actor', maxAlive: 1, radius: 0, respawnSeconds: 0 };
  expect(isSpawnerPrefab(prefab)).toBe(false);
});
