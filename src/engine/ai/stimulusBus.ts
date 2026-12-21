import type { Stimulus, Vec3 } from './types';

export interface EmitStimulusOptions {
  tags?: string[];
  worldPos?: Vec3;
  radius?: number;
  loud?: boolean;
  intensity?: number;
  actorId?: string;
  targetId?: string;
  entityId?: string;
  situationId?: string;
  itemId?: string;
}

/** Ring-buffered 3D event bus for NPC perception and dialogue triggers. */
export class StimulusBus {
  static readonly DefaultCapacity = 256;
  private buffer: Stimulus[] = [];
  private capacity: number;
  private nextId = 1;

  constructor(capacity = StimulusBus.DefaultCapacity) {
    this.capacity = Math.max(16, capacity);
  }

  get latestId(): number {
    return this.nextId - 1;
  }

  emit(now: number, kind: string, opts: EmitStimulusOptions = {}): Stimulus {
    const stimulus: Stimulus = {
      id: this.nextId++,
      at: now,
      kind,
      tags: opts.tags ? [...opts.tags] : [],
      worldPos: opts.worldPos ? { ...opts.worldPos } : undefined,
      radius: Math.max(1, opts.radius ?? 20),
      loud: Boolean(opts.loud),
      intensity: Math.min(1, Math.max(0, opts.intensity ?? 0.5)),
      actorId: opts.actorId,
      targetId: opts.targetId,
      entityId: opts.entityId,
      situationId: opts.situationId,
      itemId: opts.itemId,
    };
    this.buffer.push(stimulus);
    if (this.buffer.length > this.capacity) this.buffer.shift();
    return stimulus;
  }

  readSince(lastConsumedId: number): Stimulus[] {
    const out: Stimulus[] = [];
    for (const s of this.buffer) {
      if (s.id > lastConsumedId) out.push(s);
    }
    return out;
  }

  clear(): void {
    this.buffer = [];
  }
}
