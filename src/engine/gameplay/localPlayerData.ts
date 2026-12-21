import { PlayerDataStore, type PlayerDataScope } from './playerData';

export const PLAYER_DATA_KEY = 'inkforge.playerdata.v1';

export type ActorSections = Record<string, unknown>;

export type LocalPlayerDataDocument = {
  version: 1;
  realm: Record<string, ActorSections>;
  worlds: Record<string, Record<string, ActorSections>>;
};

export function emptyPlayerDataDocument(): LocalPlayerDataDocument {
  return { version: 1, realm: {}, worlds: {} };
}

export function parsePlayerDataDocument(raw: string | null | undefined): LocalPlayerDataDocument {
  if (!raw) return emptyPlayerDataDocument();
  try {
    const parsed = JSON.parse(raw) as Partial<LocalPlayerDataDocument>;
    if (!parsed || parsed.version !== 1 || typeof parsed !== 'object') return emptyPlayerDataDocument();
    return {
      version: 1,
      realm: isBucket(parsed.realm) ? parsed.realm : {},
      worlds: isWorlds(parsed.worlds) ? parsed.worlds : {},
    };
  } catch {
    return emptyPlayerDataDocument();
  }
}

function isSections(value: unknown): value is ActorSections {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isBucket(value: unknown): value is Record<string, ActorSections> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every(isSections);
}

function isWorlds(value: unknown): value is Record<string, Record<string, ActorSections>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every(isBucket);
}

function snapshot(store: PlayerDataStore, scope: PlayerDataScope) {
  const out: Record<string, ActorSections> = {};
  for (const actor of store.listActors(scope)) {
    const sections = store.exportActor(actor, scope);
    if (Object.keys(sections).length) out[actor] = sections;
  }
  return out;
}

function hydrate(store: PlayerDataStore, bucket: Record<string, ActorSections>, scope: PlayerDataScope) {
  for (const actor of store.listActors(scope)) store.evictActor(actor, scope);
  for (const [actor, sections] of Object.entries(bucket)) store.hydrateActor(actor, sections, scope);
}

/** Write the live store into the document. World data is stored only under `zoneId`. */
export function captureLocalDocument(
  store: PlayerDataStore,
  doc: LocalPlayerDataDocument,
  zoneId: string,
): LocalPlayerDataDocument {
  return {
    version: 1,
    realm: snapshot(store, 'realm'),
    worlds: { ...doc.worlds, [zoneId]: snapshot(store, 'world') },
  };
}

/** Load realm data plus the world bucket for one zone. Other zones stay in the document only. */
export function hydrateLocalDocument(
  doc: LocalPlayerDataDocument,
  zoneId: string,
  store = new PlayerDataStore(),
) {
  hydrate(store, doc.realm, 'realm');
  hydrate(store, doc.worlds[zoneId] ?? {}, 'world');
  return store;
}

/**
 * Move the store onto another zone id.
 * Realm data is kept. World data from the previous zone is not visible afterwards.
 */
export function swapWorldScope(
  store: PlayerDataStore,
  doc: LocalPlayerDataDocument,
  fromZone: string,
  toZone: string,
) {
  const saved = captureLocalDocument(store, doc, fromZone);
  hydrateLocalDocument(saved, toZone, store);
  return saved;
}

type Backend = {
  load(): string | null | Promise<string | null>;
  save(text: string): void | Promise<void>;
};

let backend: Backend | undefined;
let cached: string | null | undefined;

export function registerPlayerDataBackend(next: Backend) {
  backend = next;
}

export function cachePlayerData(text: string | null) {
  cached = text;
}

export function readCachedPlayerData() {
  if (cached !== undefined) return cached;
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(PLAYER_DATA_KEY);
  } catch {
    return null;
  }
  return null;
}

export function loadCachedDocument() {
  return parsePlayerDataDocument(readCachedPlayerData());
}

export function saveLocalDocument(doc: LocalPlayerDataDocument) {
  const text = JSON.stringify(doc);
  cached = text;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(PLAYER_DATA_KEY, text);
  } catch {
    // Browser storage can be unavailable in tests and private modes.
  }
  try {
    const result = backend?.save(text);
    if (result && typeof (result as Promise<void>).catch === 'function') {
      void (result as Promise<void>).catch(() => undefined);
    }
  } catch {
    // Persistence is best-effort. The in-memory store remains authoritative.
  }
}
