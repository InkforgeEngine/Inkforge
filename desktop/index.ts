import { create, events, exit, isConnectionOpen, registerMethod } from 'buntralino';
import { existsSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseClientSettings } from '../src/settingManager';
import { cacheHandler } from './cache';
import {
  loadDesktopSettings,
  resolveDesktopPath,
  resolveDesktopSettingsPath,
  saveDesktopSettings,
} from './settings';
import { registerStorage } from './storage';

declare const INKFORGE_STUDIO: boolean;
const development = typeof INKFORGE_STUDIO === 'undefined';
const url = development ? process.argv.find((v) => v.startsWith('--vitehost='))?.slice(11) : undefined;
const initialCwd = process.cwd();
const execDir = dirname(process.execPath);
if (!url) process.chdir(execDir);

const verify = process.env.INKFORGE_VERIFY === '1';
const verifyVale = verify && process.env.INKFORGE_VERIFY_VALE === '1';
const valePort = verifyVale ? Number(process.env.INKFORGE_VALE_PORT) : 0;
const testRealm = verify && process.env.INKFORGE_TEST_REALM;
const verifyRoot = verify
  ? (process.env.INKFORGE_VERIFY_DIR ?? join(tmpdir(), 'inkforge-verify-' + process.pid))
  : undefined;

const settingsPath = resolveDesktopSettingsPath({
  argv: process.argv.slice(2),
  env: process.env,
  development,
  execDir,
  cwd: initialCwd,
});
const activeSettingsPath = verifyRoot ? join(verifyRoot, 'settings.yaml') : settingsPath;
const loaded = await loadDesktopSettings(settingsPath);
const settingsDir = dirname(settingsPath);

registerMethod('settings.load', async () => {
  const result = await loadDesktopSettings(verifyRoot && !loaded.error ? settingsPath : activeSettingsPath);
  return {
    settings: result.settings,
    path: activeSettingsPath,
    error: result.error,
  };
});
registerMethod('settings.save', async (payload: { text?: string }) => {
  if (typeof payload?.text !== 'string') throw Error('Invalid settings payload');
  const validated = parseClientSettings(payload.text);
  await saveDesktopSettings(activeSettingsPath, validated);
  return { path: activeSettingsPath };
});

const hotbarsPath = join(dirname(activeSettingsPath), 'hotbars.json');
registerMethod('hotbar.load', async () => {
  if (!existsSync(hotbarsPath)) return null;
  try {
    return await Bun.file(hotbarsPath).text();
  } catch {
    return null;
  }
});
registerMethod('hotbar.save', async (payload: { text?: string }) => {
  if (typeof payload?.text !== 'string' || payload.text.length > 262144) {
    throw Error('Invalid hotbar payload');
  }
  JSON.parse(payload.text);
  await mkdir(dirname(hotbarsPath), { recursive: true });
  const temp = hotbarsPath + '.' + crypto.randomUUID() + '.tmp';
  await Bun.write(temp, payload.text);
  await rename(temp, hotbarsPath);
  return { path: hotbarsPath };
});

const playerDataPath = join(dirname(activeSettingsPath), 'playerdata.json');
registerMethod('playerdata.load', async () => {
  if (!existsSync(playerDataPath)) return null;
  try {
    return await Bun.file(playerDataPath).text();
  } catch {
    return null;
  }
});
registerMethod('playerdata.save', async (payload: { text?: string }) => {
  if (typeof payload?.text !== 'string' || payload.text.length > 16 * 1024 * 1024) {
    throw Error('Invalid playerdata payload');
  }
  JSON.parse(payload.text);
  await mkdir(dirname(playerDataPath), { recursive: true });
  const temp = playerDataPath + '.' + crypto.randomUUID() + '.tmp';
  await Bun.write(temp, payload.text);
  await rename(temp, playerDataPath);
  return { path: playerDataPath };
});

registerMethod('gateways', async () => {
  if (valePort) return JSON.stringify([{ name: 'Local Vale', url: 'http://127.0.0.1:' + valePort }]);
  if (development) return null;
  const target = resolveDesktopPath(
    settingsDir,
    loaded.settings.paths.gateways,
    join(settingsDir, 'gateways.json'),
  );
  const file = Bun.file(target);
  return (await file.exists()) ? file.text() : null;
});
registerMethod('gateways.save', async (payload: { text?: string }) => {
  if (typeof payload?.text !== 'string' || payload.text.length > 256 * 1024) {
    throw Error('Invalid gateways payload');
  }
  const parsed = JSON.parse(payload.text);
  if (!Array.isArray(parsed)) throw Error('Expected gateway array');
  const target = development
    ? join(process.cwd(), 'public', 'gateways.json')
    : resolveDesktopPath(
        settingsDir,
        loaded.settings.paths.gateways,
        join(settingsDir, 'gateways.json'),
      );
  await mkdir(dirname(target), { recursive: true });
  const temp = target + '.' + crypto.randomUUID() + '.tmp';
  await Bun.write(temp, payload.text);
  await rename(temp, target);
  return { path: target };
});

const cacheDir = verifyRoot
  ? join(verifyRoot, 'cache')
  : resolveDesktopPath(
      settingsDir,
      loaded.settings.paths.cache,
      join(homedir(), 'InkforgeEngine', 'Cache'),
    );
registerMethod('downloads', cacheHandler(cacheDir));

if (development || INKFORGE_STUDIO) {
  const zonesDir = verifyRoot
    ? join(verifyRoot, 'zones')
    : resolveDesktopPath(
        settingsDir,
        loaded.settings.paths.zones,
        join(homedir(), 'InkforgeEngine', 'Zones'),
      );
  registerStorage(zonesDir);
}

registerMethod('ready', (payload) => {
  if (verify) {
    if (verifyVale) return { verifyVale: true, valePort, testRealm: testRealm || undefined };
    console.log('INKFORGE_READY ' + JSON.stringify(payload));
    if (testRealm)
      return {
        testRealm,
        verifyAuth: {
          account: process.env.INKFORGE_VERIFY_ACCOUNT,
          password: process.env.INKFORGE_VERIFY_PASSWORD,
          plainAccount: process.env.INKFORGE_VERIFY_PLAIN_ACCOUNT,
          plainPassword: process.env.INKFORGE_VERIFY_PLAIN_PASSWORD,
          collabAccount: process.env.INKFORGE_VERIFY_COLLAB_ACCOUNT,
          collabPassword: process.env.INKFORGE_VERIFY_COLLAB_PASSWORD,
          m4Join: process.env.INKFORGE_VERIFY_M4_JOIN === '1',
          m4Studio: process.env.INKFORGE_VERIFY_M4_STUDIO === '1',
          m5Port: Number(process.env.INKFORGE_VERIFY_M5_PORT),
          m5Join: process.env.INKFORGE_VERIFY_M5 === '1',
          contentSlice: process.env.INKFORGE_VERIFY_CONTENT_SLICE === '1',
        },
      };
    setTimeout(() => void exit('main'), 100);
  }
  return true;
});
if (testRealm || verifyVale)
  registerMethod('multiplayerResult', (payload) => {
    console.log('INKFORGE_MULTIPLAYER ' + JSON.stringify(payload));
    setTimeout(() => void exit('main'), 100);
    return true;
  });
if (verify)
  setTimeout(
    () => {
      if (isConnectionOpen('main')) void exit('main');
      setTimeout(() => process.exit(1), 1000);
    },
    testRealm ? 120000 : 25000,
  );
events.on('close', () => process.exit());
await create(url ?? '/', { name: 'main', injectGlobals: true, hidden: verify });
