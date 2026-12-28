import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import { normalizeSheet, parseCatalog, type Sheet } from '../src/engine/gameplay/catalog';
import { HotbarManager, seedDefaultProfile } from '../src/engine/gameplay/hotbar';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { Simulation } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import { makeZone } from '../src/engine/world';
import { createClock } from '../src/scripting/clock';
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

describe('Sheet.items contract', () => {
  test('normalizes empty Lua tables to arrays for empty and populated inventories', async () => {
    const bridge = await makeBridge();
    const clock = createClock();
    bridge.setGlobal('Clock', {
      now: clock.getClockTime,
      after: (s: number, f: () => void) => clock.scheduleTimer(s, false, f),
      every: (s: number, f: () => void) => clock.scheduleTimer(s, true, f),
      onTick: (f: (dt: number) => void) => clock.onTick(f),
      cancel: clock.cancelTimer,
    });

    const zone = makeZone(
      'SheetItems',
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
    zone.rpg = JSON.stringify({
      player: {},
      items: {
        blade: { name: 'Test Blade', equipSlot: 'mainHand' },
      },
    });
    const catalog = parseCatalog(zone.rpg);
    const store = new PlayerDataStore();
    const sim = new Simulation(zone, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: store,
    });

    try {
      const actor = 'player:local';
      const empty = sim.character(actor, 'view');
      expect(Array.isArray(empty.items)).toBe(true);
      expect(empty.items).toEqual([]);

      expect(() => seedDefaultProfile(catalog, empty)).not.toThrow();
      const manager = new HotbarManager({ load: async () => null, save: async () => {} });
      expect(() => manager.getProfile('local:empty', catalog, empty)).not.toThrow();

      store.set(
        actor,
        'container:inv:player:local',
        {
          capacity: 32,
          slots: {
            1: {
              id: 'blade',
              count: 1,
              roll: { uid: 'blade-uid', bonus: {}, effects: {} },
            },
          },
        },
        'realm',
      );

      const populated = sim.character(actor, 'view');
      expect(Array.isArray(populated.items)).toBe(true);
      expect(populated.items.map((item) => item.id)).toEqual(['blade']);
      expect(Array.isArray(populated.items[0].effects)).toBe(true);
      expect(populated.items[0].effects).toEqual([]);
      expect(seedDefaultProfile(catalog, populated).layers[0][0]).toEqual({
        kind: 'item',
        id: 'blade',
        uid: 'blade-uid',
      });
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('normalizes empty Lua tables in powers arrays without altering object-typed Sheet maps', () => {
    const raw = {
      actor: 'player:local',
      capacity: 32,
      items: {},
      stats: {},
      powers: {
        strike: {},
        dash: ['class:rogue'],
      },
      cooldowns: {},
      active: {},
      toggles: {},
      vitals: {},
    } as unknown as Sheet;

    const normalized = normalizeSheet(raw);
    expect(Array.isArray(normalized.items)).toBe(true);
    expect(normalized.items).toEqual([]);
    expect(Array.isArray(normalized.powers.strike)).toBe(true);
    expect(normalized.powers.strike).toEqual([]);
    expect(normalized.powers.dash).toEqual(['class:rogue']);

    // Object-typed maps remain plain objects rather than arrays.
    for (const map of [
      normalized.stats,
      normalized.cooldowns,
      normalized.active,
      normalized.toggles,
      normalized.vitals,
    ]) {
      expect(Array.isArray(map)).toBe(false);
      expect(map).toEqual({});
    }
  });
});
