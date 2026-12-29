import { sha256, type Descriptor } from './catalog';

export const MiB = 1024 * 1024;
export type CacheIndex = { limit: number; items: { key: string; size: number }[] };
export type CacheAction =
  | { op: 'stats' | 'clear' }
  | { op: 'resize'; limit: number }
  | { op: 'get' | 'delete'; key: string }
  | { op: 'put'; key: string; data: Blob };
export type CacheStats = { limit: number; used: number; count: number };
export type CacheResult = CacheStats & { data?: Blob };
export type CacheStore = (action: CacheAction) => Promise<CacheResult>;

/** Oldest first. Apply the new index and its blob mutations in one storage transaction. */
export function updateCache(index: CacheIndex = { limit: 256 * MiB, items: [] }, action: CacheAction) {
  let { limit, items } = index;
  const remove: string[] = [];
  if ('key' in action && !/^[0-9a-f]{64}$/.test(action.key)) throw Error('Invalid cache digest');
  if (action.op === 'resize') {
    if (!Number.isSafeInteger(action.limit) || action.limit < 0 || action.limit > 16384 * MiB)
      throw Error('Cache limit must be 0–16384 MiB');
    limit = action.limit;
  }
  if (action.op === 'clear') {
    for (const item of items) remove.push(item.key);
    items = [];
  }
  let read = false,
    write = false;
  if ('key' in action) {
    const item = items.find((i) => i.key === action.key);
    if (item) {
      items = items.filter((i) => i !== item);
      if (action.op === 'get') {
        items.push(item);
        read = true;
      } else remove.push(action.key);
    }
    if (action.op === 'put' && action.data.size > 0 && action.data.size <= limit) {
      items.push({ key: action.key, size: action.data.size });
      write = true;
    }
  }
  let used = items.reduce((sum, item) => sum + item.size, 0);
  let first = 0;
  while (used > limit || items.length - first > 16384) {
    used -= items[first].size;
    remove.push(items[first++].key);
  }
  items = items.slice(first);
  return { index: { limit, items }, remove, read, write, stats: { used, limit, count: items.length } };
}
export function browserCache(): CacheStore {
  let opening: Promise<IDBDatabase> | undefined;
  return async (action) => {
    const db = await (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('InkforgeDownloads', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('cache');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
    return new Promise<CacheResult>((resolve, reject) => {
      const tx = db.transaction('cache', 'readwrite'),
        store = tx.objectStore('cache');
      const request = store.get('index');
      let result: CacheResult;
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve(result);
      request.onsuccess = () => {
        try {
          const change = updateCache(request.result, action);
          result = change.stats;
          for (const key of change.remove) store.delete(key);
          if (change.read && action.op === 'get') {
            const get = store.get(action.key);
            get.onsuccess = () => {
              result.data = get.result;
            };
          }
          if (change.write && action.op === 'put') store.put(action.data, action.key);
          if (action.op !== 'stats') store.put(change.index, 'index');
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    });
  };
}
export class DownloadCache {
  private inflight = new Map<string, { promise: Promise<Blob>; waiters: number }>();
  private generation = 0;
  constructor(private store: CacheStore) {}
  stats() {
    return this.store({ op: 'stats' });
  }
  resize(limit: number) {
    return this.store({ op: 'resize', limit });
  }
  clear() {
    this.generation++;
    return this.store({ op: 'clear' });
  }
  async getRaw(key: string): Promise<Blob | undefined> {
    if (!/^[0-9a-f]{64}$/.test(key)) return undefined;
    const cached = await this.store({ op: 'get', key }).catch(() => undefined);
    if (!cached?.data) return undefined;
    if ((await sha256(cached.data)) === key) return cached.data;
    await this.store({ op: 'delete', key }).catch(() => undefined);
    return undefined;
  }
  async putRaw(key: string, data: Blob): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(key)) return;
    if ((await sha256(data)) !== key) return;
    await this.store({ op: 'put', key, data }).catch(() => undefined);
  }
  async fetch(d: Descriptor, download: () => Promise<Blob>, deadlineMs = 60_000) {
    if (!d.sha256 || d.size === undefined || d.audience !== 'client')
      throw Error('Expected published client resource');
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1)
      throw Error('Download deadline must be a positive safe integer');
    const key = d.sha256;
    let active = this.inflight.get(key);
    if (!active) {
      active = { promise: this.load(d, key, download), waiters: 0 };
      this.inflight.set(key, active);
    }
    active.waiters++;
    const flight = active.promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const hit = await Promise.race([
        flight,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error(`Download timed out after ${deadlineMs} ms`)), deadlineMs);
        }),
      ]);
      if (hit.size !== d.size) throw Error('Size mismatch ' + d.id);
      return hit;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      active.waiters--;
      if (active.waiters === 0 && this.inflight.get(key) === active) this.inflight.delete(key);
    }
  }
  private async load(d: Descriptor, key: string, download: () => Promise<Blob>) {
    const generation = this.generation;
    const cached = await this.store({ op: 'get', key }).catch(() => undefined);
    if (cached?.data) {
      if (cached.data.size === d.size && (await sha256(cached.data)) === key) return cached.data;
      await this.store({ op: 'delete', key }).catch(() => undefined);
    }
    const data = await download();
    if (data.size !== d.size) throw Error('Size mismatch ' + d.id);
    if ((await sha256(data)) !== key) throw Error('Hash mismatch ' + d.id);
    // Persistence is optional, including when browser storage is exhausted.
    if (cached && data.size <= cached.limit && generation === this.generation)
      await this.store({ op: 'put', key, data }).catch(() => undefined);
    return data;
  }
}
