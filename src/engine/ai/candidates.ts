import type { Entity, SceneData } from '../scene';
import type { Zone } from '../world';
import { effectiveAiDefinitions, type ActionDefinition, type AiTargetSpec, type BehaviourActionBinding } from './definitions';
import type { AiDefinitions } from './definitions';
import type { NpcMind, ActiveSituationEntry } from './mind';
import type { AffordanceValues, EmotionState, EpisodicMemoryEntry, NpcTraits, Vec3 } from './types';
import type { AiConditionSpec } from './types';
import { evaluateFactComparison } from './factBag';

export interface CandidateTarget {
  key: string;
  entityId?: string;
  point: Vec3;
  name?: string;
  distance: number;
  memory?: EpisodicMemoryEntry;
  source: 'self' | 'entity' | 'memory' | 'stimulus' | 'point' | 'lua';
}

export interface CandidateBudget {
  targetsConsidered: number;
  maxTargetsPerAction: number;
  /** Bounded target-selection policy or workload returned fewer potential targets. */
  truncated: boolean;
  /** True specifically when workload limits prevented producing candidates. */
  workloadTruncated?: boolean;
}

export interface ActionCandidate {
  actionId: string;
  bindingWeight: number;
  label: string;
  target: CandidateTarget;
  definition: ActionDefinition;
  score?: number;
  rawScore?: number;
  weight?: number;
  source: 'authored' | 'lua';
  luaScoreOverride?: number;
  reasonTags?: string[];
}

export interface CandidateGenerationContext {
  selfId: string;
  selfPos: Vec3;
  selfAffordances: AffordanceValues;
  zone: Zone;
  scene: SceneData;
  mind: NpcMind;
  traits: NpcTraits;
  emotion: EmotionState;
  hpRatio: number;
  now: number;
  rng: () => number;
  definitions: AiDefinitions;
  maxTargetsPerAction: number;
  targetAffordances: (entity: Entity) => AffordanceValues;
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function pointKey(actionId: string, point: Vec3, suffix = 'point'): string {
  return `${actionId}|${suffix}:${point.x.toFixed(3)},${point.y.toFixed(3)},${point.z.toFixed(3)}`;
}

function finitePoint(p: Vec3 | undefined): Vec3 | undefined {
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return undefined;
  return { x: p.x, y: p.y, z: p.z };
}

function memoryMatchesTag(memory: EpisodicMemoryEntry, tag?: string): boolean {
  if (!tag) return true;
  const low = tag.toLowerCase();
  return memory.tags.some((entry) => entry.toLowerCase() === low);
}

/** Cheap, target-only facts available while ordering entity targets for one action. */
function targetStaticFact(
  rawKey: string,
  item: { id: string; pos: Vec3; distance: number; name?: string },
  ctx: CandidateGenerationContext,
  affordances: () => AffordanceValues,
): { known: true; value: unknown } | { known: false } {
  const key = rawKey.toLowerCase();
  if (key === 'target.hasaffordances') {
    return { known: true, value: Object.keys(affordances()).length > 0 };
  }
  if (key.startsWith('target.affordance.')) {
    const channel = key.slice('target.affordance.'.length);
    const values = affordances();
    return {
      known: true,
      value: Object.hasOwn(values, channel) ? values[channel] : undefined,
    };
  }
  if (key === 'target.interactive') {
    const entity = ctx.scene.nodes.get(item.id);
    return {
      known: true,
      value: Boolean(
        entity &&
          (entity.interactive ||
            entity.scripts.length ||
            entity.interactions?.length ||
            entity.npc),
      ),
    };
  }
  if (key === 'target.id') return { known: true, value: item.id };
  if (key === 'target.name') return { known: true, value: item.name };
  if (key === 'target.distance') return { known: true, value: item.distance };
  if (key === 'target.key') return { known: true, value: null };
  if (key === 'target.fromlua') return { known: true, value: undefined };
  return { known: false };
}

function evaluateTargetStaticCondition(
  condition: AiConditionSpec | undefined,
  facts: (key: string) => { known: true; value: unknown } | { known: false },
): boolean | undefined {
  if (!condition) return true;
  const list = condition.all ?? condition.any;
  if (list && list.length > 0) {
    let unknown = false;
    if (condition.all) {
      for (const child of list) {
        const result = evaluateTargetStaticCondition(child, facts);
        if (result === false) return false;
        if (result === undefined) unknown = true;
      }
      return unknown ? undefined : true;
    }
    for (const child of list) {
      const result = evaluateTargetStaticCondition(child, facts);
      if (result === true) return true;
      if (result === undefined) unknown = true;
    }
    return unknown ? undefined : false;
  }
  if (condition.not) {
    const result = evaluateTargetStaticCondition(condition.not, facts);
    return result === undefined ? undefined : !result;
  }
  if (condition.tag && condition.tag.trim() !== '') return undefined;
  if (!condition.fact || condition.fact.trim() === '') return true;
  const fact = facts(condition.fact);
  if (!fact.known) return undefined;
  return evaluateFactComparison(fact.value, condition);
}

function conditionMentionsTarget(condition: AiConditionSpec | undefined): boolean {
  if (!condition) return false;
  if (condition.all) return condition.all.some(conditionMentionsTarget);
  if (condition.any) return condition.any.some(conditionMentionsTarget);
  if (condition.not) return conditionMentionsTarget(condition.not);
  return Boolean(condition.fact && condition.fact.toLowerCase().startsWith('target.'));
}

function resolveEntityTargets(
  actionId: string,
  spec: Extract<AiTargetSpec, { kind: 'entity' }>,
  ctx: CandidateGenerationContext,
  budget: CandidateBudget,
  action?: ActionDefinition,
): CandidateTarget[] {
  const source = spec.source ?? 'perceived';
  const targetSpecific = conditionMentionsTarget(action?.eligibility);
  const items: {
    id: string;
    pos: Vec3;
    distance: number;
    name?: string;
    salient: boolean;
    relevant: boolean;
  }[] = [];
  for (const mem of ctx.mind.entities.values()) {
    if (mem.entityId === ctx.selfId) continue;
    const entity = ctx.scene.nodes.get(mem.entityId);
    if (source === 'perceived') {
      if (!entity || !ctx.scene.enabled.has(entity.id) || !mem.isAlive) continue;
    }
    const pos = entity && ctx.scene.nodes.has(entity.id)
      ? ctx.scene.position(entity.id)
      : finitePoint(mem.lastPosition);
    if (!pos) continue;
    const d = distance(ctx.selfPos, pos);
    if (d > spec.range) continue;
    const item = { id: mem.entityId, pos: { ...pos }, distance: d, name: entity?.name };
    let affordances: AffordanceValues | undefined;
    const getAffordances = () =>
      (affordances ??= entity ? ctx.targetAffordances(entity) : {});
    const eligibility = evaluateTargetStaticCondition(action?.eligibility, (key) => {
      if (key.toLowerCase() === 'target.key') {
        return { known: true, value: `${actionId}|entity:${item.id}` };
      }
      return targetStaticFact(key, item, ctx, getAffordances);
    });
    if (eligibility === false) continue;
    const salient =
      (mem.salience ?? 0) > 0 ||
      mem.prefabId === 'player' ||
      ctx.mind.acquaintances.has(mem.entityId.toLowerCase());
    items.push({
      ...item,
      salient,
      relevant: targetSpecific,
    });
  }
  items.sort((a, b) => {
    const relevantDiff = (b.relevant ? 1 : 0) - (a.relevant ? 1 : 0);
    if (relevantDiff !== 0) return relevantDiff;
    const salDiff = (b.salient ? 1 : 0) - (a.salient ? 1 : 0);
    if (salDiff !== 0) return salDiff;
    return a.distance - b.distance || a.id.localeCompare(b.id);
  });
  const truncated = items.length > ctx.maxTargetsPerAction;
  if (truncated) budget.truncated = true;
  const selected = items.slice(0, ctx.maxTargetsPerAction);
  budget.targetsConsidered += selected.length;
  return selected.map((item) => ({
    key: `${actionId}|entity:${item.id}`,
    entityId: ctx.scene.nodes.has(item.id) ? item.id : undefined,
    point: item.pos,
    name: item.name,
    distance: item.distance,
    source: 'entity',
  }));
}

function resolveSelfTarget(actionId: string, ctx: CandidateGenerationContext, budget: CandidateBudget): CandidateTarget[] {
  budget.targetsConsidered++;
  return [
    {
      key: `${actionId}|self:${ctx.selfId}`,
      entityId: ctx.selfId,
      point: { ...ctx.selfPos },
      name: ctx.scene.nodes.get(ctx.selfId)?.name,
      distance: 0,
      source: 'self',
    },
  ];
}

function resolvePointAroundSelf(actionId: string, spec: Extract<AiTargetSpec, { kind: 'pointAroundSelf' }>, ctx: CandidateGenerationContext, budget: CandidateBudget): CandidateTarget[] {
  const max = Math.max(0, spec.maxRadius);
  const min = Math.max(0, Math.min(max, spec.minRadius ?? 0));
  const count = Math.min(2, Math.max(1, ctx.maxTargetsPerAction));
  budget.targetsConsidered += count;
  const points: CandidateTarget[] = [];
  for (let i = 0; i < count; i++) {
    const angle = ctx.rng() * Math.PI * 2;
    const radius = min + ctx.rng() * Math.max(0, max - min);
    const x = ctx.selfPos.x + Math.cos(angle) * radius;
    const z = ctx.selfPos.z + Math.sin(angle) * radius;
    // Keep the agent's current vertical level as the navigation level hint.
    const point = { x, y: ctx.selfPos.y, z };
    points.push({
      key: pointKey(actionId, point, `point${i}`),
      point,
      distance: distance(ctx.selfPos, point),
      source: 'point',
    });
  }
  return points;
}

function resolveMemoryTarget(
  actionId: string,
  spec: Extract<AiTargetSpec, { kind: 'memory' | 'stimulus' }>,
  ctx: CandidateGenerationContext,
  budget: CandidateBudget,
): CandidateTarget[] {
  let picked: EpisodicMemoryEntry | undefined;
  let pickedScore = -Infinity;
  for (let i = ctx.mind.memories.length - 1; i >= 0; i--) {
    const memory = ctx.mind.memories[i];
    if (!memory.position) continue;
    if (!memoryMatchesTag(memory, spec.tag)) continue;
    const threshold = spec.kind === 'memory' ? spec.minSalience : spec.minIntensity;
    if (threshold !== undefined && memory.salience < threshold) continue;
    const score = memory.salience * 1000 + memory.at;
    if (score > pickedScore) {
      picked = memory;
      pickedScore = score;
    }
  }
  if (!picked || !picked.position) return [];
  budget.targetsConsidered++;
  const targetPos = finitePoint(picked.position);
  if (!targetPos) return [];
  let dx = targetPos.x - ctx.selfPos.x;
  let dz = targetPos.z - ctx.selfPos.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) {
    dx = 1;
    dz = 0;
  } else {
    dx /= len;
    dz /= len;
  }
  const away = spec.mode === 'away';
  const step = spec.distance ?? (spec.kind === 'memory' ? (away ? 12 : 0) : away ? 12 : 0);
  let point: Vec3;
  if (spec.kind === 'stimulus') {
    const dist = step;
    point = away
      ? { x: ctx.selfPos.x - dx * dist, y: ctx.selfPos.y, z: ctx.selfPos.z - dz * dist }
      : { x: ctx.selfPos.x + dx * dist, y: ctx.selfPos.y, z: ctx.selfPos.z + dz * dist };
  } else if (away) {
    point = { x: ctx.selfPos.x - dx * step, y: ctx.selfPos.y, z: ctx.selfPos.z - dz * step };
  } else if (step > 0) {
    const capped = Math.min(step, Math.max(0, len));
    point = { x: ctx.selfPos.x + dx * capped, y: targetPos.y, z: ctx.selfPos.z + dz * capped };
  } else {
    point = targetPos;
  }
  const sample = ctx.zone.terrain.sample(point.x, point.z);
  if (sample) point.y = sample.y;
  return [
    {
      key: pointKey(actionId, point, 'memory'),
      point,
      distance: distance(ctx.selfPos, point),
      memory: picked,
      source: spec.kind === 'stimulus' ? 'stimulus' : 'memory',
    },
  ];
}

export function resolveTargetsForAction(
  actionId: string,
  action: ActionDefinition,
  ctx: CandidateGenerationContext,
  budget: CandidateBudget,
): CandidateTarget[] {
  const spec = action.target;
  switch (spec.kind) {
    case 'self':
      return resolveSelfTarget(actionId, ctx, budget);
    case 'entity':
      return resolveEntityTargets(actionId, spec, ctx, budget, action);
    case 'pointAroundSelf':
      return resolvePointAroundSelf(actionId, spec, ctx, budget);
    case 'memory':
    case 'stimulus':
      return resolveMemoryTarget(actionId, spec, ctx, budget);
  }
}

export function candidateTargetAffordances(
  ctx: CandidateGenerationContext,
  target: CandidateTarget,
): AffordanceValues {
  if (target.source === 'self') return ctx.selfAffordances;
  if (target.entityId) {
    const entity = ctx.scene.nodes.get(target.entityId);
    if (entity) return ctx.targetAffordances(entity);
  }
  return {};
}

export function generateCandidates(
  bindings: readonly BehaviourActionBinding[],
  ctx: CandidateGenerationContext,
  budget: CandidateBudget,
): ActionCandidate[] {
  const out: ActionCandidate[] = [];
  const definitions = effectiveAiDefinitions(ctx.definitions);
  for (const binding of bindings) {
    const weight = binding.weight ?? 1;
    if (weight <= 0) continue;
    const action = definitions.actions?.[binding.action];
    if (!action) continue;
    const targets = resolveTargetsForAction(binding.action, action, ctx, budget);
    for (const target of targets) {
      out.push({
        actionId: binding.action,
        bindingWeight: weight,
        label: action.name ?? binding.action,
        target,
        definition: action,
        source: 'authored',
      });
    }
  }
  return out;
}

export function luaCandidateFromPayload(
  payload: unknown,
  ctx: CandidateGenerationContext,
  budget: CandidateBudget,
  bindings: readonly BehaviourActionBinding[],
): ActionCandidate | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const raw = payload as Record<string, unknown>;
  const actionId = typeof raw.actionId === 'string' ? raw.actionId : '';
  if (!actionId) return undefined;
  const binding = bindings.find((b) => b.action === actionId && (b.weight ?? 1) > 0);
  if (!binding) return undefined;
  const definitions = effectiveAiDefinitions(ctx.definitions);
  const definition = definitions.actions?.[actionId];
  if (!definition) return undefined;
  if (budget.targetsConsidered >= budget.maxTargetsPerAction * 4) {
    budget.truncated = true;
    budget.workloadTruncated = true;
    return undefined;
  }
  budget.targetsConsidered++;
  let target: CandidateTarget | undefined;
  const targetEntityId = typeof raw.targetEntityId === 'string' && raw.targetEntityId ? raw.targetEntityId : undefined;
  if (targetEntityId && ctx.scene.nodes.has(targetEntityId) && targetEntityId !== ctx.selfId) {
    const entity = ctx.scene.nodes.get(targetEntityId)!;
    const pos = ctx.scene.position(targetEntityId);
    target = {
      key: `${actionId}|lua-entity:${targetEntityId}`,
      entityId: targetEntityId,
      point: { ...pos },
      name: entity.name,
      distance: distance(ctx.selfPos, pos),
      source: 'lua',
    };
  } else {
    const rawPoint =
      raw.targetPoint && typeof raw.targetPoint === 'object'
        ? (raw.targetPoint as Record<string, unknown>)
        : raw.targetCoord && typeof raw.targetCoord === 'object'
          ? (raw.targetCoord as Record<string, unknown>)
          : raw.x !== undefined
            ? raw
            : undefined;
    if (rawPoint) {
      const p = finitePoint({
        x: Number(rawPoint.x),
        y: Number(rawPoint.y ?? ctx.selfPos.y),
        z: Number(rawPoint.z),
      });
      if (p) {
        target = {
          key: pointKey(actionId, p, 'lua-point'),
          point: p,
          distance: distance(ctx.selfPos, p),
          source: 'lua',
        };
      }
    }
  }
  if (!target) {
    if (definition.target.kind === 'self') target = resolveSelfTarget(actionId, ctx, { ...budget, targetsConsidered: 0 })[0];
    else return undefined;
  }
  return {
    actionId,
    bindingWeight: binding.weight ?? 1,
    label: typeof raw.label === 'string' && raw.label ? raw.label : definition.name ?? actionId,
    target,
    definition,
    source: 'lua',
    luaScoreOverride: typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : undefined,
    reasonTags: Array.isArray(raw.reasonTags) ? raw.reasonTags.filter((v): v is string => typeof v === 'string') : undefined,
  };
}

export function activeSituationIds(mind: NpcMind): string[] {
  return [...mind.situations.keys()];
}

export function situationTagMap(entries: Map<string, ActiveSituationEntry> | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!entries) return out;
  for (const id of entries.keys()) out[id.toLowerCase()] = true;
  return out;
}
