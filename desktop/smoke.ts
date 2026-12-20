import { resolve } from 'node:path';
const studio = process.argv.includes('--studio');
const cwd = resolve(studio ? 'build/Studio x64' : 'build/Windows x64');
const child = Bun.spawn([resolve(cwd, 'InkforgeEngine.exe')], {
  cwd,
  env: { ...process.env, INKFORGE_VERIFY: '1' },
  stdout: 'pipe',
  stderr: 'inherit',
});
const output = await new Response(child.stdout).text();
console.log(output);
const line = output.split('\n').find((v) => v.startsWith('INKFORGE_READY '));
if (!line || (await child.exited) !== 0) throw Error('Native host did not report readiness');
const result = JSON.parse(line.slice('INKFORGE_READY '.length));
if (
  result.title !== 'InkforgeEngine' ||
  !result.zone ||
  !result.cache ||
  result.mode !== 'runtime' ||
  result.editor !== studio ||
  (studio && !result.storage)
)
  throw Error('Unexpected desktop state');
export {};
