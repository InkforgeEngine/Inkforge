import type { NpcMind } from './mind';
import type { AffordanceValues, AiAgentConfig, NpcTraits, UtilityActionCandidate, Vec3 } from './types';

export interface PerceivedEntityRef {
  id: string;
  name: string;
  position: Vec3;
  affordances?: AffordanceValues;
}

export interface UtilityEvaluationInput {
  selfId: string;
  position: Vec3;
  spec: AiAgentConfig;
  traits: NpcTraits;
  hpRatio: number;
  mind: NpcMind;
  resolveEntity: (id: string) => PerceivedEntityRef | undefined;
  extraCandidates?: UtilityActionCandidate[];
  rng?: () => number;
}

export function sampleSoftmax(
  candidates: UtilityActionCandidate[],
  temperature = 13,
  rng: () => number = Math.random,
): UtilityActionCandidate {
  if (candidates.length === 1) return candidates[0];
  const topPool = [...candidates].sort((a, b) => b.score - a.score).slice(0, Math.min(4, candidates.length));
  const maxScore = topPool[0].score;
  const temp = Math.max(1, temperature);
  const weights = topPool.map((c) => Math.exp((c.score - maxScore) / temp));
  const total = weights.reduce((acc, w) => acc + w, 0);
  let roll = rng() * total;
  for (let i = 0; i < topPool.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return topPool[i];
  }
  return topPool[0];
}

/**
 * Utility AI evaluator: scores perceived entity affordances and contextual tasks against
 * NpcTraits, EmotionState, and episodic memories, then selects via top-4 temperature-scaled softmax.
 */
export function evaluateUtility(input: UtilityEvaluationInput): UtilityActionCandidate {
  const { selfId, position: pos, spec, traits, hpRatio, mind, resolveEntity, extraCandidates } = input;
  const rng = input.rng ?? Math.random;
  const emo = mind.emotion;
  const candidates: UtilityActionCandidate[] = [];

  // 1. Baseline tasks
  const idleScore = 18 + traits.patience * 0.2 - emo.boredom * 24 - emo.stress * 20;
  candidates.push({
    task: 'Idle',
    label: 'Idle',
    score: Math.max(1, idleScore),
    durationSec: 1.8,
  });

  const wanderAngle = rng() * Math.PI * 2;
  const wanderDist = 5 + rng() * 8;
  const wanderScore = 24 + traits.curiosity * 0.28 + emo.boredom * 26 - emo.stress * 10;
  candidates.push({
    task: 'Wander',
    label: 'Wander',
    score: Math.max(2, wanderScore),
    targetCoord: {
      x: pos.x + Math.cos(wanderAngle) * wanderDist,
      y: pos.y,
      z: pos.z + Math.sin(wanderAngle) * wanderDist,
    },
    durationSec: 3.5,
    reasonTags: ['curiosity'],
  });

  // 2. Recent high-salience episodic memories
  for (let i = mind.memories.length - 1; i >= 0; i--) {
    const mem = mind.memories[i];
    if (!mem.position) continue;
    const isThreat = mem.tags.some((t) => t.toLowerCase() === 'threat' || t.toLowerCase() === 'danger');
    if (isThreat) {
      let ax = pos.x - mem.position.x;
      let az = pos.z - mem.position.z;
      const len = Math.hypot(ax, az);
      if (len < 0.3) {
        ax = Math.cos(wanderAngle);
        az = Math.sin(wanderAngle);
      } else {
        ax /= len;
        az /= len;
      }
      const fleeScore = 16 + emo.stress * 58 + (100 - traits.courage) * 0.42 + (1 - hpRatio) * 35;
      candidates.push({
        task: 'FleeDanger',
        label: 'Flee Danger',
        score: fleeScore,
        targetCoord: { x: pos.x + ax * 12, y: pos.y, z: pos.z + az * 12 },
        targetEntityId: mem.entityId,
        durationSec: 3.2,
        reasonTags: ['threat'],
      });
      break;
    }
    if (mem.salience >= 0.4) {
      const invScore = 20 + traits.curiosity * 0.35 + mem.salience * 24 - emo.stress * 15;
      candidates.push({
        task: 'InvestigateStimulus',
        label: `Investigate ${mem.kind}`,
        score: invScore,
        targetCoord: { ...mem.position },
        targetEntityId: mem.entityId,
        durationSec: 3.5,
        reasonTags: ['curiosity'],
      });
      break;
    }
  }

  // 3. Only score entities actually perceived in NpcMind.entities
  const sightRadius = spec.sightRadius ?? 18;
  const maxRangeSq = sightRadius * sightRadius * 1.44;
  for (const mem of mind.entities.values()) {
    if (!mem.isAlive || mem.entityId === selfId) continue;
    const other = resolveEntity(mem.entityId);
    if (!other || !other.affordances) continue;

    const dx = pos.x - other.position.x;
    const dy = pos.y - other.position.y;
    const dz = pos.z - other.position.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq > maxRangeSq) continue;

    const dist = Math.sqrt(distSq);
    const aff = other.affordances;
    const score =
      14 +
      (aff.reward ?? 0) * traits.greed * 0.55 +
      (aff.curiosity ?? 0) * traits.curiosity * 0.5 +
      (aff.novelty ?? 0) * traits.curiosity * 0.35 +
      (aff.gathering ?? 0) * traits.industrious * 0.5 +
      (aff.comfort ?? 0) * (1 - hpRatio) * 45 +
      (aff.interaction ?? 0) * 22 +
      (aff.social ?? 0) * traits.teamwork * 0.42 -
      (aff.danger ?? 0) * (100 - traits.courage) * 0.48 -
      dist * 0.65;

    if (score <= 5) continue;
    const inRange = dist <= 2.4;
    const task =
      (aff.social ?? 0) >= 0.5 ? 'Socialize' : inRange ? 'InteractEntity' : 'ApproachEntity';
    candidates.push({
      task,
      label: `${task}: ${other.name}`,
      score,
      targetEntityId: other.id,
      targetCoord: { ...other.position },
      durationSec: inRange ? 2.0 : 4.0,
    });
  }

  // 4. Script-supplied candidates (from OnAiCandidates)
  if (extraCandidates?.length) {
    for (const c of extraCandidates) candidates.push(c);
  }

  return sampleSoftmax(candidates, spec.softmaxTemperature ?? 13, rng);
}
