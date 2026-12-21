import type { AiConditionSpec } from './types';

function tryAsNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function tryAsBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const low = value.toLowerCase();
    if (low === 'true') return true;
    if (low === 'false') return false;
  }
  return undefined;
}

/** Flat case-insensitive key/value + tag bag evaluated by situation and dialogue conditions. */
export class FactBag {
  private values = new Map<string, unknown>();
  private tags = new Set<string>();

  set(key: string, value: unknown): void {
    this.values.set(key.toLowerCase(), value);
  }

  addTag(tag: string): void {
    const clean = tag.trim();
    if (clean) this.tags.add(clean.toLowerCase());
  }

  get(key: string): unknown {
    return this.values.get(key.toLowerCase());
  }

  hasTag(tag: string): boolean {
    return this.tags.has(tag.toLowerCase());
  }

  getString(key: string, fallback = ''): string {
    const v = this.values.get(key.toLowerCase());
    return v === undefined || v === null ? fallback : String(v);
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

    const actual = this.values.get(condition.fact.toLowerCase());
    const op = (condition.op ?? '==').trim();

    if (op.toLowerCase() === 'exists') {
      return actual !== undefined && actual !== null;
    }

    const leftNum = tryAsNumber(actual);
    const rightNum = tryAsNumber(condition.value);
    if (leftNum !== undefined && rightNum !== undefined) {
      switch (op) {
        case '>':
          return leftNum > rightNum;
        case '>=':
          return leftNum >= rightNum;
        case '<':
          return leftNum < rightNum;
        case '<=':
          return leftNum <= rightNum;
        case '!=':
        case '~=':
          return Math.abs(leftNum - rightNum) > 1e-5;
        default:
          return Math.abs(leftNum - rightNum) <= 1e-5;
      }
    }

    const leftBool = tryAsBool(actual);
    const rightBool = tryAsBool(condition.value);
    if (leftBool !== undefined && rightBool !== undefined) {
      return op === '!=' || op === '~=' ? leftBool !== rightBool : leftBool === rightBool;
    }

    const leftStr = actual === undefined || actual === null ? '' : String(actual).toLowerCase();
    const rightStr =
      condition.value === undefined || condition.value === null ? '' : String(condition.value).toLowerCase();
    const eq = leftStr === rightStr;
    return op === '!=' || op === '~=' ? !eq : eq;
  }
}
