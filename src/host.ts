import { encode, type Zone } from './engine/world';
import { Resources } from './resources/resolver';
import { projectZones, loadZone, clientZone } from './resources/project';
import { foundation } from './resources/foundation';
import { checkExternalNamespaces, discover, type Ref, type Transport } from './resources/catalog';
import { browserCache, DownloadCache, type CacheStats } from './resources/cache';
import { Modes, grants } from './engine/access';
import { parse } from 'yaml';
const trusted =
  import.meta.env.VITE_INKFORGE_EDITOR === '1' ||
  (import.meta.env.DEV && import.meta.env.VITE_INKFORGE_EDITOR !== '0');
export const access = new Modes(trusted ? grants : []);
const native = 'NL_PORT' in window ? import('buntralino-client') : undefined;
export const resources = new Resources();
export const downloads = new DownloadCache(
  native
    ? async (action) => {
        const message =
          action.op === 'put'
            ? { ...action, data: (await imageData(action.data)).split(',')[1] }
            : action;
        const { data, ...stats } = (await (await native).run('downloads', message)) as CacheStats & {
          data?: string;
        };
        return data
          ? {
              ...stats,
              data: await (await fetch('data:application/octet-stream;base64,' + data)).blob(),
            }
          : stats;
      }
    : browserCache(),
);
export async function mountRemote(transport: Transport, identity: Ref) {
  const remote = await discover(transport, identity, downloads);
  checkExternalNamespaces(remote.catalog);
  return resources.mount(remote);
}
export async function ready(zone: Zone) {
  if (!native) return;
  const client = await native;
  const editor = access.can('editor.access');
  const storage = !editor || Array.isArray(await client.run('zone.list'));
  const cache = await downloads.stats().then(
    (result) => Number.isSafeInteger(result.limit),
    () => false,
  );
  await client.run('ready', {
    cache,
    title: document.title,
    zone: zone.id,
    mode: access.mode,
    editor,
    storage,
  });
}
let project: { version: number; start: string; zones: Record<string, string> };
async function bundledData(id: string) {
  const file = project.zones[id];
  if (typeof file !== 'string') throw Error('Unknown project zone ' + id);
  const r = await fetch(file);
  if (!r.ok) throw Error('Cannot load ' + file);
  return r.blob();
}
export async function startZone() {
  project = parse(await (await fetch('/project.yaml')).text());
  if (project.version !== 1 || !project.start || !project.zones) throw Error('Invalid project.yaml');
  if (!resources.list().length) {
    resources.mount(await foundation());
    resources.mount(projectZones(Object.keys(project.zones), bundledData), { editable: true });
  }
  return loadZone(resources, project.start);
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
    if (!access.can('editor.access')) return loadZone(resources, id);
    const drafts = new Resources();
    drafts.mount(
      projectZones([id], async (key) => {
        if (native) {
          const data = (await (await native).run('zone.load', key)) as string | null;
          return data
            ? (await fetch('data:application/octet-stream;base64,' + data)).blob()
            : bundledData(key);
        }
        const result = await records<RecordData>('readonly', (s) => s.get(key));
        return result?.data ?? bundledData(key);
      }),
      { editable: true },
    );
    return loadZone(drafts, id);
  },
  export(z: Zone, client = true) {
    access.edit('editor.save');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(client ? clientZone(z) : encode(z));
    link.download = z.name + (client ? '' : '.author') + '.inkforge';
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
