import { existsSync, readdirSync } from 'node:fs';
import { writeEngineContentIndex } from '../src/resources/engineContentNode';
import { mkdir, copyFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { decode, encode } from '../src/engine/world';
import type { Deployment } from './packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from './packages/shared/settings';

process.chdir(import.meta.dir);
const args = process.argv.slice(2);
const resetSample = args.includes('--reset-sample');
const target =
  args.find((a) => !a.startsWith('-')) ?? (process.platform === 'win32' ? 'windows' : 'linux');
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
const content = await writeEngineContentIndex({
  sourceDir: '../public/content',
  outputFile: join(output, 'content', 'index.json'),
});
console.log(
  `${content.changed ? 'Updated' : 'Preserved'} engine content metadata ${join(output, 'content', 'index.json')} ` +
    `(${content.index.catalog.resources.length} resources)`,
);

// Always re-emit the bundled navigation worker beside the other runtime files
// (the server resolves it from the runtime dir via INK_RUNTIME_DIR).
{
  const result = await Bun.build({
    entrypoints: ['../src/engine/navigation/nav-worker.ts'],
    target: 'bun',
    format: 'esm',
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw Error('Navigation worker bundle failed');
  }
  const out = result.outputs.find((o) => o.path.endsWith('.js')) ?? result.outputs[0];
  if (!out) throw Error('Navigation worker bundle produced no output');
  await Bun.write(join(runtimeDir, 'nav-worker.js'), await out.text());
  console.log('Bundled', join(runtimeDir, 'nav-worker.js'));
}

// Track only files the build owns. An unknown or edited file stays operator-owned.
const samplePath = join(worldsDir, '.vale-sample.json');
const previous: Record<string, string> = existsSync(samplePath)
  ? await Bun.file(samplePath).json()
  : {};
const managed: Record<string, string> = {};
async function syncSample(path: string, bytes: Uint8Array) {
  const file = join(output, path);
  const next = Bun.SHA256.hash(bytes, 'hex');
  const current = existsSync(file) ? Bun.SHA256.hash(await Bun.file(file).bytes(), 'hex') : undefined;
  if (!resetSample && current && current !== next && current !== previous[path]) {
    console.warn('Preserved custom sample file (differs from bundled version):', file);
    return;
  }
  if (current !== next) {
    await Bun.write(file, bytes);
    console.log('Updated', file);
  }
  managed[path] = next;
}

const vale = '../public/packs/vale';
for (const entry of readdirSync(vale, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const file = join(entry.parentPath, entry.name);
  const path = relative(vale, file).replaceAll('\\', '/');
  await syncSample('assets/vale/' + path, await Bun.file(file).bytes());
}

// Seed server.yaml once; preserve operator edits across rebuilds.
const settingsPath = join(output, 'server.yaml');
if (resetSample || !existsSync(settingsPath)) {
  await Bun.write(settingsPath, stringifyServerSettings(DEFAULT_SERVER_SETTINGS));
  console.log('Seeded', settingsPath);
} else {
  console.log('Preserved', settingsPath);
}

// Regenerate stock worlds even when realm.json has already been configured.
const realmPath = join(output, 'realm.json');
{
  const realm: Deployment = await Bun.file('example/realm.json').json();
  const script = async (side: string) =>
    (await Bun.file('example/signal.' + side + '.lua').text()).replaceAll('\r\n', '\n');
  const client = await script('client'),
    server = await script('server');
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
      await syncSample('worlds/' + config.file, new Uint8Array(await encode(z).arrayBuffer()));
    }
  if (resetSample || !existsSync(realmPath)) {
    await Bun.write(realmPath, JSON.stringify(realm, null, 2));
    console.log('Seeded', realmPath);
  }
}
await Bun.write(samplePath, JSON.stringify(managed, null, 2) + '\n');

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
