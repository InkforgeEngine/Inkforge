import { decode, encode, type Zone } from './engine/world';
import { Modes, grants } from './engine/access';
import { parse } from 'yaml';
const trusted =
  import.meta.env.VITE_INKFORGE_EDITOR === '1' ||
  (import.meta.env.DEV && import.meta.env.VITE_INKFORGE_EDITOR !== '0');
export const access = new Modes(trusted ? grants : []);
const native = 'NL_PORT' in window ? import('buntralino-client') : undefined;
export async function ready(zone: Zone) {
  if (!native) return;
  const client = await native;
  const editor = access.can('editor.access');
  const storage = !editor || Array.isArray(await client.run('zone.list'));
  await client.run('ready', {
    title: document.title,
    zone: zone.id,
    mode: access.mode,
    editor,
    storage,
  });
}
let project: { version: number; start: string; zones: Record<string, string> };
async function bundledZone(id: string) {
  const file = project.zones[id];
  if (typeof file !== 'string') throw Error('Unknown project zone ' + id);
  const r = await fetch(file);
  if (!r.ok) throw Error('Cannot load ' + file);
  const zone = await decode(await r.blob());
  if (zone.id !== id) throw Error('Zone ID does not match project.yaml · ' + zone.id);
  return zone;
}
export async function startZone() {
  project = parse(await (await fetch('/project.yaml')).text());
  if (project.version !== 1 || !project.start || !project.zones) throw Error('Invalid project.yaml');
  return bundledZone(project.start);
}
type RecordData = { id: string; name: string; data: Blob };
let opening: Promise<IDBDatabase> | undefined;
function database() {
  return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('InkforgeEngine', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('zones', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }));
}
async function records<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('zones', mode),
      req = action(tx.objectStore('zones'));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}
export const storage = {
  async list() {
    access.edit('editor.access');
    if (native) return (await (await native).run('zone.list')) as { id: string; name: string }[];
    return (await records<RecordData[]>('readonly', (s) => s.getAll())).map(({ id, name }) => ({
      id,
      name,
    }));
  },
  async save(z: Zone) {
    access.edit('editor.save');
    if (native) {
      const data = (await imageData(encode(z))).split(',')[1];
      await (await native).run('zone.save', { id: z.id, data });
      return;
    }
    await records('readwrite', (s) => s.put({ id: z.id, name: z.name, data: encode(z) }));
  },
  async load(id: string) {
    if (!access.can('editor.access')) return bundledZone(id);
    if (native) {
      const data = (await (await native).run('zone.load', id)) as string | null;
      return data
        ? decode(await (await fetch('data:application/octet-stream;base64,' + data)).blob())
        : bundledZone(id);
    }
    const result = await records<RecordData>('readonly', (s) => s.get(id));
    if (!result) return bundledZone(id);
    return decode(result.data);
  },
  export(z: Zone) {
    access.edit('editor.save');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(encode(z));
    link.download = z.name + '.inkforge';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  },
};
export function imageData(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
