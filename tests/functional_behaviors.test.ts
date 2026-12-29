import { advance } from '../src/engine/movement';
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { Simulation } from '../src/engine/simulation';
import { decode, encode, forkZone, makeZone, type Zone } from '../src/engine/world';
import { entity } from '../src/engine/scene';
import { rememberLibraries, type GameLibrary } from '../src/engine/gameplay/library';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { createClock } from '../src/scripting/clock';
import { openDirectoryPack } from '../src/resources/directory';

const sceneLua = readFileSync('src/scripting/lua/engine/scene.lua', 'utf8');
const stdlibModules: Record<string, string> = {};
(function walk(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.lua')) {
      const rel = relative('src/scripting/lua', full).replaceAll('\\', '/');
      if (rel !== 'engine/scene.lua') {
        stdlibModules[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
      }
    }
  }
})('src/scripting/lua');

async function loadBehaviorsLibrary(): Promise<GameLibrary> {
  const collection = await openDirectoryPack('content/packs/inkforge-behaviors', {
    allowServer: true,
  });
  const descriptor = collection.catalog.resources.find((d) => d.kind === 'library')!;
  const raw = await (await collection.read(descriptor)).text();
  return JSON.parse(raw) as GameLibrary;
}

const TEST_RPG = `
player: {}
items:
  test_key:
    name: Test Key
    maxStack: 1
  test_coin:
    name: Test Coin
    maxStack: 99
  test_ore:
    name: Iron Ore
    maxStack: 50
  test_ingot:
    name: Iron Ingot
    maxStack: 50
  test_scrap:
    name: Scrap
    maxStack: 50
  test_parts:
    name: Clock Parts
    maxStack: 50
  test_tool:
    name: Wrench
    maxStack: 1
`;

async function bootZone(
  zone: Zone,
  lib?: GameLibrary,
  store = new PlayerDataStore(),
) {
  const clock = createClock();
  const bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
    { EngineInfo: ENGINE_INFO },
    { wasmUri: 'node_modules/wasmoon/dist/glue.wasm', enableProxy: false, bindings: [jsonBindings] },
  );
  bridge.setGlobal('Clock', {
    now: clock.getClockTime,
    after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
    every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
    onTick: (f: (dt: number) => void) => clock.onTick(f),
    cancel: clock.cancelTimer,
  });

  const initLib: GameLibrary = {
    version: 1,
    id: 'test:init',
    name: 'Test Init',
    rpg: TEST_RPG,
    scripts: {
      'test:init': {
        source: `
          local Vitals = require("core.Vitals")
          local Inventory = require("core.Inventory")
          Vitals.RegisterPool({ id = "health", max = 100, initial = 100, isHealth = true })
          Inventory.EnsureActor("p1")
          return {}
        `,
        defaults: {},
        kind: 'init',
        audience: 'server',
      },
      'test:ops': {
        source: `
          local Ops = {}
          function Ops:OnReady()
            self.entity:SetInteractions({
              { id = "grant:test_key:1", label = "Key" },
              { id = "grant:test_ore:2", label = "Ore" },
              { id = "grant:test_parts:1", label = "Parts" },
              { id = "grant:test_tool:1", label = "Tool" },
              { id = "dmg:clock-1:15", label = "Dmg15" },
              { id = "dmg:clock-1:30", label = "Dmg30" },
            })
            self.entity:Connect("interacted", function(_actor, action)
              local kind, target, amount = string.match(action or "", "^([^:]+):([^:]+):(%d+)$")
              if kind == "grant" then
                require("core.Inventory").Add("p1", target, tonumber(amount))
              elseif kind == "dmg" then
                require("core.Vitals").Damage("npc:" .. target, tonumber(amount), { source = "p1" })
              end
            end)
          end
          return Ops
        `,
        defaults: {},
        kind: 'behaviour',
        audience: 'server',
      },
    },
  };
  if (lib) {
    const ops = entity('TestOps', { x: 0, y: 0, z: 0 });
    ops.id = '__test_ops__';
    ops.scripts.push({ script: 'test:ops', props: { target: '', count: 1 } });
    zone.entities.push(ops);
    rememberLibraries(zone, [initLib, lib]);
  }

  const logs: string[] = [];
  const chats: string[] = [];
  const sim = new Simulation(zone, bridge, sceneLua, (m) => logs.push(m), undefined, {
    side: 'standalone',
    clock,
    stdlibModules,
    playerData: store,
    localActorId: 'p1',
    onChat: (m) => chats.push(m.text),
  });
  // Flush initial OnReady handlers.
  sim.update(0.01);

  return {
    sim,
    bridge,
    clock,
    logs,
    chats,
    interact(targetId: string, action: string) {
      return sim.performActorInteraction(undefined, 'p1', targetId, action, {
        actorPos: sim.scene.position(targetId),
        skipRangeCheck: true,
      });
    },
    inventoryCount(itemId: string): number {
      const sheet = sim.character('p1', 'view');
      const rows = Array.isArray(sheet.items) ? sheet.items : [];
      return rows.filter((r) => r.id === itemId).reduce((sum, r) => sum + r.count, 0);
    },
    async grant(itemId: string, count = 1) {
      sim.performActorInteraction(undefined, 'p1', '__test_ops__', `grant:${itemId}:${count}`, {
        actorPos: sim.scene.position('__test_ops__'),
        skipRangeCheck: true,
      });
      sim.update(0.01);
    },
    async damageVitals(targetId: string, amount: number) {
      sim.performActorInteraction(undefined, 'p1', '__test_ops__', `dmg:${targetId}:${amount}`, {
        actorPos: sim.scene.position('__test_ops__'),
        skipRangeCheck: true,
      });
      sim.update(0.01);
    },
    step(seconds: number) {
      const dt = 0.05;
      const ticks = Math.ceil(seconds / dt);
      for (let i = 0; i < ticks; i++) sim.update(dt);
    },
    async close() {
      sim.dispose();
      await bridge.close();
    },
  };
}

describe('reusable behaviors:shared library', () => {
  test('container handles lock, loot, native hold animation, child swap, and reload restore', async () => {
    const lib = await loadBehaviorsLibrary();
    const store = new PlayerDataStore();

    const makeTestZone = () => {
      const z = makeZone('Behaviors Chest', { surfaces: [], images: {} });
      const chest = entity('Chest', { x: 2, y: 0, z: 2 });
      chest.id = 'chest-1';
      chest.scripts.push({
        script: 'behaviors:scripts/container',
        props: {
          persistKey: 'chest-main',
          requiresItem: 'test_key',
          consumeItem: true,
          grantItem: 'test_coin',
          grantCount: 3,
          openAnim: 'Chest_Open',
          closeAnim: 'Chest_Close',
          openedAnim: 'Chest_Opened',
          closedAnim: 'Chest_Closed',
          toggleOpenClose: true,
        },
      });
      const crate = entity('Crate', { x: 4, y: 0, z: 2 });
      crate.id = 'crate-1';
      crate.scripts.push({
        script: 'behaviors:scripts/container',
        props: {
          persistKey: 'crate-swap',
          grantItem: 'test_ore',
          grantCount: 2,
          fullChild: 'Full',
          emptyChild: 'Empty',
        },
      });
      const full = entity('Full');
      full.id = 'crate-full';
      full.parent = crate.id;
      const empty = entity('Empty');
      empty.id = 'crate-empty';
      empty.parent = crate.id;
      z.entities.push(chest, crate, full, empty);
      return z;
    };

    const run1 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run1.sim.scene.nodes.get('chest-1')!.interactions?.[0]?.label).toBe('Locked');
      run1.interact('chest-1', 'open');
      run1.sim.update(0.01);
      expect(run1.sim.scene.nodes.get('chest-1')!.interactions?.[0]?.label).toBe('Locked');

      await run1.grant('test_key', 1);
      run1.interact('chest-1', 'open');
      run1.sim.update(0.01);
      expect(run1.sim.scene.nodes.get('chest-1')!.interactions?.[0]?.label).toBe('Close');
      expect(run1.inventoryCount('test_coin')).toBe(3);
      expect(run1.inventoryCount('test_key')).toBe(0);
      expect(run1.sim.getAnimationState('chest-1')?.clip).toBe('Chest_Open');
      expect(run1.sim.getAnimationState('chest-1')?.hold).toBeDefined();

      expect(run1.sim.scene.enabled.has('crate-full')).toBe(true);
      expect(run1.sim.scene.enabled.has('crate-empty')).toBe(false);
      run1.interact('crate-1', 'open');
      run1.sim.update(0.01);
      expect(run1.inventoryCount('test_ore')).toBe(2);
      expect(run1.sim.scene.enabled.has('crate-full')).toBe(false);
      expect(run1.sim.scene.enabled.has('crate-empty')).toBe(true);
    } finally {
      await run1.close();
    }

    const run2 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run2.sim.scene.nodes.get('chest-1')!.interactions?.[0]?.label).toBe('Close');
      expect(run2.sim.getAnimationState('chest-1')?.clip).toBe('Chest_Opened');
      expect(run2.sim.scene.enabled.has('crate-full')).toBe(false);
      expect(run2.sim.scene.enabled.has('crate-empty')).toBe(true);
    } finally {
      await run2.close();
    }
  });

  test('door supports swing (yaw + collider + lock + autoClose) and swap modes with persistence', async () => {
    const lib = await loadBehaviorsLibrary();
    const store = new PlayerDataStore();

    const makeTestZone = () => {
      const z = makeZone('Behaviors Door', { surfaces: [], images: {} });
      const door = entity('Oak Door', { x: 2, y: 0, z: 2 });
      door.id = 'door-1';
      door.scripts.push({
        script: 'behaviors:scripts/door',
        props: {
          persistKey: 'door-main',
          mode: 'swing',
          leafChild: 'Leaf',
          colliderChild: 'Collider',
          openAngle: 90,
          requiresItem: 'test_key',
          autoCloseSeconds: 0.2,
        },
      });
      const leaf = entity('Leaf');
      leaf.id = 'door-leaf';
      leaf.parent = door.id;
      const col = entity('Collider');
      col.id = 'door-col';
      col.parent = door.id;

      const shutter = entity('Shutters', { x: 5, y: 0, z: 2 });
      shutter.id = 'shutter-1';
      shutter.scripts.push({
        script: 'behaviors:scripts/door',
        props: {
          persistKey: 'shutter-main',
          mode: 'swap',
          closedChild: 'Closed',
          openChild: 'Open',
        },
      });
      const closed = entity('Closed');
      closed.id = 'shutter-closed';
      closed.parent = shutter.id;
      const opened = entity('Open');
      opened.id = 'shutter-open';
      opened.parent = shutter.id;

      z.entities.push(door, leaf, col, shutter, closed, opened);
      return z;
    };

    const run1 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run1.sim.scene.enabled.has('door-col')).toBe(true);
      run1.interact('door-1', 'toggle');
      run1.sim.update(0.01);
      expect(run1.sim.scene.nodes.get('door-leaf')!.transform.yaw).toBe(0);

      await run1.grant('test_key', 1);
      run1.interact('door-1', 'toggle');
      run1.sim.update(0.01);
      expect(run1.sim.scene.nodes.get('door-leaf')!.transform.yaw).toBe(90);
      expect(run1.sim.scene.enabled.has('door-col')).toBe(false);

      run1.step(0.3);
      expect(run1.sim.scene.nodes.get('door-leaf')!.transform.yaw).toBe(0);
      expect(run1.sim.scene.enabled.has('door-col')).toBe(true);

      expect(run1.sim.scene.enabled.has('shutter-closed')).toBe(true);
      expect(run1.sim.scene.enabled.has('shutter-open')).toBe(false);
      run1.interact('shutter-1', 'toggle');
      run1.sim.update(0.01);
      expect(run1.sim.scene.enabled.has('shutter-closed')).toBe(false);
      expect(run1.sim.scene.enabled.has('shutter-open')).toBe(true);
    } finally {
      await run1.close();
    }

    const run2 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run2.sim.scene.enabled.has('shutter-closed')).toBe(false);
      expect(run2.sim.scene.enabled.has('shutter-open')).toBe(true);
    } finally {
      await run2.close();
    }
  });

  test('pickup collects, persists, and respawns cleanly via visualChild', async () => {
    const lib = await loadBehaviorsLibrary();
    const z = makeZone('Behaviors Pickup', { surfaces: [], images: {} });
    const pickup = entity('Coin Pickup', { x: 2, y: 0, z: 2 });
    pickup.id = 'pickup-1';
    pickup.scripts.push({
      script: 'behaviors:scripts/pickup',
      props: {
        persistKey: 'coin-1',
        itemId: 'test_coin',
        count: 5,
        visualChild: 'Visual',
        respawnSeconds: 0.2,
      },
    });
    const visual = entity('Visual');
    visual.id = 'pickup-vis';
    visual.parent = pickup.id;
    z.entities.push(pickup, visual);

    const run = await bootZone(z, lib);
    try {
      expect(run.sim.scene.enabled.has('pickup-vis')).toBe(true);
      run.interact('pickup-1', 'pickup');
      run.sim.update(0.01);
      expect(run.inventoryCount('test_coin')).toBe(5);
      expect(run.sim.scene.enabled.has('pickup-vis')).toBe(false);
      run.step(0.3);
      expect(run.sim.scene.enabled.has('pickup-vis')).toBe(true);
    } finally {
      await run.close();
    }
  });

  test('destructible transitions intact -> cracked -> broken via combat & interact, salvages, repairs, and persists', async () => {
    const lib = await loadBehaviorsLibrary();
    const store = new PlayerDataStore();

    const makeTestZone = () => {
      const z = makeZone('Behaviors Destructible', { surfaces: [], images: {} });
      const clock = entity('Clock', { x: 2, y: 0, z: 2 });
      clock.id = 'clock-1';
      clock.scripts.push({
        script: 'behaviors:scripts/destructible',
        props: {
          persistKey: 'clock-main',
          intactChild: 'Intact',
          crackedChild: 'Cracked',
          brokenChild: 'Broken',
          maxHp: 30,
          crackedRatio: 0.5,
          hitDamage: 15,
          brokenSalvageItem: 'test_scrap',
          brokenSalvageCount: 2,
          allowRepair: true,
          repairItem: 'test_parts',
          repairCount: 1,
        },
      });
      const intact = entity('Intact');
      intact.id = 'c-intact';
      intact.parent = clock.id;
      const cracked = entity('Cracked');
      cracked.id = 'c-cracked';
      cracked.parent = clock.id;
      const broken = entity('Broken');
      broken.id = 'c-broken';
      broken.parent = clock.id;
      z.entities.push(clock, intact, cracked, broken);
      return z;
    };

    const run1 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run1.sim.scene.enabled.has('c-intact')).toBe(true);
      await run1.damageVitals('clock-1', 15);
      expect(run1.sim.scene.enabled.has('c-cracked')).toBe(true);
      expect(run1.sim.scene.enabled.has('c-intact')).toBe(false);

      run1.interact('clock-1', 'break');
      run1.sim.update(0.01);
      expect(run1.sim.scene.enabled.has('c-broken')).toBe(true);
    } finally {
      await run1.close();
    }

    const run2 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run2.sim.scene.enabled.has('c-broken')).toBe(true);
      await run2.grant('test_parts', 1);
      run2.interact('clock-1', 'repair');
      run2.sim.update(0.01);
      expect(run2.sim.scene.enabled.has('c-intact')).toBe(true);

      await run2.damageVitals('clock-1', 30);
      expect(run2.sim.scene.enabled.has('c-broken')).toBe(true);
      run2.interact('clock-1', 'salvage');
      run2.sim.update(0.01);
      expect(run2.inventoryCount('test_scrap')).toBe(2);
      expect(run2.sim.scene.enabled.has('c-broken')).toBe(false);
    } finally {
      await run2.close();
    }
  });

  test('workstation crafts via scalar props, enforces ingredients & tools', async () => {
    const lib = await loadBehaviorsLibrary();
    const z = makeZone('Behaviors Workstation', { surfaces: [], images: {} });
    const anvil = entity('Anvil', { x: 2, y: 0, z: 2 });
    anvil.id = 'anvil-1';
    anvil.scripts.push({
      script: 'behaviors:scripts/workstation',
      props: {
        stationTag: 'smithing',
        craftLabel: 'Forge Ingot',
        inputItem: 'test_ore',
        inputCount: 2,
        outputItem: 'test_ingot',
        outputCount: 1,
        requiredToolItem: 'test_tool',
      },
    });
    z.entities.push(anvil);

    const run = await bootZone(z, lib);
    try {
      run.interact('anvil-1', 'craft');
      run.sim.update(0.01);
      expect(run.inventoryCount('test_ingot')).toBe(0);

      await run.grant('test_tool', 1);
      run.interact('anvil-1', 'craft');
      run.sim.update(0.01);
      expect(run.inventoryCount('test_ingot')).toBe(0);

      await run.grant('test_ore', 2);
      run.interact('anvil-1', 'craft');
      run.sim.update(0.01);
      expect(run.inventoryCount('test_ingot')).toBe(1);
      expect(run.inventoryCount('test_ore')).toBe(0);
    } finally {
      await run.close();
    }
  });

  test('light_fixture toggles light color, persists state, and npc_actor plays animation state', async () => {
    const lib = await loadBehaviorsLibrary();
    lib.scripts!['test:transform'] = {
      source: `local T = {}
        function T:OnReady()
          self.entity:SetPitch(12)
          self.entity:SetRoll(-8)
          self.entity:SetScale(1.25)
        end
        return T`,
      defaults: {},
      kind: 'behaviour',
      audience: 'server',
    };
    const store = new PlayerDataStore();

    const makeTestZone = () => {
      const z = makeZone('Behaviors Light & NPC', { surfaces: [], images: {} });
      const torch = entity('Torch', { x: 2, y: 0, z: 2 });
      torch.id = 'torch-1';
      torch.scripts.push({
        script: 'behaviors:scripts/light_fixture',
        props: { persistKey: 'torch-main', lightColor: '#ff8833', startsLit: false, lightOffsetX: 0.4, lightOffsetY: 2.2, lightOffsetZ: -0.3 },
      });
      const transformed = entity('Transformed');
      transformed.id = 'transform-1';
      transformed.scripts.push({ script: 'test:transform', props: {} });
      const npc = entity('Quartermaster', { x: 4, y: 0, z: 2 });
      npc.id = 'npc-1';
      npc.scripts.push({
        script: 'behaviors:scripts/npc_actor',
        props: { interactLabel: 'Wave', animState: 'wave', animDuration: 0.25 },
      });
      z.entities.push(torch, npc, transformed);
      return z;
    };

    const run1 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run1.sim.scene.nodes.get('torch-1')!.light || '').toBe('');
      expect(run1.sim.scene.nodes.get('transform-1')!.transform).toMatchObject({ pitch: 12, roll: -8, scale: 1.25 });
      run1.interact('torch-1', 'toggle');
      run1.sim.update(0.01);
      expect(run1.sim.scene.nodes.get('torch-1')!.light).toBe('#ff8833');
      expect(run1.sim.scene.nodes.get('torch-1')!).toMatchObject({ lightOffsetX: 0.4, lightOffsetY: 2.2, lightOffsetZ: -0.3 });
      expect(run1.sim.scene.nodes.get('torch-1')!.interactions?.[0]?.label).toBe('Extinguish');

      run1.interact('npc-1', 'interact');
      run1.sim.update(0.01);
      expect(run1.sim.getAnimationState('npc-1')?.stateId).toBe('wave');
      run1.step(0.35);
      expect(run1.sim.getAnimationState('npc-1')).toBeUndefined();
    } finally {
      await run1.close();
    }

    const run2 = await bootZone(makeTestZone(), lib, store);
    try {
      expect(run2.sim.scene.nodes.get('torch-1')!.light).toBe('#ff8833');
      expect(run2.sim.scene.nodes.get('torch-1')!).toMatchObject({ lightOffsetX: 0.4, lightOffsetY: 2.2, lightOffsetZ: -0.3 });
      expect(run2.sim.scene.nodes.get('torch-1')!.interactions?.[0]?.label).toBe('Extinguish');
    } finally {
      await run2.close();
    }
  });
});

test('Beacon Rush counts each stone once, resets after victory and times out', async () => {
  const zone = await decode(Bun.file('public/beacon-rush.inkforge'));
  const game = await bootZone(zone);
  try {
    const { sim } = game;
    const use = (name: string) => {
      const stone = zone.entities.find((e) => e.name === name)!;
      const p = sim.player;
      const { x, z } = stone.transform;
      Object.assign(p, advance(zone, sim.scene, p, x - p.x, z - p.z));
      const action = sim.nearbyInteractions().find((item) => item.entityId === stone.id);
      expect(action).toBeDefined();
      sim.performActorInteraction(undefined, 'p1', stone.id, action!.actionId, { actorPos: p });
    };
    expect(sim.nearbyInteractions()[0]?.actionLabel).toBe('Start Beacon Rush');
    use('Start');
    expect(game.chats.filter((m) => m.includes('Light all 4'))).toHaveLength(1);
    for (const name of ['East', 'East', 'West', 'North', 'South']) use(name);
    expect(game.chats.filter((m) => m.includes('lit!'))).toHaveLength(4);
    expect(game.chats.some((m) => m.includes('Team wins'))).toBe(true);
    use('Start');
    use('North');
    game.step(46);
    expect(game.chats.some((m) => m.includes('Time up'))).toBe(true);
    use('Start');
    use('North');
    expect(game.chats.at(-1)).toContain('1/4');
  } finally {
    await game.close();
  }
});

test('forking a saved game isolates edits, self-transfers and the save slot', async () => {
  const original = await decode(Bun.file('public/beacon-rush.inkforge'));
  original.transitions.home = { zone: original.id, spawn: 'start' };
  original.transitions.other = { zone: 'mill' };
  const copy = forkZone(original, 'Relay');
  const start = copy.entities.find(e => e.name === 'Start')!;
  start.scripts[0].props.seconds = 72;
  copy.terrain.heights[0] = 100;
  const saved = await decode(encode(copy));
  expect(saved.id).not.toBe(original.id);
  expect(saved.name).toBe('Relay');
  expect(saved.transitions.home.zone).toBe(saved.id);
  expect(saved.transitions.other.zone).toBe('mill');
  expect(original.terrain.heights[0]).not.toBe(100);
  expect(original.entities.find(e=>e.id===start.id)!.scripts[0].props.seconds).toBe(45);
  expect(saved.entities.find(e=>e.id===start.id)!.scripts[0].props.seconds).toBe(72);
});

test('Cinderworks shifts are personal, pay RPG rewards and retain records across reloads', async () => {
  const store = new PlayerDataStore();
  const load = async () => bootZone(await decode(Bun.file('public/cinderworks.inkforge')), undefined, store);
  const game = await load();
  try {
    const options = game.sim.nearbyInteractions();
    expect(options.map(o => o.actionId)).toEqual(['orders','cast','stoke','vent']);
    const use = (action: string, actor = 'p1') => game.sim.performActorInteraction(
      undefined, actor, options[0].entityId, action, { actorPos: game.sim.player });
    use('orders');
    expect(game.chats.join(' ')).toContain('Deliver 13');
    use('stoke');
    use('cast', 'p2');
    use('vent');
    for (let i=0;i<4;i++) use('cast');
    expect(game.chats.at(-1)).toContain('Contract won!');
    expect(game.inventoryCount('forge_seal')).toBe(1);
    expect(store.get('p1','foundry','world')).toMatchObject({best:13,wins:1});
    expect(store.get('p2','foundry','world')).toBeUndefined();
    for(let i=0;i<6;i++) use('cast');
    expect(game.chats.at(-1)).toContain('Short delivery');
    for(let i=0;i<4 && !game.chats.at(-1)?.includes('Meltdown');i++) use('stoke');
    expect(game.chats.at(-1)).toContain('Meltdown');
    use('cast');
    expect(game.chats.at(-1)).toContain('5 turns left');
  } finally { await game.close(); }
  const replay = await load();
  try {
    replay.interact(replay.sim.nearbyInteractions()[0].entityId,'orders');
    expect(replay.chats.join(' ')).toContain('Contracts won: 1');
    expect(replay.chats.at(-1)).toContain('to begin');
  } finally { await replay.close(); }
});

test('an author can rename and remove objectives without rewriting Rush.lua', async () => {
  const zone = await decode(Bun.file('public/beacon-rush.inkforge'));
  const group = zone.entities.find(e => e.name === 'Objectives')!;
  const stone = zone.entities.find(e => e.parent === group.id)!;
  stone.name = 'Lantern';
  zone.entities = zone.entities.filter(e => e.parent !== group.id || e === stone);
  const start = zone.entities.find(e => e.name === 'Start')!;
  start.scripts[0].props.seconds = 72;
  const game = await bootZone(await decode(encode(zone)));
  try {
    expect(game.sim.scene.nodes.get(stone.id)?.interactions?.[0]?.label).toBe('Light Lantern');
    game.interact(start.id, 'start');
    expect(game.chats.at(-1)).toContain('72s');
    game.interact(stone.id, 'tag');
    expect(game.chats.join(' ')).toContain('Lantern lit! 1/1');
    expect(game.chats.at(-1)).toContain('Team wins!');
    expect(game.sim.scene.nodes.get(stone.id)?.interactions?.[0]?.label).toBe('Light Lantern');
  } finally { await game.close(); }
});
