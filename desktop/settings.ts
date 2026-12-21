import { existsSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  DEFAULT_CLIENT_SETTINGS,
  parseClientSettings,
  stringifyClientSettings,
  validateClientSettings,
  type ClientSettings,
} from '../src/settingManager';

export function resolveDesktopSettingsPath(input: {
  argv: string[];
  env: Record<string, string | undefined>;
  development: boolean;
  execDir: string;
  cwd: string;
}): string {
  const flag = input.argv.find((a) => a.startsWith('--settings='));
  if (flag) {
    const value = flag.slice('--settings='.length);
    if (!value) throw Error('Missing value for --settings');
    return resolve(input.cwd, value);
  }
  const index = input.argv.indexOf('--settings');
  if (index >= 0) {
    const value = input.argv[index + 1];
    if (!value) throw Error('Missing value for --settings');
    return resolve(input.cwd, value);
  }
  if (input.env.INKFORGE_SETTINGS) return resolve(input.cwd, input.env.INKFORGE_SETTINGS);
  return input.development
    ? join(homedir(), 'InkforgeEngine', 'settings.yaml')
    : join(input.execDir, 'settings.yaml');
}

export async function loadDesktopSettings(path: string): Promise<{
  settings: ClientSettings;
  path: string;
  exists: boolean;
  error?: string;
}> {
  if (!existsSync(path)) {
    return { settings: structuredClone(DEFAULT_CLIENT_SETTINGS), path, exists: false };
  }
  try {
    const text = await Bun.file(path).text();
    return { settings: parseClientSettings(text), path, exists: true };
  } catch (error) {
    return {
      settings: structuredClone(DEFAULT_CLIENT_SETTINGS),
      path,
      exists: true,
      error: `Failed to parse ${path}: ${String(error)}`,
    };
  }
}

export async function saveDesktopSettings(path: string, settings: ClientSettings): Promise<ClientSettings> {
  const validated = validateClientSettings(settings);
  const text = stringifyClientSettings(validated);
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + crypto.randomUUID() + '.tmp';
  await Bun.write(temp, text);
  await rename(temp, path);
  return validated;
}

export function resolveDesktopPath(baseDir: string, configured: string, fallback: string): string {
  if (!configured || !configured.trim()) return fallback;
  return isAbsolute(configured) ? configured : resolve(baseDir, configured);
}
