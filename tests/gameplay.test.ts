import { describe, expect, test } from 'bun:test';
import { resolveIconUrl } from '../src/resources/icons';
import {
  collectKnownStats,
  computeEffectiveProfile,
  findReferences,
  findTypedReferences,
  parseCatalog,
  removeAndCleanReferences,
  renameRecordId,
} from '../src/engine/gameplay/catalog';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { makeZone } from '../src/engine/world';
import { entity } from '../src/engine/scene';
import { defaults } from '../src/engine/terrain';
const testLib = () => ({
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
});
const makeTestZone = (name: string) => makeZone(name, testLib(), { ...defaults, width: 64, depth: 64 });
import { Simulation } from '../src/engine/simulation';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { GameKeyStore } from '../src/engine/gameplay/gameKeys';
import { createClock } from '../src/scripting/clock';
import { clientZone } from '../src/resources/project';
import { decode } from '../src/engine/world';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';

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
  return createLuaBridge<EngineGlobals, EngineEvents>(
    { EngineInfo: ENGINE_INFO },
    {
      wasmUri: join(import.meta.dir, '../node_modules/wasmoon/dist/glue.wasm'),
      functionTimeout: 500,
      enableProxy: false,
      bindings: [jsonBindings],
    },
  );
}

function bindClock(
  bridge: Awaited<ReturnType<typeof makeBridge>>,
  clock: ReturnType<typeof createClock>,
) {
  bridge.setGlobal('Clock', {
    now: clock.getClockTime,
    after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
    every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
    onTick: (f: (dt: number) => void) => clock.onTick(f),
    cancel: clock.cancelTimer,
  });
}

describe('Lua lifecycle, require, ServerOnly/ClientOnly, and teardown', () => {
  test('runs init -> entity OnReady -> main -> OnWorldReady -> OnPlayerJoined -> OnPlayerLeft -> OnWorldUnloading in order', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bindClock(bridge, clock);
    const logs: string[] = [];
    const zone = makeTestZone('Test');
    const box = entity('Box', { x: 10, y: 1, z: 10 });
    box.scripts = [{ script: 'box.lua', props: {} }];
    zone.entities.push(box);
    zone.scripts = {
      'init.lua': {
        kind: 'init',
        audience: 'shared',
        defaults: {},
        source: `
          local I = {}
          function I:OnInit()
            local m = require("game.Helper")
            World.Log("init:" .. m.Tag())
          end
          return I
        `,
      },
      'game/Helper.lua': {
        kind: 'module',
        audience: 'shared',
        defaults: {},
        source: `
          local H = { calls = 0 }
          function H.Tag() H.calls = H.calls + 1; return "helper#" .. H.calls end
          return H
        `,
      },
      'box.lua': {
        kind: 'behaviour',
        audience: 'shared',
        defaults: {},
        source: `
          local B = {}
          function B:OnReady()
            local m = require("game.Helper")
            World.Log("entity:" .. m.Tag())
          end
          function B:OnDestroy() World.Log("entity:destroy") end
          return B
        `,
      },
      'main.lua': {
        kind: 'main',
        audience: 'shared',
        defaults: {},
        source: `
          local M = {}
          function M:OnWorldReady(id) World.Log("ready:" .. id) end
          function M:OnPlayerJoined(a) World.Log("joined:" .. a) end
          function M:OnPlayerLeft(a) World.Log("left:" .. a) end
          function M:OnWorldUnloading(id) World.Log("unload:" .. id) end
          return M
        `,
      },
    };
    const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      localActorId: 'player:alice',
      clock,
      stdlibModules,
    });
    sim.playerLeft('player:alice');
    sim.dispose();
    bridge.close();

    expect(logs.some((l) => l.includes('init:helper#1'))).toBe(true);
    expect(logs.some((l) => l.includes('entity:helper#2'))).toBe(true);
    const order = [
      logs.findIndex((l) => l.includes('init:helper#1')),
      logs.findIndex((l) => l.includes('entity:helper#2')),
      logs.findIndex((l) => l.includes('ready:' + zone.id)),
      logs.findIndex((l) => l.includes('joined:player:alice')),
      logs.findIndex((l) => l.includes('left:player:alice')),
      logs.findIndex((l) => l.includes('unload:' + zone.id)),
      logs.findIndex((l) => l.includes('entity:destroy')),
    ];
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).toBeGreaterThan(order[i - 1]);
    }
  });

  test('ServerOnly and ClientOnly honour server, client, and standalone modes; clientZone strips server only', async () => {
    const zone = makeTestZone('Modes');
    zone.scripts = {
      'main.lua': {
        kind: 'main',
        audience: 'shared',
        defaults: {},
        source: `
          local M = {}
          function M:OnWorldReady()
            ServerOnly(function() World.Log("RAN_SERVER") end)
            ClientOnly(function() World.Log("RAN_CLIENT") end)
          end
          return M
        `,
      },
      'secret.lua': {
        kind: 'module',
        audience: 'server',
        defaults: {},
        source: `return { secret = 42 }`,
      },
    };

    const runSide = async (side: 'server' | 'client' | 'standalone') => {
      const bridge = await makeBridge();
      const clock = createClock();
      bindClock(bridge, clock);
      const logs: string[] = [];
      const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
        side,
        clock,
        stdlibModules,
      });
      sim.dispose();
      bridge.close();
      return logs;
    };

    const srv = await runSide('server');
    const cli = await runSide('client');
    const std = await runSide('standalone');

    expect(srv.some((l) => l.includes('RAN_SERVER'))).toBe(true);
    expect(srv.some((l) => l.includes('RAN_CLIENT'))).toBe(false);
    expect(cli.some((l) => l.includes('RAN_SERVER'))).toBe(false);
    expect(cli.some((l) => l.includes('RAN_CLIENT'))).toBe(true);
    expect(std.some((l) => l.includes('RAN_SERVER'))).toBe(true);
    expect(std.some((l) => l.includes('RAN_CLIENT'))).toBe(true);

    const projected = await decode(clientZone(zone));
    expect(Object.hasOwn(projected.scripts, 'main.lua')).toBe(true);
    expect(Object.hasOwn(projected.scripts, 'secret.lua')).toBe(false);
  });
});

describe('Dual-scope PlayerData & GameKeys', () => {
  test('separates realm and world scopes and enforces atomic transfers', () => {
    const pd = new PlayerDataStore();
    pd.set('Alice', 'wallet', { gold: 100 }, 'realm');
    pd.set('Alice', 'local_flag', { visited: true }, 'world');
    expect(pd.get('alice', 'wallet', 'realm')).toEqual({ gold: 100 });
    expect(pd.get('alice', 'wallet', 'world')).toBeUndefined();
    expect(pd.get('alice', 'local_flag', 'world')).toEqual({ visited: true });
    expect(pd.get('alice', 'local_flag', 'realm')).toBeUndefined();

    expect(pd.transfer('Alice', 'Bob', 'wallet', 'gold', 40, 'realm')).toBe(true);
    expect(pd.get('Alice', 'wallet', 'realm')).toEqual({ gold: 60 });
    expect(pd.get('Bob', 'wallet', 'realm')).toEqual({ gold: 40 });
    expect(pd.transfer('Alice', 'Bob', 'wallet', 'gold', 999, 'realm')).toBe(false);
    expect(pd.transfer('Alice', 'alice', 'wallet', 'gold', 1, 'realm')).toBe(false);
    expect(pd.transfer('Alice', 'Bob', 'wallet', 'gold', -5, 'realm')).toBe(false);
  });

  test('GameKeys supports idempotent Create, Burn, Consume, and reservation guards', () => {
    const gk = new GameKeyStore();
    const k1 = gk.create('seal', { stage: 1 }, 'Ancient seal');
    expect(gk.create('seal', { stage: 99 }).value).toEqual({ stage: 1 });
    expect(gk.setValue('seal', { stage: 2 }).ok).toBe(true);
    expect(gk.burn('seal', (v) => ({ frozen: v })).ok).toBe(true);
    expect(gk.get('seal')?.state).toBe('burned');
    expect(gk.setValue('seal', { stage: 3 }).ok).toBe(false);
    expect(gk.get('seal')?.value).toEqual({ stage: 2 });

    gk.create('golden_key', { id: 'moon' });
    const spent = gk.consume('golden_key', (v) => (v as { id: string }).id);
    expect(spent.ok).toBe(true);
    expect(gk.get('golden_key')?.state).toBe('consumed');
    expect(gk.get('golden_key')?.value).toBeUndefined();
    expect(gk.consume('golden_key').ok).toBe(false);
    expect(k1.id.length).toBe(16);
  });
});

describe('Sandbox isolation & watchdog', () => {
  test('isolates host globals, caps memory, and halts infinite loops including inside pcall', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bindClock(bridge, clock);
    const logs: string[] = [];
    const zone = makeTestZone('Sandbox');
    zone.scripts = {
      'main.lua': {
        kind: 'main',
        audience: 'server',
        defaults: {},
        source: `
          local M = {}
          function M:OnWorldReady()
            local sb = Sandbox.Create({ id = "u1", instructionsPerSlice = 200, maxInstructions = 1000, maxMemoryEntries = 2 })
            local ok, err = sb:Load([[
              memory.set("a", 1)
              memory.set("b", 2)
              local ok3, err3 = memory.set("c", 3)
              print("world=" .. tostring(World) .. ",pd=" .. tostring(PlayerData) .. ",os=" .. tostring(os) .. ",debug=" .. tostring(debug))
              print("cap=" .. tostring(ok3))
            ]])
            World.Log("LOAD_OK=" .. tostring(ok) .. "|LOGS=" .. table.concat(sb:GetLogs(), ";"))

            local sb2 = Sandbox.Create({ id = "loop", instructionsPerSlice = 200, maxInstructions = 1000 })
            local lOk, lErr = sb2:Load([[ while true do end ]])
            World.Log("LOOP_OK=" .. tostring(lOk) .. "|STATUS=" .. sb2:GetStatus() .. "|ERR=" .. tostring(lErr))

            local sb3 = Sandbox.Create({ id = "ploop", instructionsPerSlice = 200, maxInstructions = 1000 })
            local pOk, pErr = sb3:Load([[
              while true do
                pcall(function() while true do end end)
              end
            ]])
            World.Log("PLOOP_OK=" .. tostring(pOk) .. "|STATUS=" .. sb3:GetStatus())

            local sb4 = Sandbox.Create({ id = "cap", instructionsPerSlice = 200, maxInstructions = 2000 })
            sb4:SetCapability("mathx", { double = function(n) return n * 2 end })
            sb4:Load([[ print("doubled=" .. tostring(mathx.double(21))) ]])
            World.Log("CAP_LOG=" .. table.concat(sb4:GetLogs(), ";"))
          end
          return M
        `,
      },
    };
    const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'server',
      clock,
      stdlibModules,
    });
    sim.dispose();
    bridge.close();

    expect(logs.some((l) => l.includes('world=nil,pd=nil,os=nil,debug=nil'))).toBe(true);
    expect(logs.some((l) => l.includes('cap=false'))).toBe(true);
    expect(logs.some((l) => l.includes('LOOP_OK=false|STATUS=error'))).toBe(true);
    expect(logs.some((l) => l.includes('PLOOP_OK=false|STATUS=error'))).toBe(true);
    expect(logs.some((l) => l.includes('CAP_LOG=doubled=42'))).toBe(true);
  });
});

describe('NPC AI, Conditions, Narrative WorldEvents, and Core gameplay modules', () => {
  test('runs end-to-end NPC perception, situations, dialogue, locomotion, and Lua hooks', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bindClock(bridge, clock);
    const logs: string[] = [];
    const zone = makeTestZone('AI');
    const scout = entity('Scout', { x: 20, y: 1, z: 20 });
    scout.tags = ['npc:scout'];
    scout.ai = {
      enabled: true,
      role: 'scout',
      dialogueRole: 'any',
      sightRadius: 30,
      hearingRadius: 40,
      moveSpeed: 4,
      decisionCooldown: 0.4,
      traitBiases: { curiosity: 30 },
    };
    scout.scripts = [{ script: 'scout.lua', props: {} }];
    const chest = entity('Treasure', { x: 26, y: 1, z: 20 });
    chest.affordances = { reward: 0.95, curiosity: 0.8, interaction: 0.9 };
    zone.entities.push(scout, chest);
    zone.ai = {
      situations: [
        {
          id: 'curious_day',
          priority: 50,
          minDuration: 0,
          cooldown: 10,
          when: { fact: 'self.curiosity', op: '>=', value: 1 },
          appraisal: { enter: { excitement: 0.2 } },
        },
      ],
      dialoguePools: [
        {
          id: 'spotted_chest',
          triggers: ['situation:curious_day'],
          priority: 50,
          cooldown: 1,
          speakerCooldown: 1,
          lines: [{ key: 'line1', text: '{speaker} feels curious in {zone}', tone: 'curious' }],
        },
      ],
    };
    zone.scripts = {
      'scout.lua': {
        kind: 'behaviour',
        audience: 'server',
        defaults: {},
        source: `
          local S = {}
          function S:OnSituationEntered(ctx)
            World.Log("SIT:" .. tostring(ctx.situationId))
          end
          function S:OnNpcSpeak(ctx)
            World.Log("SPEAK:" .. tostring(ctx.text))
          end
          function S:OnAiCandidates(ctx)
            ctx:AddCandidate("ApproachEntity", "Check Chest", 999, { targetEntityId = World.Find("Treasure").id, duration = 2 })
          end
          function S:OnAiDecision(ctx)
            World.Log("DECIDE:" .. tostring(ctx.action.label))
          end
          return S
        `,
      },
    };
    const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'server',
      clock,
      stdlibModules,
    });
    const startX = sim.scene.position(scout.id).x;
    // NPC locomotion now runs through the scheduled navigation service: tile
    // generation completes asynchronously (worker generation needs event-loop
    // turns), so the loop yields between updates exactly like the server's
    // 20 Hz interval loop.
    for (let i = 0; i < 90; i++) {
      sim.update(0.05);
      await new Promise((r) => setTimeout(r, 0));
    }
    const endX = sim.scene.position(scout.id).x;
    const saved = sim.exportNpcState();
    sim.dispose();
    bridge.close();

    expect(logs.some((l) => l.includes('SIT:curious_day'))).toBe(true);
    expect(logs.some((l) => l.includes('SPEAK:Scout feels curious in ' + zone.id))).toBe(true);
    expect(logs.some((l) => l.includes('DECIDE:Check Chest'))).toBe(true);
    expect(endX).toBeGreaterThan(startX + 1);
    expect(saved[scout.id]).toBeDefined();
    expect(saved[scout.id].mind.emotion.excitement).toBeGreaterThan(0);
  });

  test('runs core modules (Session, ActorMeta, WorldEvents, NpcBridge, Stats, Vitals, StatusEffects, Progression, Items, Containers, Inventory, Loot, Interaction, Crafting, Harvesting)', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bindClock(bridge, clock);
    const logs: string[] = [];
    const zone = makeTestZone('CoreModules');
    zone.scripts = {
      'main.lua': {
        kind: 'main',
        audience: 'shared',
        defaults: {},
        source: `
          local Session = require("core.Session")
          local ActorMeta = require("core.ActorMeta")
          local WorldEvents = require("core.WorldEvents")
          local NpcBridge = require("core.NpcBridge")
          local Stats = require("core.Stats")
          local Vitals = require("core.Vitals")
          local StatusEffects = require("core.StatusEffects")
          local Progression = require("core.Progression")
          local Items = require("core.Items")
          local Containers = require("core.Containers")
          local Inventory = require("core.Inventory")
          local Loot = require("core.Loot")
          local Interaction = require("core.Interaction")
          local Crafting = require("core.Crafting")
          local Harvesting = require("core.Harvesting")
          local Predicates = require("lib.Predicates")

          local M = {}
          function M:OnWorldReady()
            Session.Init()
            ActorMeta.Init({ scope = "realm" })
            WorldEvents.Init({ scope = "realm" })
            NpcBridge.Init()
            Stats.Init({ scope = "realm" })
            Vitals.Init({ scope = "realm" })
            StatusEffects.Init({ scope = "realm" })
            Progression.Init()
            Inventory.Init({ scope = "realm" })

            local actor = "player:hero"
            Stats.RegisterStat({ name = "power", default = 10 })
            Stats.EnsureDefaults(actor)
            Vitals.RegisterPool({ id = "hp", max = 100, isHealth = true })
            Vitals.Damage(actor, 30)
            assert(Vitals.Get(actor, "hp") == 70, "damage failed")

            StatusEffects.Register({ id = "boost", duration = 0.5, maxStacks = 2, statModifiers = { power = 5 } })
            StatusEffects.Apply(actor, "boost", { stacks = 2 })
            assert(Stats.Get(actor, "power") == 20, "status mod failed")

            Progression.RegisterTrack({ id = "craft", thresholds = { 10, 30 }, statModifiersPerLevel = { power = 2 } })
            Progression.Award(actor, "craft", 15)
            assert(Progression.Get(actor, "craft") == 2, "level up failed")

            Items.Register({ id = "ore", maxStack = 20, tags = { "mineral" } })
            Items.Register({ id = "ingot", maxStack = 20, statModifiers = { power = 3 } })
            Items.Register({ id = "pick", maxStack = 1, toolTags = { "mine" }, toolTier = 1 })

            Loot.RegisterTable("vein", { rolls = 1, entries = { { id = "ore", count = 3, weight = 1 } } })
            Harvesting.RegisterTarget("iron_vein", { requiredToolTag = "mine", minToolTier = 1, lootTable = "vein" })
            local hOk = Harvesting.Harvest(actor, "iron_vein", { toolItemId = "pick" })
            assert(hOk and Inventory.Count(actor, "ore") == 3, "harvest failed")

            Crafting.RegisterRecipe({
              id = "smelt_ingot",
              inputs = { { id = "ore", count = 2 } },
              outputs = { { id = "ingot", count = 1 } },
              condition = Progression.Requires("craft", 2),
            })
            local cOk = Crafting.Craft("smelt_ingot", Inventory.GetContainerId(actor), Inventory.GetContainerId(actor), { actorId = actor })
            assert(cOk and Inventory.Count(actor, "ingot") == 1 and Inventory.Count(actor, "ore") == 1, "craft failed")
            Inventory.Equip(actor, "charm", "ingot")
            assert(Stats.Get(actor, "power") == 25, "expected 10+10+2+3=25, got " .. Stats.Get(actor, "power"))

            -- World-scoped chest stays separate from realm inventory.
            Containers.Open("world_chest", { scope = "world", capacity = 4 })
            Containers.Add("world_chest", "ore", 5)
            assert(PlayerData.World.Has("container:world_chest", "container:world_chest"), "chest not in world scope")
            assert(not PlayerData.Realm.Has("container:world_chest", "container:world_chest"), "chest leaked to realm")
            assert(PlayerData.Realm.Has(actor, "container:" .. Inventory.GetContainerId(actor)), "inv not in realm scope")

            -- Reactive WorldEvents + ActorMeta
            local fired = false
            WorldEvents.Register({
              id = "ally_grant",
              tags = { "social" },
              active = true,
              autoTrigger = true,
              conditions = {
                { type = "relationship", name = "npc:elder", op = ">=", value = 4 },
                { type = "item", name = "ingot", op = ">=", value = 1 },
              },
              action = function(a) fired = true; ActorMeta.SetLoreKey(a, "elder_ally", true) end,
            })
            ActorMeta.AddRelationship(actor, "npc:elder", 5)
            assert(fired and ActorMeta.HasLoreKey(actor, "elder_ally"), "reactive world event failed")

            -- Interaction with cancel hook
            Interaction.Register("altar", { onInteract = function() World.Log("ALTAR_USED") end })
            assert(Interaction.TryInteract(actor, "altar"))

            -- Conditions + Predicates
            local flag = false
            Conditions.SetInterval(50)
            Conditions.Observe("flag_on", Predicates.All(function() return flag end))
            Conditions.On("flag_on:Enter", function() World.Log("COND_ENTER") end)
            flag = true
            Conditions.EvaluateNow("flag_on")

            World.Log("ALL_CORE_OK")
          end
          return M
        `,
      },
    };
    const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
    });
    // Tick past status effect duration so buff expires cleanly.
    for (let i = 0; i < 40; i++) sim.update(0.02);
    sim.dispose();
    bridge.close();

    expect(logs.some((l) => l.includes('ALTAR_USED'))).toBe(true);
    expect(logs.some((l) => l.includes('COND_ENTER'))).toBe(true);
    expect(logs.some((l) => l.includes('ALL_CORE_OK'))).toBe(true);
  });
});
test('RPG grants stack by source, rolled equipment is stable, learned feats persist and callbacks run', async () => {
  const bridge = await makeBridge();
  const clock = createClock();
  bindClock(bridge, clock);
  const zone = makeTestZone('Vale');
  zone.metadata.project = 'vale';
  const logs: string[] = [];
  const sim = new Simulation(zone, bridge, sceneLua, (msg) => logs.push(msg), undefined, {
    side: 'standalone',
    clock,
    stdlibModules,
  });
  const actor = 'player:local';
  try {
    const first = sim.character(actor);
    expect(first.class).toBe('warden');
    expect(first.powers.step).toEqual(['gear:mainHand']);
    const blade = first.items.find((r) => r.id === 'duskblade')!;
    expect(blade.equipped).toBe('mainHand');
    expect(blade.uid).toBeTruthy();
    expect(blade.rarity).toMatch(/rare|epic/);
    expect(sim.character(actor, 'unequip', String(blade.index), 'fake').error).toBeTruthy();
    const before = sim.character(actor, 'unequip', String(blade.index), blade.uid);
    expect(before.powers.step).toBeUndefined();
    expect(before.stats.Might).toBe(8);
    const after = sim.character(actor, 'equip', String(blade.index), blade.uid);
    expect(after.stats.Might).toBe(first.stats.Might);
    const tome = after.items.find((r) => r.id === 'tome')!;
    const learned = sim.character(actor, 'use', String(tome.index), 'tome');
    expect(learned.powers.lore).toEqual(['earned']);
    expect(learned.items.some((row) => row.id === 'tome')).toBe(false);
    expect(sim.character(actor, 'activate', 'brace').stats.Guard).toBe(first.stats.Guard + 4);
    expect(sim.character(actor, 'activate', 'brace').error).toBeTruthy();
    sim.playerLeft(actor);
    sim.playerJoined(actor);
    expect(sim.character(actor).powers.lore).toEqual(['earned']);
    expect(sim.character(actor).items.find((r) => r.id === 'duskblade')!.uid).toBe(blade.uid);
  } finally {
    sim.dispose();
    bridge.close();
  }
});
test('one passive from class, NPC archetype, gear and earned sources, Lua hooks, effects and dynamic NPCs', async () => {
  const bridge = await makeBridge();
  const clock = createClock();
  bindClock(bridge, clock);
  const zone = makeTestZone('Grants');
  const guardA = entity('Gatekeeper North');
  guardA.npc = 'gatekeeper';
  const guardB = entity('Gatekeeper South');
  guardB.npc = 'gatekeeper';
  guardB.ai = { enabled: true, socialId: 'south_gate', sightRadius: 30 };
  zone.entities.push(guardA, guardB);
  zone.rpg = JSON.stringify({
    player: { class: 'warden', items: { badge: 1 }, equip: ['badge'] },
    classes: { warden: { grants: ['veteran', 'rally'] } },
    npcs: {
      gatekeeper: {
        name: 'Gatekeeper',
        class: 'warden',
        grants: ['veteran'],
        stats: { Guard: 1 },
        tags: ['faction:watch'],
        items: { badge: 1 },
        equip: ['badge'],
        ai: { enabled: true, role: 'guard', sightRadius: 20, moveSpeed: 3.2 },
      },
    },
    items: {
      badge: {
        equipSlot: 'neck',
        grants: ['veteran'],
        rarities: ['rare'],
        effects: ['keen'],
        script: 'badge.lua',
      },
    },
    rarities: { rare: { name: 'Rare', weight: 1, rolls: 1 } },
    powers: {
      veteran: { kind: 'feat', stats: { Guard: 5 } },
      rally: { kind: 'ability', script: 'badge.lua', effect: 'focus', duration: 10 },
    },
    effects: {
      focus: { stats: { Insight: 4 }, script: 'badge.lua' },
      keen: { ranges: { Might: [2, 2] } },
    },
  });
  zone.scripts['badge.lua'] = {
    kind: 'module',
    audience: 'server',
    defaults: {},
    source: `
 local C=require("core.Character")
 return {
   onAlternate=function(actor,ctx)
     assert(ctx.id=="badge" and ctx.roll.uid)
     return C.Grant(actor,"veteran","quest:watch")
   end,
   onUse=function(actor) return C.Revoke(actor,"veteran","quest:watch") end,
   onActivate=function(actor) return C.SetClass(actor,nil) end,
   onApply=function(actor,ctx) return ctx.id=="focus" end,
 }`,
  };
  zone.scripts['dyn.lua'] = {
    kind: 'main',
    audience: 'server',
    defaults: {},
    source: `
 local C=require("core.Character")
 local M={}
 function M:OnWorldReady()
   assert(C.Join("npc:dyn_1", "gatekeeper"))
   assert(C.GetArchetype("npc:dyn_1") == "gatekeeper")
   assert(PlayerData.World.Has("npc:dyn_1", "character"), "NPC profile must be in world scope")
   assert(not PlayerData.Realm.Has("npc:dyn_1", "character"), "NPC profile leaked to realm scope")
   assert(PlayerData.World.Has("npc:dyn_1", "container:inv:npc:dyn_1"), "NPC bag must be in world scope")
   assert(not PlayerData.Realm.Has("npc:dyn_1", "container:inv:npc:dyn_1"), "NPC bag leaked to realm scope")
 end
 return M`,
  };
  const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
    side: 'standalone',
    clock,
    stdlibModules,
  });
  try {
    const npcA = 'npc:' + guardA.id;
    const npcB = 'npc:' + guardB.id;
    const actor = 'player:local';

    // Both entities share one archetype with independent character profiles & merged AI.
    expect(sim.character(npcA).archetype).toBe('gatekeeper');
    expect(sim.character(npcB).archetype).toBe('gatekeeper');
    expect(sim.character(npcA).powers.veteran).toEqual(['class:warden', 'gear:neck', 'npc:gatekeeper']);
    expect(sim.character(npcA).stats.Guard).toBe(6);
    expect(sim.character(npcA).items[0].effects).toEqual(['keen']);
    expect(sim.character(npcA).items[0].bonus?.Might).toBe(2);

    // Archetype AI defaults merge with per-entity overrides without mutating the entity without overrides.
    expect(sim.ai.getAgent(guardA.id)?.spec.role).toBe('guard');
    expect(sim.ai.getAgent(guardA.id)?.spec.sightRadius).toBe(20);
    expect(guardA.ai).toBeUndefined();
    expect(sim.ai.getAgent(guardB.id)?.spec.role).toBe('guard');
    expect(sim.ai.getAgent(guardB.id)?.spec.sightRadius).toBe(30);
    expect(sim.ai.getAgent(guardB.id)?.spec.socialId).toBe('south_gate');
    expect(guardA.tags).toContain('faction:watch');

    // Dynamic NPC initialized without scene pre-placement.
    expect(sim.character('npc:dyn_1').stats.Guard).toBe(6);
    expect(sim.character('npc:dyn_1').archetype).toBe('gatekeeper');

    const first = sim.character(actor);
    const badge = first.items[0];
    expect(first.stats.Guard).toBe(5);
    expect(badge.effects).toEqual(['keen']);
    const grant = sim.character(actor, 'alternate', String(badge.index), badge.uid);
    expect(grant.powers.veteran).toEqual(['class:warden', 'gear:neck', 'quest:watch']);
    expect(grant.stats.Guard).toBe(5);
    const activated = sim.character(actor, 'activate', 'rally');
    expect(activated.stats.Insight).toBe(4);
    expect(activated.powers.rally).toBeUndefined();
    expect(sim.character(actor, 'unequip', String(badge.index), badge.uid).powers.veteran).toEqual([
      'quest:watch',
    ]);
    expect(sim.character(actor, 'use', String(badge.index), badge.uid).powers.veteran).toBeUndefined();
    expect(sim.character(npcA).stats.Guard).toBe(6);

    // Pure catalog helpers: stats, refs, rename, delete+clean, effective preview.
    const parsed = parseCatalog(zone.rpg);
    expect(collectKnownStats(parsed)).toEqual(['Guard', 'Insight', 'Might']);
    expect(findReferences(parsed, 'npcs', 'gatekeeper', zone.entities).length).toBe(2);
    const npcTyped = findTypedReferences(parsed, 'npcs', 'gatekeeper', zone.entities);
    expect(npcTyped.catalogRefs).toEqual([]);
    expect(npcTyped.sceneEntities.map((e) => e.name).sort()).toEqual([
      'Gatekeeper North',
      'Gatekeeper South',
    ]);
    const effectTyped = findTypedReferences(parsed, 'effects', 'focus');
    expect(effectTyped.catalogRefs).toEqual([
      { page: 'powers', id: 'rally', name: 'rally', relation: 'Timed effect' },
    ]);
    const keenTyped = findTypedReferences(parsed, 'effects', 'keen');
    expect(keenTyped.catalogRefs).toEqual([
      { page: 'items', id: 'badge', name: 'badge', relation: 'Possible effect' },
    ]);
    const classTyped = findTypedReferences(parsed, 'classes', 'warden');
    expect(classTyped.catalogRefs).toEqual([
      { page: 'player', id: 'player', name: 'Starting loadout', relation: 'Class' },
      { page: 'npcs', id: 'gatekeeper', name: 'Gatekeeper', relation: 'Class' },
    ]);
    const itemTyped = findTypedReferences(parsed, 'items', 'badge');
    expect(itemTyped.catalogRefs).toEqual([
      { page: 'player', id: 'player', name: 'Starting loadout', relation: 'Loadout' },
      { page: 'player', id: 'player', name: 'Starting loadout', relation: 'Equipped' },
      { page: 'npcs', id: 'gatekeeper', name: 'Gatekeeper', relation: 'Loadout' },
      { page: 'npcs', id: 'gatekeeper', name: 'Gatekeeper', relation: 'Equipped' },
    ]);
    const renamed = renameRecordId(parsed, 'powers', 'veteran', 'hero');
    expect(renamed.classes.warden.grants).toContain('hero');
    expect(renamed.npcs.gatekeeper.grants).toContain('hero');
    const cleaned = removeAndCleanReferences(renamed, 'powers', ['hero']);
    expect(cleaned.classes.warden.grants).toEqual(['rally']);
    const preview = computeEffectiveProfile(parsed, parsed.npcs.gatekeeper, 'npc:gatekeeper');
    expect(preview.stats.Guard).toBe(6);
    expect(preview.stats.Insight).toBeUndefined();

    // Namespaced engine:icons/* IDs are accepted; raw web paths are rejected.
    expect(() =>
      parseCatalog(JSON.stringify({ items: { blade: { name: 'Blade', icon: 'engine:icons/sword' } } })),
    ).not.toThrow();
    expect(() =>
      parseCatalog(JSON.stringify({ items: { blade: { name: 'Blade', icon: '/items/sword.svg' } } })),
    ).toThrow();
    expect(resolveIconUrl('engine:icons/sword')).toBe('/items/sword.svg');
    expect(resolveIconUrl('/items/sword.svg')).toBeUndefined();
  } finally {
    sim.dispose();
    bridge.close();
  }
});
