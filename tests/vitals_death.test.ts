import { test, expect } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { makeZone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import { Simulation, type ActorVitalsEvent } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { getClockTime, scheduleTimer, cancelTimer } from '../src/scripting/clock';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';

const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();
const stdlibModules: Record<string, string> = {};
for await (const rel of new Bun.Glob('{lib,core}/*.lua').scan('src/scripting/lua')) {
  const key = rel.replaceAll('\\', '/').replace(/\.lua$/, '').replaceAll('/', '.');
  stdlibModules[key] = await Bun.file(`src/scripting/lua/${rel}`).text();
}

const blank = () =>
  makeZone(
    'VitalsDeath',
    {
      surfaces: ['grass', 'sand', 'rock', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 32, depth: 32 },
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

test('death clears burn effects, blocks further damage, marks actor dead, and respawn restores health and default spawn', async () => {
  const bridge = await makeBridge();
  const z = blank();
  z.spawns.start = { x: 12, y: 0, z: 14 };
  const events: ActorVitalsEvent[] = [];
  const teleports: { account: string; x: number; z: number }[] = [];
  const logs: string[] = [];
  let onRespawnTest: (() => void) | undefined;

  z.scripts = {
    main: {
      kind: 'main',
      audience: 'server',
      defaults: {},
      source: `
        local Session = require("core.Session")
        local Vitals = require("core.Vitals")
        local StatusEffects = require("core.StatusEffects")
        local Main = {}
        function Main:OnWorldReady()
          Session.Init()
          Vitals.Init()
          Vitals.RegisterPool({ id = "health", max = 20, initial = 20, isHealth = true })
          StatusEffects.Init()
          StatusEffects.Register({ id = "burn", name = "Burn", duration = 10, maxStacks = 3, clearOnDeath = true })
          StatusEffects.Apply("alice", "burn", { stacks = 2, duration = 10 })
          local hasBurnBefore = StatusEffects.Has("alice", "burn")
          local killOk = Vitals.Damage("alice", 25, { damageType = "fire", source = "burn" })
          local isDeadAfter = Vitals.IsDead("alice")
          local hasBurnAfter = StatusEffects.Has("alice", "burn")
          local dmgWhileDeadOk, dmgWhileDeadErr = Vitals.Damage("alice", 5, { damageType = "fire", source = "burn" })
          print("TEST:" .. tostring(hasBurnBefore) .. ":" .. tostring(killOk) .. ":" .. tostring(isDeadAfter) .. ":" .. tostring(hasBurnAfter) .. ":" .. tostring(dmgWhileDeadOk) .. ":" .. tostring(dmgWhileDeadErr))
        end
        function Main:OnPlayerJoined(actorId)
          Vitals.Respawn(actorId)
        end
        return Main
      `,
    },
  };

  const sim = new Simulation(z, bridge, bootstrap, (m) => logs.push(m), undefined, {
    side: 'server',
    stdlibModules,
    playerData: new PlayerDataStore(),
    onActorVitals: (e) => events.push(e),
    teleport: (account, x, z) => teleports.push({ account, x, z }),
  });
  void onRespawnTest;
  try {
    expect(logs.join('\n')).toContain('TEST:true:true:true:false:false:dead');
    expect(sim.isActorDead('alice')).toBe(true);
    expect(events.some((e) => e.actorId === 'alice' && e.kind === 'death' && e.amount === 20)).toBe(true);

    // Respawn falls back to zone default spawn when no custom spawn point is registered.
    sim.playerJoined('alice');
    expect(sim.isActorDead('alice')).toBe(false);
    expect(sim.getVitalsSnapshot('alice').health?.current).toBe(20);
    expect(teleports).toEqual([{ account: 'alice', x: 12, z: 14 }]);
    expect(events.some((e) => e.actorId === 'alice' && e.kind === 'revive')).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('Session.handleVitalsEvent places player damage/death popups on actorPosition and tracks deadActors', async () => {
  const bridge = await makeBridge();
  const s = new Session(
    blank(),
    new Modes(grants),
    bridge,
    bootstrap,
    { async save() {}, async load() { throw Error('Missing'); } },
    () => {},
  );
  try {
    s.actorPosition = (actorId) =>
      actorId === 'player:local' ? { x: 5, y: 2.9, z: 7 } : actorId === 'bob' ? { x: 9, y: 2.9, z: 11 } : undefined;

    s.handleVitalsEvent({
      entityId: '',
      actorId: 'player:local',
      poolId: 'health',
      current: 92,
      max: 100,
      kind: 'damage',
      sourceId: 'burn',
      amount: 8,
    });
    expect(s.feedback.at(-1)).toMatchObject({ text: '-8', kind: 'damage', x: 5, y: 2.9, z: 7 });
    expect(s.isLocalPlayerDead).toBe(false);

    // Killing blow shows popup on actor and marks local player dead.
    s.handleVitalsEvent({
      entityId: '',
      actorId: 'player:local',
      poolId: 'health',
      current: 0,
      max: 100,
      kind: 'death',
      sourceId: 'burn',
      amount: 8,
    });
    expect(s.feedback.at(-1)).toMatchObject({ text: '-8', kind: 'damage', x: 5, y: 2.9, z: 7 });
    expect(s.isLocalPlayerDead).toBe(true);
    expect(s.localDeathInfo?.source).toBe('burn');

    // Remote peer death is tracked separately.
    s.handleVitalsEvent({
      entityId: '',
      actorId: 'bob',
      poolId: 'health',
      current: 0,
      max: 100,
      kind: 'death',
      sourceId: 'wolf',
      amount: 15,
    });
    expect(s.isActorDead('bob')).toBe(true);
    expect(s.feedback.at(-1)).toMatchObject({ text: '-15', kind: 'damage', x: 9, y: 2.9, z: 11 });

    // Revive clears death state.
    s.handleVitalsEvent({
      entityId: '',
      actorId: 'player:local',
      poolId: 'health',
      current: 100,
      max: 100,
      kind: 'revive',
      sourceId: 'player:local',
      amount: 100,
    });
    expect(s.isLocalPlayerDead).toBe(false);
    expect(s.localDeathInfo).toBeUndefined();
    expect(s.isActorDead('bob')).toBe(true);
  } finally {
    s.dispose();
    bridge.close();
  }
});
