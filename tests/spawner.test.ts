import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { Simulation, type SimulationSide } from '../src/engine/simulation';
import { makeZone } from '../src/engine/world';
import { entity, type Entity, type Spawner } from '../src/engine/scene';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { createClock } from '../src/scripting/clock';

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

const SETUP_LUA = `
local Session = require("core.Session")
local Vitals = require("core.Vitals")
local Items = require("core.Items")
local Loot = require("core.Loot")
local M = {}
function M:OnInit()
  Session.Init()
  Vitals.Init({ scope = "realm" })
  Vitals.RegisterPool({ id = "health", max = 30, initial = 30, isHealth = true })
  Items.Register({ id = "coin", name = "Coin", maxStack = 64 })
  Loot.RegisterTable("cache", {
    rolls = 2,
    entries = { { id = "coin", weight = 1, min = 2, max = 2 } },
  })
  Loot.RegisterTable("empty_cache", {
    rolls = 1,
    entries = { { id = "coin", weight = 0, min = 1, max = 1 } },
  })
end
return M
`;

function flatZone() {
  const z = makeZone(
    'SpawnerZone',
    {
      surfaces: ['grass', 'sand', 'rock', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 48, depth: 48 },
    { ...settings, range: 0, roughness: 0 },
  );
  z.spawns.start = { x: 24, y: 0, z: 24 };
  z.rpg = `
items:
  coin:
    name: Coin
    maxStack: 64
npcs:
  wolf:
    name: Wolf
    tags:
      - enemy
  briar_wolf:
    name: Briar Wolf
    tags:
      - enemy
      - beast
`;
  z.scripts.main = {
    source: SETUP_LUA,
    defaults: {},
    kind: 'main',
    audience: 'server',
  };
  z.prefabs.wolf_prefab = {
    name: 'Prefab Wolf',
    nodes: [
      {
        ...entity('Prefab Wolf', {}, 'boulder'),
        id: 'wolf_prefab_root',
        npc: 'briar_wolf',
        faction: 'briar',
        collider: 0.7,
        interactive: true,
        tags: ['enemy', 'prefab_wolf'],
      },
    ],
  };
  return z;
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

function spawnerEntity(
  id: string,
  anchor: { x: number; y?: number; z: number },
  spawner: Spawner,
): Entity {
  const node = entity(id, { x: anchor.x, y: anchor.y ?? 0, z: anchor.z });
  node.id = id;
  node.spawner = spawner;
  return node;
}

async function makeSim(objects: Entity[], side: SimulationSide = 'server') {
  const { bridge, clock } = await makeBridge();
  const z = flatZone();
  z.entities.push(...objects);
  const store = new PlayerDataStore();
  const logs: string[] = [];
  const sim = new Simulation(z, bridge, sceneLua, (m) => logs.push(m), undefined, {
    side,
    clock,
    stdlibModules,
    playerData: store,
    localActorId: 'alice',
  });
  return { sim, bridge, store, logs };
}

function advance(sim: Simulation, seconds: number) {
  const steps = Math.ceil(seconds / 0.1);
  for (let i = 0; i < steps; i++) sim.update(0.1);
}

function ownedNpcs(sim: Simulation, spawnerId: string): Entity[] {
  const snap = sim.spawnerRuntime!.snapshot(spawnerId) as { owned?: string[] } | undefined;
  return (snap?.owned ?? []).map((id) => sim.scene.nodes.get(id)).filter((n): n is Entity => Boolean(n));
}

describe('authoritative spawners', () => {
  test('NPC archetype spawner fills maxAlive, tracks death, and never respawns when respawnSeconds is 0', async () => {
    const { sim, bridge } = await makeSim([
      spawnerEntity(
        'npc_anchor',
        { x: 10, z: 10 },
        {
          kind: 'npc',
          source: 'wolf',
          maxAlive: 2,
          radius: 0,
          respawnSeconds: 0,
        },
      ),
    ]);
    try {
      const spawned = ownedNpcs(sim, 'npc_anchor');
      expect(spawned).toHaveLength(2);
      expect(spawned.every((n) => n.npc === 'wolf')).toBe(true);
      expect(spawned.every((n) => sim.transientEntities.has(n.id))).toBe(true);
      expect(spawned.every((n) => sim.scene.changed.has(n.id))).toBe(true);
      for (const n of spawned) {
        const p = sim.scene.position(n.id);
        expect(p.x).toBeCloseTo(10, 5);
        expect(p.z).toBeCloseTo(10, 5);
      }
      const victim = spawned[0].id;
      expect(sim.killActor('npc:' + victim, 'test')).toBe(true);
      expect(sim.isActorDead('npc:' + victim)).toBe(true);
      advance(sim, 5);
      expect(ownedNpcs(sim, 'npc_anchor')).toHaveLength(2); // alive count excludes dead, but no refill
      expect(sim.spawnerRuntime!.snapshot('npc_anchor')).toMatchObject({ depleted: true, alive: 1 });
      expect(sim.scene.nodes.has(victim)).toBe(true);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('NPC spawner respawns after respawnSeconds, removes the dead body, and uses prefab source', async () => {
    const { sim, bridge } = await makeSim([
      spawnerEntity(
        'prefab_anchor',
        { x: 20, z: 20 },
        {
          kind: 'npc',
          source: 'wolf_prefab',
          maxAlive: 1,
          radius: 3,
          respawnSeconds: 1,
        },
      ),
    ]);
    try {
      const first = ownedNpcs(sim, 'prefab_anchor');
      expect(first).toHaveLength(1);
      expect(first[0].prefab).toBe('wolf_prefab');
      expect(first[0].npc).toBe('briar_wolf');
      expect(first[0].faction).toBe('briar');
      expect(first[0].tags).toContain('prefab_wolf');
      const p = sim.scene.position(first[0].id);
      expect(Math.hypot(p.x - 20, p.z - 20)).toBeLessThanOrEqual(3.0001);
      const oldId = first[0].id;
      expect(sim.killActor('npc:' + oldId, 'test')).toBe(true);
      advance(sim, 1.5);
      const next = ownedNpcs(sim, 'prefab_anchor');
      expect(next).toHaveLength(1);
      expect(next[0].id).not.toBe(oldId);
      expect(sim.scene.nodes.has(oldId)).toBe(false);
      expect(sim.isActorDead('npc:' + oldId)).toBe(false);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('direct item pickup requires no loot table and credits exactly one item', async () => {
    const { sim, bridge } = await makeSim([
      spawnerEntity(
        'coin_anchor',
        { x: 15, z: 15 },
        {
          kind: 'loot',
          source: '@item/coin',
          maxAlive: 1,
          radius: 0,
          respawnSeconds: 0,
        },
      ),
    ]);
    try {
      const pickup = [...sim.scene.nodes.values()].find((e) => e.tags?.includes('spawner_loot'))!;
      expect(
        sim.performActorInteraction(undefined, 'alice', pickup.id, 'collect', {
          actorPos: sim.scene.position(pickup.id),
        }),
      ).toBe(true);
      expect(sim.character('alice', 'view').items.find((i) => i.id === 'coin')?.count).toBe(1);
      expect(sim.scene.nodes.has(pickup.id)).toBe(false);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('loot spawner seeds core.Loot into a collectible cache, depletes on collect, and reproduces in multiplayer server scene diff', async () => {
    const { sim, bridge } = await makeSim([
      spawnerEntity(
        'loot_anchor',
        { x: 15, z: 15 },
        {
          kind: 'loot',
          source: 'cache',
          maxAlive: 1,
          radius: 0,
          respawnSeconds: 0,
        },
      ),
    ]);
    try {
      const snap = sim.spawnerRuntime!.snapshot('loot_anchor') as { owned?: string[] };
      expect(snap.owned).toHaveLength(1);
      const lootId = snap.owned![0];
      const loot = sim.scene.nodes.get(lootId)!;
      expect(loot.tags).toContain('spawner_loot');
      expect(loot.interactions).toEqual([{ id: 'collect', label: 'Collect' }]);
      expect(sim.scene.changed.has(lootId)).toBe(true);
      expect(sim.transientEntities.has(lootId)).toBe(true);

      const result = sim.performActorInteraction(undefined, 'alice', lootId, 'collect', {
        actorPos: sim.scene.position(lootId),
        skipRangeCheck: true,
      });
      expect(result).toBe(true);
      expect(sim.scene.nodes.has(lootId)).toBe(false);
      expect(sim.transientEntities.has(lootId)).toBe(false);
      const sheet = sim.character('alice', 'view');
      const coins = sheet.items
        .filter((item) => item.id === 'coin')
        .reduce((total, item) => total + item.count, 0);
      expect(coins).toBe(4);
      expect(sim.spawnerRuntime!.snapshot('loot_anchor')).toMatchObject({ depleted: true, alive: 0 });

      advance(sim, 3);
      expect(sim.spawnerRuntime!.snapshot('loot_anchor')).toMatchObject({ depleted: true, alive: 0 });
      expect(sim.scene.nodes.has(lootId)).toBe(false);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('loot spawner respawns depleted cache after timer; empty rolls do not create empty caches; invalid sources are inert', async () => {
    const { sim, bridge, logs } = await makeSim([
      spawnerEntity(
        'loot_respawn',
        { x: 5, z: 5 },
        {
          kind: 'loot',
          source: 'cache',
          maxAlive: 1,
          radius: 1,
          respawnSeconds: 1,
        },
      ),
      spawnerEntity(
        'loot_empty',
        { x: 30, z: 30 },
        {
          kind: 'loot',
          source: 'empty_cache',
          maxAlive: 1,
          radius: 0,
          respawnSeconds: 0,
        },
      ),
      spawnerEntity(
        'bad_npc',
        { x: 40, z: 40 },
        {
          kind: 'npc',
          source: 'missing_source',
          maxAlive: 1,
          radius: 0,
          respawnSeconds: 2,
        },
      ),
    ]);
    try {
      const firstId = (sim.spawnerRuntime!.snapshot('loot_respawn') as { owned: string[] }).owned[0];
      expect(
        sim.performActorInteraction(undefined, 'alice', firstId, 'collect', {
          actorPos: sim.scene.position(firstId),
          skipRangeCheck: true,
        }),
      ).toBe(true);
      expect(sim.scene.nodes.has(firstId)).toBe(false);
      expect(sim.spawnerRuntime!.snapshot('loot_respawn')).toMatchObject({ alive: 0 });
      advance(sim, 0.5);
      expect((sim.spawnerRuntime!.snapshot('loot_respawn') as { alive: number }).alive).toBe(0);
      advance(sim, 0.8);
      const secondSnap = sim.spawnerRuntime!.snapshot('loot_respawn') as {
        alive: number;
        owned: string[];
      };
      expect(secondSnap.alive).toBe(1);
      expect(secondSnap.owned).toHaveLength(1);
      expect(secondSnap.owned[0]).not.toBe(firstId);

      expect(sim.spawnerRuntime!.snapshot('loot_empty')).toMatchObject({
        inert: false,
        depleted: true,
        alive: 0,
      });
      expect(sim.spawnerRuntime!.snapshot('bad_npc')).toMatchObject({ inert: true, alive: 0 });
      expect(logs.some((l) => l.includes('unknown NPC source'))).toBe(true);
      expect(logs.some((l) => l.includes('unknown loot table'))).toBe(false);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });

  test('spawner disable/removal cleans up owned spawns and standalone is authoritative', async () => {
    const { sim, bridge } = await makeSim(
      [
        spawnerEntity(
          'toggle_anchor',
          { x: 8, z: 8 },
          {
            kind: 'npc',
            source: 'wolf',
            maxAlive: 1,
            radius: 0,
            respawnSeconds: 0,
          },
        ),
      ],
      'standalone',
    );
    try {
      const owned = ownedNpcs(sim, 'toggle_anchor');
      expect(owned).toHaveLength(1);
      const spawnedId = owned[0].id;
      const node = sim.scene.nodes.get('toggle_anchor')!;
      node.enabled = false;
      sim.scene.refresh('toggle_anchor');
      advance(sim, 0.1);
      expect(sim.scene.nodes.has(spawnedId)).toBe(false);
      expect(sim.spawnerRuntime!.snapshot('toggle_anchor')).toBeUndefined();

      node.enabled = true;
      sim.scene.refresh('toggle_anchor');
      advance(sim, 0.1);
      expect(ownedNpcs(sim, 'toggle_anchor')).toHaveLength(1);
    } finally {
      sim.dispose();
      bridge.close();
    }
  });
});
