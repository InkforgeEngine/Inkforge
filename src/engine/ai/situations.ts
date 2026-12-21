import type { FactBag } from './factBag';
import { applyEmotionDelta, type NpcMind } from './mind';
import type { StimulusBus } from './stimulusBus';
import type { SituationDefinition, Vec3 } from './types';

/** Evaluates authored situations against an NPC's FactBag with enter/exit hysteresis and cooldowns. */
export class SituationEvaluator {
  private enterCandidates = new Map<string, number>();
  onSituationEntered?: (actorId: string, situation: SituationDefinition) => void;

  evaluate(
    catalog: ReadonlyMap<string, SituationDefinition>,
    mind: NpcMind,
    facts: FactBag,
    bus: StimulusBus,
    actorId: string,
    worldPos: Vec3,
    now: number,
    dt: number,
    currentCooldown: number,
  ): number {
    let decisionCooldown = currentCooldown;

    for (const situation of catalog.values()) {
      const key = situation.id.toLowerCase();
      const active = mind.situations.get(key);
      const holds = facts.evaluate(situation.when);
      const exits = situation.exit ? facts.evaluate(situation.exit) : !holds;
      const minDuration = situation.minDuration ?? 0.5;
      const cooldown = situation.cooldown ?? 12;
      const priority = situation.priority ?? 30;

      if (!active) {
        if (!holds) {
          this.enterCandidates.delete(key);
          continue;
        }
        const cooldownUntil = mind.situationCooldowns.get(key);
        if (cooldownUntil !== undefined && now < cooldownUntil) {
          this.enterCandidates.delete(key);
          continue;
        }
        const since = this.enterCandidates.get(key);
        if (since === undefined) {
          this.enterCandidates.set(key, now);
          if (minDuration > 0) continue;
        } else if (now - since < minDuration) {
          continue;
        }

        this.enterCandidates.delete(key);
        mind.situations.set(key, { enteredAt: now });
        applyEmotionDelta(mind.emotion, situation.appraisal?.enter);
        mind.recordPeaks();
        if (decisionCooldown > 0.35) decisionCooldown = 0.35;

        bus.emit(now, 'situation_entered', {
          tags: ['situation'],
          worldPos,
          radius: 14,
          loud: false,
          intensity: Math.min(1, Math.max(0.1, priority / 100)),
          actorId,
          situationId: situation.id,
        });
        this.onSituationEntered?.(actorId, situation);
        continue;
      }

      if (exits) {
        if (active.exitCandidateAt === undefined) active.exitCandidateAt = now;
        if (now - active.exitCandidateAt < minDuration) continue;

        mind.situations.delete(key);
        mind.situationCooldowns.set(key, now + cooldown);
        if (decisionCooldown > 0.35) decisionCooldown = 0.35;

        bus.emit(now, 'situation_ended', {
          tags: ['situation'],
          worldPos,
          radius: 12,
          loud: false,
          intensity: Math.min(1, Math.max(0.1, priority / 100)),
          actorId,
          situationId: situation.id,
        });
        continue;
      }

      active.exitCandidateAt = undefined;
      if (situation.appraisal?.tick) {
        applyEmotionDelta(mind.emotion, situation.appraisal.tick, dt);
        mind.recordPeaks();
      }
    }

    return decisionCooldown;
  }
}
