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

async function client(studio: boolean) {
  const cwd = resolve(import.meta.dir, '../build', studio ? 'Studio x64' : 'Windows x64');
  const verifyDir = join(temp, studio ? 'verify-studio' : 'verify-player');
  const child = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
    cwd,
    stdout: 'pipe',
    stderr: 'inherit',
    env: {
      ...process.env,
      INKFORGE_VERIFY: '1',
      INKFORGE_VERIFY_DIR: verifyDir,
      INKFORGE_TEST_REALM: config.realm,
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
    !result?.peer ||
    !result.signal ||
    !result.pocket ||
    !result.npc?.rendered ||
    result.resumed !== 'harbor' ||
    result.local !== 'amberwind'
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
  const results = await Promise.allSettled([client(false), client(true)]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
} finally {
  gateway.stdin.end();
  await gateway.exited;
  if (resolve(temp).startsWith(prefix)) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
