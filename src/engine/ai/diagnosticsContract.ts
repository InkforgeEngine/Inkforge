import type { AiAgentDiagnostics } from './simulation';

export const AI_DIAG_SCHEMA_VERSION = 1;
export const AI_DIAG_CHANNEL = 'ink:ai_diag';
export const AI_DIAG_PUBLISH_INTERVAL_MS = 200;
export const MAX_AI_DIAG_SNAPSHOT_BYTES = 48 * 1024;
/** Allowance for the JSON control envelope around a bounded snapshot. */
export const AI_DIAG_MESSAGE_ENVELOPE_BYTES = 512;
/** Hard upper bound for one serialized `ai_diag` control message (UTF-8 bytes). */
export const MAX_AI_DIAG_MESSAGE_BYTES = MAX_AI_DIAG_SNAPSHOT_BYTES + AI_DIAG_MESSAGE_ENVELOPE_BYTES;
export const MAX_AI_DIAG_HISTORY_ENTRIES = 32;

export type AiDiagnosticSource =
  | { kind: 'local'; zoneId: string }
  | { kind: 'hosted'; zoneId: string; realmName?: string; serverNode?: string };

export interface AiDiagnosticAgentSummary {
  entityId: string;
  name: string;
  archetype?: string;
  behaviourId?: string;
  personalityId?: string;
  activeActionId?: string;
  status?: string;
  position?: { x: number; y: number; z: number };
}

export interface AiProcessSchedulerMetrics {
  zones: number;
  activeAgents: number;
  decisionsCompleted: number;
  deferredAdmissions: number;
  deferredEvaluations: number;
  skippedActiveLocked: number;
  lastTickDurationMs?: number;
}

export interface AiDiagnosticSnapshot {
  schemaVersion: typeof AI_DIAG_SCHEMA_VERSION;
  source: AiDiagnosticSource;
  capturedAt: number;
  sequence: number;
  subscriptionId?: string;
  zoneId: string;
  agent: AiAgentDiagnostics;
  processScheduler?: AiProcessSchedulerMetrics;
  truncated?: boolean;
}

export type AiDiagnosticStatusKind =
  | 'subscribed'
  | 'unsubscribed'
  | 'denied'
  | 'entity_removed'
  | 'zone_changed'
  | 'limit_reached'
  | 'rate_limited'
  | 'unavailable';

export type AiDiagnosticServerMessage =
  | {
      op: 'ai_diag';
      kind: 'agents';
      zoneId: string;
      requestId?: string;
      agents: AiDiagnosticAgentSummary[];
    }
  | {
      op: 'ai_diag';
      kind: 'snapshot';
      snapshot: AiDiagnosticSnapshot;
    }
  | {
      op: 'ai_diag';
      kind: 'status';
      subscriptionId?: string;
      zoneId: string;
      status: AiDiagnosticStatusKind;
      reason?: string;
    };

export type AiDiagnosticProviderState =
  | 'idle'
  | 'connecting'
  | 'active'
  | 'unavailable'
  | 'denied'
  | 'disconnected'
  | 'error';

export interface AiDiagnosticProviderView {
  state: AiDiagnosticProviderState;
  source: AiDiagnosticSource;
  statusMessage?: string;
  agents: AiDiagnosticAgentSummary[];
  selectedId?: string;
  snapshot?: AiDiagnosticSnapshot;
}

export interface AiDiagnosticProvider {
  readonly source: AiDiagnosticSource;
  readonly canInspect: boolean;
  subscribe(listener: (view: AiDiagnosticProviderView) => void): () => void;
  refreshAgents(): void;
  selectAgent(entityId?: string): void;
  dispose(): void;
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function aiDiagnosticByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

/** Serialized UTF-8 byte length of a complete `ai_diag` control message. */
export function aiDiagnosticMessageByteLength(value: unknown): number {
  return aiDiagnosticByteLength(value);
}

/**
 * Bound a diagnostic snapshot to `maxBytes` (UTF-8 serialized JSON).
 * Never mutates the caller's object when trimming is required.
 */
export function boundAiDiagnosticSnapshot(
  snapshot: AiDiagnosticSnapshot,
  maxBytes = MAX_AI_DIAG_SNAPSHOT_BYTES,
): AiDiagnosticSnapshot {
  if (aiDiagnosticByteLength(snapshot) <= maxBytes) return snapshot;

  const copy: AiDiagnosticSnapshot = structuredClone(snapshot);
  copy.truncated = true;
  const agent = copy.agent;

  // 1. Trim oldest history entries first, keeping the most recent context.
  if (agent.history && agent.history.length > 0) {
    while (agent.history.length > 0 && aiDiagnosticByteLength(copy) > maxBytes) {
      if (agent.history.length > 8) {
        agent.history.splice(0, Math.ceil(agent.history.length / 2));
      } else {
        agent.history.shift();
      }
    }
  }
  if (aiDiagnosticByteLength(copy) <= maxBytes) return copy;

  // 2. Drop deep consideration breakdowns from non-selected candidates in lastDecision.
  const decision = agent.lastDecision;
  if (decision) {
    const selectedKey = decision.selected
      ? `${decision.selected.actionId}\u0000${decision.selected.targetKey}`
      : undefined;
    if (decision.candidates) {
      for (const candidate of decision.candidates) {
        const key = `${candidate.actionId}\u0000${candidate.targetKey}`;
        if (key !== selectedKey && candidate.breakdown) {
          delete candidate.breakdown;
        }
      }
    }
    if (decision.outcomes) {
      for (const outcome of decision.outcomes) {
        const key = `${outcome.actionId}\u0000${outcome.targetKey}`;
        if (key !== selectedKey && outcome.breakdown) {
          delete outcome.breakdown;
        }
      }
    }
    if (aiDiagnosticByteLength(copy) <= maxBytes) return copy;
    // Still too large: keep only top 16 outcomes and trim rejected list.
    if (decision.outcomes && decision.outcomes.length > 16) {
      decision.outcomes = decision.outcomes.slice(0, 16);
      decision.outcomesTruncated = true;
    }
    if (decision.candidates && decision.candidates.length > 16) {
      decision.candidates = decision.candidates.slice(0, 16);
      decision.candidatesTruncated = true;
    }
    if (decision.rejected && decision.rejected.length > 16) {
      decision.rejected = decision.rejected.slice(0, 16);
    }
    if (aiDiagnosticByteLength(copy) <= maxBytes) return copy;
  }

  // 3. Trim navigation path points and mind arrays if still oversized.
  if (agent.navigation && agent.navigation.path.length > 16) {
    agent.navigation.path = agent.navigation.path.slice(0, 16);
  }
  if (agent.execution?.navigation && agent.execution.navigation.path.length > 16) {
    agent.execution.navigation.path = agent.execution.navigation.path.slice(0, 16);
  }
  if (agent.mind) {
    if (agent.mind.perceived.length > 12) agent.mind.perceived = agent.mind.perceived.slice(0, 12);
    if (agent.mind.remembered.length > 8) agent.mind.remembered = agent.mind.remembered.slice(0, 8);
    if (agent.mind.episodes.length > 8) agent.mind.episodes = agent.mind.episodes.slice(-8);
    if (agent.mind.recentStimuli.length > 4) agent.mind.recentStimuli = agent.mind.recentStimuli.slice(-4);
  }
  if (aiDiagnosticByteLength(copy) <= maxBytes) return copy;

  // 4. Final safeguard: strip remaining breakdowns and extra history/mind lists.
  if (decision?.candidates) {
    for (const c of decision.candidates) delete c.breakdown;
  }
  if (decision?.outcomes) {
    for (const o of decision.outcomes) delete o.breakdown;
  }
  delete agent.history;
  delete agent.lastExecution;
  if (agent.navigation) {
    agent.navigation.path = [];
    agent.navigation.remainingPath = [];
  }
  if (aiDiagnosticByteLength(copy) <= maxBytes) return copy;

  // 5. Last-resort compact projection: preserve identity, counters and source
  // only. Never return a snapshot above the configured byte bound.
  copy.truncated = true;
  copy.agent = { enabled: agent.enabled, counters: agent.counters };
  delete copy.processScheduler;
  return copy;
}
