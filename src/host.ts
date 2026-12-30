import { parseGateways } from './multiplayer/gateways';
import type { Gateway } from './multiplayer/client';
import type { Session } from './engine/session';
import { decode, encode, forkZone, type Zone } from './engine/world';
import { Resources } from './resources/resolver';
import { projectZones, projectPack, loadZone, clientZone } from './resources/project';
import {
  cachePlayerData,
  registerPlayerDataBackend,
} from './engine/gameplay/localPlayerData';
import { parseLibrary, rememberLibraries, type GameLibrary } from './engine/gameplay/library';
import { syncAllPrefabInstances } from './engine/prefab';
import { foundation } from './resources/foundation';
import {
  loadBundledEngineContent,
  type EngineContentRuntime,
} from './resources/engineContent';
import {
  checkExternalNamespaces,
  discover,
  reference,
  resourceId,
  type Ref,
  type Transport,
} from './resources/catalog';
import {
  evaluateZoneExportPolicy,
  ResourceExportBlockedError,
} from './resources/restrictions';
import { browserCache, DownloadCache, type CacheStats } from './resources/cache';
import { Modes, grants } from './engine/access';
import { soundEngine } from './engine/audio';
import { HotbarManager, browserHotbarBackend } from './engine/gameplay/hotbar';
import { SettingManager, browserSettingsBackend, type ClientSettings } from './settingManager';
import { MiB } from './resources/cache';
import { parse } from 'yaml';
const trusted =
  import.meta.env.VITE_INKFORGE_EDITOR === '1' ||
  (import.meta.env.DEV && import.meta.env.VITE_INKFORGE_EDITOR !== '0');
export const access = new Modes(trusted ? grants : []);
const native = 'NL_PORT' in window ? import('buntralino-client') : undefined;
export const settingsManager = new SettingManager(
  native
    ? {
        async load() {
          return (await (await native).run('settings.load')) as {
            settings: ClientSettings;
            path?: string;
            error?: string;
          };
        },
        async save(text) {
          return (await (await native).run('settings.save', { text })) as { path?: string };
        },
      }
    : browserSettingsBackend(),
);
settingsManager.subscribe(() => {
  soundEngine.enabled = settingsManager.current.gameplay.audioEnabled;
});
export async function loadSettings() {
  const settings = await settingsManager.load();
  soundEngine.enabled = settings.gameplay.audioEnabled;
  await downloads.resize(settings.online.cacheLimitMiB * MiB).catch(() => undefined);
  return settings;
}
export const hotbarManager = new HotbarManager(
  native
    ? {
        async load() {
          const res = await (await native).run('hotbar.load');
          return typeof res === 'string' ? res : null;
        },
        async save(text) {
          await (await native).run('hotbar.save', { text });
        },
      }
    : browserHotbarBackend(),
);
export async function loadHotbars() {
  return hotbarManager.load();
}
registerPlayerDataBackend({
  async load() {
    if (!native) return typeof localStorage !== 'undefined' ? localStorage.getItem('inkforge.playerdata.v1') : null;
    const res = await (await native).run('playerdata.load');
    return typeof res === 'string' ? res : null;
  },
  async save(text) {
    if (!native) {
      if (typeof localStorage !== 'undefined') localStorage.setItem('inkforge.playerdata.v1', text);
      return;
    }
    await (await native).run('playerdata.save', { text });
  },
});
export async function loadPlayerData() {
  if (native) {
    const res = await (await native).run('playerdata.load');
    cachePlayerData(typeof res === 'string' ? res : null);
  } else if (typeof localStorage !== 'undefined') {
    cachePlayerData(localStorage.getItem('inkforge.playerdata.v1'));
  }
}
const GATEWAYS_STORAGE_KEY = 'inkforge.gateways.v1';
export async function gatewayList() {
  const local = native ? await (await native).run('gateways') : null;
  let data: unknown;
  if (typeof local === 'string') {
    data = JSON.parse(local.replace(/^\uFEFF/, ''));
  } else if (!native && typeof localStorage !== 'undefined') {
    const stored = localStorage.getItem(GATEWAYS_STORAGE_KEY);
    data = stored !== null ? JSON.parse(stored) : await (await fetch('/gateways.json')).json();
  } else {
    data = await (await fetch('/gateways.json')).json();
  }
  return parseGateways(data, { allowEmpty: true });
}
export async function saveGatewayList(entries: Gateway[]): Promise<Gateway[]> {
  const validated = parseGateways(entries, { allowEmpty: true });
  const text = JSON.stringify(validated, null, 2) + '\n';
  if (native) {
    await (await native).run('gateways.save', { text });
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem(GATEWAYS_STORAGE_KEY, text);
  }
  return validated;
}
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
export async function ready(session: Session) {
  if (!native) return;
  const client = await native;
  const engineCatalog = resources.catalog('engine:content');
  if (!engineCatalog) {
    throw Error('Bundled engine content is missing; rebuild or reinstall Inkforge');
  }
  const candidates = [...engineCatalog.resources].sort(
    (a, b) => (a.size ?? 0) - (b.size ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const checked = candidates[0];
  if (checked) await resources.read(checked.id);
  const engineContent = {
    revision: engineCatalog.revision,
    resources: engineCatalog.resources.length,
    verified: checked?.id ?? null,
  };
  const editor = access.can('editor.access');
  const storage = !editor || Array.isArray(await client.run('zone.list'));
  const cache = await downloads.stats().then(
    (result) => Number.isSafeInteger(result.limit),
    () => false,
  );
  const verification = (await client.run('ready', {
    cache,
    settings: !settingsManager.error,
    title: document.title,
    zone: session.zone.id,
    mode: access.mode,
    editor,
    storage,
    engineContent,
  })) as {
    testRealm?: string;
    verifyVale?: boolean;
    valePort?: number;
    verifyAuth?: {
      account?: string;
      password?: string;
      plainAccount?: string;
      plainPassword?: string;
      collabAccount?: string;
      collabPassword?: string;
      m4Join?: boolean;
      m4Studio?: boolean;
      m5Join?: boolean;
      contentSlice?: boolean;
    };
  };
  if (verification?.verifyVale) {
    try {
      const { checkValeAnimation, exerciseRealm } = await import('../desktop/verifyRealm');
      const standalone = await checkValeAnimation(session);
      const hosted = verification.testRealm
        ? await exerciseRealm(session, verification.testRealm, editor, downloads, { valePort: verification.valePort })
        : undefined;
      await client.run('multiplayerResult', { standalone, hosted, editor });
    } catch (error) {
      await client.run('multiplayerResult', { error: String(error) });
    }
  } else if (verification?.testRealm) {
    try {
      const result = verification.verifyAuth?.contentSlice
        ? await (await import('../desktop/verifyContent')).exerciseContentJoin(
            session,
            verification.testRealm,
            downloads,
            verification.verifyAuth,
            !editor,
          )
        : verification.verifyAuth?.m5Join
        ? await (await import('../desktop/verifyM5')).exerciseM5Join(
            session,
            verification.testRealm,
            downloads,
            verification.verifyAuth,
          )
        : verification.verifyAuth?.m4Join
          ? await (await import('../desktop/verifyM4')).exerciseM4Join(
              session,
              verification.testRealm,
              downloads,
              verification.verifyAuth,
            )
          : verification.verifyAuth?.m4Studio
            ? await (await import('../desktop/verifyM4Studio')).exerciseM4Studio(
                session,
                verification.testRealm,
                downloads,
                verification.verifyAuth,
              )
            : await (
              await import('../desktop/verifyRealm')
            ).exerciseRealm(
              session,
              verification.testRealm,
              editor,
              downloads,
              verification.verifyAuth,
            );
      await client.run('multiplayerResult', result);
    } catch (error) {
      await client.run('multiplayerResult', { error: String(error) });
    }
  }
}
let project: {
  version: number;
  start: string;
  zones: Record<string, string>;
  packs?: string[];
  templates?: Record<string, string>;
};
async function bundledData(id: string) {
  const file = project.zones[id];
  if (typeof file !== 'string') throw Error('Unknown project zone ' + id);
  const r = await fetch(file);
  if (!r.ok) throw Error('Cannot load ' + file);
  return r.blob();
}
export async function hydrateZoneLibraries(zone: Zone, res: Resources = resources): Promise<GameLibrary[]> {
  if (!zone.libraryRefs?.length) {
    rememberLibraries(zone, []);
    return [];
  }
  const libs: GameLibrary[] = [];
  for (const ref of zone.libraryRefs) {
    if (typeof ref !== 'string' || !ref) continue;
    let lib = await storage.loadLibrary(ref);
    if (!lib) {
      const desc = res.list('library').find((d) => d.id === ref);
      if (desc) {
        try {
          lib = parseLibrary(await (await res.read(desc)).text());
        } catch (err) {
          console.warn('Library ' + ref + ' invalid:', err);
        }
      }
    }
    if (lib) libs.push(lib);
    else console.warn('Library ' + ref + ' unavailable');
  }
  rememberLibraries(zone, libs);
  const synced = syncAllPrefabInstances(zone);
  if (synced.changed) zone.entities = synced.entities;
  return libs;
}
let engineContentLoad: Promise<EngineContentRuntime> | undefined;
export function bundledEngineContent(): Promise<EngineContentRuntime> {
  if (!engineContentLoad) {
    engineContentLoad = loadBundledEngineContent().catch((error) => {
      engineContentLoad = undefined;
      throw error;
    });
  }
  return engineContentLoad;
}
export async function startZone() {
  project = parse(await (await fetch('/project.yaml')).text());
  if (project.version !== 1 || !project.start || !project.zones) throw Error('Invalid project.yaml');
  if (!resources.list().length) {
    resources.mount(await foundation());
    resources.mount((await bundledEngineContent()).collection);
    for (const packUrl of project.packs ?? []) {
      try {
        resources.mount(await projectPack(packUrl));
      } catch (err) {
        console.warn('Pack unavailable:', packUrl, err);
      }
    }
    resources.mount(projectZones(Object.keys(project.zones), bundledData), { editable: true });
  }
  const zone = await loadZone(resources, project.start);
  await hydrateZoneLibraries(zone, resources);
  return zone;
}
type RecordData = { id: string; name: string; data: Blob };
let opening: Promise<IDBDatabase> | undefined;
function database() {
  return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('InkforgeEngine', 3);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('zones')) db.createObjectStore('zones', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('libraries')) db.createObjectStore('libraries', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }));
}
async function storeRecords<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode),
      req = action(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}
async function records<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  return storeRecords('zones', mode, action);
}
export const storage = {
  projectZoneIds() {
    return Object.keys(project?.zones ?? {});
  },
  templates() {
    return Object.keys(project?.templates ?? {});
  },
  async newFromTemplate(name: string) {
    const file = project.templates?.[name];
    if (typeof file !== 'string') throw Error('Unknown template ' + name);
    const response = await fetch(file);
    if (!response.ok) throw Error('Cannot load template ' + file);
    const zone = forkZone(await decode(await response.blob()));
    await hydrateZoneLibraries(zone);
    return zone;
  },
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
    if (!access.can('editor.access')) {
      const zone = await loadZone(resources, id);
      await hydrateZoneLibraries(zone, resources);
      return zone;
    }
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
    const zone = await loadZone(drafts, id);
    await hydrateZoneLibraries(zone, resources);
    return zone;
  },
  export(z: Zone, client = true, exportResources: Resources = resources) {
    access.edit('editor.save');
    if (
      (z.modelRegionResources?.length ?? 0) +
      (z.rigCalibrationResources?.length ?? 0) +
      (z.animationProfileResources?.length ?? 0) +
      (z.representationResources?.length ?? 0) +
      Object.keys(z.imports ?? {}).length
    ) {
      const policy = evaluateZoneExportPolicy(z, (ref) => {
        try {
          return exportResources.describe(ref);
        } catch {
          return undefined;
        }
      });
      if (!policy.allowed) {
        throw new ResourceExportBlockedError(
          policy.blockers[0]?.path[0] ??
            reference({ id: resourceId('project:zones/export'), revision: 'export' }),
          policy,
        );
      }
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(client ? clientZone(z) : encode(z));
    link.download = z.name + (client ? '' : '.author') + '.inkforge';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  },
  listZones() {
    return Object.keys(project?.zones ?? {});
  },
  async listLibraries(): Promise<{ id: string; name?: string }[]> {
    const map = new Map<string, string | undefined>();
    for (const d of resources.list('library')) map.set(d.id, undefined);
    if (native && access.can('editor.access')) {
      const local = (await (await native).run('library.list')) as { id: string; name?: string }[];
      for (const item of local ?? []) map.set(item.id, item.name);
    } else if (!native && typeof indexedDB !== 'undefined') {
      const rows = await storeRecords<{ id: string; name?: string }[]>('libraries', 'readonly', (s) =>
        s.getAll(),
      ).catch(() => []);
      for (const row of rows ?? []) map.set(row.id, row.name);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  },
  async loadLibrary(id: string): Promise<GameLibrary | undefined> {
    if (native && access.can('editor.access')) {
      const raw = (await (await native).run('library.load', id)) as string | null;
      if (raw) return parseLibrary(raw);
    } else if (!native && typeof indexedDB !== 'undefined') {
      const row = await storeRecords<{ id: string; text: string } | undefined>(
        'libraries',
        'readonly',
        (s) => s.get(id),
      ).catch(() => undefined);
      if (row?.text) return parseLibrary(row.text);
    }
    try {
      const blob = await resources.read(id as `${string}:${string}`);
      return parseLibrary(await blob.text());
    } catch {
      return undefined;
    }
  },
  async saveLibrary(id: string, lib: GameLibrary) {
    access.edit('editor.save');
    const text = JSON.stringify({ ...lib, id }, null, 2);
    if (native) {
      await (await native).run('library.save', { id, text });
      return;
    }
    await storeRecords('libraries', 'readwrite', (s) => s.put({ id, name: lib.name, text }));
  },
};
export function downloadTextFile(filename: string, text: string, mime = 'text/yaml') {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: mime }));
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
export function imageData(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
