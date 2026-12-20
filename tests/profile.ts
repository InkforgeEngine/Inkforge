import { MeshStandardMaterial } from 'three';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { decode, encode } from '../src/engine/world';
import { generate, settings } from '../src/engine/generator';
import { defaults } from '../src/engine/terrain';
import { chunkMesh, disposeMeshes } from '../src/render/mesh';
import { Simulation } from '../src/engine/simulation';
const zone = await decode(Bun.file('public/starter.inkforge'));
const mat = new MeshStandardMaterial();
const now = () => performance.now();
const round = (v: number) => +v.toFixed(2);
const sizes = [128, 512, 1024, 2048];
const data = [];
for (const size of sizes) {
  const start = now();
  const t = generate({ ...defaults, width: size, depth: size }, settings);
  const gen = now();
  const bytes = encode({ ...zone, terrain: t });
  const save = now();
  const loaded = await decode(bytes);
  const end = now();
  if (loaded.terrain.sample(size, size)?.y !== t.sample(size, size)?.y) throw Error('Roundtrip failed');
  const samples = [];
  for (let i = 0; i < 16; i++) {
    const m = now();
    const group = chunkMesh(t, i % (size / 64), 0, zone.library, () => mat);
    samples.push(now() - m);
    disposeMeshes(group);
  }
  data.push({
    metres: size,
    generateMS: round(gen - start),
    encodeMS: round(save - gen),
    decodeMS: round(end - save),
    chunkMedianMS: round(samples.sort((a, b) => a - b)[8]),
    MiB: round(bytes.size / 1048576),
  });
}
console.table(data);
const bridge = (await createLuaBridge()) as unknown as EngineBridge;
const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();
for (const count of [2, 100, 1000]) {
  zone.scripts.Probe = {
    defaults: {},
    source: 'return {OnFixedUpdate=function(self, dt) self.time=(self.time or 0)+dt end}',
  };
  zone.entities.forEach((e, i) => (e.scripts = i < count ? [{ script: 'Probe', props: {} }] : []));
  const start = now();
  const sim = new Simulation(zone, bridge, bootstrap, console.error);
  const created = now();
  let lua = 0;
  for (let i = 0; i < 600; i++) {
    sim.update(1 / 60);
    lua += sim.luaMS;
  }
  console.log({
    entities: zone.entities.length,
    scripts: sim.count,
    initMS: round(created - start),
    stepMS: round((now() - created) / 600),
    luaMS: round(lua / 600),
  });
  sim.dispose();
}
bridge.close();
mat.dispose();
