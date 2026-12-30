import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_SERVER_SETTINGS,
  parseServerSettings,
  resolveDatabasePath,
  resolveServerEnvironment,
  resolveWorldDataDir,
  resolveWorldFile,
  stringifyServerSettings,
} from '../packages/shared/settings';

test('server settings validate defaults, partial overrides and reject invalid values', () => {
  expect(parseServerSettings('')).toEqual(DEFAULT_SERVER_SETTINGS);
      const parsed = parseServerSettings(`
paths:
  worlds: custom-worlds
gateway:
  sessionTTLSeconds: 1800
  corsOrigin: https://game.example.com/
server:
  maxClients: 256
  autoloadAssets: false
logging:
  level: debug
`);
      expect(parsed.paths.worlds).toBe('custom-worlds');
      expect(parsed.gateway.sessionTTLSeconds).toBe(1800);
      expect(parsed.gateway.corsOrigin).toBe('https://game.example.com');
      expect(parsed.server.maxClients).toBe(256);
      // Legacy pre-gateway setting is accepted but no longer part of the settings model.
      expect('autoloadAssets' in parsed.server).toBe(false);
      expect(stringifyServerSettings(parsed)).not.toContain('autoloadAssets');
      expect(parseServerSettings(stringifyServerSettings(parsed))).toEqual(parsed);

  for (const invalid of [
    'version: 2',
    'extra: true',
    'gateway:\n  ticketTTLSeconds: 1',
    'gateway:\n  corsOrigin: https://example.com/path',
    'server:\n  visibilityRadius: 4',
    'server:\n  maxClients: 1.5',
    'content:\n  maxUploadBytes: 10',
    'content:\n  accountQuotaBytes: 10',
    'logging:\n  level: verbose',
  ]) {
    expect(() => parseServerSettings(invalid)).toThrow();
  }
});

test('server CLI and path resolution auto-discovers config and isolates world persistence', async () => {
  const prefix = join(tmpdir(), 'inkforge-server-env-');
  const dir = await mkdtemp(prefix);
  const installDir = join(dir, 'install');
  const realmDir = join(dir, 'realm');
  await Promise.all([
    mkdir(join(installDir, 'runtime'), { recursive: true }),
    mkdir(realmDir, { recursive: true }),
  ]);
  try {
    await Bun.write(
      join(realmDir, 'server.yaml'),
      stringifyServerSettings({
        ...structuredClone(DEFAULT_SERVER_SETTINGS),
        paths: {
          realm: 'custom.json',
          runtime: 'runtime',
          worlds: 'maps',
          assets: 'packs',
          data: 'state',
          content: 'state/content',
        },
      }),
    );

    const accessEnv = resolveServerEnvironment({
      argv: ['access', 'roles'],
      cwd: realmDir,
      installDir,
      env: {},
      mode: 'gateway',
    });
    expect(accessEnv.accessArgs).toEqual(['roles']);
    expect(accessEnv.realmFile).toBe(join(realmDir, 'custom.json'));
    expect(accessEnv.worldsDir).toBe(join(realmDir, 'maps'));
    expect(accessEnv.assetsDir).toBe(join(realmDir, 'packs'));
    expect(accessEnv.dataDir).toBe(join(realmDir, 'state'));
    expect(accessEnv.contentDir).toBe(join(realmDir, 'state/content'));
    expect(accessEnv.runtimeDir).toBe(join(installDir, 'runtime'));

    const nodeEnv = resolveServerEnvironment({
      argv: [],
      cwd: realmDir,
      installDir,
      env: {},
      mode: 'server',
    });
    expect(nodeEnv.nodeFile).toBe(join(realmDir, 'node.json'));

    expect(resolveDatabasePath(accessEnv.dataDir, ':memory:')).toBe(':memory:');
    expect(resolveDatabasePath(accessEnv.dataDir, 'accounts.sqlite')).toBe(
      join(accessEnv.dataDir, 'accounts.sqlite'),
    );
    expect(resolveWorldFile(accessEnv.worldsDir, 'vale.inkforge')).toBe(
      join(accessEnv.worldsDir, 'vale.inkforge'),
    );
    expect(resolveWorldDataDir(accessEnv.dataDir, 'amberwind')).toBe(
      join(accessEnv.dataDir, 'amberwind'),
    );
    expect(() => resolveWorldDataDir(accessEnv.dataDir, '../escape')).toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Server/build.ts updates stock Vale files while preserving operator edits and data', async () => {
  const prefix = join(tmpdir(), 'inkforge-rebuild-');
  const output = await mkdtemp(prefix);
  const serverRoot = resolve(import.meta.dir, '..');
  try {
    const first = Bun.spawn([process.execPath, 'build.ts'], {
      cwd: serverRoot,
      env: { ...process.env, INK_OUTPUT_DIR: output },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await first.exited).toBe(0);
    expect(existsSync(join(output, 'runtime', 'scene.lua'))).toBe(true);
    expect(existsSync(join(output, 'runtime', 'glue.wasm'))).toBe(true);
    expect(existsSync(join(output, 'server.yaml'))).toBe(true);
    expect(existsSync(join(output, 'realm.json'))).toBe(true);
    expect(existsSync(join(output, 'worlds', 'amberwind.inkforge'))).toBe(true);

    const customYaml = '# operator customization\nlogging:\n  level: debug\n';
    const customRealm = '{"custom":true}\n';
    await Bun.write(join(output, 'server.yaml'), customYaml);
    await Bun.write(join(output, 'realm.json'), customRealm);
    await Bun.write(join(output, 'worlds', 'amberwind.inkforge'), 'custom-world');
    await Bun.write(join(output, 'assets', 'custom.txt'), 'keep-asset');
    await Bun.write(join(output, 'data', 'keep.txt'), 'keep-data');

    const hashesPath = join(output, 'worlds', '.vale-sample.json');
    const original = await Bun.file(hashesPath).json();
    const baseline = { ...original };
    // Simulate a previous stock install with older content and one operator edit.
    const stock = ['worlds/harbor.inkforge', 'assets/vale/character-ual.json'];
    for (const path of stock) {
      await Bun.write(join(output, path), 'previous stock');
      baseline[path] = Bun.SHA256.hash('previous stock', 'hex');
    }
    await Bun.write(hashesPath, JSON.stringify(baseline));
    const custom = join(output, 'assets/vale/scripts/greet.lua');
    await Bun.write(custom, '-- edited locally');

    const second = Bun.spawn([process.execPath, 'build.ts'], {
      cwd: serverRoot,
      env: { ...process.env, INK_OUTPUT_DIR: output },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await second.exited).toBe(0);
    const updated = await Bun.file(hashesPath).json();
    for (const path of stock) {
      expect(updated[path]).toBe(original[path]);
      expect(Bun.SHA256.hash(await Bun.file(join(output, path)).bytes(), 'hex')).toBe(original[path]);
    }
    expect(await Bun.file(custom).text()).toBe('-- edited locally');
    expect(updated['assets/vale/scripts/greet.lua']).toBeUndefined();
    expect(updated['worlds/amberwind.inkforge']).toBeUndefined();
    expect(await Bun.file(join(output, 'server.yaml')).text()).toBe(customYaml);
    expect(await Bun.file(join(output, 'realm.json')).text()).toBe(customRealm);
    expect(await Bun.file(join(output, 'worlds', 'amberwind.inkforge')).text()).toBe('custom-world');
    expect(await Bun.file(join(output, 'assets', 'custom.txt')).text()).toBe('keep-asset');
    expect(await Bun.file(join(output, 'data', 'keep.txt')).text()).toBe('keep-data');
  } finally {
    await rm(output, { recursive: true, force: true, maxRetries: 3 });
  }
}, 45000);
