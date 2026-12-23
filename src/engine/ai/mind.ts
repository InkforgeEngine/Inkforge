import type {
  AcquaintanceEntry,
  EmotionDeltaSpec,
  EmotionState,
  EntityMemoryEntry,
  EpisodicMemoryEntry,
  NpcMindSnapshot,
  NpcTraitBiases,
  NpcTraits,
  Stimulus,
  Vec3,
} from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function rollNpcTraits(
  biases?: NpcTraitBiases,
  rng: () => number = Math.random,
  variation = 1,
): NpcTraits {
  const spread = Number.isFinite(variation) ? clamp(variation, 0, 2) : 1;
  const bell = (base: number) => (spread === 0 ? 0 : Math.round((rng() + rng() - 1.0) * base * spread));
  return {
    greed: clamp(48 + (biases?.greed ?? 0) + bell(28), 8, 98),
    curiosity: clamp(48 + (biases?.curiosity ?? 0) + bell(28), 8, 98),
    industrious: clamp(46 + (biases?.industrious ?? 0) + bell(28), 8, 98),
    courage: clamp(50 + (biases?.courage ?? 0) + bell(26), 10, 98),
    patience: clamp(52 + (biases?.patience ?? 0) + bell(30), 8, 98),
    teamwork: clamp(54 + (biases?.teamwork ?? 0) + bell(28), 10, 98),
  };
}

export function deriveTraitLabels(traits: NpcTraits): string[] {
  const candidates: [string, number][] = [
    ['Loot Goblin', traits.greed >= 72 ? traits.greed : 0],
    ['Ascetic', traits.greed <= 24 ? 100 - traits.greed : 0],
    ['Curiosity-Driven', traits.curiosity >= 72 ? traits.curiosity : 0],
    ['Tunnel-Visioned', traits.curiosity <= 24 ? 100 - traits.curiosity : 0],
    ['Industrious', traits.industrious >= 72 ? traits.industrious : 0],
    ['Reckless', traits.courage >= 76 && traits.patience <= 44 ? traits.courage + 12 : 0],
    ['Stalwart', traits.courage >= 74 && traits.patience > 44 ? traits.courage : 0],
    ['Skittish', traits.courage <= 28 ? 100 - traits.courage : 0],
    ['Impatient', traits.patience <= 28 ? 100 - traits.patience : 0],
    ['Methodical', traits.patience >= 74 ? traits.patience : 0],
    ['Team Anchor', traits.teamwork >= 74 ? traits.teamwork : 0],
    ['Lone Wolf', traits.teamwork <= 30 ? 100 - traits.teamwork : 0],
  ];
  const picked = candidates
    .filter((c) => c[1] > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map((c) => c[0]);
  return picked.length ? picked : ['Measured'];
}

export function createEmotionState(): EmotionState {
  return { stress: 0, excitement: 0, frustration: 0, boredom: 0 };
}

export function computeEmotionBaseline(hpRatio: number): EmotionState {
  const clamped = clamp(hpRatio, 0, 1);
  return {
    stress: (1 - clamped) * 0.45,
    excitement: 0,
    frustration: 0,
    boredom: 0,
  };
}

export function applyEmotionDelta(
  emotion: EmotionState,
  delta: EmotionDeltaSpec | undefined,
  scale = 1,
): void {
  if (!delta) return;
  emotion.stress = clamp(emotion.stress + (delta.stress ?? 0) * scale, 0, 1);
  emotion.excitement = clamp(emotion.excitement + (delta.excitement ?? 0) * scale, 0, 1);
  emotion.frustration = clamp(emotion.frustration + (delta.frustration ?? 0) * scale, 0, 1);
  emotion.boredom = clamp(emotion.boredom + (delta.boredom ?? 0) * scale, 0, 1);
}

function decayToward(value: number, target: number, dt: number, halfLife: number): number {
  const factor = 1 - Math.exp(-dt / halfLife);
  return value + (target - value) * factor;
}

export function decayEmotion(emotion: EmotionState, baseline: EmotionState, dt: number): void {
  if (dt <= 0) return;
  emotion.stress = clamp(decayToward(emotion.stress, baseline.stress, dt, 20), 0, 1);
  emotion.excitement = clamp(decayToward(emotion.excitement, baseline.excitement, dt, 15), 0, 1);
  emotion.frustration = clamp(decayToward(emotion.frustration, baseline.frustration, dt, 20), 0, 1);
  emotion.boredom = clamp(decayToward(emotion.boredom, baseline.boredom, dt, 60) + dt * 0.012, 0, 1);
}

export function appraiseStimulus(traits: NpcTraits, emotion: EmotionState, stimulus: Stimulus): void {
  const intensity = clamp(stimulus.intensity, 0, 1);
  const has = (tag: string) => stimulus.tags.some((t) => t.toLowerCase() === tag);

  const threat = has('threat') || has('danger') ? intensity : 0;
  const novelty = has('novelty') ? intensity : 0;
  const reward = has('reward') ? intensity : 0;
  const loss = has('loss') ? intensity : 0;
  const blockage = has('blockage') ? intensity : 0;
  const relief = has('relief') ? intensity : 0;
  const social = has('social') ? intensity : 0;
  const discovery = has('discovery') || has('secret') ? intensity : 0;

  applyEmotionDelta(emotion, {
    stress: threat * (1 - traits.courage / 100) * 0.35 + loss * 0.25 - relief * 0.15,
    excitement:
      threat * (traits.courage / 100) * 0.18 +
      novelty * (traits.curiosity / 100) * 0.25 +
      discovery * (traits.curiosity / 100) * 0.15,
    frustration: blockage * (1 - traits.patience / 100) * 0.35,
    boredom: -(novelty * 0.18 + reward * 0.08 + social * 0.05),
  });
}

export type ActiveSituationEntry = {
  enteredAt: number;
  exitCandidateAt?: number;
};

/** Bounded, serializable per-NPC mental state. */
export class NpcMind {
  static readonly MaxEntityMemories = 40;
  static readonly MaxEpisodicMemories = 24;
  static readonly MaxAcquaintances = 12;
  static readonly MaxRecentLines = 24;

  entities = new Map<string, EntityMemoryEntry>();
  memories: EpisodicMemoryEntry[] = [];
  acquaintances = new Map<string, AcquaintanceEntry>();
  emotion: EmotionState = createEmotionState();
  emotionPeaks: EmotionState = createEmotionState();
  situations = new Map<string, ActiveSituationEntry>();
  situationCooldowns = new Map<string, number>();

  lastSpokeAt = -1000;
  recentLineIds: string[] = [];
  poolCooldowns = new Map<string, number>();

  lastPerceptionAt = 0;
  lastConsumedStimulusId = 0;

  static phaseFromId(id: string): number {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = Math.imul(hash, 31) + id.charCodeAt(i);
    const mag = Math.abs(hash | 0);
    return (mag % 500) / 1000;
  }

  recordPeaks(): void {
    this.emotionPeaks.stress = Math.max(this.emotionPeaks.stress, this.emotion.stress);
    this.emotionPeaks.excitement = Math.max(this.emotionPeaks.excitement, this.emotion.excitement);
    this.emotionPeaks.frustration = Math.max(this.emotionPeaks.frustration, this.emotion.frustration);
    this.emotionPeaks.boredom = Math.max(this.emotionPeaks.boredom, this.emotion.boredom);
  }

  noteEntity(
    entityId: string,
    prefabId: string | undefined,
    position: Vec3,
    isAlive: boolean,
    now: number,
    salience?: number,
  ): EntityMemoryEntry {
    const key = entityId.toLowerCase();
    let mem = this.entities.get(key);
    if (!mem) {
      mem = {
        entityId,
        prefabId,
        lastPosition: { ...position },
        lastSeenAt: now,
        uses: 0,
        witnessed: 0,
        isAlive,
        ...(salience !== undefined ? { salience } : {}),
      };
      this.entities.set(key, mem);
    } else {
      mem.lastPosition = { ...position };
      mem.lastSeenAt = now;
      mem.isAlive = isAlive;
      if (prefabId) mem.prefabId = prefabId;
      if (salience !== undefined) mem.salience = salience;
    }
    this.pruneEntities();
    return mem;
  }

  addMemory(entry: EpisodicMemoryEntry): void {
    const kindLower = entry.kind.toLowerCase();
    const entLower = (entry.entityId ?? '').toLowerCase();
    for (let i = this.memories.length - 1; i >= 0; i--) {
      const existing = this.memories[i];
      if (
        existing.kind.toLowerCase() === kindLower &&
        (existing.entityId ?? '').toLowerCase() === entLower &&
        entry.at - existing.at < 12
      ) {
        existing.at = entry.at;
        existing.position = entry.position ? { ...entry.position } : undefined;
        existing.tags = [...entry.tags];
        existing.salience = Math.max(existing.salience, entry.salience);
        this.memories.splice(i, 1);
        this.memories.push(existing);
        return;
      }
    }
    this.memories.push({
      ...entry,
      position: entry.position ? { ...entry.position } : undefined,
      tags: [...entry.tags],
    });
    this.pruneMemories();
  }

  noteAcquaintance(
    entityId: string,
    displayName: string,
    now: number,
    familiarityDelta = 0.04,
  ): AcquaintanceEntry {
    const key = entityId.toLowerCase();
    let acq = this.acquaintances.get(key);
    if (!acq) {
      acq = {
        entityId,
        displayName,
        firstMetAt: now,
        lastSeenAt: now,
        familiarity: clamp(familiarityDelta, 0, 1),
        trust: 0,
        sharedEvents: 0,
      };
      this.acquaintances.set(key, acq);
      this.pruneAcquaintances();
      return acq;
    }
    if (displayName.trim()) acq.displayName = displayName;
    acq.lastSeenAt = now;
    acq.familiarity = clamp(acq.familiarity + familiarityDelta, 0, 1);
    acq.sharedEvents++;
    return acq;
  }

  recordRecentLine(lineKey: string): void {
    const clean = lineKey.trim();
    if (!clean) return;
    const idx = this.recentLineIds.indexOf(clean);
    if (idx >= 0) this.recentLineIds.splice(idx, 1);
    this.recentLineIds.push(clean);
    while (this.recentLineIds.length > NpcMind.MaxRecentLines) this.recentLineIds.shift();
  }

  prune(): void {
    this.pruneEntities();
    this.pruneMemories();
    this.pruneAcquaintances();
  }

  private pruneEntities(): void {
    if (this.entities.size <= NpcMind.MaxEntityMemories) return;
    const sorted = [...this.entities.entries()].sort((a, b) => {
      const aSal = (a[1].salience ?? 0) > 0 ? 1 : 0;
      const bSal = (b[1].salience ?? 0) > 0 ? 1 : 0;
      if (aSal !== bSal) return aSal - bSal;
      return a[1].lastSeenAt - b[1].lastSeenAt;
    });
    const excess = sorted.length - NpcMind.MaxEntityMemories;
    for (let i = 0; i < excess; i++) this.entities.delete(sorted[i][0]);
  }

  private pruneMemories(): void {
    while (this.memories.length > NpcMind.MaxEpisodicMemories) {
      let dropIdx = 0;
      for (let i = 1; i < this.memories.length; i++) {
        const cur = this.memories[i];
        const drop = this.memories[dropIdx];
        if (cur.salience < drop.salience || (Math.abs(cur.salience - drop.salience) < 1e-4 && cur.at < drop.at)) {
          dropIdx = i;
        }
      }
      this.memories.splice(dropIdx, 1);
    }
  }

  private pruneAcquaintances(): void {
    if (this.acquaintances.size <= NpcMind.MaxAcquaintances) return;
    const sorted = [...this.acquaintances.entries()].sort(
      (a, b) => a[1].familiarity - b[1].familiarity || a[1].lastSeenAt - b[1].lastSeenAt,
    );
    const excess = sorted.length - NpcMind.MaxAcquaintances;
    for (let i = 0; i < excess; i++) this.acquaintances.delete(sorted[i][0]);
  }

  createSnapshot(): NpcMindSnapshot {
    const situationCooldowns: Record<string, number> = {};
    for (const [k, v] of this.situationCooldowns) situationCooldowns[k] = v;
    return {
      version: 1,
      emotion: { ...this.emotion },
      entities: [...this.entities.values()].map((e) => ({ ...e, lastPosition: { ...e.lastPosition } })),
      memories: this.memories.map((m) => ({
        ...m,
        position: m.position ? { ...m.position } : undefined,
        tags: [...m.tags],
      })),
      acquaintances: [...this.acquaintances.values()].map((a) => ({ ...a })),
      situationCooldowns,
      recentLineIds: [...this.recentLineIds],
    };
  }

  hydrate(snapshot: NpcMindSnapshot): void {
    this.entities.clear();
    this.memories = [];
    this.acquaintances.clear();
    this.situationCooldowns.clear();
    this.recentLineIds = [];

    if (snapshot.emotion) {
      this.emotion.stress = clamp(snapshot.emotion.stress ?? 0, 0, 1);
      this.emotion.excitement = clamp(snapshot.emotion.excitement ?? 0, 0, 1);
      this.emotion.frustration = clamp(snapshot.emotion.frustration ?? 0, 0, 1);
      this.emotion.boredom = clamp(snapshot.emotion.boredom ?? 0, 0, 1);
    }
    for (const e of snapshot.entities ?? []) {
      if (e.entityId) this.entities.set(e.entityId.toLowerCase(), { ...e, lastPosition: { ...e.lastPosition } });
    }
    for (const m of snapshot.memories ?? []) {
      this.memories.push({
        ...m,
        position: m.position ? { ...m.position } : undefined,
        tags: [...(m.tags ?? [])],
      });
    }
    for (const a of snapshot.acquaintances ?? []) {
      if (a.entityId) this.acquaintances.set(a.entityId.toLowerCase(), { ...a });
    }
    for (const [k, v] of Object.entries(snapshot.situationCooldowns ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) this.situationCooldowns.set(k.toLowerCase(), v);
    }
    this.recentLineIds = [...(snapshot.recentLineIds ?? [])];
    this.prune();
  }
}
