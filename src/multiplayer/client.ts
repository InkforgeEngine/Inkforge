import type { Verb, Sheet } from '../engine/gameplay/catalog';
import type { ModelRepresentation } from '../engine/representation';
import {
  can,
  canInspectHostedAi,
  type Access,
  type AccessRequest,
} from '../../Server/packages/shared/permissions';
import {
  AI_DIAG_CHANNEL,
  type AiDiagnosticServerMessage,
} from '../engine/ai/diagnosticsContract';
import { channel as encodeChannel, Network, UI_CHANNEL } from '../../Server/packages/shared/network';
import type { UiActionRequest } from '../ui/declarative/contracts';
import type { MaintenanceRequest, WorldSummary } from '../../Server/packages/shared/authoring';
import {
  Reader,
  Writer,
  Op,
  check,
  version,
  step,
  movement,
  readPlayer,
  writeCharacter,
  socketURL,
  type CharacterIntent,
  type Input,
  type Avatar,
  type Control,
  type Welcome,
  type Capabilities,
  type Route,
  type WorldStatus,
} from '../../Server/packages/shared/protocol';
import { readAnim, readNode, type AnimPacketData } from '../../Server/packages/shared/entity';
import { engineContentMismatch } from '../resources/engineContent';
import type { DownloadCache } from '../resources/cache';
import type { Session } from '../engine/session';
import type { Simulation } from '../engine/simulation';
import { advance } from '../engine/movement';
import { Presentation } from './presentation';
import { GameplayTraffic } from './traffic';
import type { Point } from '../engine/terrain';
import { DEFAULT_CLIENT_SETTINGS } from '../settingManager';

export type NetworkTimeouts = {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  downloadTimeoutMs?: number;
};

export type Gateway = { name: string; url: string };
export async function account(
  url: string,
  path: 'login' | 'register',
  name: string,
  password: string,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
) {
  const res = await fetch(new URL('/' + path, url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data as { session: string; account: string; expiresAt?: number } & Partial<Access>;
}
export async function gatewayAccess(
  url: string,
  session: string,
  request?: AccessRequest,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
) {
  const res = await fetch(new URL(request ? '/access' : '/me', url), {
    method: request ? 'POST' : 'GET',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + session, 'Content-Type': 'application/json' },
    body: request ? JSON.stringify(request) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
export async function enter(
  url: string,
  session: string,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
) {
  const res = await fetch(new URL('/enter', url), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + session },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data as Route;
}
export class MaintenanceError extends Error {
  constructor(
    message: string,
    readonly diagnostics: string[] = [],
  ) {
    super(message);
  }
}
export async function listWorlds(
  url: string,
  session: string,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
) {
  const res = await fetch(new URL('/worlds', url), {
    headers: { Authorization: 'Bearer ' + session },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || 'Could not list worlds');
  return data as { realm: string; worlds: WorldSummary[] };
}
export async function requestAuthorRoute(
  url: string,
  session: string,
  zoneId: string,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
) {
  const res = await fetch(new URL(`/worlds/${encodeURIComponent(zoneId)}/author`, url), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + session },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || 'Cannot open world for authoring');
  return data as Route;
}
export async function worldMaintenance(
  url: string,
  session: string,
  zoneId: string,
  body: MaintenanceRequest,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
) {
  const res = await fetch(new URL(`/worlds/${encodeURIComponent(zoneId)}/maintenance`, url), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + session, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new MaintenanceError(data.error || 'Maintenance operation failed', data.diagnostics ?? []);
  }
  return data as WorldSummary;
}
/** Gateway identity survives a maintenance eviction. Gameplay and authoring have separate sockets. */
export class RealmSession {
  zone?: string;
  capabilities: Capabilities;
  readonly token: string;
  readonly account: string;
  readonly expiresAt?: number;
  constructor(
    readonly gateway: Gateway,
    auth: Awaited<ReturnType<typeof account>>,
    readonly timeout: number,
  ) {
    this.token = auth.session;
    this.account = auth.account;
    this.expiresAt = auth.expiresAt;
    this.capabilities = { roles: auth.roles ?? [], effective: auth.effective ?? { permissions: {} } };
  }
  can(key: string) {
    return can(this.capabilities, key);
  }
  manage(request: AccessRequest) {
    return gatewayAccess(this.gateway.url, this.token, request, this.timeout);
  }
  worlds() {
    return listWorlds(this.gateway.url, this.token, this.timeout);
  }
}
export class Multiplayer {
  private ws?: WebSocket;
  private sim?: Simulation;
  private net?: Network;
  private pending: Input[] = [];
  private elapsed = 0;
  private seq = 0;
  private epoch = 0;
  /** A relocation also invalidates physical keys and pointer capture in the viewport. */
  get movementEpoch() {
    return this.epoch;
  }
  private direction?: { x: number; z: number };
  private lastAck = 0;
  private lastTick = -1;
  private lastDirection?: Input;
  private blockedDirection?: Input;
  private coveredThrough = 0;
  private pingAt = -Infinity;
  private pings = new Map<number, number>();
  private nonce = 0;
  private correctionMeters = 0;
  private traffic = new GameplayTraffic();
  private authoritativeMoving = false;
  readonly presentation = new Presentation();
  localSpeed = 0;
  localYaw?: number;
  get renderPlayer() {
    return this.sim && this.presentation.local(this.sim.player, this.elapsed / step);
  }
  get networkDiagnostics() {
    const mode: 'idle' | 'direction' | 'click' = this.direction ? 'direction' : this.sim?.goal ? 'click' : 'idle';
    return {
      ...this.traffic.snapshot(),
      ...this.presentation.diagnostics,
      mode,
      remotePlayers: this.others.size,
      authoritativeMoving: this.authoritativeMoving,
      queuedBytes: this.ws?.bufferedAmount ?? 0,
      pendingInputs: this.pending.length,
      sequence: this.seq,
      acknowledged: this.lastAck,
      correctionMeters: this.correctionMeters,
      predictedSpeed: this.localSpeed,
    };
  }
  private self = 0;
  private timeout?: ReturnType<typeof setTimeout>;
  private buffered: Uint8Array<ArrayBuffer>[] = [];
  sheet?: Sheet;
  character(verb: Verb = 'view', id = '', uid = '', intent?: CharacterIntent) {
    if (this.ready) this.send(writeCharacter(verb, id, uid, intent));
  }
  chooseDialogue(choiceId: string) {
    if (this.ready) this.send(encodeChannel('ink:dialogue', 'choose', { choiceId }));
  }
  closeDialogue() {
    if (this.ready) this.send(encodeChannel('ink:dialogue', 'close', {}));
  }
  requestJournalSync() {
    if (this.ready) this.send(encodeChannel('ink:journal', 'sync', {}));
  }
  requestRespawn() {
    if (this.ready) this.send(encodeChannel('ink:vitals', 'request_respawn', {}));
  }
  private ready = false;

  private generation = 0;
  readonly others = new Map<number, Avatar>();
  readonly appearances = new Map<number, ModelRepresentation | null>();
  playerAppearance: ModelRepresentation | null = null;
  private appearanceScopes = new Map<number, { release(): void }>();
  private appearanceSerials = new Map<number, number>();
  private nextAppearanceSerial = 0;
  private localAppearanceVersion = 0;
  private entityVisuals = new Map<string, { token: string; serial: number }>();
  private entityAppearanceTokens = new Map<
    string,
    {
      count: number;
      scope?: { representation: ModelRepresentation; release(): void };
      pending?: Promise<{ representation: ModelRepresentation; release(): void }>;
    }
  >();
  private entityAppearanceSerial = 0;
  readonly entityAnimations = new Map<string, AnimPacketData>();
  readonly entityAnimationTimestamps = new Map<string, number>();
  private animationListeners = new Set<
    (entityId: string, state: AnimPacketData | undefined) => void
  >();

  onEntityAnimation(fn: (entityId: string, state: AnimPacketData | undefined) => void): () => void {
    this.animationListeners.add(fn);
    return () => this.animationListeners.delete(fn);
  }

  private emitEntityAnimation(entityId: string, state: AnimPacketData | undefined): void {
    for (const fn of this.animationListeners) fn(entityId, state);
  }
  exits: string[] = [];
  notice?: {
    message: string;
    kind: 'maintenance' | 'info';
    state?: WorldStatus;
    remainingSeconds?: number;
    at: number;
  };
  capabilities: Capabilities = { roles: [], effective: { permissions: {} } };
  private diagListeners = new Set<
    (
      msg: AiDiagnosticServerMessage,
    ) => void
  >();
  private diagEventListeners = new Set<
    (kind: 'zone_changed' | 'access_changed' | 'disconnected') => void
  >();
  zoneId = '';
  get realmName(): string | undefined {
    return this.gateway.name;
  }
  get isReady(): boolean {
    return this.ready;
  }
  can(key: string) {
    return can(this.capabilities, key);
  }
  canInspectAi() {
    return canInspectHostedAi(this.capabilities);
  }
  onAiDiagnostic(
    fn: (msg: AiDiagnosticServerMessage) => void,
    onEvent?: (kind: 'zone_changed' | 'access_changed' | 'disconnected') => void,
  ): () => void {
    this.diagListeners.add(fn);
    if (onEvent) this.diagEventListeners.add(onEvent);
    return () => {
      this.diagListeners.delete(fn);
      if (onEvent) this.diagEventListeners.delete(onEvent);
    };
  }
  sendAiDiagnostic(
    event: 'list' | 'subscribe' | 'unsubscribe',
    data: Record<string, unknown>,
  ) {
    if (!this.ready || !this.canInspectAi() || !this.ws || this.ws.readyState !== 1) return;
    if (this.ws.bufferedAmount >= 262144) return;
    this.send(encodeChannel(AI_DIAG_CHANNEL, event, data));
  }
  private emitDiagEvent(kind: 'zone_changed' | 'access_changed' | 'disconnected') {
    for (const listener of this.diagEventListeners) listener(kind);
  }
  manage(request: AccessRequest) {
    check(this.token, 'Sign in again to manage access');
    return gatewayAccess(this.gateway.url, this.token, request, this.timeouts.requestTimeoutMs);
  }
  private timeouts: Required<NetworkTimeouts>;
  constructor(
    private session: Session,
    private gateway: Gateway,
    private cache?: DownloadCache,
    private token?: string,
    timeouts: NetworkTimeouts = {},
  ) {
    this.timeouts = {
      connectTimeoutMs: timeouts.connectTimeoutMs ?? DEFAULT_CLIENT_SETTINGS.online.connectTimeoutMs,
      requestTimeoutMs: timeouts.requestTimeoutMs ?? DEFAULT_CLIENT_SETTINGS.online.requestTimeoutMs,
      downloadTimeoutMs: timeouts.downloadTimeoutMs ?? DEFAULT_CLIENT_SETTINGS.online.downloadTimeoutMs,
    };
  }
  connect(route: Route) {
    this.generation++;
    this.wait();
    const old = this.ws;
    const ws = (this.ws = new WebSocket(socketURL(route.endpoint, '/play')));
    old?.close();
    ws.binaryType = 'arraybuffer';
    const engineContent = this.session.resources.catalog('engine:content');
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          version,
          ticket: route.ticket,
          ...(engineContent
            ? { engineContent: { id: engineContent.id, revision: engineContent.revision } }
            : {}),
        }),
      );
    ws.onclose = (event) => {
      if (ws !== this.ws) return;
      const maintenance = event.code === 1001 && this.notice?.state === 'maintenance';
      this.session.leave(
        maintenance ? this.notice!.message : event.reason || 'Disconnected',
        maintenance,
      );
    };
    ws.onmessage = ({ data }) => {
      if (ws !== this.ws) return;
      try {
        this.traffic.record('in', data);
        if (typeof data === 'string') {
          const c: Control = JSON.parse(data);
          if (c.op === 'redirect') this.connect(c.route);
          else if (c.op === 'character') {
            this.sheet = c.sheet;
            if (c.sheet.vitals) {
              this.session.setActorVitals(c.sheet.actor, c.sheet.vitals);
            }
            this.session.notify();
          } else if (c.op === 'vitals') {
            this.session.handleVitalsEvent(c.event);
          } else if (c.op === 'feedback') {
            this.session.handleFeedbackEvent(c.event);
          } else if (c.op === 'audio') {
            this.session.handleAudioEvent(c.event);
          } else if (c.op === 'dialogue') {
            this.session.setDialogueView(c.view);
          } else if (c.op === 'journal') {
            this.session.setJournalView(c.view);
          } else if (c.op === 'hud') {
            this.session.setHudConfig(c.config);
          } else if (c.op === 'ui') {
            this.session.handleUiControl(c.message);
          } else if (c.op === 'chat') {
            this.session.handleChatMessage(c.message);
          } else if (c.op === 'playerAppearance') {
            void this.updatePeerAppearance(c.playerId, c.appearance);
          } else if (c.op === 'ai_diag') {
            for (const listener of this.diagListeners) listener(c);
          } else if (c.op === 'zone')
            void this.load(ws, c).catch((e) => {
              if (ws === this.ws) this.session.leave(String(e));
            });
          else if (c.op === 'access') {
            this.capabilities = c.capabilities;
            if (!this.can('server.move')) this.cancelMovement();
            if (this.session.realm) this.session.realm.capabilities = c.capabilities;
            this.emitDiagEvent('access_changed');
            this.session.notify();
          } else if (c.op === 'notice') {
            this.notice = {
              message: c.message,
              kind: c.kind,
              state: c.state,
              remainingSeconds: c.remainingSeconds,
              at: Date.now(),
            };
            this.session.log(c.message);
            this.session.toast(c.message);
          } else throw Error(c.reason);
        } else this.packet(new Reader(new Uint8Array(data)));
      } catch (e) {
        this.session.leave(String(e));
      }
    };
  }
  private releaseAllAppearances() {
    for (const scope of this.appearanceScopes.values()) scope.release();
    this.appearanceScopes.clear();
    this.appearanceSerials.clear();
  }

  private releasePeerAppearance(playerId: number) {
    this.appearanceSerials.delete(playerId);
    this.appearanceScopes.get(playerId)?.release();
    this.appearanceScopes.delete(playerId);
  }

  private retainEntityAppearance(token: string) {
    let entry = this.entityAppearanceTokens.get(token);
    if (!entry) {
      entry = { count: 0 };
      this.entityAppearanceTokens.set(token, entry);
    }
    entry.count++;
    if (entry.scope) return Promise.resolve(entry.scope);
    const current = entry;
    if (!entry.pending) {
      current.pending = this.session.openGatewayAppearance(token).then(
        (scope) => {
          if (this.entityAppearanceTokens.get(token) !== current) {
            scope.release();
            throw Error('Entity appearance scope was closed');
          }
          const retained = { representation: scope.representation, release: () => scope.release() };
          current.scope = retained;
          return retained;
        },
        (error) => {
          current.pending = undefined;
          if (current.count <= 0 && this.entityAppearanceTokens.get(token) === current) {
            this.entityAppearanceTokens.delete(token);
          }
          throw error;
        },
      );
    }
    return current.pending!;
  }

  private releaseEntityAppearanceToken(token: string) {
    const entry = this.entityAppearanceTokens.get(token);
    if (!entry) return;
    entry.count--;
    if (entry.count > 0) return;
    this.entityAppearanceTokens.delete(token);
    if (entry.scope) {
      entry.scope.release();
    } else if (entry.pending) {
      void entry.pending.then(
        (scope) => scope.release(),
        () => undefined,
      );
    }
  }

  private setEntityRepresentation(entityId: string, value: ModelRepresentation | null) {
    const entity = this.sim?.scene.nodes.get(entityId);
    if (!entity) return;
    entity.representation = value;
    this.sim!.scene.refresh(entityId);
  }

  private clearEntityVisual(entityId: string) {
    const previous = this.entityVisuals.get(entityId);
    if (previous) {
      this.entityVisuals.delete(entityId);
      this.releaseEntityAppearanceToken(previous.token);
    }
    this.setEntityRepresentation(entityId, null);
  }

  private resetEntityVisual(entityId: string) {
    const previous = this.entityVisuals.get(entityId);
    if (previous) {
      this.entityVisuals.delete(entityId);
      this.releaseEntityAppearanceToken(previous.token);
    }
    const entity = this.sim?.scene.nodes.get(entityId);
    if (!entity) return;
    delete entity.representation;
    this.sim!.scene.refresh(entityId);
  }

  private applyEntityVisual(entityId: string, token: string) {
    const previous = this.entityVisuals.get(entityId);
    if (previous?.token === token) {
      // The transform patch was already assigned; refresh derives world matrices
      // and spatial position even when the visual definition is unchanged.
      this.sim?.scene.refresh(entityId);
      return;
    }
    if (previous) this.releaseEntityAppearanceToken(previous.token);
    const record = { token, serial: ++this.entityAppearanceSerial };
    this.entityVisuals.set(entityId, record);
    const generation = this.generation;
    this.setEntityRepresentation(entityId, null);
    void this.retainEntityAppearance(token).then(
      (scope) => {
        if (this.generation !== generation || this.entityVisuals.get(entityId) !== record) {
          this.releaseEntityAppearanceToken(token);
          return;
        }
        const entity = this.sim?.scene.nodes.get(entityId);
        if (!entity) {
          this.entityVisuals.delete(entityId);
          this.releaseEntityAppearanceToken(token);
          return;
        }
        entity.representation = structuredClone(scope.representation);
        this.sim!.scene.refresh(entityId);
      },
      (error) => {
        if (this.entityVisuals.get(entityId) !== record) {
          this.releaseEntityAppearanceToken(token);
          return;
        }
        this.entityVisuals.delete(entityId);
        this.releaseEntityAppearanceToken(token);
        this.session.log(`entity appearance unavailable: ${(error as Error).message}`);
        this.session.notify();
      },
    );
  }

  private clearEntityAppearances() {
    for (const record of this.entityVisuals.values()) {
      this.releaseEntityAppearanceToken(record.token);
    }
    this.entityVisuals.clear();
    for (const scope of this.entityAppearanceTokens.values()) {
      scope.count = 0;
      if (scope.scope) scope.scope.release();
      else if (scope.pending) {
        void scope.pending.then((resolved) => resolved.release(), () => undefined);
      }
    }
    this.entityAppearanceTokens.clear();
  }

  private async updatePeerAppearance(playerId: number, appearance: string | null) {
    if (playerId === this.self) this.localAppearanceVersion++;
    this.releasePeerAppearance(playerId);
    const display = (value: ModelRepresentation | null) => {
      if (playerId === this.self) this.session.playerAppearance = this.playerAppearance = value;
      else this.appearances.set(playerId, value);
      this.session.notify();
    };
    display(null);
    if (!appearance) return;
    const serial = ++this.nextAppearanceSerial;
    this.appearanceSerials.set(playerId, serial);
    const generation = this.generation;
    try {
      const scope = await this.session.openGatewayAppearance(appearance);
      if (this.appearanceSerials.get(playerId) !== serial || generation !== this.generation) {
        scope.release();
        return;
      }
      this.appearanceScopes.set(playerId, scope);
      display(scope.representation);
    } catch (error) {
      if (this.appearanceSerials.get(playerId) !== serial || generation !== this.generation) {
        return;
      }
      this.session.log(`player appearance unavailable: ${(error as Error).message}`);
      this.session.notify();
    }
  }

  private resetMovement() {
    this.traffic = new GameplayTraffic();
    this.authoritativeMoving = false;
    this.presentation.reset();
    this.pending = [];
    this.direction = this.lastDirection = this.blockedDirection = undefined;
    this.localYaw = undefined;
    this.lastTick = -1;
    this.pingAt = -Infinity;
    this.pings.clear();
    this.seq = this.elapsed = this.epoch = this.lastAck = this.coveredThrough = 0;
    this.localSpeed = this.correctionMeters = 0;
  }
  private wait() {
    this.resetMovement();
    this.releaseAllAppearances();
    this.clearEntityAppearances();
    this.entityAnimations.clear();
    this.entityAnimationTimestamps.clear();
    this.notice = undefined;
    this.sheet = undefined;
    this.ready = false;
    this.buffered = [];
    this.others.clear();
    this.appearances.clear();
    this.playerAppearance = null;
    this.session.playerAppearance = null;
    this.session.loading = true;
    this.session.notify();
    clearTimeout(this.timeout);
    this.timeout = setTimeout(
      () => this.session.leave('Connection timed out'),
      this.timeouts.connectTimeoutMs,
    );
  }
  private async load(ws: WebSocket, w: Welcome) {
    check(w.version === version);
    const localEngineContent = this.session.resources.catalog('engine:content');
    const mismatch = engineContentMismatch(
      localEngineContent
        ? { id: localEngineContent.id, revision: localEngineContent.revision }
        : undefined,
      w.engineContent,
    );
    if (mismatch) throw Error(mismatch);
    this.notice = undefined;
    this.capabilities = w.capabilities;
    const prevZone = this.zoneId;
    this.zoneId = w.zone;
    if (this.session.realm) {
      this.session.realm.capabilities = w.capabilities;
      this.session.realm.zone = w.zone;
    }
    if (prevZone && prevZone !== w.zone) this.emitDiagEvent('zone_changed');
    this.wait();
    const generation = ++this.generation;
    this.playerAppearance = null;
    this.session.playerAppearance = null;
    this.self = w.player;
    await this.updatePeerAppearance(w.player, w.playerAppearance);
    if (ws !== this.ws || generation !== this.generation) return;
    const opened = await this.session.openGatewayEnvironment(w.environment);
    if (ws !== this.ws || generation !== this.generation) {
      this.session.gatewayContent?.closeEnvironment(w.environment.worldId, w.environment.revision);
      return;
    }
    const zone = opened.zone;
    this.exits = w.exits;
    const net = (this.net = new Network('client', zone.entities, (packet) => {
      if (this.net !== net) return;
      if (this.ready) this.send(packet);
      else {
        check(this.buffered.length < 64);
        this.buffered.push(packet);
      }
    }));
    this.sim = this.session.join(zone, w.spawn, net, (id, action) => {
      if (this.ready && net.ids.has(id)) {
        this.send(
          new Writer(Op.Use)
            .u32(net.ids.get(id)!)
            .str(action ?? '', 64)
            .finish(),
        );
      }
    });
    this.session.activateGatewayEnvironment(w.environment);
    this.session.playerAppearance = this.playerAppearance;
    this.send(new Writer(Op.Ready).finish());
  }
  private send(data: Uint8Array<ArrayBuffer>, allowInteractChannel = false) {
    if (
      (data[1] === Op.Channel &&
        !this.can('server.channels') &&
        !(allowInteractChannel && this.can('server.interact'))) ||
      ((data[1] === Op.Use || data[1] === Op.Call) && !this.can('server.interact'))
    )
      return;
    if (this.ws?.readyState === 1 && this.ws.bufferedAmount < 262144) {
      this.ws.send(data);
      this.traffic.record('out', data);
    } else this.session.leave('Connection stalled');
  }
  sendUiAction(req: UiActionRequest) {
    if (!this.ready) return;
    this.send(encodeChannel(UI_CHANNEL, 'action', req), true);
  }
  sendUiClose(instanceId: string, generation: number) {
    if (!this.ready) return;
    this.send(encodeChannel(UI_CHANNEL, 'close', { instanceId, generation }), true);
  }
  private packet(r: Reader) {
    const sim = this.sim!,
      net = this.net!;
    switch (r.op) {
      case Op.Pong: {
        const nonce = r.u32(),
          tick = r.u32();
        r.end();
        const sent = this.pings.get(nonce);
        if (sent !== undefined) {
          this.pings.delete(nonce);
          this.presentation.pong(performance.now() - sent, tick);
        }
        break;
      }
      case Op.Sync:
        r.end();
        clearTimeout(this.timeout);
        this.ready = true;
        for (const packet of this.buffered) this.send(packet);
        this.buffered = [];
        this.session.loading = false;
        this.character('view');
        this.session.notify();
        break;
      case Op.Node: {
        const { index, id, patch, appearanceId, appearanceReset, tick, actor } = readNode(r);
        const entityId = id ?? net.keys.get(index);
        if (entityId) {
          const key = 'n:' + entityId;
          // Cached join packets may be many ticks old. Start live histories only after Sync.
          if (this.ready && patch.enabled && actor) {
            const t = patch.transform;
            this.presentation.push(
              key,
              tick,
              { x: t.x, y: t.y, z: t.z, yaw: (t.yaw * Math.PI) / 180 },
              !!id,
            );
          } else this.presentation.remove(key);
        }
        if (id) {
          net.bind(id, index);
          sim.replicate(
            [
              {
                id,
                ...patch,
                scripts: [],
                wires: [],
                ...(typeof appearanceId === 'string' || appearanceId === null
                  ? { representation: null }
                  : {}),
              },
            ],
            [],
          );
          if (typeof appearanceId === 'string') this.applyEntityVisual(id, appearanceId);
          else if (appearanceId === null) this.clearEntityVisual(id);
          else if (appearanceReset) this.resetEntityVisual(id);
        } else {
          const key = net.keys.get(index)!;
          const node = sim.scene.nodes.get(key);
          if (!node) break;
          Object.assign(node, patch);
          if (appearanceReset) this.resetEntityVisual(key);
          else if (appearanceId === null) this.clearEntityVisual(key);
          else if (typeof appearanceId === 'string') this.applyEntityVisual(key, appearanceId);
          else sim.scene.refresh(key);
        }
        break;
      }
      case Op.Destroy: {
        const key = net.keys.get(r.u32());
        r.end();
        if (key) {
          this.presentation.remove('n:' + key);
          this.clearEntityVisual(key);
          this.entityAnimations.delete(key);
          this.entityAnimationTimestamps.delete(key);
          this.emitEntityAnimation(key, undefined);
          sim.replicate([], [key]);
        }
        break;
      }
      case Op.Anim: {
        const anim = readAnim(r);
        const key = net.keys.get(anim.index);
        if (!key) break;
        const prev = this.entityAnimations.get(key);
        if (prev && anim.revision < prev.revision) break;
        if (!anim.active) {
          this.entityAnimations.delete(key);
          this.entityAnimationTimestamps.delete(key);
          this.emitEntityAnimation(key, undefined);
        } else {
          this.entityAnimations.set(key, anim);
          this.entityAnimationTimestamps.set(key, performance.now());
          this.emitEntityAnimation(key, anim);
        }
        break;
      }
      case Op.Player: {
        const a = readPlayer(r);
        if (a.id === this.self) this.reconcile(a);
        else {
          const prior = this.others.get(a.id);
          if (prior && prior.tick > a.tick) break;
          this.presentation.push('p:' + a.id, a.tick, a, prior?.epoch !== a.epoch);
          this.others.set(a.id, a);
        }
        break;
      }
      case Op.Leave: {
        const id = r.u32();
        r.end();
        this.others.delete(id);
        this.presentation.remove('p:' + id);
        this.releasePeerAppearance(id);
        this.appearances.delete(id);
        break;
      }
      default:
        net.receive(r, 'server', () => true);
    }
  }
  sendChat(text: string) {
    if (!this.ready) return;
    this.send(new Writer(Op.Chat).str(text.slice(0, 512), 512).finish());
  }
  private reconcile(a: Avatar) {
    const s = this.sim!,
      tick = a.tick,
      reset = this.epoch !== a.epoch;
    if (tick < this.lastTick || a.ack < this.lastAck) return;
    this.authoritativeMoving = a.moving;
    this.presentation.observe(tick);
    if (reset) {
      this.epoch = a.epoch;
      this.direction = this.lastDirection = s.goal = undefined;
      this.localSpeed = this.elapsed = 0;
      this.pending = [];
    }
    if (reset || (this.lastTick < 0 && this.localYaw === undefined)) this.localYaw = a.yaw;
    while (this.pending.length && this.pending[0].seq <= a.ack) {
      const consumed = this.pending.shift()!;
      this.lastDirection = consumed.kind === 'direction' ? consumed : undefined;
    }
    // A server-only obstacle can disagree with the predicted scene. Continue
    // sending renewals, but suppress the blocked gait until motion resumes.
    this.blockedDirection = a.moving ? undefined : this.lastDirection;
    // A held server tick can already represent one identical renewal still in flight.
    // Keep it pending until acknowledged, but don't integrate that distance twice.
    if (a.moving && tick > this.lastTick && a.ack === this.lastAck && this.lastDirection) {
      const next = this.pending.find((i) => i.seq > this.coveredThrough);
      if (
        next?.kind === 'direction' &&
        next.x === this.lastDirection.x &&
        next.z === this.lastDirection.z
      )
        this.coveredThrough = next.seq;
    }
    this.lastTick = tick;
    this.lastAck = a.ack;
    const before = s.player;
    s.player = this.pending.reduce(
      (p: Point, i) => (i.seq <= this.coveredThrough ? p : this.predict(p, i)),
      { x: a.x, y: a.y, z: a.z },
    );
    this.correctionMeters = Math.hypot(
      before.x - s.player.x,
      before.y - s.player.y,
      before.z - s.player.z,
    );
    this.presentation.reconcile(before, s.player, reset);
  }
  private predict(p: Point, i: Input) {
    if (!this.can('server.move')) return p;
    const s = this.sim!;
    return advance(s.zone, s.scene, p, i.x * s.speed * step, i.z * s.speed * step);
  }
  setDirection(x: number, z: number) {
    const length = Math.hypot(x, z);
    if (!length || !Number.isFinite(length)) {
      if (this.direction) this.cancelMovement();
      return;
    }
    if (!this.ready || !this.sim || !this.can('server.move')) return;
    this.sim.goal = undefined;
    this.direction = { x: x / length, z: z / length };
  }
  cancelMovement() {
    if (this.sim) this.sim.goal = undefined;
    this.direction = undefined;
    this.localSpeed = 0;
    const last = this.pending.at(-1);
    if (!this.ready || last?.kind === 'stop' || (!last && !this.lastDirection)) return;
    this.submit('stop', 0, 0);
  }
  private submit(kind: Input['kind'], x: number, z: number) {
    const input = { seq: ++this.seq, x, z, kind, epoch: this.epoch };
    this.pending.push(input);
    this.send(movement(input));
    return input;
  }
  update(dt: number) {
    if (!this.ready || !this.sim) return;
    this.presentation.advance(dt);
    const now = performance.now();
    if (now - this.pingAt >= 1000) {
      this.pingAt = now;
      this.pings.set(++this.nonce, now);
      this.pings.delete(this.nonce - 8);
      this.send(new Writer(Op.Ping).u32(this.nonce).finish());
    }
    const s = this.sim;
    if (!this.can('server.move')) this.cancelMovement();
    this.elapsed += Math.min(0.15, dt);
    while (this.elapsed + 1e-9 >= step) {
      this.elapsed = Math.max(0, this.elapsed - step);
      const before = s.player;
      let input: Input | undefined;
      // Keep one additional slot for a release even when prediction is saturated.
      if (this.pending.length < 16) {
        if (this.direction) input = this.submit('direction', this.direction.x, this.direction.z);
        else if (s.goal) {
          const dx = s.goal.x - before.x,
            dz = s.goal.z - before.z,
            dist = Math.hypot(dx, dz);
          if (dist < 0.001) s.goal = undefined;
          else {
            const scale = Math.max(dist, s.speed * step);
            input = this.submit('step', dx / scale, dz / scale);
          }
        }
      }
      const after = input ? this.predict(before, input) : before;
      if (input?.kind === 'step' && after === before) s.goal = undefined;
      this.localSpeed = Math.hypot(after.x - before.x, after.z - before.z) / step;
      if (
        input?.kind === 'direction' &&
        this.blockedDirection?.x === input.x &&
        this.blockedDirection.z === input.z
      )
        this.localSpeed = 0;
      if (this.localSpeed) this.localYaw = Math.atan2(before.x - after.x, before.z - after.z);
      this.presentation.predicted(before, after);
      s.player = after;
    }
  }
  travel(key: string) {
    if (
      this.ready &&
      this.can('server.travel') &&
      (this.exits.includes(key) || /^pd_[a-f0-9-]{36}$/.test(key))
    ) {
      this.cancelMovement();
      this.send(new Writer(Op.Travel).str(key, 64).finish());
    }
  }
  dispose() {
    this.resetMovement();
    clearTimeout(this.timeout);
    this.generation++;
    this.releaseAllAppearances();
    this.clearEntityAppearances();
    this.entityAnimations.clear();
    this.entityAnimationTimestamps.clear();
    this.animationListeners.clear();
    this.ready = false;
    this.token = undefined;
    this.emitDiagEvent('disconnected');
    this.diagListeners.clear();
    this.diagEventListeners.clear();
    const socket = this.ws;
    this.ws = undefined;
    socket?.close();
    this.others.clear();
    this.appearances.clear();
    this.playerAppearance = null;
    this.session.playerAppearance = null;
    this.net = undefined;
  }
}
