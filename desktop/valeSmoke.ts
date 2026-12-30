import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../Server/packages/shared/settings';
import type { Deployment } from '../Server/packages/shared/deployment';

// Exercise the actual packaged WebView against disposable, loopback-only game data.
const build = resolve('Server/build');
const dir = await mkdtemp(join(tmpdir(), 'inkforge-vale-'));
const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
settings.paths.runtime = join(build, 'runtime');
const config: Deployment = await Bun.file('Server/example/realm.json').json();
const ports = new Set<number>();
function freePort() {
  for (;;) {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    if (!ports.has(port)) {
      ports.add(port);
      return port;
    }
  }
}
config.port = freePort();
config.realm = 'vale-' + crypto.randomUUID().slice(0, 8);
for (const node of config.nodes) {
  node.port = freePort();
  node.endpoint = 'http://127.0.0.1:' + node.port;
}

async function run(source: string, verify: boolean) {
  await cp(join(source, 'assets/vale'), join(dir, 'assets/vale'), { recursive: true });
  await cp(join(source, 'worlds'), join(dir, 'worlds'), { recursive: true });
  const gateway = Bun.spawn([join(build, 'gateway.exe'), '--settings', join(dir, 'server.yaml')], {
    cwd: dir, env: { ...process.env, INK_PARENT_PIPE: '1' },
    stdin: 'pipe', stdout: 'inherit', stderr: 'inherit',
  });
  try {
    const deadline = Date.now() + 20000;
    const health = 'http://127.0.0.1:' + config.port + '/health';
    while (!(await fetch(health).catch(() => undefined))?.ok) {
      if (Date.now() > deadline || gateway.exitCode !== null) throw Error('Gateway startup failed');
      await Bun.sleep(150);
    }
    if (!verify) return;
    for (const edition of ['Studio', 'Windows']) {
      const cwd = resolve('build', edition + ' x64');
      const client = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
        cwd, stdout: 'pipe', stderr: 'inherit',
        env: { ...process.env, INKFORGE_VERIFY: '1', INKFORGE_VERIFY_VALE: '1',
          INKFORGE_VERIFY_DIR: join(dir, edition), INKFORGE_TEST_REALM: config.realm,
          INKFORGE_VALE_PORT: String(config.port) },
      });
      const output = await new Response(client.stdout).text();
      const line = output.split('\n').find((v) => v.startsWith('INKFORGE_MULTIPLAYER '));
      if (await client.exited || !line) throw Error(edition + ' verification did not finish');
      const result = JSON.parse(line.slice('INKFORGE_MULTIPLAYER '.length));
      console.log(edition, result);
      if (result.error || result.editor !== (edition === 'Studio') ||
          ![result.standalone, result.hosted].every((v) => v?.player === 'Idle_Loop' && v?.mira)) {
        throw Error(edition + ' Vale animation check failed');
      }
    }
  } finally {
    gateway.stdin.end();
    await gateway.exited;
  }
}
try {
  await Bun.write(join(dir, 'realm.json'), JSON.stringify(config));
  await Bun.write(join(dir, 'server.yaml'), stringifyServerSettings(settings));
  if (process.argv[2]) await run(resolve(process.argv[2]), false);
  await run(build, true);
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
