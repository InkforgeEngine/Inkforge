import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, isAbsolute, relative } from 'node:path';
import { parse } from 'yaml';
import { type Draft, type Ref } from '../src/resources/catalog';
import { foundation } from '../src/resources/foundation';
import { publish, stageRevision } from '../src/resources/publication';
import { openPack, writePack } from '../src/resources/zip';

type Source = Omit<Draft, 'data' | 'audience'> & { file: string; audience?: 'client' };
export async function buildPack(folder: string, dependencies: Blob[] = []) {
  const base = await realpath(folder);
  async function source(file: string) {
    if (!file || isAbsolute(file) || file.includes(':')) throw Error('Invalid pack source');
    const path = await realpath(join(base, file)),
      local = relative(base, path);
    if (local.startsWith('..') || isAbsolute(local)) throw Error('Pack member outside source folder');
    const data = Bun.file(path);
    if (data.size > 32 * 1024 * 1024) throw Error('Pack member too large');
    return data;
  }
  const doc: Ref & { requires: Ref[]; resources: Source[] } = parse(
    await (await source('pack.yaml')).text(),
    { maxAliasCount: 50 },
  );
  const drafts: Draft[] = [];
  for (const { file, ...item } of doc.resources) {
    if ((item.audience !== undefined && item.audience !== 'client') || item.kind === 'zone')
      throw Error('Only client assets are permitted');
    drafts.push({ ...item, audience: 'client', data: await source(file) });
  }
  const archive = await writePack(
    await publish({ id: doc.id, revision: doc.revision }, drafts, doc.requires),
  );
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
