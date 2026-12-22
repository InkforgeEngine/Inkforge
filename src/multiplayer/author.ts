import {
  applyAuthorDelta,
  packTerrainBuffers,
  type AuthorClientMessage,
  type AuthorDelta,
  type AuthorEditorInfo,
  type AuthorServerMessage,
  type MaintenanceRequest,
  type WorldSummary,
} from '../../Server/packages/shared/authoring';
import type { WorldPermissionSet, WorldSpaceConfig } from '../../Server/packages/shared/permissions';
import { socketURL, version, type Route, type WorldStatus } from '../../Server/packages/shared/protocol';
import { sha256 } from '../resources/catalog';
import type { DownloadCache } from '../resources/cache';
import { decode, type Zone } from '../engine/world';
import { SceneData } from '../engine/scene';
import type { Grant } from '../engine/access';
import { MaintenanceError, worldMaintenance, type Gateway } from './client';

export type AuthorSyncStatus =
  'connecting' | 'downloading' | 'ready' | 'syncing' | 'saving' | 'conflict' | 'error';

export class RemoteAuthorSession {
  private ws?: WebSocket;
  private accessToken = '';
  private clientSeq = 0;
  private disposed = false;
  private blobCache = new Map<string, Uint8Array<ArrayBuffer>>();
  private pendingAcks = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();

  realmName: string;
  zoneId: string;
  endpoint: string;
  account = '';
  state: WorldStatus = 'online';
  revision = 1;
  savedRevision = 1;
  authoredHash = '';
  dirty = false;
  endsAt?: number;
  reason?: string;
  syncStatus: AuthorSyncStatus = 'connecting';
  syncProgress = '';
  conflictReason = '';
  diagnostics: string[] = [];
  lastError = '';
  editors: AuthorEditorInfo[] = [];
  unapprovedScripts: { id: string; sha256: string }[] = [];
  approvedHashes = new Set<string>();
  permissions: WorldPermissionSet = {
    read: true,
    maintenance: false,
    edit: false,
    resources: false,
    scripts: false,
    'scripts.server': false,
    save: false,
    publish: false,
  };
  space?: WorldSpaceConfig;

  constructor(
    readonly gateway: Gateway,
    readonly token: string,
    readonly route: Route,
    private readonly cache: DownloadCache | undefined,
    realmName: string | undefined,
    private readonly hooks: {
      onLoaded: (zone: Zone) => void;
      onDelta: (delta: AuthorDelta, nextZone: Zone, nextScene: SceneData) => void;
      onUpdate: () => void;
      onConflict: (reason: string) => void;
      onToast: (message: string) => void;
      getZoneAndScene: () => { zone: Zone; scene: SceneData };
    },
  ) {
    this.realmName = realmName ?? gateway.name;
    this.zoneId = route.zone;
    this.endpoint = route.endpoint;
  }

  effectiveGrants(): Grant[] {
    const out: Grant[] = ['editor.access', 'developer.console', 'developer.debug', 'developer.inspect'];
    const writable = this.state === 'maintenance' && this.syncStatus !== 'error' && !this.disposed;
    if (
      writable &&
      this.permissions.edit &&
      (this.space?.pocket || this.space?.allowTerrain !== false)
    ) {
      out.push('editor.terrain');
    }
    if (writable && (this.permissions.edit || this.permissions.resources)) {
      out.push('editor.entities');
    }
    if (writable && this.permissions.scripts && (!this.space || this.space.allowScripts !== false)) {
      out.push('editor.scripts');
    }
    if (writable && this.permissions.save) {
      out.push('editor.save');
    }
    if (this.permissions['scripts.server']) {
      out.push('developer.execute');
    }
    return out;
  }

  async connect(): Promise<void> {
    this.syncStatus = 'connecting';
    this.hooks.onUpdate();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = (this.ws = new WebSocket(socketURL(this.route.endpoint, '/author')));
      ws.onopen = () => {
        ws.send(JSON.stringify({ version, ticket: this.route.ticket }));
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(Error('Failed to connect to authoring server'));
        }
      };
      ws.onclose = (ev) => {
        for (const p of this.pendingAcks.values()) p.reject(Error('Disconnected'));
        this.pendingAcks.clear();
        if (!settled) {
          settled = true;
          reject(Error(ev.reason || 'Authoring connection closed'));
        } else if (!this.disposed) {
          this.lastError = ev.reason || 'Authoring connection lost';
          this.syncStatus = 'error';
          this.hooks.onToast(this.lastError);
          this.hooks.onUpdate();
        }
      };
      ws.onmessage = ({ data }) => {
        if (this.disposed || typeof data !== 'string') return;
        let msg: AuthorServerMessage;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (msg.op === 'welcome' && !settled) {
          settled = true;
          void this.handleWelcome(msg).then(resolve, reject);
          return;
        }
        void this.handleMessage(msg);
      };
    });
  }

  private async handleWelcome(msg: Extract<AuthorServerMessage, { op: 'welcome' }>) {
    this.account = msg.account;
    this.accessToken = msg.access;
    this.state = msg.state;
    this.revision = msg.revision;
    this.savedRevision = msg.savedRevision;
    this.authoredHash = msg.authoredHash;
    this.dirty = msg.dirty;
    this.endsAt = msg.endsAt;
    this.reason = msg.reason;
    this.permissions = msg.permissions;
    this.space = msg.space;
    this.editors = msg.editors;
    this.unapprovedScripts = msg.unapprovedScripts;
    this.approvedHashes = new Set(msg.approvedHashes);
    await this.downloadWorld();
  }

  async downloadWorld() {
    this.syncStatus = 'downloading';
    this.syncProgress = 'Downloading world…';
    this.hooks.onUpdate();

    let blob: Blob | undefined;
    if (this.cache && !this.dirty && /^[a-f0-9]{64}$/.test(this.authoredHash)) {
      blob = await this.cache.getRaw(this.authoredHash).catch(() => undefined);
    }
    if (!blob) {
      const res = await fetch(new URL('/author/zone', this.endpoint), {
        headers: { Authorization: 'Bearer ' + this.accessToken },
      });
      if (!res.ok) throw Error('Failed to download authored world');
      const serverHash = res.headers.get('X-Inkforge-Hash') ?? '';
      blob = await res.blob();
      const actual = await sha256(blob);
      if (serverHash && actual !== serverHash) throw Error('Downloaded world hash mismatch');
      this.authoredHash = actual;
      if (this.cache && !this.dirty) {
        await this.cache.putRaw(actual, blob).catch(() => {});
      }
    }

    const zone = await decode(blob);
    if (this.disposed || this.ws?.readyState !== 1) throw Error('Authoring connection closed');
    this.conflictReason = '';
    this.lastError = '';
    this.syncStatus = 'ready';
    this.syncProgress = '';
    this.hooks.onLoaded(zone);
    this.hooks.onUpdate();
  }

  private async handleMessage(msg: AuthorServerMessage) {
    switch (msg.op) {
      case 'welcome':
        await this.handleWelcome(msg);
        return;

      case 'delta': {
        this.revision = msg.revision;
        this.dirty = msg.dirty;
        if (msg.unapprovedScripts) this.unapprovedScripts = msg.unapprovedScripts;
        if (msg.clientSeq !== undefined) {
          const p = this.pendingAcks.get(msg.clientSeq);
          if (p) {
            this.pendingAcks.delete(msg.clientSeq);
            p.resolve();
          }
          if (!this.pendingAcks.size && this.syncStatus === 'syncing') {
            this.syncStatus = 'ready';
            this.syncProgress = '';
          }
          this.hooks.onUpdate();
          return;
        }
        // Inbound change from another editor: apply cleanly without echoing back.
        const { zone, scene } = this.hooks.getZoneAndScene();
        try {
          const updated = await applyAuthorDelta(zone, scene, msg.delta, {
            permissions: {
              read: true,
              maintenance: true,
              edit: true,
              resources: true,
              scripts: true,
              'scripts.server': true,
              save: true,
              publish: true,
            },
            account: msg.actor,
            resolveBlob: (hash) => this.fetchBlob(hash),
          });
          this.hooks.onDelta(msg.delta, updated.zone, updated.scene);
        } catch (err) {
          this.lastError = (err as Error).message;
          await this.downloadWorld().catch(() => {});
        }
        this.hooks.onUpdate();
        return;
      }

      case 'conflict': {
        const p = this.pendingAcks.get(msg.clientSeq);
        if (p) {
          this.pendingAcks.delete(msg.clientSeq);
          p.reject(Error(msg.reason));
        }
        this.revision = msg.serverRevision;
        this.conflictReason = msg.reason;
        this.syncStatus = 'conflict';
        this.hooks.onConflict(msg.reason);
        this.hooks.onUpdate();
        return;
      }

      case 'error': {
        if (msg.clientSeq !== undefined) {
          const p = this.pendingAcks.get(msg.clientSeq);
          if (p) {
            this.pendingAcks.delete(msg.clientSeq);
            p.reject(Error(msg.message));
          }
        }
        this.lastError = msg.message;
        if (this.syncStatus === 'syncing' || this.syncStatus === 'saving') {
          this.syncStatus = 'ready';
          this.syncProgress = '';
        }
        if (msg.clientSeq !== undefined && this.space?.pocket) await this.downloadWorld();
        this.hooks.onToast(msg.message);
        this.hooks.onUpdate();
        return;
      }

      case 'saved': {
        this.revision = msg.revision;
        this.savedRevision = msg.revision;
        this.authoredHash = msg.authoredHash;
        this.dirty = msg.dirty;
        this.syncStatus = 'ready';
        this.syncProgress = '';
        this.diagnostics = [];
        this.hooks.onToast(`Saved ${this.zoneId} (r${msg.revision}) by ${msg.actor}`);
        this.hooks.onUpdate();
        return;
      }

      case 'lifecycle': {
        this.state = msg.state;
        this.revision = Math.max(this.revision, msg.revision);
        this.endsAt = msg.endsAt;
        this.reason = msg.reason;
        this.hooks.onUpdate();
        return;
      }

      case 'access': {
        this.permissions = msg.permissions;
        this.hooks.onUpdate();
        return;
      }

      case 'editors': {
        this.editors = msg.editors;
        this.hooks.onUpdate();
        return;
      }

      case 'approved': {
        this.approvedHashes.add(msg.sha256);
        this.unapprovedScripts = msg.unapprovedScripts;
        this.hooks.onToast(`Approved script "${msg.script}"`);
        this.hooks.onUpdate();
        return;
      }

      case 'reverted': {
        this.revision = msg.revision;
        this.savedRevision = msg.savedRevision;
        this.authoredHash = msg.authoredHash;
        this.dirty = msg.dirty;
        await this.downloadWorld().catch(() => {});
        return;
      }
    }
  }

  private async fetchBlob(hash: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const cached = this.blobCache.get(hash);
    if (cached) return cached;
    const url = new URL('/author/resource', this.endpoint);
    url.searchParams.set('sha256', hash);
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + this.accessToken } });
    if (!res.ok) return undefined;
    const bytes = new Uint8Array(await res.arrayBuffer());
    this.blobCache.set(hash, bytes);
    return bytes;
  }

  async uploadBlob(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const hash = await sha256(new Blob([bytes]));
    const url = new URL('/author/resource', this.endpoint);
    url.searchParams.set('sha256', hash);
    const head = await fetch(url, {
      method: 'HEAD',
      headers: { Authorization: 'Bearer ' + this.accessToken },
    });
    if (head.ok) {
      this.blobCache.set(hash, bytes);
      return hash;
    }
    this.syncProgress = `Uploading ${Math.round(bytes.byteLength / 1024)} KiB…`;
    this.hooks.onUpdate();
    const put = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + this.accessToken,
        'Content-Type': 'application/octet-stream',
      },
      body: bytes,
    });
    if (!put.ok) {
      const data = await put.json().catch(() => ({}));
      throw Error(data.error || 'Asset upload failed');
    }
    this.blobCache.set(hash, bytes);
    return hash;
  }

  async sendTerrainReplace(zone: Zone) {
    const raw = packTerrainBuffers(zone.terrain);
    const blobHash = await this.uploadBlob(raw);
    this.sendDelta({
      kind: 'terrainReplace',
      grid: zone.terrain.grid,
      blobHash,
      generator: zone.generator,
      environment: zone.environment,
    });
  }

  async sendLibrary(zone: Zone) {
    const imageHashes: Record<string, string> = {};
    const encoder = new TextEncoder();
    for (const [key, dataUri] of Object.entries(zone.library.images)) {
      const bytes = encoder.encode(dataUri) as Uint8Array<ArrayBuffer>;
      imageHashes[key] = await this.uploadBlob(bytes);
    }
    this.sendDelta({
      kind: 'library',
      surfaces: zone.library.surfaces,
      imageHashes,
      imports: zone.imports,
    });
  }

  sendDelta(delta: AuthorDelta) {
    if (!this.ws || this.ws.readyState !== 1) return;
    const seq = ++this.clientSeq;
    const msg: AuthorClientMessage = {
      op: 'apply',
      clientSeq: seq,
      baseRevision: this.revision,
      delta,
    };
    this.syncStatus = 'syncing';
    this.syncProgress = 'Syncing…';
    this.hooks.onUpdate();
    this.pendingAcks.set(seq, { resolve: () => {}, reject: () => {} });
    this.ws.send(JSON.stringify(msg));
  }

  save() {
    if (!this.ws || this.ws.readyState !== 1) throw Error('Not connected to authoring server');
    this.syncStatus = 'saving';
    this.syncProgress = 'Saving to server…';
    this.hooks.onUpdate();
    this.ws.send(JSON.stringify({ op: 'save' } satisfies AuthorClientMessage));
  }

  approveScript(script: string, sha256Hex: string) {
    if (!this.ws || this.ws.readyState !== 1) throw Error('Not connected to authoring server');
    this.ws.send(
      JSON.stringify({ op: 'approveScript', script, sha256: sha256Hex } satisfies AuthorClientMessage),
    );
  }

  revert() {
    if (!this.ws || this.ws.readyState !== 1) throw Error('Not connected to authoring server');
    this.ws.send(JSON.stringify({ op: 'revert' } satisfies AuthorClientMessage));
  }

  async maintenance(req: MaintenanceRequest): Promise<WorldSummary> {
    this.diagnostics = [];
    this.lastError = '';
    try {
      const summary = await worldMaintenance(this.gateway.url, this.token, this.zoneId, req);
      this.state = summary.state;
      this.revision = Math.max(this.revision, summary.revision);
      this.endsAt = summary.endsAt;
      this.reason = summary.reason;
      this.hooks.onUpdate();
      return summary;
    } catch (err) {
      if (err instanceof MaintenanceError) {
        this.diagnostics = err.diagnostics;
        this.lastError = err.message;
      } else {
        this.lastError = (err as Error).message;
      }
      this.hooks.onUpdate();
      throw err;
    }
  }

  dispose() {
    this.disposed = true;
    for (const p of this.pendingAcks.values()) p.reject(Error('Disposed'));
    this.pendingAcks.clear();
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
  }
}
