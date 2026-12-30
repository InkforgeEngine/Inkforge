import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DEFAULT_CLIENT_SETTINGS, stringifyClientSettings } from '../src/settingManager';

const studio = process.argv.includes('--studio');
const out = studio ? 'build/Studio x64' : 'build/Windows x64';
await mkdir(out, { recursive: true });
await Bun.$`bun run build`.env({ ...process.env, VITE_INKFORGE_EDITOR: studio ? '1' : '0' });
// Keep older local CLI downloads from silently producing incompatible packages.
const version = (await Bun.file('neutralino.config.json').json()).cli.binaryVersion;
const stamp = Bun.file('bin/.inkforge-version');
const binary = 'bin/neutralino-win_x64.exe';
if (!(await Bun.file(binary).exists()) || !(await stamp.exists()) || await stamp.text() !== version) {
  await Bun.$`bunx --bun neu update`;
  await Bun.write(stamp, version);
}
// neu embeds into every binary present. Stage just Windows for this target.
const stage = 'dist/desktop-win';
await mkdir(stage + '/bin', { recursive: true });
await copyFile(binary, stage + '/' + binary);
await copyFile('neutralino.config.json', stage + '/neutralino.config.json');
await rm(stage + '/app', { recursive: true, force: true });
await cp('app', stage + '/app', { recursive: true });
const cli = resolve('node_modules/@neutralinojs/neu/bin/neu.js');
await Bun.$`bun ${cli} build --embed-resources`.cwd(stage);
await Bun.$`bun build desktop/index.ts --compile --define ${'INKFORGE_STUDIO=' + studio} --target=bun-windows-x64 --outfile ${out + '/InkforgeEngine.exe'}`;
await copyFile(stage + '/dist/InkforgeEngine/InkforgeEngine-win_x64.exe', out + '/neutralino.exe');
// Previous releases shipped this generated file alongside the runtime.
await rm(out + '/resources.neu', { force: true });
// Seed operator-editable config files once. Keep local changes across rebuilds.
if (!(await Bun.file(out + '/gateways.json').exists()))
  await Bun.write(out + '/gateways.json', Bun.file('public/gateways.json'));
if (!(await Bun.file(out + '/settings.yaml').exists()))
  await Bun.write(out + '/settings.yaml', stringifyClientSettings(DEFAULT_CLIENT_SETTINGS));
export {};
