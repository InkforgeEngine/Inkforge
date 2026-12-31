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
  const key = rel
    .replaceAll('\\', '/')
    .replace(/\.lua$/, '')
    .replaceAll('/', '.');
  stdlibModules[key] = await Bun.file(`src/scripting/lua/${rel}`).text();
}

const blank = () =>
  makeZone(
    'VitalsRejoinSync',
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

test('join hydration restores persisted custom-health death and custom isHealth events drive host dead state', async () => {
  const bridge = await makeBridge();
  const z = blank();
  const events: ActorVitalsEvent[] = [];
  const playerData = new PlayerDataStore();
  playerData.set('alice', 'vitals', { vigor: 0 }, 'realm');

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
          Vitals.RegisterPool({ id = "vigor", max = 10, initial = 10, isHealth = true })
          Vitals.RegisterPool({ id = "focus", max = 10, initial = 10 })
          Vitals.Set("carol", "vigor", 0)
          Vitals.Set("dave", "vigor", 0)
          Vitals.Set("dave", "vigor", 4)
          Vitals.Set("erin", "focus", 0)
        end
        return Main
      `,
    },
  };

  const sim = new Simulation(z, bridge, bootstrap, () => {}, undefined, {
    side: 'server',
    stdlibModules,
    playerData,
    onActorVitals: (e) => events.push(e),
  });
  try {
    // Custom isHealth pool set to zero (and healed back) drives authoritative dead state.
    expect(sim.isActorDead('carol')).toBe(true);
    expect(sim.isActorDead('dave')).toBe(false);
    expect(sim.isActorDead('erin')).toBe(false);
    expect(sim.getVitalsSnapshot('dave').vigor?.current).toBe(4);
    expect(events.some((e) => e.actorId === 'carol' && e.poolId === 'vigor' && e.isHealth)).toBe(true);

    // Rejoining with persisted zero custom health must hydrate dead state and health pool identity.
    sim.playerJoined('alice');
    expect(sim.isActorDead('alice')).toBe(true);
    expect(sim.getVitalsSnapshot('alice').vigor?.current).toBe(0);
    expect(sim.getHealthPoolId('alice')).toBe('vigor');
    // Join hydration also emits a host vitals event carrying isHealth for the joining actor.
    expect(
      events.some((e) => e.actorId === 'alice' && e.poolId === 'vigor' && e.current === 0 && e.isHealth),
    ).toBe(true);
  } finally {
    sim.dispose();
    bridge.close();
  }
});

test('Session custom isHealth detection tracks death and revive on non-health pool names', async () => {
  const bridge = await makeBridge();
  const s = new Session(
    blank(),
    new Modes(grants),
    bridge,
    bootstrap,
    {
      async save() {},
      async load() {
        throw Error('Missing');
      },
    },
    () => {},
  );
  try {
    s.handleVitalsEvent({
      entityId: '',
      actorId: 'bob',
      playerId: 7,
      poolId: 'vigor',
      current: 0,
      max: 10,
      kind: 'set',
      sourceId: '',
      amount: 0,
      isHealth: true,
    });
    expect(s.isActorDead('bob')).toBe(true);
    expect(s.isPeerDead(7)).toBe(true);

    s.handleVitalsEvent({
      entityId: '',
      actorId: 'bob',
      playerId: 7,
      poolId: 'vigor',
      current: 3,
      max: 10,
      kind: 'heal',
      sourceId: '',
      amount: 3,
      isHealth: true,
    });
    expect(s.isActorDead('bob')).toBe(false);
    expect(s.isPeerDead(7)).toBe(false);

    // Character sheet snapshots carry isHealth for custom pools.
    s.setActorVitals('bob', { vigor: { current: 0, max: 10, isHealth: true } });
    expect(s.isActorDead('bob')).toBe(true);
    s.setActorVitals('bob', { vigor: { current: 10, max: 10, isHealth: true } });
    expect(s.isActorDead('bob')).toBe(false);
  } finally {
    s.dispose();
    bridge.close();
  }
});
