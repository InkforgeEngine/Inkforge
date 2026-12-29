import { clearSight } from '../surfaces';
import type { Entity, SceneData } from '../scene';
import type { Zone } from '../world';
import type { NavDirector, NavEvent } from '../navigation/director';
import type { GameKeyStore } from '../gameplay/gameKeys';
import type { PlayerDataStore } from '../gameplay/playerData';
import { DialogueDirector, type DialogueAgentContext } from './dialogue';
import { FactBag } from './factBag';
import { appraiseStimulus, computeEmotionBaseline, decayEmotion, NpcMind, rollNpcTraits } from './mind';
import { SituationEvaluator } from './situations';
import { StimulusBus, type EmitStimulusOptions } from './stimulusBus';
import type {
  AffordanceValues,
  AiAgentConfig,
  DialoguePoolDefinition,
  EmotionState,
  NpcDialogueSpokenEvent,
  NpcTraits,
  SavedNpcState,
  SituationDefinition,
  Stimulus,
  Vec3,
} from './types';
import {
  effectiveAiDefinitions,
  type ActionDefinition,
  type AiActionStep,
  type AiDefinitions,
  type AiFactProviderDefinition,
} from './definitions';
import { resolveEntityAffordances } from './affordances';
import {
  resolveAgentConfiguration,
  type ResolvedAiAgentConfig,
} from './agentConfig';
import {
  applyActionWeight,
  scoreAction,
  type ConsiderationContext,
  type ScoreBreakdown,
} from './evaluation';
import {
  candidateTargetAffordances,
  generateCandidates,
  luaCandidateFromPayload,
  type ActionCandidate,
  type CandidateBudget,
  type CandidateTarget,
} from './candidates';
import {
  claimSharedDecisionBudget,
  recordSharedDecisionWork,
  sharedDecisionBudgetStats,
  type SharedDecisionBudgetStats,
} from './scheduler';

const PERCEPTION_INTERVAL_SEC = 0.5;

export interface AiRuntimeLimits {
  maxCandidatesPerAgent: number;
  maxTargetsPerAction: number;
  maxFactProviderCalls: number;
  maxConsiderationTermsPerDecision: number;
  /** Admission limit per 1/60 simulation tick. */
  maxDecisionEvaluationsPerTick: number;
  /** Admission limit per authoritative Simulation.update call (normally 3 ticks at 20 Hz). */
  maxDecisionEvaluationsPerUpdate: number;
  maxStepTransitionsPerTick: number;
  maxConcurrentLuaCallbacks: number;
  maxLuaStartsPerTick: number;
}

export interface AiAgentScheduleStats {
  entityId: string;
  due: number;
  admitted: number;
  completed: number;
  skippedActiveLocked: number;
  deferredAdmissions: number;
  deferredEvaluations: number;
  waitingForAdmission: boolean;
  waitSince?: number;
  lastWaitMs?: number;
  maxWaitMs?: number;
  lastDecisionAt?: number;
  lastDecisionMs?: number;
  lastLatenessMs?: number;
  decisionDueAt: number;
}

export interface AiSchedulerStats {
  limits: AiRuntimeLimits;
  shared: SharedDecisionBudgetStats;
  pendingLuaCallbacks: number;
  updateAdmissions: number;
  decisions: {
    due: number;
    admitted: number;
    completed: number;
    skippedActiveLocked: number;
    deferredAdmissions: number;
    deferredEvaluations: number;
    budgetExhausted: number;
  };
  perAgent: Record<string, AiAgentScheduleStats>;
}

export const DEFAULT_AI_LIMITS: AiRuntimeLimits = {
  maxCandidatesPerAgent: 64,
  maxTargetsPerAction: 8,
  maxFactProviderCalls: 8,
  maxConsiderationTermsPerDecision: 512,
  maxDecisionEvaluationsPerTick: 4,
  maxDecisionEvaluationsPerUpdate: 12,
  maxStepTransitionsPerTick: 32,
  maxConcurrentLuaCallbacks: 8,
  maxLuaStartsPerTick: 4,
};

function classifyRelationshipTier(value: number): string {
  if (value <= -7) return 'hatred';
  if (value <= -4) return 'strong_dislike';
  if (value < 0) return 'distrust';
  if (value < 1e-6) return 'neutral';
  if (value < 4) return 'acquaintance';
  if (value < 7) return 'friendly';
  if (value < 9) return 'trusted_ally';
  if (value < 10) return 'close_companion';
  return 'deep_bond';
}

function stableSeed(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function deterministicRng(seedText: string): () => number {
  let state = stableSeed(seedText) || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

export interface AiRejectedCandidate {
  actionId: string;
  targetKey: string;
  reason: string;
  details?: string;
}

export interface AiEvaluatedCandidateDiagnostic {
  actionId: string;
  targetKey: string;
  label: string;
  score: number;
  rawScore: number;
  baseScore?: number;
  weight: number;
  targetEntityId?: string;
  targetPoint?: Vec3;
  source: 'authored' | 'lua';
  selected?: boolean;
  selectionProbability?: number;
  breakdown?: ScoreBreakdown;
}

export type AiCandidateEvaluationStatus =
  | 'eligible'
  | 'ineligible'
  | 'skipped'
  | 'not-evaluated';

export interface AiCandidateOutcomeDiagnostic {
  actionId: string;
  targetKey: string;
  label: string;
  targetEntityId?: string;
  targetPoint?: Vec3;
  source: 'authored' | 'lua';
  packageWeight: number;
  status: AiCandidateEvaluationStatus;
  reason?: string;
  accepted: boolean;
  baseScore?: number;
  rawScore?: number;
  score?: number;
  selected?: boolean;
  selectionProbability?: number;
  breakdown?: ScoreBreakdown;
}

export interface AiDecisionDiagnostic {
  decisionId?: number;
  at: number;
  outcome: 'selected' | 'kept-active' | 'no-eligible' | 'deferred' | 'interrupted' | 'error';
  reason?: string;
  selected?: AiEvaluatedCandidateDiagnostic;
  candidates: AiEvaluatedCandidateDiagnostic[];
  /** All generated candidates with their actual evaluation/rejection state. */
  outcomes?: AiCandidateOutcomeDiagnostic[];
  outcomesTruncated?: boolean;
  candidatesTruncated?: boolean;
  selectionPolicy?: 'single' | 'equal-scores' | 'softmax' | 'lua' | 'none';
  selectionTemperature?: number;
  rejected: AiRejectedCandidate[];
  targetsConsidered: number;
  targetsTruncated: boolean;
  luaFactCalls: number;
  budgetExhausted: boolean;
  actionsEvaluated: number;
}

export interface AiNavigationDiagnostic {
  status: string;
  owner: string;
  token?: string;
  intentKind?: string;
  destination?: Vec3;
  targetEntityId?: string;
  profileName: string;
  path: Vec3[];
  remainingPath?: Vec3[];
  waypoint: number;
  stopDistance: number;
  failureReason?: string;
  pendingSince?: number;
  pendingForSec?: number;
  replans: number;
  requests: number;
  lastSpeed?: number;
}

export interface AiExecutionStepDiagnostic {
  index: number;
  kind: string;
  summary: string;
  status: 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  startedAt?: number;
  completedAt?: number;
  reason?: string;
  timeoutSec?: number;
  targetEntityId?: string;
}

export interface AiExecutionDiagnostic {
  executionId?: number;
  actionId?: string;
  label?: string;
  targetKey?: string;
  targetEntityId?: string;
  targetPoint?: Vec3;
  status: 'idle' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  reason?: string;
  startedAt?: number;
  elapsedSec?: number;
  deadlineAt?: number;
  stepIndex?: number;
  stepStartedAt?: number;
  stepCount?: number;
  steps: AiExecutionStepDiagnostic[];
  navigation?: AiNavigationDiagnostic;
}

export interface AiMindDiagnostic {
  at: number;
  traits: NpcTraits;
  emotion: EmotionState;
  hpRatio: number;
  situations: {
    id: string;
    enteredAt: number;
    exitCandidateAt?: number;
    cooldownUntil?: number;
  }[];
  perceived: {
    entityId: string;
    name?: string;
    lastPosition: Vec3;
    lastSeenAt: number;
    freshnessSec: number;
    alive: boolean;
    tags?: string[];
  }[];
  remembered: {
    entityId: string;
    name?: string;
    lastPosition: Vec3;
    lastSeenAt: number;
    freshnessSec: number;
    alive: boolean;
  }[];
  episodes: {
    at: number;
    kind: string;
    salience: number;
    entityId?: string;
    position?: Vec3;
    tags: string[];
  }[];
  acquaintances: {
    entityId: string;
    displayName: string;
    familiarity: number;
    trust: number;
    sharedEvents: number;
    lastSeenAt: number;
  }[];
  recentStimuli: {
    id: number;
    at: number;
    kind: string;
    intensity: number;
    tags: string[];
    worldPos?: Vec3;
  }[];
}

export interface AiDiagnosticHistoryEntry {
  id: number;
  at: number;
  kind: 'decision' | 'action-start' | 'action-result' | 'step';
  summary: string;
  actionId?: string;
  executionId?: number;
  decision?: AiDecisionDiagnostic;
  execution?: AiExecutionDiagnostic;
}

export interface AiAgentDiagnostics {
  enabled: boolean;
  config?: ResolvedAiAgentConfig['config'];
  availableActions?: string[];
  lastDecision?: AiDecisionDiagnostic;
  lastResult?: { at: number; outcome: string; reason?: string; actionId?: string; stepIndex?: number };
  active?: {
    executionId: number;
    actionId: string;
    stepIndex: number;
    stepKind?: string;
    targetKey: string;
  };
  history?: AiDiagnosticHistoryEntry[];
  execution?: AiExecutionDiagnostic;
  lastExecution?: AiExecutionDiagnostic;
  navigation?: AiNavigationDiagnostic;
  mind?: AiMindDiagnostic;
  schedule?: AiAgentScheduleStats;
  scheduler?: Omit<AiSchedulerStats, 'perAgent'>;
  simTime?: number;
  capturedAt?: number;
  counters: {
    decisions: number;
    deferredDecisions: number;
    deferredAdmissions: number;
    candidatesEvaluated: number;
    luaFactCalls: number;
    actionsStarted: number;
    actionsCompleted: number;
    actionsFailed: number;
    actionsInterrupted: number;
  };
}

export interface StepRuntimeState {
  kind: AiActionStep['kind'];
  token: string;
  started: boolean;
  completed: boolean;
  failedReason?: string;
  navExpected?: Vec3;
  navRetryAt?: number;
  waitUntil?: number;
  luaSettled?: boolean;
  luaOk?: boolean;
  luaError?: string;
  animationDone?: boolean;
}

export interface ActiveAction {
  executionId: number;
  actionId: string;
  label: string;
  score: number;
  rawScore: number;
  target: CandidateTarget;
  definition: ActionDefinition;
  source: 'authored' | 'lua';
  startedAt: number;
  deadlineAt?: number;
  stepIndex: number;
  stepStartedAt: number;
  step?: StepRuntimeState;
  animationTokens: string[];
  nextInterruptCheckAt: number;
}

export interface NpcAgent {
  entityId: string;
  /** Effective resolved config; includes runtime defaults, never authored copies. */
  spec: AiAgentConfig & ResolvedAiAgentConfig['config'];
  resolved: ResolvedAiAgentConfig;
  traits: NpcTraits;
  hpRatio: number;
  mind: NpcMind;
  situations: SituationEvaluator;
  perceptionCooldown: number;
  decisionDueAt: number;
  actionCooldowns: Map<string, number>;
  nearbyThreats: number;
  nearbyAllies: number;
  currentAction?: ActiveAction;
  lastPos?: Vec3;
  diagnostics?: AiAgentDiagnostics;
  lastOutcome?: { at: number; outcome: string; reason?: string };
  recentStimuli: Stimulus[];
}

export interface LuaStepInvocation {
  token: string;
  module: string;
  export: string;
  args: Record<string, string | number | boolean>;
  agentId: string;
  actionId: string;
  stepIndex: number;
  executionId: number;
  targetEntityId?: string;
  targetPoint?: Vec3;
  timeoutSec?: number;
}

export interface LuaFactInvocation {
  module: string;
  export: string;
  timeoutSec?: number;
  context: {
    agentId: string;
    actionId: string;
    targetEntityId?: string;
    targetPoint?: Vec3;
    distance: number;
    key: string;
    /** Bounded immutable snapshot of primitive facts already resolved for this decision. */
    facts: Record<string, string | number | boolean>;
    agent: {
      entityId: string;
      name: string;
      role?: string;
      behaviour?: string | null;
      personality?: string | null;
      socialId: string;
      hpRatio: number;
      traits: NpcTraits;
      emotion: Record<string, number>;
      affordances: Record<string, number>;
      situations: string[];
      nearbyThreats: number;
      nearbyAllies: number;
    };
    target?: {
      entityId?: string;
      name?: string;
      point?: Vec3;
      distance: number;
      affordances: Record<string, number>;
      interactive: boolean;
      tags: string[];
    };
    memory: {
      entities: { entityId: string; lastPosition: Vec3; lastSeenAt: number; isAlive: boolean }[];
      episodes: { at: number; kind: string; salience: number; tags: string[]; entityId?: string }[];
      acquaintances: { entityId: string; displayName: string; familiarity: number; trust: number }[];
    };
    world: {
      zoneId: string;
      height: number;
      slope: number;
      surface: string;
      waterDepth: number;
      submerged: boolean;
    };
  };
}

export interface AiHostCallbacks {
  getZone: () => Zone;
  getScene: () => SceneData;
  getPlayers: () => { actorId: string; position: Vec3 }[];
  getPlayerData: () => PlayerDataStore;
  getGameKeys: () => GameKeyStore;
  maxSlope: number;
  onSituationEntered: (entityId: string, situation: SituationDefinition) => void;
  onNpcSpeak: (evt: NpcDialogueSpokenEvent) => void;
  /** Lua OnAiCandidates payloads, migrated to action identity candidates. */
  onCollectCandidates: (entityId: string, agent: NpcAgent) => unknown[];
  /** Lua OnAiDecision hook; returns the selected candidate payload or null. */
  onDecision: (entityId: string, agent: NpcAgent, candidate: ActionCandidate) => unknown;
  /** Existing interaction dispatch; false or string means failure. */
  onInteract: (actorEntityId: string, targetEntityId: string, interaction?: string) => boolean | string | void;
  getArchetypeAi?: (archetypeId: string) => AiAgentConfig | undefined;
  getNavDirector?: () => NavDirector | undefined;
  playAnimation?: (
    entityId: string,
    clip: string,
    opts: {
      durationSec?: number;
      loop?: boolean;
      speed?: number;
      onComplete?: 'return' | 'hold';
      fadeIn?: number;
    },
    token: string,
  ) => boolean;
  stopAnimation?: (entityId: string, token: string) => void;
  invokeLuaStep?: (call: LuaStepInvocation) => { status: 'pending' | 'done' | 'failed' | 'cancelled'; error?: string };
  cancelLuaStep?: (token: string, reason?: string) => void;
  evaluateLuaFact?: (call: LuaFactInvocation) => { ok: boolean; value?: unknown; error?: string };
  limits?: Partial<AiRuntimeLimits>;
}

interface DecisionWork {
  targetsConsidered: number;
  targetsTruncated: boolean;
  workloadTruncated: boolean;
  budgetExhausted: boolean;
  actionsEvaluated: number;
  candidatesEvaluated: number;
  considerationTermsEvaluated: number;
  luaFactCalls: number;
  factCache: Map<string, unknown>;
  rejected: AiRejectedCandidate[];
  outcomes?: AiCandidateOutcomeDiagnostic[];
  outcomesTruncated?: boolean;
  selection?: {
    policy: 'single' | 'equal-scores' | 'softmax' | 'lua' | 'none';
    temperature?: number;
    probabilities?: Map<string, number>;
  };
}

function candidateKey(actionId: string, targetKey: string): string {
  return `${actionId}\u0000${targetKey}`;
}

const DIAGNOSTIC_HISTORY_LIMIT = 32;
const DEFAULT_DIAGNOSTIC_OBSERVER = '__default__';
const BACKGROUND_PERCEPTION_LIMIT = 8;

/**
 * Generic relevance score derived strictly from authored metadata and affordances.
 * Purely unannotated decorative props return 0 while any entity exposing affordances,
 * AI config, interactability, scripting, triggers, transfers, NPC archetype, faction,
 * or tags returns > 0. No entity names, vegetation types, or RPG classes are hardcoded.
 */
function computeEntityRelevance(
  zone: Zone,
  entity: Entity,
  resolvedAi?: ResolvedAiAgentConfig,
  precomputedAffordances?: AffordanceValues,
): number {
  let score = 0;
  if (resolvedAi || entity.ai !== undefined) score += entity.ai?.conspicuous ? 3 : 2;
  if (entity.npc) score += 2;
  const affordances = precomputedAffordances ?? resolveEntityAffordances(zone, entity).values;
  let hasAffordance = false;
  for (const val of Object.values(affordances)) {
    if (typeof val === 'number' && Math.abs(val) > 0) {
      hasAffordance = true;
      break;
    }
  }
  if (hasAffordance) score += 2;
  if (
    entity.interactive ||
    (entity.interactions?.length ?? 0) > 0 ||
    (entity.scripts?.length ?? 0) > 0 ||
    (entity.wires?.length ?? 0) > 0 ||
    entity.trigger ||
    entity.transfer
  ) {
    score += 1.5;
  }
  if (entity.faction) score += 1;
  if ((entity.tags?.length ?? 0) > 0) score += 1;
  return score;
}

function makeDiagnostics(enabled: boolean): AiAgentDiagnostics {
  return {
    enabled,
    history: [],
    counters: {
      decisions: 0,
      deferredDecisions: 0,
      deferredAdmissions: 0,
      candidatesEvaluated: 0,
      luaFactCalls: 0,
      actionsStarted: 0,
      actionsCompleted: 0,
      actionsFailed: 0,
      actionsInterrupted: 0,
    },
  };
}

function clonePoint(p: Vec3 | undefined): Vec3 | undefined {
  return p ? { x: p.x, y: p.y, z: p.z } : undefined;
}

/** Authoritative NPC & AI simulation manager running over Inkforge's heightfield and spatial grid. */
export class AiSimulationManager {
  readonly stimulusBus = new StimulusBus();
  readonly dialogueDirector = new DialogueDirector();
  private agents = new Map<string, NpcAgent>();
  private situations = new Map<string, SituationDefinition>();
  private dialoguePools = new Map<string, DialoguePoolDefinition>();
  private simTime = 0;
  private nextExecutionId = 1;
  private nextDecisionId = 1;
  private nextDiagnosticId = 1;
  private schedulerCursor = 0;
  private limits: AiRuntimeLimits;
  private pendingLua = new Map<string, { agentId: string; executionId: number; stepIndex: number }>();
  private luaStartsThisTick = 0;
  private luaDispatchDepth = 0;
  private stepTransitionsThisTick = 0;
  private updateAdmissionsThisUpdate = 0;
  private scheduleByAgent = new Map<string, AiAgentScheduleStats>();
  private diagnosticObservers = new Map<string, Set<string>>();
  private scheduleTotals = {
    due: 0,
    admitted: 0,
    completed: 0,
    skippedActiveLocked: 0,
    deferredAdmissions: 0,
    deferredEvaluations: 0,
    budgetExhausted: 0,
  };

  constructor(private readonly host: AiHostCallbacks) {
    this.limits = { ...DEFAULT_AI_LIMITS, ...(host.limits ?? {}) };
    this.dialogueDirector.onDialogueSpoken = (evt) => this.host.onNpcSpeak(evt);
  }

  setLimits(partial: Partial<AiRuntimeLimits>): void {
    this.limits = { ...this.limits, ...partial };
  }

  getLimits(): AiRuntimeLimits {
    return { ...this.limits };
  }

  beginUpdate(): void {
    this.updateAdmissionsThisUpdate = 0;
  }

  endUpdate(): void {
    // Reservations are per update; remaining work is deferred to the next update.
  }

  getSchedulerStats(): AiSchedulerStats {
    return {
      limits: { ...this.limits },
      shared: sharedDecisionBudgetStats(),
      pendingLuaCallbacks: this.pendingLua.size,
      updateAdmissions: this.updateAdmissionsThisUpdate,
      decisions: { ...this.scheduleTotals },
      perAgent: Object.fromEntries(
        [...this.scheduleByAgent.entries()].map(([id, stats]) => [id, { ...stats }]),
      ),
    };
  }

  private noteDecisionDeferred(agent: NpcAgent): void {
    const stats = this.scheduleStats(agent);
    stats.deferredEvaluations++;
    this.scheduleTotals.deferredEvaluations++;
    if (agent.diagnostics?.enabled) agent.diagnostics.counters.deferredDecisions++;
  }

  private markDueWaiting(agent: NpcAgent): AiAgentScheduleStats {
    const stats = this.scheduleStats(agent);
    if (!stats.waitingForAdmission) {
      stats.waitingForAdmission = true;
      stats.waitSince = this.simTime;
      stats.due++;
      this.scheduleTotals.due++;
    }
    return stats;
  }

  private scheduleStats(agent: NpcAgent): AiAgentScheduleStats {
    let stats = this.scheduleByAgent.get(agent.entityId);
    if (!stats) {
      stats = {
        entityId: agent.entityId,
        due: 0,
        admitted: 0,
        completed: 0,
        skippedActiveLocked: 0,
        deferredAdmissions: 0,
        deferredEvaluations: 0,
        waitingForAdmission: false,
        decisionDueAt: agent.decisionDueAt,
      };
      this.scheduleByAgent.set(agent.entityId, stats);
    }
    return stats;
  }

  loadZoneDefinitions(zone: Zone): void {
    for (const [id, situation] of Object.entries(zone.ai?.situations ?? {})) {
      this.registerSituation({ ...situation, id });
    }
    for (const [id, pool] of Object.entries(zone.ai?.dialoguePools ?? {})) {
      this.registerDialoguePool({ ...pool, id });
    }
  }

  registerSituation(def: SituationDefinition): void {
    if (!def?.id) return;
    this.situations.set(def.id.toLowerCase(), structuredClone(def));
  }

  registerDialoguePool(def: DialoguePoolDefinition): void {
    if (!def?.id) return;
    this.dialoguePools.set(def.id.toLowerCase(), structuredClone(def));
  }

  getSituations(): SituationDefinition[] {
    return [...this.situations.values()].map((s) => structuredClone(s));
  }

  getDialoguePools(): DialoguePoolDefinition[] {
    return [...this.dialoguePools.values()].map((p) => structuredClone(p));
  }

  clearDefinitions(): void {
    this.situations.clear();
    this.dialoguePools.clear();
  }

  emitStimulus(kind: string, opts: EmitStimulusOptions = {}): Stimulus {
    return this.stimulusBus.emit(this.simTime, kind, opts);
  }

  resolveSocialId(entity: Entity, agent?: NpcAgent): string {
    if (agent?.spec.socialId?.trim()) return agent.spec.socialId.trim();
    for (const tag of entity.tags ?? []) {
      const low = tag.toLowerCase();
      if (low.startsWith('npc:') || low.startsWith('faction:')) return tag;
    }
    return entity.id;
  }

  resolveEntityAi(entity: Entity, override?: Partial<AiAgentConfig>): ResolvedAiAgentConfig | undefined {
    const archetype = entity.npc ? this.host.getArchetypeAi?.(entity.npc) : undefined;
    const resolved = resolveAgentConfiguration(entity, this.host.getZone(), archetype, override);
    return resolved.config.enabled ? resolved : undefined;
  }

  private agentFromEntity(
    entity: Entity,
    resolved: ResolvedAiAgentConfig,
    existing?: NpcAgent,
  ): NpcAgent {
    if (existing) {
      existing.resolved = resolved;
      existing.spec = resolved.config;
      return existing;
    }
    const rng = deterministicRng(entity.id);
    const traits = rollNpcTraits(resolved.config.traitBiases, rng, resolved.config.variation);
    const phase = NpcMind.phaseFromId(entity.id);
    const ev = new SituationEvaluator();
    ev.onSituationEntered = (actorId, sit) => this.host.onSituationEntered(actorId, sit);
    // Establish presence/memory only; never mutate authored entity configuration.
    return {
      entityId: entity.id,
      spec: resolved.config,
      resolved,
      traits,
      hpRatio: 1,
      mind: new NpcMind(),
      situations: ev,
      perceptionCooldown: phase,
      decisionDueAt: this.simTime + phase + Math.min(0.5, resolved.config.decisionCooldown * 0.5),
      actionCooldowns: new Map(),
      nearbyThreats: 0,
      nearbyAllies: 0,
      diagnostics: undefined,
      recentStimuli: [],
    };
  }

  enableAgent(entity: Entity, spec?: Partial<AiAgentConfig>, writeToEntity = false): NpcAgent {
    const resolved = resolveAgentConfiguration(
      entity,
      this.host.getZone(),
      entity.npc ? this.host.getArchetypeAi?.(entity.npc) : undefined,
      { ...(spec ?? {}), enabled: true },
    );
    if (writeToEntity) {
      entity.ai = { ...(entity.ai ?? {}), ...(spec ?? {}), enabled: true };
    }
    const existing = this.agents.get(entity.id);
    const agent = this.agentFromEntity(entity, resolved, existing);
    if (existing && existing.currentAction) {
      const binding = resolved.actionBindings.find((b) => b.action === existing.currentAction!.actionId);
      if (!binding || (binding.weight ?? 1) <= 0) {
        this.finishAction(existing, 'cancelled', 'behaviour-changed');
      }
    }
    this.agents.set(entity.id, agent);
    return agent;
  }

  disableAgent(entity: Entity): void {
    if (entity.ai) entity.ai.enabled = false;
    const agent = this.agents.get(entity.id);
    if (agent) this.finishAction(agent, 'cancelled', 'disabled');
    this.host.getNavDirector?.()?.cancel(entity.id, 'ai');
    this.agents.delete(entity.id);
    this.scheduleByAgent.delete(entity.id);
  }

  getAgent(entityId: string): NpcAgent | undefined {
    return this.agents.get(entityId);
  }

  addDiagnosticObserver(entityId: string, observerId: string): boolean {
    const agent = this.agents.get(entityId);
    if (!agent) return false;
    let observers = this.diagnosticObservers.get(entityId);
    if (!observers) {
      observers = new Set();
      this.diagnosticObservers.set(entityId, observers);
    }
    observers.add(observerId);
    if (!agent.diagnostics) agent.diagnostics = makeDiagnostics(true);
    else agent.diagnostics.enabled = true;
    return true;
  }

  removeDiagnosticObserver(entityId: string, observerId: string): void {
    const observers = this.diagnosticObservers.get(entityId);
    if (!observers) return;
    observers.delete(observerId);
    if (observers.size === 0) {
      this.diagnosticObservers.delete(entityId);
      const agent = this.agents.get(entityId);
      if (agent) agent.diagnostics = undefined;
    }
  }

  removeAllDiagnosticObservers(observerId: string): void {
    for (const entityId of [...this.diagnosticObservers.keys()]) {
      this.removeDiagnosticObserver(entityId, observerId);
    }
  }

  clearAllDiagnosticObservers(): void {
    for (const entityId of [...this.diagnosticObservers.keys()]) {
      const agent = this.agents.get(entityId);
      if (agent) agent.diagnostics = undefined;
    }
    this.diagnosticObservers.clear();
  }

  getDiagnosticObserverCount(entityId?: string): number {
    if (entityId !== undefined) return this.diagnosticObservers.get(entityId)?.size ?? 0;
    let total = 0;
    for (const observers of this.diagnosticObservers.values()) total += observers.size;
    return total;
  }

  setDiagnostics(entityId: string, enabled: boolean): void {
    if (enabled) {
      this.addDiagnosticObserver(entityId, DEFAULT_DIAGNOSTIC_OBSERVER);
    } else {
      this.removeDiagnosticObserver(entityId, DEFAULT_DIAGNOSTIC_OBSERVER);
    }
  }

  /** Sorted list of active AI agents for the Studio diagnostic selector. */
  listAgents(): { entityId: string; name: string; archetype?: string }[] {
    const scene = this.host.getScene();
    return [...this.agents.keys()]
      .map((id) => {
        const entity = scene.nodes.get(id);
        return {
          entityId: id,
          name: entity?.name?.trim() || id,
          ...(entity?.npc ? { archetype: entity.npc } : {}),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.entityId.localeCompare(b.entityId));
  }

  private pushHistory(agent: NpcAgent, entry: Omit<AiDiagnosticHistoryEntry, 'id'>): void {
    if (!agent.diagnostics?.enabled) return;
    const history = (agent.diagnostics.history ??= []);
    history.push({ ...entry, id: this.nextDiagnosticId++ });
    while (history.length > DIAGNOSTIC_HISTORY_LIMIT) history.shift();
  }

  private navigationDiagnostic(entityId: string): AiNavigationDiagnostic | undefined {
    const state = this.host.getNavDirector?.()?.state(entityId);
    if (!state) return undefined;
    return {
      status: state.status,
      owner: state.owner,
      ...(state.token !== undefined ? { token: state.token } : {}),
      ...(state.intentKind !== undefined ? { intentKind: state.intentKind } : {}),
      ...(state.destination ? { destination: { ...state.destination } } : {}),
      ...(state.targetEntityId ? { targetEntityId: state.targetEntityId } : {}),
      profileName: state.profileName,
      path: state.path.slice(0, 64).map((point) => ({ x: point.x, y: point.y, z: point.z })),
      remainingPath: state.path
        .slice(Math.max(0, state.waypoint), Math.max(0, state.waypoint) + 32)
        .map((point) => ({ x: point.x, y: point.y, z: point.z })),
      waypoint: state.waypoint,
      stopDistance: state.stopDistance,
      ...(state.failureReason ? { failureReason: state.failureReason } : {}),
      ...(state.pendingSince !== undefined ? { pendingSince: state.pendingSince } : {}),
      ...(state.pendingSince !== undefined
        ? { pendingForSec: Math.max(0, this.simTime - state.pendingSince) }
        : {}),
      replans: state.replans,
      requests: state.requests,
      ...(state.lastSpeed !== undefined ? { lastSpeed: state.lastSpeed } : {}),
    };
  }

  private mindDiagnostic(agent: NpcAgent): AiMindDiagnostic {
    const scene = this.host.getScene();
    const perceived: NonNullable<AiMindDiagnostic['perceived']> = [];
    const remembered: NonNullable<AiMindDiagnostic['remembered']> = [];
    const entries = [...agent.mind.entities.values()]
      .sort((a, b) => {
        const aSal = (a.salience ?? 0) > 0 ? 1 : 0;
        const bSal = (b.salience ?? 0) > 0 ? 1 : 0;
        if (aSal !== bSal) return bSal - aSal;
        return b.lastSeenAt - a.lastSeenAt || a.entityId.localeCompare(b.entityId);
      })
      .slice(0, 24);
    for (const entry of entries) {
      const entity = scene.nodes.get(entry.entityId);
      const freshnessSec = Math.max(0, this.simTime - entry.lastSeenAt);
      if (freshnessSec <= 1.5 && entity && scene.enabled.has(entity.id)) {
        perceived.push({
          entityId: entry.entityId,
          name: entity.name,
          lastPosition: { ...entry.lastPosition },
          lastSeenAt: entry.lastSeenAt,
          freshnessSec,
          alive: entry.isAlive,
          tags: (entity.tags ?? []).slice(0, 12),
        });
      } else {
        remembered.push({
          entityId: entry.entityId,
          name: entity?.name,
          lastPosition: { ...entry.lastPosition },
          lastSeenAt: entry.lastSeenAt,
          freshnessSec,
          alive: entry.isAlive,
        });
      }
    }
    return {
      at: this.simTime,
      traits: { ...agent.traits },
      emotion: { ...agent.mind.emotion },
      hpRatio: agent.hpRatio,
      situations: [...agent.mind.situations.entries()].slice(0, 16).map(([id, state]) => ({
        id,
        enteredAt: state.enteredAt,
        ...(state.exitCandidateAt !== undefined ? { exitCandidateAt: state.exitCandidateAt } : {}),
        ...(agent.mind.situationCooldowns.has(id)
          ? { cooldownUntil: agent.mind.situationCooldowns.get(id)! }
          : {}),
      })),
      perceived,
      remembered,
      episodes: agent.mind.memories.slice(-16).map((entry) => ({
        at: entry.at,
        kind: entry.kind,
        salience: entry.salience,
        ...(entry.entityId ? { entityId: entry.entityId } : {}),
        ...(entry.position ? { position: { ...entry.position } } : {}),
        tags: entry.tags.slice(0, 12),
      })),
      acquaintances: [...agent.mind.acquaintances.values()].slice(-12).map((entry) => ({
        entityId: entry.entityId,
        displayName: entry.displayName,
        familiarity: entry.familiarity,
        trust: entry.trust,
        sharedEvents: entry.sharedEvents,
        lastSeenAt: entry.lastSeenAt,
      })),
      recentStimuli: agent.recentStimuli.slice(-8).map((stimulus) => ({
        id: stimulus.id,
        at: stimulus.at,
        kind: stimulus.kind,
        intensity: stimulus.intensity,
        tags: [...stimulus.tags],
        ...(stimulus.worldPos ? { worldPos: { ...stimulus.worldPos } } : {}),
      })),
    };
  }

  private stepSummary(step: AiActionStep): string {
    switch (step.kind) {
      case 'navigate':
        return `Navigate ${step.to}${step.stopDistance !== undefined ? ` · stop ${step.stopDistance}` : ''}`;
      case 'face':
        return `Face ${step.toward}${step.yawOffset !== undefined ? ` · yaw ${step.yawOffset}°` : ''}`;
      case 'animate':
        return `Animate ${step.clip}${step.loop ? ' · loop' : ''}`;
      case 'interact':
        return `Interact${step.interaction ? ` · ${step.interaction}` : ''}`;
      case 'wait':
        return `Wait ${step.seconds}s`;
      case 'lua':
        return `Lua ${step.module} · ${step.export}`;
    }
  }

  private executionDiagnostic(
    agent: NpcAgent,
    action?: ActiveAction,
    final?: { outcome: string; reason?: string; at: number },
  ): AiExecutionDiagnostic {
    if (!action) {
      return {
        status: 'idle',
        steps: [],
      };
    }
    const outcomeStatus: AiExecutionDiagnostic['status'] =
      final?.outcome === 'completed'
        ? 'completed'
        : final?.outcome === 'failed'
          ? 'failed'
          : final?.outcome === 'interrupted'
            ? 'interrupted'
            : final?.outcome === 'cancelled'
              ? 'cancelled'
              : 'running';
    const runtime = action.step;
    const currentStep = action.definition.steps[action.stepIndex];
    const stepStatus = (index: number): AiExecutionStepDiagnostic['status'] => {
      if (final) {
        if (outcomeStatus === 'completed') return 'completed';
        if (index < action.stepIndex) return 'completed';
        if (index > action.stepIndex) return 'pending';
        return outcomeStatus === 'failed'
          ? 'failed'
          : outcomeStatus === 'cancelled' || outcomeStatus === 'interrupted'
            ? 'cancelled'
            : 'completed';
      }
      if (index < action.stepIndex) return 'completed';
      if (index > action.stepIndex) return 'pending';
      if (!runtime) return 'pending';
      if (runtime.failedReason) return 'failed';
      if (runtime.completed) return 'completed';
      if (!runtime.started) return 'pending';
      if (runtime.kind === 'wait' || runtime.kind === 'lua' || runtime.kind === 'navigate') {
        return 'waiting';
      }
      if (runtime.kind === 'animate' && runtime.animationDone === false) return 'running';
      return 'running';
    };
    const navigation = this.navigationDiagnostic(agent.entityId);
    const lastStepIndex = Math.max(0, action.definition.steps.length - 1);
    const steps: AiExecutionStepDiagnostic[] = action.definition.steps.map((step, index) => ({
      index,
      kind: step.kind,
      summary: this.stepSummary(step),
      status: stepStatus(index),
      ...(index === action.stepIndex ? { startedAt: action.stepStartedAt } : {}),
      ...(final &&
      ((outcomeStatus === 'completed' && index === lastStepIndex) ||
        (outcomeStatus !== 'completed' && index === action.stepIndex))
        ? { completedAt: final.at }
        : {}),
      ...(index === action.stepIndex && (runtime?.failedReason || final?.reason)
        ? { reason: final?.reason ?? runtime?.failedReason }
        : {}),
      ...('timeoutSec' in step && step.timeoutSec !== undefined ? { timeoutSec: step.timeoutSec } : {}),
      ...(action.target.entityId ? { targetEntityId: action.target.entityId } : {}),
    }));
    const waiting =
      !final &&
      runtime &&
      runtime.started &&
      !runtime.completed &&
      (runtime.kind === 'wait' || runtime.kind === 'lua' || runtime.kind === 'navigate');
    return {
      executionId: action.executionId,
      actionId: action.actionId,
      label: action.label,
      targetKey: action.target.key,
      ...(action.target.entityId ? { targetEntityId: action.target.entityId } : {}),
      ...(action.target.point ? { targetPoint: { ...action.target.point } } : {}),
      status: final ? outcomeStatus : waiting ? 'waiting' : 'running',
      ...(final?.reason ? { reason: final.reason } : {}),
      startedAt: action.startedAt,
      elapsedSec: Math.max(0, (final?.at ?? this.simTime) - action.startedAt),
      ...(action.deadlineAt !== undefined ? { deadlineAt: action.deadlineAt } : {}),
      stepIndex: final ? action.stepIndex : action.stepIndex,
      stepStartedAt: action.stepStartedAt,
      stepCount: action.definition.steps.length,
      steps,
      ...(navigation ? { navigation } : {}),
      ...(currentStep && !final && runtime?.failedReason ? { reason: runtime.failedReason } : {}),
    };
  }

  private diagnosticsSnapshot(agent: NpcAgent): AiAgentDiagnostics | undefined {
    if (!agent.diagnostics?.enabled) return undefined;
    const snapshot = structuredClone(agent.diagnostics);
    snapshot.config = structuredClone(agent.resolved.config);
    snapshot.availableActions = agent.resolved.actionBindings.map((binding) => binding.action);
    const active = agent.currentAction;
    if (active) {
      snapshot.active = {
        executionId: active.executionId,
        actionId: active.actionId,
        stepIndex: active.stepIndex,
        stepKind: active.definition.steps[active.stepIndex]?.kind,
        targetKey: active.target.key,
      };
      snapshot.execution = this.executionDiagnostic(agent, active);
    } else {
      delete snapshot.active;
      snapshot.execution = agent.diagnostics.lastExecution ?? { status: 'idle', steps: [] };
    }
    snapshot.navigation = this.navigationDiagnostic(agent.entityId);
    snapshot.mind = this.mindDiagnostic(agent);
    snapshot.schedule = { ...this.scheduleStats(agent), decisionDueAt: agent.decisionDueAt };
    const scheduler = this.getSchedulerStats();
    snapshot.scheduler = {
      limits: scheduler.limits,
      shared: scheduler.shared,
      pendingLuaCallbacks: scheduler.pendingLuaCallbacks,
      updateAdmissions: scheduler.updateAdmissions,
      decisions: scheduler.decisions,
    };
    snapshot.simTime = this.simTime;
    snapshot.capturedAt = performance.now();
    return snapshot;
  }

  getDiagnostics(entityId?: string): AiAgentDiagnostics | Record<string, AiAgentDiagnostics> | undefined {
    if (entityId) {
      const agent = this.agents.get(entityId);
      return agent ? this.diagnosticsSnapshot(agent) : undefined;
    }
    const all: Record<string, AiAgentDiagnostics> = {};
    for (const [id, agent] of this.agents) {
      const snapshot = this.diagnosticsSnapshot(agent);
      if (snapshot) all[id] = snapshot;
    }
    return all;
  }

  syncEntities(): void {
    const scene = this.host.getScene();
    for (const entity of scene.nodes.values()) {
      const existing = this.agents.get(entity.id);
      // Engine defaults disable AI; entities with neither config nor archetype cannot resolve active.
      if (entity.ai === undefined && entity.npc === undefined) {
        if (existing) {
          this.finishAction(existing, 'cancelled', 'disabled');
          this.host.getNavDirector?.()?.cancel(entity.id, 'ai');
          this.agents.delete(entity.id);
          this.scheduleByAgent.delete(entity.id);
          this.diagnosticObservers.delete(entity.id);
        }
        continue;
      }
      const resolved = this.resolveEntityAi(entity);
      if (resolved) {
        const agent = this.agentFromEntity(entity, resolved, existing);
        this.agents.set(entity.id, agent);
      } else if (existing) {
        this.finishAction(existing, 'cancelled', 'disabled');
        this.host.getNavDirector?.()?.cancel(entity.id, 'ai');
        this.agents.delete(entity.id);
        this.scheduleByAgent.delete(entity.id);
        this.diagnosticObservers.delete(entity.id);
      }
    }
    for (const id of [...this.agents.keys()]) {
      if (!scene.nodes.has(id)) {
        const existing = this.agents.get(id)!;
        this.finishAction(existing, 'cancelled', 'entity-destroyed');
        this.host.getNavDirector?.()?.cancel(id);
        this.agents.delete(id);
        this.scheduleByAgent.delete(id);
        this.diagnosticObservers.delete(id);
      }
    }
  }

  hydrateState(saved: Record<string, SavedNpcState>): void {
    const scene = this.host.getScene();
    for (const [entityId, state] of Object.entries(saved)) {
      const entity = scene.nodes.get(entityId);
      const resolved = entity ? this.resolveEntityAi(entity) : undefined;
      if (!entity || !resolved) continue;
      const agent = this.enableAgent(entity, undefined, false);
      // Current authoritative content config wins; only persistent mind/traits/hp restore.
      if (state.traits) agent.traits = { ...state.traits };
      if (typeof state.hpRatio === 'number' && Number.isFinite(state.hpRatio)) {
        agent.hpRatio = Math.min(1, Math.max(0, state.hpRatio));
      }
      if (state.mind) agent.mind.hydrate(state.mind);
    }
  }

  exportState(): Record<string, SavedNpcState> {
    const out: Record<string, SavedNpcState> = {};
    for (const [id, agent] of this.agents) {
      out[id] = {
        spec: structuredClone(agent.spec),
        traits: { ...agent.traits },
        hpRatio: agent.hpRatio,
        mind: agent.mind.createSnapshot(),
      };
    }
    return out;
  }

  private hasLineOfSight(from: Vec3, to: Vec3): boolean {
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const dist = Math.hypot(dx, dz);
    if (!clearSight(this.host.getScene(), from, to, 1.4)) return false;
    const terrain = this.host.getZone().terrain;
    const steps = Math.min(16, Math.max(2, Math.ceil(dist / 2)));
    const eyeFromY = from.y + 1.4;
    const eyeToY = to.y + 1.4;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const sx = from.x + dx * t;
      const sz = from.z + dz * t;
      const rayY = eyeFromY + (eyeToY - eyeFromY) * t;
      const sample = terrain.sample(sx, sz);
      if (sample && sample.y > rayY + 0.35) return false;
    }
    return true;
  }

  private resolveFactionTag(entity: Entity): string | undefined {
    for (const tag of entity.tags ?? []) {
      if (tag.toLowerCase().startsWith('faction:')) return tag;
    }
    return undefined;
  }

  private isStimulusRelevant(agent: NpcAgent, selfPos: Vec3, s: Stimulus): boolean {
    if (
      s.actorId?.toLowerCase() === agent.entityId.toLowerCase() ||
      s.targetId?.toLowerCase() === agent.entityId.toLowerCase()
    ) {
      return true;
    }
    if (!s.worldPos) return false;
    const sight = agent.spec.sightRadius;
    const hear = agent.spec.hearingRadius;
    const dx = selfPos.x - s.worldPos.x;
    const dy = selfPos.y - s.worldPos.y;
    const dz = selfPos.z - s.worldPos.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    const radSq = s.radius * s.radius;
    const maxRange = s.loud ? Math.max(hear * hear, radSq) : Math.min(sight * sight, radSq);
    return distSq <= maxRange;
  }

  buildFactBag(
    agent: NpcAgent,
    self: Entity,
    selfPos: Vec3,
    focusActorId?: string,
    focusName?: string,
    focusDistance = 0,
    focusTags?: string[],
  ): FactBag {
    const bag = new FactBag();
    const zone = this.host.getZone();
    bag.set('self.hpRatio', agent.hpRatio);
    bag.set('self.health', agent.hpRatio);
    bag.set('self.stress', agent.mind.emotion.stress);
    bag.set('self.excitement', agent.mind.emotion.excitement);
    bag.set('self.frustration', agent.mind.emotion.frustration);
    bag.set('self.boredom', agent.mind.emotion.boredom);
    bag.set('self.courage', agent.traits.courage);
    bag.set('self.curiosity', agent.traits.curiosity);
    bag.set('self.greed', agent.traits.greed);
    bag.set('self.industrious', agent.traits.industrious);
    bag.set('self.patience', agent.traits.patience);
    bag.set('self.teamwork', agent.traits.teamwork);
    bag.set('self.role', agent.spec.role);
    bag.set('self.behaviour', agent.spec.behaviour ?? '');
    bag.set('self.personality', agent.spec.personality ?? '');
    bag.set('self.socialId', this.resolveSocialId(self, agent));
    bag.set('social.nearbyThreats', agent.nearbyThreats);
    bag.set('social.nearbyAllies', agent.nearbyAllies);
    bag.set('self.hasAffordances', Object.keys(resolveEntityAffordances(zone, self).values).length > 0);

    for (const sit of agent.mind.situations.keys()) {
      bag.set(`situation.${sit}`, true);
      bag.addTag(`situation:${sit}`);
    }
    for (const tag of self.tags ?? []) bag.addTag(tag);
    bag.addTag('self');

    const sample = zone.terrain.sample(selfPos.x, selfPos.z);
    const waterDepth = zone.terrain.depthAt(selfPos.x, selfPos.z, zone.environment.water);
    const surfaceId = sample ? (zone.library.surfaces[sample.material]?.id ?? 'unknown') : 'unknown';
    bag.set('world.zone', zone.id);
    bag.set('world.height', sample?.y ?? selfPos.y);
    bag.set('world.slope', sample?.slope ?? 0);
    bag.set('world.surface', surfaceId);
    bag.set('world.biome', surfaceId);
    bag.set('world.waterDepth', waterDepth);
    bag.set('world.submerged', waterDepth > 0.25);
    bag.set('position.x', selfPos.x);
    bag.set('position.y', selfPos.y);
    bag.set('position.z', selfPos.z);

    if (focusName) {
      bag.set('focus.name', focusName);
      bag.set('focus.distance', focusDistance);
    }
    if (focusTags) for (const tag of focusTags) bag.addTag(tag);

    for (const key of this.host.getGameKeys().list()) {
      bag.set(`world.key.${key.name}.state`, key.state);
      if (key.state !== 'consumed' && key.value !== undefined) {
        bag.set(`world.key.${key.name}`, key.value);
        if (key.value === true) bag.addTag(`world_key:${key.name}`);
      }
    }

    if (focusActorId && focusActorId.trim()) {
      const pd = this.host.getPlayerData();
      const socialId = this.resolveSocialId(self, agent);
      bag.set('focus.actorId', focusActorId);
      const rels = pd.get(focusActorId, 'relationships', 'realm');
      const relMap =
        rels && typeof rels === 'object' && !Array.isArray(rels)
          ? (rels as Record<string, unknown>)
          : {};
      const relVal = typeof relMap[socialId] === 'number' ? (relMap[socialId] as number) : 0;
      const tier = classifyRelationshipTier(relVal);
      bag.set('social.relationship', relVal);
      bag.set('social.relationshipTier', tier);
      bag.addTag(`relationship_tier:${tier}`);
      const faction = this.resolveFactionTag(self);
      if (faction) {
        const fVal = typeof relMap[faction] === 'number' ? (relMap[faction] as number) : 0;
        bag.set('social.factionRelationship', fVal);
      }
      const lore = pd.get(focusActorId, 'lore_keys', 'realm');
      if (lore && typeof lore === 'object' && !Array.isArray(lore)) {
        for (const [k, v] of Object.entries(lore as Record<string, unknown>)) {
          if (typeof v === 'boolean') {
            bag.set(`player.lore.${k}`, v);
            if (v) bag.addTag(`player_lore:${k}`);
          }
        }
      }
      const events = pd.get(focusActorId, 'world_events', 'realm');
      if (events && typeof events === 'object' && !Array.isArray(events)) {
        for (const [k, v] of Object.entries(events as Record<string, unknown>)) {
          if (typeof v === 'number') {
            bag.set(`player.event.${k}`, v);
            if (v > 0) bag.addTag(`player_event:${k}`);
          }
        }
      }
    }
    return bag;
  }

  private perceive(agent: NpcAgent, self: Entity, selfPos: Vec3): void {
    const dt = Math.max(0, this.simTime - agent.mind.lastPerceptionAt);
    agent.mind.lastPerceptionAt = this.simTime;
    const scene = this.host.getScene();
    const sight = agent.spec.sightRadius;
    const hear = agent.spec.hearingRadius;
    const sightSq = sight * sight;
    const queryRadius = Math.max(sight, hear);
    const zone = this.host.getZone();
    let nearbyThreats = 0;
    let nearbyAllies = 0;
    const salientVisible: {
      entity: Entity;
      pos: Vec3;
      distSq: number;
      salience: number;
      resolvedAi?: ResolvedAiAgentConfig;
      danger: number;
      tags: string[];
    }[] = [];
    const backgroundVisible: {
      entity: Entity;
      pos: Vec3;
      distSq: number;
    }[] = [];
    for (const otherId of scene.spatial.near(selfPos.x, selfPos.z, queryRadius)) {
      if (otherId === self.id) continue;
      const other = scene.nodes.get(otherId);
      if (!other || !scene.enabled.has(otherId)) continue;
      const otherPos = scene.position(otherId);
      const distSq = (selfPos.x - otherPos.x) ** 2 + (selfPos.y - otherPos.y) ** 2 + (selfPos.z - otherPos.z) ** 2;
      if (distSq > sightSq) continue;
      const conspicuous = Boolean(other.ai?.conspicuous);
      if (!conspicuous && !this.hasLineOfSight(selfPos, otherPos)) continue;
      const resolvedAi = this.resolveEntityAi(other);
      const affordances = resolveEntityAffordances(zone, other).values;
      const salience = computeEntityRelevance(zone, other, resolvedAi, affordances);
      const isAcquaintance = agent.mind.acquaintances.has(other.id.toLowerCase());
      if (salience > 0 || isAcquaintance) {
        salientVisible.push({
          entity: other,
          pos: otherPos,
          distSq,
          salience: Math.max(salience, 1),
          resolvedAi,
          danger: affordances.danger ?? 0,
          tags: (other.tags ?? []).map((t) => t.toLowerCase()),
        });
      } else {
        backgroundVisible.push({ entity: other, pos: otherPos, distSq });
      }
    }
    const visiblePlayers: { actorId: string; pos: Vec3 }[] = [];
    for (const pl of this.host.getPlayers()) {
      const distSq = (selfPos.x - pl.position.x) ** 2 + (selfPos.y - pl.position.y) ** 2 + (selfPos.z - pl.position.z) ** 2;
      if (distSq > sightSq) continue;
      if (!this.hasLineOfSight(selfPos, pl.position)) continue;
      visiblePlayers.push({ actorId: pl.actorId, pos: pl.position });
    }
    // Insert salient entities sorted by distance first so clutter can never evict meaningful targets.
    salientVisible.sort((a, b) => a.distSq - b.distSq || a.entity.id.localeCompare(b.entity.id));
    for (const item of salientVisible) {
      agent.mind.noteEntity(item.entity.id, item.entity.prefab, item.pos, true, this.simTime, item.salience);
      if (item.resolvedAi || item.tags.includes('npc') || item.tags.includes('player')) {
        agent.mind.noteAcquaintance(item.entity.id, item.entity.name, this.simTime);
        if (item.tags.includes('hostile') || item.danger >= 0.5) nearbyThreats++;
        else nearbyAllies++;
      } else if (item.danger >= 0.6) nearbyThreats++;
    }
    for (const pl of visiblePlayers) {
      agent.mind.noteEntity(pl.actorId, 'player', pl.pos, true, this.simTime, 3);
      agent.mind.noteAcquaintance(pl.actorId, pl.actorId, this.simTime);
      nearbyAllies++;
    }
    // Bound unannotated background entities so decorative clutter cannot churn or fill entity memory.
    const salientCount = salientVisible.length + visiblePlayers.length;
    const backgroundAllowance = Math.max(
      0,
      Math.min(BACKGROUND_PERCEPTION_LIMIT, NpcMind.MaxEntityMemories - salientCount),
    );
    if (backgroundAllowance > 0 && backgroundVisible.length > 0) {
      backgroundVisible.sort((a, b) => a.distSq - b.distSq || a.entity.id.localeCompare(b.entity.id));
      const limit = Math.min(backgroundAllowance, backgroundVisible.length);
      for (let i = 0; i < limit; i++) {
        const bg = backgroundVisible[i];
        agent.mind.noteEntity(bg.entity.id, bg.entity.prefab, bg.pos, true, this.simTime, 0);
      }
    }
    agent.nearbyThreats = nearbyThreats;
    agent.nearbyAllies = nearbyAllies;
    const stimuli = this.stimulusBus.readSince(agent.mind.lastConsumedStimulusId);
    for (const s of stimuli) {
      if (s.id > agent.mind.lastConsumedStimulusId) agent.mind.lastConsumedStimulusId = s.id;
      if (!this.isStimulusRelevant(agent, selfPos, s)) continue;
      if (agent.diagnostics?.enabled) {
        agent.recentStimuli.push({
          ...s,
          tags: [...s.tags],
          ...(s.worldPos ? { worldPos: { ...s.worldPos } } : {}),
        });
        if (agent.recentStimuli.length > 8) agent.recentStimuli.shift();
      }
      appraiseStimulus(agent.traits, agent.mind.emotion, s);
      if (s.kind.toLowerCase() !== 'situation_entered' && s.kind.toLowerCase() !== 'situation_ended') {
        const important =
          s.intensity >= 0.35 ||
          s.tags.some((t) => ['threat', 'danger', 'reward', 'discovery', 'secret', 'loss'].includes(t.toLowerCase()));
        if (important) {
          agent.mind.addMemory({ at: s.at, kind: s.kind, salience: s.intensity, entityId: s.entityId, position: s.worldPos, tags: s.tags });
        }
      }
    }
    const facts = this.factBagForCandidate(agent, self, selfPos, undefined);
    const catalog = this.situationsForAgent(agent);
    const remaining = agent.situations.evaluate(
      catalog,
      agent.mind,
      facts,
      this.stimulusBus,
      self.id,
      selfPos,
      this.simTime,
      dt,
      Math.max(0, agent.decisionDueAt - this.simTime),
    );
    agent.decisionDueAt = this.simTime + remaining;
    decayEmotion(agent.mind.emotion, computeEmotionBaseline(agent.hpRatio), dt);
    agent.mind.recordPeaks();
    agent.mind.prune();
  }

  private situationsForAgent(agent: NpcAgent): ReadonlyMap<string, SituationDefinition> {
    const listed = agent.resolved.behaviourDefinition?.situations;
    if (!listed) return this.situations;
    const out = new Map<string, SituationDefinition>();
    for (const id of listed) {
      const def = this.situations.get(id.toLowerCase());
      if (def) out.set(id.toLowerCase(), def);
    }
    return out;
  }

  private factBagForCandidate(
    agent: NpcAgent,
    self: Entity,
    selfPos: Vec3,
    candidate: ActionCandidate | undefined,
    work?: DecisionWork,
  ): FactBag {
    const target = candidate?.target;
    const focusEntity = target?.entityId ? this.host.getScene().nodes.get(target.entityId) : undefined;
    const focusPos =
      focusEntity && this.host.getScene().enabled.has(focusEntity.id)
        ? this.host.getScene().position(focusEntity.id)
        : target?.point;
    const focusDistance = focusPos
      ? Math.hypot(selfPos.x - focusPos.x, selfPos.y - focusPos.y, selfPos.z - focusPos.z)
      : target?.distance ?? 0;
    const bag = this.buildFactBag(
      agent,
      self,
      selfPos,
      focusEntity && focusEntity.id !== self.id ? focusEntity.id : undefined,
      target?.name ?? focusEntity?.name,
      focusDistance,
      focusEntity?.tags,
    );
    const selfAffordances = resolveEntityAffordances(this.host.getZone(), self).values;
    bag.set('self.hasAffordances', Object.keys(selfAffordances).length > 0);
    for (const [channel, value] of Object.entries(selfAffordances)) bag.set(`self.affordance.${channel}`, value);
    if (target) {
      const targetAffordances = candidateTargetAffordances({
        selfId: self.id,
        selfPos,
        selfAffordances,
        zone: this.host.getZone(),
        scene: this.host.getScene(),
        mind: agent.mind,
        traits: agent.traits,
        emotion: agent.mind.emotion,
        hpRatio: agent.hpRatio,
        now: this.simTime,
        rng: Math.random,
        definitions: this.host.getZone().ai ?? {},
        maxTargetsPerAction: this.limits.maxTargetsPerAction,
        targetAffordances: (entity) => resolveEntityAffordances(this.host.getZone(), entity).values,
      }, target);
      bag.set('target.hasAffordances', Object.keys(targetAffordances).length > 0);
      bag.set('target.distance', focusDistance);
      bag.set('target.key', target.key);
      if (target.entityId) bag.set('target.id', target.entityId);
      if (target.name) bag.set('target.name', target.name);
      bag.set('target.interactive', Boolean(focusEntity && (focusEntity.interactive || focusEntity.scripts.length || focusEntity.interactions?.length || focusEntity.npc)));
      for (const [channel, value] of Object.entries(targetAffordances)) bag.set(`target.affordance.${channel}`, value);
      if (target.memory) {
        bag.set('memory.salience', target.memory.salience);
        bag.set('memory.age', this.simTime - target.memory.at);
        bag.set('memory.kind', target.memory.kind);
        for (const tag of target.memory.tags) bag.addTag(tag);
      }
      if (target.source === 'lua') bag.set('target.fromLua', true);
      if (focusEntity) {
        for (const tag of focusEntity.tags ?? []) bag.addTag(`target:${tag.toLowerCase()}`);
      }
    }
    const definitions = effectiveAiDefinitions(this.host.getZone().ai);
    bag.setResolver((key) =>
      this.resolveLuaFact(agent, self, selfPos, candidate, key, definitions, work, bag),
    );
    return bag;
  }

  private boundedAffordances(values: Record<string, number>): Record<string, number> {
    const out: Record<string, number> = {};
    let count = 0;
    for (const [key, value] of Object.entries(values)) {
      if (count >= 64) break;
      if (Number.isFinite(value)) {
        out[key] = value;
        count++;
      }
    }
    return out;
  }

  private resolveLuaFact(
    agent: NpcAgent,
    self: Entity,
    selfPos: Vec3,
    candidate: ActionCandidate | undefined,
    rawKey: string,
    definitions: AiDefinitions,
    work?: DecisionWork,
    bag?: FactBag,
  ): unknown {
    const key = rawKey.toLowerCase();
    if (!key.startsWith('lua.')) return undefined;
    const providerKey = key.slice(4);
    const providerEntry = Object.entries(definitions.factProviders ?? {}).find(
      ([id]) => id.toLowerCase() === providerKey,
    );
    if (!providerEntry) return undefined;
    const [providerId, provider] = providerEntry as [string, AiFactProviderDefinition];
    if (!work) return undefined;
    const cacheKey = `${self.id}|${candidate?.actionId ?? 'active'}|${candidate?.target.key ?? 'self'}|${providerId.toLowerCase()}`;
    if (work.factCache.has(cacheKey)) return work.factCache.get(cacheKey);
    if (work.luaFactCalls >= this.limits.maxFactProviderCalls) {
      work.budgetExhausted = true;
      return undefined;
    }
    work.luaFactCalls++;
    if (agent.diagnostics?.enabled) agent.diagnostics.counters.luaFactCalls++;
    const target = candidate?.target;
    const targetEntity = target?.entityId ? this.host.getScene().nodes.get(target.entityId) : undefined;
    const targetAffordances = targetEntity
      ? resolveEntityAffordances(this.host.getZone(), targetEntity).values
      : {};
    const zone = this.host.getZone();
    const sample = zone.terrain.sample(selfPos.x, selfPos.z);
    const waterDepth = zone.terrain.depthAt(selfPos.x, selfPos.z, zone.environment.water);
    const result = this.host.evaluateLuaFact?.({
      module: provider.module,
      export: provider.export,
      timeoutSec: provider.timeoutSec,
      context: {
        agentId: self.id,
        actionId: candidate?.actionId ?? '',
        targetEntityId: target?.entityId,
        targetPoint: clonePoint(target?.point),
        distance: target?.distance ?? 0,
        key: rawKey,
        facts: bag?.snapshot() ?? {},
        agent: {
          entityId: self.id,
          name: self.name,
          role: agent.spec.role,
          behaviour: agent.spec.behaviour ?? null,
          personality: agent.spec.personality ?? null,
          socialId: this.resolveSocialId(self, agent),
          hpRatio: agent.hpRatio,
          traits: { ...agent.traits },
          emotion: { ...agent.mind.emotion },
          affordances: this.boundedAffordances(resolveEntityAffordances(zone, self).values),
          situations: [...agent.mind.situations.keys()].slice(0, 32),
          nearbyThreats: agent.nearbyThreats,
          nearbyAllies: agent.nearbyAllies,
        },
        ...(target
          ? {
              target: {
                entityId: target.entityId,
                name: target.name,
                point: clonePoint(target.point),
                distance: target.distance,
                affordances: this.boundedAffordances(targetAffordances),
                interactive: Boolean(
                  targetEntity &&
                    (targetEntity.interactive ||
                      targetEntity.scripts.length ||
                      targetEntity.interactions?.length ||
                      targetEntity.npc),
                ),
                tags: (targetEntity?.tags ?? []).slice(0, 32).map((tag) => tag.slice(0, 64)),
              },
            }
          : {}),
        memory: {
          entities: [...agent.mind.entities.values()].slice(-12).map((entry) => ({
            entityId: entry.entityId,
            lastPosition: { ...entry.lastPosition },
            lastSeenAt: entry.lastSeenAt,
            isAlive: entry.isAlive,
          })),
          episodes: agent.mind.memories.slice(-12).map((entry) => ({
            at: entry.at,
            kind: entry.kind,
            salience: entry.salience,
            tags: entry.tags.slice(0, 12).map((tag) => tag.slice(0, 64)),
            ...(entry.entityId ? { entityId: entry.entityId } : {}),
          })),
          acquaintances: [...agent.mind.acquaintances.values()].slice(-12).map((entry) => ({
            entityId: entry.entityId,
            displayName: entry.displayName,
            familiarity: entry.familiarity,
            trust: entry.trust,
          })),
        },
        world: {
          zoneId: zone.id,
          height: sample?.y ?? selfPos.y,
          slope: sample?.slope ?? 0,
          surface: sample ? (zone.library.surfaces[sample.material]?.id ?? 'unknown') : 'unknown',
          waterDepth,
          submerged: waterDepth > 0.25,
        },
      },
    });
    let value: unknown;
    if (result?.ok) {
      if (typeof result.value === 'boolean' || typeof result.value === 'string') value = result.value;
      else if (typeof result.value === 'number' && Number.isFinite(result.value)) value = result.value;
    }
    work.factCache.set(cacheKey, value);
    return value;
  }

  private evaluateCandidate(
    agent: NpcAgent,
    self: Entity,
    selfPos: Vec3,
    candidate: ActionCandidate,
    definitions: AiDefinitions,
    work: DecisionWork,
  ): { accepted: true; score: number; rawScore: number; breakdown?: ScoreBreakdown } | { accepted: false; reason: string } {
    if (candidate.definition.target.kind === 'entity') {
      const range = candidate.definition.target.range;
      if (candidate.target.distance > range + 1e-6) {
        return { accepted: false, reason: 'target-out-of-range' };
      }
    }
    work.actionsEvaluated++;
    const bag = this.factBagForCandidate(agent, self, selfPos, candidate, work);
    if (work.budgetExhausted) return { accepted: false, reason: 'workload-budget' };
    if (candidate.definition.eligibility && !bag.evaluate(candidate.definition.eligibility)) {
      return { accepted: false, reason: 'eligibility' };
    }
    const termCount = candidate.definition.scoring.considerations.reduce((sum, use) => {
      if ('ref' in use) {
        const def = definitions.considerations?.[use.ref];
        return sum + (def?.terms.length ?? 0);
      }
      return sum + use.terms.length;
    }, 0);
    if (work.considerationTermsEvaluated + termCount > this.limits.maxConsiderationTermsPerDecision) {
      work.budgetExhausted = true;
      return { accepted: false, reason: 'workload-budget' };
    }
    work.considerationTermsEvaluated += termCount;
    const selfAffordances = resolveEntityAffordances(this.host.getZone(), self).values;
    const targetAffordances = candidateTargetAffordances({
      selfId: self.id,
      selfPos,
      selfAffordances,
      zone: this.host.getZone(),
      scene: this.host.getScene(),
      mind: agent.mind,
      traits: agent.traits,
      emotion: agent.mind.emotion,
      hpRatio: agent.hpRatio,
      now: this.simTime,
      rng: Math.random,
      definitions: this.host.getZone().ai ?? {},
      maxTargetsPerAction: this.limits.maxTargetsPerAction,
      targetAffordances: (entity) => resolveEntityAffordances(this.host.getZone(), entity).values,
    }, candidate.target);
    const ctx: ConsiderationContext = {
      traits: agent.traits,
      emotion: agent.mind.emotion,
      hpRatio: agent.hpRatio,
      distance: candidate.target.distance,
      targetAffordances,
      memory: candidate.target.memory,
      facts: bag,
      now: this.simTime,
    };
    const scored = scoreAction(candidate.definition, ctx, definitions, {
      breakdown: agent.diagnostics?.enabled ?? false,
    });
    for (const err of scored.errors) {
      if (agent.diagnostics?.enabled) work.rejected.push({ actionId: candidate.actionId, targetKey: candidate.target.key, reason: 'scoring', details: err });
    }
    if (work.budgetExhausted) return { accepted: false, reason: 'workload-budget' };
    const rawScore = candidate.luaScoreOverride !== undefined ? candidate.luaScoreOverride : scored.rawScore;
    const score = applyActionWeight(rawScore, candidate.bindingWeight);
    if (!Number.isFinite(score)) return { accepted: false, reason: 'invalid-score' };
    if (scored.breakdown) {
      scored.breakdown.weight = candidate.bindingWeight;
      scored.breakdown.score = score;
    }
    return { accepted: true, score, rawScore, breakdown: scored.breakdown };
  }

  private candidateToDiagnostic(
    candidate: ActionCandidate,
    score: number,
    raw: number,
    breakdown?: ScoreBreakdown,
  ): AiEvaluatedCandidateDiagnostic {
    return {
      actionId: candidate.actionId,
      targetKey: candidate.target.key,
      label: candidate.label,
      score,
      rawScore: raw,
      ...(breakdown ? { baseScore: breakdown.base } : {}),
      weight: candidate.bindingWeight,
      targetEntityId: candidate.target.entityId,
      targetPoint: clonePoint(candidate.target.point),
      source: candidate.source,
      breakdown,
    };
  }

  private chooseCandidate(
    agent: NpcAgent,
    eligible: { candidate: ActionCandidate; score: number; rawScore: number; breakdown?: ScoreBreakdown }[],
    record: boolean,
  ): {
    candidate?: ActionCandidate;
    probabilities?: Map<string, number>;
    policy: NonNullable<AiDecisionDiagnostic['selectionPolicy']>;
    temperature?: number;
  } {
    if (!eligible.length) return { policy: 'none', ...(record ? { probabilities: new Map() } : {}) };
    const sorted = [...eligible].sort((a, b) =>
      b.score - a.score ||
      a.candidate.actionId.localeCompare(b.candidate.actionId) ||
      a.candidate.target.key.localeCompare(b.candidate.target.key),
    );
    const probabilities = record ? new Map<string, number>() : undefined;
    if (sorted.length === 1) {
      if (probabilities) probabilities.set(candidateKey(sorted[0].candidate.actionId, sorted[0].candidate.target.key), 1);
      return { candidate: sorted[0].candidate, probabilities, policy: 'single' };
    }
    if (Math.abs(sorted[0].score - sorted[sorted.length - 1].score) <= 1e-9) {
      if (probabilities) probabilities.set(candidateKey(sorted[0].candidate.actionId, sorted[0].candidate.target.key), 1);
      return { candidate: sorted[0].candidate, probabilities, policy: 'equal-scores' };
    }
    const top = sorted.slice(0, Math.min(4, sorted.length));
    const max = top[0].score;
    const temp = Math.max(0.01, agent.spec.softmaxTemperature);
    const weights = top.map((item) => Math.exp(Math.min(60, (item.score - max) / temp)));
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (probabilities) {
      for (let i = 0; i < top.length; i++) {
        probabilities.set(
          candidateKey(top[i].candidate.actionId, top[i].candidate.target.key),
          total > 0 ? weights[i] / total : 0,
        );
      }
    }
    let roll = Math.random() * total;
    for (let i = 0; i < top.length; i++) {
      roll -= weights[i];
      if (roll <= 0) {
        return { candidate: top[i].candidate, probabilities, policy: 'softmax', temperature: temp };
      }
    }
    return { candidate: top[0].candidate, probabilities, policy: 'softmax', temperature: temp };
  }

  private buildDecisionDiagnostic(
    agent: NpcAgent,
    work: DecisionWork,
    outcome: AiDecisionDiagnostic['outcome'],
    reason?: string,
    selected?: {
      actionId: string;
      label: string;
      target: CandidateTarget;
      source: 'authored' | 'lua';
      bindingWeight?: number;
      score?: number;
      rawScore?: number;
    },
    evaluated?: { candidate: ActionCandidate; score: number; rawScore: number; breakdown?: ScoreBreakdown }[],
  ): AiDecisionDiagnostic {
    const breakdownEnabled = agent.diagnostics?.enabled ?? false;
    const selectedKey = selected
      ? candidateKey(selected.actionId, selected.target.key)
      : undefined;
    const probabilities = work.selection?.probabilities;
    const selectedEvaluated = selected
      ? evaluated?.find(
          (item) =>
            item.candidate.actionId === selected.actionId &&
            item.candidate.target.key === selected.target.key,
        )
      : undefined;
    const selectedDiag = selected && selected.score !== undefined
      ? {
          ...this.candidateToDiagnostic(
            {
              actionId: selected.actionId,
              bindingWeight: selected.bindingWeight ?? 1,
              label: selected.label,
              target: selected.target,
              definition: { target: { kind: 'self' }, scoring: { base: 0, considerations: [] }, steps: [] },
              source: selected.source,
            },
            selected.score,
            selected.rawScore ?? selected.score,
            selectedEvaluated?.breakdown,
          ),
          selected: true,
          ...(selectedKey && probabilities?.has(selectedKey)
            ? { selectionProbability: probabilities.get(selectedKey) }
            : {}),
        }
      : undefined;
    const candidates =
      breakdownEnabled && evaluated
        ? evaluated.map((item) => {
            const key = candidateKey(item.candidate.actionId, item.candidate.target.key);
            return {
              ...this.candidateToDiagnostic(item.candidate, item.score, item.rawScore, item.breakdown),
              selected: selectedKey === key,
              ...(probabilities?.has(key) ? { selectionProbability: probabilities.get(key) } : {}),
            };
          })
        : [];
    const outcomes = breakdownEnabled && work.outcomes
      ? work.outcomes.map((item) => {
          const key = candidateKey(item.actionId, item.targetKey);
          return {
            ...item,
            selected: selectedKey === key,
            ...(probabilities?.has(key) ? { selectionProbability: probabilities.get(key) } : {}),
          };
        })
      : undefined;
    return {
      at: this.simTime,
      outcome,
      reason,
      selected: selectedDiag,
      candidates,
      ...(outcomes ? { outcomes } : {}),
      ...(work.selection
        ? {
            selectionPolicy: work.selection.policy,
            ...(work.selection.temperature !== undefined
              ? { selectionTemperature: work.selection.temperature }
              : {}),
          }
        : outcome === 'no-eligible' || outcome === 'deferred'
          ? { selectionPolicy: 'none' as const }
          : {}),
      rejected: breakpointRejected(work),
      targetsConsidered: work.targetsConsidered,
      targetsTruncated: work.targetsTruncated,
      luaFactCalls: work.luaFactCalls,
      budgetExhausted: work.budgetExhausted,
      actionsEvaluated: work.actionsEvaluated,
    };
  }

  private recordDecision(agent: NpcAgent, diag: AiDecisionDiagnostic): void {
    agent.lastOutcome = { at: this.simTime, outcome: diag.outcome, reason: diag.reason };
    if (!agent.diagnostics?.enabled) return;
    diag.decisionId = this.nextDecisionId++;
    agent.diagnostics.counters.decisions++;
    agent.diagnostics.lastDecision = diag;
    const selectedLabel = diag.selected?.label || diag.selected?.actionId;
    this.pushHistory(agent, {
      at: this.simTime,
      kind: 'decision',
      summary: `${diag.outcome}${selectedLabel ? ` · ${selectedLabel}` : ''}${diag.reason ? ` (${diag.reason})` : ''}`,
      ...(diag.selected ? { actionId: diag.selected.actionId } : {}),
      decision: structuredClone(diag),
    });
  }

  private decideForAgent(agent: NpcAgent, self: Entity, selfPos: Vec3): boolean {
    const definitions = effectiveAiDefinitions(this.host.getZone().ai);
    const selfAffordances = resolveEntityAffordances(this.host.getZone(), self).values;
    const work: DecisionWork = {
      targetsConsidered: 0,
      targetsTruncated: false,
      workloadTruncated: false,
      budgetExhausted: false,
      actionsEvaluated: 0,
      candidatesEvaluated: 0,
      considerationTermsEvaluated: 0,
      luaFactCalls: 0,
      factCache: new Map(),
      rejected: [],
      ...(agent.diagnostics?.enabled ? { outcomes: [] } : {}),
    };
    const active = agent.currentAction;
    const policy = active?.definition.interruption;
    const allowInterrupt = policy?.allowInterruption ?? false;
    if (active && !allowInterrupt) {
      agent.decisionDueAt = this.simTime + Math.max(0.25, policy?.reevaluateAfterSec ?? agent.spec.decisionCooldown);
      return false;
    }
    const ctxBase = {
      selfId: self.id,
      selfPos,
      selfAffordances,
      zone: this.host.getZone(),
      scene: this.host.getScene(),
      mind: agent.mind,
      traits: agent.traits,
      emotion: agent.mind.emotion,
      hpRatio: agent.hpRatio,
      now: this.simTime,
      rng: Math.random,
      definitions: this.host.getZone().ai ?? {},
      maxTargetsPerAction: this.limits.maxTargetsPerAction,
      targetAffordances: (entity: Entity) => resolveEntityAffordances(this.host.getZone(), entity).values,
    };
    const budget: CandidateBudget = {
      targetsConsidered: work.targetsConsidered,
      maxTargetsPerAction: this.limits.maxTargetsPerAction,
      truncated: false,
    };
    const candidates = generateCandidates(agent.resolved.actionBindings, ctxBase, budget);
    work.targetsConsidered = budget.targetsConsidered;
    work.targetsTruncated = budget.truncated;
    work.workloadTruncated = budget.workloadTruncated === true;
    const luaPayloads = this.host.onCollectCandidates(self.id, agent) ?? [];
    for (const payload of luaPayloads) {
      const candidate = luaCandidateFromPayload(payload, ctxBase, budget, agent.resolved.actionBindings);
      if (candidate) candidates.push(candidate);
      else if (agent.diagnostics?.enabled) {
        const rec =
          payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>)
            : undefined;
        work.rejected.push({
          actionId: typeof rec?.actionId === 'string' ? rec.actionId : '',
          targetKey: 'lua',
          reason: 'lua-candidate-invalid',
        });
      }
    }
    work.targetsConsidered = budget.targetsConsidered;
    work.targetsTruncated = work.targetsTruncated || budget.truncated;
    work.workloadTruncated = work.workloadTruncated || budget.workloadTruncated === true;

    const evaluated: { candidate: ActionCandidate; score: number; rawScore: number; breakdown?: ScoreBreakdown }[] = [];
    const recordOutcome = (
      candidate: ActionCandidate,
      status: AiCandidateOutcomeDiagnostic['status'],
      accepted: boolean,
      reason?: string,
      score?: number,
      rawScore?: number,
      breakdown?: ScoreBreakdown,
    ) => {
      if (!work.outcomes || work.outcomes.length >= 96) {
        if (work.outcomes) work.outcomesTruncated = true;
        return;
      }
      work.outcomes.push({
        actionId: candidate.actionId,
        targetKey: candidate.target.key,
        label: candidate.label,
        targetEntityId: candidate.target.entityId,
        targetPoint: clonePoint(candidate.target.point),
        source: candidate.source,
        packageWeight: candidate.bindingWeight,
        status,
        ...(reason ? { reason } : {}),
        accepted,
        ...(breakdown ? { baseScore: breakdown.base } : {}),
        ...(rawScore !== undefined ? { rawScore } : {}),
        ...(score !== undefined ? { score } : {}),
        ...(breakdown ? { breakdown } : {}),
      });
    };
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      const candidate = candidates[candidateIndex];
      if (work.candidatesEvaluated >= this.limits.maxCandidatesPerAgent) {
        work.budgetExhausted = true;
        recordOutcome(candidate, 'not-evaluated', false, 'candidate-budget');
        for (let rest = candidateIndex + 1; rest < candidates.length; rest++) {
          recordOutcome(candidates[rest], 'not-evaluated', false, 'candidate-budget');
        }
        break;
      }
      work.candidatesEvaluated++;
      const cooldownUntil = agent.actionCooldowns.get(candidate.actionId) ?? 0;
      if (cooldownUntil > this.simTime) {
        if (agent.diagnostics?.enabled) work.rejected.push({ actionId: candidate.actionId, targetKey: candidate.target.key, reason: 'cooldown' });
        recordOutcome(candidate, 'skipped', false, 'cooldown');
        continue;
      }
      const result = this.evaluateCandidate(agent, self, selfPos, candidate, definitions, work);
      if (work.budgetExhausted) {
        recordOutcome(candidate, 'not-evaluated', false, 'workload-budget');
        if (agent.diagnostics?.enabled) {
          work.rejected.push({ actionId: candidate.actionId, targetKey: candidate.target.key, reason: 'workload-budget' });
        }
        break;
      }
      if (!result.accepted) {
        if (agent.diagnostics?.enabled) work.rejected.push({ actionId: candidate.actionId, targetKey: candidate.target.key, reason: result.reason });
        recordOutcome(candidate, 'ineligible', false, result.reason);
        continue;
      }
      recordOutcome(candidate, 'eligible', true, undefined, result.score, result.rawScore, result.breakdown);
      evaluated.push({ candidate, score: result.score, rawScore: result.rawScore, breakdown: result.breakdown });
      if (agent.diagnostics?.enabled) agent.diagnostics.counters.candidatesEvaluated++;
    }
    if (work.budgetExhausted || work.workloadTruncated) {
      this.noteDecisionDeferred(agent);
      const diag = this.buildDecisionDiagnostic(
        agent,
        work,
        'deferred',
        work.budgetExhausted ? 'workload-budget' : 'target-workload-truncated',
        undefined,
        evaluated,
      );
      this.recordDecision(agent, diag);
      // Keep any active action and retry soon; incomplete work never masquerades as no action.
      agent.decisionDueAt = this.simTime + 0.1;
      return false;
    }

    const selection = this.chooseCandidate(agent, evaluated, Boolean(work.outcomes));
    work.selection = {
      policy: selection.policy,
      ...(selection.temperature !== undefined ? { temperature: selection.temperature } : {}),
      ...(selection.probabilities ? { probabilities: selection.probabilities } : {}),
    };
    const chosen = selection.candidate;
    if (!chosen) {
      const diag = this.buildDecisionDiagnostic(
        agent,
        work,
        'no-eligible',
        work.targetsTruncated ? 'selected-targets-none-eligible' : 'no-eligible-candidates',
        undefined,
        evaluated,
      );
      this.recordDecision(agent, diag);
      if (active) {
        agent.decisionDueAt =
          this.simTime + Math.max(0.15, policy?.reevaluateAfterSec ?? agent.spec.decisionCooldown);
      } else {
        agent.decisionDueAt = this.simTime + Math.max(0.2, agent.spec.decisionCooldown);
      }
      return true;
    }
    const evaluatedChosen = evaluated.find((item) => item.candidate === chosen)!;
    const rawFinal = this.host.onDecision(self.id, agent, chosen);
    if (rawFinal === null || rawFinal === undefined) {
      if (work.selection) work.selection.policy = 'lua';
      if (active) {
        agent.decisionDueAt = this.simTime + Math.max(0.2, policy?.reevaluateAfterSec ?? agent.spec.decisionCooldown);
        this.recordDecision(agent, this.buildDecisionDiagnostic(agent, work, 'kept-active', 'lua-cancelled', undefined, evaluated));
      } else {
        this.recordDecision(agent, this.buildDecisionDiagnostic(agent, work, 'no-eligible', 'lua-cancelled', undefined, evaluated));
        agent.decisionDueAt = this.simTime + Math.max(0.2, agent.spec.decisionCooldown);
      }
      return true;
    }
    let hooked = evaluatedChosen;
    if (rawFinal && typeof rawFinal === 'object') {
      const rec = rawFinal as Record<string, unknown>;
      const hookActionId = typeof rec.actionId === 'string' ? rec.actionId : undefined;
      const hookTargetKey = typeof rec.targetKey === 'string' ? rec.targetKey : undefined;
      if (hookActionId) {
        const matched = evaluated.find(
          (item) =>
            item.candidate.actionId === hookActionId &&
            (!hookTargetKey || item.candidate.target.key === hookTargetKey),
        );
        if (matched) hooked = matched;
      }
    }
    if (hooked !== evaluatedChosen && work.selection) work.selection.policy = 'lua';
    if (active) {
      if (active.actionId === hooked.candidate.actionId && active.target.key === hooked.candidate.target.key) {
        agent.decisionDueAt = this.simTime + Math.max(0.15, policy?.reevaluateAfterSec ?? agent.spec.decisionCooldown);
        this.recordDecision(agent, this.buildDecisionDiagnostic(agent, work, 'kept-active', 'same-action', active, evaluated));
        return true;
      }
      const threshold = policy?.switchThreshold ?? 0;
      if (hooked.score < active.score + threshold) {
        agent.decisionDueAt = this.simTime + Math.max(0.15, policy?.reevaluateAfterSec ?? agent.spec.decisionCooldown);
        this.recordDecision(agent, this.buildDecisionDiagnostic(agent, work, 'kept-active', 'below-switch-threshold', active, evaluated));
        return true;
      }
      this.finishAction(agent, 'interrupted', 'replaced');
      this.startAction(agent, hooked.candidate, hooked.score, hooked.rawScore);
      this.recordDecision(agent, this.buildDecisionDiagnostic(agent, work, 'interrupted', 'score-advantage', { ...hooked.candidate, score: hooked.score, rawScore: hooked.rawScore }, evaluated));
      return true;
    }
    this.startAction(agent, hooked.candidate, hooked.score, hooked.rawScore);
    this.recordDecision(agent, this.buildDecisionDiagnostic(agent, work, 'selected', undefined, { ...hooked.candidate, score: hooked.score, rawScore: hooked.rawScore }, evaluated));
    return true;
  }

  private buildFactBagForActive(agent: NpcAgent, self: Entity, selfPos: Vec3): FactBag {
    const active = agent.currentAction;
    if (!active) return this.factBagForCandidate(agent, self, selfPos, undefined);
    return this.factBagForCandidate(
      agent,
      self,
      selfPos,
      {
        actionId: active.actionId,
        bindingWeight: 1,
        label: active.label,
        target: active.target,
        definition: active.definition,
        source: active.source,
      },
    );
  }

  private checkActiveInterruption(agent: NpcAgent, self: Entity, selfPos: Vec3): void {
    const active = agent.currentAction;
    if (!active) return;
    if (this.simTime < active.nextInterruptCheckAt) return;
    const policy = active.definition.interruption;
    const cadence = Math.max(0.1, policy?.reevaluateAfterSec ?? 0.5);
    active.nextInterruptCheckAt = this.simTime + cadence;
    if (!policy?.cancelWhen) return;
    const facts = this.buildFactBagForActive(agent, self, selfPos);
    if (facts.evaluate(policy.cancelWhen)) {
      this.finishAction(agent, 'interrupted', 'cancel-condition');
      agent.decisionDueAt = this.simTime + 0.05;
    }
  }

  private startAction(agent: NpcAgent, candidate: ActionCandidate, score: number, rawScore: number): void {
    const executionId = this.nextExecutionId++;
    const action: ActiveAction = {
      executionId,
      actionId: candidate.actionId,
      label: candidate.label,
      score,
      rawScore,
      target: { ...candidate.target, point: { ...candidate.target.point } },
      definition: candidate.definition,
      source: candidate.source,
      startedAt: this.simTime,
      deadlineAt: candidate.definition.maxDurationSec !== undefined
        ? this.simTime + candidate.definition.maxDurationSec
        : undefined,
      stepIndex: 0,
      stepStartedAt: this.simTime,
      animationTokens: [],
      nextInterruptCheckAt: this.simTime + Math.max(0.1, candidate.definition.interruption?.reevaluateAfterSec ?? 0.5),
    };
    agent.currentAction = action;
    const cadence =
      candidate.definition.interruption?.allowInterruption === true
        ? Math.max(
            0.1,
            candidate.definition.interruption.reevaluateAfterSec ?? agent.spec.decisionCooldown,
          )
        : Math.max(0.15, agent.spec.decisionCooldown);
    agent.decisionDueAt = this.simTime + cadence;
    if (agent.diagnostics?.enabled) {
      agent.diagnostics.counters.actionsStarted++;
      this.pushHistory(agent, {
        at: this.simTime,
        kind: 'action-start',
        summary: `Start ${action.label || action.actionId} · target ${action.target.name || action.target.key}`,
        actionId: action.actionId,
        executionId: action.executionId,
        execution: this.executionDiagnostic(agent, action),
      });
    }
  }

  private stepToken(action: ActiveAction, stepIndex: number): string {
    return `${action.executionId}:${stepIndex}`;
  }

  private resolveStepTarget(agent: NpcAgent, stepTarget: 'target' | 'targetPoint' | undefined): { entityId?: string; point?: Vec3 } {
    const target = agent.currentAction?.target;
    if (!target) return {};
    if (stepTarget === 'targetPoint') return { point: clonePoint(target.point) };
    if (target.entityId) {
      const entity = this.host.getScene().nodes.get(target.entityId);
      if (entity && this.host.getScene().enabled.has(target.entityId)) {
        return { entityId: target.entityId, point: { ...this.host.getScene().position(target.entityId) } };
      }
      return { point: clonePoint(target.point) };
    }
    return { point: clonePoint(target.point) };
  }

  private startStep(agent: NpcAgent, self: Entity, selfPos: Vec3): void {
    const action = agent.currentAction;
    if (!action) return;
    const step = action.definition.steps[action.stepIndex];
    if (!step) {
      this.finishAction(agent, 'completed');
      return;
    }
    const token = this.stepToken(action, action.stepIndex);
    if (action.step?.token === token) return;
    action.stepStartedAt = this.simTime;
    const runtime: StepRuntimeState = {
      kind: step.kind,
      token,
      started: false,
      completed: false,
    };
    action.step = runtime;
    if (agent.diagnostics?.enabled) {
      this.pushHistory(agent, {
        at: this.simTime,
        kind: 'step',
        summary: `Step ${action.stepIndex + 1}/${action.definition.steps.length} · ${this.stepSummary(step)}`,
        actionId: action.actionId,
        executionId: action.executionId,
        execution: this.executionDiagnostic(agent, action),
      });
    }
    switch (step.kind) {
      case 'wait':
        runtime.waitUntil = this.simTime + step.seconds;
        runtime.started = true;
        return;
      case 'face': {
        const resolved = this.resolveStepTarget(agent, step.toward);
        if (!resolved.point) {
          runtime.failedReason = 'target-unavailable';
          return;
        }
        const dx = resolved.point.x - selfPos.x;
        const dz = resolved.point.z - selfPos.z;
        if (Math.hypot(dx, dz) > 1e-9) {
          self.transform.yaw = (Math.atan2(dx, dz) * 180) / Math.PI + (step.yawOffset ?? 0);
          if (this.host.getScene().nodes.has(self.id)) this.host.getScene().changed.add(self.id);
        }
        runtime.started = true;
        runtime.completed = true;
        return;
      }
      default:
        break;
    }
  }

  private startNavigateStep(agent: NpcAgent, self: Entity, selfPos: Vec3, step: Extract<AiActionStep, { kind: 'navigate' }>, runtime: StepRuntimeState): void {
    const action = agent.currentAction!;
    if (!agent.spec.useBuiltInLocomotion) {
      runtime.failedReason = 'locomotion-disabled';
      return;
    }
    const director = this.host.getNavDirector?.();
    if (!director) {
      runtime.failedReason = 'navigation-unavailable';
      return;
    }
    const target = this.resolveStepTarget(agent, step.to);
    if (!target.point && !target.entityId) {
      runtime.failedReason = 'target-unavailable';
      return;
    }
    const stopDistance =
      step.stopDistance ??
      (target.entityId ? action.definition.target.kind === 'entity' && action.definition.target.stopDistance !== undefined ? action.definition.target.stopDistance : 1.8 : 0.7);
    const opts = {
      owner: 'ai' as const,
      profileName: agent.spec.movementProfile,
      stopDistance,
      speed: agent.spec.moveSpeed,
      token: runtime.token,
    };
    const ok = target.entityId
      ? director.moveToEntity(self.id, target.entityId, opts)
      : director.moveToPoint(self.id, target.point!.x, target.point!.y, target.point!.z, opts);
    if (!ok) {
      const state = director.state(self.id);
      runtime.failedReason = state?.owner === 'lua' ? 'navigation-owned' : 'navigation-refused';
      return;
    }
    runtime.navExpected = target.entityId && this.host.getScene().nodes.has(target.entityId)
      ? { ...this.host.getScene().position(target.entityId) }
      : clonePoint(target.point);
    runtime.navRetryAt = undefined;
  }

  private startAnimationStep(agent: NpcAgent, self: Entity, step: Extract<AiActionStep, { kind: 'animate' }>, runtime: StepRuntimeState): void {
    const action = agent.currentAction!;
    if (!this.host.playAnimation) {
      runtime.failedReason = 'animation-unavailable';
      return;
    }
    const token = `${runtime.token}:anim`;
    const ok = this.host.playAnimation(
      self.id,
      step.state ?? step.clip,
      {
        durationSec: step.durationSec,
        loop: step.loop,
        speed: step.speed,
        onComplete: step.onComplete,
        fadeIn: step.fadeIn,
      },
      token,
    );
    if (!ok) {
      runtime.failedReason = 'animation-unavailable';
      return;
    }
    // Only track tokens that must be cancelled if the action aborts or finishes.
    // Looping / fire-and-forget / held animations intentionally outlive the step.
    if (!step.loop && step.awaitCompletion !== false && step.onComplete !== 'hold') {
      action.animationTokens.push(token);
    }
    if (step.loop || step.awaitCompletion === false) {
      runtime.completed = true;
      return;
    }
    runtime.animationDone = false;
  }

  private startInteractStep(agent: NpcAgent, self: Entity, step: Extract<AiActionStep, { kind: 'interact' }>, runtime: StepRuntimeState): void {
    const target = agent.currentAction!.target;
    if (!target.entityId) {
      runtime.failedReason = 'target-unavailable';
      return;
    }
    const scene = this.host.getScene();
    if (!scene.nodes.has(target.entityId) || !scene.enabled.has(target.entityId)) {
      runtime.failedReason = 'target-unavailable';
      return;
    }
    const targetEntity = scene.nodes.get(target.entityId)!;
    if (step.interaction !== undefined) {
      const interactions = targetEntity.interactions ?? [];
      if (interactions.length && !interactions.some((action) => action.id === step.interaction)) {
        runtime.failedReason = 'unknown-interaction';
        return;
      }
    } else if ((targetEntity.interactions?.length ?? 0) > 1) {
      runtime.failedReason = 'ambiguous-interaction';
      return;
    }
    const result = this.host.onInteract(self.id, target.entityId, step.interaction);
    if (result === false) {
      runtime.failedReason = 'interaction-rejected';
      return;
    }
    if (typeof result === 'string') {
      runtime.failedReason = result;
      return;
    }
    runtime.completed = true;
  }

  private startLuaStep(agent: NpcAgent, self: Entity, step: Extract<AiActionStep, { kind: 'lua' }>, runtime: StepRuntimeState): void {
    const action = agent.currentAction!;
    if (
      this.pendingLua.size >= this.limits.maxConcurrentLuaCallbacks ||
      this.luaStartsThisTick >= this.limits.maxLuaStartsPerTick
    ) {
      runtime.started = false;
      return;
    }
    const module = this.host.getZone().scripts[step.module];
    if (
      !module ||
      module.kind !== 'module' ||
      module.profile === 'restricted' ||
      this.host.getZone().imports?.[step.module] ||
      (module.audience !== 'shared' && module.audience !== 'server')
    ) {
      runtime.failedReason = 'invalid-callback-module';
      return;
    }
    this.luaStartsThisTick++;
    runtime.started = true;
    this.pendingLua.set(runtime.token, {
      agentId: agent.entityId,
      executionId: action.executionId,
      stepIndex: action.stepIndex,
    });
    this.luaDispatchDepth++;
    let result: ReturnType<NonNullable<AiHostCallbacks['invokeLuaStep']>> | undefined;
    try {
      result = this.host.invokeLuaStep?.({
        token: runtime.token,
        module: step.module,
        export: step.export,
        args: step.args ?? {},
        agentId: self.id,
        actionId: action.actionId,
        stepIndex: action.stepIndex,
        executionId: action.executionId,
        targetEntityId: action.target.entityId,
        targetPoint: clonePoint(action.target.point),
        timeoutSec: step.timeoutSec,
      });
    } finally {
      this.luaDispatchDepth--;
    }
    if (!result) {
      runtime.failedReason = 'lua-unavailable';
      this.pendingLua.delete(runtime.token);
      return;
    }
    if (result.status === 'pending') {
      return;
    }
    this.pendingLua.delete(runtime.token);
    if (result.status === 'done') {
      runtime.luaSettled = true;
      runtime.luaOk = true;
      return;
    }
    if (result.status === 'cancelled') {
      runtime.failedReason = 'lua-cancelled';
      return;
    }
    runtime.failedReason = result.error || 'lua-failed';
  }

  private processStepProgress(agent: NpcAgent, self: Entity, selfPos: Vec3): void {
    const action = agent.currentAction;
    if (!action) return;
    let transitions = 0;
    while (action.stepIndex < action.definition.steps.length) {
      if (this.stepTransitionsThisTick >= this.limits.maxStepTransitionsPerTick) {
        agent.decisionDueAt = Math.min(agent.decisionDueAt, this.simTime + 0.02);
        return;
      }
      const step = action.definition.steps[action.stepIndex];
      if (!step) {
        this.finishAction(agent, 'completed');
        return;
      }
      if (action.step?.token !== this.stepToken(action, action.stepIndex)) {
        this.startStep(agent, self, selfPos);
        if (action.definition.interruption?.allowInterruption === true) {
          agent.decisionDueAt = Math.min(agent.decisionDueAt, this.simTime + 0.01);
        }
        if (!action.step) return;
        if (action.step.failedReason) {
          this.finishAction(agent, 'failed', action.step.failedReason);
          return;
        }
        if (action.step.completed) {
          this.stepTransitionsThisTick++;
          transitions++;
          action.stepIndex++;
          action.step = undefined;
          continue;
        }
      }
      const runtime = action.step!;
      if (runtime.failedReason) {
        this.finishAction(agent, 'failed', runtime.failedReason);
        return;
      }
      if (runtime.completed) {
        this.stepTransitionsThisTick++;
        transitions++;
        action.stepIndex++;
        action.step = undefined;
        action.stepStartedAt = this.simTime;
        continue;
      }
      if (step.kind === 'navigate') {
        if (!runtime.started) {
          runtime.started = true;
          this.startNavigateStep(agent, self, selfPos, step, runtime);
          if (runtime.failedReason) {
            this.finishAction(agent, 'failed', runtime.failedReason);
            return;
          }
        }
        if (runtime.navExpected) return;
        if (runtime.navRetryAt !== undefined && this.simTime >= runtime.navRetryAt) {
          runtime.navRetryAt = undefined;
          this.startNavigateStep(agent, self, selfPos, step, runtime);
          if (runtime.failedReason) {
            this.finishAction(agent, 'failed', runtime.failedReason);
            return;
          }
        }
        if (!runtime.completed) return;
      }
      if (step.kind === 'animate') {
        if (runtime.animationDone) {
          runtime.completed = true;
        } else if (!runtime.started) {
          runtime.started = true;
          this.startAnimationStep(agent, self, step, runtime);
          if (runtime.failedReason) {
            this.finishAction(agent, 'failed', runtime.failedReason);
            return;
          }
        }
      } else if (step.kind === 'interact') {
        if (!runtime.started) {
          runtime.started = true;
          this.startInteractStep(agent, self, step, runtime);
          if (runtime.failedReason) {
            this.finishAction(agent, 'failed', runtime.failedReason);
            return;
          }
        }
      } else if (step.kind === 'lua') {
        if (!runtime.started) {
          this.startLuaStep(agent, self, step, runtime);
          if (runtime.failedReason) {
            this.finishAction(agent, 'failed', runtime.failedReason);
            return;
          }
        }
        if (!runtime.started) return;
        if (runtime.luaSettled) {
          if (!runtime.luaOk) {
            this.finishAction(agent, 'failed', runtime.luaError || 'lua-failed');
            return;
          }
          runtime.completed = true;
        }
      } else if (step.kind === 'wait') {
        if (runtime.waitUntil !== undefined && this.simTime >= runtime.waitUntil) {
          runtime.completed = true;
        }
      }
      if (runtime.completed) {
        if (this.pendingLua.has(runtime.token)) this.pendingLua.delete(runtime.token);
        this.stepTransitionsThisTick++;
        transitions++;
        action.stepIndex++;
        action.step = undefined;
        action.stepStartedAt = this.simTime;
        continue;
      }
      // Timeout checks for active step
      const stepTimeout = 'timeoutSec' in step ? step.timeoutSec : undefined;
      if (stepTimeout !== undefined && this.simTime - action.stepStartedAt >= stepTimeout) {
        if (step.kind === 'lua' && runtime.started) this.cancelPendingLua(runtime.token, 'timeout');
        this.finishAction(agent, 'failed', 'timeout');
        return;
      }
      return;
    }
    if (action.stepIndex >= action.definition.steps.length) {
      this.finishAction(agent, 'completed');
    }
  }

  private processActiveAction(agent: NpcAgent, self: Entity, selfPos: Vec3): void {
    const action = agent.currentAction;
    if (!action) return;
    if (action.deadlineAt !== undefined && this.simTime >= action.deadlineAt) {
      this.finishAction(agent, 'failed', 'timeout');
      return;
    }
    if (action.target.source === 'entity' && action.target.entityId) {
      const scene = this.host.getScene();
      if (!scene.nodes.has(action.target.entityId) || !scene.enabled.has(action.target.entityId)) {
        this.finishAction(agent, 'failed', 'target-lost');
        return;
      }
    }
    this.processStepProgress(agent, self, selfPos);
  }

  private cancelPendingLua(token: string, reason = 'cancelled'): void {
    if (!this.pendingLua.has(token)) return;
    this.pendingLua.delete(token);
    try {
      this.host.cancelLuaStep?.(token, reason);
    } catch {
      // A callback cleanup failure must not block action teardown.
    }
  }

  private finishAction(agent: NpcAgent, outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted', reason?: string): void {
    const action = agent.currentAction;
    if (!action) return;
    const finalExecution = agent.diagnostics?.enabled
      ? this.executionDiagnostic(agent, action, { outcome, reason, at: this.simTime })
      : undefined;
    agent.currentAction = undefined;
    const token = action.step?.token;
    if (token) this.cancelPendingLua(token, reason ?? outcome);
    this.host.getNavDirector?.()?.cancel(agent.entityId, 'ai');
    if (outcome !== 'completed') {
      for (const animationToken of action.animationTokens) {
        try {
          this.host.stopAnimation?.(agent.entityId, animationToken);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    const cooldown = action.definition.cooldownSec;
    if (cooldown !== undefined && cooldown > 0) {
      agent.actionCooldowns.set(action.actionId, this.simTime + cooldown);
    }
    if (agent.diagnostics?.enabled) {
      if (outcome === 'completed') agent.diagnostics.counters.actionsCompleted++;
      else if (outcome === 'failed') agent.diagnostics.counters.actionsFailed++;
      else if (outcome === 'interrupted') agent.diagnostics.counters.actionsInterrupted++;
      agent.diagnostics.lastResult = {
        at: this.simTime,
        outcome,
        reason,
        actionId: action.actionId,
        stepIndex: action.stepIndex,
      };
      if (finalExecution) {
        agent.diagnostics.lastExecution = finalExecution;
        this.pushHistory(agent, {
          at: this.simTime,
          kind: 'action-result',
          summary: `${outcome} · ${action.label || action.actionId}${reason ? ` (${reason})` : ''}`,
          actionId: action.actionId,
          executionId: action.executionId,
          execution: finalExecution,
        });
      }
    }
    agent.lastOutcome = { at: this.simTime, outcome, reason };
    if (outcome === 'completed' || outcome === 'failed') {
      agent.decisionDueAt = this.simTime + (outcome === 'failed' ? 0.25 : Math.min(0.25, agent.spec.decisionCooldown));
    } else if (outcome === 'interrupted' || outcome === 'cancelled') {
      agent.decisionDueAt = this.simTime + 0.05;
    }
  }

  private onStepSettled(agent: NpcAgent): void {
    const self = this.host.getScene().nodes.get(agent.entityId);
    if (!self) return;
    this.processActiveAction(agent, self, this.host.getScene().position(self.id));
  }

  handleNavEvent(entityId: string, event: NavEvent): void {
    if (event.owner !== 'ai') return;
    const agent = this.agents.get(entityId);
    if (!agent) return;
    const action = agent.currentAction;
    const runtime = action?.step;
    if (!action || !runtime || runtime.kind !== 'navigate' || !runtime.started || !runtime.navExpected) return;
    if (event.token !== undefined && event.token !== runtime.token) return;
    if (event.kind === 'replanned') {
      if (event.destination) {
        runtime.navExpected = {
          x: event.destination.x,
          y: event.destination.y,
          z: event.destination.z,
        };
      }
      return;
    }
    if (!action.target.entityId && event.destination && runtime.navExpected) {
      const d = Math.hypot(
        event.destination.x - runtime.navExpected.x,
        event.destination.y - runtime.navExpected.y,
        event.destination.z - runtime.navExpected.z,
      );
      if (d > 3.25) return;
    }
    switch (event.kind) {
      case 'arrived':
        runtime.navExpected = undefined;
        runtime.completed = true;
        this.onStepSettled(agent);
        break;
      case 'failed':
        if (event.reason === 'budget') {
          runtime.navExpected = undefined;
          runtime.navRetryAt = this.simTime + 0.5;
          return;
        }
        this.finishAction(agent, 'failed', event.reason ?? 'navigation-failed');
        break;
      case 'cancelled':
        // Our own cancellation clears activeAction before calling director.cancel.
        this.finishAction(agent, 'failed', 'navigation-cancelled');
        break;
    }
  }

  handleAnimationComplete(entityId: string, token?: string): void {
    const agent = this.agents.get(entityId);
    const action = agent?.currentAction;
    const runtime = action?.step;
    if (!agent || !action || !runtime || runtime.kind !== 'animate') return;
    if (!token || token !== `${runtime.token}:anim`) return;
    runtime.animationDone = true;
    this.onStepSettled(agent);
  }

  handleAnimationInterrupted(entityId: string, token?: string, reason?: string): void {
    const agent = this.agents.get(entityId);
    const action = agent?.currentAction;
    const runtime = action?.step;
    if (!agent || !action || !runtime || runtime.kind !== 'animate') return;
    if (!token || token !== `${runtime.token}:anim`) return;
    if (runtime.animationDone || runtime.completed) return;
    this.finishAction(agent, 'interrupted', `animation-interrupted:${reason ?? 'unknown'}`);
  }

  handleLuaDone(token: string, ok: boolean, error?: string): void {
    const pending = this.pendingLua.get(token);
    if (!pending) return;
    const agent = this.agents.get(pending.agentId);
    const action = agent?.currentAction;
    const runtime = action?.step;
    if (!agent || !action || action.executionId !== pending.executionId || action.stepIndex !== pending.stepIndex || !runtime || runtime.token !== token) {
      this.pendingLua.delete(token);
      return;
    }
    runtime.luaSettled = true;
    runtime.luaOk = ok;
    if (!ok) runtime.luaError = error || 'lua-failed';
    this.pendingLua.delete(token);
    if (this.luaDispatchDepth === 0) this.onStepSettled(agent);
  }

  private tickAgentAction(agent: NpcAgent, self: Entity, selfPos: Vec3, dt: number): void {
    this.checkActiveInterruption(agent, self, selfPos);
    this.processActiveAction(agent, self, selfPos);
    if (!agent.currentAction) return;
    this.followNavigation(agent, self, dt);
  }

  private followNavigation(agent: NpcAgent, self: Entity, dt: number): void {
    const action = agent.currentAction;
    if (!action) return;
    if (!agent.spec.useBuiltInLocomotion) {
      this.host.getNavDirector?.()?.cancel(agent.entityId, 'ai');
      return;
    }
    const director = this.host.getNavDirector?.();
    if (!director) return;
    const state = director.state(agent.entityId);
    if (!state || state.owner !== 'ai') return;
    if (state.status !== 'moving' && state.status !== 'pending') return;
    const moved = director.follow(agent.entityId, self, Math.max(0, dt), agent.spec.moveSpeed);
    if (moved) {
      const p = this.host.getScene().position(self.id);
      agent.lastPos = { x: p.x, y: p.y, z: p.z };
    }
  }

  tick(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    const clamped = Math.min(dt, 0.25);
    this.simTime += clamped;
    this.luaStartsThisTick = 0;
    this.stepTransitionsThisTick = 0;
    this.syncEntities();
    if (this.agents.size === 0) return;
    const scene = this.host.getScene();
    for (const agent of this.agents.values()) {
      const self = scene.nodes.get(agent.entityId);
      if (!self || !scene.enabled.has(self.id)) {
        this.finishAction(agent, 'cancelled', 'entity-disabled');
        continue;
      }
      const selfPos = scene.position(self.id);
      agent.perceptionCooldown -= clamped;
      if (agent.perceptionCooldown <= 0) {
        agent.perceptionCooldown = PERCEPTION_INTERVAL_SEC;
        this.perceive(agent, self, selfPos);
      }
      this.tickAgentAction(agent, self, selfPos, clamped);
    }
    this.runScheduledDecisions(clamped);
    for (const agent of this.agents.values()) {
      const self = scene.nodes.get(agent.entityId);
      if (!self || !agent.currentAction) continue;
      this.followNavigation(agent, self, clamped);
    }
    this.runDialogue();
  }

  private runScheduledDecisions(_dt: number): void {
    const scene = this.host.getScene();
    const list = [...this.agents.values()].sort((a, b) => a.entityId.localeCompare(b.entityId));
    if (!list.length) return;
    let processed = 0;
    let sharedBlocked = false;
    const start = this.schedulerCursor % list.length;
    let nextCursor = start;
    for (let offset = 0; offset < list.length; offset++) {
      const index = (start + offset) % list.length;
      const agent = list[index];
      const stats = this.scheduleStats(agent);
      stats.decisionDueAt = agent.decisionDueAt;
      if (agent.decisionDueAt > this.simTime) continue;
      const self = scene.nodes.get(agent.entityId);
      if (!self || !scene.enabled.has(self.id)) continue;
      if (agent.currentAction && agent.currentAction.definition.interruption?.allowInterruption !== true) {
        agent.decisionDueAt =
          this.simTime + Math.max(0.25, agent.spec.decisionCooldown);
        stats.decisionDueAt = agent.decisionDueAt;
        stats.skippedActiveLocked++;
        this.scheduleTotals.skippedActiveLocked++;
        continue;
      }
      this.markDueWaiting(agent);
      const updateLimitReached =
        this.updateAdmissionsThisUpdate >= this.limits.maxDecisionEvaluationsPerUpdate;
      const tickLimitReached = processed >= this.limits.maxDecisionEvaluationsPerTick;
      if (tickLimitReached || updateLimitReached || sharedBlocked) {
        stats.deferredAdmissions++;
        this.scheduleTotals.deferredAdmissions++;
        if (agent.diagnostics?.enabled) agent.diagnostics.counters.deferredAdmissions++;
        continue;
      }
      if (!claimSharedDecisionBudget()) {
        sharedBlocked = true;
        stats.deferredAdmissions++;
        this.scheduleTotals.deferredAdmissions++;
        if (agent.diagnostics?.enabled) agent.diagnostics.counters.deferredAdmissions++;
        continue;
      }
      const waitMs = stats.waitSince !== undefined ? Math.max(0, (this.simTime - stats.waitSince) * 1000) : 0;
      const lateness = Math.max(0, (this.simTime - agent.decisionDueAt) * 1000);
      this.updateAdmissionsThisUpdate++;
      processed++;
      stats.waitingForAdmission = false;
      stats.waitSince = undefined;
      stats.admitted++;
      stats.lastWaitMs = waitMs;
      stats.maxWaitMs = Math.max(stats.maxWaitMs ?? 0, waitMs);
      stats.lastLatenessMs = lateness;
      this.scheduleTotals.admitted++;
      nextCursor = (index + 1) % list.length;
      const decisionStart = performance.now();
      const didComplete = this.decideForAgent(agent, self, scene.position(self.id));
      const decisionMs = Math.max(0, performance.now() - decisionStart);
      recordSharedDecisionWork(decisionMs);
      if (didComplete) {
        stats.completed++;
        this.scheduleTotals.completed++;
      }
      stats.lastDecisionAt = this.simTime;
      stats.lastDecisionMs = decisionMs;
      stats.decisionDueAt = agent.decisionDueAt;
    }
    if (processed > 0) this.schedulerCursor = nextCursor;
  }

  private runDialogue(): void {
    const scene = this.host.getScene();
    const players = this.host.getPlayers();
    const playerSet = new Set(players.map((p) => p.actorId.toLowerCase()));
    const dialogueAgents: DialogueAgentContext[] = [];
    for (const agent of this.agents.values()) {
      const self = scene.nodes.get(agent.entityId);
      if (!self) continue;
      dialogueAgents.push({
        entityId: self.id,
        name: self.name,
        position: scene.position(self.id),
        dialogueRole: agent.spec.dialogueRole,
        sightRadius: agent.spec.sightRadius,
        hearingRadius: agent.spec.hearingRadius,
        traits: agent.traits,
        mind: agent.mind,
        buildFacts: (focusActorId, focusName, focusDistance, focusTags) =>
          this.buildFactBag(agent, self, scene.position(self.id), focusActorId, focusName, focusDistance, focusTags),
      });
    }
    this.dialogueDirector.tick(
      dialogueAgents,
      this.dialoguePools,
      this.stimulusBus,
      this.simTime,
      (id) => {
        const e = scene.nodes.get(id);
        if (!e) return undefined;
        return { name: e.name, position: scene.position(id), tags: e.tags ?? [] };
      },
      (id) => id.toLowerCase().startsWith('player:') || playerSet.has(id.toLowerCase()),
    );
  }

  getAgentStateSnapshot(entityId: string):
    | {
        traits: NpcTraits;
        emotion: NpcMind['emotion'];
        hpRatio: number;
        socialId: string;
        actionId?: string;
        actionLabel: string;
        actionStepIndex?: number;
        actionStepCount?: number;
        currentStepKind?: string;
        behaviour?: string | null;
        personality?: string | null;
        situations: string[];
        nearbyThreats: number;
        nearbyAllies: number;
        outcome?: { outcome: string; reason?: string; at: number };
      }
    | undefined {
    const agent = this.agents.get(entityId);
    const self = this.host.getScene().nodes.get(entityId);
    if (!agent || !self) return undefined;
    const active = agent.currentAction;
    const step = active ? active.definition.steps[active.stepIndex] : undefined;
    return {
      traits: { ...agent.traits },
      emotion: { ...agent.mind.emotion },
      hpRatio: agent.hpRatio,
      socialId: this.resolveSocialId(self, agent),
      actionId: active?.actionId,
      actionLabel: active?.label ?? '',
      actionStepIndex: active?.stepIndex,
      actionStepCount: active?.definition.steps.length,
      currentStepKind: step?.kind,
      behaviour: agent.spec.behaviour,
      personality: agent.spec.personality,
      situations: [...agent.mind.situations.keys()],
      nearbyThreats: agent.nearbyThreats,
      nearbyAllies: agent.nearbyAllies,
      outcome: agent.lastOutcome,
    };
  }

  clear(): void {
    const director = this.host.getNavDirector?.();
    for (const agent of this.agents.values()) {
      const action = agent.currentAction;
      if (!action) continue;
      const token = action.step?.token;
      if (token) this.cancelPendingLua(token, 'simulation-disposed');
      for (const animationToken of action.animationTokens) {
        try {
          this.host.stopAnimation?.(agent.entityId, animationToken);
        } catch {
          // ignore cleanup failure
        }
      }
      director?.cancel(agent.entityId, 'ai');
    }
    this.pendingLua.clear();
    this.agents.clear();
    this.scheduleByAgent.clear();
    this.diagnosticObservers.clear();
    this.updateAdmissionsThisUpdate = 0;
    for (const key of Object.keys(this.scheduleTotals) as (keyof typeof this.scheduleTotals)[]) {
      this.scheduleTotals[key] = 0;
    }
    this.stimulusBus.clear();
    this.dialogueDirector.clear();
    this.situations.clear();
    this.dialoguePools.clear();
    this.simTime = 0;
  }
}

function breakpointRejected(work: DecisionWork): AiRejectedCandidate[] {
  return work.rejected.slice(0, 64);
}
