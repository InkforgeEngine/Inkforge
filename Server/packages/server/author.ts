import { checkPocketStart } from '@inkforge/shared/pocket';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { decode, encode, type Zone } from '../../../src/engine/world';
import { SceneData } from '../../../src/engine/scene';
import { sha256 } from '../../../src/resources/catalog';
import {
  applyAuthorDelta,
  deltasConflict,
  type AuthorClientMessage,
  type AuthorDelta,
  type AuthorEditorInfo,
  type AuthorServerMessage,
} from '@inkforge/shared/authoring';
import type { AuthorGrant, NodeActionResult, ZoneConfig } from '@inkforge/shared/deployment';
import type { WorldStatus } from '@inkforge/shared/protocol';
import type { Collection } from '../../../src/resources/catalog';
import type { EngineContentRuntime } from '../../../src/resources/engineContent';
import { resolveWorldFile } from '@inkforge/shared/settings';
import { prepare, ValidationError } from './content';
import type { World } from './world';
import type { GatewayNodeClient } from './gatewayContent';

export type EditorSocket = ServerWebSocket<{
  mode: 'author';
  zone: string;
  access: string;
  grant: AuthorGrant;
  since: number;
  room: AuthorRoom;
}>;

export type AuthorRoomOptions = {
  config: ZoneConfig;
  world: World;
  worldsDir: string;
  assetsDir: string;
  sharedAssets: readonly Collection[];
  engineContent?: EngineContentRuntime;
  blobDir: string;
  onSaved: (revision: number, authoredHash: string) => void;
  onDraftReset?: () => void | Promise<void>;
  log?: (message: string) => void;
  /** Authoritative online storage. When present, world documents live in the gateway. */
  gateway?: {
    node: GatewayNodeClient;
    worldId: string;
    initialDocument?: Uint8Array<ArrayBuffer>;
    initialRevision?: string;
  };
};

type DeltaEntry = { revision: number; delta: AuthorDelta; editor: symbol };

const MAX_HISTORY = 256;
const MAX_DEFAULT_BLOB_BYTES = 16 * 1024 * 1024;

export class AuthorRoom {
  private zone!: Zone;
  private scene!: SceneData;
  private revision = 1;
  private savedRevision = 1;
  private authoredHash = '';
  private dirty = false;
  private state: WorldStatus = 'online';
  private endsAt?: number;
  private reason?: string;
  private history: DeltaEntry[] = [];
  private identities = new WeakMap<EditorSocket, symbol>();
  private editors = new Set<EditorSocket>();
  private loading?: Promise<void>;
  private readonly worldPath: string;
  private authoredBytes?: Uint8Array<ArrayBuffer>;
  private environmentRevision?: string;

  constructor(private readonly opts: AuthorRoomOptions) {
    this.worldPath = resolveWorldFile(opts.worldsDir, opts.config.file);
    mkdirSync(opts.blobDir, { recursive: true });
    if (opts.gateway?.initialDocument) this.authoredBytes = opts.gateway.initialDocument;
    this.environmentRevision = opts.gateway?.initialRevision;
  }

  get editorCount() {
    return this.editors.size;
  }

  get isDirty() {
    return this.dirty;
  }

  get currentRevision() {
    return this.revision;
  }

  get status() {
    return this.state;
  }

  private async loadDocument(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.opts.gateway) {
      if (this.authoredBytes) return this.authoredBytes;
      const { bytes, bundle } = await this.opts.gateway.node.loadWorld(
        this.opts.gateway.worldId,
        'current',
      );
      this.authoredBytes = bytes;
      this.environmentRevision = bundle.revision;
      return bytes;
    }
    const raw = new Uint8Array(await Bun.file(this.worldPath).arrayBuffer());
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    return bytes;
  }

  private async ensureLoaded() {
    if (this.zone) return;
    if (!this.loading) {
      this.loading = (async () => {
        const bytes = await this.loadDocument();
        this.authoredBytes = bytes;
        const blob = new Blob([bytes]);
        this.authoredHash = await sha256(blob);
        this.zone = await decode(blob);
        this.scene = new SceneData(this.zone.entities);
      })();
    }
    await this.loading;
  }

  async getAuthoredBytes(): Promise<{ bytes: Uint8Array<ArrayBuffer>; hash: string }> {
    await this.ensureLoaded();
    if (!this.dirty) {
      const bytes = await this.loadDocument();
      const hash = await sha256(new Blob([bytes]));
      this.authoredHash = hash;
      return { bytes, hash };
    }
    const blob = encode(this.zone);
    const raw = new Uint8Array(await blob.arrayBuffer());
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    const hash = await sha256(blob);
    return { bytes, hash };
  }

  private blobPath(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid blob hash');
    return join(this.opts.blobDir, hash);
  }

  hasBlob(hash: string): boolean {
    try {
      return existsSync(this.blobPath(hash));
    } catch {
      return false;
    }
  }

  async readBlob(hash: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const path = this.blobPath(hash);
    if (!existsSync(path)) return undefined;
    return new Uint8Array(await Bun.file(path).arrayBuffer());
  }

  async putBlob(hash: string, bytes: Uint8Array<ArrayBuffer>, grant: AuthorGrant): Promise<void> {
    if (grant.space?.pocket) throw Error('Pocket uploads disabled');
    if (!grant.permissions.resources && !grant.permissions.edit) {
      throw Error('Access denied');
    }
    const limit = grant.space?.limits.maxAssetBytes ?? MAX_DEFAULT_BLOB_BYTES;
    if (bytes.byteLength > limit) {
      throw Error(`Asset exceeds size limit (${limit} bytes)`);
    }
    const actual = await sha256(new Blob([bytes]));
    if (actual !== hash) throw Error('Blob SHA-256 mismatch');
    const path = this.blobPath(hash);
    if (!existsSync(path)) {
      const tmp = path + '.' + crypto.randomUUID() + '.tmp';
      writeFileSync(tmp, bytes);
      renameSync(tmp, path);
    }
  }

  syncLifecycle(state: WorldStatus, revision: number, endsAt?: number, reason?: string) {
    this.state = state;
    this.revision = Math.max(this.revision, revision);
    this.endsAt = endsAt;
    this.reason = reason;
    this.broadcast({
      op: 'lifecycle',
      state: this.state,
      revision: this.revision,
      endsAt: this.endsAt,
      reason: this.reason,
    });
  }

  updateAccess(
    account: string,
    permissions: AuthorGrant['permissions'] | null,
    access?: AuthorGrant['access'],
  ) {
    for (const ws of this.editors) {
      if (ws.data.grant.account !== account) continue;
      if (!permissions) {
        ws.close(1008, 'Authoring access revoked');
        this.editors.delete(ws);
        continue;
      }
      ws.data.grant.permissions = permissions;
      if (access) ws.data.grant.access = access;
      this.send(ws, { op: 'access', permissions });
    }
    this.broadcastEditors();
  }

  private editorList(): AuthorEditorInfo[] {
    return [...this.editors].map((ws) => ({
      account: ws.data.grant.account,
      since: ws.data.since,
    }));
  }

  private send(ws: EditorSocket, msg: AuthorServerMessage) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: AuthorServerMessage) {
    const raw = JSON.stringify(msg);
    for (const ws of this.editors) {
      if (ws.readyState === 1) ws.send(raw);
    }
  }

  private broadcastEditors() {
    this.broadcast({ op: 'editors', editors: this.editorList() });
  }

  async join(ws: EditorSocket) {
    this.identities.set(ws, Symbol());
    await this.ensureLoaded();
    this.editors.add(ws);
    this.send(ws, {
      op: 'welcome',
      zone: this.opts.config.id,
      account: ws.data.grant.account,
      access: ws.data.access,
      state: this.state,
      revision: this.revision,
      savedRevision: this.savedRevision,
      authoredHash: this.authoredHash,
      dirty: this.dirty,
      endsAt: this.endsAt,
      reason: this.reason,
      permissions: ws.data.grant.permissions,
      ...(ws.data.grant.space ? { space: ws.data.grant.space } : {}),
      editors: this.editorList(),
    });
    this.broadcastEditors();
  }

  leave(ws: EditorSocket) {
    if (this.editors.delete(ws)) this.broadcastEditors();
  }

  // Serialize writes and activation so an in-flight blob or save cannot race a reload.
  private queued = 0;
  get busy() {
    return this.queued > 0;
  }
  private operations = Promise.resolve();
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.queued++;
    const next = this.operations.then(fn).finally(() => {
      this.queued--;
    });
    this.operations = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  message(ws: EditorSocket, raw: string) {
    return this.enqueue(() => this.applyMessage(ws, raw));
  }
  private async applyMessage(ws: EditorSocket, raw: string) {
    let msg: AuthorClientMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.send(ws, { op: 'error', message: 'Invalid JSON message' });
      return;
    }

    await this.ensureLoaded();
    if (!this.editors.has(ws) || ws.readyState !== 1) return;
    const grant = ws.data.grant;

    switch (msg.op) {
      case 'ping':
        return;

      case 'apply': {
        if (this.state !== 'maintenance') {
          this.send(ws, {
            op: 'error',
            clientSeq: msg.clientSeq,
            message: 'World must be in maintenance before editing',
          });
          return;
        }
        // Sequential ticks from the same socket may arrive before the first ack reaches Studio.
        // Two windows belonging to the same account are still independent editors.
        const editor = this.identities.get(ws)!;
        if (msg.baseRevision < this.revision) {
          const intervening = this.history.filter((h) => h.revision > msg.baseRevision);
          const hasGap =
            this.history.length >= MAX_HISTORY && this.history[0].revision > msg.baseRevision + 1;
          const conflict =
            hasGap || intervening.some((h) => h.editor !== editor && deltasConflict(h.delta, msg.delta));
          if (conflict) {
            this.send(ws, {
              op: 'conflict',
              clientSeq: msg.clientSeq,
              serverRevision: this.revision,
              reason: hasGap
                ? 'Your editor fell too far behind; please reload the world.'
                : 'Another editor modified the same target. Reloading latest revision.',
            });
            return;
          }
        }
        try {
          const updated = await applyAuthorDelta(this.zone, this.scene, msg.delta, {
            permissions: grant.permissions,
            account: grant.account,
            space: grant.space,
            resolveBlob: (hash) => this.readBlob(hash),
          });
          if (
            grant.space?.pocket &&
            this.opts.gateway &&
            (msg.delta.kind === 'resourceRefs' ||
              (msg.delta.kind === 'entities' &&
                (updated.zone.resourceRefs?.length || this.zone.resourceRefs?.length)))
          ) {
            if (!grant.saveToken) throw Error('Missing authoring session');
            await this.opts.gateway.node.validatePocketEdit(
              grant.zone,
              grant.saveToken,
              encode(updated.zone),
            );
            if (!this.editors.has(ws) || !grant.permissions.edit) throw Error('Access denied');
          }
          this.zone = updated.zone;
          this.scene = updated.scene;
          this.revision++;
          this.dirty = true;
          this.history.push({ revision: this.revision, delta: msg.delta, editor });
          if (this.history.length > MAX_HISTORY) this.history.shift();
          // Broadcast to all connected editors (sender sees clientSeq ack).
          for (const peer of this.editors) {
            this.send(peer, {
              op: 'delta',
              revision: this.revision,
              actor: grant.account,
              ...(peer === ws ? { clientSeq: msg.clientSeq } : {}),
              dirty: this.dirty,
              delta: msg.delta,
            });
          }
        } catch (err) {
          this.send(ws, {
            op: 'error',
            clientSeq: msg.clientSeq,
            message: (err as Error).message,
          });
        }
        return;
      }

      case 'save': {
        if (!grant.permissions.save) {
          this.send(ws, { op: 'error', message: 'Requires world.save permission' });
          return;
        }
        if (this.state !== 'maintenance') {
          this.send(ws, { op: 'error', message: 'World must be in maintenance to save' });
          return;
        }
        try {
          if (this.opts.config.space?.pocket) checkPocketStart(this.zone, this.scene);
          const blob = encode(this.zone);
          const raw = new Uint8Array(await blob.arrayBuffer());
          const bytes = new Uint8Array(raw.byteLength);
          bytes.set(raw);
          const hash = await sha256(blob);
          if (this.opts.gateway) {
            const token = grant.saveToken;
            if (!token) throw Error('Authoring session has no gateway save token');
            const saved = await this.opts.gateway.node.saveWorld(
              this.opts.gateway.worldId,
              token,
              bytes,
            );
            this.environmentRevision = saved.revision;
            this.authoredBytes = bytes;
          } else {
            const tmp = this.worldPath + '.' + crypto.randomUUID() + '.tmp';
            writeFileSync(tmp, bytes);
            renameSync(tmp, this.worldPath);
            this.authoredBytes = bytes;
          }
          this.authoredHash = hash;
          this.savedRevision = this.revision;
          this.dirty = false;
          this.opts.onSaved(this.revision, hash);
          this.broadcast({
            op: 'saved',
            revision: this.revision,
            authoredHash: hash,
            dirty: false,
            actor: grant.account,
          });
        } catch (err) {
          const message = (err as Error).message;
          this.opts.log?.(`Save failed for ${this.opts.config.id}: ${message}`);
          this.send(ws, { op: 'error', message: 'Save failed: ' + message });
        }
        return;
      }

      case 'discard':
      case 'revert': {
        if (!grant.permissions.edit) {
          this.send(ws, { op: 'error', message: 'Requires world.edit permission' });
          return;
        }
        if (this.state !== 'maintenance') {
          this.send(ws, { op: 'error', message: 'World must be in maintenance to reset edits' });
          return;
        }
        if (msg.baseRevision !== this.revision) {
          this.send(ws, {
            op: 'conflict',
            serverRevision: this.revision,
            reason: 'The world changed before the reset. Reload the latest revision and try again.',
          });
          return;
        }
        if (msg.op === 'revert' && this.opts.gateway) {
          const { bytes, bundle } = await this.opts.gateway.node.loadWorld(
            this.opts.gateway.worldId,
            'published',
          );
          this.authoredBytes = bytes;
          this.environmentRevision = bundle.revision;
        } else if (msg.op === 'revert') {
          const raw = new Uint8Array(await Bun.file(this.worldPath).arrayBuffer());
          const bytes = new Uint8Array(raw.byteLength);
          bytes.set(raw);
          this.authoredBytes = bytes;
        }
        if (!this.authoredBytes) throw Error('No saved world document is available');
        const blob = new Blob([this.authoredBytes!]);
        this.authoredHash = await sha256(blob);
        this.zone = await decode(blob);
        this.scene = new SceneData(this.zone.entities);
        this.revision++;
        this.savedRevision = this.revision;
        this.dirty = false;
        this.history = [];
        await this.opts.onDraftReset?.();
        this.broadcast({
          op: msg.op === 'discard' ? 'discarded' : 'reverted',
          revision: this.revision,
          savedRevision: this.savedRevision,
          authoredHash: this.authoredHash,
          dirty: false,
          actor: grant.account,
        });
        return;
      }
    }
  }

  validateAndActivate() {
    return this.enqueue(() => this.activate());
  }
  private async activate(): Promise<NodeActionResult> {
    await this.ensureLoaded();
    if (this.dirty) {
      return {
        ok: false,
        error: 'Unsaved authoring changes must be saved before bringing the world online',
        diagnostics: ['Save pending edits to disk first (Ctrl+S), then bring the world online.'],
      };
    }
    try {
      let nextContent;
      if (this.opts.gateway) {
        const { bytes, bundle } = await this.opts.gateway.node.loadWorld(
          this.opts.gateway.worldId,
          'published',
        );
        this.authoredBytes = bytes;
        this.environmentRevision = bundle.revision;
        nextContent = await prepare(this.opts.config, {
          engineContent: this.opts.engineContent,
          document: bytes,
          manifest: bundle.manifest,
          nodeContent: this.opts.gateway.node,
        });
      } else {
        nextContent = await prepare(this.opts.config, {
          worldsDir: this.opts.worldsDir,
          assetsDir: this.opts.assetsDir,
          sharedAssets: this.opts.sharedAssets,
          engineContent: this.opts.engineContent,
        });
      }
      await this.opts.world.reload(nextContent);
      const bytes = this.authoredBytes ?? new Uint8Array(await Bun.file(this.worldPath).arrayBuffer());
      this.authoredHash = await sha256(new Blob([bytes]));
      this.savedRevision = this.revision;
      this.state = 'online';
      return {
        ok: true,
        revision: this.revision,
        authoredHash: this.authoredHash,
        ...(nextContent.environmentRevision
          ? { environmentRevision: nextContent.environmentRevision }
          : {}),
      };
    } catch (err) {
      if (err instanceof ValidationError) {
        return { ok: false, error: err.message, diagnostics: err.diagnostics };
      }
      return {
        ok: false,
        error: 'World activation failed',
        diagnostics: [(err as Error).message],
      };
    }
  }
}
