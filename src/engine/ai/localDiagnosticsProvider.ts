import type { Simulation } from '../simulation';
import type { AiAgentDiagnostics } from './simulation';
import {
  AI_DIAG_PUBLISH_INTERVAL_MS,
  AI_DIAG_SCHEMA_VERSION,
  type AiDiagnosticAgentSummary,
  type AiDiagnosticProvider,
  type AiDiagnosticProviderState,
  type AiDiagnosticProviderView,
  type AiDiagnosticSnapshot,
  type AiDiagnosticSource,
} from './diagnosticsContract';

export interface LocalAiDiagnosticProviderOptions {
  sim: Simulation;
  zoneId: string;
  canInspect?: boolean;
  intervalMs?: number;
  observerId?: string;
  addFrame?: (fn: (dt: number) => void) => () => void;
}

let nextLocalObserverSerial = 1;

export class LocalAiDiagnosticProvider implements AiDiagnosticProvider {
  readonly source: AiDiagnosticSource;
  readonly canInspect: boolean;
  private readonly sim: Simulation;
  private readonly intervalMs: number;
  private readonly observerId: string;
  private readonly addFrame?: (fn: (dt: number) => void) => () => void;

  private listeners = new Set<(view: AiDiagnosticProviderView) => void>();
  private state: AiDiagnosticProviderState = 'idle';
  private statusMessage?: string;
  private agents: AiDiagnosticAgentSummary[] = [];
  private selectedId?: string;
  private snapshot?: AiDiagnosticSnapshot;
  private sequence = 0;
  private lastPollAt = 0;
  private stopFrame?: () => void;
  private disposed = false;

  constructor(options: LocalAiDiagnosticProviderOptions) {
    this.sim = options.sim;
    this.source = { kind: 'local', zoneId: options.zoneId };
    this.canInspect = options.canInspect ?? true;
    this.intervalMs = options.intervalMs ?? AI_DIAG_PUBLISH_INTERVAL_MS;
    this.observerId = options.observerId ?? `local:${nextLocalObserverSerial++}`;
    this.addFrame = options.addFrame;
    if (!this.canInspect) {
      this.state = 'denied';
      this.statusMessage = 'Missing developer.ai.inspect permission';
    } else if (!this.sim.isAuthoritative) {
      this.state = 'unavailable';
      this.statusMessage = 'Local simulation is not authoritative';
    } else {
      this.refreshAgents();
      if (this.addFrame) {
        this.stopFrame = this.addFrame(() => this.pollIfDue());
      }
    }
  }

  private emit(): void {
    const view: AiDiagnosticProviderView = {
      state: this.state,
      source: this.source,
      statusMessage: this.statusMessage,
      agents: this.agents,
      selectedId: this.selectedId,
      snapshot: this.snapshot,
    };
    for (const listener of this.listeners) listener(view);
  }

  subscribe(listener: (view: AiDiagnosticProviderView) => void): () => void {
    this.listeners.add(listener);
    listener({
      state: this.state,
      source: this.source,
      statusMessage: this.statusMessage,
      agents: this.agents,
      selectedId: this.selectedId,
      snapshot: this.snapshot,
    });
    return () => {
      this.listeners.delete(listener);
    };
  }

  private buildAgentSummaries(): AiDiagnosticAgentSummary[] {
    const ai = this.sim.ai;
    const scene = this.sim.scene;
    return ai.listAgents().map((entry) => {
      const agent = ai.getAgent(entry.entityId);
      const pos = scene.nodes.has(entry.entityId) ? scene.position(entry.entityId) : undefined;
      return {
        entityId: entry.entityId,
        name: entry.name,
        ...(entry.archetype ? { archetype: entry.archetype } : {}),
        ...(agent?.spec.behaviour ? { behaviourId: agent.spec.behaviour } : {}),
        ...(agent?.spec.personality ? { personalityId: agent.spec.personality } : {}),
        ...(agent?.currentAction ? { activeActionId: agent.currentAction.actionId } : {}),
        ...(agent?.currentAction
          ? { status: 'running' }
          : { status: agent?.lastOutcome?.outcome ?? 'idle' }),
        ...(pos ? { position: { x: pos.x, y: pos.y, z: pos.z } } : {}),
      };
    });
  }

  refreshAgents(): void {
    if (this.disposed || !this.canInspect || !this.sim.isAuthoritative) return;
    this.agents = this.buildAgentSummaries();
    this.emit();
  }

  selectAgent(entityId?: string): void {
    if (this.disposed || !this.canInspect || !this.sim.isAuthoritative) return;
    if (this.selectedId === entityId) return;
    if (this.selectedId) {
      this.sim.ai.removeDiagnosticObserver(this.selectedId, this.observerId);
    }
    this.selectedId = entityId;
    this.snapshot = undefined;
    if (!entityId) {
      this.state = 'idle';
      this.statusMessage = undefined;
      this.emit();
      return;
    }
    const attached = this.sim.ai.addDiagnosticObserver(entityId, this.observerId);
    if (!attached) {
      this.state = 'unavailable';
      this.statusMessage = 'Entity is not an active AI agent';
      this.emit();
      return;
    }
    this.state = 'active';
    this.statusMessage = undefined;
    this.lastPollAt = 0;
    this.pollNow();
  }

  pollIfDue(now = performance.now()): void {
    if (this.disposed || !this.selectedId || !this.canInspect || !this.sim.isAuthoritative) return;
    if (now - this.lastPollAt < this.intervalMs) return;
    this.lastPollAt = now;
    this.pollNow();
  }

  pollNow(): void {
    if (this.disposed || !this.selectedId || !this.canInspect || !this.sim.isAuthoritative) return;
    this.agents = this.buildAgentSummaries();
    if (!this.sim.ai.getAgent(this.selectedId)) {
      this.sim.ai.removeDiagnosticObserver(this.selectedId, this.observerId);
      this.state = 'unavailable';
      this.statusMessage = 'Entity removed or AI disabled';
      this.snapshot = undefined;
      this.emit();
      return;
    }
    const diag = this.sim.ai.getDiagnostics(this.selectedId) as AiAgentDiagnostics | undefined;
    if (!diag) {
      this.state = 'unavailable';
      this.statusMessage = 'Diagnostics unavailable';
      this.emit();
      return;
    }
    const scheduler = this.sim.ai.getSchedulerStats();
    this.sequence += 1;
    this.snapshot = {
      schemaVersion: AI_DIAG_SCHEMA_VERSION,
      source: this.source,
      capturedAt: Date.now(),
      sequence: this.sequence,
      zoneId: this.source.zoneId,
      agent: diag,
      processScheduler: {
        zones: 1,
        activeAgents: this.agents.length,
        decisionsCompleted: scheduler.decisions.completed,
        deferredAdmissions: scheduler.decisions.deferredAdmissions,
        deferredEvaluations: scheduler.decisions.deferredEvaluations,
        skippedActiveLocked: scheduler.decisions.skippedActiveLocked,
      },
    };
    this.state = 'active';
    this.statusMessage = undefined;
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopFrame?.();
    this.stopFrame = undefined;
    if (this.selectedId) {
      this.sim.ai.removeDiagnosticObserver(this.selectedId, this.observerId);
      this.selectedId = undefined;
    }
    this.listeners.clear();
  }
}
