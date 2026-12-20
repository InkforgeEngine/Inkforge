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
}
