import { makeZone, syncLandmarks } from '../engine/world';
import { entity, type Entity } from '../engine/scene';
import { defaults } from '../engine/terrain';
import { hash } from '../engine/generator';
import { readMaterials } from '../engine/materials';
export function starterMaterials() {
  const surfaces = readMaterials(`
materials:
  - {id: grass, name: Heath, role: base, tint: '#92b84e', feather: medium, blend: true, canHostCover: true, canContainResource: false, textures: {all: 'field.svg#0,0@3x2'}}
  - {id: sand, name: Shore, role: base, tint: '#e6c884', feather: medium, blend: true, canHostCover: true, canContainResource: false, textures: {all: 'field.svg#1,0@3x2'}}
  - {id: stone, name: Granite, role: base, tint: '#84818a', feather: short, blend: true, canHostCover: true, canContainResource: true, textures: {all: 'field.svg#2,0@3x2'}}
  - {id: snow, name: Snow, role: base, tint: '#edf8ff', feather: medium, blend: true, canHostCover: true, canContainResource: false, textures: {all: 'field.svg#0,1@3x2'}}
  - {id: dirt, name: Path, role: base, tint: '#cd995f', feather: short, blend: true, canHostCover: true, canContainResource: true, textures: {all: 'field.svg#1,1@3x2'}}
  - {id: wood, name: Timber, role: base, tint: '#93603f', feather: short, blend: false, canHostCover: false, canContainResource: false, textures: {all: 'field.svg#2,1@3x2'}}
  - {id: moss, name: Meadow, role: base, tint: '#719943', feather: medium, blend: true, canHostCover: true, canContainResource: false, textures: {all: 'field.svg#0,0@3x2'}}
  - {id: copper, name: Copper, role: base, tint: '#bd652b', feather: short, blend: false, canHostCover: false, canContainResource: false, textures: {all: 'field.svg#1,1@3x2'}}
  - {id: water, name: Lagoon, role: base, opacity: translucent, tint: '#259eae', feather: none, blend: false, canHostCover: false, canContainResource: false, textures: {all: 'field.svg#0,1@3x2'}}
  - {id: lava, name: Ember, role: base, tint: '#eb531e', feather: none, blend: false, canHostCover: false, canContainResource: false, textures: {all: 'field.svg#0,1@3x2'}}`);
  return surfaces;
}
export function starter() {
  const surfaces = starterMaterials();
  const z = makeZone(
    'Amberwind Vale',
    { surfaces, images: {} },
    { ...defaults, width: 192, depth: 160 },
  );
  z.metadata.project = 'vale';
  z.libraryRefs = ['vale:shared/library'];
  z.camera = { distance: 16, pitch: 7, yaw: 0, min: 3, max: 39 };
  z.environment.distance = 116;
  const t = z.terrain;
  const path = (j: number) => 82 + (j - 90) * 0.65 + Math.sin((j - 89) / 4) * 1.54;
  for (let j = 0; j <= 160; j++)
    for (let i = 0; i <= 192; i++) {
      const d = Math.hypot((i - 88) * 0.79, j - 93);
      const waves = Math.cos(i * 0.19 + j * 0.11) + Math.sin(j * 0.27 - i * 0.15);
      const coast = Math.min(
        Math.hypot((i - 94) * 0.86, j - 59) - 26,
        Math.hypot(i - 105, (j - 73) * 1.2) - 15,
      );
      const hill = Math.max(0, 1 - Math.hypot(i - 69, j - 74) / 16);
      const mountain = Math.max(0, Math.min(1, (d - 51) / 24));
      let y =
        Math.min(4, (coast + waves) * 0.39) +
        hill * 5.2 +
        waves * 0.54 +
        Math.min(1, d / 24) * Math.cos(j * 0.25) * 0.45;
      y =
        Math.max(-3, y) +
        mountain *
          (6 + 11 * Math.abs(Math.cos(i * 0.14 + j * 0.06)) + waves * 2 + Math.cos(j * 0.34) * 3) +
        hash(i, j, 15) * (0.21 + mountain * 1.4);
      if (j > 80 && j < 108) {
        const v = Math.min(1, (j - 80) / 6, (108 - j) / 7, Math.max(0, (8 - Math.abs(i - 82)) / 4));
        y = y * (1 - v) + (2.7 + 0.12 * (j - 90) + waves * 0.12) * v;
      }
      if (Math.hypot(i - 69, j - 74) < 3) y = 5;
      t.heights[t.vertex(i, j)] = y;
    }
  for (let j = 0; j < 160; j++)
    for (let i = 0; i < 192; i++) {
      const p = t.sample(i + 0.5, j + 0.5)!;
      t.materials[t.cell(i, j)] =
        p.y > 14
          ? 3
          : p.y > 7 || p.slope > 42
            ? 2
            : p.y < 0.72
              ? 1
              : j > 73 && Math.abs(i + 0.5 - path(j + 0.5)) < 1.36 + hash(i, j, 7) * 0.33
                ? 4
                : Math.sin(j * 0.24) + Math.cos(i * 0.17) + hash(i, j, 34) < -0.62
                  ? 6
                  : 0;
    }
  z.entities = [];
  for (const [id, name] of Object.entries({
    mill: 'Windmill',
    cabin: 'Cottage',
    fir: 'Silver fir',
    spruce: 'Spruce',
    aspen: 'Amber birch',
    boulder: 'Boulder',
    flowers: 'Daisies',
    grass: 'Tuft',
    beacon: 'Signal stone',
    box: 'Cube',
  })) {
    z.assets[id] = { kind: 'vale', source: id };
    const e = entity(name, {}, id);
    if (['fir', 'aspen', 'spruce', 'mill', 'cabin', 'boulder'].includes(id))
      e.collider = id === 'mill' || id === 'cabin' ? 2.2 : id === 'boulder' ? 0.82 : 0.22;
    z.prefabs[id] = { name, nodes: [e] };
  }
  z.assets.waypost = {
    kind: 'yam',
    source: `gridsize: [1, 1]
Layers:
  base: {content: "3"}
  column: {content: "6"}
  cap: {content: "4"}
CornerGeometry:
  cap:
    "0,0":
      corners: [[0,0,0],[1,0,0],[0,0.5,0],[1,1,0],[0,0,1],[1,0,1],[0,0.5,1],[1,1,1]]`,
  };
  const place = (mesh: string, x: number, j: number, scale = 1, yaw = 0, parent?: Entity) => {
    const n = entity(z.prefabs[mesh]?.name ?? mesh, { x, y: t.sample(x, j)!.y, z: j, scale, yaw }, mesh);
    n.parent = parent?.id;
    n.collider = z.prefabs[mesh]?.nodes[0].collider;
    z.entities.push(n);
    return n;
  };
  place('mill', 69, 74, 0.93, 19);
  place('cabin', 61, 80, 0.93, 30);
  place('cabin', 121, 74, 1.25, -30);
  place('waypost', 74, 80, 0.68);
  z.scripts['Signal.lua'] = {
    source: `local Signal = {}
function Signal:OnReady()
  self.on = false
  self.entity:DeclareSignal("changed")
  self.entity:Connect("interacted", function()
    self:SetLit(not self.on)
    self.entity:EmitSignal("changed", self.on)
  end)
end

function Signal:SetLit(value)
  self.on = value
  self.entity:Set("active", value)
  self.entity:Set("light", value and "#7effff" or "")
  if self.entity.SetInteractions then
    self.entity:SetInteractions({{ id = "toggle", label = value and "Extinguish" or "Light" }})
  end
  print(self.props.label, value)
end
return Signal`,
    defaults: { lift: 1, label: 'Stone' },
  };
  const a = place('beacon', 78.8, 87, 0.88),
    b = place('beacon', 84.8, 86, 0.88);
  a.name = 'West signal';
  b.name = 'East signal';
  a.interactions = [{ id: 'toggle', label: 'Light' }];
  b.interactions = [{ id: 'toggle', label: 'Light' }];
  a.scripts = [{ script: 'Signal.lua', props: { label: 'West' } }];
  b.scripts = [{ script: 'Signal.lua', props: { label: 'East', lift: 1.7 } }];
  a.wires = [{ signal: 'changed', target: b.id, method: 'SetLit' }];
  const mira = entity(
    'Warden Mira',
    { x: 82.5, y: t.sample(82.5, 84.8)!.y, z: 84.8, scale: 0.92, yaw: 160 },
  );
  z.entities.push(mira);
  mira.npc = 'warden_mira';
  mira.faction = 'vale';
  mira.collider = 0.55;
  mira.interactive = true;
  mira.interactions = [{ id: 'talk', label: 'Talk to Mira' }];
  mira.tags = ['vale', 'questgiver'];
  mira.scripts = [{ script: 'vale_mira', props: {} }];
  const ambush = entity('Briar Road Ambush', { x: 86, y: t.sample(86, 81)!.y, z: 81 });
  ambush.trigger = 6;
  ambush.scripts = [{ script: 'vale_encounter_trigger', props: {} }];
  const roadPost = place('waypost', 91, 82, 0.72, -35);
  roadPost.name = 'Road to Old Mill';
  roadPost.interactive = true;
  roadPost.interactions = [{ id: 'travel', label: 'Travel to Old Mill' }];
  roadPost.transfer = { key: 'mill', zone: 'mill', spawn: 'start' };
  const spawns = entity('Spawns');
  const startSpawn = entity('start', { x: 82, y: t.sample(82, 90)!.y, z: 90 });
  startSpawn.spawn = 'start';
  startSpawn.parent = spawns.id;
  const millSpawn = entity('mill', { x: 70, y: t.sample(70, 78)!.y, z: 78 });
  millSpawn.spawn = 'mill';
  millSpawn.parent = spawns.id;
  const grove = entity('Woodland'),
    meadow = entity('Meadow');
  z.entities.push(ambush, spawns, startSpawn, millSpawn, grove, meadow);
  let k = 0;
  const random = () => hash(++k, 1, 456);
  for (let i = 0; i < 3500; i++) {
    const x = 25 + random() * 115,
      j = 20 + random() * 100,
      p = t.sample(x, j)!;
    if (
      p.y < 0.5 ||
      p.y > 11 ||
      p.slope > 32 ||
      p.material === 4 ||
      Math.hypot(x - 69, j - 74) < 5 ||
      Math.hypot(x - 61, j - 80) < 4
    )
      continue;
    const small = random() < 0.43;
    if (!small && j > 68 && j < 108 && x > 64 && x < 96) continue;
    if (small && p.y > 5) continue;
    const mesh = small
      ? random() < 0.38
        ? 'flowers'
        : 'grass'
      : random() < 0.23
        ? 'boulder'
        : random() < 0.16
          ? 'aspen'
          : random() < 0.5
            ? 'fir'
            : 'spruce';
    place(mesh, x, j, 0.59 + random() * 1.1, random() * 360, small ? meadow : grove);
  }
  for (const [id, x, j, s] of [
    ['aspen', 72, 88, 1.14],
    ['fir', 70, 89, 1.34],
    ['spruce', 74, 85, 0.82],
    ['aspen', 94, 89, 1.22],
    ['fir', 92, 87, 1.18],
    ['boulder', 88, 87, 0.74],
    ['boulder', 89, 86, 1.15],
    ['boulder', 75, 88, 0.81],
  ] as const)
    place(id, x, j, s, 0, grove);
  for (let i = 0; i < 320; i++) {
    const x = 71 + random() * 22,
      j = 83 + random() * 13,
      p = t.sample(x, j)!;
    if (p.y > 0.7 && p.material !== 4 && Math.hypot(x - 82, j - 90) > 2)
      place(random() < 0.3 ? 'flowers' : 'grass', x, j, 0.58 + random(), random() * 360, meadow);
  }
  syncLandmarks(z);
  return z;
}

export function oldMill() {
  const z = starter();
  z.id = 'mill';
  z.name = 'Old Mill';
  z.libraryRefs = ['vale:shared/library'];
  const t = z.terrain;
  const keepNames = new Set([
    'Windmill',
    'Cottage',
    'West signal',
    'East signal',
    'Woodland',
    'Meadow',
    'Spawns',
    'start',
  ]);
  z.entities = z.entities.filter(
    (e) =>
      keepNames.has(e.name) ||
      (e.parent &&
        z.entities.some((p) => p.id === e.parent && (p.name === 'Woodland' || p.name === 'Meadow'))),
  );
  const startNode = z.entities.find((e) => e.spawn === 'start');
  if (startNode) {
    startNode.transform.x = 75.5;
    startNode.transform.z = 84;
    startNode.transform.y = t.sample(75.5, 84)!.y;
  }
  const miller = entity('Old Miller', {
    x: 70.5,
    y: t.sample(70.5, 76.2)!.y,
    z: 76.2,
    yaw: 180,
    scale: 0.9,
  });
  miller.npc = 'old_miller';
  miller.faction = 'vale';
  miller.collider = 0.55;
  miller.interactive = true;
  miller.interactions = [{ id: 'talk', label: 'Talk to Old Miller' }];
  miller.tags = ['vale', 'villager'];
  miller.scripts = [{ script: 'vale_miller', props: {} }];
  const backPost = entity(
    'Road to Amberwind',
    { x: 71.5, y: t.sample(71.5, 80.5)!.y, z: 80.5, scale: 0.72, yaw: 145 },
    'waypost',
  );
  backPost.interactive = true;
  backPost.interactions = [{ id: 'travel', label: 'Return to Amberwind' }];
  backPost.transfer = { key: 'amberwind', zone: 'amberwind', spawn: 'start' };
  z.entities.push(miller, backPost);
  z.transitions = {};
  syncLandmarks(z);
  return z;
}
