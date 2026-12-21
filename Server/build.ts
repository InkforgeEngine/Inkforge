import { existsSync, readdirSync } from 'node:fs';
import { mkdir, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { decode, encode } from '../src/engine/world';
import { sha256 } from '../src/resources/catalog';
import { openDirectoryPack } from '../src/resources/directory';
import { parseLibrary } from '../src/engine/gameplay/library';
import type { Deployment } from './packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from './packages/shared/settings';

process.chdir(import.meta.dir);
const args = process.argv.slice(2);
const resetSample = args.includes('--reset-sample');
const target = args.find((a) => !a.startsWith('-')) ?? (process.platform === 'win32' ? 'windows' : 'linux');
if (!['windows', 'linux'].includes(target)) throw Error('Use windows or linux');

const output = resolve(process.env.INK_OUTPUT_DIR ?? 'build');
const runtimeDir = join(output, 'runtime');
const worldsDir = join(output, 'worlds');
const assetsDir = join(output, 'assets');
const dataDir = join(output, 'data');

await Promise.all([
  mkdir(output, { recursive: true }),
  mkdir(runtimeDir, { recursive: true }),
  mkdir(worldsDir, { recursive: true }),
  mkdir(assetsDir, { recursive: true }),
  mkdir(dataDir, { recursive: true }),
]);

// Always update runtime dependencies including bundled Lua stdlib modules.
async function copyTree(src: string, dst: string) {
  await mkdir(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name);
    const d = join(dst, entry.name);
    if (entry.isDirectory()) await copyTree(s, d);
    else await copyFile(s, d);
  }
}
await copyFile('../src/scripting/lua/engine/scene.lua', join(runtimeDir, 'scene.lua'));
await copyTree('../src/scripting/lua', join(runtimeDir, 'lua'));
await copyFile('../node_modules/wasmoon/dist/glue.wasm', join(runtimeDir, 'glue.wasm'));

// Seed shared starter content pack into assets/vale (preserve operator edits on rebuild).
const valeAssetDir = join(assetsDir, 'vale');
if (resetSample || !existsSync(join(valeAssetDir, 'pack.yaml'))) {
  if (existsSync('../public/packs/vale')) {
    await copyTree('../public/packs/vale', valeAssetDir);
    console.log('Seeded', valeAssetDir);
  }
} else {
  console.log('Preserved', valeAssetDir);
}

// Seed server.yaml once; preserve operator edits across rebuilds.
const settingsPath = join(output, 'server.yaml');
if (resetSample || !existsSync(settingsPath)) {
  await Bun.write(settingsPath, stringifyServerSettings(DEFAULT_SERVER_SETTINGS));
  console.log('Seeded', settingsPath);
} else {
  console.log('Preserved', settingsPath);
}

// Seed sample realm.json and worlds only when initializing or when --reset-sample is passed.
const realmPath = join(output, 'realm.json');
if (resetSample || !existsSync(realmPath)) {
  const realm: Deployment = await Bun.file('example/realm.json').json();
  const script = async (side: string) =>
    (await Bun.file('example/signal.' + side + '.lua').text()).replaceAll('\r\n', '\n');
  const client = await script('client'),
    server = await script('server');
  const sharedHashes: string[] = [await sha256(new Blob([server]))];
  if (existsSync(join(valeAssetDir, 'pack.yaml'))) {
    const valePack = await openDirectoryPack(valeAssetDir, { allowServer: true });
    const libEntry = valePack.catalog.resources.find((r) => r.kind === 'library');
    if (libEntry) {
      const lib = parseLibrary(await (await valePack.read(libEntry)).text());
      for (const s of Object.values(lib.scripts ?? {})) {
        if (s.audience !== 'client') {
          sharedHashes.push(await sha256(new Blob([s.source])));
        }
      }
    }
  }
  const uniqueApprovals = [...new Set(sharedHashes)];
  console.log('Client approval', await sha256(new Blob([client])));
  for (const node of realm.nodes)
    for (const config of node.zones) {
      const srcFile = config.id === 'mill' ? '../public/mill.inkforge' : '../public/starter.inkforge';
      const z = await decode(Bun.file(srcFile));
      z.id = config.id;
      z.name = (
        { amberwind: 'Amberwind Vale', mill: 'Old Mill', harbor: 'Harbor' } as Record<string, string>
      )[z.id];
      z.libraryRefs = ['vale:shared/library'];
      z.transitions = Object.fromEntries(
        ['amberwind', 'mill', 'harbor'].filter((id) => id !== z.id).map((zone) => [zone, { zone }]),
      );
      z.scripts = {
        signal: { audience: 'client', source: client, defaults: {} },
        authority: { audience: 'server', source: server, defaults: {} },
      };
      for (const e of z.entities) {
        if (e.name === 'West signal') {
          e.wires = [];
          e.scripts = [
            { script: 'signal', props: {} },
            { script: 'authority', props: {} },
          ];
        } else if (e.name === 'East signal') {
          e.wires = [];
          e.scripts = [];
        }
      }
      config.publicExits = Object.keys(z.transitions);
      config.channels = { 'world.events': ['inspect'] };
      config.approve = uniqueApprovals;
      const worldOut = join(worldsDir, config.file);
      if (resetSample || !existsSync(worldOut)) {
        await Bun.write(worldOut, encode(z));
        console.log('Seeded', worldOut);
      } else {
        console.log('Preserved', worldOut);
      }
    }
  await Bun.write(realmPath, JSON.stringify(realm, null, 2));
  console.log('Seeded', realmPath);
} else {
  console.log('Preserved', realmPath);
}

for (const name of ['gateway', 'server']) {
  const outfile = join(output, name + (target === 'windows' ? '.exe' : ''));
  const proc = Bun.spawn(
    [
      process.execPath,
      'build',
      '--compile',
      '--target=bun-' + target + '-x64',
      'packages/' + name + '/index.ts',
      '--outfile',
      outfile,
    ],
    { stdout: 'inherit', stderr: 'inherit' },
  );
  if (await proc.exited) throw Error('Compilation failed: ' + name);
}
