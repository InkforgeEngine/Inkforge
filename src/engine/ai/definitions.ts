import type {
  AiAgentConfig,
  AiConditionOperator,
  AiConditionSpec,
  DialoguePoolDefinition,
  EmotionState,
  NpcTraitBiases,
  NpcTraits,
  SituationDefinition,
} from './types';

export const AI_DEFINITION_COLLECTIONS = [
  'channels',
  'profiles',
  'personalities',
  'behaviours',
  'actions',
  'considerations',
  'situations',
  'dialoguePools',
  'factProviders',
] as const;

export type AiDefinitionCollection = (typeof AI_DEFINITION_COLLECTIONS)[number];
export type AiRecordId = string;

export interface AffordanceChannelDefinition {
  name?: string;
  description?: string;
}

export interface AffordanceProfileDefinition {
  name?: string;
  description?: string;
  /** Sparse channel values in 0..1. Unknown channel IDs may be resolved from another library. */
  values: Record<string, number>;
}

export interface PersonalityProfileDefinition {
  name?: string;
  description?: string;
  traitBiases?: NpcTraitBiases;
  /** Multiplier on the procedural trait roll spread: 0 deterministic, 1 default. */
  variation?: number;
}

export type AiTargetSpec =
  | { kind: 'self' }
  | {
      kind: 'entity';
      source?: 'perceived' | 'remembered';
      range: number;
      stopDistance?: number;
    }
  | { kind: 'pointAroundSelf'; minRadius?: number; maxRadius: number }
  | {
      kind: 'memory';
      mode: 'toward' | 'away';
      tag?: string;
      minSalience?: number;
      distance?: number;
    }
  | {
      kind: 'stimulus';
      mode: 'toward' | 'away';
      tag?: string;
      minIntensity?: number;
      distance?: number;
    };

export type ActionStepTarget = 'target' | 'targetPoint';

export type AiResponseCurve =
  | { type: 'linear' }
  | { type: 'inverse' }
  | { type: 'threshold'; threshold: number; below?: number; above?: number }
  | { type: 'power'; exponent: number }
  | { type: 'smoothstep' };

export type AiConsiderationInput =
  | { source: 'trait'; trait: keyof NpcTraits }
  | { source: 'emotion'; emotion: keyof EmotionState }
  | { source: 'affordance'; channel: string }
  | { source: 'distance' }
  | { source: 'health' }
  | { source: 'memory'; metric: 'salience' | 'age' }
  | { source: 'fact'; key: string }
  | { source: 'constant'; value: number };

export interface AiConsiderationTerm {
  input: AiConsiderationInput;
  range: [number, number];
  curve: AiResponseCurve;
}

export type AiConsiderationOperator = 'sum' | 'product' | 'min' | 'max';

export interface AiFactProviderDefinition {
  module: string;
  export: string;
  /** Bounded execution time in seconds (max 0.2s; instruction hook and bridge timeout also apply). */
  timeoutSec?: number;
}

export interface ConsiderationDefinition {
  name?: string;
  description?: string;
  terms: AiConsiderationTerm[];
  operator?: AiConsiderationOperator;
  /** Applied after combining all terms. */
  weight: number;
}

export interface ConsiderationRef {
  ref: string;
  weight?: number;
}

export type ConsiderationUse = ConsiderationDefinition | ConsiderationRef;

export type AiActionStep =
  | {
      kind: 'navigate';
      to: ActionStepTarget;
      stopDistance?: number;
      sampleNear?: boolean;
      timeoutSec?: number;
    }
  | {
      kind: 'face';
      toward: ActionStepTarget;
      yawOffset?: number;
      timeoutSec?: number;
    }
  | {
      kind: 'animate';
      clip: string;
      state?: string;
      durationSec?: number;
      loop?: boolean;
      speed?: number;
      onComplete?: 'return' | 'hold';
      fadeIn?: number;
      awaitCompletion?: boolean;
      timeoutSec?: number;
    }
  | {
      kind: 'interact';
      interaction?: string;
      timeoutSec?: number;
    }
  | {
      kind: 'wait';
      seconds: number;
    }
  | {
      kind: 'lua';
      module: string;
      export: string;
      args?: Record<string, string | number | boolean>;
      timeoutSec?: number;
    };

export interface AiInterruptionPolicy {
  cancelWhen?: AiConditionSpec;
  allowInterruption?: boolean;
  /** Minimum score advantage required before another action may interrupt a running one. */
  switchThreshold?: number;
  /** Bounded interruption policy / relevant-state reevaluation cadence. */
  reevaluateAfterSec?: number;
}

export interface ActionDefinition {
  name?: string;
  description?: string;
  target: AiTargetSpec;
  eligibility?: AiConditionSpec;
  scoring: {
    base: number;
    considerations: ConsiderationUse[];
  };
  steps: AiActionStep[];
  cooldownSec?: number;
  maxDurationSec?: number;
  interruption?: AiInterruptionPolicy;
}

export interface AiAgentDefaults {
  dialogueRole?: string;
  socialId?: string;
  sightRadius?: number;
  hearingRadius?: number;
  moveSpeed?: number;
  movementProfile?: string;
  decisionCooldown?: number;
  softmaxTemperature?: number;
  conspicuous?: boolean;
  useBuiltInLocomotion?: boolean;
}

export interface BehaviourActionBinding {
  action: string;
  /** Candidate multiplier. Zero explicitly excludes the action; negative weights are invalid. */
  weight?: number;
}

export interface BehaviourDefinition {
  name?: string;
  description?: string;
  defaults?: AiAgentDefaults;
  defaultPersonality?: string | null;
  actions: BehaviourActionBinding[];
  situations?: string[];
}

export type AiSituationDefinition = Omit<SituationDefinition, 'id'>;
export type AiDialoguePoolDefinition = Omit<DialoguePoolDefinition, 'id'>;

export interface AiDefinitions {
  channels?: Record<string, AffordanceChannelDefinition>;
  profiles?: Record<string, AffordanceProfileDefinition>;
  personalities?: Record<string, PersonalityProfileDefinition>;
  behaviours?: Record<string, BehaviourDefinition>;
  actions?: Record<string, ActionDefinition>;
  considerations?: Record<string, ConsiderationDefinition>;
  situations?: Record<string, AiSituationDefinition>;
  dialoguePools?: Record<string, AiDialoguePoolDefinition>;
  factProviders?: Record<string, AiFactProviderDefinition>;
}

/** Engine-owned definitions are reserved and cannot be authored in a zone or library. */
export const ENGINE_AI_NAMESPACE = 'engine:';
export const ENGINE_AI_DEFINITIONS: AiDefinitions = {
  channels: {
    curiosity: { name: 'Curiosity' },
    novelty: { name: 'Novelty' },
    reward: { name: 'Reward' },
    gathering: { name: 'Gathering' },
    comfort: { name: 'Comfort' },
    danger: { name: 'Danger' },
    interaction: { name: 'Interaction' },
    social: { name: 'Social' },
  },
  considerations: {
    IdleCalm: {
      terms: [{ input: { source: 'trait', trait: 'patience' }, range: [0, 100], curve: { type: 'linear' } }],
      weight: 20,
    },
    IdleBoredom: {
      terms: [{ input: { source: 'emotion', emotion: 'boredom' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: -24,
    },
    IdleStress: {
      terms: [{ input: { source: 'emotion', emotion: 'stress' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: -20,
    },
    WanderCuriosity: {
      terms: [{ input: { source: 'trait', trait: 'curiosity' }, range: [0, 100], curve: { type: 'linear' } }],
      weight: 28,
    },
    WanderBoredom: {
      terms: [{ input: { source: 'emotion', emotion: 'boredom' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: 26,
    },
    WanderStress: {
      terms: [{ input: { source: 'emotion', emotion: 'stress' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: -10,
    },
    FleeStress: {
      terms: [{ input: { source: 'emotion', emotion: 'stress' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: 58,
    },
    FleeCourage: {
      terms: [{ input: { source: 'trait', trait: 'courage' }, range: [0, 100], curve: { type: 'linear' } }],
      weight: -42,
    },
    FleeInjury: {
      terms: [{ input: { source: 'health' }, range: [0, 1], curve: { type: 'inverse' } }],
      weight: 35,
    },
    InvestigateCuriosity: {
      terms: [{ input: { source: 'trait', trait: 'curiosity' }, range: [0, 100], curve: { type: 'linear' } }],
      weight: 35,
    },
    InvestigateSalience: {
      terms: [{ input: { source: 'memory', metric: 'salience' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: 24,
    },
    InvestigateStress: {
      terms: [{ input: { source: 'emotion', emotion: 'stress' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: -15,
    },
    GreedReward: {
      terms: [
        { input: { source: 'affordance', channel: 'reward' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'trait', trait: 'greed' }, range: [0, 100], curve: { type: 'linear' } },
      ],
      operator: 'product',
      weight: 55,
    },
    CuriosityPull: {
      terms: [
        { input: { source: 'affordance', channel: 'curiosity' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'trait', trait: 'curiosity' }, range: [0, 100], curve: { type: 'linear' } },
      ],
      operator: 'product',
      weight: 50,
    },
    NoveltyPull: {
      terms: [
        { input: { source: 'affordance', channel: 'novelty' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'trait', trait: 'curiosity' }, range: [0, 100], curve: { type: 'linear' } },
      ],
      operator: 'product',
      weight: 35,
    },
    IndustriousGather: {
      terms: [
        { input: { source: 'affordance', channel: 'gathering' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'trait', trait: 'industrious' }, range: [0, 100], curve: { type: 'linear' } },
      ],
      operator: 'product',
      weight: 50,
    },
    ComfortHealth: {
      terms: [
        { input: { source: 'affordance', channel: 'comfort' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'health' }, range: [0, 1], curve: { type: 'inverse' } },
      ],
      operator: 'product',
      weight: 45,
    },
    InteractionDraw: {
      terms: [{ input: { source: 'affordance', channel: 'interaction' }, range: [0, 1], curve: { type: 'linear' } }],
      weight: 22,
    },
    TeamworkSocial: {
      terms: [
        { input: { source: 'affordance', channel: 'social' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'trait', trait: 'teamwork' }, range: [0, 100], curve: { type: 'linear' } },
      ],
      operator: 'product',
      weight: 42,
    },
    DangerCaution: {
      terms: [
        { input: { source: 'affordance', channel: 'danger' }, range: [0, 1], curve: { type: 'linear' } },
        { input: { source: 'trait', trait: 'courage' }, range: [0, 100], curve: { type: 'inverse' } },
      ],
      operator: 'product',
      weight: -48,
    },
    DistancePenalty: {
      terms: [{ input: { source: 'distance' }, range: [0, 100], curve: { type: 'linear' } }],
      weight: -65,
    },
  },
  actions: {
    Idle: {
      name: 'Idle',
      target: { kind: 'self' },
      scoring: {
        base: 18,
        considerations: [{ ref: 'IdleCalm' }, { ref: 'IdleBoredom' }, { ref: 'IdleStress' }],
      },
      steps: [{ kind: 'wait', seconds: 1.2 }],
      interruption: { allowInterruption: true, switchThreshold: 2, reevaluateAfterSec: 0.5 },
    },
    Wander: {
      name: 'Wander',
      target: { kind: 'pointAroundSelf', minRadius: 4, maxRadius: 14 },
      scoring: {
        base: 24,
        considerations: [{ ref: 'WanderCuriosity' }, { ref: 'WanderBoredom' }, { ref: 'WanderStress' }],
      },
      steps: [{ kind: 'navigate', to: 'targetPoint' }],
      interruption: { allowInterruption: true, switchThreshold: 2, reevaluateAfterSec: 0.25 },
    },
    FleeDanger: {
      name: 'FleeDanger',
      target: { kind: 'memory', mode: 'away', tag: 'threat', distance: 12 },
      scoring: {
        base: 58,
        considerations: [{ ref: 'FleeStress' }, { ref: 'FleeCourage' }, { ref: 'FleeInjury' }],
      },
      steps: [{ kind: 'navigate', to: 'targetPoint' }],
    },
    InvestigateStimulus: {
      name: 'InvestigateStimulus',
      target: { kind: 'memory', mode: 'toward', minSalience: 0.4 },
      scoring: {
        base: 20,
        considerations: [
          { ref: 'InvestigateCuriosity' },
          { ref: 'InvestigateSalience' },
          { ref: 'InvestigateStress' },
        ],
      },
      steps: [{ kind: 'navigate', to: 'targetPoint' }],
    },
    ApproachEntity: {
      name: 'ApproachEntity',
      target: { kind: 'entity', source: 'perceived', range: 26, stopDistance: 1.8 },
      eligibility: {
        all: [
          { fact: 'target.hasAffordances', op: '==', value: true },
          { not: { fact: 'target.affordance.social', op: '>=', value: 0.5 } },
          { fact: 'target.distance', op: '>', value: 2.4 },
        ],
      },
      scoring: {
        base: 14,
        considerations: [
          { ref: 'GreedReward' },
          { ref: 'CuriosityPull' },
          { ref: 'NoveltyPull' },
          { ref: 'IndustriousGather' },
          { ref: 'ComfortHealth' },
          { ref: 'InteractionDraw' },
          { ref: 'TeamworkSocial' },
          { ref: 'DangerCaution' },
          { ref: 'DistancePenalty' },
        ],
      },
      steps: [
        { kind: 'navigate', to: 'target' },
        { kind: 'face', toward: 'target' },
        { kind: 'interact' },
      ],
    },
    InteractEntity: {
      name: 'InteractEntity',
      target: { kind: 'entity', source: 'perceived', range: 2.4, stopDistance: 1.8 },
      eligibility: {
        all: [
          { fact: 'target.hasAffordances', op: '==', value: true },
          { not: { fact: 'target.affordance.social', op: '>=', value: 0.5 } },
        ],
      },
      scoring: {
        base: 14,
        considerations: [
          { ref: 'GreedReward' },
          { ref: 'CuriosityPull' },
          { ref: 'NoveltyPull' },
          { ref: 'IndustriousGather' },
          { ref: 'ComfortHealth' },
          { ref: 'InteractionDraw' },
          { ref: 'TeamworkSocial' },
          { ref: 'DangerCaution' },
          { ref: 'DistancePenalty' },
        ],
      },
      steps: [
        { kind: 'face', toward: 'target' },
        { kind: 'interact' },
      ],
    },
    Socialize: {
      name: 'Socialize',
      target: { kind: 'entity', source: 'perceived', range: 26, stopDistance: 1.8 },
      eligibility: {
        any: [
          {
            all: [
              { fact: 'target.hasAffordances', op: '==', value: true },
              { fact: 'target.affordance.social', op: '>=', value: 0.5 },
            ],
          },
          { fact: 'target.fromLua', op: '==', value: true },
        ],
      },
      scoring: {
        base: 14,
        considerations: [
          { ref: 'TeamworkSocial' },
          { ref: 'InteractionDraw' },
          { ref: 'DistancePenalty' },
        ],
      },
      steps: [
        { kind: 'navigate', to: 'target' },
        { kind: 'face', toward: 'target' },
      ],
    },
  },
  behaviours: {
    Default: {
      name: 'Default',
      defaultPersonality: null,
      actions: [
        { action: 'Idle' },
        { action: 'Wander' },
        { action: 'FleeDanger' },
        { action: 'InvestigateStimulus' },
        { action: 'ApproachEntity' },
        { action: 'InteractEntity' },
        { action: 'Socialize' },
      ],
    },
  },
};

const TRAIT_KEYS = ['greed', 'curiosity', 'industrious', 'courage', 'patience', 'teamwork'] as const;
const EMOTION_KEYS = ['stress', 'excitement', 'frustration', 'boredom'] as const;
const CONDITION_OPS: readonly AiConditionOperator[] = [
  '==',
  '!=',
  '~=',
  '>',
  '>=',
  '<',
  '<=',
  'exists',
];
const MAX_RECORDS = 4096;
const MAX_DEPTH = 8;

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isOwnId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

export function isAiAuthoredId(value: unknown): value is string {
  return isOwnId(value);
}

export function isAiReferenceId(value: unknown): value is string {
  return (
    isOwnId(value) ||
    (typeof value === 'string' && /^engine:[a-zA-Z0-9_-]{1,80}$/.test(value))
  );
}

function assertKnownKeys(value: Plain, allowed: readonly string[], path: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw Error(`${path}: unknown field "${key}"`);
  }
}

function finiteNumber(value: unknown, path: string, min = -1e6, max = 1e6): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw Error(`${path}: expected a finite number${min !== -1e6 || max !== 1e6 ? ` in ${min}..${max}` : ''}`);
  }
  return value;
}

function optionalString(value: unknown, path: string, max = 1024): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw Error(`${path}: invalid string`);
  return value;
}

function assertBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw Error(`${path}: expected boolean`);
  return value;
}

function normalisedNumber(value: unknown, path: string): number {
  return finiteNumber(value, path, 0, 1);
}

function validateAgentScalarFields(value: Plain, path: string, allowRole: boolean) {
  const stringFields = allowRole
    ? (['role', 'dialogueRole', 'socialId'] as const)
    : (['dialogueRole', 'socialId'] as const);
  for (const field of stringFields) {
    if (value[field] !== undefined && (typeof value[field] !== 'string' || value[field]!.length > 128)) {
      throw Error(`${path}.${field}: invalid string`);
    }
  }
  for (const field of [
    'sightRadius',
    'hearingRadius',
    'moveSpeed',
    'decisionCooldown',
    'softmaxTemperature',
  ] as const) {
    if (value[field] !== undefined) {
      const n = finiteNumber(value[field], `${path}.${field}`);
      if (n <= 0 || n > 10000) throw Error(`${path}.${field}: expected a positive finite number`);
    }
  }
  for (const field of ['conspicuous', 'useBuiltInLocomotion'] as const) {
    assertBoolean(value[field], `${path}.${field}`);
  }
}

export function validateAiAgentConfig(value: unknown, path = 'ai'): AiAgentConfig {
  if (!isPlain(value)) throw Error(`${path}: expected an object`);
  assertKnownKeys(
    value,
    [
      'enabled',
      'behaviour',
      'personality',
      'role',
      'dialogueRole',
      'socialId',
      'sightRadius',
      'hearingRadius',
      'moveSpeed',
      'movementProfile',
      'decisionCooldown',
      'softmaxTemperature',
      'conspicuous',
      'useBuiltInLocomotion',
      'traitBiases',
      'variation',
    ],
    path,
  );
  assertBoolean(value.enabled, `${path}.enabled`);
  for (const field of ['behaviour', 'personality'] as const) {
    if (value[field] !== undefined) {
      if (value[field] !== null && !isAiReferenceId(value[field])) {
        throw Error(`${path}.${field}: invalid reference`);
      }
    }
  }
  validateAgentScalarFields(value, path, true);
  optionalString(value.movementProfile, `${path}.movementProfile`, 128);
  if (value.traitBiases !== undefined) {
    if (!isPlain(value.traitBiases)) throw Error(`${path}.traitBiases: expected an object`);
    for (const [trait, bias] of Object.entries(value.traitBiases)) {
      if (!(TRAIT_KEYS as readonly string[]).includes(trait)) {
        throw Error(`${path}.traitBiases.${trait}: unknown trait`);
      }
      finiteNumber(bias, `${path}.traitBiases.${trait}`, -50, 50);
    }
  }
  if (value.variation !== undefined) normalisedNumber(value.variation, `${path}.variation`);
  return value as unknown as AiAgentConfig;
}

function validateAgentDefaults(value: unknown, path: string): AiAgentDefaults {
  if (!isPlain(value)) throw Error(`${path}: expected an object`);
  assertKnownKeys(
    value,
    [
      'dialogueRole',
      'socialId',
      'sightRadius',
      'hearingRadius',
      'moveSpeed',
      'movementProfile',
      'decisionCooldown',
      'softmaxTemperature',
      'conspicuous',
      'useBuiltInLocomotion',
    ],
    path,
  );
  validateAgentScalarFields(value, path, false);
  optionalString(value.movementProfile, `${path}.movementProfile`, 128);
  return value as AiAgentDefaults;
}

export function validateAiEntityFields(entity: unknown, path = 'entity'): void {
  if (!isPlain(entity)) throw Error(`${path}: expected an entity object`);
  if (entity.ai !== undefined) validateAiAgentConfig(entity.ai, `${path}.ai`);
  if (entity.affordanceProfile !== undefined) {
    if (entity.affordanceProfile !== null && !isAiReferenceId(entity.affordanceProfile)) {
      throw Error(`${path}.affordanceProfile: invalid reference`);
    }
  }
  if (entity.affordances !== undefined) {
    if (!isPlain(entity.affordances)) throw Error(`${path}.affordances: expected an object`);
    const entries = Object.entries(entity.affordances);
    if (entries.length > 128) throw Error(`${path}.affordances: too many channels`);
    for (const [channel, raw] of entries) {
      if (!isAiReferenceId(channel)) throw Error(`${path}.affordances: invalid channel ID "${channel}"`);
      normalisedNumber(raw, `${path}.affordances.${channel}`);
    }
  }
}

function validateCondition(value: unknown, path: string, depth = 0): void {
  if (depth > MAX_DEPTH) throw Error(`${path}: condition nesting exceeds ${MAX_DEPTH}`);
  if (!isPlain(value)) throw Error(`${path}: expected a condition object`);
  assertKnownKeys(value, ['all', 'any', 'not', 'fact', 'op', 'value', 'tag'], path);
  let clauses = 0;
  for (const key of ['all', 'any'] as const) {
    if (value[key] !== undefined) {
      const list = value[key];
      if (!Array.isArray(list) || list.length === 0 || list.length > 32) {
        throw Error(`${path}.${key}: expected a non-empty condition array (max 32)`);
      }
      list.forEach((item, index) => validateCondition(item, `${path}.${key}[${index}]`, depth + 1));
      clauses++;
    }
  }
  if (value.not !== undefined) {
    validateCondition(value.not, `${path}.not`, depth + 1);
    clauses++;
  }
  if (value.fact !== undefined) {
    if (typeof value.fact !== 'string' || !value.fact.trim() || value.fact.length > 128) {
      throw Error(`${path}.fact: invalid fact key`);
    }
    if (value.op !== undefined && !CONDITION_OPS.includes(value.op as AiConditionOperator)) {
      throw Error(`${path}.op: unsupported comparison operator`);
    }
    if (value.value !== undefined && value.value !== null) {
      const type = typeof value.value;
      if (type === 'number' && !Number.isFinite(value.value)) {
        throw Error(`${path}.value: non-finite number`);
      }
      if (type !== 'number' && type !== 'string' && type !== 'boolean') {
        throw Error(`${path}.value: expected a primitive value`);
      }
    }
    clauses++;
  }
  if (value.tag !== undefined) {
    if (typeof value.tag !== 'string' || !value.tag.trim() || value.tag.length > 128) {
      throw Error(`${path}.tag: invalid tag`);
    }
    clauses++;
  }
  if (!clauses) throw Error(`${path}: empty condition`);
}

function validateRange(value: unknown, path: string): void {
  if (!Array.isArray(value) || value.length !== 2) throw Error(`${path}: expected [min, max]`);
  const [min, max] = value;
  finiteNumber(min, `${path}[0]`);
  finiteNumber(max, `${path}[1]`);
  if ((min as number) >= (max as number)) throw Error(`${path}: min must be less than max`);
}

function validateCurve(value: unknown, path: string): void {
  if (!isPlain(value) || typeof value.type !== 'string') throw Error(`${path}: invalid response curve`);
  switch (value.type) {
    case 'linear':
    case 'inverse':
    case 'smoothstep':
      assertKnownKeys(value, ['type'], path);
      return;
    case 'threshold':
      assertKnownKeys(value, ['type', 'threshold', 'below', 'above'], path);
      normalisedNumber(value.threshold, `${path}.threshold`);
      if (value.below !== undefined) finiteNumber(value.below, `${path}.below`);
      if (value.above !== undefined) finiteNumber(value.above, `${path}.above`);
      return;
    case 'power':
      assertKnownKeys(value, ['type', 'exponent'], path);
      if (typeof value.exponent !== 'number' || !Number.isFinite(value.exponent) || value.exponent <= 0 || value.exponent > 100) {
        throw Error(`${path}.exponent: expected a finite number in (0, 100]`);
      }
      return;
    default:
      throw Error(`${path}.type: unknown response curve`);
  }
}

function validateConsiderationInput(value: unknown, path: string): void {
  if (!isPlain(value) || typeof value.source !== 'string') {
    throw Error(`${path}: invalid consideration input`);
  }
  switch (value.source) {
    case 'trait':
      assertKnownKeys(value, ['source', 'trait'], path);
      if (!(TRAIT_KEYS as readonly string[]).includes(String(value.trait))) {
        throw Error(`${path}.trait: unknown trait`);
      }
      return;
    case 'emotion':
      assertKnownKeys(value, ['source', 'emotion'], path);
      if (!(EMOTION_KEYS as readonly string[]).includes(String(value.emotion))) {
        throw Error(`${path}.emotion: unknown emotion`);
      }
      return;
    case 'affordance':
      assertKnownKeys(value, ['source', 'channel'], path);
      if (!isAiReferenceId(value.channel)) throw Error(`${path}.channel: invalid channel reference`);
      return;
    case 'distance':
    case 'health':
      assertKnownKeys(value, ['source'], path);
      return;
    case 'memory':
      assertKnownKeys(value, ['source', 'metric'], path);
      if (value.metric !== 'salience' && value.metric !== 'age') {
        throw Error(`${path}.metric: expected salience or age`);
      }
      return;
    case 'fact':
      assertKnownKeys(value, ['source', 'key'], path);
      if (typeof value.key !== 'string' || !value.key.trim() || value.key.length > 128) {
        throw Error(`${path}.key: invalid fact key`);
      }
      return;
    case 'constant':
      assertKnownKeys(value, ['source', 'value'], path);
      finiteNumber(value.value, `${path}.value`);
      return;
    default:
      throw Error(`${path}.source: unknown consideration input`);
  }
}

function validateConsiderationDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a consideration object`);
  assertKnownKeys(value, ['name', 'description', 'terms', 'operator', 'weight'], path);
  optionalString(value.name, `${path}.name`, 128);
  optionalString(value.description, `${path}.description`);
  if (!Array.isArray(value.terms) || value.terms.length === 0 || value.terms.length > 8) {
    throw Error(`${path}.terms: expected 1..8 terms`);
  }
  value.terms.forEach((term, index) => {
    const termPath = `${path}.terms[${index}]`;
    if (!isPlain(term)) throw Error(`${termPath}: expected an object`);
    assertKnownKeys(term, ['input', 'range', 'curve'], termPath);
    validateConsiderationInput(term.input, `${termPath}.input`);
    validateRange(term.range, `${termPath}.range`);
    validateCurve(term.curve, `${termPath}.curve`);
  });
  if (value.terms.length > 1) {
    if (!['sum', 'product', 'min', 'max'].includes(String(value.operator))) {
      throw Error(`${path}.operator: composite considerations require sum, product, min or max`);
    }
  } else if (value.operator !== undefined) {
    throw Error(`${path}.operator: single-input considerations must not set an operator`);
  }
  finiteNumber(value.weight, `${path}.weight`, -10000, 10000);
}

function validateConsiderationUse(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: invalid consideration use`);
  if (value.ref !== undefined) {
    assertKnownKeys(value, ['ref', 'weight'], path);
    if (!isAiReferenceId(value.ref)) throw Error(`${path}.ref: invalid consideration reference`);
    if (value.weight !== undefined) finiteNumber(value.weight, `${path}.weight`, -10000, 10000);
    return;
  }
  validateConsiderationDefinition(value, path);
}

function validateTargetSpec(value: unknown, path: string): void {
  if (!isPlain(value) || typeof value.kind !== 'string') throw Error(`${path}: invalid action target`);
  switch (value.kind) {
    case 'self':
      assertKnownKeys(value, ['kind'], path);
      return;
    case 'entity':
      assertKnownKeys(value, ['kind', 'source', 'range', 'stopDistance'], path);
      if (value.source !== undefined && value.source !== 'perceived' && value.source !== 'remembered') {
        throw Error(`${path}.source: expected perceived or remembered`);
      }
      if (finiteNumber(value.range, `${path}.range`, 0, 10000) <= 0) {
        throw Error(`${path}.range: expected a positive range`);
      }
      if (value.stopDistance !== undefined) {
        finiteNumber(value.stopDistance, `${path}.stopDistance`, 0, 10000);
      }
      return;
    case 'pointAroundSelf': {
      assertKnownKeys(value, ['kind', 'minRadius', 'maxRadius'], path);
      const minRadius =
        value.minRadius === undefined
          ? 0
          : finiteNumber(value.minRadius, `${path}.minRadius`, 0, 1000);
      const maxRadius = finiteNumber(value.maxRadius, `${path}.maxRadius`, 0, 1000);
      if (minRadius > maxRadius) throw Error(`${path}: minRadius must not exceed maxRadius`);
      return;
    }
    case 'memory':
      assertKnownKeys(value, ['kind', 'mode', 'tag', 'minSalience', 'distance'], path);
      if (value.mode !== 'toward' && value.mode !== 'away') {
        throw Error(`${path}.mode: expected toward or away`);
      }
      if (value.tag !== undefined && (typeof value.tag !== 'string' || !value.tag || value.tag.length > 128)) {
        throw Error(`${path}.tag: invalid tag`);
      }
      if (value.minSalience !== undefined) normalisedNumber(value.minSalience, `${path}.minSalience`);
      if (value.distance !== undefined) finiteNumber(value.distance, `${path}.distance`, 0, 1000);
      return;
    case 'stimulus':
      assertKnownKeys(value, ['kind', 'mode', 'tag', 'minIntensity', 'distance'], path);
      if (value.mode !== 'toward' && value.mode !== 'away') {
        throw Error(`${path}.mode: expected toward or away`);
      }
      if (value.tag !== undefined && (typeof value.tag !== 'string' || !value.tag || value.tag.length > 128)) {
        throw Error(`${path}.tag: invalid tag`);
      }
      if (value.minIntensity !== undefined) {
        normalisedNumber(value.minIntensity, `${path}.minIntensity`);
      }
      if (value.distance !== undefined) finiteNumber(value.distance, `${path}.distance`, 0, 1000);
      return;
    default:
      throw Error(`${path}.kind: unknown action target`);
  }
}

function validateStepTimeout(step: Plain, path: string): void {
  if (step.timeoutSec !== undefined) {
    const timeout = finiteNumber(step.timeoutSec, `${path}.timeoutSec`, 0, 3600);
    if (timeout <= 0) throw Error(`${path}.timeoutSec: expected a positive timeout`);
  }
}

function validateActionStep(value: unknown, path: string): void {
  if (!isPlain(value) || typeof value.kind !== 'string') throw Error(`${path}: invalid action step`);
  validateStepTimeout(value, path);
  switch (value.kind) {
    case 'navigate':
      assertKnownKeys(value, ['kind', 'to', 'stopDistance', 'sampleNear', 'timeoutSec'], path);
      if (value.to !== 'target' && value.to !== 'targetPoint') throw Error(`${path}.to: invalid target`);
      if (value.stopDistance !== undefined) finiteNumber(value.stopDistance, `${path}.stopDistance`, 0, 1000);
      assertBoolean(value.sampleNear, `${path}.sampleNear`);
      return;
    case 'face':
      assertKnownKeys(value, ['kind', 'toward', 'yawOffset', 'timeoutSec'], path);
      if (value.toward !== 'target' && value.toward !== 'targetPoint') throw Error(`${path}.toward: invalid target`);
      if (value.yawOffset !== undefined) finiteNumber(value.yawOffset, `${path}.yawOffset`, -360, 360);
      return;
    case 'animate': {
      assertKnownKeys(
        value,
        ['kind', 'clip', 'state', 'durationSec', 'loop', 'speed', 'onComplete', 'fadeIn', 'awaitCompletion', 'timeoutSec'],
        path,
      );
      if (typeof value.clip !== 'string' || !value.clip.trim() || value.clip.length > 128) {
        throw Error(`${path}.clip: invalid animation clip`);
      }
      if (value.state !== undefined && (typeof value.state !== 'string' || !value.state.trim() || value.state.length > 64)) {
        throw Error(`${path}.state: invalid animation state`);
      }
      if (value.durationSec !== undefined) finiteNumber(value.durationSec, `${path}.durationSec`, 0, 3600);
      if (value.speed !== undefined) finiteNumber(value.speed, `${path}.speed`, 0.05, 4);
      if (value.fadeIn !== undefined) finiteNumber(value.fadeIn, `${path}.fadeIn`, 0, 2);
      if (value.onComplete !== undefined && value.onComplete !== 'return' && value.onComplete !== 'hold') {
        throw Error(`${path}.onComplete: expected "return" or "hold"`);
      }
      const loop = assertBoolean(value.loop, `${path}.loop`) ?? false;
      const awaitCompletion = assertBoolean(value.awaitCompletion, `${path}.awaitCompletion`) ?? true;
      if (awaitCompletion && loop) throw Error(`${path}: looping animations cannot await completion`);
      if (awaitCompletion && (value.durationSec === undefined || (value.durationSec as number) <= 0)) {
        throw Error(`${path}.durationSec: required when awaiting animation completion`);
      }
      return;
    }
    case 'interact':
      assertKnownKeys(value, ['kind', 'interaction', 'timeoutSec'], path);
      if (value.interaction !== undefined) {
        if (typeof value.interaction !== 'string' || !value.interaction.trim() || value.interaction.length > 128) {
          throw Error(`${path}.interaction: invalid interaction ID`);
        }
      }
      return;
    case 'wait':
      assertKnownKeys(value, ['kind', 'seconds'], path);
      if (finiteNumber(value.seconds, `${path}.seconds`, 0, 3600) <= 0) {
        throw Error(`${path}.seconds: expected a positive duration`);
      }
      return;
    case 'lua': {
      assertKnownKeys(value, ['kind', 'module', 'export', 'args', 'timeoutSec'], path);
      if (typeof value.module !== 'string' || !value.module.trim() || value.module.length > 200) {
        throw Error(`${path}.module: invalid Lua module ID`);
      }
      if (typeof value.export !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.export)) {
        throw Error(`${path}.export: invalid Lua export name`);
      }
      if (value.args !== undefined) {
        if (!isPlain(value.args) || Object.keys(value.args).length > 64) {
          throw Error(`${path}.args: expected an object with at most 64 entries`);
        }
        for (const [key, arg] of Object.entries(value.args)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw Error(`${path}.args.${key}: invalid key`);
          if (typeof arg === 'number' && !Number.isFinite(arg)) throw Error(`${path}.args.${key}: non-finite number`);
          if (!['string', 'number', 'boolean'].includes(typeof arg)) {
            throw Error(`${path}.args.${key}: expected a scalar value`);
          }
        }
      }
      return;
    }
    default:
      throw Error(`${path}.kind: unknown action step`);
  }
}

function validateInterruptionPolicy(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected an interruption policy object`);
  assertKnownKeys(value, ['cancelWhen', 'allowInterruption', 'switchThreshold', 'reevaluateAfterSec'], path);
  if (value.cancelWhen !== undefined) validateCondition(value.cancelWhen, `${path}.cancelWhen`);
  assertBoolean(value.allowInterruption, `${path}.allowInterruption`);
  if (value.switchThreshold !== undefined) finiteNumber(value.switchThreshold, `${path}.switchThreshold`, 0, 1e6);
  if (value.reevaluateAfterSec !== undefined) {
    const interval = finiteNumber(value.reevaluateAfterSec, `${path}.reevaluateAfterSec`, 0, 3600);
    if (interval <= 0) throw Error(`${path}.reevaluateAfterSec: expected a positive interval`);
  }
}

function validateActionDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected an action definition`);
  assertKnownKeys(value, ['name', 'description', 'target', 'eligibility', 'scoring', 'steps', 'cooldownSec', 'maxDurationSec', 'interruption'], path);
  optionalString(value.name, `${path}.name`, 128);
  optionalString(value.description, `${path}.description`);
  validateTargetSpec(value.target, `${path}.target`);
  if (value.eligibility !== undefined) validateCondition(value.eligibility, `${path}.eligibility`);
  if (!isPlain(value.scoring)) throw Error(`${path}.scoring: expected an object`);
  assertKnownKeys(value.scoring, ['base', 'considerations'], `${path}.scoring`);
  finiteNumber(value.scoring.base, `${path}.scoring.base`);
  if (!Array.isArray(value.scoring.considerations) || value.scoring.considerations.length > 32) {
    throw Error(`${path}.scoring.considerations: expected an array (max 32)`);
  }
  value.scoring.considerations.forEach((item, index) =>
    validateConsiderationUse(item, `${path}.scoring.considerations[${index}]`),
  );
  if (!Array.isArray(value.steps) || value.steps.length > 32) {
    throw Error(`${path}.steps: expected an array (max 32)`);
  }
  value.steps.forEach((step, index) => validateActionStep(step, `${path}.steps[${index}]`));
  if (value.cooldownSec !== undefined) finiteNumber(value.cooldownSec, `${path}.cooldownSec`, 0, 3600);
  if (value.maxDurationSec !== undefined) {
    const max = finiteNumber(value.maxDurationSec, `${path}.maxDurationSec`, 0, 3600);
    if (max <= 0) throw Error(`${path}.maxDurationSec: expected a positive duration`);
  }
  if (value.interruption !== undefined) validateInterruptionPolicy(value.interruption, `${path}.interruption`);
}

function validateBehaviourDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a behaviour definition`);
  assertKnownKeys(value, ['name', 'description', 'defaults', 'defaultPersonality', 'actions', 'situations'], path);
  optionalString(value.name, `${path}.name`, 128);
  optionalString(value.description, `${path}.description`);
  if (value.defaults !== undefined) validateAgentDefaults(value.defaults, `${path}.defaults`);
  if (value.defaultPersonality !== undefined) {
    if (value.defaultPersonality !== null && !isAiReferenceId(value.defaultPersonality)) {
      throw Error(`${path}.defaultPersonality: invalid reference`);
    }
  }
  if (!Array.isArray(value.actions) || value.actions.length > 128) {
    throw Error(`${path}.actions: expected an array (max 128)`);
  }
  value.actions.forEach((binding, index) => {
    const bindingPath = `${path}.actions[${index}]`;
    if (!isPlain(binding)) throw Error(`${bindingPath}: expected an object`);
    assertKnownKeys(binding, ['action', 'weight'], bindingPath);
    if (!isAiReferenceId(binding.action)) throw Error(`${bindingPath}.action: invalid action reference`);
    if (binding.weight !== undefined) finiteNumber(binding.weight, `${bindingPath}.weight`, 0, 10000);
  });
  if (value.situations !== undefined) {
    if (!Array.isArray(value.situations) || value.situations.length > 64) {
      throw Error(`${path}.situations: expected an array (max 64)`);
    }
    const seen = new Set<string>();
    value.situations.forEach((id, index) => {
      if (!isAiReferenceId(id)) throw Error(`${path}.situations[${index}]: invalid situation reference`);
      if (seen.has(id)) throw Error(`${path}.situations[${index}]: duplicate situation reference`);
      seen.add(id);
    });
  }
}

function validateAppraisal(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected an appraisal object`);
  assertKnownKeys(value, ['enter', 'tick'], path);
  for (const phase of ['enter', 'tick'] as const) {
    if (value[phase] === undefined) continue;
    if (!isPlain(value[phase])) throw Error(`${path}.${phase}: expected an emotion delta object`);
    for (const [emotion, delta] of Object.entries(value[phase] as Plain)) {
      if (!(EMOTION_KEYS as readonly string[]).includes(emotion)) {
        throw Error(`${path}.${phase}.${emotion}: unknown emotion`);
      }
      finiteNumber(delta, `${path}.${phase}.${emotion}`);
    }
  }
}

function validateSituationDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a situation definition`);
  assertKnownKeys(value, ['name', 'priority', 'minDuration', 'cooldown', 'when', 'exit', 'appraisal'], path);
  optionalString(value.name, `${path}.name`, 128);
  if (value.priority !== undefined) finiteNumber(value.priority, `${path}.priority`);
  for (const field of ['minDuration', 'cooldown'] as const) {
    if (value[field] !== undefined) finiteNumber(value[field], `${path}.${field}`, 0, 3600);
  }
  if (value.when !== undefined) validateCondition(value.when, `${path}.when`);
  if (value.exit !== undefined) validateCondition(value.exit, `${path}.exit`);
  if (value.appraisal !== undefined) validateAppraisal(value.appraisal, `${path}.appraisal`);
}

function validateDialogueLine(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a dialogue line`);
  assertKnownKeys(value, ['key', 'text', 'weight', 'tone', 'condition'], path);
  optionalString(value.key, `${path}.key`, 64);
  if (typeof value.text !== 'string' || !value.text || value.text.length > 2048) {
    throw Error(`${path}.text: invalid line text`);
  }
  if (value.weight !== undefined) finiteNumber(value.weight, `${path}.weight`, 0, 10000);
  optionalString(value.tone, `${path}.tone`, 64);
  if (value.condition !== undefined) validateCondition(value.condition, `${path}.condition`);
}

function validateDialoguePoolDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a dialogue pool definition`);
  assertKnownKeys(value, ['triggers', 'role', 'priority', 'weight', 'cooldown', 'speakerCooldown', 'condition', 'lines'], path);
  if (!Array.isArray(value.triggers) || !value.triggers.length || value.triggers.length > 32) {
    throw Error(`${path}.triggers: expected 1..32 trigger strings`);
  }
  value.triggers.forEach((trigger, index) => {
    if (typeof trigger !== 'string' || !trigger || trigger.length > 128) {
      throw Error(`${path}.triggers[${index}]: invalid trigger`);
    }
  });
  optionalString(value.role, `${path}.role`, 64);
  if (value.priority !== undefined) finiteNumber(value.priority, `${path}.priority`);
  if (value.weight !== undefined) finiteNumber(value.weight, `${path}.weight`, 0, 10000);
  for (const field of ['cooldown', 'speakerCooldown'] as const) {
    if (value[field] !== undefined) finiteNumber(value[field], `${path}.${field}`, 0, 3600);
  }
  if (value.condition !== undefined) validateCondition(value.condition, `${path}.condition`);
  if (!Array.isArray(value.lines) || !value.lines.length || value.lines.length > 128) {
    throw Error(`${path}.lines: expected 1..128 dialogue lines`);
  }
  value.lines.forEach((line, index) => validateDialogueLine(line, `${path}.lines[${index}]`));
}

function validateChannelDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected an affordance channel definition`);
  assertKnownKeys(value, ['name', 'description'], path);
  optionalString(value.name, `${path}.name`, 128);
  optionalString(value.description, `${path}.description`);
}

function validateProfileDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected an affordance profile definition`);
  assertKnownKeys(value, ['name', 'description', 'values'], path);
  optionalString(value.name, `${path}.name`, 128);
  optionalString(value.description, `${path}.description`);
  if (!isPlain(value.values)) throw Error(`${path}.values: expected an object`);
  const entries = Object.entries(value.values);
  if (entries.length > 128) throw Error(`${path}.values: too many channels`);
  for (const [channel, raw] of entries) {
    if (!isAiReferenceId(channel)) throw Error(`${path}.values: invalid channel ID "${channel}"`);
    normalisedNumber(raw, `${path}.values.${channel}`);
  }
}

function validateFactProviderDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a fact provider definition`);
  assertKnownKeys(value, ['module', 'export', 'timeoutSec'], path);
  if (typeof value.module !== 'string' || !value.module.trim() || value.module.length > 200) {
    throw Error(`${path}.module: invalid Lua module ID`);
  }
  if (typeof value.export !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.export)) {
    throw Error(`${path}.export: invalid Lua export name`);
  }
  if (value.timeoutSec !== undefined) {
    const timeout = finiteNumber(value.timeoutSec, `${path}.timeoutSec`, 0, 0.2);
    if (timeout <= 0) throw Error(`${path}.timeoutSec: expected a positive timeout (max 0.2s)`);
  }
}

function validatePersonalityDefinition(value: unknown, path: string): void {
  if (!isPlain(value)) throw Error(`${path}: expected a personality profile definition`);
  assertKnownKeys(value, ['name', 'description', 'traitBiases', 'variation'], path);
  optionalString(value.name, `${path}.name`, 128);
  optionalString(value.description, `${path}.description`);
  if (value.traitBiases !== undefined) {
    if (!isPlain(value.traitBiases)) throw Error(`${path}.traitBiases: expected an object`);
    for (const [trait, bias] of Object.entries(value.traitBiases)) {
      if (!(TRAIT_KEYS as readonly string[]).includes(trait)) {
        throw Error(`${path}.traitBiases.${trait}: unknown trait`);
      }
      finiteNumber(bias, `${path}.traitBiases.${trait}`, -50, 50);
    }
  }
  if (value.variation !== undefined) normalisedNumber(value.variation, `${path}.variation`);
}

function validateRecord(
  collection: AiDefinitionCollection,
  value: unknown,
  path: string,
): void {
  switch (collection) {
    case 'channels':
      validateChannelDefinition(value, path);
      return;
    case 'profiles':
      validateProfileDefinition(value, path);
      return;
    case 'personalities':
      validatePersonalityDefinition(value, path);
      return;
    case 'behaviours':
      validateBehaviourDefinition(value, path);
      return;
    case 'actions':
      validateActionDefinition(value, path);
      return;
    case 'considerations':
      validateConsiderationDefinition(value, path);
      return;
    case 'situations':
      validateSituationDefinition(value, path);
      return;
    case 'dialoguePools':
      validateDialoguePoolDefinition(value, path);
      return;
    case 'factProviders':
      validateFactProviderDefinition(value, path);
      return;
  }
}

/**
 * Structural validation for an AI definition document. Does not resolve references to
 * definitions that may live in another attached library; use validateAiReferences for that.
 */
export function parseAiDefinitions(value: unknown, label = 'ai'): AiDefinitions {
  if (!isPlain(value)) throw Error(`${label}: expected an AI definitions object`);
  for (const key of Object.keys(value)) {
    if (!(AI_DEFINITION_COLLECTIONS as readonly string[]).includes(key)) {
      throw Error(`${label}.${key}: unknown AI definition collection`);
    }
  }
  const result: AiDefinitions = {};
  for (const collection of AI_DEFINITION_COLLECTIONS) {
    const raw = value[collection];
    if (raw === undefined) continue;
    if (!isPlain(raw)) throw Error(`${label}.${collection}: expected an object keyed by ID`);
    const entries = Object.entries(raw);
    if (entries.length > MAX_RECORDS) throw Error(`${label}.${collection}: too many definitions`);
    const reserved = ENGINE_AI_DEFINITIONS[collection] ?? {};
    for (const [id, definition] of entries) {
      if (!isAiAuthoredId(id)) throw Error(`${label}.${collection}: invalid definition ID "${id}"`);
      if (Object.hasOwn(reserved, id)) {
        throw Error(`${label}.${collection}.${id}: reserved engine definition`);
      }
      validateRecord(collection, definition, `${label}.${collection}.${id}`);
    }
    (result as Record<string, unknown>)[collection] = raw;
  }
  return result;
}

export interface AiReferenceEntity {
  /** Optional diagnostic label (entity name/id) used in validation errors. */
  label?: string;
  ai?: AiAgentConfig;
  affordances?: Record<string, number>;
  affordanceProfile?: string | null;
}

export interface AiReferenceScope {
  entities?: readonly AiReferenceEntity[];
  prefabs?: Readonly<Record<string, { nodes: readonly AiReferenceEntity[] }>>;
  agentConfigs?: Readonly<Record<string, AiAgentConfig>>;
  /** Resolve whether a script ID is an eligible callback module for actions. */
  callbackModule?: (scriptId: string) => boolean;
}

function hasDefinition(
  definitions: AiDefinitions,
  collection: AiDefinitionCollection,
  id: string,
): boolean {
  return Boolean(
    Object.hasOwn(definitions[collection] ?? {}, id) ||
      Object.hasOwn(ENGINE_AI_DEFINITIONS[collection] ?? {}, id),
  );
}

function validateAgentConfigReferences(
  config: AiAgentConfig,
  definitions: AiDefinitions,
  path: string,
): void {
  if (config.behaviour !== undefined && config.behaviour !== null) {
    if (!hasDefinition(definitions, 'behaviours', config.behaviour)) {
      throw Error(`${path}.behaviour: unknown behaviour "${config.behaviour}"`);
    }
  }
  if (config.personality !== undefined && config.personality !== null) {
    if (!hasDefinition(definitions, 'personalities', config.personality)) {
      throw Error(`${path}.personality: unknown personality "${config.personality}"`);
    }
  }
}

function validateConsiderationReferences(
  consideration: ConsiderationDefinition,
  definitions: AiDefinitions,
  path: string,
): void {
  consideration.terms.forEach((term, index) => {
    if (term.input.source === 'affordance' && !hasDefinition(definitions, 'channels', term.input.channel)) {
      throw Error(`${path}.terms[${index}].input.channel: unknown affordance channel "${term.input.channel}"`);
    }
    if (term.input.source === 'fact' && term.input.key.toLowerCase().startsWith('lua.')) {
      const provider = term.input.key.slice(4);
      if (!hasDefinition(definitions, 'factProviders', provider)) {
        throw Error(`${path}.terms[${index}].input.key: unknown fact provider "${provider}"`);
      }
    }
  });
}

function validateConditionFactReferences(
  condition: AiConditionSpec | undefined,
  definitions: AiDefinitions,
  path: string,
): void {
  if (!condition) return;
  if (typeof condition.fact === 'string' && condition.fact.toLowerCase().startsWith('lua.')) {
    const provider = condition.fact.slice(4);
    if (!hasDefinition(definitions, 'factProviders', provider)) {
      throw Error(`${path}.fact: unknown fact provider "${provider}"`);
    }
  }
  condition.all?.forEach((child, index) =>
    validateConditionFactReferences(child, definitions, `${path}.all[${index}]`),
  );
  condition.any?.forEach((child, index) =>
    validateConditionFactReferences(child, definitions, `${path}.any[${index}]`),
  );
  validateConditionFactReferences(condition.not, definitions, `${path}.not`);
}

/**
 * Resolve references against the effective (already merged) AI definitions and the authored
 * content scope. Throws on the first missing/invalid reference with a diagnostic path.
 */
export function validateAiReferences(
  definitions: AiDefinitions | undefined,
  scope: AiReferenceScope = {},
): void {
  const defs = definitions ?? {};
  for (const [id, profile] of Object.entries(defs.profiles ?? {})) {
    for (const channel of Object.keys(profile.values)) {
      if (!hasDefinition(defs, 'channels', channel)) {
        throw Error(`ai.profiles.${id}.values: unknown affordance channel "${channel}"`);
      }
    }
  }
  for (const [id, behaviour] of Object.entries(defs.behaviours ?? {})) {
    if (behaviour.defaultPersonality !== undefined && behaviour.defaultPersonality !== null) {
      if (!hasDefinition(defs, 'personalities', behaviour.defaultPersonality)) {
        throw Error(
          `ai.behaviours.${id}.defaultPersonality: unknown personality "${behaviour.defaultPersonality}"`,
        );
      }
    }
    behaviour.actions.forEach((binding, index) => {
      if (!hasDefinition(defs, 'actions', binding.action)) {
        throw Error(`ai.behaviours.${id}.actions[${index}].action: unknown action "${binding.action}"`);
      }
    });
    behaviour.situations?.forEach((situation, index) => {
      if (!hasDefinition(defs, 'situations', situation)) {
        throw Error(`ai.behaviours.${id}.situations[${index}]: unknown situation "${situation}"`);
      }
    });
  }
  for (const [id, consideration] of Object.entries(defs.considerations ?? {})) {
    validateConsiderationReferences(consideration, defs, `ai.considerations.${id}`);
  }
  for (const [id, provider] of Object.entries(defs.factProviders ?? {})) {
    if (scope.callbackModule && !scope.callbackModule(provider.module)) {
      throw Error(`ai.factProviders.${id}.module: "${provider.module}" is not a callback module`);
    }
  }
  for (const [id, action] of Object.entries(defs.actions ?? {})) {
    validateConditionFactReferences(action.eligibility, defs, `ai.actions.${id}.eligibility`);
    validateConditionFactReferences(
      action.interruption?.cancelWhen,
      defs,
      `ai.actions.${id}.interruption.cancelWhen`,
    );
    action.scoring.considerations.forEach((use, index) => {
      const path = `ai.actions.${id}.scoring.considerations[${index}]`;
      if ('ref' in use) {
        if (!hasDefinition(defs, 'considerations', use.ref)) {
          throw Error(`${path}.ref: unknown consideration "${use.ref}"`);
        }
      } else {
        validateConsiderationReferences(use, defs, path);
      }
    });
    action.steps.forEach((step, index) => {
      if (step.kind === 'lua' && scope.callbackModule && !scope.callbackModule(step.module)) {
        throw Error(`ai.actions.${id}.steps[${index}].module: "${step.module}" is not a callback module`);
      }
    });
  }
  for (const [id, situation] of Object.entries(defs.situations ?? {})) {
    validateConditionFactReferences(situation.when, defs, `ai.situations.${id}.when`);
    validateConditionFactReferences(situation.exit, defs, `ai.situations.${id}.exit`);
  }
  for (const [id, pool] of Object.entries(defs.dialoguePools ?? {})) {
    validateConditionFactReferences(pool.condition, defs, `ai.dialoguePools.${id}.condition`);
    pool.lines.forEach((line, index) =>
      validateConditionFactReferences(line.condition, defs, `ai.dialoguePools.${id}.lines[${index}].condition`),
    );
  }
  for (const [id, config] of Object.entries(scope.agentConfigs ?? {})) {
    validateAgentConfigReferences(config, defs, id);
  }
  const validateEntity = (entity: AiReferenceEntity, path: string) => {
    if (entity.ai) validateAgentConfigReferences(entity.ai, defs, `${path}.ai`);
    if (entity.affordanceProfile !== undefined && entity.affordanceProfile !== null) {
      if (!hasDefinition(defs, 'profiles', entity.affordanceProfile)) {
        throw Error(`${path}.affordanceProfile: unknown affordance profile "${entity.affordanceProfile}"`);
      }
    }
    for (const channel of Object.keys(entity.affordances ?? {})) {
      if (!hasDefinition(defs, 'channels', channel)) {
        throw Error(`${path}.affordances: unknown affordance channel "${channel}"`);
      }
    }
  };
  (scope.entities ?? []).forEach((entity, index) =>
    validateEntity(entity, `entities[${entity.label ?? index}]`),
  );
  for (const [id, prefab] of Object.entries(scope.prefabs ?? {})) {
    prefab.nodes.forEach((node, index) =>
      validateEntity(node, `prefabs.${id}.nodes[${node.label ?? index}]`),
    );
  }
}

const effectiveDefinitionsCache = new WeakMap<AiDefinitions, AiDefinitions>();

/** Authoritative merged lookup including reserved engine-owned baseline definitions. */
export function effectiveAiDefinitions(authored?: AiDefinitions): AiDefinitions {
  if (authored) {
    const cached = effectiveDefinitionsCache.get(authored);
    if (cached) return cached;
  }
  const out: AiDefinitions = {};
  for (const collection of AI_DEFINITION_COLLECTIONS) {
    const base = ENGINE_AI_DEFINITIONS[collection];
    const overlay = authored?.[collection];
    if (!base && !overlay) continue;
    (out as Record<string, unknown>)[collection] = {
      ...(base ? structuredClone(base) : {}),
      ...(overlay ? structuredClone(overlay) : {}),
    };
  }
  if (authored) effectiveDefinitionsCache.set(authored, out);
  return out;
}

export function mergeAiDefinitions(
  base: AiDefinitions | undefined,
  overlay: AiDefinitions | undefined,
): AiDefinitions | undefined {
  const checkedBase = base === undefined ? undefined : parseAiDefinitions(base, 'ai');
  const checkedOverlay = overlay === undefined ? undefined : parseAiDefinitions(overlay, 'ai');
  if (!checkedBase && !checkedOverlay) return undefined;
  const next: AiDefinitions = {};
  for (const collection of AI_DEFINITION_COLLECTIONS) {
    const merged: Record<string, unknown> = {};
    for (const [id, record] of Object.entries(checkedBase?.[collection] ?? {})) {
      merged[id] = structuredClone(record);
    }
    for (const [id, record] of Object.entries(checkedOverlay?.[collection] ?? {})) {
      merged[id] = structuredClone(record);
    }
    if (Object.keys(merged).length) {
      (next as Record<string, unknown>)[collection] = merged;
    }
  }
  return Object.keys(next).length ? next : {};
}

export function stripAuthoritativeAiFields<
  T extends { ai?: unknown; affordances?: unknown; affordanceProfile?: unknown },
>(entity: T): T {
  const { ai: _ai, affordances: _affordances, affordanceProfile: _profile, ...rest } = entity;
  return rest as T;
}

export function hasAuthoritativeAiFields(entity: {
  ai?: unknown;
  affordances?: unknown;
  affordanceProfile?: unknown;
}): boolean {
  return entity.ai !== undefined || entity.affordances !== undefined || entity.affordanceProfile !== undefined;
}

