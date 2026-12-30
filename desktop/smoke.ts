import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const studio = process.argv.includes('--studio');
const cwd = resolve(studio ? 'build/Studio x64' : 'build/Windows x64');
const prefix = join(tmpdir(), 'inkforge-smoke-');
const verifyDir = await mkdtemp(prefix);
try {
  // A loose resources.neu or other build leftovers must never mask a packaging failure.
  for (const file of ['InkforgeEngine.exe', 'neutralino.exe']) {
    await copyFile(join(cwd, file), join(verifyDir, file));
  }
  const child = Bun.spawn([join(verifyDir, 'InkforgeEngine.exe')], {
    cwd: verifyDir,
    env: { ...process.env, INKFORGE_VERIFY: '1', INKFORGE_VERIFY_DIR: verifyDir },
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
    !result.settings ||
    !result.engineContent?.verified ||
    result.engineContent.resources < 1 ||
    result.mode !== 'runtime' ||
    result.editor !== studio ||
    (studio && !result.storage)
  )
    throw Error('Unexpected desktop state');
} finally {
  if (resolve(verifyDir).startsWith(prefix))
    await rm(verifyDir, { recursive: true, force: true, maxRetries: 3 });
}
export {};
