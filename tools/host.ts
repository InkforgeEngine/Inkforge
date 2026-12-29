import { isIPv4 } from 'node:net';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { decode, encode } from '../src/engine/world';
import { writeEngineContentIndex } from '../src/resources/engineContentNode';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../Server/packages/shared/settings';
import type { Deployment, NodeConfig } from '../Server/packages/shared/deployment';

const repo = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const usage =
  'bun run host <world.inkforge> [--dir <directory>] [--port <gateway-port>] [--lan <private IPv4>]';
if (args.includes('--help') || args.includes('-h')) {
  console.log(usage);
  process.exit(0);
}
const worldArg = args.shift();
if (!worldArg || worldArg.startsWith('-')) throw Error(usage);
const options = new Map<string, string>();
while (args.length) {
  const key = args.shift()!;
  const value = args.shift();
  if (
    !['--dir', '--port', '--lan'].includes(key) ||
    options.has(key) ||
    !value ||
    value.startsWith('--')
  )
    throw Error(usage);
  options.set(key, value);
}
const host = options.get('--lan') ?? '127.0.0.1';
if (
  options.has('--lan') &&
  (!isIPv4(host) || !/^(10[.]|192[.]168[.]|172[.](1[6-9]|2[0-9]|3[01])[.])/.test(host))
) {
  throw Error('--lan requires the private IPv4 address of this computer');
}
const input = resolve(worldArg);
if (!existsSync(input)) throw Error(`World file not found: ${input}`);
if (extname(input).toLowerCase() !== '.inkforge') throw Error('Expected a .inkforge world file');
if (!existsSync(join(repo, 'node_modules/wasmoon/dist/glue.wasm'))) {
  throw Error(
    'Server runtime dependency missing: node_modules/wasmoon/dist/glue.wasm. Run bun install from the repository root.',
  );
}

const sourceZone = await decode(Bun.file(input));
if (!/^[A-Za-z0-9_-]{1,64}$/.test(sourceZone.id))
  throw Error(`World has invalid zone id: ${sourceZone.id}`);
const dir = resolve(options.get('--dir') ?? join(repo, '.inkforge-host', sourceZone.id));
const requestedPort = options.get('--port') === undefined ? undefined : Number(options.get('--port'));
if (
  requestedPort !== undefined &&
  (!Number.isInteger(requestedPort) || requestedPort < 1024 || requestedPort > 65533)
)
  throw Error('--port must be an integer from 1024 through 65533');

const worldFile = `${sourceZone.id}.inkforge`;
let port = requestedPort ?? 7310;
const realmPath = join(dir, 'realm.json');
let priorRealm: Deployment | undefined;
if (existsSync(realmPath)) {
  try {
    priorRealm = JSON.parse(await readFile(realmPath, 'utf8')) as Deployment;
  } catch (error) {
    throw Error(`Invalid realm configuration at ${realmPath}: ${(error as Error).message}`);
  }
  const priorZone = priorRealm.nodes?.[0]?.zones?.[0];
  if (
    priorRealm.host !== host ||
    priorRealm.start !== sourceZone.id ||
    priorRealm.nodes?.length !== 1 ||
    priorZone?.id !== sourceZone.id ||
    priorZone.file !== worldFile
  ) {
    const existingWorld = priorRealm.start || priorZone?.id || 'unknown';
    throw Error(
      `Host directory ${dir} already belongs to world "${existingWorld}". Use a separate --dir for "${sourceZone.id}".`,
    );
  }
  if (requestedPort !== undefined && requestedPort !== priorRealm.port)
    throw Error(`The existing host uses gateway port ${priorRealm.port}; omit --port or use that port.`);
  port = priorRealm.port;
  const existing = priorRealm.nodes[0];
  if (
    existing.host !== host ||
    existing.port !== port + 1 ||
    existing.endpoint !== `http://${host}:${port + 1}` ||
    existing.zones.length !== 1
  ) {
    throw Error(`Conflicting node configuration in ${realmPath}. Use a separate --dir.`);
  }
}
const serverPort = port + 1;
const node: NodeConfig = {
  id: `local-${sourceZone.id}`.slice(0, 64),
  host,
  port: serverPort,
  endpoint: `http://${host}:${serverPort}`,
  zones: [{ id: sourceZone.id, file: worldFile }],
};
const deployment: Deployment = {
  realm: `local-${sourceZone.id}`.slice(0, 64),
  host,
  port,
  database: 'accounts.sqlite',
  start: sourceZone.id,
  registration: true,
  nodes: [node],
};

for (const candidate of [port, port + 1]) {
  let probe: ReturnType<typeof Bun.serve> | undefined;
  try {
    probe = Bun.serve({ hostname: host, port: candidate, fetch: () => new Response() });
    if (probe.port !== candidate) throw Error();
  } catch {
    throw Error(
      `Cannot bind ${host}:${candidate}. Check the address and port. Choose another gateway port with --port.`,
    );
  } finally {
    probe?.stop(true);
  }
}

const worlds = join(dir, 'worlds');
const assets = join(dir, 'assets');
const runtime = join(dir, 'runtime');
const data = join(dir, 'data');
await Promise.all([
  mkdir(worlds, { recursive: true }),
  mkdir(assets, { recursive: true }),
  mkdir(runtime, { recursive: true }),
  mkdir(data, { recursive: true }),
]);

const stagedWorld = join(worlds, worldFile);
if (!existsSync(stagedWorld)) await Bun.write(stagedWorld, encode(sourceZone));
else {
  const staged = await decode(Bun.file(stagedWorld));
  if (staged.id !== sourceZone.id) throw Error(`Conflicting world file already exists: ${stagedWorld}`);
  console.log(`Preserving existing world and edits: ${stagedWorld}`);
}

for (const [from, to] of [
  [join(repo, 'src/scripting/lua/engine/scene.lua'), join(runtime, 'scene.lua')],
  [join(repo, 'src/scripting/lua'), join(runtime, 'lua')],
  [join(repo, 'node_modules/wasmoon/dist/glue.wasm'), join(runtime, 'glue.wasm')],
] as const) {
  if (!existsSync(from)) throw Error(`Required server runtime dependency missing: ${from}`);
  await cp(from, to, { recursive: true, force: true });
}
const navBuild = await Bun.build({
  entrypoints: [join(repo, 'src/engine/navigation/nav-worker.ts')],
  target: 'bun',
  format: 'esm',
});
if (!navBuild.success)
  throw Error(`Navigation runtime build failed: ${navBuild.logs.map((log) => log.message).join('\n')}`);
const worker = navBuild.outputs.find((output) => output.path.endsWith('.js')) ?? navBuild.outputs[0];
if (!worker) throw Error('Navigation runtime build produced no output');
await Bun.write(join(runtime, 'nav-worker.js'), await worker.text());
const contentIndex = join(dir, 'content', 'index.json');
await writeEngineContentIndex({ sourceDir: join(repo, 'public/content'), outputFile: contentIndex });
const seedAssets = join(repo, 'public/packs');
if (existsSync(seedAssets))
  await cp(seedAssets, assets, { recursive: true, force: false, errorOnExist: false });

const settingsPath = join(dir, 'server.yaml');
if (!existsSync(settingsPath)) {
  const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  settings.paths = {
    realm: 'realm.json',
    runtime,
    worlds,
    assets,
    data,
    content: join(data, 'content'),
  };
  await writeFile(settingsPath, stringifyServerSettings(settings));
}

if (!priorRealm) await writeFile(realmPath, JSON.stringify(deployment, null, 2) + '\n');
if (options.has('--lan'))
  console.warn(
    'LAN host uses HTTP and open registration. Use a trusted network and disposable passwords.',
  );
const env = { ...process.env, INK_ENGINE_CONTENT: contentIndex, INK_RUNTIME_DIR: runtime };
const gateway = Bun.spawn(
  [
    process.execPath,
    join(repo, 'Server/packages/gateway/index.ts'),
    '--settings',
    settingsPath,
    '--realm',
    realmPath,
  ],
  {
    cwd: dir,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  },
);
console.log(`Hosting ${sourceZone.name} (${sourceZone.id}) at http://${host}:${port}`);
console.log(`Host data: ${dir}`);
console.log(
  'Create a local account in Studio with any 3–32 character name and a 10–128 character password. Press Ctrl+C to stop.',
);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  if (gateway.exitCode === null) gateway.kill();
  await gateway.exited.catch(() => {});
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const winner = await gateway.exited.then((code) => ({ child: 'Gateway', code }));
if (!stopping) {
  if (winner.code === 0) process.exit(0);
  console.error(`${winner.child} exited with code ${winner.code}; stopping local host.`);
  process.exitCode = winner.code ?? 1;
  process.exit();
}
