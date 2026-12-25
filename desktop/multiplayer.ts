import { mkdtemp, rm, mkdir, copyFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Deployment } from '../Server/packages/shared/deployment';
import {
  DEFAULT_SERVER_SETTINGS,
  stringifyServerSettings,
  type ServerSettings,
} from '../Server/packages/shared/settings';
import { decode, encode } from '../src/engine/world';
import { entity } from '../src/engine/scene';

const server = resolve(import.meta.dir, '../Server/build');
const config: Deployment = await Bun.file(join(server, 'realm.json')).json();
if (
  config.host !== '127.0.0.1' ||
  config.port !== 7310 ||
  config.nodes.some((n) => n.host !== '127.0.0.1' || n.remoteKeyEnv)
)
  throw Error('Build the loopback sample first');

config.realm = 'test-' + crypto.randomUUID();
config.database = 'accounts.sqlite';
// Disposable realm only. Both clients exercise a private generated world.
config.nodes[0].pocketHost = { capacity: 2, idleSeconds: 5 };
config.pocketDimensions = {
  templates: {
    cavern: {
      name: 'Cavern',
      preset: 'dungeon',
      extent: 64,
      createPermission: 'server.travel',
      maxOwned: 1,
      limits: { scale: 4, entities: 128, scripts: 0 },
    },
  },
};

const prefix = join(tmpdir(), 'inkforge-native-');
const temp = await mkdtemp(prefix);
// Disposable copy of the sample worlds with a wandering NPC added to amberwind so
// the packaged clients exercise authoritative NPC navigation replication.
const worlds = join(temp, 'worlds');
await mkdir(worlds, { recursive: true });
for (const name of await readdir(join(server, 'worlds')))
  await copyFile(join(server, 'worlds', name), join(worlds, name));
const smokeWorld = await decode(Bun.file(join(worlds, 'amberwind.inkforge')));
const start = smokeWorld.spawns.start;
const npcX = start.x + 2;
const npcZ = start.z - 11;
const wanderer = entity('Wandering Scout', {
  x: npcX,
  y: smokeWorld.terrain.sample(npcX, npcZ)?.y ?? start.y,
  z: npcZ,
});
smokeWorld.rpg = [
  'player:',
  '  representation:',
  '    base: engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
  '    parts:',
  '      - id: hair',
  '        mesh: engine://models/characters/SuperheroBase/Hair_Long.gltf',
  '      - id: brows',
  '        mesh: engine://models/characters/SuperheroBase/Eyebrows_Female.gltf',
  'npcs:',
  '  runtime_scout:',
  '    name: Runtime Scout',
  '',
].join('\n');
wanderer.representation = {
  base: 'engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf',
  parts: [
    { id: 'hair', mesh: 'engine://models/characters/SuperheroBase/Hair_SimpleParted.gltf' },
    { id: 'brows', mesh: 'engine://models/characters/SuperheroBase/Eyebrows_Regular.gltf' },
  ],
};
const runtimeNpcX = start.x - 4;
const runtimeNpcZ = start.z - 11;
const runtimeNpcY = smokeWorld.terrain.sample(runtimeNpcX, runtimeNpcZ)?.y ?? start.y;
smokeWorld.prefabs.runtime_scout_prefab = {
  name: 'Runtime Scout Prefab',
  nodes: [
    {
      id: 'runtime_scout_root',
      name: 'Runtime Scout',
      enabled: true,
      transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
      representation: {
        base: 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
        parts: [
          { id: 'hair', mesh: 'engine://models/characters/SuperheroBase/Hair_Buns.gltf' },
          { id: 'brows', mesh: 'engine://models/characters/SuperheroBase/Eyebrows_Female.gltf' },
        ],
      },
      npc: 'runtime_scout',
      scripts: [],
      wires: [],
    },
  ],
};
smokeWorld.scripts['runtime_spawner.lua'] = {
  kind: 'main',
  audience: 'server',
  defaults: {},
  source: `
    local M = {}
    function M:OnWorldReady()
      Clock.after(0.8, function()
        World.SpawnPrefab('runtime_scout_prefab', {
          x = ${runtimeNpcX},
          y = ${runtimeNpcY},
          z = ${runtimeNpcZ},
          yaw = 0,
        })
      end)
    end
    return M
  `,
};
wanderer.ai = {
  enabled: true,
  role: 'scout',
  dialogueRole: 'any',
  sightRadius: 18,
  hearingRadius: 24,
  moveSpeed: 2.5,
  decisionCooldown: 0.5,
  useBuiltInLocomotion: true,
  traitBiases: { curiosity: 50, patience: -25 },
};
smokeWorld.entities.push(wanderer);
await Bun.write(join(worlds, 'amberwind.inkforge'), encode(smokeWorld));
const settings: ServerSettings = {
  ...structuredClone(DEFAULT_SERVER_SETTINGS),
  paths: {
    realm: 'realm.json',
    runtime: join(server, 'runtime'),
    worlds,
    assets: join(server, 'assets'),
    data: join(temp, 'data'),
    content: join(temp, 'data', 'content'),
  },
};
const settingsPath = join(temp, 'server.yaml');
await Bun.write(settingsPath, stringifyServerSettings(settings));
await Bun.write(join(temp, 'realm.json'), JSON.stringify(config, null, 2));

const gateway = Bun.spawn([join(server, 'gateway.exe'), '--settings', settingsPath], {
  cwd: temp,
  stdin: 'pipe',
  stdout: 'inherit',
  stderr: 'inherit',
  env: { ...process.env, INK_PARENT_PIPE: '1' },
});

const verifyPassword = 'verify-' + crypto.randomUUID();
const accounts = {
  player: { authorized: 'player_check', ordinary: 'player_plain' },
  studio: { authorized: 'studio_check', ordinary: 'studio_plain' },
};
async function client(studio: boolean) {
  const cwd = resolve(import.meta.dir, '../build', studio ? 'Studio x64' : 'Windows x64');
  const verifyDir = join(temp, studio ? 'verify-studio' : 'verify-player');
  const names = studio ? accounts.studio : accounts.player;
  const child = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
    cwd,
    stdout: 'pipe',
    stderr: 'inherit',
    env: {
      ...process.env,
      INKFORGE_VERIFY: '1',
      INKFORGE_VERIFY_DIR: verifyDir,
      INKFORGE_TEST_REALM: config.realm,
      INKFORGE_VERIFY_ACCOUNT: names.authorized,
      INKFORGE_VERIFY_PASSWORD: verifyPassword,
      INKFORGE_VERIFY_PLAIN_ACCOUNT: names.ordinary,
      INKFORGE_VERIFY_PLAIN_PASSWORD: verifyPassword,
    },
  });
  const output = await new Response(child.stdout).text();
  const read = (tag: string) => {
    const line = output.split('\n').find((line) => line.startsWith(tag + ' '));
    return line && JSON.parse(line.slice(tag.length + 1));
  };
  const ready = read('INKFORGE_READY'),
    result = read('INKFORGE_MULTIPLAYER');
  console.log(studio ? 'Studio' : 'Player', ready, result);
  if (
    (await child.exited) !== 0 ||
    ready?.editor !== studio ||
    !ready.cache ||
    !ready.settings ||
    !ready.engineContent?.verified ||
    !result?.peer ||
    !result.signal ||
    !result.pocket ||
    !result.npc?.rendered ||
    result.hostedDiagnostics?.source !== 'hosted' ||
    result.hostedDiagnostics?.entityId === undefined ||
    result.hostedDiagnostics?.sequence < 1 ||
    !result.ordinaryDiagnostics?.denied ||
    !result.ordinaryDiagnostics?.uiHidden ||
    result.ordinaryDiagnostics?.snapshots !== 0 ||
    !result.appearance?.local ||
    !result.appearance?.peer ||
    result.appearance?.modelStates?.local !== 'ready' ||
    result.appearance?.modelStates?.npc !== 'ready' ||
    result.appearance?.modelStates?.peer !== 'ready' ||
    !result.npc?.representation ||
    !result.runtimeNpc?.found ||
    result.runtimeNpc?.represented !== true ||
    result.runtimeNpc?.modelState !== 'ready' ||
    (result.runtimeNpc?.parts ?? 0) < 2 ||
    result.resumed !== 'harbor' ||
    result.local !== 'amberwind' ||
    (studio &&
      (!result.gatewayContent?.published ||
        !result.gatewayContent?.discoveredByPicker ||
        !result.gatewayContent?.previewed ||
        !result.gatewayContent?.otherAccountDiscovered ||
        !result.gatewayContent?.otherAccountPreviewed ||
        !result.gatewayContent?.unauthorizedPublishDenied))
  )
    throw Error(
      (studio ? 'Studio' : 'Player') + ' failed: ' + (result?.error ?? 'missing desktop response'),
    );
}
try {
  const deadline = Date.now() + 15000;
  for (;;) {
    if (gateway.exitCode !== null || Date.now() > deadline)
      throw Error('Could not start disposable realm. Free ports 7310–7312 first.');
    const response = await fetch('http://127.0.0.1:7310/health', {
      signal: AbortSignal.timeout(1000),
    }).catch(() => undefined);
    if (response?.ok && (await response.json()).realm === config.realm) break;
    await Bun.sleep(100);
  }
  for (const names of Object.values(accounts)) {
    for (const account of [names.authorized, names.ordinary]) {
      const registered = await fetch('http://127.0.0.1:7310/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: account, password: verifyPassword }),
      });
      if (!registered.ok) throw Error(`Could not provision packaged verification account ${account}`);
    }
  }
  for (const names of Object.values(accounts)) {
    const grantFile = join(temp, `grant-${names.authorized}.json`);
    await Bun.write(
      grantFile,
      JSON.stringify({
        op: 'override',
        account: names.authorized,
        permissions: {
          'developer.ai.inspect': true,
          ...(names.authorized === accounts.studio.authorized
            ? { 'content.create': true, 'content.edit': true, 'content.publish': true }
            : {}),
        },
      }),
    );
    const cli = Bun.spawn(
      [join(server, 'gateway.exe'), '--settings', settingsPath, 'access', 'apply', grantFile],
      { cwd: temp, stdout: 'pipe', stderr: 'inherit' },
    );
    const cliOutput = await new Response(cli.stdout).text();
    if ((await cli.exited) !== 0) {
      throw Error(`Could not grant hosted diagnostics permission to ${names.authorized}: ${cliOutput}`);
    }
  }
  const playerResult = client(false);
  // Let the server run the runtime spawner before Studio joins, exercising the
  // late-join snapshot path for the runtime-spawned assembled NPC as well.
  await Bun.sleep(2500);
  const results = await Promise.allSettled([playerResult, client(true)]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
} finally {
  gateway.stdin.end();
  await gateway.exited;
  if (resolve(temp).startsWith(prefix)) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
