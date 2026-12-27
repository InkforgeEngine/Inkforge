import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decode, encode } from '../../src/engine/world';
import { entity } from '../../src/engine/scene';
import { sha256 } from '../../src/resources/catalog';
import type { Deployment, ZoneConfig } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';
import type { EnvironmentManifest } from '../packages/shared/content';

const base = resolve(import.meta.dir, '..');
const repo = resolve(import.meta.dir, '../..');

async function until(condition: () => unknown | Promise<unknown>, label: string, timeoutMs = 20000) {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > timeoutMs) throw Error('Timeout: ' + label);
    await Bun.sleep(25);
  }
}

async function treeFiles(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(full);
    }
  }
  await walk(root);
  return out;
}

const cleanup: Array<() => Promise<void> | void> = [];
const processes: Bun.Subprocess[] = [];
afterEach(async () => {
  for (const child of processes) {
    try {
      if (child.exitCode === null) child.kill();
      await child.exited;
    } catch {
      // Already exited.
    }
  }
  processes.length = 0;
  while (cleanup.length) await cleanup.pop()!();
});

test('independent gateway and game servers consume migrated authored environments and shared exact resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-gateway-worlds-'));
  cleanup.push(() =>
    rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  );
  const build = join(dir, 'install');
  const compiler = Bun.spawn([process.execPath, join(base, 'build.ts'), 'windows'], {
    cwd: base,
    env: { ...process.env, INK_OUTPUT_DIR: build },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  expect(await compiler.exited).toBe(0);

  const realmDir = join(dir, 'gateway');
  const worldsDir = join(realmDir, 'worlds');
  const assetsDir = join(realmDir, 'assets');
  const dataDir = join(realmDir, 'data');
  await Promise.all([worldsDir, assetsDir, dataDir].map((p) => mkdir(p, { recursive: true })));
  await cp(join(build, 'assets/vale'), join(assetsDir, 'vale'), { recursive: true });

  // Build a real shared content pack: actual skeletal glTF + buffers/textures and a reusable prefab.
  const modelSource = join(repo, 'public/content/models/characters/SuperheroBase');
  const sharedPack = join(assetsDir, 'shared');
  await mkdir(join(sharedPack, 'files'), { recursive: true });
  const textureNames = [
    'T_Hair_1_Normal.png',
    'T_Hair_1_BaseColor.png',
    'T_Eye_Normal.png',
    'T_Eye_Brown.png',
    'T_Superhero_Male_Normal.png',
    'T_Superhero_Male_Dark.png',
    'T_Superhero_Male_Roughness.png',
  ];
  for (const name of [...textureNames, 'Superhero_Male_FullBody.bin', 'Superhero_Male_FullBody.gltf']) {
    await writeFile(join(sharedPack, 'files', name), await readFile(join(modelSource, name)));
  }
  const modelResource = 'test:models/Superhero_Male_FullBody.gltf';
  const prefabResource = 'test:prefabs/statue';
  const modelDeps = [
    { id: 'test:models/Superhero_Male_FullBody.bin', revision: '1' },
    ...textureNames.map((name) => ({ id: `test:models/${name}`, revision: '1' })),
  ];
  await writeFile(
    join(sharedPack, 'files', 'statue.prefab.yaml'),
    [
      'name: Shared Statue',
      'nodes:',
      '  - id: statue-root',
      '    name: Shared Statue',
      '    enabled: true',
      '    transform: {x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1}',
      `    mesh: ${modelResource}`,
      '    scripts: []',
      '    wires: []',
      '',
    ].join('\n'),
  );
  const packLines = [
    'format: 1',
    'id: test:shared-pack',
    'revision: "1"',
    'resources:',
  ];
  for (const name of textureNames)
    packLines.push(
      `  - id: test:models/${name}`,
      '    kind: texture',
      '    audience: client',
      '    revision: "1"',
      `    file: files/${name}`,
      '    dependencies: []',
    );
  packLines.push(
    '  - id: test:models/Superhero_Male_FullBody.bin',
    '    kind: binary',
    '    audience: client',
    '    revision: "1"',
    '    file: files/Superhero_Male_FullBody.bin',
    '    dependencies: []',
    `  - id: ${modelResource}`,
    '    kind: model',
    '    audience: client',
    '    revision: "1"',
    '    file: files/Superhero_Male_FullBody.gltf',
    '    dependencies:',
    ...modelDeps.map((dep) => `      - {id: ${dep.id}, revision: "${dep.revision}"}`),
    `  - id: ${prefabResource}`,
    '    kind: prefab',
    '    audience: client',
    '    revision: "1"',
    '    file: files/statue.prefab.yaml',
    '    dependencies:',
    `      - {id: ${modelResource}, revision: "1"}`,
    '',
  );
  await writeFile(join(sharedPack, 'pack.yaml'), packLines.join('\n'));

  const config: Deployment = await Bun.file(join(build, 'realm.json')).json();
  const gatewayPort = 21000 + Math.floor(Math.random() * 15000);
  const url = 'http://127.0.0.1:' + gatewayPort;
  const west = config.nodes[0];
  const east = config.nodes[1];
  west.id = 'west';
  west.host = '127.0.0.1';
  west.port = gatewayPort + 1;
  west.endpoint = 'http://127.0.0.1:' + west.port;
  delete west.pocketHost;
  east.id = 'east';
  east.host = '127.0.0.1';
  east.port = gatewayPort + 2;
  east.endpoint = 'http://127.0.0.1:' + east.port;
  delete east.pocketHost;
  delete east.spaces;
  east.remoteKeyEnv = 'TEST_REMOTE_KEY';
  const westZones: ZoneConfig[] = [
    { id: 'amberwind', file: 'amberwind.inkforge' },
    { id: 'mill', file: 'mill.inkforge' },
    { id: 'gallery', file: 'gallery.inkforge' },
  ];
  const eastZones: ZoneConfig[] = [
    { id: 'harbor', file: 'harbor.inkforge' },
    { id: 'gallery2', file: 'gallery2.inkforge' },
  ];
  west.zones = westZones;
  east.zones = eastZones;
  config.nodes = [west, east];
  config.port = gatewayPort;
  config.start = 'amberwind';
  delete config.pocketDimensions;

  for (const zone of westZones.slice(0, 2)) {
    await writeFile(
      join(worldsDir, zone.file),
      Buffer.from(await Bun.file(join(build, 'worlds', zone.file)).arrayBuffer()),
    );
  }
  await writeFile(
    join(worldsDir, 'harbor.inkforge'),
    Buffer.from(await Bun.file(join(build, 'worlds', 'harbor.inkforge')).arrayBuffer()),
  );
  for (const id of ['gallery', 'gallery2']) {
    const zone = await decode(Bun.file(join(build, 'worlds', 'amberwind.inkforge')));
    zone.id = id;
    zone.name = id === 'gallery' ? 'Gallery West' : 'Gallery East';
    zone.libraryRefs = [];
    zone.transitions = {};
    zone.resourceRefs = [{ id: prefabResource as `${string}:${string}`, revision: '1' }];
    zone.rpg = undefined;
    zone.ai = undefined;
    zone.scripts = {};
    zone.prefabs = {};
    zone.assets = {};
    zone.dialogue = undefined;
    zone.narrative = undefined;
    zone.encounters = undefined;
    zone.factions = undefined;
    zone.entities = [entity('start', zone.spawns.start), entity('Gallery marker', zone.spawns.start)];
    zone.entities[0].spawn = 'start';
    await writeFile(
      join(worldsDir, `${id}.inkforge`),
      Buffer.from(await (await encode(zone)).arrayBuffer()),
    );
  }
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.paths.runtime = join(build, 'runtime');
  const settingsPath = join(realmDir, 'server.yaml');
  await writeFile(settingsPath, stringifyServerSettings(settings));
  await writeFile(join(realmDir, 'realm.json'), JSON.stringify(config, null, 2));
  // Confirm migration has real source files to read and will preserve them.
  expect(existsSync(join(worldsDir, 'gallery.inkforge'))).toBe(true);
  expect(existsSync(join(assetsDir, 'shared', 'pack.yaml'))).toBe(true);

  const remoteKey = crypto.randomUUID();
  const gatewayExe = join(build, 'gateway.exe');
  const serverExe = join(build, 'server.exe');
  const spawnGateway = () => {
    const child = Bun.spawn([gatewayExe, '--settings', settingsPath], {
      cwd: realmDir,
      env: { ...process.env, INK_PARENT_PIPE: '1', TEST_REMOTE_KEY: remoteKey },
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    processes.push(child);
    return child;
  };
  const stopGateway = async (child: Bun.Subprocess) => {
    if (typeof child.stdin !== 'number') child.stdin?.end();
    await until(() => child.exitCode !== null, 'gateway shutdown', 20000);
  };
  const waitGatewayUp = () =>
    until(async () => {
      try {
        return Boolean(await fetch(url + '/health'));
      } catch {
        return false;
      }
    }, 'gateway listening', 30000);
  const waitReady = () =>
    until(async () => {
      try {
        return (await fetch(url + '/health')).ok;
      } catch {
        return false;
      }
    }, 'both servers ready', 30000);

  // Independent remote game server with its own working directory and no world/asset files.
  const remoteDir = join(dir, 'independent-server');
  await Promise.all(
    ['worlds', 'assets', 'data', 'runtime'].map((name) => mkdir(join(remoteDir, name), { recursive: true })),
  );
  await cp(join(build, 'runtime'), join(remoteDir, 'runtime'), { recursive: true });
  const remoteSettings = structuredClone(DEFAULT_SERVER_SETTINGS);
  remoteSettings.paths.runtime = 'runtime';
  remoteSettings.paths.worlds = 'worlds';
  remoteSettings.paths.assets = 'assets';
  remoteSettings.paths.data = 'data';
  remoteSettings.paths.content = 'data/content';
  await writeFile(join(remoteDir, 'server.yaml'), stringifyServerSettings(remoteSettings));
  await writeFile(join(remoteDir, 'node.json'), JSON.stringify(east, null, 2));
  const spawnRemote = () => {
    const child = Bun.spawn([serverExe], {
      cwd: remoteDir,
      env: { ...process.env, INK_GATEWAY: url, INK_KEY: remoteKey },
      stdout: 'inherit',
      stderr: 'inherit',
    });
    processes.push(child);
    return child;
  };
  const stopRemote = async (child: Bun.Subprocess) => {
    child.kill();
    await until(() => child.exitCode !== null, 'remote server shutdown', 15000);
  };
  expect(await treeFiles(join(remoteDir, 'worlds'))).toEqual([]);
  expect(await treeFiles(join(remoteDir, 'assets'))).toEqual([]);

  let gatewayProc = spawnGateway();
  let remoteProc: Bun.Subprocess | undefined;
  try {
    // First run migrates source files; gateway-managed west starts automatically.
    await waitGatewayUp();
    expect(existsSync(join(worldsDir, 'gallery.inkforge'))).toBe(true);
    expect(existsSync(join(assetsDir, 'shared', 'pack.yaml'))).toBe(true);
    remoteProc = spawnRemote();
    await waitReady();

    // Source files are preserved by migration; independent node never receives world/asset files.
    expect(await treeFiles(join(remoteDir, 'worlds'))).toEqual([]);
    expect(await treeFiles(join(remoteDir, 'assets'))).toEqual([]);
    const remoteCacheFiles = await treeFiles(join(remoteDir, 'data/content-cache'));
    expect(remoteCacheFiles.length).toBeGreaterThan(0);
    const remoteCacheBytes = (
      await Promise.all(remoteCacheFiles.map((file) => readFile(file)))
    ).reduce((sum, bytes) => sum + bytes.byteLength, 0);

    const nodeFetch = (path: string, key = remoteKey) =>
      fetch(url + path, { headers: { Authorization: 'Bearer ' + key } });

    // Registered node can only read assigned environments and exact manifest resources.
    expect((await nodeFetch('/node/worlds/amberwind/current')).status).toBe(403);
    expect((await nodeFetch('/node/worlds/gallery/current')).status).toBe(403);
    const unauthorizedSave = await fetch(url + '/node/worlds/gallery2/document', {
      method: 'PUT',
      headers: { Authorization: 'Bearer invalid-node-key', 'X-Inkforge-Author-Token': 'invalid' },
      body: new Uint8Array(64),
    });
    expect(unauthorizedSave.status).toBe(403);
    const harborRes = await nodeFetch('/node/worlds/harbor/current');
    expect(harborRes.status).toBe(200);
    const harbor = (await harborRes.json()) as { worldId: string; revision: string; manifest: EnvironmentManifest };
    expect(harbor.worldId).toBe('harbor');
    expect(harbor.manifest.server.some((d) => d.id === 'vale:shared/library' && d.audience === 'server')).toBe(true);
    expect(harbor.manifest.server.some((d) => d.id === 'vale:shared/library.client')).toBe(false);
    expect(harbor.manifest.client.some((d) => d.id === 'vale:shared/library.client')).toBe(true);
    expect(harbor.manifest.client.every((d) => d.audience === 'client')).toBe(true);
    expect(harbor.manifest.client.some((d) => d.id === 'vale:shared/library')).toBe(false);

    const gallery2Res = await nodeFetch('/node/worlds/gallery2/current');
    expect(gallery2Res.status).toBe(200);
    const gallery2 = (await gallery2Res.json()) as { revision: string; manifest: EnvironmentManifest };
    const sharedPrefab = gallery2.manifest.client.find((d) => d.id === prefabResource)!;
    const sharedModel = gallery2.manifest.client.find((d) => d.id === modelResource)!;
    expect(sharedPrefab).toBeDefined();
    expect(sharedModel).toBeDefined();
    expect(sharedModel.revision).toBe('1');
    expect(sharedPrefab.dependencies.some((d) => d.id === modelResource && d.revision === '1')).toBe(true);
    expect([...gallery2.manifest.client, ...gallery2.manifest.server].some((d) => d.id.startsWith('world:'))).toBe(false);

    // Raw server library is fetchable by the assigned node through its manifest; private content is not.
    const rawLibrary = harbor.manifest.server.find((d) => d.id === 'vale:shared/library')!;
    const rawLibraryFetch = await nodeFetch(
      `/node/worlds/harbor/resources/${encodeURIComponent(rawLibrary.id)}/blob?worldRevision=${encodeURIComponent(harbor.revision)}&revision=${encodeURIComponent(rawLibrary.revision)}`,
    );
    expect(rawLibraryFetch.status).toBe(200);
    expect(rawLibrary.size).toBeDefined();
    expect((await rawLibraryFetch.arrayBuffer()).byteLength).toBe(rawLibrary.size!);

    // Bootstrap an operator and publish a private server resource; unauthorized accounts/nodes cannot read it.
    const pw = 'LongSecurePassword123!';
    await fetch(url + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'operator', password: pw }),
    });
    const cli = Bun.spawn([gatewayExe, 'access', 'add', 'operator', 'admin'], {
      cwd: realmDir,
      stdout: 'ignore',
      stderr: 'inherit',
    });
    expect(await cli.exited).toBe(0);
    const login = async (name: string, password: string) => {
      const res = await fetch(url + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, password }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { session: string; account: string };
    };
    let operator = await login('operator', pw);
    await fetch(url + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'visitor', password: pw }),
    });
    const visitor = await login('visitor', pw);
    const privateSource = new TextEncoder().encode('return { secret = true }\n');
    const privateBlob = await fetch(url + '/content/blobs', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + operator.session,
        'X-Inkforge-Sha256': await sha256(new Blob([privateSource])),
      },
      body: privateSource,
    });
    expect(privateBlob.status).toBe(200);
    const privateCommit = await fetch(url + '/content/resources', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + operator.session,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        path: 'private/binding.lua',
        kind: 'script',
        audience: 'server',
        visibility: 'private',
        sha256: await sha256(new Blob([privateSource])),
        publish: true,
      }),
    });
    expect(privateCommit.status).toBe(200);
    const privateResource = (await privateCommit.json()) as { id: string; publishedRevision: string };
    expect(
      (
        await fetch(url + `/content/resources/${encodeURIComponent(privateResource.id)}/blob`, {
          headers: { Authorization: 'Bearer ' + visitor.session },
        })
      ).status,
    ).toBe(403);
    const builtIndex = JSON.parse(await readFile(join(build, 'content/index.json'), 'utf8')) as {
      catalog?: { revision?: unknown };
    };
    const engineRevision = typeof builtIndex.catalog?.revision === 'string' ? builtIndex.catalog.revision : '';
    expect(engineRevision).not.toBe('');
    const visitorCatalog = await fetch(
      url + '/content/catalog?engineRevision=' + encodeURIComponent(engineRevision),
      { headers: { Authorization: 'Bearer ' + visitor.session } },
    );
    expect(visitorCatalog.status).toBe(200);
    expect(JSON.stringify(await visitorCatalog.json())).not.toContain(privateResource.id);
    expect(
      (
        await nodeFetch(
          `/node/worlds/gallery2/resources/${encodeURIComponent(privateResource.id)}/blob?worldRevision=${encodeURIComponent(gallery2.revision)}&revision=${encodeURIComponent(privateResource.publishedRevision)}`,
        )
      ).status,
    ).toBe(403);

    // Publish a newer model revision; existing environment manifests keep resolving exact revision 1.
    const gltfRaw = await readFile(join(modelSource, 'Superhero_Male_FullBody.gltf'), 'utf8');
    const gltfV2 = JSON.parse(gltfRaw) as { asset?: { generator?: string } };
    gltfV2.asset = { ...(gltfV2.asset ?? {}), generator: 'inkforge-m2-independent-verification' };
    const modelV2Bytes = new TextEncoder().encode(JSON.stringify(gltfV2));
    const modelV2Sha = await sha256(new Blob([modelV2Bytes]));
    const modelV2Blob = await fetch(url + '/content/blobs', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + operator.session,
        'X-Inkforge-Sha256': modelV2Sha,
      },
      body: modelV2Bytes,
    });
    expect(modelV2Blob.status).toBe(200);
    const modelV2 = await fetch(url + '/content/resources', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + operator.session,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: modelResource,
        kind: 'model',
        audience: 'client',
        visibility: 'public',
        sha256: modelV2Sha,
        dependencies: sharedModel.dependencies,
        publish: true,
      }),
    });
    expect(modelV2.status).toBe(200);
    expect(((await modelV2.json()) as { publishedRevision: string }).publishedRevision).toBe('2');
    const gallery2After = (await (await nodeFetch('/node/worlds/gallery2/current')).json()) as {
      revision: string;
      manifest: EnvironmentManifest;
    };
    expect(gallery2After.revision).toBe(gallery2.revision);
    expect(gallery2After.manifest.client.find((d) => d.id === modelResource)?.revision).toBe('1');
    expect(
      gallery2After.manifest.client.some((d) => d.id === modelResource && d.revision === '2'),
    ).toBe(false);

    // Both servers fetched identical shared gateway resource blobs into independent local caches.
    const db = new Database(join(dataDir, 'accounts.sqlite'));
    const manifestOf = (worldId: string) => {
      const row = db
        .query<{ manifest: string }, [string]>(`SELECT manifest FROM world_revisions WHERE world_id=? ORDER BY sequence DESC LIMIT 1`)
        .get(worldId);
      return JSON.parse(row!.manifest) as EnvironmentManifest;
    };
    const gallery = manifestOf('gallery');
    const gallery2Db = manifestOf('gallery2');
    for (const id of [prefabResource, modelResource, 'test:models/T_Eye_Brown.png']) {
      const westDesc = gallery.client.find((d) => d.id === id)!;
      const eastDesc = gallery2Db.client.find((d) => d.id === id)!;
      expect(westDesc.sha256).toBe(eastDesc.sha256);
      expect(westDesc.revision).toBe(eastDesc.revision);
    }
    const prefabSha = sharedPrefab.sha256!;
    const modelSha = sharedModel.sha256!;
    expect(existsSync(join(dataDir, 'content-cache', prefabSha.slice(0, 2), prefabSha))).toBe(true);
    expect(existsSync(join(remoteDir, 'data/content-cache', prefabSha.slice(0, 2), prefabSha))).toBe(true);
    expect(existsSync(join(dataDir, 'content-cache', modelSha.slice(0, 2), modelSha))).toBe(true);
    expect(existsSync(join(remoteDir, 'data/content-cache', modelSha.slice(0, 2), modelSha))).toBe(true);
    const amber = manifestOf('amberwind');
    const harborDb = manifestOf('harbor');
    const westLibrary = amber.server.find((d) => d.id === 'vale:shared/library')!;
    const eastLibrary = harborDb.server.find((d) => d.id === 'vale:shared/library')!;
    expect(westLibrary.sha256).toBe(eastLibrary.sha256);
    expect(existsSync(join(dataDir, 'content-cache', westLibrary.sha256!.slice(0, 2), westLibrary.sha256!))).toBe(true);
    expect(
      existsSync(join(remoteDir, 'data/content-cache', eastLibrary.sha256!.slice(0, 2), eastLibrary.sha256!)),
    ).toBe(true);
    const revisionCountsBefore = db
      .query<{ world_id: string; n: number }, []>('SELECT world_id, COUNT(*) AS n FROM world_revisions GROUP BY world_id')
      .all()
      .sort((a, b) => a.world_id.localeCompare(b.world_id));
    const contentCountBefore =
      db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM content_resources').get()!.n;
    db.close();
    const manifestTransferBytes = JSON.stringify(gallery2After).length + JSON.stringify(gallery2).length;

    // Restart with unchanged source files present: migration must be idempotent.
    const stopNode = async () => {
      const res = await fetch(url + '/admin/servers/east/stop', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + operator.session,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'independent verification restart' }),
      });
      expect(res.status).toBe(200);
      await until(() => remoteProc!.exitCode !== null, 'remote server stopped', 15000);
      remoteProc = undefined;
    };
    const countRows = async () => {
      const checkDb = new Database(join(dataDir, 'accounts.sqlite'));
      const revisions = checkDb
        .query<{ world_id: string; n: number }, []>('SELECT world_id, COUNT(*) AS n FROM world_revisions GROUP BY world_id')
        .all()
        .sort((a, b) => a.world_id.localeCompare(b.world_id));
      const resources = checkDb
        .query<{ n: number }, []>('SELECT COUNT(*) AS n FROM content_resources')
        .get()!.n;
      checkDb.close();
      return { revisions, resources };
    };
    await stopNode();
    await stopGateway(gatewayProc);
    let restartStarted = performance.now();
    gatewayProc = spawnGateway();
    await waitGatewayUp();
    remoteProc = spawnRemote();
    await waitReady();
    const warmRestartMs = Math.round(performance.now() - restartStarted);
    const afterUnchanged = await countRows();
    expect(afterUnchanged.revisions).toEqual(revisionCountsBefore);
    expect(afterUnchanged.resources).toBe(contentCountBefore);
    operator = await login('operator', pw);

    // Restart with gateway source worlds/assets moved away to prove runtime no longer depends on them.
    await stopNode();
    await stopGateway(gatewayProc);
    await rename(worldsDir, worldsDir + '.migrated-source');
    await rename(assetsDir, assetsDir + '.migrated-source');
    restartStarted = performance.now();
    gatewayProc = spawnGateway();
    await waitGatewayUp();
    remoteProc = spawnRemote();
    await waitReady();
    const restartMs = Math.round(performance.now() - restartStarted);
    expect((await nodeFetch('/node/worlds/gallery2/current')).status).toBe(200);
    expect((await nodeFetch('/node/worlds/amberwind/current')).status).toBe(403);
    expect(await treeFiles(join(remoteDir, 'worlds'))).toEqual([]);
    expect(await treeFiles(join(remoteDir, 'assets'))).toEqual([]);
    const afterSourceRemoval = await countRows();
    const revisionCountsAfter = afterSourceRemoval.revisions;
    const contentCountAfter = afterSourceRemoval.resources;
    expect(afterSourceRemoval.revisions).toEqual(revisionCountsBefore);
    expect(afterSourceRemoval.resources).toBe(contentCountBefore);
    const persistedModel = (await (await nodeFetch('/node/worlds/gallery2/current')).json()) as {
      manifest: EnvironmentManifest;
    };
    expect(
      persistedModel.manifest.client.find((d) => d.id === modelResource)?.revision,
    ).toBe('1');
    console.log(
      JSON.stringify({
        m2_metrics: {
          restartReadyMs: restartMs,
          unchangedSourceRestartMs: warmRestartMs,
          manifestTransferBytes,
          harborServerResources: harbor.manifest.server.length,
          harborClientResources: harbor.manifest.client.length,
          sharedPrefabBytes: sharedPrefab.size,
          sharedModelBytes: sharedModel.size,
          remoteCacheFiles: remoteCacheFiles.length,
          remoteCacheBytes,
          contentResources: contentCountAfter,
        },
      }),
    );
  } finally {
    // Stop local processes even when assertions fail.
    try {
      if (remoteProc && remoteProc.exitCode === null) await stopRemote(remoteProc);
    } catch {
      // Already exited.
    }
    try {
      if (gatewayProc.exitCode === null) await stopGateway(gatewayProc);
    } catch {
      // Already exited.
    }
  }
}, 180000);
