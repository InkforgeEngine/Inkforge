import type { AiConditionSpec } from './types';

/** Compare one resolved fact using the runtime's exact missing/invalid semantics. */
export function evaluateFactComparison(actual: unknown, condition: AiConditionSpec): boolean {
  const op = (condition.op ?? '==').trim();
  if (op.toLowerCase() === 'exists') {
    return actual !== undefined && actual !== null;
  }
  // Missing facts never satisfy comparisons (including numeric thresholds and !=).
  if (actual === undefined || actual === null) return false;

  const expected = condition.value;
  const equals =
    typeof actual === 'number' && typeof expected === 'number'
      ? Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= 1e-9
      : typeof actual === 'boolean' && typeof expected === 'boolean'
        ? actual === expected
        : typeof actual === 'string' && typeof expected === 'string'
          ? actual.toLowerCase() === expected.toLowerCase()
          : false;
  if (op === '==' || op === '=') return equals;
  if (op === '!=' || op === '~=') return !equals;
  // Ordering comparisons require genuinely finite numbers on both sides; no coercion.
  if (
    typeof actual !== 'number' ||
    !Number.isFinite(actual) ||
    typeof expected !== 'number' ||
    !Number.isFinite(expected)
  ) {
    return false;
  }
  switch (op) {
    case '>':
      return actual > expected;
    case '>=':
      return actual >= expected;
    case '<':
      return actual < expected;
    case '<=':
      return actual <= expected;
    default:
      return false;
  }
}

/** Flat case-insensitive key/value + tag bag evaluated by situation and dialogue conditions. */
export class FactBag {
  private values = new Map<string, unknown>();
  private tags = new Set<string>();
  private resolved = new Set<string>();
  private resolver?: (key: string) => unknown;

  /** Optional lazy resolver (used for cached Lua fact providers during a decision). */
  setResolver(resolver: (key: string) => unknown): void {
    this.resolver = resolver;
  }

  set(key: string, value: unknown): void {
    this.values.set(key.toLowerCase(), value);
  }

  addTag(tag: string): void {
    const clean = tag.trim();
    if (clean) this.tags.add(clean.toLowerCase());
  }

  get(key: string): unknown {
    const clean = key.toLowerCase();
    if (this.values.has(clean)) return this.values.get(clean);
    if (!this.resolved.has(clean) && this.resolver) {
      this.resolved.add(clean);
      const value = this.resolver(key);
      if (value !== undefined) this.values.set(clean, value);
    }
    return this.values.get(clean);
  }

  hasTag(tag: string): boolean {
    return this.tags.has(tag.toLowerCase());
  }

  getString(key: string, fallback = ''): string {
    const v = this.get(key);
    return v === undefined || v === null ? fallback : String(v);
  }

  /** Bounded immutable-view copy of already-resolved primitive facts. */
  snapshot(maxEntries = 256): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    let count = 0;
    for (const [key, raw] of this.values) {
      if (count >= maxEntries) break;
      if (typeof raw === 'number') {
        if (Number.isFinite(raw)) {
          out[key] = raw;
          count++;
        }
      } else if (typeof raw === 'boolean') {
        out[key] = raw;
        count++;
      } else if (typeof raw === 'string') {
        out[key] = raw.length > 256 ? raw.slice(0, 256) : raw;
        count++;
      }
    }
    return out;
  }

  evaluate(condition?: AiConditionSpec): boolean {
    if (!condition) return true;

    if (condition.all && condition.all.length > 0) {
      return condition.all.every((c) => this.evaluate(c));
    }
    if (condition.any && condition.any.length > 0) {
      return condition.any.some((c) => this.evaluate(c));
    }
    if (condition.not) {
      return !this.evaluate(condition.not);
    }
    if (condition.tag && condition.tag.trim() !== '') {
      return this.hasTag(condition.tag);
    }
    if (!condition.fact || condition.fact.trim() === '') {
      return true;
    }

    return evaluateFactComparison(this.get(condition.fact), condition);
  }
}
