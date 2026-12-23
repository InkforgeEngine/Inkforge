/**
 * Bounded pooled navigation workers.
 *
 * A module-level pool bounds how many navigation worker threads exist across
 * zones while still letting each ACTIVE `Nav` lease a worker:
 *
 * - `acquirePooledNavigationWorker()` reuses an idle worker or spawns one while
 *   the pool is below its cap (default 4, `INK_NAV_WORKER_CAP` override);
 * - returning a wrapper's `terminate()` (called by the Nav worker lifecycle on
 *   dispose, failure recovery, or idle release when the Nav has no queued or
 *   in-flight work) releases the underlying worker back to the pool instead of
 *   killing it;
 * - a Nav with outstanding work lazily re-acquires a worker on its next
 *   dispatch/tick after an idle release, so availability tracks outstanding
 *   work rather than the Nav/zone lifetime;
 * - when the cap is exhausted acquisition returns `undefined`, so a Nav using
 *   `generation: 'auto'` falls back to inline generation silently.
 *
 * Messages are passed through unchanged except for a per-lease revision offset
 * added to revisions posted to the worker and removed on inbound messages.
 * The offset isolates a reused worker's late responses from a previous lease
 * from the new Nav's queue (a stale tile result/error can then never alter the
 * new Nav's in-flight accounting), and a broken worker is retired rather than
 * pooled.
 */
import { createNavigationWorker } from './worker-protocol';

const DEFAULT_WORKER_CAP = 4;
/**
 * Revision spacing between leases. Nav geometry revisions start at 0 and are
 * counted in invalidations; keeping each lease inside its own block guarantees
 * a previous lease's echoed revision can never alias the current one.
 */
const REVISION_BLOCK = 1 << 24;

type RawWorker = {
  onmessage: ((event: MessageEvent) => unknown) | null;
  onerror: ((event: ErrorEvent) => unknown) | null;
  onmessageerror: ((event: MessageEvent) => unknown) | null;
  postMessage(message: unknown, options?: { transfer?: unknown[] }): void;
  terminate(): void;
  unref?: () => void;
  ref?: () => void;
};

type PoolEntry = {
  raw: RawWorker;
  idle: boolean;
  broken: boolean;
  retired: boolean;
  lease?: PooledWorkerHandle;
};

const pool: PoolEntry[] = [];
let createdCount = 0;
let leaseSeq = 0;

function envCap(): number {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const raw = proc?.env?.INK_NAV_WORKER_CAP;
  if (raw === undefined || raw === '') return DEFAULT_WORKER_CAP;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_WORKER_CAP;
  return Math.floor(value);
}

/** Effective worker pool cap (env override or default 4). */
export function navigationWorkerPoolCap(): number {
  return envCap();
}

function retireEntry(entry: PoolEntry): void {
  if (entry.retired) return;
  entry.retired = true;
  entry.broken = true;
  entry.idle = false;
  const idx = pool.indexOf(entry);
  if (idx >= 0) pool.splice(idx, 1);
  const raw = entry.raw;
  try {
    raw.onmessage = null;
    raw.onerror = null;
    raw.onmessageerror = null;
    raw.terminate();
  } catch {
    // Termination must never fail pooling/cleanup.
  }
}

class PooledWorkerHandle {
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onerror: ((event: ErrorEvent) => unknown) | null = null;
  onmessageerror: ((event: MessageEvent) => unknown) | null = null;
  private released = false;
  private readonly base: number;

  constructor(
    private readonly entry: PoolEntry,
    base: number,
  ) {
    this.base = base;
    entry.lease = this;
  }

  attach(): void {
    const raw = this.entry.raw;
    raw.onmessage = (event: MessageEvent) => this.handleInbound(event);
    raw.onerror = (event: ErrorEvent) => {
      // A worker transport error means it is not safe to reuse.
      retireEntry(this.entry);
      if (!this.released) this.onerror?.(event);
    };
    raw.onmessageerror = (event: MessageEvent) => {
      retireEntry(this.entry);
      if (!this.released) this.onmessageerror?.(event);
    };
    try {
      raw.ref?.();
    } catch {
      // ref is an optimization only.
    }
  }

  private detach(): void {
    const raw = this.entry.raw;
    try {
      raw.onmessage = null;
      raw.onerror = null;
      raw.onmessageerror = null;
    } catch {
      // Detaching handlers must not prevent release.
    }
  }

  private isCurrentLease(rawRevision: unknown): rawRevision is number {
    if (typeof rawRevision !== 'number' || !Number.isFinite(rawRevision)) return false;
    const rel = rawRevision - this.base;
    return rel >= 0 && rel < REVISION_BLOCK;
  }

  private handleInbound(event: MessageEvent): void {
    if (this.released) return;
    const rawData = (event as { data?: unknown } | undefined)?.data;
    if (!rawData || typeof rawData !== 'object') return;
    const msg = rawData as Record<string, unknown>;
    const rawRevision = msg.revision;
    if (!this.isCurrentLease(rawRevision)) return;
    const revision = rawRevision - this.base;
    let translated: Record<string, unknown>;
    if (msg.type === 'snapshot-ack') {
      translated = { ...msg, revision };
    } else if (msg.type === 'tile') {
      const result = msg.result as Record<string, unknown> | undefined;
      translated = {
        ...msg,
        revision,
        ...(result
          ? {
              result: {
                ...result,
                revision: typeof result.revision === 'number' ? result.revision - this.base : revision,
              },
            }
          : {}),
      };
    } else if (msg.type === 'error') {
      translated = { ...msg, revision };
    } else {
      return;
    }
    this.onmessage?.({ data: translated } as MessageEvent);
  }

  postMessage(message: unknown, options?: { transfer?: unknown[] }): void {
    if (this.released || this.entry.retired) return;
    const msg = message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') {
      this.entry.raw.postMessage(message, options);
      return;
    }
    if (msg.type === 'snapshot' && msg.snapshot && typeof msg.snapshot === 'object') {
      const snap = msg.snapshot as Record<string, unknown>;
      const rev = typeof snap.revision === 'number' ? snap.revision : 0;
      this.entry.raw.postMessage({ ...msg, snapshot: { ...snap, revision: rev + this.base } }, options);
      return;
    }
    if (msg.type === 'tile') {
      const rev = typeof msg.revision === 'number' ? msg.revision : 0;
      this.entry.raw.postMessage({ ...msg, revision: rev + this.base }, options);
      return;
    }
    this.entry.raw.postMessage(message, options);
  }

  /** Release the underlying worker back to the pool (or retire it when broken). */
  terminate(): void {
    if (this.released) return;
    this.released = true;
    this.detach();
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    const entry = this.entry;
    if (entry.lease === this) entry.lease = undefined;
    if (entry.retired || entry.broken) {
      retireEntry(entry);
      return;
    }
    entry.idle = true;
    try {
      entry.raw.unref?.();
    } catch {
      // unref is an optimization only (lets an idle pool not hold the process open).
    }
  }
}

/**
 * Lease a navigation worker for one active `Nav` from the shared pool.
 * Returns `undefined` when no worker can be created or the pool cap is
 * exhausted (the caller's Nav 'auto' mode then falls back inline). A Nav
 * releases its lease back to the pool when idle or disposed via the wrapper's
 * `terminate()` and re-acquires lazily when work resumes.
 */
export function acquirePooledNavigationWorker(
  cap?: number,
  create: () => Worker | undefined = createNavigationWorker,
): Worker | undefined {
  const effectiveCap =
    cap !== undefined && Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : envCap();
  if (effectiveCap <= 0) {
    for (const entry of [...pool]) if (entry.idle) retireEntry(entry);
    return undefined;
  }
  // Reconcile a lowered cap by retiring idle excess workers first.
  if (pool.length > effectiveCap) {
    for (const entry of [...pool]) {
      if (pool.length <= effectiveCap) break;
      if (entry.idle) retireEntry(entry);
    }
  }
  let entry = pool.find((e) => e.idle && !e.broken && !e.retired && !e.lease);
  if (!entry) {
    if (pool.length >= effectiveCap) return undefined;
    let worker: Worker | undefined;
    try {
      worker = create();
    } catch {
      worker = undefined;
    }
    if (!worker) return undefined;
    entry = { raw: worker as unknown as RawWorker, idle: false, broken: false, retired: false };
    pool.push(entry);
    createdCount++;
  }
  entry.idle = false;
  const handle = new PooledWorkerHandle(entry, ++leaseSeq * REVISION_BLOCK);
  handle.attach();
  return handle as unknown as Worker;
}

export type NavigationWorkerPoolStats = {
  live: number;
  idle: number;
  created: number;
  cap: number;
};

/** Diagnostics: live/idle pooled workers, total spawned, effective cap. */
export function navigationWorkerPoolStats(): NavigationWorkerPoolStats {
  let idle = 0;
  for (const e of pool) if (e.idle) idle++;
  return { live: pool.length, idle, created: createdCount, cap: envCap() };
}

/**
 * Terminate every pooled worker and clear pool counters. Intended for tests
 * / process teardown after all directors are disposed; leased workers are
 * retired too.
 */
export function shutdownNavigationWorkerPool(): void {
  for (const entry of [...pool]) retireEntry(entry);
  pool.length = 0;
  createdCount = 0;
  leaseSeq = 0;
}
