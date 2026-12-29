import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { parseCatalog } from '../src/engine/gameplay/catalog';
import {
  CONSUMABLE_SLOT_START,
  HOTBAR_LAYERS,
  HOTBAR_SLOTS,
  HotbarManager,
  canPlaceInSlot,
  cycleHotbarLayer,
  seedDefaultProfile,
  validateHotbarStore,
} from '../src/engine/gameplay/hotbar';
import { entity } from '../src/engine/scene';
import { Simulation } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import { makeZone } from '../src/engine/world';
import { valeRpg } from '../src/project/valeRpg';
import { createClock } from '../src/scripting/clock';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';

const luaRoot = join(import.meta.dir, '..', 'src', 'scripting', 'lua');
const sceneLua = readFileSync(join(luaRoot, 'engine', 'scene.lua'), 'utf8');
const stdlibModules: Record<string, string> = {};
function walkLua(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walkLua(full);
    else if (e.name.endsWith('.lua')) {
      const rel = relative(luaRoot, full).replace(/\\/g, '/');
      if (rel === 'engine/scene.lua') continue;
      stdlibModules[rel.replace(/\.lua$/, '').replace(/\//g, '.')] = readFileSync(full, 'utf8');
    }
  }
}
walkLua(luaRoot);

function bindClock(bridge: Awaited<ReturnType<typeof makeBridge>>, clock: ReturnType<typeof createClock>) {
  bridge.setGlobal('Clock', {
    now: clock.getClockTime,
    after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
    every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
    onTick: (f: (dt: number) => void) => clock.onTick(f),
    cancel: clock.cancelTimer,
  });
}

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

const makeTestZone = (name: string) =>
  makeZone(
    name,
    {
      surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 64, depth: 64 },
  );

describe('Hotbar model, rules, and persistence', () => {
  const catalog = parseCatalog(valeRpg);

  test('cycleHotbarLayer increases on scroll up and wraps across 1..3', () => {
    expect(cycleHotbarLayer(0, -100)).toBe(1);
    expect(cycleHotbarLayer(1, -100)).toBe(2);
    expect(cycleHotbarLayer(2, -100)).toBe(0);
    expect(cycleHotbarLayer(0, 100)).toBe(2);
    expect(cycleHotbarLayer(2, 100)).toBe(1);
    expect(cycleHotbarLayer(1, 0)).toBe(1);
  });

  test('enforces consumable-only slots - and = on placement and swaps', () => {
    expect(canPlaceInSlot(0, { kind: 'item', id: 'duskblade' }, catalog).ok).toBe(true);
    expect(canPlaceInSlot(1, { kind: 'power', id: 'brace' }, catalog).ok).toBe(true);
    expect(canPlaceInSlot(2, { kind: 'action', id: 'emote_wave', label: 'Wave' }, catalog).ok).toBe(true);

    // Reserved slots '-' (10) and '=' (11)
    expect(canPlaceInSlot(10, { kind: 'item', id: 'ember' }, catalog).ok).toBe(true);
    expect(canPlaceInSlot(11, { kind: 'item', id: 'tome' }, catalog).ok).toBe(true);
    expect(canPlaceInSlot(10, { kind: 'item', id: 'duskblade' }, catalog).ok).toBe(false);
    expect(canPlaceInSlot(10, { kind: 'item', id: 'shard' }, catalog).ok).toBe(false);
    expect(canPlaceInSlot(10, { kind: 'power', id: 'brace' }, catalog).ok).toBe(false);
    expect(canPlaceInSlot(11, { kind: 'action', id: 'emote_wave' }, catalog).ok).toBe(false);

    // Swap back guard: moving a consumable from slot 10 onto a power in slot 1 must be rejected.
    const manager = new HotbarManager({ load: async () => null, save: async () => {} });
    const profile = manager.getProfile('p1', catalog);
    expect(profile.layers.length).toBe(HOTBAR_LAYERS);
    expect(profile.layers[0].length).toBe(HOTBAR_SLOTS);
    expect(manager.setSlot('p1', 0, 1, { kind: 'power', id: 'brace' }, catalog).ok).toBe(true);
    expect(manager.setSlot('p1', 0, 10, { kind: 'item', id: 'ember' }, catalog).ok).toBe(true);
    const badSwap = manager.moveSlot('p1', 0, 10, 0, 1, catalog);
    expect(badSwap.ok).toBe(false);
    // Moving consumable between slots 10 and 11 succeeds.
    expect(manager.moveSlot('p1', 0, 10, 0, 11, catalog).ok).toBe(true);
  });

  test('seeds sensible defaults and persists round-trip including custom actions', async () => {
    let saved = '';
    const backend = {
      load: async () => saved || null,
      save: async (text: string) => {
        saved = text;
      },
    };
    const m1 = new HotbarManager(backend);
    await m1.load();
    const seeded = seedDefaultProfile(catalog);
    expect(seeded.layers[0][0]).toEqual({ kind: 'item', id: 'duskblade' });
    expect(seeded.layers[0][CONSUMABLE_SLOT_START]).toEqual({ kind: 'item', id: 'ember' });
    expect(seeded.layers[0][CONSUMABLE_SLOT_START + 1]).toEqual({ kind: 'item', id: 'tome' });

    m1.getProfile('local:vale', catalog);
    m1.setLayer('local:vale', 2);
    m1.setSlot('local:vale', 2, 4, { kind: 'action', id: 'ping', label: 'Ping' }, catalog);
    await Promise.resolve();

    const m2 = new HotbarManager(backend);
    await m2.load();
    const restored = m2.getProfile('local:vale', catalog);
    expect(restored.activeLayer).toBe(2);
    expect(restored.layers[2][4]).toEqual({ kind: 'action', id: 'ping', label: 'Ping' });

    const invalid = validateHotbarStore({ profiles: { bad: { activeLayer: 99, layers: [] } } });
    expect(invalid.profiles.bad.activeLayer).toBe(2);
    expect(invalid.profiles.bad.layers.length).toBe(3);
  });
});

describe('Toggleable powers, weapon action dispatch, and multi-action interactions', () => {
  test('keeps equally distant nearby interactions in stable entity order', async () => {
    const bridge = await makeBridge();
    const makeZoneWithOrder = (names: string[]) => {
      const zone = makeTestZone('StableInteractions');
      zone.entities = names.map((name) => {
        const target = entity(name, { x: name === 'Alpha' ? 30 : 34, y: 0, z: 32 });
        target.id = name.toLowerCase();
        target.interactive = true;
        return target;
      });
      return zone;
    };
    const spawn = { x: 32, y: 0, z: 32 };
    const first = new Simulation(
      makeZoneWithOrder(['Alpha', 'Beta']),
      bridge,
      sceneLua,
      () => {},
      spawn,
      { side: 'standalone' },
    );
    const reversed = new Simulation(
      makeZoneWithOrder(['Beta', 'Alpha']),
      bridge,
      sceneLua,
      () => {},
      spawn,
      { side: 'standalone' },
    );
    try {
      const ids = (sim: Simulation) => sim.nearbyInteractions().map((option) => option.entityId);
      expect(ids(first)).toEqual(['alpha', 'beta']);
      expect(ids(reversed)).toEqual(['alpha', 'beta']);
    } finally {
      first.dispose();
      reversed.dispose();
      bridge.close();
    }
  });

  test('toggles power ON/OFF and dispatches equipped weapon primary/secondary events', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bindClock(bridge, clock);
    const logs: string[] = [];
    const zone = makeTestZone('HotbarRuntime');
    zone.rpg = JSON.stringify({
      player: { class: 'warden', items: { blade: 1 }, equip: ['blade'] },
      classes: { warden: { grants: ['stance'] } },
      effects: { stance_buff: { name: 'Stance Buff', stats: { Guard: 7 } } },
      powers: {
        stance: { name: 'Guard Stance', kind: 'skill', toggle: true, effect: 'stance_buff', duration: 10 },
      },
      items: {
        blade: { name: 'Test Blade', equipSlot: 'mainHand', stats: { Might: 3 } },
      },
    });
    zone.scripts['hooks.lua'] = {
      kind: 'main',
      audience: 'server',
      defaults: {},
      source: `
        local Session = require("core.Session")
        local M = {}
        function M:OnWorldReady()
          Session.On("game.weapon.primary", function(ctx) World.Log("WPN_PRI:" .. ctx.id) end)
          Session.On("game.weapon.secondary", function(ctx) World.Log("WPN_SEC:" .. ctx.id) end)
          Session.On("game.power.toggled", function(ctx) World.Log("TOGGLE:" .. ctx.id .. "=" .. tostring(ctx.active)) end)
        end
        return M
      `,
    };
    const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
    });
    try {
      const actor = 'player:local';
      const initial = sim.character(actor);
      expect(initial.stats.Guard ?? 0).toBe(0);
      expect(initial.toggles?.stance).toBeUndefined();

      // Toggle ON
      const on = sim.character(actor, 'activate', 'stance');
      expect(on.toggles?.stance).toBe(true);
      expect(on.stats.Guard).toBe(7);

      // Toggle OFF
      const off = sim.character(actor, 'activate', 'stance');
      expect(off.toggles?.stance).toBeUndefined();
      expect(off.stats.Guard ?? 0).toBe(0);

      // Weapon primary & secondary action dispatch (no hardcoded combat mechanics)
      const blade = off.items.find((i) => i.id === 'blade')!;
      const pri = sim.character(actor, 'use', String(blade.index), blade.uid);
      expect(pri.error).toBeUndefined();
      const sec = sim.character(actor, 'alternate', String(blade.index), blade.uid);
      expect(sec.error).toBeUndefined();

      expect(logs.some((l) => l.includes('TOGGLE:stance=true'))).toBe(true);
      expect(logs.some((l) => l.includes('TOGGLE:stance=false'))).toBe(true);
      expect(logs.some((l) => l.includes('WPN_PRI:blade'))).toBe(true);
      expect(logs.some((l) => l.includes('WPN_SEC:blade'))).toBe(true);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('resolves nearbyInteractions, SetInteractions/GetInteractions, merchant defaults, and forwards action IDs', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bindClock(bridge, clock);
    const logs: string[] = [];
    const zone = makeTestZone('InteractRuntime');
    zone.rpg = JSON.stringify({
      npcs: {
        shopkeep: { name: 'Shopkeep', ai: { enabled: true, role: 'merchant' } },
      },
    });
    const chest = entity('Chest', { x: 32, y: 0, z: 32 });
    chest.interactions = [
      { id: 'open', label: 'Open' },
      { id: 'inspect', label: 'Inspect' },
    ];
    chest.scripts = [{ script: 'chest.lua', props: {} }];
    const merchant = entity('Trader', { x: 34, y: 0, z: 32 });
    merchant.npc = 'shopkeep';
    zone.entities.push(chest, merchant);
    zone.scripts['chest.lua'] = {
      kind: 'behaviour',
      audience: 'shared',
      defaults: {},
      source: `
        local C = {}
        function C:OnReady()
          self.entity:Connect("interacted", function(actor, action)
            World.Log("ACT:" .. tostring(action))
            if action == "open" then
              self.entity:SetInteractions({{ id = "close", label = "Close" }})
            end
          end)
        end
        return C
      `,
    };
    const sim = new Simulation(zone, bridge, sceneLua, (s) => logs.push(s), { x: 32, y: 0, z: 32 }, {
      side: 'standalone',
      clock,
      stdlibModules,
    });
    try {
      const catalog = parseCatalog(zone.rpg);
      const list = sim.nearbyInteractions(catalog);
      expect(list.filter((o) => o.entityId === chest.id).map((o) => o.actionLabel)).toEqual([
        'Open',
        'Inspect',
      ]);
      expect(list.filter((o) => o.entityId === merchant.id).map((o) => o.actionLabel)).toEqual([
        'Interact',
      ]);

      sim.interact(chest.id, 'open');
      expect(logs.some((l) => l.includes('ACT:open'))).toBe(true);
      const after = sim.nearbyInteractions(catalog);
      expect(after.filter((o) => o.entityId === chest.id).map((o) => o.actionLabel)).toEqual(['Close']);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });
});
