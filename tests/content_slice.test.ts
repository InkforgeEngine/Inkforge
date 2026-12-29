import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { Simulation } from '../src/engine/simulation';
import { decode, instance, type Zone } from '../src/engine/world';
import { SceneData, entity } from '../src/engine/scene';
import {
  rememberLibraries,
  type GameLibrary,
  type JournalView,
} from '../src/engine/gameplay/library';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { createClock } from '../src/scripting/clock';
import { createNav } from '../src/engine/navigation/query';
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

const PACK_SLUGS = [
  'fantasy-props',
  'medieval-village',
  'coop-salvage',
  'contentdemo',
  'inkforge-behaviors',
  'fantasy-functional',
  'medieval-functional',
  'salvage-functional',
];
const packsExist = PACK_SLUGS.every((slug) => existsSync(join('content/packs', slug, 'pack.yaml')));

async function loadLibraries(): Promise<GameLibrary[]> {
  const out: GameLibrary[] = [];
  for (const slug of PACK_SLUGS) {
    const collection = await openDirectoryPack(join('content/packs', slug), { allowServer: true });
    const descriptor = collection.catalog.resources.find((d) => d.kind === 'library')!;
    const raw = await (await collection.read(descriptor)).text();
    out.push(JSON.parse(raw) as GameLibrary);
  }
  return out;
}

async function makeBridge() {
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
  return { bridge, clock };
}

function createSim(
  zone: Zone,
  libraries: GameLibrary[],
  bridge: Awaited<ReturnType<typeof createLuaBridge<EngineGlobals, EngineEvents>>>,
  clock: ReturnType<typeof createClock>,
  store: PlayerDataStore,
  state: { chats: string[]; journal: JournalView; logs: string[] },
  extra: Partial<ConstructorParameters<typeof Simulation>[5]> = {},
) {
  rememberLibraries(zone, libraries);
  return new Simulation(zone, bridge, sceneLua, (message) => state.logs.push(message), undefined, {
    side: 'standalone',
    clock,
    stdlibModules,
    playerData: store,
    localActorId: 'alice',
    onChat: (message) => state.chats.push(message.text),
    onJournalView: (_actor, view) => {
      state.journal = view;
    },
    ...extra,
  });
}

function inventoryOf(sim: Simulation): Record<string, number> {
  const sheet = sim.character('alice', 'view');
  const rows = Array.isArray(sheet.items) ? sheet.items : [];
  const out: Record<string, number> = {};
  for (const row of rows) out[row.id] = (out[row.id] ?? 0) + row.count;
  return out;
}

function interact(sim: Simulation, name: string, action: string) {
  const target = [...sim.scene.nodes.values()].find((e) => e.name === name);
  if (!target) return 'target-unavailable';
  return sim.performActorInteraction(undefined, 'alice', target.id, action, {
    actorPos: sim.scene.position(target.id),
    skipRangeCheck: true,
  });
}

describe('content demonstration slice', () => {
  test.skipIf(!packsExist)(
    'runs pickups, locked and unlocked containers, condition variants and the journal quest in standalone',
    async () => {
      const libraries = await loadLibraries();
      const { bridge, clock } = await makeBridge();
      const store = new PlayerDataStore();
      const state = { chats: [] as string[], journal: [] as JournalView, logs: [] as string[] };
      const sim = createSim(
        await decode(Bun.file('public/content-demo.inkforge')),
        libraries,
        bridge,
        clock,
        store,
        state,
      );

      // The ledger interaction is gated by the scroll item before any loot exists.
      expect(interact(sim, 'Appraisal Ledger', 'present')).toBe(true);
      expect(store.get('alice', 'lore_keys', 'realm')).toBeUndefined();
      expect(state.chats).toContain('Requires Sealed Scroll.');

      // The locked strongbox refuses access without the key and leaves its contents unseeded.
      expect(interact(sim, 'Locked Strongbox', 'open')).toBe(true);
      expect(inventoryOf(sim)).toEqual({});
      expect(state.chats).toContain('Requires Brass Key.');

      const keyEntity = [...sim.scene.nodes.values()].find((e) => e.name === 'Brass Key Pickup')!;
      expect(interact(sim, 'Brass Key Pickup', 'take')).toBe(true);
      sim.update(0.02);
      expect(inventoryOf(sim).fp_gold_key).toBe(1);
      expect(sim.scene.nodes.has(keyEntity.id)).toBe(false);
      expect(interact(sim, 'Brass Key Pickup', 'take')).toBe('target-unavailable');

      // Opening the strongbox consumes the key and grants its sealed scroll plus coins.
      expect(interact(sim, 'Locked Strongbox', 'open')).toBe(true);
      expect(inventoryOf(sim).fp_gold_key).toBeUndefined();
      expect(inventoryOf(sim).fp_scroll).toBe(1);
      expect(inventoryOf(sim).fp_coin).toBeGreaterThan(0);
      const afterStrongbox = inventoryOf(sim);
      expect(interact(sim, 'Locked Strongbox', 'open')).toBe(true);
      expect(inventoryOf(sim)).toEqual(afterStrongbox);
      expect(state.chats).toContain('Empty.');

      // Chests, bookcases and supply crates transfer exactly once.
      expect(interact(sim, 'Loft Chest', 'open')).toBe(true);
      const afterChest = inventoryOf(sim);
      expect(interact(sim, 'Loft Chest', 'open')).toBe(true);
      expect(inventoryOf(sim)).toEqual(afterChest);
      expect(interact(sim, 'Looted Bookcase', 'open')).toBe(true);
      const afterBookcase = inventoryOf(sim);
      expect(afterBookcase.fp_scroll).toBeGreaterThanOrEqual(2);
      expect(interact(sim, 'Looted Bookcase', 'open')).toBe(true);
      expect(inventoryOf(sim)).toEqual(afterBookcase);
      expect(interact(sim, 'Supply Crate', 'open')).toBe(true);
      const afterSupply = inventoryOf(sim);
      expect(afterSupply.mv_village_charter).toBe(1);
      expect((afterSupply.mv_timber ?? 0) + (afterSupply.mv_roof_tile ?? 0)).toBeGreaterThan(0);

      // Salvage condition variants stay distinct in inventory.
      for (const [name, item] of [
        ['Brass Compass Pickup', 'slv_brass_compass'],
        ['Intact Clock Pickup', 'slv_antique_mantel_clock_intact'],
        ['Cracked Clock Pickup', 'slv_antique_mantel_clock_cracked'],
        ['Broken Clock Pickup', 'slv_antique_mantel_clock_broken'],
        ['Ceramic Shard Pickup', 'slv_ceramic_shard'],
      ]) {
        expect(interact(sim, name, 'take')).toBe(true);
        expect(inventoryOf(sim)[item]).toBe(1);
      }

      // Presenting the scroll completes all three journal objectives.
      const beforeLedger = inventoryOf(sim).fp_scroll;
      expect(interact(sim, 'Appraisal Ledger', 'present')).toBe(true);
      expect(inventoryOf(sim).fp_scroll).toBe(beforeLedger - 1);
      const lore = store.get('alice', 'lore_keys', 'realm') as Record<string, boolean>;
      expect(lore['demo.quest.key_found']).toBe(true);
      expect(lore['demo.quest.strongbox_opened']).toBe(true);
      expect(lore['demo.quest.appraised']).toBe(true);
      const entry = state.journal.find((item) => item.id === 'appraisal_ledger');
      expect(entry?.state).toBe('complete');
      expect(entry?.objectives.every((objective) => objective.done)).toBe(true);
      expect(state.logs).toEqual([]);

      sim.dispose();
      bridge.close();
    },
  );

  test.skipIf(!packsExist)(
    'persists pickups and containers across a world reload and does not lose loot when inventory is full',
    async () => {
      const libraries = await loadLibraries();
      const { bridge, clock } = await makeBridge();
      const store = new PlayerDataStore();
      const state = { chats: [] as string[], journal: [] as JournalView, logs: [] as string[] };

      const zone1 = await decode(Bun.file('public/content-demo.inkforge'));
      const sim1 = createSim(zone1, libraries, bridge, clock, store, state);
      const chestId = [...sim1.scene.nodes.values()].find((e) => e.name === 'Loft Chest')!.id;
      const keyId = [...sim1.scene.nodes.values()].find((e) => e.name === 'Brass Key Pickup')!.id;
      expect(interact(sim1, 'Brass Key Pickup', 'take')).toBe(true);
      expect(interact(sim1, 'Loft Chest', 'open')).toBe(true);
      const beforeReload = inventoryOf(sim1);
      sim1.dispose();

      const zone2 = await decode(Bun.file('public/content-demo.inkforge'));
      const sim2 = createSim(zone2, libraries, bridge, clock, store, state);
      sim2.update(0.02);
      expect(sim2.scene.nodes.has(keyId)).toBe(false);
      expect(interact(sim2, 'Loft Chest', 'open')).toBe(true);
      expect(inventoryOf(sim2)).toEqual(beforeReload);
      expect(store.get('container:' + chestId, 'container:' + chestId, 'world')).toBeDefined();

      // Fill all 32 inventory slots with unique max-stack-1 items, then try a pickup and a container.
      const fullStore = new PlayerDataStore();
      const fullZone = await decode(Bun.file('public/content-demo.inkforge'));
      const dummyItems = Array.from(
        { length: 32 },
        (_, i) => `  test_fill_${i}: { name: "Fill ${i}", maxStack: 1 }`,
      );
      fullZone.rpg = [
        'player:',
        '  items:',
        ...Array.from({ length: 32 }, (_, i) => `    test_fill_${i}: 1`),
        'items:',
        ...dummyItems,
      ].join('\n');
      const fullState = { chats: [] as string[], journal: [] as JournalView, logs: [] as string[] };
      const fullSim = createSim(fullZone, libraries, bridge, clock, fullStore, fullState);
      expect(
        Object.values(inventoryOf(fullSim)).reduce((sum, count) => sum + count, 0),
      ).toBe(32);
      const tonicEntity = [...fullSim.scene.nodes.values()].find((e) => e.name === 'Tonic Pickup')!;
      expect(interact(fullSim, 'Tonic Pickup', 'take')).toBe(true);
      expect(fullSim.scene.nodes.has(tonicEntity.id)).toBe(true);
      expect(inventoryOf(fullSim).fp_fortifying_tonic).toBeUndefined();
      expect(fullState.chats).toContain('Inventory full.');
      expect(interact(fullSim, 'Locked Strongbox', 'open')).toBe(true);
      expect(fullState.logs).toEqual([]);
      fullSim.dispose();
      bridge.close();
    },
  );

  test.skipIf(!packsExist)(
    'restores a respawning pickup and exposes every collectible interaction',
    async () => {
      const libraries = await loadLibraries();
      const { bridge, clock } = await makeBridge();
      const store = new PlayerDataStore();
      const state = { chats: [] as string[], journal: [] as JournalView, logs: [] as string[] };
      const zone = await decode(Bun.file('public/content-demo.inkforge'));

      // Replace the renewable coin pickup's delay with a short test value, keeping the same script/props shape.
      const coinEntity = zone.entities.find((e) => e.name === 'Coin Pile Pickup')!;
      coinEntity.scripts[0].props.respawnSeconds = 0.2;
      const sim = createSim(zone, libraries, bridge, clock, store, state);
      const coinId = coinEntity.id;
      expect(interact(sim, 'Coin Pile Pickup', 'take')).toBe(true);
      expect(sim.scene.nodes.has(coinId)).toBe(true);
      expect(sim.scene.nodes.get(coinId)?.enabled).toBe(true);
      expect(sim.scene.nodes.get(coinId)?.interactions ?? []).toEqual([]);
      expect(sim.scene.nodes.get(coinId)?.transform.y).toBe(-1000);
      expect(inventoryOf(sim).fp_coin).toBe(12);
      sim.update(0.25);
      expect(sim.scene.nodes.get(coinId)?.interactions).toHaveLength(1);
      expect(sim.scene.nodes.get(coinId)?.transform.y).toBe(0);
      expect(interact(sim, 'Coin Pile Pickup', 'take')).toBe(true);
      expect(inventoryOf(sim).fp_coin).toBe(24);
      expect(state.logs).toEqual([]);
      sim.dispose();
      bridge.close();
    },
  );

  test.skipIf(!packsExist)(
    'routes a human from outside through the doorway and stairs to the loft',
    async () => {
      const zone = await decode(Bun.file('public/content-demo.inkforge'));
      const scene = new SceneData(zone.entities);
      const nav = createNav({ zone, scene }, { maxBuildMsPerQuery: 100 });
      const settle = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }) => {
        let result = nav.findPath(from, to, 'human');
        let rounds = 0;
        while (result.status === 'budget' && nav.pending() > 0 && rounds++ < 20) {
          while (nav.pending() > 0) nav.tick(8);
          result = nav.findPath(from, to, 'human');
        }
        return result;
      };
      const outside = { x: 15, y: 0, z: 16 };
      const loft = { x: 14.25, y: 1.01, z: 9.75 };
      const path = settle(outside, loft);
      expect(path.status).toBe('complete');
      expect(path.points.length).toBeGreaterThan(1);
      expect(path.points.some((p) => p.y > 0.9)).toBe(true);
      nav.dispose();
    },
  );

  test.skipIf(!packsExist)('keeps the demo zone independent of starter zones', async () => {
    const demo = await decode(Bun.file('public/content-demo.inkforge'));
    const starter = await decode(Bun.file('public/starter.inkforge'));
    expect(demo.id).toBe('contentdemo');
    expect(starter.id).not.toBe('contentdemo');
    expect(starter.libraryRefs).toEqual(['vale:shared/library']);
    const copy = instance(demo);
    expect(copy.entities.length).toBe(demo.entities.length);
    expect(entity('probe')).toBeDefined();
  });

  test.skipIf(!packsExist)(
    'animated Yard Treasure Chest transitions closed/open/held and reconstructs pose on reload',
    async () => {
      const libraries = await loadLibraries();
      const store = new PlayerDataStore();
      const { bridge: bridge1, clock: clock1 } = await makeBridge();
      const state1 = { chats: [] as string[], journal: [] as JournalView, logs: [] as string[] };
      const chestDurations: Record<string, number> = {
        Chest_Closed: 0.33,
        Chest_Open: 0.63,
        Chest_Opened: 0.33,
        Chest_Close: 0.5,
      };
      const animOpts = {
        resolveClipDuration: (_id: string, spec: { clip: string }) => chestDurations[spec.clip],
      };
      const sim1 = createSim(
        await decode(Bun.file('public/content-demo.inkforge')),
        libraries,
        bridge1,
        clock1,
        store,
        state1,
        animOpts,
      );
      const findChest = (sim: Simulation) =>
        [...sim.scene.nodes.values()].find((e) => e.name === 'Yard Treasure Chest')!;

      const chest1 = findChest(sim1);
      expect(chest1.interactions?.[0]).toEqual({ id: 'open', label: 'Open chest' });
      expect(sim1.getAnimationState(chest1.id)?.clip).toBe('Chest_Closed');
      sim1.animations.tick(0.5, () => true);
      expect(sim1.getAnimationState(chest1.id)?.hold).toBe(true);
      expect(sim1.getAnimationState(chest1.id)?.playing).toBe(false);

      // Open -> Chest_Open (playing -> held) + label switches to Close chest.
      expect(interact(sim1, 'Yard Treasure Chest', 'open')).toBe(true);
      await Bun.sleep(20);
      expect(sim1.getAnimationState(chest1.id)?.clip).toBe('Chest_Open');
      expect(sim1.getAnimationState(chest1.id)?.playing).toBe(true);
      sim1.animations.tick(0.7, () => true);
      expect(sim1.getAnimationState(chest1.id)?.hold).toBe(true);
      expect(sim1.getAnimationState(chest1.id)?.playing).toBe(false);
      expect(findChest(sim1).interactions?.[0]).toEqual({ id: 'close', label: 'Close chest' });
      sim1.dispose();

      // Reload -> reconstructs persistent held-open pose from PlayerData.World.
      const { bridge: bridge2, clock: clock2 } = await makeBridge();
      const state2 = { chats: [] as string[], journal: [] as JournalView, logs: [] as string[] };
      const sim2 = createSim(
        await decode(Bun.file('public/content-demo.inkforge')),
        libraries,
        bridge2,
        clock2,
        store,
        state2,
        animOpts,
      );
      const chest2 = findChest(sim2);
      expect(sim2.getAnimationState(chest2.id)?.clip).toBe('Chest_Opened');
      sim2.animations.tick(0.5, () => true);
      expect(sim2.getAnimationState(chest2.id)?.hold).toBe(true);
      expect(chest2.interactions?.[0]).toEqual({ id: 'close', label: 'Close chest' });

      // Close -> Chest_Close (playing -> held) + label returns to Open chest.
      expect(interact(sim2, 'Yard Treasure Chest', 'close')).toBe(true);
      await Bun.sleep(20);
      expect(sim2.getAnimationState(chest2.id)?.clip).toBe('Chest_Close');
      expect(sim2.getAnimationState(chest2.id)?.playing).toBe(true);
      sim2.animations.tick(0.6, () => true);
      expect(sim2.getAnimationState(chest2.id)?.hold).toBe(true);
      expect(findChest(sim2).interactions?.[0]).toEqual({ id: 'open', label: 'Open chest' });
      sim2.dispose();
    },
  );
});
