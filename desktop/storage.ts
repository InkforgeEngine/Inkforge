import { mkdir, rename, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { registerMethod } from 'buntralino';

// Native storage has a fixed base even when Neutralino chooses a new origin.
// Only the separately built authoring host registers these methods.
export function registerStorage(root = join(homedir(), 'InkforgeEngine', 'Zones')) {
  function file(id: string) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('Invalid zone ID');
    return join(root, 'zone-' + id + '.inkforge');
  }
  registerMethod('zone.save', async ({ id, data }) => {
    const target = file(id);
    await mkdir(root, { recursive: true });
    const temp = target + '.' + crypto.randomUUID() + '.tmp';
    await Bun.write(temp, Buffer.from(data, 'base64'));
    await rename(temp, target);
    return true;
  });
  registerMethod('zone.list', async () => {
    await mkdir(root, { recursive: true });
    const result = [];
    for (const name of await readdir(root)) {
      const id = /^zone-([a-zA-Z0-9_-]+)\.inkforge$/.exec(name)?.[1];
      if (!id) continue;
      try {
        const source = Bun.file(file(id));
        const view = new DataView(await source.slice(0, 8).arrayBuffer());
        const header = JSON.parse(await source.slice(8, 8 + view.getUint32(4, true)).text());
        result.push({ id, name: header.name });
      } catch {
        console.warn('Skipping unreadable zone', id);
      }
    }
    return result;
  });
  registerMethod('zone.load', async (id: string) => {
    const path = file(id);
    return (await Bun.file(path).exists()) ? (await readFile(path)).toString('base64') : null;
  });

  const libRoot = join(root, 'libraries');
  function libFile(id: string) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(id) || id.includes('..')) {
      throw Error('Invalid library ID');
    }
    return join(libRoot, 'lib-' + id.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json');
  }
  registerMethod('library.list', async () => {
    await mkdir(libRoot, { recursive: true });
    const out: { id: string; name?: string }[] = [];
    for (const name of await readdir(libRoot)) {
      if (!name.startsWith('lib-') || !name.endsWith('.json')) continue;
      try {
        const doc = JSON.parse(await Bun.file(join(libRoot, name)).text()) as { id?: string; name?: string };
        if (doc?.id) out.push({ id: doc.id, name: doc.name });
      } catch {
        console.warn('Skipping unreadable library', name);
      }
    }
    return out;
  });
  registerMethod('library.load', async (id: string) => {
    const path = libFile(id);
    return (await Bun.file(path).exists()) ? await Bun.file(path).text() : null;
  });
  registerMethod('library.save', async ({ id, text }: { id: string; text: string }) => {
    if (typeof text !== 'string' || text.length > 16 * 1024 * 1024) throw Error('Invalid library payload');
    JSON.parse(text);
    const target = libFile(id);
    await mkdir(libRoot, { recursive: true });
    const temp = target + '.' + crypto.randomUUID() + '.tmp';
    await Bun.write(temp, text);
    await rename(temp, target);
    return true;
  });
}
