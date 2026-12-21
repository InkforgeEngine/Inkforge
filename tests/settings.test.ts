import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CLIENT_SETTINGS,
  SettingManager,
  parseClientSettings,
  stringifyClientSettings,
  validateClientSettings,
} from '../src/settingManager';
import {
  loadDesktopSettings,
  resolveDesktopPath,
  resolveDesktopSettingsPath,
  saveDesktopSettings,
} from '../desktop/settings';

test('client settings validate defaults, partial overrides and reject invalid values', () => {
  expect(parseClientSettings('')).toEqual(DEFAULT_CLIENT_SETTINGS);
  const partial = parseClientSettings('graphics:\n  shadows: false\n  shadowMapSize: 1024\nonline:\n  cacheLimitMiB: 64\n');
  expect(partial.graphics.shadows).toBe(false);
  expect(partial.graphics.shadowMapSize).toBe(1024);
  expect(partial.online.cacheLimitMiB).toBe(64);
  expect(partial.controls.orbitSensitivity).toBe(1);

  const roundTrip = parseClientSettings(stringifyClientSettings(partial));
  expect(roundTrip).toEqual(partial);

  for (const invalid of [
    'version: 2',
    'unknown: true',
    'graphics:\n  shadowMapSize: 999',
    'graphics:\n  maxChunkRadius: 20',
    'controls:\n  orbitSensitivity: 0.01',
    'gameplay:\n  editorUndoLimit: 5',
    'online:\n  cacheLimitMiB: -1',
    'paths:\n  gateways: ""',
  ]) {
    expect(() => parseClientSettings(invalid)).toThrow();
  }
  expect(() => validateClientSettings([])).toThrow();
});

test('SettingManager notifies subscribers, persists updates and preserves defaults on load error', async () => {
  let stored: string | undefined;
  let changes = 0;
  const manager = new SettingManager({
    async load() {
      return { text: stored, path: 'memory/settings.yaml' };
    },
    async save(text) {
      stored = text;
      return { path: 'memory/settings.yaml' };
    },
  });
  manager.subscribe(() => changes++);
  await manager.load();
  expect(manager.loaded).toBe(true);
  expect(manager.error).toBe('');
  expect(manager.path).toBe('memory/settings.yaml');

  await manager.update((draft) => {
    draft.gameplay.showHudHints = false;
    draft.controls.invertY = true;
    draft.online.defaultGateway = 'Local Vale';
  });
  expect(stored).toContain('invertY: true');
  expect(manager.current.gameplay.showHudHints).toBe(false);
  expect(changes).toBeGreaterThanOrEqual(2);

  await manager.reset();
  expect(manager.current).toEqual(DEFAULT_CLIENT_SETTINGS);

  stored = 'invalid: [yaml';
  await manager.load();
  expect(manager.error).not.toBe('');
  expect(manager.current).toEqual(DEFAULT_CLIENT_SETTINGS);
});

test('desktop settings resolve paths and save atomically without clobbering corrupt files', async () => {
  const prefix = join(tmpdir(), 'inkforge-client-settings-');
  const dir = await mkdtemp(prefix);
  try {
    expect(
      resolveDesktopSettingsPath({
        argv: ['--settings=custom.yaml'],
        env: {},
        development: false,
        execDir: dir,
        cwd: dir,
      }),
    ).toBe(join(dir, 'custom.yaml'));
    expect(
      resolveDesktopSettingsPath({
        argv: [],
        env: { INKFORGE_SETTINGS: 'env.yaml' },
        development: false,
        execDir: dir,
        cwd: dir,
      }),
    ).toBe(join(dir, 'env.yaml'));
    expect(
      resolveDesktopSettingsPath({
        argv: [],
        env: {},
        development: false,
        execDir: dir,
        cwd: tmpdir(),
      }),
    ).toBe(join(dir, 'settings.yaml'));

    const file = join(dir, 'settings.yaml');
    const missing = await loadDesktopSettings(file);
    expect(missing.exists).toBe(false);
    expect(missing.settings).toEqual(DEFAULT_CLIENT_SETTINGS);

    const next = structuredClone(DEFAULT_CLIENT_SETTINGS);
    next.paths.cache = 'data/cache';
    next.graphics.maxChunkRadius = 8;
    await saveDesktopSettings(file, next);
    const loaded = await loadDesktopSettings(file);
    expect(loaded.exists).toBe(true);
    expect(loaded.error).toBeUndefined();
    expect(loaded.settings).toEqual(next);

    expect(resolveDesktopPath(dir, '', 'fallback')).toBe('fallback');
    expect(resolveDesktopPath(dir, 'data/cache', 'fallback')).toBe(join(dir, 'data', 'cache'));

    await Bun.write(file, 'badKey: 123\n');
    const corrupt = await loadDesktopSettings(file);
    expect(corrupt.error).toContain('badKey');
    expect(await Bun.file(file).text()).toBe('badKey: 123\n');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
