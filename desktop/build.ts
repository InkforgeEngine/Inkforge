import { mkdir } from 'node:fs/promises';
import { DEFAULT_CLIENT_SETTINGS, stringifyClientSettings } from '../src/settingManager';

const studio = process.argv.includes('--studio');
const out = studio ? 'build/Studio x64' : 'build/Windows x64';
await mkdir(out, { recursive: true });
await Bun.$`bun run build`.env({ ...process.env, VITE_INKFORGE_EDITOR: studio ? '1' : '0' });
if (!(await Bun.file('bin/neutralino-win_x64.exe').exists())) await Bun.$`bunx --bun neu update`;
await Bun.$`bunx --bun neu build`;
await Bun.$`bun build desktop/index.ts --compile --define ${'INKFORGE_STUDIO=' + studio} --target=bun-windows-x64 --outfile ${out + '/InkforgeEngine.exe'}`;
await Bun.write(out + '/neutralino.exe', Bun.file('dist/InkforgeEngine/InkforgeEngine-win_x64.exe'));
await Bun.write(out + '/resources.neu', Bun.file('dist/InkforgeEngine/resources.neu'));
// Seed operator-editable config files once. Keep local changes across rebuilds.
if (!(await Bun.file(out + '/gateways.json').exists()))
  await Bun.write(out + '/gateways.json', Bun.file('public/gateways.json'));
if (!(await Bun.file(out + '/settings.yaml').exists()))
  await Bun.write(out + '/settings.yaml', stringifyClientSettings(DEFAULT_CLIENT_SETTINGS));
export {};
