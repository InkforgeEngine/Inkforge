/**
 * Small shared cooperative budget for AI decision starts across every
 * AiSimulationManager hosted in this process (multiple zones share a node).
 * It complements each zone's per-tick decision limit and the navigation
 * director's shared time budget; it does not schedule gameplay timers.
 */
let windowStart = 0;
let used = 0;
let maxPerWindow = 48;
let windowMs = 16;

export function claimSharedDecisionBudget(): boolean {
  const now = performance.now();
  if (now < windowStart || now - windowStart >= windowMs) {
    windowStart = now;
    used = 0;
  }
  if (used >= maxPerWindow) return false;
  used++;
  return true;
}

export function configureSharedDecisionBudget(limit: number, intervalMs = 16): void {
  if (Number.isFinite(limit) && limit > 0) maxPerWindow = Math.floor(limit);
  if (Number.isFinite(intervalMs) && intervalMs > 0) windowMs = intervalMs;
}

export function sharedDecisionBudgetStats(): { used: number; max: number; windowMs: number } {
  return { used, max: maxPerWindow, windowMs };
}
