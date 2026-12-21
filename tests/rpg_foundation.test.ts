import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ENGINE_INFO } from '../src/config';
import type { EngineGlobals, EngineEvents } from '../src/scripting/runtime';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Simulation } from '../src/engine/simulation';
import { decode, instance, makeZone } from '../src/engine/world';
import { entity } from '../src/engine/scene';
import { readMaterials } from '../src/engine/materials';
import { parseCatalog, sourceFor } from '../src/engine/gameplay/catalog';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import {
  applyLibraries,
  clientLibrary,
  effectiveZone,
  librariesFor,
  parseLibrary,
  rememberLibraries,
  type DialogueView,
  type JournalView,
} from '../src/engine/gameplay/library';
import { loadZone, projectZones } from '../src/resources/project';
import { Resources } from '../src/resources/resolver';
import { model as artModel } from '../src/project/art';
import * as T from 'three';
import {
  captureLocalDocument,
  emptyPlayerDataDocument,
  hydrateLocalDocument,
  swapWorldScope,
} from '../src/engine/gameplay/localPlayerData';
import { openDirectoryPack } from '../src/resources/directory';
import { createClock } from '../src/scripting/clock';

const sceneLua = readFileSync('src/scripting/lua/engine/scene.lua', 'utf8');
function loadStdlib() {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.lua')) {
        const rel = relative('src/scripting/lua', full).replaceAll('\\', '/');
        if (rel === 'engine/scene.lua') continue;
        out[rel.replace(/\.lua$/, '').replaceAll('/', '.')] = readFileSync(full, 'utf8');
      }
    }
  };
  walk('src/scripting/lua');
  return out;
}
const stdlibModules = loadStdlib();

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

function flatZone(id = 'test') {
  const mats = readMaterials(`
materials:
  - {id: grass, name: Grass, role: base, tint: '#7ca34b', feather: none, blend: true, textures: {all: 'f.png'}}`);
  const z = makeZone(id, { surfaces: mats, images: {} }, { width: 64, depth: 64, cell: 1, chunk: 16, diagonal: 'alternating' });
  z.id = id;
  z.terrain.heights.fill(0);
  z.environment.water = -5;
  z.spawns.start = { x: 10, y: 0, z: 10 };
  return z;
}

describe('Shared GameLibrary', () => {
  test('parses YAML and JSON, merges local-wins, and strips server scripts from clientLibrary', async () => {
    const pack = await openDirectoryPack('public/packs/vale', { allowServer: true });
    expect(pack.catalog.id).toBe('vale:shared');
    const libEntry = pack.catalog.resources.find((r) => r.kind === 'library')!;
    const rawJson = await (await pack.read(libEntry)).text();
    const lib = parseLibrary(rawJson);
    expect(lib.version).toBe(1);
    expect(lib.scripts?.vale_init?.audience).toBe('server');
    expect(lib.prefabs?.briar_wolf?.nodes.length).toBeGreaterThan(0);

    // Stripping removes server script source and prefab attachments.
    const pub = clientLibrary(lib);
    expect(pub.scripts?.vale_init).toBeUndefined();
    expect(pub.scripts?.vale_wolf).toBeUndefined();
    expect(pub.prefabs?.briar_wolf.nodes[0].scripts.length).toBe(0);

    // Local zone overrides by id without destroying other shared entries.
    const z = flatZone('local');
    z.scripts.local_only = { source: 'return {}', defaults: {}, audience: 'client' };
    z.rpg = `
items:
  duskblade:
    name: Local Blade
    equipSlot: mainHand
`;
    const merged = applyLibraries(z, [lib]);
    expect(merged.scripts.vale_init).toBeDefined();
    expect(merged.scripts.local_only).toBeDefined();
    expect(merged.rpg).toContain('Local Blade');
    expect(merged.rpg).toContain('wolf_pelt');
    expect(merged.factions?.player).toContain('briar');

    // YAML parsing also works identically.
    const yamlLib = parseLibrary(`
version: 1
id: custom:lib
rpg:
  items:
    coin: { name: Coin, maxStack: 99 }
factions:
  guard: [bandit]
`);
    expect(yamlLib.factions?.guard).toEqual(['bandit']);
    expect(yamlLib.rpg).toContain('coin');
  });

  test('preserves unknown saved items with a diagnostic instead of dropping them', async () => {
    const { bridge, clock } = await makeBridge();
    const z = flatZone('diag');
    z.rpg = `
player:
  items: { relic: 1 }
items:
  relic: { name: Old Relic, maxStack: 1 }
`;
    const store = new PlayerDataStore();
    const sim1 = new Simulation(z, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: store,
    });
    const sheet1 = sim1.character('player:local', 'view');
    expect(sheet1.items.some((i) => i.id === 'relic')).toBe(true);
    sim1.dispose();

    // Remove relic from the catalog and reload with the same saved PlayerData.
    const z2 = flatZone('diag');
    z2.rpg = `
items:
  coin: { name: Coin, maxStack: 99 }
`;
    const sim2 = new Simulation(z2, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: store,
    });
    const sheet2 = sim2.character('player:local', 'view');
    expect(sheet2.items.some((i) => i.id === 'relic')).toBe(true);
    expect(sheet2.diagnostic).toContain('relic');
    sim2.dispose();
    bridge.close();
  });
});

describe('Engine combat, spatial, factions, vitals, animations, and spawning', () => {
  test('World.Query, World.Los, Factions, FacePoint, animation markers, Vitals->AI stimuli, and SpawnPrefab', async () => {
    const { bridge, clock } = await makeBridge();
    const logs: string[] = [];
    const z = flatZone('mechanics');
    z.factions = { player: ['raider'], raider: ['player'] };
    z.rpg = `
npcs:
  raider:
    name: Raider
    ai: { enabled: true, role: scout, sightRadius: 20, moveSpeed: 3 }
`;
    // Collider pillar between (10,10) and (20,10) blocks LOS.
    const pillar = entity('Pillar', { x: 15, y: 0, z: 10 });
    pillar.collider = 1.5;
    z.entities.push(pillar);

    const childNode = entity('Badge', { x: 0, y: 1, z: 0 });
    const rootNode = entity('RaiderRoot', { x: 0, y: 0, z: 0 });
    childNode.parent = rootNode.id;
    rootNode.npc = 'raider';
    rootNode.faction = 'raider';
    rootNode.scripts = [{ script: 'probe.lua', props: {} }];
    rootNode.wires = [{ signal: 'ping', target: childNode.id, method: 'OnPing' }];
    childNode.scripts = [{ script: 'child.lua', props: {} }];
    z.prefabs.raider_prefab = { name: 'Raider', nodes: [rootNode, childNode] };

    z.scripts['child.lua'] = {
      source: `local C = {}
function C:OnPing(v) print("WIRE_OK:" .. tostring(v)) end
return C`,
      defaults: {},
    };
    z.scripts['probe.lua'] = {
      source: `local P = {}
function P:OnReady()
  self.entity:DeclareSignal("ping")
  self.entity:Connect("animation_marker", function(clip, name)
    print("MARKER:" .. clip .. ":" .. name)
  end)
  self.entity:Connect("animation_complete", function(clip)
    print("COMPLETE:" .. clip)
  end)
  self.entity:FacePoint(10, 0, 10)
  self.entity:PlayAnimation("roar", { duration = 0.2, markers = { { time = 0.05, name = "peak" } } })
end
return P`,
      defaults: {},
    };
    z.scripts['init.lua'] = {
      kind: 'init',
      defaults: {},
      source: `local Vitals = require("core.Vitals")
Vitals.Init({ scope = "realm" })
Vitals.RegisterPool({ id = "health", max = 50, initial = 50, isHealth = true })
return {
  OnWorldReady = function()
    local clearLos = World.Los({ x = 10, y = 0.5, z = 10 }, { x = 10, y = 0.5, z = 18 })
    local blockedLos = World.Los({ x = 10, y = 0.5, z = 10 }, { x = 20, y = 0.5, z = 10 })
    print("LOS:" .. tostring(clearLos) .. ":" .. tostring(blockedLos))
    print("HOSTILE:" .. tostring(Factions.IsHostile("player", "raider")) .. ":" .. tostring(Factions.IsHostile("player", "ally")))
    local spawned = World.SpawnPrefab("raider_prefab", { x = 12, y = 0, z = 12 })
    local q = World.Query({ x = 10, y = 0, z = 10, radius = 10, hostileTo = "player" })
    print("QUERY:" .. tostring(#q))
    if spawned then
      spawned:EmitSignal("ping", "hello")
      Vitals.Damage("npc:" .. spawned:GetId(), 20, { source = "player:local" })
      print("SPAWNED_ID:" .. spawned:GetId())
    end
  end
}`,
    };

    const vitalsEvents: { actorId: string; current: number; max: number }[] = [];
    const sim = new Simulation(z, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      onActorVitals: (e) => vitalsEvents.push({ actorId: e.actorId, current: e.current, max: e.max }),
    });

    expect(logs.some((l) => l.includes('LOS:true:false'))).toBe(true);
    expect(logs.some((l) => l.includes('HOSTILE:true:false'))).toBe(true);
    expect(logs.some((l) => l.includes('WIRE_OK:hello'))).toBe(true);
    expect(logs.some((l) => l.includes('QUERY:1'))).toBe(true);

    const spawnedLine = logs.find((l) => l.includes('SPAWNED_ID:'))!;
    const spawnedId = spawnedLine.split('SPAWNED_ID:')[1].trim();
    expect(sim.transientEntities.has(spawnedId)).toBe(true);
    const ag = sim.ai.getAgent(spawnedId);
    expect(ag).toBeDefined();
    expect(ag!.hpRatio).toBeCloseTo(0.6, 2);
    expect(vitalsEvents.some((v) => v.actorId === 'npc:' + spawnedId && v.current === 30)).toBe(true);

    // Step simulation to fire animation marker + complete.
    for (let i = 0; i < 20; i++) sim.update(0.02);
    expect(logs.some((l) => l.includes('MARKER:roar:peak'))).toBe(true);
    expect(logs.some((l) => l.includes('COMPLETE:roar'))).toBe(true);

    // Destroy cleans up AI agent, transient set, and actorVitals.
    sim.replicate([], [spawnedId]);
    expect(sim.ai.getAgent(spawnedId)).toBeUndefined();
    expect(sim.transientEntities.has(spawnedId)).toBe(false);
    expect(sim.actorVitals.has('npc:' + spawnedId)).toBe(false);

    sim.dispose();
    bridge.close();
  });
});

describe('Authored Vale questline end-to-end across two regions', () => {
  test('10-step questline, intent validation, repeatable encounter, hidden events, and region travel', async () => {
    const { bridge, clock } = await makeBridge();
    const pack = await openDirectoryPack('public/packs/vale', { allowServer: true });
    const lib = parseLibrary(await (await pack.read(pack.catalog.resources.find((r) => r.kind === 'library')!)).text());
    const amber = await decode(Bun.file('public/starter.inkforge'));
    rememberLibraries(amber, [lib]);

    let doc = emptyPlayerDataDocument();
    const store = hydrateLocalDocument(doc, 'amberwind');
    const state: { dialogue: DialogueView | null; journal: JournalView } = {
      dialogue: null,
      journal: [],
    };
    const logs: string[] = [];

    const sim = new Simulation(amber, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: store,
      onDialogueView: (_a, v) => {
        state.dialogue = v;
      },
      onJournalView: (_a, v) => {
        state.journal = v;
      },
    });

    // 1. Approach Warden Mira and initiate conversation.
    const mira = sim.scene.nodes.get(sim.zone.entities.find((e) => e.name === 'Warden Mira')!.id)!;
    expect(mira).toBeDefined();
    sim.player = { ...mira.transform, x: mira.transform.x + 1, z: mira.transform.z + 1 };
    sim.interact(mira.id, 'talk');
    expect(state.dialogue?.conversationId).toBe('mira_watch');

    // 2. Accept the quest -> sets lore, spawns wolf, shows briar_hunt, hides hidden_wolf_sighting.
    expect(sim.dialogueChoose('player:local', 'accept')).toBe(true);
    expect(state.journal.some((j) => j.id === 'briar_hunt')).toBe(true);
    expect(state.journal.some((j) => j.id === 'hidden_wolf_sighting')).toBe(false);

    // 3. Briar Wolf dynamically spawned from prefab.
    const wolf = sim.zone.entities.find((e) => e.npc === 'briar_wolf');
    expect(wolf).toBeDefined();

    // 4. Spoofed out-of-range target intent is rejected; targeting Mira (non-hostile) is rejected.
    const sheet0 = sim.character('player:local', 'view');
    const blade = sheet0.items.find((i) => i.id === 'duskblade')!;
    const miraRejected = sim.character('player:local', 'use', String(blade.index), blade.uid, {
      targetId: mira.id,
    });
    expect(miraRejected.error).toBeTruthy();

    // Stand far away and spoof wolf targetId -> rejected.
    sim.player = { x: 20, y: 5, z: 20 };
    const farRejected = sim.character('player:local', 'use', String(blade.index), blade.uid, {
      targetId: wolf!.id,
    });
    expect(farRejected.error).toBeTruthy();

    // 5. Move into melee range and fight using Duskblade + Warden Cleave until wolf dies.
    const wpos = sim.scene.position(wolf!.id);
    sim.player = { x: wpos.x + 1.5, y: wpos.y, z: wpos.z };
    const cleave = sim.character('player:local', 'activate', 'cleave', '');
    expect(cleave.error).toBeUndefined();
    for (let i = 0; i < 4 && sim.zone.entities.some((e) => e.id === wolf!.id); i++) {
      sim.character('player:local', 'use', String(blade.index), blade.uid, { targetId: wolf!.id });
      sim.update(0.05);
    }
    // Advance clock to let wolf destroy timer fire.
    for (let i = 0; i < 20; i++) sim.update(0.05);
    expect(sim.zone.entities.some((e) => e.id === wolf!.id)).toBe(false);

    // 6. Wolf death granted wolf_pelt into player's inventory.
    const afterKill = sim.character('player:local', 'view');
    expect(afterKill.items.some((i) => i.id === 'wolf_pelt')).toBe(true);
    expect(state.journal.find((j) => j.id === 'briar_hunt')?.objectives.find((o) => o.id === 'slay_wolf')?.done).toBe(true);

    // 7. Return to Mira and turn in pelt -> receives warden_seal + unlocks mill_road.
    sim.player = { ...mira.transform, x: mira.transform.x + 1, z: mira.transform.z + 1 };
    sim.interact(mira.id, 'talk');
    expect(state.dialogue?.conversationId).toBe('mira_return');
    sim.dialogueChoose('player:local', 'turn_in');
    const rewarded = sim.character('player:local', 'view');
    expect(rewarded.items.some((i) => i.id === 'warden_seal')).toBe(true);
    expect(rewarded.items.some((i) => i.id === 'wolf_pelt')).toBe(false);
    expect(state.journal.some((j) => j.id === 'mill_road')).toBe(true);

    // 8. World-scoped data stays isolated while realm data follows player to Old Mill.
    store.set('player:local', 'zone_note', { visited: 'amberwind' }, 'world');
    doc = captureLocalDocument(store, doc, 'amberwind');
    sim.dispose();

    const mill = await decode(Bun.file('public/mill.inkforge'));
    rememberLibraries(mill, [lib]);
    doc = swapWorldScope(store, doc, 'amberwind', 'mill');
    expect(store.get('player:local', 'zone_note', 'world')).toBeUndefined();

    const millSim = new Simulation(mill, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: store,
      onDialogueView: (_a, v) => {
        state.dialogue = v;
      },
      onJournalView: (_a, v) => {
        state.journal = v;
      },
    });
    const miller = millSim.zone.entities.find((e) => e.name === 'Old Miller')!;
    millSim.player = { ...miller.transform, x: miller.transform.x + 1, z: miller.transform.z + 1 };
    millSim.interact(miller.id, 'talk');
    expect(state.dialogue?.conversationId).toBe('miller_welcome');
    expect(state.dialogue?.choices.find((c) => c.id === 'show_seal')?.enabled).toBe(true);
    millSim.dialogueChoose('player:local', 'show_seal');
    expect(state.journal.find((j) => j.id === 'mill_road')?.state).toBe('complete');
    millSim.dispose();
    bridge.close();
  });

  test('offline loadZone hydrates shared libraries, instance preserves them, and sourceFor skips legacy valeRpg', async () => {
    const res = new Resources();
    res.mount(await openDirectoryPack('public/packs/vale', { allowServer: true }));
    const bytes = readFileSync('public/starter.inkforge');
    const decoded = await decode(new Blob([bytes]));
    res.mount(
      projectZones([decoded.id], async () => new Blob([bytes])),
      { editable: true },
    );

    const amber = await loadZone(res, decoded.id);
    expect(amber.libraryRefs).toContain('vale:shared/library');
    expect(librariesFor(amber)?.length).toBeGreaterThan(0);

    // Local override layer stays empty instead of leaking legacy hardcoded valeRpg.
    expect(sourceFor(amber)).toBe('{}');

    // Effective merged zone exposes the full shared library catalog.
    const effCat = parseCatalog(sourceFor(effectiveZone(amber)));
    expect(Object.keys(effCat.items).length).toBe(11);
    expect(Object.keys(effCat.npcs).sort()).toEqual([
      'briar_wolf',
      'old_miller',
      'vale_guard',
      'wandering_merchant',
      'warden_mira',
    ]);

    // Cloning via instance() preserves remembered libraries so Simulation loads shared scripts.
    const cloned = instance(amber);
    expect(librariesFor(cloned)?.length).toBe(librariesFor(amber)?.length);

    const logs: string[] = [];
    const { bridge, clock } = await makeBridge();
    const sim = new Simulation(cloned, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: new PlayerDataStore(),
    });
    sim.update(0.05);
    const missingLogs = logs.filter((l) => l.includes('Missing '));
    expect(missingLogs).toEqual([]);
    expect(sim.zone.scripts['vale_mira']).toBeDefined();
    expect(sim.zone.scripts['vale_encounter_trigger']).toBeDefined();
    sim.dispose();
    bridge.close();
  });

  test('beacon keeps pedestal grounded and only lifts/animates crystal; signals keep entity Y fixed; hostility helper works', async () => {
    const mat = new T.MeshBasicMaterial();
    const offBeacon = artModel('beacon', false, mat);
    const onBeacon = artModel('beacon', true, mat);
    expect(offBeacon.children.length).toBe(2);
    expect(onBeacon.children.length).toBe(2);
    // Pedestal stays at y = 0 in both states.
    expect(offBeacon.children[0].position.y).toBe(0);
    expect(onBeacon.children[0].position.y).toBe(0);
    // Only the crystal rises and animates when active.
    expect(offBeacon.children[1].position.y).toBeCloseTo(2.14, 2);
    expect(onBeacon.children[1].position.y).toBeGreaterThan(2.5);
    expect(offBeacon.userData.animate).toBeUndefined();
    expect(typeof onBeacon.userData.animate).toBe('function');
    onBeacon.userData.animate(1.0);
    expect(onBeacon.children[1].rotation.y).toBeCloseTo(1.2, 2);
    mat.dispose();

    const res = new Resources();
    res.mount(await openDirectoryPack('public/packs/vale', { allowServer: true }));
    const bytes = readFileSync('public/starter.inkforge');
    const decoded = await decode(new Blob([bytes]));
    res.mount(
      projectZones([decoded.id], async () => new Blob([bytes])),
      { editable: true },
    );
    const amber = await loadZone(res, decoded.id);
    const { bridge, clock } = await makeBridge();
    const sim = new Simulation(instance(amber), bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: new PlayerDataStore(),
    });
    expect(sim.isFactionHostile('player', 'briar')).toBe(true);
    expect(sim.isFactionHostile('player', 'vale')).toBe(false);

    const west = sim.zone.entities.find((e) => e.name === 'West signal')!;
    const east = sim.zone.entities.find((e) => e.name === 'East signal')!;
    const westY = west.transform.y;
    const eastY = east.transform.y;

    sim.player = { ...west.transform, x: west.transform.x + 1, z: west.transform.z + 1 };
    sim.interact(west.id, 'toggle');
    sim.update(0.05);

    expect(sim.scene.nodes.get(west.id)?.active).toBe(true);
    expect(sim.scene.nodes.get(east.id)?.active).toBe(true);
    expect(sim.scene.nodes.get(west.id)?.light).toBe('#7effff');
    expect(sim.scene.nodes.get(east.id)?.light).toBe('#7effff');
    expect(sim.scene.nodes.get(west.id)?.transform.y).toBe(westY);
    expect(sim.scene.nodes.get(east.id)?.transform.y).toBe(eastY);

    sim.dispose();
    bridge.close();
  });
});
