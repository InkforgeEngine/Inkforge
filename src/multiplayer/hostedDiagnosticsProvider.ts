import type {
  AiDiagnosticAgentSummary,
  AiDiagnosticProvider,
  AiDiagnosticProviderState,
  AiDiagnosticProviderView,
  AiDiagnosticServerMessage,
  AiDiagnosticSnapshot,
  AiDiagnosticSource,
} from '../engine/ai/diagnosticsContract';

export interface HostedDiagnosticsTransport {
  readonly zoneId: string;
  readonly realmName?: string;
  readonly isReady: boolean;
  canInspectAi(): boolean;
  sendAiDiagnostic(
    event: 'list' | 'subscribe' | 'unsubscribe',
    data: Record<string, unknown>,
  ): void;
  onAiDiagnostic(
    fn: (msg: AiDiagnosticServerMessage) => void,
    onEvent?: (kind: 'zone_changed' | 'access_changed' | 'disconnected') => void,
  ): () => void;
}

let nextSubscriptionSerial = 1;

export class HostedAiDiagnosticProvider implements AiDiagnosticProvider {
  source: AiDiagnosticSource;
  private readonly transport: HostedDiagnosticsTransport;
  private listeners = new Set<(view: AiDiagnosticProviderView) => void>();
  private state: AiDiagnosticProviderState = 'idle';
  private statusMessage?: string;
  private agents: AiDiagnosticAgentSummary[] = [];
  private selectedId?: string;
  private snapshot?: AiDiagnosticSnapshot;
  private activeSubscriptionId?: string;
  private lastSequence = 0;
  private lastListRequestId?: string;
  private unsubscribeTransport?: () => void;
  private disposed = false;

  constructor(transport: HostedDiagnosticsTransport) {
    this.transport = transport;
    this.source = {
      kind: 'hosted',
      zoneId: transport.zoneId,
      ...(transport.realmName ? { realmName: transport.realmName } : {}),
    };

    this.unsubscribeTransport = transport.onAiDiagnostic(
      (msg) => this.handleMessage(msg),
      (evt) => this.handleTransportEvent(evt),
    );

    if (!transport.canInspectAi()) {
      this.state = 'denied';
      this.statusMessage = 'Missing developer.ai.inspect permission';
    } else if (!transport.isReady) {
      this.state = 'connecting';
      this.statusMessage = 'Connecting to hosted server...';
    } else {
      this.refreshAgents();
    }
  }

  get canInspect(): boolean {
    return this.transport.canInspectAi();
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

  refreshAgents(): void {
    if (this.disposed) return;
    if (!this.transport.canInspectAi()) {
      this.state = 'denied';
      this.statusMessage = 'Missing developer.ai.inspect permission';
      this.agents = [];
      this.snapshot = undefined;
      this.activeSubscriptionId = undefined;
      this.emit();
      return;
    }
    if (!this.transport.isReady) {
      this.state = 'disconnected';
      this.statusMessage = 'Not connected to hosted zone';
      this.emit();
      return;
    }
    const requestId = `list-${nextSubscriptionSerial++}`;
    this.lastListRequestId = requestId;
    this.transport.sendAiDiagnostic('list', { requestId });
  }

  selectAgent(entityId?: string): void {
    if (this.disposed) return;
    const prevSubId = this.activeSubscriptionId;
    if (!entityId) {
      this.selectedId = undefined;
      this.snapshot = undefined;
      this.activeSubscriptionId = undefined;
      this.lastSequence = 0;
      if (prevSubId && this.transport.isReady && this.transport.canInspectAi()) {
        this.transport.sendAiDiagnostic('unsubscribe', { subscriptionId: prevSubId });
      }
      if (this.transport.canInspectAi()) {
        this.state = 'idle';
        this.statusMessage = undefined;
      }
      this.emit();
      return;
    }

    if (entityId === this.selectedId && this.activeSubscriptionId && this.state === 'active') {
      return;
    }

    if (!this.transport.canInspectAi()) {
      this.selectedId = entityId;
      this.snapshot = undefined;
      this.activeSubscriptionId = undefined;
      this.state = 'denied';
      this.statusMessage = 'Missing developer.ai.inspect permission';
      this.emit();
      return;
    }

    if (!this.transport.isReady) {
      this.selectedId = entityId;
      this.snapshot = undefined;
      this.activeSubscriptionId = undefined;
      this.state = 'disconnected';
      this.statusMessage = 'Not connected to hosted zone';
      this.emit();
      return;
    }

    if (prevSubId) {
      this.transport.sendAiDiagnostic('unsubscribe', { subscriptionId: prevSubId });
    }
    const subscriptionId = `sub-${nextSubscriptionSerial++}`;
    this.selectedId = entityId;
    this.snapshot = undefined;
    this.activeSubscriptionId = subscriptionId;
    this.lastSequence = 0;
    this.state = 'connecting';
    this.statusMessage = 'Subscribing to authoritative server...';
    this.emit();
    this.transport.sendAiDiagnostic('subscribe', { entityId, subscriptionId });
  }

  private handleTransportEvent(evt: 'zone_changed' | 'access_changed' | 'disconnected'): void {
    if (this.disposed) return;
    if (evt === 'zone_changed') {
      this.source = {
        kind: 'hosted',
        zoneId: this.transport.zoneId,
        ...(this.transport.realmName ? { realmName: this.transport.realmName } : {}),
      };
      this.activeSubscriptionId = undefined;
      this.selectedId = undefined;
      this.snapshot = undefined;
      this.agents = [];
      this.lastSequence = 0;
      this.state = this.transport.canInspectAi() ? 'idle' : 'denied';
      this.statusMessage = 'Zone changed';
      this.emit();
      if (this.transport.canInspectAi() && this.transport.isReady) {
        this.refreshAgents();
      }
      return;
    }
    if (evt === 'access_changed') {
      if (!this.transport.canInspectAi()) {
        this.activeSubscriptionId = undefined;
        this.snapshot = undefined;
        this.agents = [];
        this.lastSequence = 0;
        this.state = 'denied';
        this.statusMessage = 'AI inspection permission revoked';
        this.emit();
      } else if (this.state === 'denied') {
        this.state = 'idle';
        this.statusMessage = undefined;
        this.emit();
        if (this.transport.isReady) this.refreshAgents();
      }
      return;
    }
    if (evt === 'disconnected') {
      this.activeSubscriptionId = undefined;
      this.snapshot = undefined;
      this.lastSequence = 0;
      this.state = 'disconnected';
      this.statusMessage = 'Disconnected from hosted server';
      this.emit();
    }
  }

  private handleMessage(msg: AiDiagnosticServerMessage): void {
    if (this.disposed) return;
    // Reject messages belonging to a previous zone.
    const msgZone = msg.kind === 'snapshot' ? msg.snapshot.zoneId : msg.zoneId;
    if (this.source.zoneId && msgZone && msgZone !== this.source.zoneId) return;

    if (msg.kind === 'agents') {
      if (this.lastListRequestId && msg.requestId && msg.requestId !== this.lastListRequestId) {
        return;
      }
      this.agents = msg.agents;
      if (this.state === 'idle' || this.state === 'connecting') {
        this.state = this.activeSubscriptionId ? 'connecting' : 'idle';
      }
      this.emit();
      return;
    }

    if (msg.kind === 'snapshot') {
      const snap = msg.snapshot;
      // Strict stale-snapshot rejection: must match active subscription and advance sequence.
      if (!this.activeSubscriptionId || snap.subscriptionId !== this.activeSubscriptionId) return;
      if (snap.zoneId !== this.source.zoneId) return;
      if (snap.sequence <= this.lastSequence) return;
      this.lastSequence = snap.sequence;
      this.snapshot = snap;
      if (snap.source.kind === 'hosted') this.source = snap.source;
      this.state = 'active';
      this.statusMessage = undefined;
      this.emit();
      return;
    }

    if (msg.kind === 'status') {
      // Ignore stale status messages for superseded subscriptions (except denial/zone_changed).
      if (
        msg.status !== 'zone_changed' &&
        msg.subscriptionId &&
        this.activeSubscriptionId &&
        msg.subscriptionId !== this.activeSubscriptionId
      ) {
        return;
      }
      switch (msg.status) {
        case 'subscribed':
          this.state = 'active';
          this.statusMessage = undefined;
          break;
        case 'unsubscribed':
          if (!msg.subscriptionId || msg.subscriptionId === this.activeSubscriptionId) {
            this.activeSubscriptionId = undefined;
            this.snapshot = undefined;
            this.state = 'idle';
            this.statusMessage = undefined;
          }
          break;
        case 'denied':
          this.activeSubscriptionId = undefined;
          this.snapshot = undefined;
          this.agents = [];
          this.lastSequence = 0;
          this.state = 'denied';
          this.statusMessage = msg.reason || 'Permission denied';
          break;
        case 'entity_removed':
          this.activeSubscriptionId = undefined;
          this.snapshot = undefined;
          this.state = 'unavailable';
          this.statusMessage = msg.reason || 'Entity removed or AI disabled';
          break;
        case 'zone_changed':
          this.activeSubscriptionId = undefined;
          this.snapshot = undefined;
          this.selectedId = undefined;
          this.state = 'idle';
          this.statusMessage = msg.reason || 'Zone changed';
          break;
        case 'limit_reached':
          this.activeSubscriptionId = undefined;
          this.snapshot = undefined;
          this.state = 'unavailable';
          this.statusMessage = msg.reason || 'Subscription limit reached';
          break;
        case 'rate_limited':
          if (msg.subscriptionId && msg.subscriptionId === this.activeSubscriptionId) {
            this.activeSubscriptionId = undefined;
            this.snapshot = undefined;
            this.state = 'error';
          }
          this.statusMessage = msg.reason || 'Rate limited';
          break;
        case 'unavailable':
          this.activeSubscriptionId = undefined;
          this.snapshot = undefined;
          this.state = 'unavailable';
          this.statusMessage = msg.reason || 'Diagnostics unavailable';
          break;
      }
      this.emit();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeSubscriptionId && this.transport.isReady && this.transport.canInspectAi()) {
      try {
        this.transport.sendAiDiagnostic('unsubscribe', {
          subscriptionId: this.activeSubscriptionId,
        });
      } catch {
        // Ignore send failures during teardown.
      }
    }
    this.activeSubscriptionId = undefined;
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = undefined;
    this.listeners.clear();
  }
}
