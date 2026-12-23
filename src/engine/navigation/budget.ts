/**
 * Cross-zone navigation work budget.
 *
 * A module-level sliding window bounds how much synchronous navigation work
 * (scheduled tile drains + path queries) all zones combined may claim per
 * window. The window is wall-clock based by design: it coordinates independent
 * zone directors (Studio playtest and the authoritative server alike) without
 * host plumbing. Defaults: 12 ms of nav work per 50 ms window.
 *
 * Environment overrides (read on each claim so tests / hosts can tune):
 * - `INK_NAV_BUDGET_WINDOW_MS` (default 50)
 * - `INK_NAV_BUDGET_PER_WINDOW_MS` (default 12)
 */
const DEFAULT_WINDOW_MS = 50;
const DEFAULT_PER_WINDOW_MS = 12;

type BudgetState = {
  active: boolean;
  windowStart: number;
  spentMs: number;
  totalGrantedMs: number;
  windows: number;
};

const state: BudgetState = {
  active: false,
  windowStart: 0,
  spentMs: 0,
  totalGrantedMs: 0,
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

/**
 * Claim up to `ms` of navigation work from the shared sliding window.
 * Returns the granted amount (0 when the current window is spent). The window
 * resets lazily on the first claim after `windowMs` has elapsed.
 */
export function claimNavigationBudget(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const windowMs = navigationBudgetWindowMs();
  const capMs = navigationBudgetPerWindowMs();
  const now = performance.now();
  if (!state.active || now < state.windowStart || now - state.windowStart >= windowMs) {
    state.active = true;
    state.windowStart = now;
    state.spentMs = 0;
    state.windows++;
  }
  const remaining = Math.max(0, capMs - state.spentMs);
  const granted = Math.min(ms, remaining);
  if (granted > 0) {
    state.spentMs += granted;
    state.totalGrantedMs += granted;
  }
  return granted;
}

export type NavigationBudgetStats = {
  windowMs: number;
  budgetMs: number;
  /** Claimed ms in the current window. */
  usedMs: number;
  remainingMs: number;
  windowStart: number;
  /** Lifetime granted ms since module load / last reset. */
  totalGrantedMs: number;
  windows: number;
};

export function navigationBudgetStats(): NavigationBudgetStats {
  const windowMs = navigationBudgetWindowMs();
  const budgetMs = navigationBudgetPerWindowMs();
  const now = performance.now();
  const live = state.active && now >= state.windowStart && now - state.windowStart < windowMs;
  const usedMs = live ? state.spentMs : 0;
  return {
    windowMs,
    budgetMs,
    usedMs,
    remainingMs: Math.max(0, budgetMs - usedMs),
    windowStart: state.windowStart,
    totalGrantedMs: state.totalGrantedMs,
    windows: state.windows,
  };
}

/** Reset the sliding window and lifetime counters (diagnostics / tests). */
export function resetNavigationBudget(): void {
  state.active = false;
  state.windowStart = 0;
  state.spentMs = 0;
  state.totalGrantedMs = 0;
  state.windows = 0;
}
