import { test, expect } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { makeZone } from '../src/engine/world';
import { entity, type Entity } from '../src/engine/scene';
import { Simulation } from '../src/engine/simulation';
import { defaults, type Point } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { getClockTime, scheduleTimer, cancelTimer } from '../src/scripting/clock';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
import { selectRespawnMarker, type RespawnMarker } from '../src/engine/respawn';

const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();
const stdlibModules: Record<string, string> = {};
for await (const rel of new Bun.Glob('{lib,core}/*.lua').scan('src/scripting/lua')) {
  const key = rel
    .replaceAll('\\', '/')
    .replace(/\.lua$/, '')
    .replaceAll('/', '.');
  stdlibModules[key] = await Bun.file(`src/scripting/lua/${rel}`).text();
}

const blank = () =>
  makeZone(
    'RespawnPoints',
    {
      surfaces: ['grass', 'sand', 'rock', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 64, depth: 64 },
    { ...settings, range: 0, roughness: 0 },
  );

async function makeBridge() {
  const b = (await createLuaBridge()) as unknown as EngineBridge;
  b.setGlobal('Clock', {
    now: getClockTime,
    after: (n: number, fn: () => void) => scheduleTimer(n, false, fn),
    every: (n: number, fn: () => void) => scheduleTimer(n, true, fn),
    onTick: () => 0,
    cancel: cancelTimer,
  });
  return b;
}

function spawnMarker(name: string, x: number, z: number, pool?: string, enabled = true): Entity {
  const marker = entity(name, { x, y: 0, z });
  marker.spawn = name;
  marker.enabled = enabled;
  if (pool) marker.respawnPool = pool;
  return marker;
}

test('respawn selector filters pools and chooses nearest or deterministic random markers', () => {
  const markers: RespawnMarker[] = [
    { id: 'a', spawn: 'a', pool: 'camp', x: 0, y: 0, z: 0 },
    { id: 'b', spawn: 'b', pool: 'camp', x: 10, y: 0, z: 0 },
    { id: 'c', spawn: 'c', pool: 'camp', x: 20, y: 0, z: 0 },
    { id: 'other', spawn: 'other', pool: 'arena', x: 1, y: 0, z: 0 },
  ];
  expect(
    selectRespawnMarker(markers, { pool: 'camp', mode: 'nearest' }, { x: 12, y: 0, z: 0 })?.id,
  ).toBe('b');
  expect(
    selectRespawnMarker(markers, { pool: 'camp', mode: 'nearest' }, { x: 50, y: 0, z: 0 })?.id,
  ).toBe('c');
  expect(selectRespawnMarker(markers, { pool: 'camp', mode: 'nearest' }, undefined)).toBeUndefined();
  expect(
    selectRespawnMarker(markers, { pool: 'missing', mode: 'nearest' }, { x: 0, y: 0, z: 0 }),
  ).toBeUndefined();
  expect(selectRespawnMarker(markers, { pool: 'camp', mode: 'random' }, undefined, () => 0)?.id).toBe(
    'a',
  );
  expect(selectRespawnMarker(markers, { pool: 'camp', mode: 'random' }, undefined, () => 0.99)?.id).toBe(
    'c',
  );
  expect(selectRespawnMarker(markers, undefined, { x: 0, y: 0, z: 0 })).toBeUndefined();
});

test('Vitals.Respawn selects authoritative pool markers and preserves custom override and start fallback', async () => {
  const bridge = await makeBridge();
  const z = blank();
  z.spawns.start = { x: 1, y: 0, z: 1 };
  const markers = [
    spawnMarker('camp_a', 0, 0, 'camp'),
    spawnMarker('camp_b', 10, 0, 'camp'),
    spawnMarker('camp_c', 30, 0, 'camp'),
    spawnMarker('camp_disabled', 29, 0, 'camp', false),
    spawnMarker('arena_a', 2, 0, 'arena'),
  ];
  z.entities.push(...markers);
  z.respawn = { pool: 'camp', mode: 'nearest' };

  const positions: Record<string, Point> = {
    alice: { x: 12, y: 0, z: 0 },
    bob: { x: 29, y: 0, z: 0 },
    carol: { x: 12, y: 0, z: 0 },
  };
  const teleports: { account: string; x: number; z: number }[] = [];

  z.scripts = {
    main: {
      kind: 'main',
      audience: 'server',
      defaults: {},
      source: `
        local Session = require("core.Session")
        local Vitals = require("core.Vitals")
        local Main = {}
        function Main:OnWorldReady()
          Session.Init()
          Vitals.Init()
          Vitals.RegisterPool({ id = "health", max = 20, initial = 20, isHealth = true })
          Vitals.SetSpawnPoint("carol", { x = 50, y = 0, z = 50 })
          Vitals.Respawn("explicit", { spawn = { x = 60, y = 0, z = 60 } })
        end
        function Main:OnPlayerJoined(actorId)
          Vitals.Respawn(actorId)
        end
        return Main
      `,
    },
  };

  const sim = new Simulation(z, bridge, bootstrap, () => {}, undefined, {
    side: 'server',
    stdlibModules,
    playerData: new PlayerDataStore(),
    playerInfo: (actorId) => (positions[actorId] ? { ...positions[actorId] } : undefined),
    teleport: (account, x, z) => teleports.push({ account, x, z }),
  });
  try {
    // Explicit opts.spawn always wins over pool selection.
    expect(teleports).toContainEqual({ account: 'explicit', x: 60, z: 60 });
    teleports.length = 0;

    // Nearest matching marker within pool; disabled marker is ignored.
    sim.playerJoined('alice');
    sim.playerJoined('bob');
    expect(teleports).toEqual([
      { account: 'alice', x: 10, z: 0 },
      { account: 'bob', x: 30, z: 0 },
    ]);
    teleports.length = 0;

    // Registered custom spawn point wins over pool selection.
    sim.playerJoined('carol');
    expect(teleports).toEqual([{ account: 'carol', x: 50, z: 50 }]);
    teleports.length = 0;

    // No actor position for nearest -> preserve default start fallback.
    sim.playerJoined('ghost');
    expect(teleports).toEqual([{ account: 'ghost', x: 1, z: 1 }]);
    teleports.length = 0;

    // Missing pool markers also fall back to start.
    z.respawn = { pool: 'missing', mode: 'nearest' };
    sim.playerJoined('alice');
    expect(teleports).toEqual([{ account: 'alice', x: 1, z: 1 }]);
    teleports.length = 0;

    // Random mode picks a matching enabled marker only.
    z.respawn = { pool: 'camp', mode: 'random' };
    for (let i = 0; i < 12; i++) sim.playerJoined('alice');
    expect(teleports).toHaveLength(12);
    for (const t of teleports)
      expect([
        [0, 0],
        [10, 0],
        [30, 0],
      ]).toContainEqual([t.x, t.z]);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('local respawn respects cancellation and retries at the selected marker', async () => {
  const bridge = await makeBridge();
  const z = blank();
  z.entities.push(spawnMarker('camp', 12, 14, 'camp'));
  z.respawn = { pool: 'camp', mode: 'nearest' };
  z.scripts.main = {
    kind: 'main',
    audience: 'server',
    defaults: {},
    source: `
      local Session = require("core.Session")
      local Vitals = require("core.Vitals")
      return { OnWorldReady = function()
        Session.Init()
        Vitals.Init()
        Vitals.RegisterPool({ id = "health", max = 20, initial = 20, isHealth = true })
        Session.Once("game.vitals.before_respawn", function(ctx) ctx.cancel = true end)
        Vitals.Damage("player:local", 25)
      end }
    `,
  };
  const sim = new Simulation(z, bridge, bootstrap, console.log, undefined, {
    side: 'standalone',
    stdlibModules,
    playerData: new PlayerDataStore(),
  });
  try {
    expect(sim.isActorDead('player:local')).toBe(true);
    const before = { ...sim.player };
    sim.respawnLocalPlayer();
    expect(sim.isActorDead('player:local')).toBe(true);
    expect(sim.player).toEqual(before);
    sim.respawnLocalPlayer();
    expect(sim.isActorDead('player:local')).toBe(false);
    expect([sim.player.x, sim.player.z]).toEqual([12, 14]);
  } finally {
    sim.dispose();
    bridge.close();
  }
});
