import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { origin, instantiate, entity, type Entity, type Prefab } from '../../src/engine/scene';
import { makeDimension, decode, encode } from '../../src/engine/world';
import { parseLibrary, resolvePackLibrary, type GameLibrary } from '../../src/engine/gameplay/library';
import { starterMaterials } from '../../src/project/starter';

const option = (name: string, fallback?: string) => {
  const i = process.argv.indexOf('--' + name);
  const value = i >= 0 ? process.argv[i + 1] : undefined;
  if (typeof value === 'string' && value) return value;
  if (fallback !== undefined) return fallback;
  throw Error(`Missing --${name}`);
};

const packsRoot = resolve(option('packs', 'content/packs'));
const output = resolve(option('out', 'public/content-demo.inkforge'));

async function loadLibrary(dir: string): Promise<GameLibrary> {
  const raw = readFileSync(join(dir, 'library.yaml'), 'utf8');
  const lib = parseLibrary(raw);
  return resolvePackLibrary(lib, async (rel) => readFileSync(join(dir, rel), 'utf8'));
}

function visualNode(
  id: string,
  name: string,
  mesh: string,
  extra: Partial<Entity> = {},
): Entity {
  return {
    id,
    name,
    enabled: true,
    transform: { ...origin() },
    mesh,
    tags: [],
    scripts: [],
    wires: [],
    ...extra,
  };
}

function prefab(name: string, nodes: Entity[]): Prefab {
  return { name, nodes };
}

const propsDir = join(packsRoot, 'fantasy-props');
const villageDir = join(packsRoot, 'medieval-village');
const salvageDir = join(packsRoot, 'coop-salvage');
const demoDir = join(packsRoot, 'contentdemo');
const behaviorsDir = join(packsRoot, 'inkforge-behaviors');
const fantasyFuncDir = join(packsRoot, 'fantasy-functional');
const medievalFuncDir = join(packsRoot, 'medieval-functional');
const salvageFuncDir = join(packsRoot, 'salvage-functional');
const propsLib = await loadLibrary(propsDir);
const villageLib = await loadLibrary(villageDir);
const salvageLib = await loadLibrary(salvageDir);
await loadLibrary(demoDir);
await loadLibrary(behaviorsDir);
const fantasyFuncLib = await loadLibrary(fantasyFuncDir);
const medievalFuncLib = await loadLibrary(medievalFuncDir);
const salvageFuncLib = await loadLibrary(salvageFuncDir);
const prefabs = new Map<string, Prefab>([
  ...Object.entries(propsLib.prefabs ?? {}),
  ...Object.entries(villageLib.prefabs ?? {}),
  ...Object.entries(salvageLib.prefabs ?? {}),
  ...Object.entries(fantasyFuncLib.prefabs ?? {}),
  ...Object.entries(medievalFuncLib.prefabs ?? {}),
  ...Object.entries(salvageFuncLib.prefabs ?? {}),
]);

function sourcePrefab(id: string): Prefab {
  const found = zone.prefabs[id] ?? prefabs.get(id);
  if (!found) throw Error(`Missing prefab ${id}`);
  return found;
}

const starterZone = await decode(Bun.file(join('public', 'starter.inkforge')));
const starterImages: Record<string, string> = {};
if (starterZone.library?.images?.['field.svg']) {
  starterImages['field.svg'] = starterZone.library.images['field.svg'];
}
const zone = makeDimension(
  "Artisan's Yard",
  { surfaces: starterMaterials(), images: starterImages },
  'exterior',
  32,
);
zone.id = 'contentdemo';
zone.name = "Artisan's Yard";
zone.metadata = { project: 'contentdemo' };
zone.prefabs = {};
zone.scripts = {};
zone.assets = {};
zone.terrain.heights.fill(0);
zone.terrain.materials.fill(0);
zone.terrain.resources.fill(0);
zone.terrain.covers.fill(0);
zone.terrain.effects.fill(0);
zone.libraryRefs = [
  'fantasyprops:shared/library',
  'medievalvillage:shared/library',
  'salvage:shared/library',
  'contentdemo:shared/library',
  'behaviors:shared/library',
  'fantasyfunc:shared/library',
  'medievalfunc:shared/library',
  'salvagefunc:shared/library',
];
zone.camera = { distance: 18, pitch: 22, yaw: 0, min: 3, max: 39 };
zone.spawns = { start: { x: 15, y: 0, z: 22 } };
const start = entity('Start', { x: 15, y: 0, z: 22 });
start.id = 'start';
start.spawn = 'start';
zone.entities = [start];

function addEntity(prefabId: string, at: Partial<Entity['transform']>, label: string) {
  const cloned = instantiate(sourcePrefab(prefabId), at);
  cloned[0].name = label;
  cloned[0].tags = [...new Set([...(cloned[0].tags ?? []), 'demo/placed'])];
  zone.entities.push(...cloned);
}

function addFunctionPrefab(
  id: string,
  name: string,
  mesh: string,
  options: {
    label: string;
    interaction: { id: string; label: string };
    script: string;
    props: Record<string, string | number | boolean>;
    collider?: number;
  },
) {
  const rootId = id.split('/').pop() + '_root';
  const nodes: Entity[] = [
    visualNode(rootId, name, mesh, {
      tags: ['content', 'pack/contentdemo', 'functional', 'placement/functional'],
      interactive: true,
      interactions: [options.interaction],
      scripts: [{ script: options.script, props: options.props }],
      ...(options.collider !== undefined ? { collider: options.collider } : {}),
    }),
  ];
  zone.prefabs[id] = prefab(name, nodes);
}

addFunctionPrefab(
  'contentdemo:prefabs/animated_chest',
  'Yard Treasure Chest',
  'fantasyprops:models/Chest_Wood.gltf',
  {
    label: 'Yard Treasure Chest',
    interaction: { id: 'open', label: 'Open chest' },
    script: 'contentdemo:scripts/container',
    props: {
      key: 'yard_treasure_chest',
      capacity: 12,
      lootTable: 'contentdemo:loot/chest',
      label: 'Open chest',
      closeLabel: 'Close chest',
      emptyLabel: 'Open chest',
      openAnim: 'Chest_Open',
      closeAnim: 'Chest_Close',
      closedAnim: 'Chest_Closed',
      openedAnim: 'Chest_Opened',
      toggleOpenClose: true,
    },
    collider: 0.55,
  },
);
addFunctionPrefab(
  'contentdemo:prefabs/chest_wood',
  'Wooden Chest',
  'fantasyprops:models/Chest_Wood.gltf',
  {
    label: 'Wooden Chest',
    interaction: { id: 'open', label: 'Open chest' },
    script: 'contentdemo:scripts/container',
    props: {
      capacity: 16,
      lootTable: 'contentdemo:loot/chest',
      label: 'Open chest',
      emptyLabel: 'Empty chest',
    },
    collider: 0.55,
  },
);
addFunctionPrefab(
  'contentdemo:prefabs/strongbox',
  'Locked Strongbox',
  'fantasyprops:models/Chest_Wood.gltf',
  {
    label: 'Locked Strongbox',
    interaction: { id: 'open', label: 'Unlock strongbox' },
    script: 'contentdemo:scripts/container',
    props: {
      capacity: 8,
      lootTable: 'contentdemo:loot/strongbox',
      bonusItem: 'fp_scroll',
      bonusCount: 1,
      requiresItem: 'fp_gold_key',
      requiresCount: 1,
      consumeItem: true,
      loreKey: 'demo.quest.strongbox_opened',
      label: 'Unlock strongbox',
      emptyLabel: 'Empty strongbox',
    },
    collider: 0.55,
  },
);
addFunctionPrefab(
  'contentdemo:prefabs/bookcase',
  'Bookcase',
  'fantasyprops:models/Bookcase_2.gltf',
  {
    label: 'Bookcase',
    interaction: { id: 'open', label: 'Search bookcase' },
    script: 'contentdemo:scripts/container',
    props: {
      capacity: 8,
      lootTable: 'contentdemo:loot/bookshelf',
      label: 'Search bookcase',
      emptyLabel: 'Empty bookcase',
    },
    collider: 0.55,
  },
);
addFunctionPrefab(
  'contentdemo:prefabs/supply_crate',
  'Supply Crate',
  'medievalvillage:models/Prop_Crate.gltf',
  {
    label: 'Supply Crate',
    interaction: { id: 'open', label: 'Search supply crate' },
    script: 'contentdemo:scripts/container',
    props: {
      capacity: 12,
      lootTable: 'contentdemo:loot/supply_crate',
      bonusItem: 'mv_village_charter',
      bonusCount: 1,
      label: 'Search supply crate',
      emptyLabel: 'Empty crate',
    },
    collider: 0.5,
  },
);
addFunctionPrefab(
  'contentdemo:prefabs/bookstand',
  "Appraiser's Ledger",
  'fantasyprops:models/BookStand.gltf',
  {
    label: "Appraiser's Ledger",
    interaction: { id: 'present', label: 'Present scroll' },
    script: 'contentdemo:scripts/interact',
    props: {
      requiresItem: 'fp_scroll',
      requiresCount: 1,
      consumeItem: true,
      loreKey: 'demo.quest.appraised',
      message: 'The appraisal is recorded in the ledger.',
      doneMessage: 'The appraisal is already recorded.',
    },
    collider: 0.32,
  },
);

function addPickup(
  id: string,
  name: string,
  mesh: string,
  interactionLabel: string,
  props: Record<string, string | number | boolean>,
) {
  addFunctionPrefab(id, name, mesh, {
    label: name,
    interaction: { id: 'take', label: interactionLabel },
    script: 'contentdemo:scripts/pickup',
    props,
  });
}

addPickup(
  'contentdemo:prefabs/pickup_key_gold',
  'Brass Key',
  'fantasyprops:models/Key_Gold.gltf',
  'Pick up brass key',
  { item: 'fp_gold_key', count: 1, loreKey: 'demo.quest.key_found' },
);
addPickup(
  'contentdemo:prefabs/pickup_tonic',
  'Fortifying Tonic',
  'fantasyprops:models/Potion_1.gltf',
  'Pick up tonic',
  { item: 'fp_fortifying_tonic', count: 1 },
);
addPickup(
  'contentdemo:prefabs/pickup_scroll',
  'Sealed Scroll',
  'fantasyprops:models/Scroll_1.gltf',
  'Pick up scroll',
  { item: 'fp_scroll', count: 1 },
);
addPickup(
  'contentdemo:prefabs/pickup_coin_pile',
  'Coin Pile',
  'fantasyprops:models/Coin_Pile_2.gltf',
  'Pick up coins',
  { item: 'fp_coin', count: 12, persist: false, respawnSeconds: 30 },
);
addPickup(
  'contentdemo:prefabs/pickup_brass_compass',
  'Brass Compass',
  'salvage:models/SM_Loot_BrassCompass.gltf',
  'Pick up brass compass',
  { item: 'slv_brass_compass', count: 1 },
);
addPickup(
  'contentdemo:prefabs/pickup_clock_intact',
  'Antique Mantel Clock (Intact)',
  'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf',
  'Pick up intact clock',
  { item: 'slv_antique_mantel_clock_intact', count: 1 },
);
addPickup(
  'contentdemo:prefabs/pickup_clock_cracked',
  'Antique Mantel Clock (Cracked)',
  'salvage:models/SM_Loot_AntiqueMantelClock_Cracked.gltf',
  'Pick up cracked clock',
  { item: 'slv_antique_mantel_clock_cracked', count: 1 },
);
addPickup(
  'contentdemo:prefabs/pickup_clock_broken',
  'Antique Mantel Clock (Broken)',
  'salvage:models/SM_Loot_AntiqueMantelClock_Broken.gltf',
  'Pick up broken clock',
  { item: 'slv_antique_mantel_clock_broken', count: 1 },
);
addPickup(
  'contentdemo:prefabs/pickup_ceramic_shard',
  'Ceramic Shard',
  'salvage:models/SM_Debris_CeramicShard.gltf',
  'Pick up ceramic shard',
  { item: 'slv_ceramic_shard', count: 1 },
);

// Modular structure: a 6 x 6 m ground floor, walls, a doorway and a 1 m loft reached by stairs.
for (const x of [13, 15, 17]) {
  for (const z of [9, 11, 13]) {
    addEntity('medievalvillage:prefabs/structure/floor/floor_wood_light', { x, y: 0, z }, 'Ground Floor');
  }
}
for (const x of [13, 15]) {
  for (const z of [9, 11]) {
    addEntity('medievalvillage:prefabs/structure/floor/floor_wood_light', { x, y: 1, z }, 'Loft Floor');
  }
}
for (const x of [13, 17]) {
  addEntity('medievalvillage:prefabs/structure/wall/wall_plaster_straight', { x, y: 0, z: 14 }, 'Front Wall');
}
for (const x of [13, 15, 17]) {
  addEntity('medievalvillage:prefabs/structure/wall/wall_plaster_straight', { x, y: 0, z: 8 }, 'Back Wall');
}
for (const z of [9, 11, 13]) {
  addEntity(
    'medievalvillage:prefabs/structure/wall/wall_plaster_straight',
    { x: 12, y: 0, z, yaw: 90 },
    'Left Wall',
  );
  addEntity(
    'medievalvillage:prefabs/structure/wall/wall_plaster_straight',
    { x: 18, y: 0, z, yaw: 90 },
    'Right Wall',
  );
}
addEntity(
  'medievalvillage:prefabs/structure/wall/wall_plaster_door_round',
  { x: 15, y: 0, z: 14 },
  'Front Doorway',
);
addEntity(
  'medievalvillage:prefabs/structure/door/door_frame_round_brick',
  { x: 15, y: 0, z: 14 },
  'Door Frame',
);
addEntity(
  'medievalvillage:prefabs/structure/stairs/stairs_exterior_straight',
  { x: 13.5, y: 0, z: 12.5 },
  'Loft Stairs',
);

// Animated C4 demonstration chest in the main yard, directly visible from spawn.
addEntity('contentdemo:prefabs/animated_chest', { x: 15.0, y: 0, z: 19.3 }, 'Yard Treasure Chest');

// Animated C4 demonstration characters sharing the reusable UAL profile on two
// differently proportioned skeletons, exercising automatic locomotion, AI actions,
// and explicit Lua-triggered animation interruption & restoration.
zone.ai = {
  behaviours: {
    yard_patrol: {
      name: 'Yard Patrol',
      defaults: { moveSpeed: 1.8, decisionCooldown: 1.5, useBuiltInLocomotion: true },
      actions: [
        { action: 'patrol_walk', weight: 2 },
        { action: 'inspect_yard', weight: 1 },
      ],
    },
    yard_appraiser: {
      name: 'Yard Appraiser',
      defaults: { moveSpeed: 1.6, decisionCooldown: 1.8, useBuiltInLocomotion: true },
      actions: [
        { action: 'appraiser_stroll', weight: 2 },
        { action: 'appraiser_flourish', weight: 1.5 },
      ],
    },
  },
  actions: {
    patrol_walk: {
      target: { kind: 'pointAroundSelf', minRadius: 1.2, maxRadius: 2.8 },
      scoring: { base: 40, considerations: [] },
      steps: [
        { kind: 'navigate', to: 'targetPoint', stopDistance: 0.35, sampleNear: true, timeoutSec: 10 },
        { kind: 'wait', seconds: 1.0 },
      ],
      cooldownSec: 1,
    },
    inspect_yard: {
      target: { kind: 'self' },
      scoring: { base: 30, considerations: [] },
      steps: [
        {
          kind: 'animate',
          clip: 'interact',
          state: 'interact',
          durationSec: 1.8,
          loop: false,
          awaitCompletion: true,
          onComplete: 'return',
          timeoutSec: 5,
        },
        { kind: 'wait', seconds: 0.6 },
      ],
      cooldownSec: 3,
    },
    appraiser_stroll: {
      target: { kind: 'pointAroundSelf', minRadius: 1.0, maxRadius: 2.4 },
      scoring: { base: 38, considerations: [] },
      steps: [
        { kind: 'navigate', to: 'targetPoint', stopDistance: 0.35, sampleNear: true, timeoutSec: 10 },
        { kind: 'wait', seconds: 0.8 },
      ],
      cooldownSec: 1,
    },
    appraiser_flourish: {
      target: { kind: 'self' },
      scoring: { base: 36, considerations: [] },
      steps: [
        {
          kind: 'animate',
          clip: 'attack',
          state: 'attack',
          durationSec: 1.2,
          loop: false,
          awaitCompletion: true,
          onComplete: 'return',
          timeoutSec: 4,
        },
        { kind: 'wait', seconds: 0.8 },
      ],
      cooldownSec: 2.5,
    },
  },
};

zone.entities.push(
  {
    id: 'yard_quartermaster',
    name: 'Yard Quartermaster',
    enabled: true,
    transform: { ...origin(), x: 13.2, y: 0, z: 16.5, yaw: 15 },
    mesh: 'engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
    representation: {
      base: 'engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
      animationProfile: 'contentdemo:animations/character_ual.json',
    },
    collider: 0.4,
    tags: ['content', 'pack/contentdemo', 'npc', 'demo/animated'],
    interactive: true,
    interactions: [{ id: 'animate', label: 'Greet' }],
    ai: {
      enabled: true,
      behaviour: 'yard_patrol',
      moveSpeed: 1.8,
      useBuiltInLocomotion: true,
    },
    scripts: [
      {
        script: 'contentdemo:scripts/anim_trigger',
        props: { actionState: 'wave', label: 'Greet', loop: false },
      },
    ],
    wires: [],
  },
  {
    id: 'appraiser_mara',
    name: 'Appraiser Mara',
    enabled: true,
    transform: { ...origin(), x: 16.8, y: 0, z: 16.5, yaw: -15 },
    mesh: 'engine:models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
    representation: {
      base: 'engine:models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
      animationProfile: 'contentdemo:animations/character_ual.json',
    },
    collider: 0.4,
    tags: ['content', 'pack/contentdemo', 'npc', 'demo/animated'],
    interactive: true,
    interactions: [{ id: 'animate', label: 'Cheer' }],
    ai: {
      enabled: true,
      behaviour: 'yard_appraiser',
      moveSpeed: 1.6,
      useBuiltInLocomotion: true,
    },
    scripts: [
      {
        script: 'contentdemo:scripts/anim_trigger',
        props: { actionState: 'cheer', label: 'Cheer', loop: true },
      },
    ],
    wires: [],
  },
);

// Functional objects inside the building.
addEntity('contentdemo:prefabs/chest_wood', { x: 13, y: 1.01, z: 9.3 }, 'Loft Chest');
addEntity('contentdemo:prefabs/bookstand', { x: 15, y: 1.01, z: 9.3 }, 'Appraisal Ledger');
addEntity('contentdemo:prefabs/bookcase', { x: 16.8, y: 0, z: 9.0 }, 'Looted Bookcase');
addEntity('contentdemo:prefabs/strongbox', { x: 16.7, y: 0, z: 11.0 }, 'Locked Strongbox');
addEntity('contentdemo:prefabs/supply_crate', { x: 16.5, y: 0, z: 12.7 }, 'Supply Crate');
addEntity('contentdemo:prefabs/supply_crate', { x: 18.5, y: 0, z: 18.5 }, 'Yard Supply Crate');

// Yard table and decorative props.
addEntity('fantasyprops:prefabs/furniture/table_large', { x: 11.5, y: 0, z: 19 }, 'Yard Table');
addEntity('fantasyprops:prefabs/containers/barrel', { x: 9.5, y: 0, z: 16.5 }, 'Yard Barrel');
addEntity('fantasyprops:prefabs/containers/crate_wooden', { x: 10.2, y: 0, z: 17.3 }, 'Yard Crate');
addEntity('fantasyprops:prefabs/furniture/bench', { x: 8.8, y: 0, z: 21 }, 'Yard Bench');
addEntity('medievalvillage:prefabs/props/prop_wagon', { x: 22, y: 0, z: 14, yaw: 90 }, 'Yard Wagon');

// Collectibles and condition variants.
addEntity('contentdemo:prefabs/pickup_key_gold', { x: 10.8, y: 0.82, z: 19 }, 'Brass Key Pickup');
addEntity('contentdemo:prefabs/pickup_tonic', { x: 11.8, y: 0.82, z: 19 }, 'Tonic Pickup');
addEntity('contentdemo:prefabs/pickup_scroll', { x: 12.5, y: 0.82, z: 18.9 }, 'Scroll Pickup');
addEntity('contentdemo:prefabs/pickup_coin_pile', { x: 15.5, y: 0, z: 18.2 }, 'Coin Pile Pickup');
addEntity(
  'contentdemo:prefabs/pickup_brass_compass',
  { x: 18.0, y: 0, z: 16.5 },
  'Brass Compass Pickup',
);
addEntity(
  'contentdemo:prefabs/pickup_clock_intact',
  { x: 18.0, y: 0, z: 20.0 },
  'Intact Clock Pickup',
);
addEntity(
  'contentdemo:prefabs/pickup_clock_cracked',
  { x: 19.2, y: 0, z: 20.4 },
  'Cracked Clock Pickup',
);
addEntity(
  'contentdemo:prefabs/pickup_clock_broken',
  { x: 20.4, y: 0, z: 19.8 },
  'Broken Clock Pickup',
);
addEntity(
  'contentdemo:prefabs/pickup_ceramic_shard',
  { x: 13.0, y: 0, z: 21.5 },
  'Ceramic Shard Pickup',
);

// Reusable functional prefabs powered by behaviors:shared (separate from raw source packs).
addEntity('medievalfunc:prefabs/doors/oak_door_round', { x: 10.2, y: 0, z: 14.0 }, 'Workshop Door');
addEntity(
  'medievalfunc:prefabs/windows/shutters_wide_round',
  { x: 12.0, y: 0, z: 14.0 },
  'Workshop Shutters',
);
addEntity(
  'fantasyfunc:prefabs/containers/apple_crate',
  { x: 11.0, y: 0, z: 15.6 },
  'Yard Apple Crate',
);
addEntity(
  'fantasyfunc:prefabs/destructibles/clay_vase',
  { x: 10.2, y: 0, z: 19.6 },
  'Clay Vase',
);
addEntity(
  'fantasyfunc:prefabs/workstations/smithing_anvil',
  { x: 20.2, y: 0, z: 16.5 },
  'Smithing Anvil',
);
addEntity(
  'fantasyfunc:prefabs/lighting/wall_torch',
  { x: 16.0, y: 1.4, z: 14.2 },
  'Workshop Wall Torch',
);
addEntity(
  'fantasyfunc:prefabs/containers/treasure_chest',
  { x: 20.2, y: 0, z: 18.2 },
  'Reusable Treasure Chest',
);
addEntity(
  'salvagefunc:prefabs/destructibles/antique_mantel_clock',
  { x: 19.0, y: 0, z: 17.5 },
  'Salvageable Mantel Clock',
);

mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, new Uint8Array(await encode(zone).arrayBuffer()));
console.log(
  `Wrote ${output}: ${zone.entities.length} entities, ${Object.keys(zone.prefabs).length} local prefabs, ${zone.libraryRefs?.length ?? 0} library refs`,
);
