export type GameKeyState = 'normal' | 'burned' | 'consumed';

export interface GameKeySnapshot {
  id: string;
  name: string;
  description: string;
  state: GameKeyState;
  value: unknown;
  reserved: boolean;
}

export interface GameKeyPersistenceAdapter {
  loadAll(): {
    name: string;
    id: string;
    state: GameKeyState;
    valueJson: string | null;
    description: string;
  }[];
  save(entry: {
    name: string;
    id: string;
    state: GameKeyState;
    valueJson: string | null;
    description: string;
  }): void;
}

type KeyRecord = {
  id: string;
  name: string;
  description: string;
  state: GameKeyState;
  value: unknown;
  reserved: boolean;
  onChanged: Map<number, (newValue: unknown, oldValue: unknown) => void>;
  onBurned: Map<number, (value: unknown) => void>;
  onConsumed: Map<number, () => void>;
};

function normalizeName(name: string): string {
  return name.trim();
}

function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * prime);
  }
  return hash.toString(16).padStart(16, '0');
}

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Persistent named world state keys with atomic `normal` / `burned` / `consumed` lifecycle.
 * `Create` is idempotent so reloading scripts never overwrites existing state or revives spent keys.
 */
export class GameKeyStore {
  private byName = new Map<string, KeyRecord>();
  private byId = new Map<string, KeyRecord>();
  private nextSubId = 1;
  private adapter?: GameKeyPersistenceAdapter;

  constructor(adapter?: GameKeyPersistenceAdapter) {
    this.adapter = adapter;
    if (adapter) {
      for (const row of adapter.loadAll()) {
        const name = normalizeName(row.name);
        if (!name) continue;
        let value: unknown = undefined;
        if (row.state !== 'consumed' && row.valueJson !== null) {
          try {
            value = JSON.parse(row.valueJson);
          } catch {
            value = undefined;
          }
        }
        const rec: KeyRecord = {
          id: row.id || fnv1a64Hex(name.toLowerCase()),
          name,
          description: row.description || '',
          state: row.state,
          value,
          reserved: false,
          onChanged: new Map(),
          onBurned: new Map(),
          onConsumed: new Map(),
        };
        this.byName.set(name.toLowerCase(), rec);
        this.byId.set(rec.id, rec);
      }
    }
  }

  private persist(rec: KeyRecord): void {
    if (!this.adapter) return;
    this.adapter.save({
      name: rec.name,
      id: rec.id,
      state: rec.state,
      valueJson: rec.state === 'consumed' || rec.value === undefined ? null : JSON.stringify(rec.value),
      description: rec.description,
    });
  }

  private snapshotOf(rec: KeyRecord): GameKeySnapshot {
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      state: rec.state,
      value: rec.state === 'consumed' ? undefined : cloneValue(rec.value),
      reserved: rec.reserved,
    };
  }

  create(
    name: string,
    initialValue?: unknown,
    opts?: string | { description?: string },
  ): GameKeySnapshot {
    const clean = normalizeName(name);
    if (!clean) throw Error('GameKey name must be non-empty');
    const lookup = clean.toLowerCase();
    const existing = this.byName.get(lookup);
    if (existing) return this.snapshotOf(existing);

    const description = typeof opts === 'string' ? opts : (opts?.description ?? '');
    const id = fnv1a64Hex(lookup);
    const rec: KeyRecord = {
      id,
      name: clean,
      description,
      state: 'normal',
      value: initialValue === undefined ? undefined : cloneValue(initialValue),
      reserved: false,
      onChanged: new Map(),
      onBurned: new Map(),
      onConsumed: new Map(),
    };
    this.byName.set(lookup, rec);
    this.byId.set(id, rec);
    this.persist(rec);
    return this.snapshotOf(rec);
  }

  get(name: string): GameKeySnapshot | undefined {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    return rec ? this.snapshotOf(rec) : undefined;
  }

  getById(id: string): GameKeySnapshot | undefined {
    const rec = this.byId.get(id);
    return rec ? this.snapshotOf(rec) : undefined;
  }

  has(name: string): boolean {
    return this.byName.has(normalizeName(name).toLowerCase());
  }

  list(): GameKeySnapshot[] {
    return [...this.byName.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((rec) => this.snapshotOf(rec));
  }

  setValue(name: string, value: unknown): { ok: true } | { ok: false; error: string } {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    if (!rec) return { ok: false, error: `Unknown GameKey: ${name}` };
    if (rec.reserved) return { ok: false, error: `GameKey "${rec.name}" is reserved` };
    if (rec.state !== 'normal') return { ok: false, error: `GameKey "${rec.name}" is ${rec.state}` };

    const oldValue = cloneValue(rec.value);
    const nextValue = value === undefined ? undefined : cloneValue(value);
    rec.value = nextValue;
    this.persist(rec);
    for (const cb of [...rec.onChanged.values()]) {
      try {
        cb(cloneValue(nextValue), cloneValue(oldValue));
      } catch {
        // Isolate subscriber error.
      }
    }
    return { ok: true };
  }

  burn(
    name: string,
    callback?: (value: unknown) => unknown,
  ): { ok: true; result: unknown } | { ok: false; error: string } {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    if (!rec) return { ok: false, error: `Unknown GameKey: ${name}` };
    if (rec.reserved) return { ok: false, error: `GameKey "${rec.name}" is reserved` };
    if (rec.state !== 'normal') return { ok: false, error: `GameKey "${rec.name}" is ${rec.state}` };

    rec.reserved = true;
    let result: unknown = undefined;
    try {
      if (callback) result = callback(cloneValue(rec.value));
    } catch (err) {
      rec.reserved = false;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    rec.state = 'burned';
    rec.reserved = false;
    this.persist(rec);
    for (const cb of [...rec.onBurned.values()]) {
      try {
        cb(cloneValue(rec.value));
      } catch {
        // Isolate subscriber error.
      }
    }
    return { ok: true, result };
  }

  consume(
    name: string,
    callback?: (value: unknown) => unknown,
  ): { ok: true; payload: unknown } | { ok: false; error: string } {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    if (!rec) return { ok: false, error: `Unknown GameKey: ${name}` };
    if (rec.reserved) return { ok: false, error: `GameKey "${rec.name}" is reserved` };
    if (rec.state !== 'normal') return { ok: false, error: `GameKey "${rec.name}" is ${rec.state}` };

    const captured = cloneValue(rec.value);
    rec.reserved = true;
    let result: unknown = captured;
    try {
      if (callback) result = callback(cloneValue(captured));
    } catch (err) {
      rec.reserved = false;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    rec.state = 'consumed';
    rec.value = undefined;
    rec.reserved = false;
    this.persist(rec);
    for (const cb of [...rec.onConsumed.values()]) {
      try {
        cb();
      } catch {
        // Isolate subscriber error.
      }
    }
    return { ok: true, payload: result };
  }

  onChanged(name: string, cb: (newValue: unknown, oldValue: unknown) => void): () => void {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    if (!rec) return () => {};
    const id = this.nextSubId++;
    rec.onChanged.set(id, cb);
    return () => {
      rec.onChanged.delete(id);
    };
  }

  onBurned(name: string, cb: (value: unknown) => void): () => void {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    if (!rec) return () => {};
    const id = this.nextSubId++;
    rec.onBurned.set(id, cb);
    return () => {
      rec.onBurned.delete(id);
    };
  }

  onConsumed(name: string, cb: () => void): () => void {
    const rec = this.byName.get(normalizeName(name).toLowerCase());
    if (!rec) return () => {};
    const id = this.nextSubId++;
    rec.onConsumed.set(id, cb);
    return () => {
      rec.onConsumed.delete(id);
    };
  }

  clear(): void {
    this.byName.clear();
    this.byId.clear();
  }
}
