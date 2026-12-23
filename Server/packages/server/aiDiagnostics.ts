import {
  AI_DIAG_MESSAGE_ENVELOPE_BYTES,
  AI_DIAG_PUBLISH_INTERVAL_MS,
  AI_DIAG_SCHEMA_VERSION,
  MAX_AI_DIAG_MESSAGE_BYTES,
  MAX_AI_DIAG_SNAPSHOT_BYTES,
  boundAiDiagnosticSnapshot,
  utf8ByteLength,
  type AiDiagnosticAgentSummary,
  type AiDiagnosticServerMessage,
  type AiDiagnosticSnapshot,
  type AiProcessSchedulerMetrics,
} from '../../../src/engine/ai/diagnosticsContract';
import type { AiAgentDiagnostics } from '../../../src/engine/ai/simulation';
import { canInspectHostedAi } from '@inkforge/shared/permissions';
import type { Participant, World } from './world';

export interface HostedAiDiagnosticsOptions {
  serverNode?: string;
  realmName?: string;
  publishIntervalMs?: number;
  maxSubscriptionsPerObserver?: number;
  maxTotalSubscriptionsPerZone?: number;
  maxTotalSubscriptionsPerServer?: number;
  maxObserversPerAgent?: number;
  maxSnapshotBytes?: number;
  rateLimitBurst?: number;
  rateLimitPerSec?: number;
}

interface Subscription {
  observerId: string;
  participant: Participant;
  zoneId: string;
  entityId: string;
  subscriptionId: string;
  sequence: number;
}

interface RateBucket {
  tokens: number;
  lastAt: number;
}

function makeObserverId(participant: Participant): string {
  const lease = participant.grant.lease || String(participant.avatar.id);
  return `hosted:${lease}:${participant.grant.account}`;
}

function sendDiag(participant: Participant, message: AiDiagnosticServerMessage): boolean {
  if (participant.canSendDiagnostics && !participant.canSendDiagnostics()) return false;
  try {
    const raw = JSON.stringify(message);
    if (utf8ByteLength(raw) > MAX_AI_DIAG_MESSAGE_BYTES) return false;
    participant.sendControl(raw);
    return true;
  } catch {
    return false;
  }
}

export class HostedAiDiagnosticsManager {
  private readonly serverNode?: string;
  private readonly realmName?: string;
  private readonly publishIntervalMs: number;
  private readonly maxSubscriptionsPerObserver: number;
  private readonly maxTotalSubscriptionsPerZone: number;
  private readonly maxTotalSubscriptionsPerServer: number;
  private readonly maxObserversPerAgent: number;
  private readonly maxSnapshotBytes: number;
  private readonly rateLimitBurst: number;
  private readonly rateLimitPerSec: number;

  private readonly byObserver = new Map<string, Subscription>();
  private readonly rateBuckets = new Map<string, RateBucket>();
  private lastPublishAt = 0;

  constructor(options: HostedAiDiagnosticsOptions = {}) {
    this.serverNode = options.serverNode;
    this.realmName = options.realmName;
    this.publishIntervalMs = options.publishIntervalMs ?? AI_DIAG_PUBLISH_INTERVAL_MS;
    this.maxSubscriptionsPerObserver = options.maxSubscriptionsPerObserver ?? 1;
    this.maxTotalSubscriptionsPerZone = options.maxTotalSubscriptionsPerZone ?? 16;
    this.maxTotalSubscriptionsPerServer = options.maxTotalSubscriptionsPerServer ?? 32;
    this.maxObserversPerAgent = options.maxObserversPerAgent ?? 8;
    this.maxSnapshotBytes = Math.min(
      options.maxSnapshotBytes ?? MAX_AI_DIAG_SNAPSHOT_BYTES,
      Math.max(0, MAX_AI_DIAG_MESSAGE_BYTES - AI_DIAG_MESSAGE_ENVELOPE_BYTES),
    );
    this.rateLimitBurst = options.rateLimitBurst ?? 10;
    this.rateLimitPerSec = options.rateLimitPerSec ?? 5;
  }

  get subscriptionCount(): number {
    return this.byObserver.size;
  }

  getSubscriptionCount(zoneId?: string): number {
    if (!zoneId) return this.byObserver.size;
    let count = 0;
    for (const sub of this.byObserver.values()) {
      if (sub.zoneId === zoneId) count++;
    }
    return count;
  }

  getObserverCountForAgent(zoneId: string, entityId: string): number {
    let count = 0;
    for (const sub of this.byObserver.values()) {
      if (sub.zoneId === zoneId && sub.entityId === entityId) count++;
    }
    return count;
  }

  private consumeRateLimit(observerId: string, now = Date.now()): boolean {
    let bucket = this.rateBuckets.get(observerId);
    if (!bucket) {
      bucket = { tokens: this.rateLimitBurst, lastAt: now };
      this.rateBuckets.set(observerId, bucket);
    } else {
      const elapsedSec = Math.max(0, (now - bucket.lastAt) / 1000);
      bucket.tokens = Math.min(this.rateLimitBurst, bucket.tokens + elapsedSec * this.rateLimitPerSec);
      bucket.lastAt = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  private removeSubscription(
    observerId: string,
    notify?: { status: AiDiagnosticServerMessage & { kind: 'status' } },
  ): void {
    const existing = this.byObserver.get(observerId);
    if (!existing) return;
    this.byObserver.delete(observerId);
    existing.participant.world.sim?.ai.removeDiagnosticObserver(existing.entityId, observerId);
    if (notify) sendDiag(existing.participant, notify.status);
  }

  listAgentSummaries(world: World): AiDiagnosticAgentSummary[] {
    const ai = world.sim?.ai;
    if (!ai) return [];
    const scene = world.sim.scene;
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

  private computeProcessScheduler(
    worlds: Iterable<World>,
    lastTickDurationMs?: number,
  ): AiProcessSchedulerMetrics {
    let zones = 0;
    let activeAgents = 0;
    let decisionsCompleted = 0;
    let deferredAdmissions = 0;
    let deferredEvaluations = 0;
    let skippedActiveLocked = 0;
    for (const world of worlds) {
      zones++;
      const ai = world.sim?.ai;
      if (!ai) continue;
      activeAgents += ai.listAgents().length;
      const stats = ai.getSchedulerStats();
      decisionsCompleted += stats.decisions.completed;
      deferredAdmissions += stats.decisions.deferredAdmissions;
      deferredEvaluations += stats.decisions.deferredEvaluations;
      skippedActiveLocked += stats.decisions.skippedActiveLocked;
    }
    return {
      zones,
      activeAgents,
      decisionsCompleted,
      deferredAdmissions,
      deferredEvaluations,
      skippedActiveLocked,
      ...(lastTickDurationMs !== undefined ? { lastTickDurationMs } : {}),
    };
  }

  private buildSnapshot(
    zoneId: string,
    agentDiag: AiAgentDiagnostics,
    processScheduler: AiProcessSchedulerMetrics,
    subscriptionId: string,
    sequence: number,
  ): AiDiagnosticSnapshot {
    const raw: AiDiagnosticSnapshot = {
      schemaVersion: AI_DIAG_SCHEMA_VERSION,
      source: {
        kind: 'hosted',
        zoneId,
        ...(this.realmName ? { realmName: this.realmName } : {}),
        ...(this.serverNode ? { serverNode: this.serverNode } : {}),
      },
      capturedAt: Date.now(),
      sequence,
      subscriptionId,
      zoneId,
      agent: agentDiag,
      processScheduler,
    };
    return boundAiDiagnosticSnapshot(raw, this.maxSnapshotBytes);
  }

  handleRequest(
    participant: Participant,
    event: string,
    data: Record<string, unknown>,
    worlds: Iterable<World> = [participant.world],
  ): void {
    const zoneId = participant.world.content.zone.id;
    const observerId = makeObserverId(participant);
    const subscriptionId = typeof data.subscriptionId === 'string' ? data.subscriptionId.slice(0, 96) : undefined;

    if (!canInspectHostedAi(participant.grant.access)) {
      this.removeSubscription(observerId);
      sendDiag(participant, {
        op: 'ai_diag',
        kind: 'status',
        ...(subscriptionId ? { subscriptionId } : {}),
        zoneId,
        status: 'denied',
        reason: 'Missing developer.ai.inspect permission',
      });
      return;
    }

    if (event === 'unsubscribe') {
      const existing = this.byObserver.get(observerId);
      if (!existing) {
        sendDiag(participant, {
          op: 'ai_diag',
          kind: 'status',
          ...(subscriptionId ? { subscriptionId } : {}),
          zoneId,
          status: 'unsubscribed',
        });
        return;
      }
      if (subscriptionId && existing.subscriptionId !== subscriptionId) {
        return;
      }
      this.removeSubscription(observerId, {
        status: {
          op: 'ai_diag',
          kind: 'status',
          subscriptionId: existing.subscriptionId,
          zoneId: existing.zoneId,
          status: 'unsubscribed',
        },
      });
      return;
    }

    if (!this.consumeRateLimit(observerId)) {
      if (event === 'subscribe') this.removeSubscription(observerId);
      sendDiag(participant, {
        op: 'ai_diag',
        kind: 'status',
        ...(subscriptionId ? { subscriptionId } : {}),
        zoneId,
        status: 'rate_limited',
        reason: 'Too many diagnostic requests',
      });
      return;
    }

    if (event === 'list') {
      const requestId = typeof data.requestId === 'string' ? data.requestId.slice(0, 64) : undefined;
      sendDiag(participant, {
        op: 'ai_diag',
        kind: 'agents',
        zoneId,
        ...(requestId ? { requestId } : {}),
        agents: this.listAgentSummaries(participant.world),
      });
      return;
    }

    if (event === 'subscribe') {
      const entityId = typeof data.entityId === 'string' ? data.entityId.trim() : '';
      if (!entityId) {
        sendDiag(participant, {
          op: 'ai_diag',
          kind: 'status',
          ...(subscriptionId ? { subscriptionId } : {}),
          zoneId,
          status: 'unavailable',
          reason: 'Invalid entity identifier',
        });
        return;
      }
      const ai = participant.world.sim?.ai;
      if (!ai || !ai.getAgent(entityId)) {
        // Atomically release any prior subscription when selecting a missing/non-AI entity.
        this.removeSubscription(observerId);
        sendDiag(participant, {
          op: 'ai_diag',
          kind: 'status',
          ...(subscriptionId ? { subscriptionId } : {}),
          zoneId,
          status: 'entity_removed',
          reason: 'Entity is not an active AI agent in this zone',
        });
        return;
      }

      const previous = this.byObserver.get(observerId);
      const isReplacingSame = previous?.zoneId === zoneId && previous?.entityId === entityId;
      if (!isReplacingSame) {
        if (this.maxSubscriptionsPerObserver < 1) {
          this.removeSubscription(observerId);
          sendDiag(participant, {
            op: 'ai_diag',
            kind: 'status',
            ...(subscriptionId ? { subscriptionId } : {}),
            zoneId,
            status: 'limit_reached',
            reason: 'Diagnostic subscriptions are disabled',
          });
          return;
        }
        const projectedServerTotal = previous ? this.byObserver.size : this.byObserver.size + 1;
        if (projectedServerTotal > this.maxTotalSubscriptionsPerServer) {
          this.removeSubscription(observerId);
          sendDiag(participant, {
            op: 'ai_diag',
            kind: 'status',
            ...(subscriptionId ? { subscriptionId } : {}),
            zoneId,
            status: 'limit_reached',
            reason: 'Server diagnostic subscription limit reached',
          });
          return;
        }
        const currentZoneCount =
          this.getSubscriptionCount(zoneId) - (previous && previous.zoneId === zoneId ? 1 : 0);
        if (currentZoneCount + 1 > this.maxTotalSubscriptionsPerZone) {
          this.removeSubscription(observerId);
          sendDiag(participant, {
            op: 'ai_diag',
            kind: 'status',
            ...(subscriptionId ? { subscriptionId } : {}),
            zoneId,
            status: 'limit_reached',
            reason: 'Zone diagnostic subscription limit reached',
          });
          return;
        }
        const currentAgentCount = this.getObserverCountForAgent(zoneId, entityId);
        if (currentAgentCount + 1 > this.maxObserversPerAgent) {
          this.removeSubscription(observerId);
          sendDiag(participant, {
            op: 'ai_diag',
            kind: 'status',
            ...(subscriptionId ? { subscriptionId } : {}),
            zoneId,
            status: 'limit_reached',
            reason: 'Agent observer limit reached',
          });
          return;
        }
      }

      // Atomically swap subscription so the previous agent's observer ref is released.
      if (previous) {
        this.removeSubscription(observerId);
      }
      const nextSubId = subscriptionId || `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const added = ai.addDiagnosticObserver(entityId, observerId);
      if (!added) {
        sendDiag(participant, {
          op: 'ai_diag',
          kind: 'status',
          subscriptionId: nextSubId,
          zoneId,
          status: 'entity_removed',
          reason: 'Entity is no longer active',
        });
        return;
      }

      const sub: Subscription = {
        observerId,
        participant,
        zoneId,
        entityId,
        subscriptionId: nextSubId,
        sequence: 1,
      };
      this.byObserver.set(observerId, sub);

      sendDiag(participant, {
        op: 'ai_diag',
        kind: 'status',
        subscriptionId: nextSubId,
        zoneId,
        status: 'subscribed',
      });

      const initialDiag = ai.getDiagnostics(entityId) as AiAgentDiagnostics | undefined;
      if (initialDiag) {
        const procMetrics = this.computeProcessScheduler(worlds);
        const snapshot = this.buildSnapshot(zoneId, initialDiag, procMetrics, nextSubId, sub.sequence);
        sendDiag(participant, { op: 'ai_diag', kind: 'snapshot', snapshot });
      }
    }
  }

  publish(
    now: number,
    worlds: Map<string, World>,
    lastTickDurationMs?: number,
    force = false,
  ): number {
    if (this.byObserver.size === 0) return 0;
    if (!force && now - this.lastPublishAt < this.publishIntervalMs) return 0;
    this.lastPublishAt = now;

    // Group active subscriptions by (zoneId, entityId) so each inspected agent is captured ONCE.
    const groups = new Map<string, Subscription[]>();
    for (const sub of [...this.byObserver.values()]) {
      if (!canInspectHostedAi(sub.participant.grant.access)) {
        this.removeSubscription(sub.observerId, {
          status: {
            op: 'ai_diag',
            kind: 'status',
            subscriptionId: sub.subscriptionId,
            zoneId: sub.zoneId,
            status: 'denied',
            reason: 'Permission revoked',
          },
        });
        continue;
      }
      const key = `${sub.zoneId}\u0000${sub.entityId}`;
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(sub);
    }

    if (groups.size === 0) return 0;
    const processScheduler = this.computeProcessScheduler(worlds.values(), lastTickDurationMs);
    let sent = 0;

    for (const subs of groups.values()) {
      const { zoneId, entityId } = subs[0];
      const world = worlds.get(zoneId);
      const ai = world?.sim?.ai;
      if (!world || !ai) {
        for (const sub of subs) {
          this.removeSubscription(sub.observerId, {
            status: {
              op: 'ai_diag',
              kind: 'status',
              subscriptionId: sub.subscriptionId,
              zoneId,
              status: 'unavailable',
              reason: 'Zone unloaded',
            },
          });
        }
        continue;
      }
      if (!ai.getAgent(entityId)) {
        for (const sub of subs) {
          this.removeSubscription(sub.observerId, {
            status: {
              op: 'ai_diag',
              kind: 'status',
              subscriptionId: sub.subscriptionId,
              zoneId,
              status: 'entity_removed',
              reason: 'Entity removed or AI disabled',
            },
          });
        }
        continue;
      }

      const rawDiag = ai.getDiagnostics(entityId) as AiAgentDiagnostics | undefined;
      if (!rawDiag) continue;

      // Capture & bound once per unique (zoneId, entityId) regardless of observer count.
      const baseSnapshot = boundAiDiagnosticSnapshot(
        {
          schemaVersion: AI_DIAG_SCHEMA_VERSION,
          source: {
            kind: 'hosted',
            zoneId,
            ...(this.realmName ? { realmName: this.realmName } : {}),
            ...(this.serverNode ? { serverNode: this.serverNode } : {}),
          },
          capturedAt: now,
          sequence: 0,
          zoneId,
          agent: rawDiag,
          processScheduler,
        },
        this.maxSnapshotBytes,
      );

      for (const sub of subs) {
        if (!this.byObserver.has(sub.observerId)) continue;
        sub.sequence += 1;
        const snapshot: AiDiagnosticSnapshot = {
          ...baseSnapshot,
          sequence: sub.sequence,
          subscriptionId: sub.subscriptionId,
        };
        if (sendDiag(sub.participant, { op: 'ai_diag', kind: 'snapshot', snapshot })) {
          sent++;
        }
      }
    }

    return sent;
  }

  onParticipantAccessChanged(participant: Participant): void {
    const observerId = makeObserverId(participant);
    if (!canInspectHostedAi(participant.grant.access)) {
      this.removeSubscription(observerId, {
        status: {
          op: 'ai_diag',
          kind: 'status',
          subscriptionId: this.byObserver.get(observerId)?.subscriptionId,
          zoneId: participant.world.content.zone.id,
          status: 'denied',
          reason: 'Permission revoked',
        },
      });
    }
  }

  onParticipantZoneChange(participant: Participant): void {
    const observerId = makeObserverId(participant);
    const existing = this.byObserver.get(observerId);
    if (!existing) return;
    this.removeSubscription(observerId, {
      status: {
        op: 'ai_diag',
        kind: 'status',
        subscriptionId: existing.subscriptionId,
        zoneId: existing.zoneId,
        status: 'zone_changed',
        reason: 'Transferred to another zone',
      },
    });
  }

  onParticipantDisconnect(participant: Participant): void {
    const observerId = makeObserverId(participant);
    this.removeSubscription(observerId);
    this.rateBuckets.delete(observerId);
  }

  onZoneUnloaded(zoneId: string, world?: World): void {
    for (const [observerId, sub] of [...this.byObserver.entries()]) {
      if (sub.zoneId !== zoneId) continue;
      this.removeSubscription(observerId, {
        status: {
          op: 'ai_diag',
          kind: 'status',
          subscriptionId: sub.subscriptionId,
          zoneId,
          status: 'unavailable',
          reason: 'Zone unloaded or reloaded',
        },
      });
    }
    world?.sim?.ai.clearAllDiagnosticObservers();
  }

  dispose(worlds?: Iterable<World>): void {
    for (const sub of [...this.byObserver.values()]) {
      sub.participant.world.sim?.ai.removeDiagnosticObserver(sub.entityId, sub.observerId);
    }
    this.byObserver.clear();
    this.rateBuckets.clear();
    if (worlds) {
      for (const world of worlds) {
        world.sim?.ai.clearAllDiagnosticObservers();
      }
    }
  }
}
