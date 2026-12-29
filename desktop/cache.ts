import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { updateCache, type CacheAction, type CacheStore } from '../src/resources/cache';

export function diskCache(path: string) {
  const db = new Database(path, { create: true, strict: true });
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, value BLOB)',
  );
  const get = db.query<{ value: Uint8Array }, [string]>('SELECT value FROM blobs WHERE id=?');
  const put = db.query('INSERT OR REPLACE INTO blobs VALUES (?,?)');
  const drop = db.query('DELETE FROM blobs WHERE id=?');
  const readIndex = () => {
    const header = get.get('index');
    return header ? JSON.parse(new TextDecoder().decode(header.value)) : undefined;
  };
  const transact = db.transaction((action: CacheAction, bytes?: Uint8Array) => {
    const change = updateCache(readIndex(), action);
    for (const key of change.remove) drop.run(key);
    if (change.write && action.op === 'put') put.run(action.key, bytes!);
    const mutated =
      change.read ||
      change.write ||
      change.remove.length > 0 ||
      action.op === 'resize' ||
      action.op === 'clear';
    if (mutated) put.run('index', Buffer.from(JSON.stringify(change.index)));
    const hit = change.read && action.op === 'get' ? get.get(action.key) : null;
    return {
      stats: change.stats,
      removed: change.remove.length,
      data: hit ? new Blob([Buffer.from(hit.value)]) : undefined,
    };
  });
  const store: CacheStore = async (action) => {
    if (action.op === 'stats' || action.op === 'get') {
      const change = updateCache(readIndex(), action);
      if (action.op === 'stats' || (!change.read && change.remove.length === 0)) {
        return { ...change.stats, data: undefined };
      }
    }
    const result = transact.immediate(
      action,
      action.op === 'put' ? new Uint8Array(await action.data.arrayBuffer()) : undefined,
    );
    if (result.removed > 0) db.exec('PRAGMA incremental_vacuum');
    return { ...result.stats, data: result.data };
  };
  return { store, close: () => db.close() };
}
export function cacheHandler(root = join(homedir(), 'InkforgeEngine', 'Cache')) {
  let disk: ReturnType<typeof diskCache> | undefined;
  return async (request: any) => {
    if (!disk) {
      mkdirSync(root, { recursive: true });
      disk = diskCache(join(root, 'downloads.sqlite'));
    }
    if (!['stats', 'resize', 'clear', 'get', 'put', 'delete'].includes(request.op))
      throw Error('Invalid cache operation');
    const action =
      request.op === 'put'
        ? { op: 'put', key: request.key, data: new Blob([Buffer.from(request.data, 'base64')]) }
        : request;
    const { data, ...stats } = await disk.store(action);
    return data ? { ...stats, data: Buffer.from(await data.arrayBuffer()).toString('base64') } : stats;
  };
}
