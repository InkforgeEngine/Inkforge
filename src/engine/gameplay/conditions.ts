type CondEntry = {
  predicate: () => boolean;
  hasValue: boolean;
  lastValue: boolean;
  changed: boolean;
};

type Handler = {
  id: number;
  once: boolean;
  fn: () => void;
};

/**
 * Interval-sampled boolean predicate observer that emits `name:Enter`, `name:Exit`, and `name`.
 * Advanced by `Simulation.step(dt)` so pause/teardown are deterministic.
 */
export class ConditionObserver {
  private entries = new Map<string, CondEntry>();
  private handlers = new Map<string, Handler[]>();
  private nextHandlerId = 1;
  private accumulatorMs = 0;
  private disposed = false;
  intervalMs: number;

  constructor(intervalMs = 250) {
    this.intervalMs = Math.max(1, intervalMs);
  }

  get count(): number {
    return this.entries.size;
  }

  setInterval(ms: number): void {
    if (Number.isFinite(ms) && ms >= 1) this.intervalMs = ms;
  }

  getInterval(): number {
    return this.intervalMs;
  }

  observe(name: string, predicate: () => boolean): void {
    if (!name || typeof predicate !== 'function') return;
    this.entries.set(name, {
      predicate,
      hasValue: false,
      lastValue: false,
      changed: false,
    });
  }

  on(event: string, fn: () => void): () => void {
    if (!event || typeof fn !== 'function') return () => {};
    const id = this.nextHandlerId++;
    let list = this.handlers.get(event);
    if (!list) {
      list = [];
      this.handlers.set(event, list);
    }
    list.push({ id, once: false, fn });
    return () => this.off(event, id);
  }

  once(event: string, fn: () => void): () => void {
    if (!event || typeof fn !== 'function') return () => {};
    const id = this.nextHandlerId++;
    let list = this.handlers.get(event);
    if (!list) {
      list = [];
      this.handlers.set(event, list);
    }
    list.push({ id, once: true, fn });
    return () => this.off(event, id);
  }

  private off(event: string, id: number): void {
    const list = this.handlers.get(event);
    if (!list) return;
    const idx = list.findIndex((h) => h.id === id);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.handlers.delete(event);
  }

  remove(name: string): boolean {
    return this.entries.delete(name);
  }

  is(name: string): boolean {
    return this.entries.get(name)?.lastValue ?? false;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  changed(name: string): boolean {
    return this.entries.get(name)?.changed ?? false;
  }

  reset(name: string): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    entry.hasValue = false;
    entry.lastValue = false;
    entry.changed = false;
  }

  handlerCount(event: string): number {
    return this.handlers.get(event)?.length ?? 0;
  }

  snapshot(): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const [k, v] of this.entries) out[k] = v.lastValue;
    return out;
  }

  clear(): void {
    this.entries.clear();
    this.handlers.clear();
    this.accumulatorMs = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private emit(event: string): void {
    const list = this.handlers.get(event);
    if (!list || list.length === 0) return;
    const snapshot = list.slice();
    for (const h of snapshot) {
      if (h.once) this.off(event, h.id);
      try {
        h.fn();
      } catch {
        // Isolate handler error.
      }
    }
  }

  evaluateNow(name: string): boolean {
    const entry = this.entries.get(name);
    if (!entry) return false;
    let next: boolean;
    try {
      next = Boolean(entry.predicate());
    } catch {
      entry.changed = false;
      return entry.lastValue;
    }

    if (!entry.hasValue) {
      entry.hasValue = true;
      entry.lastValue = next;
      entry.changed = false;
      if (next) this.emit(`${name}:Enter`);
      return next;
    }

    const prev = entry.lastValue;
    entry.changed = prev !== next;
    entry.lastValue = next;
    if (!prev && next) this.emit(`${name}:Enter`);
    else if (prev && !next) this.emit(`${name}:Exit`);
    if (next) this.emit(name);
    return next;
  }

  advance(dtSec: number): void {
    if (this.disposed || this.entries.size === 0 || !Number.isFinite(dtSec) || dtSec <= 0) return;
    this.accumulatorMs += dtSec * 1000;
    if (this.accumulatorMs < this.intervalMs) return;
    this.accumulatorMs %= this.intervalMs;
    const names = [...this.entries.keys()];
    for (const name of names) {
      if (this.entries.has(name)) this.evaluateNow(name);
    }
  }
}

export class ConditionManager {
  readonly defaultObserver = new ConditionObserver(250);
  private dedicated = new Map<number, ConditionObserver>();
  private nextId = 1;

  create(intervalMs = 250): { id: number; observer: ConditionObserver } {
    const id = this.nextId++;
    const observer = new ConditionObserver(intervalMs);
    this.dedicated.set(id, observer);
    return { id, observer };
  }

  get(id: number): ConditionObserver | undefined {
    return this.dedicated.get(id);
  }

  dispose(id: number): boolean {
    const obs = this.dedicated.get(id);
    if (!obs) return false;
    obs.dispose();
    return this.dedicated.delete(id);
  }

  advance(dtSec: number): void {
    this.defaultObserver.advance(dtSec);
    for (const [id, obs] of [...this.dedicated.entries()]) {
      if (obs.isDisposed) this.dedicated.delete(id);
      else obs.advance(dtSec);
    }
  }

  clear(): void {
    this.defaultObserver.clear();
    for (const obs of this.dedicated.values()) obs.dispose();
    this.dedicated.clear();
  }
}
