import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { openDirectoryPack } from '../src/resources/directory';
import { foundation } from '../src/resources/foundation';
import { stageRevision } from '../src/resources/publication';
import { openPack, writePack } from '../src/resources/zip';

export async function buildPack(folder: string, dependencies: Blob[] = []) {
  const source = await openDirectoryPack(folder);
  const archive = await writePack(source);
  const required = [await foundation(), ...(await Promise.all(dependencies.map(openPack)))];
  await stageRevision(await openPack(archive), required);
  return archive;
}
if (import.meta.main) {
  const [folder, output, ...dependencies] = Bun.argv.slice(2);
  if (!folder || !output) throw Error('Use bun run pack:assets folder output.zip [dependency.zip ...]');
  const archive = await buildPack(
    folder,
    dependencies.map((file) => Bun.file(file)),
  );
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, new Uint8Array(await archive.arrayBuffer()), { flag: 'wx' });
  console.log('Verified asset pack', output, archive.size, 'bytes');
}
