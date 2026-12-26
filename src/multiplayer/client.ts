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
import { channel as encodeChannel, Network } from '../../Server/packages/shared/network';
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
import { readNode } from '../../Server/packages/shared/entity';
import { discover, checkExternalNamespaces, sha256 } from '../resources/catalog';
import { foundation } from '../resources/foundation';
import { engineContentMismatch } from '../resources/engineContent';
import { Resources } from '../resources/resolver';
import { loadPublishedZone, zoneId } from '../resources/project';
import type { DownloadCache } from '../resources/cache';
import type { Session } from '../engine/session';
import type { Simulation } from '../engine/simulation';
import { advance } from '../engine/movement';
import type { Point } from '../engine/terrain';
import { DEFAULT_CLIENT_SETTINGS } from '../settingManager';
import { playerRepresentationForZone } from '../engine/gameplay/appearance';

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
export async function downloadZone(
  endpoint: string,
  w: Welcome,
  cache?: DownloadCache,
  bundled?: Resources,
  timeoutMs = DEFAULT_CLIENT_SETTINGS.online.downloadTimeoutMs,
) {
  const registry = new Resources();
  registry.mount(await foundation());
  const engineContent = bundled?.collection('engine:content');
  if (!engineContent) {
    throw Error(
      'Bundled engine content is unavailable; reinstall or rebuild Inkforge before joining a realm',
    );
  }
  registry.mount(engineContent);
  async function get(path: string, id: string, revision: string) {
    const url = new URL('/' + path, endpoint);
    url.searchParams.set('id', id);
    url.searchParams.set('revision', revision);
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + w.access },
      signal: AbortSignal.timeout(timeoutMs),
    });
    check(response.ok, 'Content unavailable');
    return response;
  }
  for (const ref of w.catalogs) {
    const collection = await discover(
      {
        catalog: async (r) => (await get('catalog', r.id, r.revision)).json(),
        download: async (r) => {
          if (bundled) {
            const key = r.id === w.root.id ? zoneId(w.zone) : r.id;
            const entry = bundled
              .list()
              .find((d) => d.id === key && (d.sha256 === r.sha256 || key === zoneId(w.zone)));
            if (entry) {
              const local = await bundled.read(entry).catch(() => undefined);
              if (local && (await sha256(local)) === r.sha256) return local;
            }
          }
          return (await get('resource', r.id, r.revision)).blob();
        },
      },
      ref,
      cache,
    );
    checkExternalNamespaces(collection.catalog);
    registry.mount(collection);
  }
  const zone = await loadPublishedZone(registry, w.root);
  check(zone.id === w.zone, 'Unexpected zone');
  return zone;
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
  private ready = false;

  private generation = 0;
  readonly others = new Map<number, Avatar>();
  readonly appearances = new Map<number, ModelRepresentation | null>();
  playerAppearance: ModelRepresentation | null = null;
  private appearanceScopes = new Map<number, { release(): void }>();
  private appearanceSerials = new Map<number, number>();
  private ownAppearanceScope?: { release(): void };
  private ownAppearanceSerial = 0;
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
          } else if (c.op === 'chat') {
            this.session.handleChatMessage(c.message);
          } else if (c.op === 'playerAppearance') {
            void this.updatePeerAppearance(c.playerId, c.appearance);
          } else if (c.op === 'ai_diag') {
            for (const listener of this.diagListeners) listener(c);
          } else if (c.op === 'zone')
            void this.load(ws, route.endpoint, c).catch((e) => {
              if (ws === this.ws) this.session.leave(String(e));
            });
          else if (c.op === 'access') {
            this.capabilities = c.capabilities;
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
    this.ownAppearanceSerial++;
    this.ownAppearanceScope?.release();
    this.ownAppearanceScope = undefined;
    for (const scope of this.appearanceScopes.values()) scope.release();
    this.appearanceScopes.clear();
    this.appearanceSerials.clear();
  }

  private releasePeerAppearance(playerId: number) {
    this.appearanceSerials.set(playerId, (this.appearanceSerials.get(playerId) ?? 0) + 1);
    this.appearanceScopes.get(playerId)?.release();
    this.appearanceScopes.delete(playerId);
  }

  private async updatePeerAppearance(playerId: number, appearance: string | null) {
    const serial = (this.appearanceSerials.get(playerId) ?? 0) + 1;
    this.appearanceSerials.set(playerId, serial);
    if (!appearance) {
      this.releasePeerAppearance(playerId);
      this.appearances.set(playerId, null);
      this.session.notify();
      return;
    }
    const generation = this.generation;
    try {
      const scope = await this.session.openGatewayAppearance(appearance);
      if (this.appearanceSerials.get(playerId) !== serial || generation !== this.generation) {
        scope.release();
        return;
      }
      const previous = this.appearanceScopes.get(playerId);
      this.appearanceScopes.set(playerId, scope);
      previous?.release();
      this.appearances.set(playerId, scope.representation);
      this.session.notify();
    } catch (error) {
      if (this.appearanceSerials.get(playerId) !== serial || generation !== this.generation) {
        return;
      }
      if (!this.appearanceScopes.has(playerId)) {
        this.appearances.set(playerId, null);
      }
      this.session.log(`player appearance unavailable: ${(error as Error).message}`);
      this.session.notify();
    }
  }

  private wait() {
    this.releaseAllAppearances();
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
  private async load(ws: WebSocket, endpoint: string, w: Welcome) {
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
    if (w.playerAppearance) {
      const serial = ++this.ownAppearanceSerial;
      const scope = await this.session.openGatewayAppearance(w.playerAppearance);
      if (
        ws !== this.ws ||
        generation !== this.generation ||
        serial !== this.ownAppearanceSerial
      ) {
        scope.release();
        return;
      }
      this.ownAppearanceScope = scope;
      this.playerAppearance = scope.representation;
      this.session.playerAppearance = this.playerAppearance;
      this.session.notify();
    }
    let zone;
    if (w.environment) {
      const opened = await this.session.openGatewayEnvironment(w.environment);
      if (ws !== this.ws || generation !== this.generation) {
        this.session.gatewayContent?.closeEnvironment(
          w.environment.worldId,
          w.environment.revision,
        );
        return;
      }
      zone = opened.zone;
    } else {
      zone = await downloadZone(
        endpoint,
        w,
        this.cache,
        this.session.resources,
        this.timeouts.downloadTimeoutMs,
      );
      if (ws !== this.ws || generation !== this.generation) return;
    }
    if (!w.playerAppearance && !w.environment) {
      const fallback = playerRepresentationForZone(zone);
      if (fallback) {
        this.playerAppearance = fallback;
        this.session.playerAppearance = fallback;
      }
    }
    this.self = w.player;
    this.seq = this.elapsed = 0;
    this.pending = [];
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
    if (w.environment) this.session.activateGatewayEnvironment(w.environment);
    this.session.playerAppearance = this.playerAppearance;
    this.send(new Writer(Op.Ready).finish());
  }
  private send(data: Uint8Array<ArrayBuffer>) {
    if (
      (data[1] === Op.Channel && !this.can('server.channels')) ||
      ((data[1] === Op.Use || data[1] === Op.Call) && !this.can('server.interact'))
    )
      return;
    if (this.ws?.readyState === 1 && this.ws.bufferedAmount < 262144) this.ws.send(data);
    else this.session.leave('Connection stalled');
  }
  private packet(r: Reader) {
    const sim = this.sim!,
      net = this.net!;
    switch (r.op) {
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
        const { index, id, patch } = readNode(r);
        if (id) {
          net.bind(id, index);
          sim.replicate([{ id, ...patch, scripts: [], wires: [] }], []);
        } else {
          const key = net.keys.get(index)!;
          Object.assign(sim.scene.nodes.get(key)!, patch);
          sim.scene.refresh(key);
        }
        break;
      }
      case Op.Destroy: {
        const key = net.keys.get(r.u32());
        r.end();
        if (key) sim.replicate([], [key]);
        break;
      }
      case Op.Player: {
        const a = readPlayer(r);
        if (a.id === this.self) {
          while (this.pending.length && this.pending[0].seq <= a.ack) this.pending.shift();
          sim.player = this.pending.reduce((p: Point, input) => this.predict(p, input), {
            x: a.x,
            y: a.y,
            z: a.z,
          });
        } else this.others.set(a.id, a);
        break;
      }
      case Op.Leave: {
        const id = r.u32();
        r.end();
        this.others.delete(id);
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
  private predict(p: Point, i: Input) {
    if (!this.can('server.move')) return p;
    const s = this.sim!;
    return advance(s.zone, s.scene, p, i.x * s.speed * step, i.z * s.speed * step);
  }
  update(dt: number) {
    if (!this.ready || !this.sim) return;
    const s = this.sim;
    if (!this.can('server.move')) {
      s.goal = undefined;
      return;
    }
    this.elapsed += Math.min(0.15, dt);
    while (this.elapsed >= step) {
      this.elapsed -= step;
      if (this.pending.length >= 16 || !s.goal) continue;
      const dx = s.goal.x - s.player.x,
        dz = s.goal.z - s.player.z,
        dist = Math.hypot(dx, dz);
      if (dist < 0.001) {
        s.goal = undefined;
        continue;
      }
      const scale = Math.max(dist, s.speed * step);
      const input = { seq: ++this.seq, x: dx / scale, z: dz / scale };
      this.pending.push(input);
      this.send(movement(input));
      const p = this.predict(s.player, input);
      if (p === s.player) s.goal = undefined;
      s.player = p;
    }
  }
  travel(key: string) {
    if (
      this.ready &&
      this.can('server.travel') &&
      (this.exits.includes(key) || /^pd_[a-f0-9-]{36}$/.test(key))
    ) {
      this.send(new Writer(Op.Travel).str(key, 64).finish());
    }
  }
  dispose() {
    clearTimeout(this.timeout);
    this.generation++;
    this.releaseAllAppearances();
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
