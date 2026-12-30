import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  reference,
  sha256,
  type Descriptor,
  type Ref,
  type ResourceId,
} from '../../../src/resources/catalog';
import type { EnvironmentManifest, NodeWorldBundle } from '@inkforge/shared/content';

type CacheEntry = { bytes: Uint8Array<ArrayBuffer>; size: number };

class Limiter {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.queue.push(resolve);
      await promise;
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      next?.();
    }
  }
}

/**
 * Authenticated gateway consumer used by independently running game servers.
 * It fetches authored environment revisions, manifests and exact resource
 * bytes over HTTP. Local verified files are only a cache; authorization and
 * manifest membership always come from the gateway.
 */
export class GatewayNodeClient {
  private memory = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  private usedBytes = 0;
  private limiter = new Limiter(4);
  readonly cacheDir: string;
  private readonly maxMemoryBytes: number;
  readonly metrics = {
    manifestRequests: 0,
    documentRequests: 0,
    networkResourceFetches: 0,
    diskCacheHits: 0,
    diskCacheMisses: 0,
    memoryCacheHits: 0,
    bytesTransferred: 0,
    documentBytesTransferred: 0,
  };

  constructor(
    readonly gatewayUrl: string,
    private readonly nodeKey: string,
    readonly nodeId: string,
    dataDir: string,
    options: { timeoutMs?: number; maxMemoryBytes?: number } = {},
  ) {
    this.cacheDir = join(dataDir, 'content-cache');
    mkdirSync(this.cacheDir, { recursive: true });
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.maxMemoryBytes = options.maxMemoryBytes ?? 64 * 1024 * 1024;
  }

  private readonly timeoutMs: number;

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(new URL(path, this.gatewayUrl), {
      ...init,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + this.nodeKey,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      throw Error(
        `Gateway ${res.status}${data.code ? ` ${data.code}` : ''}: ${data.error ?? 'request failed'}`,
      );
    }
    return res;
  }

  async listWorlds(): Promise<{ id: string; publishedRevision: string; activeRevision?: string; revisionCount: number }[]> {
    const data = (await (await this.request('/node/worlds')).json()) as {
      worlds: { id: string; publishedRevision: string; activeRevision?: string; revisionCount: number }[];
    };
    return data.worlds;
  }

  async loadWorldBundle(
    worldId: string,
    mode: 'current' | 'published' | string = 'current',
  ): Promise<NodeWorldBundle> {
    this.metrics.manifestRequests++;
    const response = await this.request(
      `/node/worlds/${encodeURIComponent(worldId)}/${encodeURIComponent(mode)}`,
    );
    const bundle = (await response.json()) as NodeWorldBundle;
    if (!bundle || bundle.worldId !== worldId || !bundle.manifest || bundle.manifest.format !== 1) {
      throw Error(`Invalid environment manifest for ${worldId}`);
    }
    return bundle;
  }

  async loadWorld(
    worldId: string,
    mode: 'current' | 'published' | string = 'current',
  ): Promise<{ bundle: NodeWorldBundle; bytes: Uint8Array<ArrayBuffer> }> {
    const bundle = await this.loadWorldBundle(worldId, mode);
    this.metrics.documentRequests++;
    const documentResponse = await this.request(
      `/node/worlds/${encodeURIComponent(worldId)}/document?revision=${encodeURIComponent(bundle.revision)}`,
    );
    const raw = new Uint8Array(await documentResponse.arrayBuffer());
    if (raw.byteLength !== bundle.documentSize) {
      throw Error(`Environment document size mismatch for ${worldId}@${bundle.revision}`);
    }
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    if ((await sha256(new Blob([bytes]))) !== bundle.documentSha256) {
      throw Error(`Environment document digest mismatch for ${worldId}@${bundle.revision}`);
    }
    this.metrics.documentBytesTransferred += bytes.byteLength;
    return { bundle, bytes };
  }

  private cachePath(sha: string) {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw Error('Invalid resource digest');
    return join(this.cacheDir, sha.slice(0, 2), sha);
  }

  private putMemory(sha: string, bytes: Uint8Array<ArrayBuffer>) {
    if (bytes.byteLength > this.maxMemoryBytes) return;
    this.usedBytes -= this.memory.get(sha)?.size ?? 0;
    this.memory.delete(sha);
    this.memory.set(sha, { bytes, size: bytes.byteLength });
    this.usedBytes += bytes.byteLength;
    while (this.usedBytes > this.maxMemoryBytes) {
      const oldest = this.memory.entries().next().value as [string, CacheEntry] | undefined;
      if (!oldest) break;
      this.memory.delete(oldest[0]);
      this.usedBytes -= oldest[1].size;
    }
  }

  private async readDisk(sha: string, expectedSize?: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const path = this.cachePath(sha);
    if (!existsSync(path)) return undefined;
    try {
      const raw = readFileSync(path);
      if (expectedSize !== undefined && raw.byteLength !== expectedSize) return undefined;
      const bytes = new Uint8Array(raw.byteLength);
      bytes.set(raw);
      if ((await sha256(new Blob([bytes]))) !== sha) return undefined;
      return bytes;
    } catch {
      return undefined;
    }
  }

  private async writeDisk(sha: string, bytes: Uint8Array<ArrayBuffer>) {
    const path = this.cachePath(sha);
    const dir = join(this.cacheDir, sha.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    const tmp = path + '.' + crypto.randomUUID() + '.tmp';
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, path);
    } catch (error) {
      // Sibling nodes can publish this same blob concurrently on Windows.
      // Accept a competing writer only after checking the actual bytes.
      if (!(await this.readDisk(sha, bytes.byteLength))) throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  /**
   * Fetch an exact resource revision authorized by an environment manifest.
   * Verified disk/memory cache reuse avoids repeated transfers but never
   * replaces manifest authorization.
   */
  async readResource(
    worldId: string,
    manifest: EnvironmentManifest,
    ref: Ref,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const descriptor = [...manifest.server, ...manifest.client].find(
      (entry) =>
        entry.id === ref.id &&
        entry.revision === ref.revision &&
        (!ref.sha256 || entry.sha256 === ref.sha256),
    );
    if (!descriptor || !descriptor.sha256) {
      throw Error(
        `Resource ${ref.id}@${ref.revision} is not authorized by environment ${worldId}`,
      );
    }
    if (descriptor.audience === 'client' && !manifest.client.some((entry) => entry.id === descriptor.id && entry.revision === descriptor.revision)) {
      // Client resources referenced by server closure are still valid server inputs;
      // audience validation is enforced by the gateway manifest builder.
    }
    return this.loadDescriptor(worldId, manifest.revision, descriptor);
  }

  async loadDescriptor(
    worldId: string,
    worldRevision: string,
    descriptor: Descriptor,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const sha = descriptor.sha256;
    if (!sha) throw Error(`Resource ${descriptor.id}@${descriptor.revision} lacks a content digest`);
    const hit = this.memory.get(sha);
    if (hit) {
      this.memory.delete(sha);
      this.memory.set(sha, hit);
      this.metrics.memoryCacheHits++;
      return hit.bytes;
    }
    const pending = this.inflight.get(sha);
    if (pending) return pending;
    let load: Promise<Uint8Array<ArrayBuffer>>;
    const work = this.limiter.run(async () => {
      const disk = await this.readDisk(sha, descriptor.size);
      if (disk) {
        this.metrics.diskCacheHits++;
        this.putMemory(sha, disk);
        return disk;
      }
      this.metrics.diskCacheMisses++;
      this.metrics.networkResourceFetches++;
      const response = await this.request(
        `/node/worlds/${encodeURIComponent(worldId)}/resources/${encodeURIComponent(descriptor.id)}/blob?worldRevision=${encodeURIComponent(worldRevision)}&revision=${encodeURIComponent(descriptor.revision)}`,
      );
      const raw = new Uint8Array(await response.arrayBuffer());
      if (descriptor.size !== undefined && raw.byteLength !== descriptor.size) {
        throw Error(`Size mismatch for ${descriptor.id}@${descriptor.revision}`);
      }
      const bytes = new Uint8Array(raw.byteLength);
      bytes.set(raw);
      if ((await sha256(new Blob([bytes]))) !== sha) {
        throw Error(`Digest mismatch for ${descriptor.id}@${descriptor.revision}`);
      }
      this.metrics.bytesTransferred += bytes.byteLength;
      await this.writeDisk(sha, bytes);
      this.putMemory(sha, bytes);
      return bytes;
    });
    load = work.finally(() => {
      if (this.inflight.get(sha) === load) this.inflight.delete(sha);
    });
    this.inflight.set(sha, load);
    return load;
  }

  async checkoutPocket(id: string): Promise<import('../shared/pocketState').PocketCheckpoint> {
    return (
      await this.request('/node/worlds/' + encodeURIComponent(id) + '/state', { method: 'POST' })
    ).json();
  }

  async checkpointPocket(id: string, epoch: string, rows: import('../shared/pocketState').PocketRows) {
    await this.request('/node/worlds/' + encodeURIComponent(id) + '/state', {
      method: 'PUT',
      body: JSON.stringify({ epoch, rows }),
    });
  }

  async validatePocketEdit(worldId: string, authorToken: string, body: Blob) {
    await this.request(`/node/worlds/${encodeURIComponent(worldId)}/document?validate=pocket`, {
      method: 'PUT',
      headers: { 'X-Inkforge-Author-Token': authorToken },
      body,
    });
  }

  async saveWorld(
    worldId: string,
    authorToken: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<NodeWorldBundle> {
    const response = await this.request(
      `/node/worlds/${encodeURIComponent(worldId)}/document`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Inkforge-Author-Token': authorToken,
        },
        body: bytes as unknown as BodyInit,
      },
    );
    return (await response.json()) as NodeWorldBundle;
  }

  cacheStats() {
    return {
      ...this.metrics,
      memoryEntries: this.memory.size,
      memoryBytes: this.usedBytes,
      maxMemoryBytes: this.maxMemoryBytes,
    };
  }
}

export function manifestCatalogId(worldId: string): ResourceId {
  return `${'environment'}:${worldId}` as ResourceId;
}

export function manifestRefs(manifest: EnvironmentManifest): Ref[] {
  return [...manifest.server, ...manifest.client].map((descriptor) => reference(descriptor));
}
