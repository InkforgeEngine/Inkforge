/**
 * Shared cooperative admission budget for AI decisions across every
 * AiSimulationManager hosted in the same process (multiple zones share a node).
 * Count tokens cap burst admissions; work tokens account for measured decision
 * work so a long wall-clock window cannot silently turn into unbounded work.
 * Gameplay action timing remains simulation-time based.
 */
let maxTokens = 48;
let windowMs = 16;
let countTokens = 48;
let maxWorkTokens = 4;
let workTokens = 4;
let lastRefill = performance.now();
let admitted = 0;
let completed = 0;
let workMs = 0;

function refill(now = performance.now()): void {
  const elapsed = Math.max(0, now - lastRefill);
  if (elapsed <= 0) return;
  const ratio = elapsed / windowMs;
  countTokens = Math.min(maxTokens, countTokens + ratio * maxTokens);
  workTokens = Math.min(maxWorkTokens, workTokens + ratio * maxWorkTokens);
  lastRefill = now;
}

export function claimSharedDecisionBudget(): boolean {
  refill();
  // Reserve a small estimated cost at admission; reduced again with actual work.
  if (countTokens < 1 || workTokens < 0.08) return false;
  countTokens -= 1;
  workTokens -= 0.08;
  admitted++;
  return true;
}

export function recordSharedDecisionWork(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  completed++;
  workMs += ms;
  workTokens = Math.max(0, workTokens - Math.max(0, ms - 0.08));
}

export function configureSharedDecisionBudget(limit: number, intervalMs = 16, workBudgetMs = 4): void {
  if (Number.isFinite(limit) && limit > 0) maxTokens = Math.floor(limit);
  if (Number.isFinite(intervalMs) && intervalMs > 0) windowMs = intervalMs;
  if (Number.isFinite(workBudgetMs) && workBudgetMs > 0) maxWorkTokens = workBudgetMs;
  countTokens = Math.min(countTokens, maxTokens);
  workTokens = Math.min(workTokens, maxWorkTokens);
}

export function resetSharedDecisionBudget(): void {
  countTokens = maxTokens;
  workTokens = maxWorkTokens;
  lastRefill = performance.now();
  admitted = 0;
  completed = 0;
  workMs = 0;
}

export interface SharedDecisionBudgetStats {
  used: number;
  max: number;
  windowMs: number;
  admitted: number;
  completed: number;
  workMs: number;
  workBudgetMs: number;
  countTokens: number;
  workTokens: number;
}

export function sharedDecisionBudgetStats(): SharedDecisionBudgetStats {
  refill();
  return {
    used: maxTokens - countTokens,
    max: maxTokens,
    windowMs,
    admitted,
    completed,
    workMs,
    workBudgetMs: maxWorkTokens,
    countTokens,
    workTokens,
  };
}
