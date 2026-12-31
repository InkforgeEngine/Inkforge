import { Database } from 'bun:sqlite';
import { mkdtemp, rm, mkdir, cp, copyFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Deployment } from '../Server/packages/shared/deployment';
import {
  DEFAULT_SERVER_SETTINGS,
  createLogger,
  stringifyServerSettings,
  type ServerSettings,
} from '../Server/packages/shared/settings';
import { Realm } from '../Server/packages/gateway/realm';
import { decode, encode, makeDimension } from '../src/engine/world';
import { entity, instantiate } from '../src/engine/scene';
import { reference } from '../src/resources/catalog';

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
delete config.nodes[0].pocketHost;
config.nodes[1].pocketHost = { capacity: 2, idleSeconds: 5 };
config.pocketDimensions = {
  templates: {
    garden: {
      name: 'Garden',
      preset: 'exterior',
      extent: 64,
      allowTerrain: true,
      createPermission: 'space.create.garden',
      maxOwned: 2,
      limits: { scale: 5, entities: 40, scripts: 0 },
    },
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
const gallery = makeDimension('Gallery', smokeWorld.library, 'interior');
gallery.id = 'gallery';
gallery.transitions.return = { zone: 'amberwind', menuTravel: true };
smokeWorld.transitions.gallery = { zone: gallery.id, menuTravel: true };
config.nodes[0].zones.push({ id: 'gallery', file: 'gallery.inkforge', publicExits: ['return'] });
config.nodes[0].zones.find(z => z.id === 'amberwind')!.publicExits!.push('gallery');
await Bun.write(join(worlds, 'gallery.inkforge'), encode(gallery));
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
    {
      id: 'clothing',
      mesh: 'engine://models/characters/Clothing/Modular_Parts/Male_Peasant_Body.gltf',
    },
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
// Only the disposable realm has this lethal signal. Both packaged clients
// must observe its result before the player can continue the travel checks.
const signal = smokeWorld.entities.find(e => e.name === 'West signal')!;
smokeWorld.scripts['death_probe.lua'] = {
  kind: 'behaviour',
  audience: 'server',
  defaults: {},
  source: `
    local Vitals = require("core.Vitals")
    return { OnReady = function(self)
      self.entity:Connect("interacted", function(actor)
        Vitals.Damage(actor, 100000, { source = "signal" })
      end)
    end }
  `,
};
signal.scripts.push({ script: 'death_probe.lua', props: {} });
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

// Seed real gateway-managed content and authored environment revisions using
// the actual repository, then let the packaged gateway/server processes load
// them from persistent storage.
const inputBytes = async (path: string) => {
  const raw = new Uint8Array(await Bun.file(path).arrayBuffer());
  const out = new Uint8Array(raw.byteLength);
  out.set(raw);
  return out as Uint8Array<ArrayBuffer>;
};
const bootstrapRealm = new Realm(config, {
  dataDir: settings.paths.data,
  worldsDir: settings.paths.worlds,
  assetsDir: settings.paths.assets,
  contentDir: settings.paths.content,
  settings: settings.gateway,
  content: settings.content,
  logger: createLogger('error', { silent: true }),
});
try {
  const modelDir = resolve(import.meta.dir, '../public/content/models/characters/SuperheroBase');
  const textureNames = [
    'T_Hair_1_Normal.png',
    'T_Hair_1_BaseColor.png',
    'T_Eye_Normal.png',
    'T_Eye_Brown.png',
    'T_Superhero_Male_Normal.png',
    'T_Superhero_Male_Dark.png',
    'T_Superhero_Male_Roughness.png',
  ];
  const textureV1: ReturnType<typeof reference>[] = [];
  const textureV2: ReturnType<typeof reference>[] = [];
  for (const [index, name] of textureNames.entries()) {
    const first = await bootstrapRealm.content.importLegacyResource({
      sourceKey: `packaged-texture:${name}:r1`,
      id: `demo:models/${name}`,
      kind: 'texture',
      audience: 'client',
      bytes: await inputBytes(join(modelDir, name)),
      dependencies: [],
      visibility: 'public',
    });
    textureV1.push(reference(first.descriptor));
    const second = await bootstrapRealm.content.importLegacyResource({
      sourceKey: `packaged-texture:${name}:r2`,
      id: `demo:models/${name}`,
      kind: 'texture',
      audience: 'client',
      bytes: await inputBytes(join(modelDir, 'T_Superhero_Female_Light_BaseColor.png')),
      dependencies: [],
      visibility: 'public',
    });
    textureV2.push(reference(second.descriptor));
  }
  const bin = await bootstrapRealm.content.importLegacyResource({
    sourceKey: 'packaged-model:bin',
    id: 'demo:models/Superhero_Male_FullBody.bin',
    kind: 'binary',
    audience: 'client',
    bytes: await inputBytes(join(modelDir, 'Superhero_Male_FullBody.bin')),
    dependencies: [],
    visibility: 'public',
  });
  const gltfBytes = await inputBytes(join(modelDir, 'Superhero_Male_FullBody.gltf'));
  const modelV1 = await bootstrapRealm.content.importLegacyResource({
    sourceKey: 'packaged-model:r1',
    id: 'demo:models/hero.gltf',
    kind: 'model',
    audience: 'client',
    bytes: gltfBytes,
    dependencies: [reference(bin.descriptor), ...textureV1],
    visibility: 'public',
  });
  const modelV2 = await bootstrapRealm.content.importLegacyResource({
    sourceKey: 'packaged-model:r2',
    id: 'demo:models/hero.gltf',
    kind: 'model',
    audience: 'client',
    bytes: gltfBytes,
    dependencies: [reference(bin.descriptor), ...textureV2],
    visibility: 'public',
  });
  const directModel = await bootstrapRealm.content.importLegacyResource({
    sourceKey: 'packaged-model:direct',
    id: 'demo:models/direct.gltf',
    kind: 'model',
    audience: 'client',
    bytes: gltfBytes,
    dependencies: [reference(bin.descriptor), ...textureV1],
    visibility: 'public',
  });
  const prefabData = (name: string, slug: string, model: ReturnType<typeof reference>) => ({
    name,
    nodes: [
      {
        id: `${slug}-root`,
        name,
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        mesh: model.id,
        scripts: [],
        wires: [],
      },
    ],
  });
  const makePrefab = async (
    name: string,
    slug: string,
    model: ReturnType<typeof reference>,
    visibility: 'public' | 'private',
  ) => {
    const prefab = prefabData(name, slug, model);
    const imported = await bootstrapRealm.content.importLegacyResource({
      sourceKey: `packaged-prefab:${slug}:${model.revision}`,
      id: `demo:prefabs/${slug}`,
      kind: 'prefab',
      audience: 'client',
      bytes: new TextEncoder().encode(JSON.stringify(prefab)) as Uint8Array<ArrayBuffer>,
      dependencies: [model],
      visibility,
    });
    return { descriptor: imported.descriptor, prefab };
  };
  const statueV1 = await makePrefab('Gateway Statue V1', 'statue-v1', reference(modelV1.descriptor), 'public');
  const statueV2 = await makePrefab('Gateway Statue V2', 'statue-v1', reference(modelV2.descriptor), 'public');
  const privateStatue = await makePrefab(
    'Gateway Private Statue',
    'private-statue',
    reference(modelV1.descriptor),
    'private',
  );
  const spawnedStatue = await makePrefab(
    'Gateway Spawned Statue',
    'spawned-statue',
    reference(modelV1.descriptor),
    'public',
  );
  const privateServerScript = await bootstrapRealm.content.importLegacyResource({
    sourceKey: 'packaged-private-server-script',
    id: 'demo:scripts/private-server.lua',
    kind: 'script',
    audience: 'server',
    bytes: new TextEncoder().encode('return { private = true }\n') as Uint8Array<ArrayBuffer>,
    dependencies: [],
    visibility: 'private',
  });

  const place = (prefab: typeof statueV1.prefab, prefabId: string, x: number, z: number) => {
    const y = smokeWorld.terrain.sample(x, z)?.y ?? start.y;
    const pin = prefab === statueV1.prefab ? statueV1.descriptor :
      prefab === statueV2.prefab ? statueV2.descriptor : privateStatue.descriptor;
    return instantiate(prefab, { x, y, z, yaw: 0 }, prefabId, reference(pin));
  };
  smokeWorld.resourceRefs = [
    reference(statueV1.descriptor),
    reference(statueV2.descriptor),
    reference(privateStatue.descriptor),
    reference(spawnedStatue.descriptor),
    reference(directModel.descriptor),
    reference(privateServerScript.descriptor),
  ];
  smokeWorld.entities.push(
    ...place(statueV1.prefab, statueV1.descriptor.id, start.x + 3, start.z + 2),
    ...place(statueV2.prefab, statueV2.descriptor.id, start.x + 5, start.z + 2),
    ...place(privateStatue.prefab, privateStatue.descriptor.id, start.x + 3, start.z + 4),
  );
  const directX = start.x + 5;
  const directZ = start.z + 4;
  smokeWorld.entities.push(
    entity('Gateway Direct Model', {
      x: directX,
      y: smokeWorld.terrain.sample(directX, directZ)?.y ?? start.y,
      z: directZ,
    }, directModel.descriptor.id),
  );
  const spawnedX = start.x - 6;
  const spawnedZ = start.z - 12;
  const spawnedY = smokeWorld.terrain.sample(spawnedX, spawnedZ)?.y ?? start.y;
  smokeWorld.scripts['gateway_spawner.lua'] = {
    kind: 'main',
    audience: 'server',
    defaults: {},
    source: `
      local M = {}
      function M:OnWorldReady()
        Clock.after(1.2, function()
          World.SpawnPrefab('demo:prefabs/spawned-statue', {
            x = ${spawnedX},
            y = ${spawnedY},
            z = ${spawnedZ},
            yaw = 0,
          })
        end)
      end
      return M
    `,
  };
  await Bun.write(join(worlds, 'amberwind.inkforge'), encode(smokeWorld));

  const harborWorld = await decode(Bun.file(join(worlds, 'harbor.inkforge')));
  const harborStart = harborWorld.spawns.start;
  harborWorld.resourceRefs = [reference(statueV1.descriptor)];
  const harborX = harborStart.x + 2;
  const harborZ = harborStart.z + 2;
  harborWorld.entities.push(
    ...instantiate(
      statueV1.prefab,
      { x: harborX, y: harborWorld.terrain.sample(harborX, harborZ)?.y ?? harborStart.y, z: harborZ },
      statueV1.descriptor.id,
    ),
  );
  await Bun.write(join(worlds, 'harbor.inkforge'), encode(harborWorld));

  await bootstrapRealm.initialize();
} finally {
  bootstrapRealm.close();
}
await Bun.write(settingsPath, stringifyServerSettings(settings));
// Seed the previous file-and-registry format after bootstrap so the packaged gateway performs migration.
const legacyId = 'pd_' + crypto.randomUUID();
const legacy = makeDimension('Legacy garden', smokeWorld.library, 'exterior', 64);
legacy.id = legacyId;
legacy.transitions = { return: { zone: config.start, spawn: 'start' } };
legacy.entities.push(entity('Retained marker', {x:12, y:3, z:10}));
await Bun.write(join(settings.paths.data, 'pocket-dimensions', legacyId, 'world.inkforge'), encode(legacy));
const db = new Database(join(settings.paths.data, config.database));
if (!process.argv.includes('--m5-only')) db.run('INSERT INTO pockets VALUES (?,?,?,?,?,?)', [config.realm, legacyId, legacy.name, 'space_author', 'garden',
  JSON.stringify({appearance_player:['visit'],appearance_observer:['visit']})]);
db.close();
const remoteKey = crypto.randomUUID();
const remoteDir = join(temp, 'independent-east');
const east = config.nodes.find(node => node.id === 'east')!;
{
  east.remoteKeyEnv = 'INK_M5_EAST_KEY';
  await mkdir(remoteDir, { recursive: true });
  const nodeSettings = structuredClone(DEFAULT_SERVER_SETTINGS);
  nodeSettings.paths.runtime = join(remoteDir, 'runtime');
  await cp(settings.paths.runtime, nodeSettings.paths.runtime, { recursive: true });
  await Bun.write(join(remoteDir, 'server.yaml'), stringifyServerSettings(nodeSettings));
  await Bun.write(join(remoteDir, 'node.json'), JSON.stringify(east));
}
await Bun.write(join(temp, 'realm.json'), JSON.stringify(config, null, 2));

const launchGateway = () => Bun.spawn([join(server, 'gateway.exe'), '--settings', settingsPath], {
  cwd: temp,
  stdin: 'pipe',
  stdout: 'inherit',
  stderr: 'inherit',
  env: { ...process.env, INK_PARENT_PIPE: '1', INK_M5_EAST_KEY: remoteKey },
});

let gateway = launchGateway();
let remote: Bun.Subprocess | undefined;
async function startIndependentServer() {
  if (remote) await remote.exited;
  remote = Bun.spawn([join(server, 'server.exe')], {
    cwd: remoteDir,
    env: { ...process.env, INK_GATEWAY: 'http://127.0.0.1:7310', INK_KEY: remoteKey },
    stdout: 'inherit', stderr: 'inherit',
  });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && remote.exitCode === null) {
    if (await fetch(east.endpoint + '/health').catch(() => undefined)) return;
    await Bun.sleep(200);
  }
  throw Error('Independent server failed to start');
}
const verifyPassword = 'verify-' + crypto.randomUUID();
const collabAccount = 'studio_collab';
const appearanceAccount = 'appearance_player';
const observer = 'appearance_observer';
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
      INKFORGE_VERIFY_COLLAB_ACCOUNT: collabAccount,
      INKFORGE_VERIFY_COLLAB_PASSWORD: verifyPassword,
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
    !result.deathPose ||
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
    result.gatewayModels?.statueV1?.state !== 'ready' ||
    result.gatewayModels?.statueV2?.state !== 'ready' ||
    result.gatewayModels?.privateStatue?.state !== 'ready' ||
    result.gatewayModels?.directModel?.state !== 'ready' ||
    result.gatewayModels?.spawnedStatue?.state !== 'ready' ||
    result.gatewayModels?.statueV1?.key === result.gatewayModels?.statueV2?.key ||
    (result.gatewayModels?.statueV1?.textures ?? 0) < 1 ||
    (result.gatewayModels?.statueV2?.textures ?? 0) < 1 ||
    !result.harborGatewayStatue?.key ||
    result.harborGatewayStatue.key !== result.gatewayModels?.statueV1?.key ||
    result.resumed !== 'harbor' ||
    result.local !== 'amberwind' ||
    (studio &&
      (!result.gatewayModal?.signedIn ||
        !result.gatewayModal?.publicPrefabDiscovered ||
        !result.gatewayModal?.privatePrefabHidden ||
        !result.gatewayModal?.previewReady ||
        !result.gatewayModal?.signedOut ||
        !result.gatewayContent?.published ||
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
async function verifyM4Studio(pocket = false) {
  const cwd = resolve(import.meta.dir, '../build', 'Studio x64');
  const child = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
    cwd,
    stdout: 'pipe',
    stderr: 'inherit',
    env: {
      ...process.env,
      INKFORGE_VERIFY: '1',
      INKFORGE_VERIFY_DIR: join(temp, pocket ? 'verify-m6-studio' : 'verify-m4-studio'),
      INKFORGE_TEST_REALM: config.realm,
      INKFORGE_VERIFY_M4_STUDIO: '1',
      INKFORGE_VERIFY_ACCOUNT: pocket ? 'space_author' : accounts.studio.authorized,
      INKFORGE_VERIFY_PASSWORD: verifyPassword,
      INKFORGE_VERIFY_PLAIN_ACCOUNT: accounts.studio.ordinary,
      INKFORGE_VERIFY_PLAIN_PASSWORD: verifyPassword,
      INKFORGE_VERIFY_COLLAB_ACCOUNT: collabAccount,
      INKFORGE_VERIFY_COLLAB_PASSWORD: verifyPassword,
    },
  });
  const output = await new Response(child.stdout).text();
  const read = (tag: string) => {
    const line = output.split('\n').find((entry) => entry.startsWith(tag + ' '));
    return line && JSON.parse(line.slice(tag.length + 1));
  };
  const ready = read('INKFORGE_READY');
  const result = read('INKFORGE_MULTIPLAYER');
  console.log('M4 Studio', JSON.stringify(ready), JSON.stringify(result));
  if (pocket) {
    if ((await child.exited) || !result?.m6Studio) throw Error('M6 Studio failed: ' + result?.error);
    return;
  }
  const m4 = result?.m4Studio;
  if (
    (await child.exited) !== 0 ||
    !ready?.editor ||
    !m4?.imported ||
    !m4?.materialPublished ||
    !m4?.prefabPublished ||
    !m4?.scriptPublished ||
    !m4?.shared ||
    !m4?.duplicatedIndependently ||
    !m4?.harborSaved ||
    !m4?.millSaved ||
    !m4?.revisionUpdated ||
    !m4?.unauthorizedDenied
  ) {
    throw Error('M4 Studio failed: ' + (result?.error ?? JSON.stringify(result ?? null)));
  }
}
async function verifyM4Join() {
  const cwd = resolve(import.meta.dir, '../build', 'Windows x64');
  const child = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
    cwd,
    stdout: 'pipe',
    stderr: 'inherit',
    env: {
      ...process.env,
      INKFORGE_VERIFY: '1',
      INKFORGE_VERIFY_DIR: join(temp, 'verify-m4-player'),
      INKFORGE_TEST_REALM: config.realm,
      INKFORGE_VERIFY_M4_JOIN: '1',
      INKFORGE_VERIFY_ACCOUNT: accounts.player.authorized,
      INKFORGE_VERIFY_PASSWORD: verifyPassword,
      INKFORGE_VERIFY_PLAIN_ACCOUNT: accounts.player.ordinary,
      INKFORGE_VERIFY_PLAIN_PASSWORD: verifyPassword,
    },
  });
  const output = await new Response(child.stdout).text();
  const read = (tag: string) => {
    const line = output.split('\n').find((entry) => entry.startsWith(tag + ' '));
    return line && JSON.parse(line.slice(tag.length + 1));
  };
  const ready = read('INKFORGE_READY');
  const result = read('INKFORGE_MULTIPLAYER');
  console.log('M4 Player', JSON.stringify(ready), JSON.stringify(result));
  if (
    (await child.exited) !== 0 ||
    !ready ||
    !result?.m4Join?.harbor?.rendered ||
    !result?.m4Join?.harbor?.overrideOverridden ||
    !result?.m4Join?.harbor?.scriptAttached ||
    !result?.m4Join?.harbor?.scriptLoaded ||
    !result?.m4Join?.mill?.rendered ||
    !result?.m4Join?.mill?.updatedRevision
  ) {
    throw Error('M4 Player failed: ' + (result?.error ?? JSON.stringify(result ?? null)));
  }
}
async function verifyM5() {
  const api = 'http://127.0.0.1:7310';
  const login = await fetch(api + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: appearanceAccount, password: verifyPassword }),
  });
  if (!login.ok) throw Error('M5 appearance account login failed');
  const auth = (await login.json()) as { session: string };
  const authHeaders = {
    Authorization: 'Bearer ' + auth.session,
    'Content-Type': 'application/json',
  };
  let detail:
    | {
        id: string;
        publishedRevision?: string;
        revisions: Array<{ revision: string; sha256: string; state: string }>;
      }
    | undefined;
  for (const modelId of ['demo:models/hero.gltf']) {
    const response = await fetch(api + '/content/resources/' + encodeURIComponent(modelId), {
      headers: authHeaders,
    });
    if (response.ok) {
      detail = await response.json();
      break;
    }
  }
  if (!detail) {
    const listed = await fetch(api + '/content?kind=model&limit=100', {
      headers: authHeaders,
    });
    if (!listed.ok) throw Error('M5 model discovery failed');
    const data = (await listed.json()) as {
      resources: Array<{ id: string; publishedRevision?: string }>;
    };
    const candidate = data.resources.find((entry) => entry.publishedRevision);
    if (!candidate) throw Error('M5 has no published gateway model');
    const response = await fetch(api + '/content/resources/' + encodeURIComponent(candidate.id), {
      headers: authHeaders,
    });
    if (!response.ok) throw Error('M5 model detail failed');
    detail = await response.json();
  }
  const model = detail!;
  const revision = model.revisions.find(
    (entry) => entry.revision === model.publishedRevision && entry.state === 'published',
  );
  if (!revision) throw Error('M5 model has no published revision');
  const modelDir = resolve(import.meta.dir, '../public/content/models/characters/SuperheroBase');
  const hairDocument = await Bun.file(join(modelDir, 'Hair_Buzzed.gltf')).json();
  hairDocument.buffers[0].uri =
    'data:application/octet-stream;base64,' +
    Buffer.from(await inputBytes(join(modelDir, 'Hair_Buzzed.bin'))).toString('base64');
  // This private part has a separate tint per actor and no external image dependencies.
  delete hairDocument.images;
  delete hairDocument.textures;
  hairDocument.materials = hairDocument.materials.map(() => ({
    pbrMetallicRoughness: { metallicFactor: 0 },
  }));
  const hairBytes = new TextEncoder().encode(JSON.stringify(hairDocument));
  const hairSha = Buffer.from(await crypto.subtle.digest('SHA-256', hairBytes)).toString('hex');
  const uploadedHair = await fetch(api + '/content/blobs', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/octet-stream',
      'X-Inkforge-Sha256': hairSha,
    },
    body: hairBytes,
  });
  if (!uploadedHair.ok) throw Error(await uploadedHair.text());
  const createdHair = await fetch(api + '/content/resources', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      path: 'models/private-hair.gltf',
      kind: 'model',
      audience: 'client',
      visibility: 'private',
      sha256: hairSha,
      dependencies: [],
      publish: true,
    }),
  });
  if (!createdHair.ok) throw Error(await createdHair.text());
  const hair = (await createdHair.json()) as typeof model;
  const hairRevision = hair.revisions.find((r) => r.revision === hair.publishedRevision)!;
  const assign = async (name: string, revision: typeof hairRevision, color: string) => {
    const representationBytes = new TextEncoder().encode(
      JSON.stringify({
        base: model.id,
        parts: [{ mesh: hair.id, color, roughness: name === observer ? 0.2 : 0.6 }],
      }),
    );
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', representationBytes)).toString(
      'hex',
    );
    const uploaded = await fetch(api + '/content/blobs', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + auth.session,
        'Content-Type': 'application/octet-stream',
        'X-Inkforge-Sha256': digest,
      },
      body: representationBytes,
    });
    if (!uploaded.ok) {
      throw Error('M5 representation upload failed: ' + (await uploaded.text()));
    }
    const committed = await fetch(api + '/content/resources', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        path: name === observer ? 'appearances/observer.json' : 'appearances/hero.json',
        kind: 'representation',
        audience: 'client',
        visibility: 'private',
        sha256: digest,
        dependencies: [
          { id: model.id, revision: revision.revision, sha256: revision.sha256 },
          { id: hair.id, revision: hairRevision.revision, sha256: hairRevision.sha256 },
        ],
        publish: true,
      }),
    });
    if (!committed.ok) {
      throw Error('M5 representation commit failed: ' + (await committed.text()));
    }
    const representation = (await committed.json()) as {
      id: string;
      publishedRevision?: string;
    };
    const assigned = await fetch(api + '/admin/accounts/' + name + '/appearance', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        representationId: representation.id,
        revision: representation.publishedRevision,
      }),
    });
    if (!assigned.ok) {
      throw Error('M5 appearance assignment failed: ' + (await assigned.text()));
    }
  };
  const earlier = model.revisions.find(
    (r) => r.state === 'published' && r.revision !== revision.revision,
  );
  if (!earlier) throw Error('Missing previous model revision');
  await assign(appearanceAccount, revision, '#663322');
  await assign(observer, earlier, '#228844');
  // Coordinate observations across separately scheduled WebViews without assuming frame timing.
  const reached = new Set<string>();
  const barrier = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const key = new URL(req.url).pathname;
      if (req.method === 'POST') reached.add(key);
      return new Response(reached.has(key) ? '1' : '0', {
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    },
  });
  const run = async (name: string, restart = false) => {
    const cwd = resolve(import.meta.dir, '../build', 'Windows x64');
    const child = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
      cwd,
      stdout: 'pipe',
      stderr: 'inherit',
      env: {
        ...process.env,
        INKFORGE_VERIFY: '1',
        INKFORGE_VERIFY_DIR: join(temp, 'verify-m5-' + name),
        INKFORGE_TEST_REALM: config.realm,
        INKFORGE_VERIFY_M5: '1',
        INKFORGE_VERIFY_M5_PORT: String(barrier.port),
        INKFORGE_VERIFY_ACCOUNT: name,
        INKFORGE_VERIFY_PASSWORD: verifyPassword,
      },
    });
    const output = await new Response(child.stdout).text();
    const read = (tag: string) => {
      const line = output.split('\n').find((entry) => entry.startsWith(tag + ' '));
      return line && JSON.parse(line.slice(tag.length + 1));
    };
    const ready = read('INKFORGE_READY');
    const result = read('INKFORGE_MULTIPLAYER');
    console.log('M5 Player', name, JSON.stringify(result));
    if (name === observer || restart) {
      if ((await child.exited) || !(restart ? result?.restarted : result?.observed))
        throw Error('M5 verification failed ' + JSON.stringify(result));
      return result;
    }
    if (
      (await child.exited) !== 0 ||
      !ready ||
      !result?.m5Join?.initial?.hydratedGatewayModel ||
      !result?.m5Join?.initial?.rendered ||
      !result?.m5Join?.mill?.sameRepresentation ||
      !result?.m5Join?.mill?.rendered
    ) {
      throw Error('M5 Player failed: ' + (result?.error ?? JSON.stringify(result ?? null)));
    }
    return result;
  };
  const first = run(appearanceAccount);
  await Bun.sleep(3500);
  const results = await Promise.allSettled([first, run(observer)]);
  barrier.stop(true);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  gateway.stdin.end();
  await gateway.exited;
  gateway = launchGateway();
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const health = await fetch(api + '/health').catch(() => undefined);
    if (health && (await health.json()).realm === config.realm) break;
    await Bun.sleep(200);
  }
  await startIndependentServer();
  await Bun.sleep(2000);
  const resumed = await run(appearanceAccount, true);
  if (resumed.key !== (await first).m5Join.initial.key) throw Error('Restart changed model identity');
}
try {
  const deadline = Date.now() + 15000;
  for (;;) {
    if (gateway.exitCode !== null || Date.now() > deadline)
      throw Error('Could not start disposable realm. Free ports 7310–7312 first.');
    const response = await fetch('http://127.0.0.1:7310/health', {
      signal: AbortSignal.timeout(1000),
    }).catch(() => undefined);
    if (response && (await response.json()).realm === config.realm) break;
    await Bun.sleep(100);
  }
  await startIndependentServer();
  for (const account of [
    ...Object.values(accounts).flatMap((names) => [names.authorized, names.ordinary]),
    collabAccount,
    'space_author',
    appearanceAccount,
    observer,
  ]) {
    const registered = await fetch('http://127.0.0.1:7310/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: account, password: verifyPassword }),
    });
    if (!registered.ok) throw Error(`Could not provision packaged verification account ${account}`);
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
  const collabGrant = join(temp, `grant-${collabAccount}.json`);
  await Bun.write(
    collabGrant,
    JSON.stringify({
      op: 'override',
      account: collabAccount,
      permissions: {
        'editor.access': true,
        'content.create': true,
        'content.edit': true,
        'content.publish': true,
        'world.list': true,
        'world.read': true,
        'world.maintenance': true,
        'world.edit': true,
        'world.resources': true,
        'world.scripts': true,
        'world.save': true,
        'world.publish': true,
      },
    }),
  );
  {
    const cli = Bun.spawn(
      [join(server, 'gateway.exe'), '--settings', settingsPath, 'access', 'apply', collabGrant],
      { cwd: temp, stdout: 'pipe', stderr: 'inherit' },
    );
    const cliOutput = await new Response(cli.stdout).text();
    if ((await cli.exited) !== 0) {
      throw Error(`Could not grant collaborator permissions: ${cliOutput}`);
    }
  }
  const appearanceGrant = join(temp, `grant-${appearanceAccount}.json`);
  await Bun.write(
    appearanceGrant,
    JSON.stringify({
      op: 'override',
      account: appearanceAccount,
      permissions: {
        'content.create': true,
        'content.edit': true,
        'content.publish': true,
        'character.appearance.assign': true,
        'admin.accounts.edit': true,
        'admin.accounts.read': true,
        'gm.teleport': true,
      },
    }),
  );
  {
    const cli = Bun.spawn(
      [join(server, 'gateway.exe'), '--settings', settingsPath, 'access', 'apply', appearanceGrant],
      { cwd: temp, stdout: 'pipe', stderr: 'inherit' },
    );
    const cliOutput = await new Response(cli.stdout).text();
    if ((await cli.exited) !== 0) {
      throw Error(`Could not grant appearance permissions: ${cliOutput}`);
    }
  }
  const spaceGrant = join(temp, 'space-grant.json');
  await Bun.write(
    spaceGrant,
    JSON.stringify({
      op: 'override',
      account: 'space_author',
      permissions: {
        'editor.access': true,
        'content.passive.create': true,
        'content.passive.publish': true,
        'space.create.garden': true,
      },
    }),
  );
  const apply = Bun.spawn(
    [join(server, 'gateway.exe'), '--settings', settingsPath, 'access', 'apply', spaceGrant],
    { cwd: temp, stdout: 'ignore', stderr: 'inherit' },
  );
  if (await apply.exited) throw Error('Pocket permissions failed');
  if (!process.argv.includes('--m5-only') && !process.argv.includes('--m6-only')) {
    const playerResult = client(false);
    // Let the server run the runtime spawner before Studio joins, exercising the
    // late-join snapshot path for the runtime-spawned assembled NPC as well.
    await Bun.sleep(2500);
    const results = await Promise.allSettled([playerResult, client(true)]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    await verifyM4Studio();
    await verifyM4Join();
  }
  if (!process.argv.includes('--m5-only')) await verifyM4Studio(true);
  if (!process.argv.includes('--studio-only')) await verifyM5();
} finally {
  gateway.stdin.end();
  await gateway.exited;
  if (remote) await remote.exited;
  if (resolve(temp).startsWith(prefix)) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
