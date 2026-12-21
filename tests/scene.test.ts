import { test, expect } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import { entity, instantiate, SceneData } from '../src/engine/scene';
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
