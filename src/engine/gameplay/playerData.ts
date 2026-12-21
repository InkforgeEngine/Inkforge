export type PlayerDataScope = 'realm' | 'world';

export interface PlayerDataPersistenceAdapter {
  loadAll(): { actorKey: string; actorId: string; section: string; valueJson: string }[];
  save(actorKey: string, actorId: string, section: string, valueJson: string): void;
  remove(actorKey: string, section?: string): void;
}

export type PlayerDataChangeListener = (
  actorId: string,
  section: string,
  newValue: unknown,
  oldValue: unknown,
  scope: PlayerDataScope,
) => void;

type ActorBucket = {
  actorId: string;
  sections: Map<string, unknown>;
};

export function normalizeActorId(actorId: string): string {
  if (typeof actorId !== 'string') return '';
  return actorId.trim();
}

function actorBucketKey(actorId: string): string {
  return normalizeActorId(actorId).toLowerCase();
}

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Dual-scope, schema-free per-actor key/value store:
 * - `'realm'` (default): player/character data that travels across zones/servers via Gateway lease.
 * - `'world'`: world-local actor, container, NPC, or zone-specific state persisted in the world DB.
 */
export class PlayerDataStore {
  private buckets: Record<PlayerDataScope, Map<string, ActorBucket>> = {
    realm: new Map(),
    world: new Map(),
  };
  private listeners = new Map<number, { scope?: PlayerDataScope; cb: PlayerDataChangeListener }>();
  private nextListenerId = 1;
  private worldAdapter?: PlayerDataPersistenceAdapter;

  constructor(worldAdapter?: PlayerDataPersistenceAdapter) {
    this.worldAdapter = worldAdapter;
    if (worldAdapter) {
      for (const row of worldAdapter.loadAll()) {
        try {
          const parsed = JSON.parse(row.valueJson);
          let bucket = this.buckets.world.get(row.actorKey);
          if (!bucket) {
            bucket = { actorId: row.actorId || row.actorKey, sections: new Map() };
            this.buckets.world.set(row.actorKey, bucket);
          }
          bucket.sections.set(row.section, parsed);
        } catch {
          // Ignore corrupt rows on startup.
        }
      }
    }
  }

  normalizeActorId(actorId: string): string {
    return normalizeActorId(actorId);
  }

  private resolveScope(scope?: PlayerDataScope): PlayerDataScope {
    return scope === 'world' ? 'world' : 'realm';
  }

  private notify(
    actorId: string,
    section: string,
    newValue: unknown,
    oldValue: unknown,
    scope: PlayerDataScope,
  ): void {
    const snapshot = [...this.listeners.values()];
    for (const entry of snapshot) {
      if (entry.scope && entry.scope !== scope) continue;
      try {
        entry.cb(actorId, section, cloneValue(newValue), cloneValue(oldValue), scope);
      } catch {
        // Listener errors are isolated.
      }
    }
  }

  get(actorId: string, section?: string, scope?: PlayerDataScope): unknown {
    const key = actorBucketKey(actorId);
    if (!key) return section === undefined ? {} : undefined;
    const s = this.resolveScope(scope);
    const bucket = this.buckets[s].get(key);
    if (!bucket) return section === undefined ? {} : undefined;
    if (section === undefined) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of bucket.sections) out[k] = cloneValue(v);
      return out;
    }
    if (!bucket.sections.has(section)) return undefined;
    return cloneValue(bucket.sections.get(section));
  }

  set(actorId: string, section: string, value: unknown, scope?: PlayerDataScope): boolean {
    const canonical = normalizeActorId(actorId);
    if (!canonical || typeof section !== 'string' || !section.trim()) return false;
    const key = canonical.toLowerCase();
    const s = this.resolveScope(scope);
    const sec = section.trim();

    if (value === undefined || value === null) {
      return this.delete(canonical, sec, s);
    }

    const cloned = cloneValue(value);
    let bucket = this.buckets[s].get(key);
    const oldValue = bucket?.sections.has(sec) ? cloneValue(bucket.sections.get(sec)) : undefined;
    if (!bucket) {
      bucket = { actorId: canonical, sections: new Map() };
      this.buckets[s].set(key, bucket);
    } else {
      bucket.actorId = canonical;
    }
    bucket.sections.set(sec, cloned);
    if (s === 'world' && this.worldAdapter) {
      this.worldAdapter.save(key, bucket.actorId, sec, JSON.stringify(cloned));
    }
    this.notify(bucket.actorId, sec, cloned, oldValue, s);
    return true;
  }

  patch(
    actorId: string,
    section: string,
    patchObj: Record<string, unknown>,
    scope?: PlayerDataScope,
  ): Record<string, unknown> {
    const canonical = normalizeActorId(actorId);
    if (!canonical || typeof section !== 'string' || !section.trim() || !isPlainObject(patchObj)) {
      return {};
    }
    const s = this.resolveScope(scope);
    const current = this.get(canonical, section, s);
    const merged: Record<string, unknown> = isPlainObject(current) ? { ...current } : {};
    for (const [k, v] of Object.entries(patchObj)) {
      if (v === undefined || v === null) delete merged[k];
      else merged[k] = cloneValue(v);
    }
    this.set(canonical, section, merged, s);
    return cloneValue(merged);
  }

  delete(actorId: string, section?: string, scope?: PlayerDataScope): boolean {
    const key = actorBucketKey(actorId);
    if (!key) return false;
    const s = this.resolveScope(scope);
    const bucket = this.buckets[s].get(key);
    if (!bucket) return false;

    if (section === undefined) {
      const removed = [...bucket.sections.entries()];
      this.buckets[s].delete(key);
      if (s === 'world' && this.worldAdapter) this.worldAdapter.remove(key);
      for (const [sec, oldVal] of removed) {
        this.notify(bucket.actorId, sec, undefined, oldVal, s);
      }
      return true;
    }

    const sec = section.trim();
    if (!bucket.sections.has(sec)) return false;
    const oldVal = bucket.sections.get(sec);
    bucket.sections.delete(sec);
    if (bucket.sections.size === 0) this.buckets[s].delete(key);
    if (s === 'world' && this.worldAdapter) this.worldAdapter.remove(key, sec);
    this.notify(bucket.actorId, sec, undefined, oldVal, s);
    return true;
  }

  has(actorId: string, section?: string, scope?: PlayerDataScope): boolean {
    const key = actorBucketKey(actorId);
    if (!key) return false;
    const s = this.resolveScope(scope);
    const bucket = this.buckets[s].get(key);
    if (!bucket) return false;
    return section === undefined ? bucket.sections.size > 0 : bucket.sections.has(section.trim());
  }

  listActors(scope?: PlayerDataScope): string[] {
    const s = this.resolveScope(scope);
    return [...this.buckets[s].values()].map((b) => b.actorId).sort();
  }

  listSections(actorId: string, scope?: PlayerDataScope): string[] {
    const key = actorBucketKey(actorId);
    if (!key) return [];
    const s = this.resolveScope(scope);
    const bucket = this.buckets[s].get(key);
    if (!bucket) return [];
    return [...bucket.sections.keys()].sort();
  }

  onChanged(cb: PlayerDataChangeListener, scope?: PlayerDataScope): () => void {
    const id = this.nextListenerId++;
    this.listeners.set(id, { scope, cb });
    return () => {
      this.listeners.delete(id);
    };
  }

  /**
   * Atomically transfers a positive finite numeric balance between two actors within the same scope.
   * Rejects insufficient balances, same-actor transfers, NaN/Inf, and non-exact IEEE-754 arithmetic.
   */
  transfer(
    fromActor: string,
    toActor: string,
    section: string,
    resource: string,
    amount: number,
    scope?: PlayerDataScope,
  ): boolean {
    const fromCanon = normalizeActorId(fromActor);
    const toCanon = normalizeActorId(toActor);
    if (!fromCanon || !toCanon || !section?.trim() || !resource?.trim()) return false;
    const fromKey = fromCanon.toLowerCase();
    const toKey = toCanon.toLowerCase();
    if (fromKey === toKey) return false;
    if (!isFiniteNumber(amount) || amount <= 0) return false;

    const s = this.resolveScope(scope);
    const sec = section.trim();
    const res = resource.trim();

    const fromRaw = this.get(fromCanon, sec, s);
    if (!isPlainObject(fromRaw)) return false;
    const fromBal = fromRaw[res];
    if (!isFiniteNumber(fromBal) || fromBal < amount) return false;

    const toRaw = this.get(toCanon, sec, s);
    const toMap = isPlainObject(toRaw) ? toRaw : {};
    const toBal = toMap[res] === undefined ? 0 : toMap[res];
    if (!isFiniteNumber(toBal)) return false;

    const nextFrom = fromBal - amount;
    const nextTo = toBal + amount;
    if (!Number.isFinite(nextFrom) || !Number.isFinite(nextTo)) return false;
    if (fromBal - nextFrom !== amount || nextTo - toBal !== amount) return false;

    const fromUpdated: Record<string, unknown> = { ...fromRaw, [res]: nextFrom };
    const toUpdated: Record<string, unknown> = { ...toMap, [res]: nextTo };

    let fromBucket = this.buckets[s].get(fromKey)!;
    let toBucket = this.buckets[s].get(toKey);
    if (!toBucket) {
      toBucket = { actorId: toCanon, sections: new Map() };
      this.buckets[s].set(toKey, toBucket);
    }

    fromBucket.sections.set(sec, fromUpdated);
    toBucket.sections.set(sec, toUpdated);
    if (s === 'world' && this.worldAdapter) {
      this.worldAdapter.save(fromKey, fromBucket.actorId, sec, JSON.stringify(fromUpdated));
      this.worldAdapter.save(toKey, toBucket.actorId, sec, JSON.stringify(toUpdated));
    }

    this.notify(fromBucket.actorId, sec, fromUpdated, fromRaw, s);
    this.notify(toBucket.actorId, sec, toUpdated, toRaw ?? {}, s);
    return true;
  }

  /** Replace an actor's in-memory bucket (used when hydrating a player's realm lease from Gateway). */
  hydrateActor(
    actorId: string,
    sections: Record<string, unknown> | undefined,
    scope: PlayerDataScope = 'realm',
  ): void {
    const canonical = normalizeActorId(actorId);
    if (!canonical) return;
    const key = canonical.toLowerCase();
    const map = new Map<string, unknown>();
    if (sections && isPlainObject(sections)) {
      for (const [sec, val] of Object.entries(sections)) {
        if (val !== undefined && val !== null) map.set(sec, cloneValue(val));
      }
    }
    this.buckets[scope].set(key, { actorId: canonical, sections: map });
  }

  /** Snapshot all sections for an actor (used on save / transfer / release of a realm lease). */
  exportActor(actorId: string, scope: PlayerDataScope = 'realm'): Record<string, unknown> {
    const key = actorBucketKey(actorId);
    if (!key) return {};
    const bucket = this.buckets[scope].get(key);
    if (!bucket) return {};
    const out: Record<string, unknown> = {};
    for (const [sec, val] of bucket.sections) out[sec] = cloneValue(val);
    return out;
  }

  /** Evict an actor from memory without firing delete persistence (used on detach after snapshotting). */
  evictActor(actorId: string, scope: PlayerDataScope = 'realm'): void {
    const key = actorBucketKey(actorId);
    if (!key) return;
    this.buckets[scope].delete(key);
  }

  clear(): void {
    this.buckets.realm.clear();
    this.buckets.world.clear();
    this.listeners.clear();
  }
}
