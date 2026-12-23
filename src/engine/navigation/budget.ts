/**
 * Cross-zone navigation work budget.
 *
 * A module-level REAL sliding window bounds how much synchronous navigation
 * work (scheduled tile drains + path queries) all zones combined may spend per
 * `windowMs`. The window is wall-clock based by design: it coordinates
 * independent zone directors (Studio playtest and the authoritative server
 * alike) without host plumbing. Defaults: 12 ms of nav work per 50 ms window.
 *
 * Sliding window of actual (reconciled) execution time; sustained allowance
 * budgetMs per windowMs plus a burst ceiling of budgetMs + debtMs (default
 * 12 + 24 = 36 ms); reconciled overruns consume the burst; a single call cannot
 * reserve beyond the ceiling; `usedMs` can transiently exceed `budgetMs` up to
 * `burstMs` after reconciliation.
 *
 * Semantics: `claimNavigationBudget(ms)` RESERVES budget (a positive charge at
 * the claim time capped by the live burst ceiling capacity: `max(0, burstMs -
 * usedMs)`). `reconcileNavigationBudget(reservedMs, actualMs)` then replaces
 * that reservation with the measured actual execution time by pushing a charge
 * of `actualMs - reservedMs` (an overrun consumes extra window budget, an
 * underrun returns credit) and accounting the lifetime `totalActualMs`. Charges
 * are kept individually and expire `windowMs` after their own timestamp, so the
 * window genuinely slides rather than resetting lazily on a fixed boundary.
 *
 * Environment overrides (read on each claim so tests / hosts can tune):
 * - `INK_NAV_BUDGET_WINDOW_MS` (default 50)
 * - `INK_NAV_BUDGET_PER_WINDOW_MS` (default 12)
 * - `INK_NAV_BUDGET_DEBT_MS` (default 24)
 */
const DEFAULT_WINDOW_MS = 50;
const DEFAULT_PER_WINDOW_MS = 12;
const DEFAULT_DEBT_MS = 24;

type BudgetCharge = {
  /** performance.now() timestamp when the charge was recorded. */
  at: number;
  /** Granted/reserved ms (positive) or reconciliation actual-minus-reserved ms (may be negative). */
  ms: number;
};

type BudgetState = {
  /** Sliding window charges; pruned on every operation. */
  charges: BudgetCharge[];
  /** Timestamp of the last window boundary stamp, if any claim occurred. */
  lastWindowStamp: number | undefined;
  totalGrantedMs: number;
  /** Lifetime sum of actual execution ms reported to reconcileNavigationBudget. */
  totalActualMs: number;
  windows: number;
};

const state: BudgetState = {
  charges: [],
  lastWindowStamp: undefined,
  totalGrantedMs: 0,
  totalActualMs: 0,
  windows: 0,
};

function envNumber(name: string, fallback: number): number {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const raw = proc?.env?.[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

/** Effective sliding-window length in ms. */
export function navigationBudgetWindowMs(): number {
  return envNumber('INK_NAV_BUDGET_WINDOW_MS', DEFAULT_WINDOW_MS);
}

/** Effective nav work allowance per window in ms. */
export function navigationBudgetPerWindowMs(): number {
  return envNumber('INK_NAV_BUDGET_PER_WINDOW_MS', DEFAULT_PER_WINDOW_MS);
}

/** Effective burst debt added to the per-window allowance in ms. */
export function navigationBudgetDebtMs(): number {
  return envNumber('INK_NAV_BUDGET_DEBT_MS', DEFAULT_DEBT_MS);
}

/** Drop charges older than the live sliding window (`at > now - windowMs`). */
function pruneCharges(now: number, windowMs: number): void {
  const cutoff = now - windowMs;
  if (state.charges.length === 0) return;
  let write = 0;
  for (let read = 0; read < state.charges.length; read++) {
    const charge = state.charges[read];
    if (charge.at > cutoff) {
      state.charges[write++] = charge;
    }
  }
  state.charges.length = write;
}

/** Live spent ms across the sliding window, clamped at >= 0 (credits cannot go negative). */
function usedInWindow(now: number, windowMs: number): number {
  pruneCharges(now, windowMs);
  let sum = 0;
  for (let i = 0; i < state.charges.length; i++) sum += state.charges[i].ms;
  return Math.max(0, sum);
}

/**
 * Claim up to `ms` of navigation work from the shared sliding window.
 * Returns the granted amount (0 when the live burst ceiling is spent). The
 * grant is capped by `max(0, burstMs - usedMs)` where `burstMs = capMs +
 * debtMs`, so a single call can never reserve beyond the burst ceiling. The
 * window slides continuously: each charge expires `windowMs` after its own
 * timestamp, and `windows` increments when a claim occurs after a window
 * boundary since the last claim-stamped boundary.
 */
export function claimNavigationBudget(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const windowMs = navigationBudgetWindowMs();
  const capMs = navigationBudgetPerWindowMs();
  const burstMs = capMs + navigationBudgetDebtMs();
  const now = performance.now();
  if (
    state.lastWindowStamp === undefined ||
    now < state.lastWindowStamp ||
    now - state.lastWindowStamp >= windowMs
  ) {
    state.windows++;
    state.lastWindowStamp = now;
  }
  const usedMs = usedInWindow(now, windowMs);
  const allowed = Math.max(0, burstMs - usedMs);
  const granted = Math.min(ms, allowed);
  if (granted > 0) {
    state.charges.push({ at: now, ms: granted });
    state.totalGrantedMs += granted;
  }
  return granted;
}

/**
 * Replace a reservation (`reservedMs`, normally a prior claim grant) with the
 * measured `actualMs` execution time. Pushes a sliding-window charge of
 * `actualMs - reservedMs`: an overrun consumes extra window budget, an
 * underrun returns credit to the window. Tracks the lifetime `totalActualMs`.
 */
export function reconcileNavigationBudget(reservedMs: number, actualMs: number): void {
  if (!Number.isFinite(actualMs)) return;
  const actual = Math.max(0, actualMs);
  state.totalActualMs += actual;
  if (!Number.isFinite(reservedMs)) return;
  const diff = actual - Math.max(0, reservedMs);
  if (Math.abs(diff) > 1e-9) {
    const now = performance.now();
    const windowMs = navigationBudgetWindowMs();
    pruneCharges(now, windowMs);
    state.charges.push({ at: now, ms: diff });
  }
}

export type NavigationBudgetStats = {
  windowMs: number;
  budgetMs: number;
  /** Burst ceiling: `budgetMs + debtMs`. `usedMs` may transiently exceed `budgetMs` up to this after reconciliation. */
  burstMs: number;
  /** Claimed ms (net of reconciled actuals) currently live in the sliding window. */
  usedMs: number;
  /** Remaining headroom under the burst ceiling: `max(0, burstMs - usedMs)`. */
  remainingMs: number;
  /** Start of the live sliding window (`now - windowMs`). */
  windowStart: number;
  /** Lifetime granted ms since module load / last reset. */
  totalGrantedMs: number;
  /** Lifetime measured actual execution ms reported via reconcileNavigationBudget. */
  totalActualMs: number;
  windows: number;
};

export function navigationBudgetStats(): NavigationBudgetStats {
  const windowMs = navigationBudgetWindowMs();
  const budgetMs = navigationBudgetPerWindowMs();
  const burstMs = budgetMs + navigationBudgetDebtMs();
  const now = performance.now();
  const usedMs = usedInWindow(now, windowMs);
  return {
    windowMs,
    budgetMs,
    burstMs,
    usedMs,
    remainingMs: Math.max(0, burstMs - usedMs),
    windowStart: now - windowMs,
    totalGrantedMs: state.totalGrantedMs,
    totalActualMs: state.totalActualMs,
    windows: state.windows,
  };
}

/** Reset the sliding window and lifetime counters (diagnostics / tests). */
export function resetNavigationBudget(): void {
  state.charges.length = 0;
  state.lastWindowStamp = undefined;
  state.totalGrantedMs = 0;
  state.totalActualMs = 0;
  state.windows = 0;
}
