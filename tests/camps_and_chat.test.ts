import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ENGINE_INFO } from '../src/config';
import type { EngineGlobals, EngineEvents } from '../src/scripting/runtime';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Simulation, type ChatMessage, type DeployableRecord } from '../src/engine/simulation';
import { makeZone } from '../src/engine/world';
import { entity } from '../src/engine/scene';
import { readMaterials } from '../src/engine/materials';
import { parseCatalog } from '../src/engine/gameplay/catalog';
import { PlayerDataStore } from '../src/engine/gameplay/playerData';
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

function flatZoneWithSlope() {
  const mats = readMaterials(`
materials:
  - {id: grass, name: Grass, role: base, tint: '#7ca34b', feather: none, blend: true, textures: {all: 'f.png'}}`);
  const z = makeZone('camp_test', { surfaces: mats, images: {} }, { width: 64, depth: 64, cell: 1, chunk: 16, diagonal: 'alternating' });
  z.id = 'camp_test';
  z.terrain.heights.fill(0);
  // Create a steep cliff patch around x = 40..45, z = 10..15.
  for (let x = 40; x <= 45; x++) {
    for (let y = 10; y <= 15; y++) {
      z.terrain.heights[y * (z.terrain.width + 1) + x] = 18;
    }
  }
  z.environment.water = -5;
  z.spawns.start = { x: 10, y: 0, z: 10 };
  z.prefabs.campfire = {
    name: 'Campfire',
    nodes: [
      {
        ...entity('Campfire', {}, 'beacon'),
        id: 'campfire_root',
        collider: 0.6,
        interactive: true,
        interactions: [
          { id: 'rest', label: 'Rest' },
          { id: 'pack', label: 'Pack up' },
        ],
        scripts: [{ script: 'camp', props: { kit: 'campfire_kit' } }],
      },
    ],
  };
  z.scripts.camp = {
    source: readFileSync('public/packs/vale/scripts/camp.lua', 'utf8'),
    defaults: {},
    kind: 'behaviour',
    audience: 'server',
  };
  z.scripts.camp_use = {
    source: readFileSync('public/packs/vale/scripts/camp_use.lua', 'utf8'),
    defaults: {},
    kind: 'module',
    audience: 'server',
  };
  z.rpg = `
player:
  items:
    campfire_kit: 3
items:
  campfire_kit:
    name: Campfire Kit
    maxStack: 5
    consume: true
    spawnable: true
    deployPrefab: campfire
    deployRange: 8
    script: camp_use
`;
  return z;
}

describe('Spawnable catalog fields', () => {
  test('parses valid spawnable, deployPrefab, and deployRange', () => {
    const cat = parseCatalog(`
items:
  fire_kit:
    name: Fire Kit
    spawnable: true
    deployPrefab: campfire
    deployRange: 10
`);
    expect(cat.items.fire_kit.spawnable).toBe(true);
    expect(cat.items.fire_kit.deployPrefab).toBe('campfire');
    expect(cat.items.fire_kit.deployRange).toBe(10);
  });

  test('rejects invalid spawnable / deployRange values', () => {
    expect(() =>
      parseCatalog(`
items:
  bad:
    name: Bad
    deployRange: 120
`),
    ).toThrow(/deployRange/i);
    expect(() =>
      parseCatalog(`
items:
  bad2:
    name: Bad2
    spawnable: "yes"
`),
    ).toThrow(/spawnable/i);
  });
});

describe('Deployables & camps', () => {
  test('validates placement, evicts oldest on maxPerOwner, refreshes TTL, decays when expired, and enforces owner pack-up', async () => {
    const { bridge, clock } = await makeBridge();
    const z = flatZoneWithSlope();
    z.entities.push({
      ...entity('Boulder', { x: 14, y: 0, z: 10 }, 'boulder'),
      id: 'blocker',
      collider: 1.5,
    });
    const events: { rec: DeployableRecord | null; id: string }[] = [];
    const chats: ChatMessage[] = [];
    const store = new PlayerDataStore();
    const sim = new Simulation(z, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      playerData: store,
      localActorId: 'alice',
      onDeployableChanged: (rec, id) => events.push({ rec, id }),
      onChat: (msg) => chats.push(msg),
    });

    const useKit = (aim: { x: number; y: number; z: number }, yaw: number) => {
      const slot = sim.character('alice', 'view').items.find((i) => i.id === 'campfire_kit')!;
      sim.character('alice', 'use', String(slot.index), slot.uid ?? slot.id, { aim, yaw });
    };

    // Flat clear spot succeeds and consumes 1 kit.
    sim.player.x = 10;
    sim.player.y = 0;
    sim.player.z = 10;
    useKit({ x: 11, y: 0, z: 10 }, 45);
    expect(sim.deployables.size).toBe(1);
    const firstId = [...sim.deployables.keys()][0];
    expect(events.some((e) => e.id === firstId && e.rec?.owner === 'alice')).toBe(true);
    const sheetAfter1 = sim.character('alice', 'view');
    expect(sheetAfter1.items.find((i) => i.id === 'campfire_kit')?.count).toBe(2);

    // Collider overlap fails and does NOT consume kit.
    useKit({ x: 14.1, y: 0, z: 10 }, 0);
    expect(sim.deployables.size).toBe(1);
    expect(sim.character('alice', 'view').items.find((i) => i.id === 'campfire_kit')?.count).toBe(2);

    // Steep slope fails and does NOT consume kit.
    sim.player.x = 38.5;
    sim.player.z = 12;
    useKit({ x: 39.6, y: 0, z: 12 }, 0);
    expect(sim.deployables.size).toBe(1);
    expect(sim.character('alice', 'view').items.find((i) => i.id === 'campfire_kit')?.count).toBe(2);

    // Placing a second campfire evicts the first (maxPerOwner = 1).
    sim.player.x = 20;
    sim.player.z = 20;
    useKit({ x: 22, y: 0, z: 20 }, 90);
    expect(sim.deployables.size).toBe(1);
    const secondId = [...sim.deployables.keys()][0];
    expect(secondId).not.toBe(firstId);
    expect(events.some((e) => e.id === firstId && e.rec === null)).toBe(true);

    // Touch refreshes expiry.
    const rec = sim.deployables.get(secondId)!;
    const oldExp = rec.expiresAt;
    rec.expiresAt = Date.now() + 10_000;
    expect(sim.touchDeployable(secondId)).toBe(true);
    expect(sim.deployables.get(secondId)!.expiresAt).toBeGreaterThanOrEqual(oldExp - 500);

    // Non-owner cannot pack up.
    sim.emit(secondId, 'interacted', 'bob', 'pack');
    sim.update(0.05);
    expect(sim.scene.nodes.has(secondId)).toBe(true);
    expect(chats.some((m) => m.text.includes('Only the owner'))).toBe(true);

    // Owner packs up and gets kit back.
    const itemsBefore = sim.character('alice', 'view').items;
    const beforePack = Array.isArray(itemsBefore)
      ? (itemsBefore.find((i) => i.id === 'campfire_kit')?.count ?? 0)
      : 0;
    sim.emit(secondId, 'interacted', 'alice', 'pack');
    sim.update(0.05);
    expect(sim.scene.nodes.has(secondId)).toBe(false);
    expect(sim.deployables.size).toBe(0);
    expect(sim.character('alice', 'view').items.find((i) => i.id === 'campfire_kit')?.count).toBe(beforePack + 1);

    // Inactivity decay sweep removes expired deployables.
    useKit({ x: 22, y: 0, z: 22 }, 0);
    const thirdId = [...sim.deployables.keys()][0];
    sim.deployables.get(thirdId)!.expiresAt = Date.now() - 1000;
    for (let i = 0; i < 25; i++) sim.update(0.05);
    expect(sim.deployables.size).toBe(0);
    expect(sim.scene.nodes.has(thirdId)).toBe(false);

    sim.dispose();
  });

  test('restores non-expired deployables and prunes expired ones on boot', async () => {
    const { bridge, clock } = await makeBridge();
    const z = flatZoneWithSlope();
    const pruned: string[] = [];
    const sim = new Simulation(z, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      initialDeployables: [
        {
          id: 'live-camp',
          prefab: 'campfire',
          owner: 'alice',
          x: 12,
          y: 0,
          z: 12,
          yaw: 30,
          ttlSeconds: 600,
          expiresAt: Date.now() + 600_000,
        },
        {
          id: 'dead-camp',
          prefab: 'campfire',
          owner: 'alice',
          x: 18,
          y: 0,
          z: 12,
          yaw: 0,
          ttlSeconds: 600,
          expiresAt: Date.now() - 5000,
        },
      ],
      onDeployableChanged: (rec, id) => {
        if (rec === null) pruned.push(id);
      },
    });
    expect(sim.deployables.has('live-camp')).toBe(true);
    expect(sim.scene.nodes.has('live-camp')).toBe(true);
    expect(sim.deployables.has('dead-camp')).toBe(false);
    expect(pruned).toContain('dead-camp');
    sim.dispose();
  });
});

describe('Chat & Lua slash commands', () => {
  test('supports zone chat, /help, quoted args, unknown commands, and permission checks', async () => {
    const { bridge, clock } = await makeBridge();
    const z = flatZoneWithSlope();
    z.scripts.init_chat = {
      kind: 'init',
      audience: 'server',
      defaults: {},
      source: `
local M = {}
function M:OnInit()
  Chat.RegisterCommand("echo", function(sender, args, raw)
    Chat.Send(sender, "ECHO:" .. table.concat(args, "|"), "system")
  end, { description = "Echo args", usage = "<words>" })
  Chat.RegisterCommand("adminonly", function(sender)
    Chat.Send(sender, "SECRET", "system")
  end, { description = "Admin command", permission = "admin.secret" })
  Chat.RegisterCommand("me", function(sender, _args, raw)
    Chat.Broadcast(raw, "emote", sender)
  end, { description = "Emote" })
end
return M
`,
    };
    const received: { msg: ChatMessage; recipient?: string }[] = [];
    const sim = new Simulation(z, bridge, sceneLua, () => {}, undefined, {
      side: 'standalone',
      clock,
      stdlibModules,
      can: (actorId, permission) => actorId === 'admin' && permission === 'admin.secret',
      onChat: (msg, recipient) => received.push({ msg, recipient }),
    });

    // Zone chat
    sim.submitChat('alice', 'Hello vale!');
    expect(received.at(-1)?.msg.channel).toBe('zone');
    expect(received.at(-1)?.msg.sender).toBe('alice');
    expect(received.at(-1)?.msg.text).toBe('Hello vale!');

    // Quoted args
    sim.submitChat('alice', '/echo "hello world" two');
    expect(received.at(-1)?.msg.text).toBe('ECHO:hello world|two');
    expect(received.at(-1)?.recipient).toBe('alice');

    // Emote broadcast
    sim.submitChat('alice', '/me waves cheerfully');
    expect(received.at(-1)?.msg.channel).toBe('emote');
    expect(received.at(-1)?.msg.sender).toBe('alice');
    expect(received.at(-1)?.msg.text).toBe('waves cheerfully');

    // Built-in /help filters out commands actor lacks permission for
    sim.submitChat('alice', '/help');
    expect(received.at(-1)?.msg.text).toContain('/echo');
    expect(received.at(-1)?.msg.text).not.toContain('/adminonly');

    // Permission check enforced
    sim.submitChat('alice', '/adminonly');
    expect(received.at(-1)?.msg.text).toContain('do not have permission');
    sim.submitChat('admin', '/adminonly');
    expect(received.at(-1)?.msg.text).toBe('SECRET');

    // Unknown command
    sim.submitChat('alice', '/nope');
    expect(received.at(-1)?.msg.text).toContain('Unknown command /nope');

    sim.dispose();
  });
});
