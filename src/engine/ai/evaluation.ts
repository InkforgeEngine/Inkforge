import type { FactBag } from './factBag';
import type {
  ActionDefinition,
  AiConsiderationInput,
  AiConsiderationOperator,
  AiResponseCurve,
  ConsiderationDefinition,
  ConsiderationUse,
} from './definitions';
import { effectiveAiDefinitions } from './definitions';
import type { AiDefinitions } from './definitions';
import type {
  AffordanceValues,
  EmotionState,
  EpisodicMemoryEntry,
  NpcTraits,
} from './types';

export interface ConsiderationContext {
  traits: NpcTraits;
  emotion: EmotionState;
  hpRatio: number;
  distance: number;
  targetAffordances: AffordanceValues;
  memory?: EpisodicMemoryEntry;
  facts: FactBag;
  now: number;
}

export interface TermBreakdown {
  input: string;
  inputSpec?: AiConsiderationInput;
  raw?: number;
  range?: [number, number];
  normalized: number;
  curve?: AiResponseCurve;
  response: number;
  missing: boolean;
  invalid: boolean;
}

export interface ConsiderationBreakdown {
  id?: string;
  referenceId?: string;
  /** Consideration definition weight, before any per-use multiplier. */
  weight: number;
  /** Per-use multiplier for a reusable reference. */
  useWeight?: number;
  operator?: AiConsiderationOperator;
  terms: TermBreakdown[];
  combined: number;
  contribution: number;
  missing: boolean;
}

export interface ScoreBreakdown {
  base: number;
  considerations: ConsiderationBreakdown[];
  rawScore: number;
  weight: number;
  score: number;
}

export function normalizeResponseCurve(curve: AiResponseCurve, t: number): number {
  const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  switch (curve.type) {
    case 'linear':
      return clamped;
    case 'inverse':
      return 1 - clamped;
    case 'threshold':
      return clamped >= curve.threshold ? (curve.above ?? 1) : (curve.below ?? 0);
    case 'power':
      return Math.pow(clamped, curve.exponent);
    case 'smoothstep':
      return clamped * clamped * (3 - 2 * clamped);
    default:
      return 0;
  }
}

export function normalizeConsiderationInput(value: number, range: [number, number]): number {
  const span = range[1] - range[0];
  if (!Number.isFinite(span) || span <= 0) return 0;
  const t = (value - range[0]) / span;
  return Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
}

function inputNumber(
  input: AiConsiderationInput,
  context: ConsiderationContext,
): { value?: number; missing: boolean; invalid: boolean } {
  switch (input.source) {
    case 'trait': {
      const value = context.traits[input.trait];
      return Number.isFinite(value) ? { value, missing: false, invalid: false } : { missing: true, invalid: true };
    }
    case 'emotion': {
      const value = context.emotion[input.emotion];
      return Number.isFinite(value) ? { value, missing: false, invalid: false } : { missing: true, invalid: true };
    }
    case 'affordance': {
      const value = context.targetAffordances[input.channel];
      return Number.isFinite(value) ? { value, missing: false, invalid: false } : { missing: true, invalid: false };
    }
    case 'distance':
      return Number.isFinite(context.distance) ? { value: context.distance, missing: false, invalid: false } : { missing: true, invalid: true };
    case 'health':
      return Number.isFinite(context.hpRatio) ? { value: context.hpRatio, missing: false, invalid: false } : { missing: true, invalid: true };
    case 'memory': {
      if (!context.memory) return { missing: true, invalid: false };
      const value = input.metric === 'salience' ? context.memory.salience : context.now - context.memory.at;
      return Number.isFinite(value) ? { value, missing: false, invalid: false } : { missing: true, invalid: true };
    }
    case 'fact': {
      const value = context.facts.get(input.key);
      if (value === undefined || value === null) return { missing: true, invalid: false };
      // Booleans and strings are not numeric facts; false must not coerce to zero.
      if (typeof value !== 'number' || !Number.isFinite(value)) return { missing: false, invalid: true };
      return { value, missing: false, invalid: false };
    }
    case 'constant':
      return Number.isFinite(input.value) ? { value: input.value, missing: false, invalid: false } : { missing: true, invalid: true };
  }
}

function inputLabel(input: AiConsiderationInput): string {
  switch (input.source) {
    case 'trait':
      return `trait.${input.trait}`;
    case 'emotion':
      return `emotion.${input.emotion}`;
    case 'affordance':
      return `affordance.${input.channel}`;
    case 'memory':
      return `memory.${input.metric}`;
    case 'fact':
      return `fact.${input.key}`;
    case 'constant':
      return `constant.${input.value}`;
    default:
      return input.source;
  }
}

export function evaluateConsiderationDefinition(
  definition: ConsiderationDefinition,
  context: ConsiderationContext,
  options: { breakdown?: boolean; id?: string } = {},
): { contribution: number; breakdown?: ConsiderationBreakdown } {
  const responses: number[] = [];
  let anyMissing = false;
  const terms: TermBreakdown[] | undefined = options.breakdown ? [] : undefined;
  for (const term of definition.terms) {
    const resolved = inputNumber(term.input, context);
    const missing = resolved.missing || resolved.value === undefined || !Number.isFinite(resolved.value);
    let normalized = 0;
    let response = 0;
    if (!missing) {
      normalized = normalizeConsiderationInput(resolved.value!, term.range);
      response = normalizeResponseCurve(term.curve, normalized);
      if (!Number.isFinite(response)) response = 0;
    } else {
      anyMissing = true;
    }
    responses.push(response);
    terms?.push({
      input: inputLabel(term.input),
      inputSpec: structuredClone(term.input),
      raw: resolved.value,
      range: [term.range[0], term.range[1]],
      normalized,
      curve: structuredClone(term.curve),
      response,
      missing,
      invalid: resolved.invalid,
    });
  }
  let combined = 0;
  if (responses.length === 1) combined = responses[0];
  else {
    switch (definition.operator ?? 'product') {
      case 'sum':
        combined = responses.reduce((sum, value) => sum + value, 0);
        break;
      case 'min':
        combined = Math.min(...responses);
        break;
      case 'max':
        combined = Math.max(...responses);
        break;
      case 'product':
      default:
        combined = responses.reduce((product, value) => product * value, 1);
        break;
    }
  }
  if (!Number.isFinite(combined)) combined = 0;
  const weight = Number.isFinite(definition.weight) ? definition.weight : 0;
  const contribution = Number.isFinite(combined * weight) ? combined * weight : 0;
  const breakdown = terms
    ? {
        id: options.id,
        referenceId: options.id,
        weight,
        useWeight: 1,
        operator: definition.operator ?? (responses.length > 1 ? 'product' : undefined),
        terms,
        combined,
        contribution,
        missing: anyMissing,
      }
    : undefined;
  return { contribution, breakdown };
}

function resolveConsiderationUse(
  use: ConsiderationUse,
  definitions: AiDefinitions,
): { definition?: ConsiderationDefinition; multiplier: number; id?: string } {
  if ('ref' in use) {
    const definition = definitions.considerations?.[use.ref];
    return { definition, multiplier: use.weight ?? 1, id: use.ref };
  }
  return { definition: use, multiplier: 1 };
}

export function scoreAction(
  action: ActionDefinition,
  context: ConsiderationContext,
  definitions: AiDefinitions,
  options: { breakdown?: boolean } = {},
): { rawScore: number; breakdown?: ScoreBreakdown; errors: string[] } {
  const errors: string[] = [];
  const effective = effectiveAiDefinitions(definitions);
  let raw = Number.isFinite(action.scoring.base) ? action.scoring.base : 0;
  const considerations: ConsiderationBreakdown[] | undefined = options.breakdown ? [] : undefined;
  for (const use of action.scoring.considerations) {
    const resolved = resolveConsiderationUse(use, effective);
    if (!resolved.definition) {
      errors.push(`Unknown consideration "${resolved.id ?? 'inline'}"`);
      continue;
    }
    const result = evaluateConsiderationDefinition(resolved.definition, context, {
      breakdown: options.breakdown,
      id: resolved.id,
    });
    const multiplier = Number.isFinite(resolved.multiplier) ? resolved.multiplier : 0;
    const contribution = Number.isFinite(result.contribution * multiplier)
      ? result.contribution * multiplier
      : 0;
    raw += contribution;
    if (considerations && result.breakdown) {
      considerations.push({
        ...result.breakdown,
        referenceId: resolved.id,
        useWeight: multiplier,
        contribution,
      });
    }
  }
  if (!Number.isFinite(raw)) raw = 0;
  return {
    rawScore: raw,
    breakdown: considerations ? { base: action.scoring.base, considerations, rawScore: raw, weight: 1, score: raw } : undefined,
    errors,
  };
}

/**
 * Package weight scales utility away from zero in the score's own direction:
 * reducing a positive weight discounts positive actions and makes negative actions
 * no more attractive. Weight 0 is exclusion and is handled before scoring.
 */
export function applyActionWeight(rawScore: number, weight: number): number {
  if (weight <= 0) return Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(rawScore)) return 0;
  const score = rawScore >= 0 ? rawScore * weight : rawScore / weight;
  return Number.isFinite(score) ? score : 0;
}
