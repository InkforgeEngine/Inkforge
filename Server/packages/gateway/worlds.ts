import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkPocketStart, validatePocket, validatePassiveNode } from '../shared/pocket';
import {
  validatePrefabPin,
  exactPrefabs,
  instanceGroups,
  syncAllPrefabInstances,
  validatePrefabEntity,
} from '../../../src/engine/prefab';
import { rememberResourceLibraries } from '../../../src/engine/gameplay/library';
import { parsePrefabPayload, prefabResourceReferences } from '../../../src/resources/authoringSchemas';
import { referencedAuthoringResourceIds } from '../../../src/resources/authoringHydration';
import type { Prefab } from '../../../src/engine/scene';
import { decode, type Zone } from '../../../src/engine/world';
import {
  reference,
  resourceId,
  type Descriptor,
  type Collection,
  type Ref,
  type ResourceId,
} from '../../../src/resources/catalog';
import { openAssetPack } from '../../../src/resources/directory';
import type { ZoneConfig } from '../shared/deployment';
import type {
  ContentActor,
} from './content';
import type { ContentRepository } from './content';
import type {
  EnvironmentManifest,
  NodeWorldBundle,
  NodeWorldSummary,
} from '../shared/content';
import { GatewayError, badRequest, forbidden, notFound } from './errors';
import {
  evaluateZoneExportPolicy,
  formatExportBlocker,
  formatExportRejection,
} from '../../../src/resources/restrictions';

function pocketRootRefs(zone: Zone): Ref[] {
  const referenced = referencedAuthoringResourceIds(zone);
  const exactUsed = new Set<string>();
  const exactIds = new Set<string>();
  for (const entity of zone.entities) {
    for (const pin of [entity.prefabRef, entity.meshRef, entity.materialRef]) {
      if (!pin || pin.id.startsWith('engine:')) continue;
      exactUsed.add(`${pin.id}@${pin.revision}`);
      exactIds.add(pin.id);
    }
  }
  return (zone.resourceRefs ?? []).filter((ref) => {
    if (ref.id.startsWith('engine:')) return true;
    return (
      exactUsed.has(`${ref.id}@${ref.revision}`) ||
      (!exactIds.has(ref.id) && referenced.has(ref.id))
    );
  });
}

type WorldRow = {
  realm: string;
  id: string;
  created_at: number;
  updated_at: number;
  legacy_refs: string;
};
type RevisionRow = {
  realm: string;
  world_id: string;
  revision: string;
  sequence: number;
  document_sha256: string;
  size: number;
  manifest: string;
  created_by: string;
  created_at: number;
};
type PublicationRow = {
  realm: string;
  world_id: string;
  published_revision: string;
  active_revision: string | null;
  updated_at: number;
};

function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

function uniqueRefs(refs: readonly Ref[]): Ref[] {
  const seen = new Set<string>();
  const out: Ref[] = [];
  for (const raw of refs) {
    const ref = reference(raw);
    const key = `${ref.id}@${ref.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

function uniqueDescriptors(descriptors: readonly Descriptor[]): Descriptor[] {
  const seen = new Map<string, Descriptor>();
  for (const descriptor of descriptors) {
    seen.set(`${descriptor.id}@${descriptor.revision}`, descriptor);
  }
  return [...seen.values()];
}

/**
 * Gateway-owned immutable authored environment repository.
 *
 * Authored documents are not generic content resources: they keep their world
 * identity and lifecycle while their resource references are resolved into
 * exact immutable revision manifests.
 */
export class WorldRepository {
  readonly documentDir: string;

  constructor(
    private readonly db: Database,
    private readonly realm: string,
    contentDir: string,
    private readonly content: ContentRepository,
    private readonly engineResources: readonly Descriptor[] = [],
  ) {
    this.documentDir = resolve(contentDir, 'worlds');
    mkdirSync(this.documentDir, { recursive: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS world_environments(
        realm TEXT NOT NULL,
        id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        legacy_refs TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY(realm, id)
      );
      CREATE TABLE IF NOT EXISTS world_revisions(
        realm TEXT NOT NULL,
        world_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        document_sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        manifest TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(realm, world_id, revision)
      );
      CREATE TABLE IF NOT EXISTS world_publications(
        realm TEXT NOT NULL,
        world_id TEXT NOT NULL,
        published_revision TEXT NOT NULL,
        active_revision TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(realm, world_id)
      );
      CREATE TABLE IF NOT EXISTS world_legacy_sources(
        realm TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        revision TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(realm, source_key)
      );
      CREATE INDEX IF NOT EXISTS idx_world_revisions_rev
        ON world_revisions(realm, world_id, sequence DESC);
    `);
    const cols = new Set(
      this.db
        .query<{ name: string }, []>('PRAGMA table_info(world_environments)')
        .all()
        .map((col) => col.name),
    );
    if (!cols.has('legacy_refs')) {
      this.db.exec("ALTER TABLE world_environments ADD COLUMN legacy_refs TEXT NOT NULL DEFAULT '[]'");
    }
  }

  private documentPath(sha: string) {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw badRequest('Invalid world document digest');
    return join(this.documentDir, sha.slice(0, 2), sha);
  }

  private writeDocument(sha: string, bytes: Uint8Array) {
    const path = this.documentPath(sha);
    if (existsSync(path)) return;
    mkdirSync(join(this.documentDir, sha.slice(0, 2)), { recursive: true });
    const tmp = path + '.' + crypto.randomUUID() + '.tmp';
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  }

  private readDocument(sha: string): Uint8Array<ArrayBuffer> {
    const path = this.documentPath(sha);
    if (!existsSync(path)) throw notFound('World document bytes unavailable');
    const data = readFileSync(path);
    const copy = new ArrayBuffer(data.byteLength);
    new Uint8Array(copy).set(data);
    return new Uint8Array(copy);
  }

  private worldRow(worldId: string) {
    return this.db
      .query<WorldRow, [string, string]>(
        'SELECT * FROM world_environments WHERE realm=? AND id=?',
      )
      .get(this.realm, worldId);
  }

  private revisionRow(worldId: string, revision: string) {
    return this.db
      .query<RevisionRow, [string, string, string]>(
        'SELECT * FROM world_revisions WHERE realm=? AND world_id=? AND revision=?',
      )
      .get(this.realm, worldId, revision);
  }

  private publicationRow(worldId: string) {
    return this.db
      .query<PublicationRow, [string, string]>(
        'SELECT * FROM world_publications WHERE realm=? AND world_id=?',
      )
      .get(this.realm, worldId);
  }

  private legacyRefs(worldId: string): Ref[] {
    const row = this.worldRow(worldId);
    if (!row?.legacy_refs) return [];
    try {
      return uniqueRefs(JSON.parse(row.legacy_refs) as Ref[]);
    } catch {
      return [];
    }
  }

  private parseManifest(row: RevisionRow): EnvironmentManifest {
    try {
      return JSON.parse(row.manifest) as EnvironmentManifest;
    } catch {
      throw new GatewayError(500, 'corrupt_manifest', 'World manifest unavailable');
    }
  }

  private resolveLogical(actor: ContentActor | undefined, id: string, system = false): Descriptor {
    let rid: ResourceId;
    try {
      rid = resourceId(id);
    } catch {
      throw badRequest(`Invalid resource reference "${id}"`);
    }
    return system
      ? this.content.exactPublishedDescriptor(undefined, rid)
      : this.content.exactPublishedDescriptor(actor, rid);
  }

  private rootForDescriptor(descriptor: Descriptor): { server: Ref; client?: Ref } {
    const server = reference(descriptor);
    if (descriptor.audience === 'client') return { server, client: reference(descriptor) };
    const projection = this.content.clientProjectionOf(descriptor.id, descriptor.revision);
    if (projection.id === descriptor.id && projection.revision === descriptor.revision) {
      return { server };
    }
    const projected = this.content.exactDescriptorSystem(projection.id, projection.revision);
    if (projected.audience !== 'client') {
      throw badRequest(`Client projection ${projected.id}@${projected.revision} is not client-visible`);
    }
    return { server, client: reference(projected) };
  }

  private closure(
    roots: readonly Ref[],
    mode: 'server' | 'client',
  ): { descriptors: Descriptor[]; engine: Ref[] } {
    const descriptors = new Map<string, Descriptor>();
    const engine = new Map<string, Ref>();
    const visit = (ref: Ref, stack: Set<string>) => {
      const key = `${ref.id}@${ref.revision}`;
      if (descriptors.has(key)) return;
      if (stack.has(key)) {
        throw badRequest(`Cyclic resource dependency involving ${ref.id}@${ref.revision}`);
      }
      if (ref.id.startsWith('engine:')) {
        engine.set(`${ref.id}@${ref.revision}`, ref);
        return;
      }
      const descriptor = this.content.exactDescriptorSystem(ref.id, ref.revision);
      if (ref.sha256 && ref.sha256 !== descriptor.sha256) {
        throw badRequest(`Digest mismatch for ${ref.id}@${ref.revision}`);
      }
      if (mode === 'client' && descriptor.audience === 'server') {
        throw new GatewayError(
          400,
          'audience_violation',
          `Client closure cannot include server resource ${descriptor.id}@${descriptor.revision}`,
        );
      }
      stack.add(key);
      for (const dep of descriptor.dependencies) visit(dep, stack);
      stack.delete(key);
      descriptors.set(key, descriptor);
      // Derived client projections are separate roots, never implicit raw deps.
    };
    for (const root of roots) {
      if (root.id.startsWith('engine:')) {
        engine.set(`${root.id}@${root.revision}`, root);
        continue;
      }
      visit(root, new Set());
    }
    return {
      descriptors: [...descriptors.values()].sort(
        (a, b) => a.id.localeCompare(b.id) || a.revision.localeCompare(b.revision),
      ),
      engine: [...engine.values()].sort(
        (a, b) => a.id.localeCompare(b.id) || a.revision.localeCompare(b.revision),
      ),
    };
  }

  private buildManifest(
    worldId: string,
    zone: Zone,
    config: ZoneConfig,
    options: {
      actor?: ContentActor;
      legacyRefs?: Ref[];
      authorizeDeclared?: boolean;
    },
  ): EnvironmentManifest {
    const serverRefs: Ref[] = [];
    const clientRefs: Ref[] = [];
    const baselineById = new Map<string, Ref>();
    const baselineRefs = new Set<string>();
    const addBaseline = (ref: Ref) => {
      if (!baselineById.has(ref.id)) baselineById.set(ref.id, ref);
      baselineRefs.add(`${ref.id}@${ref.revision}`);
    };
    for (const ref of options.legacyRefs ?? this.legacyRefs(worldId)) addBaseline(ref);
    const published = this.publicationRow(worldId);
    if (published) {
      const priorManifestRow = this.revisionRow(worldId, published.published_revision);
      if (priorManifestRow) {
        const prior = this.parseManifest(priorManifestRow);
        for (const ref of [...prior.serverRoots, ...prior.clientRoots]) addBaseline(ref);
      }
    }
    const addRoot = (descriptor: Descriptor) => {
      const roots = this.rootForDescriptor(descriptor);
      serverRefs.push(roots.server);
      if (roots.client) clientRefs.push(roots.client);
    };
    for (const ref of options.legacyRefs ?? this.legacyRefs(worldId)) {
      addRoot(this.content.exactDescriptorSystem(ref.id, ref.revision));
    }
    const systemForLegacy = options.authorizeDeclared === true;
    const resolveDeclared = (id: string): Descriptor => {
      if (systemForLegacy || !options.actor) return this.resolveLogical(undefined, id, true);
      try {
        // New or explicitly re-pinned references require the saving editor's
        // current content authorization (including server-audience rules).
        return this.resolveLogical(options.actor, id, false);
      } catch (error) {
        // An existing pinned reference remains valid through the world's
        // authorized composition even if the editor cannot read it directly.
        // Never upgrade it to a newer publication through the baseline path.
        const pinned = baselineById.get(id);
        if (
          pinned &&
          error instanceof GatewayError &&
          (error.status === 403 || error.status === 404)
        ) {
          return this.content.exactDescriptorSystem(pinned.id, pinned.revision);
        }
        throw error;
      }
    };
    for (const id of config.dependencies ?? []) {
      addRoot(resolveDeclared(id));
    }
    const declaredRoots = config.space?.pocket ? pocketRootRefs(zone) : zone.resourceRefs ?? [];
    for (const ref of declaredRoots) {
      const known =
        baselineRefs.has(`${ref.id}@${ref.revision}`) ||
        (config.space?.pocket && this.drafts.get(worldId)?.roots.has(ref.id + '@' + ref.revision));
      let descriptor: Descriptor;
      if (options.actor && !known) {
        descriptor = this.content.exactPublishedDescriptor(options.actor, ref.id, ref.revision);
      } else {
        descriptor = this.content.exactDescriptorSystem(ref.id, ref.revision);
      }
      if (ref.sha256 && descriptor.sha256 !== ref.sha256) {
        throw badRequest(
          `Pinned resource digest mismatch for ${ref.id}@${ref.revision}`,
        );
      }
      addRoot(descriptor);
    }
    for (const id of zone.libraryRefs ?? []) {
      if (zone.resourceRefs?.some((ref) => ref.id === id)) continue;
      addRoot(resolveDeclared(id));
    }
    for (const entity of zone.entities) {
      const pin = entity.prefabRef;
      if (pin && !zone.resourceRefs?.some(r => r.id === pin.id && r.revision === pin.revision))
        throw badRequest('Unpinned prefab revision for ' + entity.id);
    }
    const serverRoots = uniqueRefs(serverRefs);
    const clientRoots = uniqueRefs(clientRefs);
    const serverClosure = this.closure(serverRoots, 'server');
    const clientClosure = this.closure(clientRoots, 'client');
    const all = uniqueDescriptors([...serverClosure.descriptors, ...clientClosure.descriptors]);
    const totalBytes = all.reduce((sum, d) => sum + (d.size ?? 0), 0);
    const clientBytes = clientClosure.descriptors.reduce((sum, d) => sum + (d.size ?? 0), 0);
    const clientProjections = serverRoots.flatMap((source) => {
      const projection = this.content.clientProjectionOf(source.id, source.revision);
      if (projection.id === source.id && projection.revision === source.revision) return [];
      const target = clientClosure.descriptors.find(
        (descriptor) =>
          descriptor.id === projection.id && descriptor.revision === projection.revision,
      );
      return target ? [{ source, target: reference(target) }] : [];
    });
    return {
      format: 1,
      worldId,
      revision: '',
      documentSha256: '',
      documentSize: 0,
      serverRoots,
      clientRoots,
      server: serverClosure.descriptors,
      client: clientClosure.descriptors,
      ...(clientProjections.length ? { clientProjections } : {}),
      engineDependencies: uniqueRefs([...serverClosure.engine, ...clientClosure.engine]),
      metrics: {
        resourceCount: serverClosure.descriptors.length,
        clientResourceCount: clientClosure.descriptors.length,
        totalBytes,
        clientBytes,
        revisionCount: new Set(
          all.map((d) => `${d.id}@${d.revision}`),
        ).size,
      },
    };
  }

  private setLegacyRefs(worldId: string, refs: readonly Ref[]) {
    const serialized = JSON.stringify(uniqueRefs(refs));
    const now = Date.now();
    const row = this.worldRow(worldId);
    if (!row) {
      this.db.run(
        'INSERT INTO world_environments(realm, id, created_at, updated_at, legacy_refs) VALUES (?,?,?,?,?)',
        [this.realm, worldId, now, now, serialized],
      );
    } else {
      this.db.run('UPDATE world_environments SET legacy_refs=?, updated_at=? WHERE realm=? AND id=?', [
        serialized,
        now,
        this.realm,
        worldId,
      ]);
      return;
    }
  }

  // Only placement identities and authorized roots are retained while a room is being edited.
  private drafts = new Map<
    string,
    { roots: Set<string>; placements: Set<string>; client: Descriptor[] }
  >();
  pocketDescriptors(id: string) {
    return this.drafts.get(id)?.client ?? this.bundleFor(id, 'published').manifest.client;
  }
  closePocket(id: string) {
    this.drafts.delete(id);
  }
  closeDraftsExcept(activeZones: ReadonlySet<string>) {
    for (const id of [...this.drafts.keys()]) {
      if (!activeZones.has(id)) this.drafts.delete(id);
    }
  }

  private validateSpace(
    zone: Zone,
    config: ZoneConfig,
    manifest: EnvironmentManifest,
    durable: boolean,
  ) {
    const space = config.space!;
    validatePocket(zone, space);
    const sources = new Map<string, Prefab>();
    for (const ref of manifest.engineDependencies) {
      const d = this.engineResources.find((d) => d.id === ref.id && d.revision === ref.revision);
      if (
        !d ||
        d.audience !== 'client' ||
        !['model', 'model-regions', 'rig-calibration', 'animation-profile', 'material', 'texture', 'binary', 'content'].includes(d.kind) ||
        (ref.sha256 && ref.sha256 !== d.sha256)
      )
        throw badRequest('Invalid engine dependency ' + ref.id);
    }
    const keyOf = (ref: Ref) => ref.id + '@' + ref.revision;
    const usedRoots = new Set(pocketRootRefs(zone).map(keyOf));
    for (const ref of zone.resourceRefs ?? []) {
      if (ref.id.startsWith('engine:')) continue;
      this.content.assertPassiveRevision(ref.id, ref.revision);
      if (durable && !usedRoots.has(keyOf(ref)))
        throw badRequest('Unreferenced pocket resource ' + ref.id + '@' + ref.revision);
      const descriptor = this.content.exactDescriptorSystem(ref.id, ref.revision);
      if (ref.sha256 && descriptor.sha256 !== ref.sha256)
        throw badRequest('Pinned resource digest mismatch for ' + ref.id);
    }
    const descriptors = new Map(manifest.server.map((d) => [d.id + '@' + d.revision, d]));
    const lib = { version: 1 as const, rpg: '' };
    for (const prefab of Object.values(zone.prefabs)) prefab.nodes.forEach(validatePassiveNode);
    for (const d of [...manifest.server, ...manifest.client]) {
      if (
        d.audience !== 'client' ||
        !['model', 'model-regions', 'rig-calibration', 'animation-profile', 'texture', 'material', 'prefab', 'binary', 'content', 'representation'].includes(
          d.kind,
        )
      )
        throw badRequest('Only passive client resources are allowed in pockets: ' + d.id);
      const key = d.id + '@' + d.revision;
      if (d.kind !== 'prefab' || sources.has(key)) continue;
      const { bytes } = this.content.readRevisionSystem(d.id, d.revision);
      const prefab = parsePrefabPayload(new TextDecoder().decode(bytes), d.id);
      prefab.nodes.forEach(validatePassiveNode);
      if (prefab.nodes.length > space.limits.entities)
        throw badRequest('Prefab exceeds pocket entity quota');
      sources.set(key, prefab);
    }
    exactPrefabs.set(lib, sources);
    rememberResourceLibraries(zone, [lib]);
    let expanded = 0,
      instances = 0;
    for (const ref of zone.resourceRefs ?? []) {
      const prefab = sources.get(ref.id + '@' + ref.revision);
      if (!prefab) continue;
      for (const group of instanceGroups(zone, ref.id, prefab.nodes[0].id, ref.revision)) {
        if (++instances > (space.limits.prefabInstances ?? space.limits.entities))
          throw badRequest('Pocket prefab instance quota exceeded');
        expanded += prefab.nodes.length;
        if (expanded > space.limits.entities) throw badRequest('Pocket entity quota exceeded');
        if (
          group.nodes.length !== prefab.nodes.length ||
          new Set(group.nodes.map((n) => n.template)).size !== prefab.nodes.length
        )
          throw badRequest('Incomplete prefab instance');
      }
    }
    const placements = new Map<string, Ref>();
    const validateBindings = (e: Zone['entities'][number]) => {
      validatePrefabPin(e, zone.resourceRefs);
      for (const pin of [e.prefabRef, e.meshRef, e.materialRef]) {
        if (!pin || pin.id.startsWith('engine:')) continue;
        const descriptor = descriptors.get(pin.id + '@' + pin.revision);
        if (!descriptor) throw badRequest('Missing pocket resource ' + pin.id);
        if (pin.sha256 && descriptor.sha256 !== pin.sha256)
          throw badRequest('Pinned resource digest mismatch for ' + pin.id);
      }
      const key = (ref: Ref) => JSON.stringify([e.id, ref.id, ref.revision]);
      if (e.prefab) validatePrefabEntity(zone, e);
      if (e.prefabRef) placements.set(key(e.prefabRef), e.prefabRef);
      const deps = e.prefabRef
        ? descriptors.get(e.prefabRef.id + '@' + e.prefabRef.revision)?.dependencies
        : undefined;
      for (const required of prefabResourceReferences({ name: e.name, nodes: [e] })) {
        if (required.id.startsWith('engine:')) {
          const d = this.engineResources.find((d) => d.id === required.id && d.kind === required.kind);
          if (!d || d.audience !== 'client' || d.capabilities?.gltf?.capabilities.renderable === false)
            throw badRequest('Unknown or unsuitable bundled resource ' + required.id);
          continue;
        }
        if (
          Object.hasOwn(zone.assets, required.id) ||
          zone.library.surfaces.some((s) => s.id === required.id)
        )
          continue;
        const direct = [e.meshRef, e.materialRef].find((r) => r?.id === required.id);
        const inherited = !direct && deps?.some((d) => d.id === required.id);
        const matches = (direct ? [direct] : inherited ? deps : zone.resourceRefs)?.filter(
          (r) =>
            r.id === required.id && descriptors.get(r.id + '@' + r.revision)?.kind === required.kind,
        );
        if (matches?.length !== 1)
          throw badRequest('Missing or ambiguous pocket resource ' + required.id);
        if (!inherited) placements.set(key(matches[0]), matches[0]);
      }
    };
    zone.entities.forEach(validateBindings);
    const synced = syncAllPrefabInstances(zone);
    const resolved = { ...zone, entities: synced.entities };
    resolved.entities.forEach(validateBindings);
    validatePocket(resolved, space);
    if (durable) checkPocketStart(resolved);
    return placements;
  }

  async validatePocketEdit(
    config: ZoneConfig,
    actor: ContentActor,
    bytes: Uint8Array<ArrayBuffer>,
    durable = false,
  ) {
    const space = config.space;
    if (!space?.pocket) throw badRequest('Not a pocket');
    if (space.limits.maxDocumentBytes && bytes.length > space.limits.maxDocumentBytes)
      throw badRequest('Pocket document quota exceeded');
    const zone = await decode(new Blob([bytes]));
    const prior = this.bundleFor(config.id, 'published');
    const original = await decode(new Blob([this.documentBytes(config.id, prior.revision).bytes]));
    if (
      zone.id !== config.id ||
      zone.dimension !== original.dimension ||
      JSON.stringify(zone.transitions) !== JSON.stringify(original.transitions) ||
      JSON.stringify(zone.terrain.grid) !== JSON.stringify(original.terrain.grid) ||
      JSON.stringify([zone.assets, zone.prefabs, zone.library]) !==
        JSON.stringify([original.assets, original.prefabs, original.library])
    )
      throw badRequest('Protected pocket template fields changed');
    if (!space.allowTerrain) {
      for (const field of ['heights', 'materials', 'resources', 'covers', 'effects'] as const) {
        if (!Buffer.from(zone.terrain[field].buffer).equals(Buffer.from(original.terrain[field].buffer)))
          throw badRequest('Terrain editing is disabled for this pocket');
      }
    }
    const previous =
      this.drafts.get(config.id)?.placements ??
      this.validateSpace(original, config, prior.manifest, false);
    const manifest = this.buildManifest(config.id, zone, config, { actor });
    const placements = this.validateSpace(zone, config, manifest, durable);
    for (const [key, ref] of placements) {
      if (!previous.has(key)) this.content.exactPublishedDescriptor(actor, ref.id, ref.revision);
    }
    if (!durable)
      this.drafts.set(config.id, {
        client: [...manifest.client],
        placements: new Set(placements.keys()),
        roots: new Set(pocketRootRefs(zone).map((ref) => ref.id + '@' + ref.revision)),
      });
  }

  async saveRevision(options: {
    worldId: string;
    bytes: Uint8Array<ArrayBuffer>;
    config: ZoneConfig;
    createdBy: string;
    actor?: ContentActor;
    legacyRefs?: Ref[];
    sourceKey?: string;
    onCommit?: () => void;
    setActiveIfMissing?: boolean;
    authorizeDeclared?: boolean;
  }): Promise<NodeWorldBundle> {
    const { worldId, bytes, config } = options;
    if (
      config.space?.pocket &&
      config.space.limits.maxDocumentBytes &&
      bytes.length > config.space.limits.maxDocumentBytes
    )
      throw badRequest('Pocket document quota exceeded');
    const docSha = digest(bytes);
    let zone: Zone;
    try {
      zone = await decode(new Blob([bytes]));
    } catch (error) {
      throw new GatewayError(400, 'invalid_world_document', (error as Error).message);
    }
    if (zone.id !== worldId) throw badRequest(`World ID mismatch: expected ${worldId}, got ${zone.id}`);
    const embeddedPolicy = evaluateZoneExportPolicy(zone, (ref) =>
      this.content.policyDescriptor(ref),
    );
    if (!embeddedPolicy.allowed) {
      const root = embeddedPolicy.blockers[0]?.path[0] ?? {
        id: resourceId(worldId),
        revision: 'world',
      };
      throw new GatewayError(
        400,
        'export_restricted',
        formatExportRejection(root, embeddedPolicy),
        embeddedPolicy.blockers.map(formatExportBlocker),
      );
    }
    if (options.legacyRefs) this.setLegacyRefs(worldId, options.legacyRefs);
    const manifest = this.buildManifest(worldId, zone, config, {
      actor: options.actor,
      legacyRefs: options.legacyRefs,
      authorizeDeclared: options.authorizeDeclared,
    });
    if (config.space?.pocket) this.validateSpace(zone, config, manifest, true);
    manifest.documentSha256 = docSha;
    manifest.documentSize = bytes.byteLength;
    manifest.revision = '';
    const environmentRevision = digest(
      `inkforge-environment-v1\u0000${docSha}\u0000${JSON.stringify(manifest)}`,
    );
    manifest.revision = environmentRevision;
    this.writeDocument(docSha, bytes);
    const existingRevision = this.revisionRow(worldId, environmentRevision);
    if (existingRevision) {
      const existingManifest = this.parseManifest(existingRevision);
      // Re-saving/reverting to an existing immutable document still republishes
      // that exact revision; active simulation stays on its current revision.
      const now = Date.now();
      this.db
        .transaction(() => {
          options.onCommit?.();
          if (!this.worldRow(worldId)) {
            this.db.run(
              'INSERT INTO world_environments(realm, id, created_at, updated_at, legacy_refs) VALUES (?,?,?,?,?)',
              [this.realm, worldId, now, now, JSON.stringify(uniqueRefs(options.legacyRefs ?? []))],
            );
          } else {
            this.db.run('UPDATE world_environments SET updated_at=? WHERE realm=? AND id=?', [
              now,
              this.realm,
              worldId,
            ]);
          }
          const pub = this.publicationRow(worldId);
          if (!pub) {
            this.db.run(
              'INSERT INTO world_publications(realm, world_id, published_revision, active_revision, updated_at) VALUES (?,?,?,?,?)',
              [
                this.realm,
                worldId,
                environmentRevision,
                options.setActiveIfMissing === false ? null : environmentRevision,
                now,
              ],
            );
          } else {
            this.db.run(
              'UPDATE world_publications SET published_revision=?, updated_at=? WHERE realm=? AND world_id=?',
              [environmentRevision, now, this.realm, worldId],
            );
          }
          if (options.sourceKey) {
            this.db.run(
              `INSERT INTO world_legacy_sources(realm, source_key, source_hash, revision, updated_at)
             VALUES (?,?,?,?,?)
             ON CONFLICT(realm, source_key) DO UPDATE SET
               source_hash=excluded.source_hash, revision=excluded.revision, updated_at=excluded.updated_at`,
              [this.realm, options.sourceKey, docSha, environmentRevision, now],
            );
          }
        })
        .immediate();
      return {
        worldId,
        revision: environmentRevision,
        documentSha256: docSha,
        documentSize: bytes.byteLength,
        manifest: existingManifest,
      };
    }
    const now = Date.now();
    const sequence =
      (this.db
        .query<{ n: number | null }, [string, string]>(
          'SELECT MAX(sequence) AS n FROM world_revisions WHERE realm=? AND world_id=?',
        )
        .get(this.realm, worldId)?.n ?? 0) + 1;
    this.db
      .transaction(() => {
        options.onCommit?.();
        if (!this.worldRow(worldId)) {
          this.db.run(
            'INSERT INTO world_environments(realm, id, created_at, updated_at, legacy_refs) VALUES (?,?,?,?,?)',
            [this.realm, worldId, now, now, JSON.stringify(uniqueRefs(options.legacyRefs ?? []))],
          );
        } else {
          this.db.run('UPDATE world_environments SET updated_at=? WHERE realm=? AND id=?', [
            now,
            this.realm,
            worldId,
          ]);
        }
        this.db.run(
          `INSERT INTO world_revisions
           (realm, world_id, revision, sequence, document_sha256, size, manifest, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
          [
            this.realm,
            worldId,
            environmentRevision,
            sequence,
            docSha,
            bytes.byteLength,
            JSON.stringify(manifest),
            options.createdBy,
            now,
          ],
        );
        const pub = this.publicationRow(worldId);
        if (!pub) {
          this.db.run(
            'INSERT INTO world_publications(realm, world_id, published_revision, active_revision, updated_at) VALUES (?,?,?,?,?)',
            [
              this.realm,
              worldId,
              environmentRevision,
              options.setActiveIfMissing === false ? null : environmentRevision,
              now,
            ],
          );
        } else {
          this.db.run(
            `UPDATE world_publications
           SET published_revision=?, active_revision=?, updated_at=?
           WHERE realm=? AND world_id=?`,
            [
              environmentRevision,
              pub.active_revision ?? (options.setActiveIfMissing === false ? null : environmentRevision),
              now,
              this.realm,
              worldId,
            ],
          );
        }
        if (options.sourceKey) {
          this.db.run(
            `INSERT INTO world_legacy_sources(realm, source_key, source_hash, revision, updated_at)
           VALUES (?,?,?,?,?)
           ON CONFLICT(realm, source_key) DO UPDATE SET
             source_hash=excluded.source_hash, revision=excluded.revision, updated_at=excluded.updated_at`,
            [this.realm, options.sourceKey, docSha, environmentRevision, now],
          );
        }
      })
      .immediate();
    return {
      worldId,
      revision: environmentRevision,
      documentSha256: docSha,
      documentSize: bytes.byteLength,
      manifest,
    };
  }

  activate(worldId: string, revision: string) {
    const row = this.revisionRow(worldId, revision);
    if (!row) throw notFound(`Unknown environment revision ${worldId}@${revision}`);
    this.db.run(
      'UPDATE world_publications SET active_revision=?, updated_at=? WHERE realm=? AND world_id=?',
      [revision, Date.now(), this.realm, worldId],
    );
  }

  private bundle(worldId: string, row: RevisionRow): NodeWorldBundle {
    return {
      worldId,
      revision: row.revision,
      documentSha256: row.document_sha256,
      documentSize: row.size,
      manifest: this.parseManifest(row),
    };
  }

  bundleFor(worldId: string, mode: 'current' | 'published' | string = 'current'): NodeWorldBundle {
    const pub = this.publicationRow(worldId);
    if (!pub) throw notFound('World not found');
    const revision =
      mode === 'current'
        ? pub.active_revision ?? pub.published_revision
        : mode === 'published'
          ? pub.published_revision
          : mode;
    const row = this.revisionRow(worldId, revision);
    if (!row) throw notFound('World revision not found');
    return this.bundle(worldId, row);
  }

  documentBytes(worldId: string, revision: string): { bytes: Uint8Array<ArrayBuffer>; bundle: NodeWorldBundle } {
    const row = this.revisionRow(worldId, revision);
    if (!row) throw notFound('World revision not found');
    const bundle = this.bundle(worldId, row);
    return { bytes: this.readDocument(row.document_sha256), bundle };
  }

  summaries(): NodeWorldSummary[] {
    const rows = this.db
      .query<PublicationRow, [string]>('SELECT * FROM world_publications WHERE realm=?')
      .all(this.realm);
    return rows.map((row) => {
      const count =
        this.db
          .query<{ n: number }, [string, string]>(
            'SELECT COUNT(*) AS n FROM world_revisions WHERE realm=? AND world_id=?',
          )
          .get(this.realm, row.world_id)?.n ?? 0;
      return {
        id: row.world_id,
        publishedRevision: row.published_revision,
        ...(row.active_revision ? { activeRevision: row.active_revision } : {}),
        revisionCount: count,
      };
    });
  }

  has(worldId: string): boolean {
    return Boolean(this.publicationRow(worldId));
  }

  /** Verify an exact resource revision is part of the environment closure. */
  assertResourceInEnvironment(worldId: string, revision: string, resource: Ref): Descriptor {
    const row = this.revisionRow(worldId, revision);
    if (!row) throw notFound('World revision not found');
    const manifest = this.parseManifest(row);
    const descriptor = [...manifest.server, ...manifest.client].find(
      (entry) =>
        entry.id === resource.id &&
        entry.revision === resource.revision &&
        (!resource.sha256 || entry.sha256 === resource.sha256),
    );
    if (!descriptor) {
      throw forbidden(
        `Resource ${resource.id}@${resource.revision} is not in environment ${worldId}@${revision}`,
      );
    }
    return descriptor;
  }

  /**
   * Migrate legacy pack resources and authored world files into the gateway
   * repository. Source files are read-only; repeated runs are idempotent and
   * reuse unchanged revisions.
   */
  async migrateLegacy(options: {
    assetsDir: string;
    worldsDir: string;
    zones: readonly ZoneConfig[];
  }): Promise<{
    packs: number;
    resources: number;
    worlds: number;
    diagnostics: string[];
  }> {
    const diagnostics: string[] = [];
    const samplePath = join(options.worldsDir, '.vale-sample.json');
    const managed: Record<string, string> = existsSync(samplePath)
      ? JSON.parse(readFileSync(samplePath, 'utf8'))
      : {};
    const resourceById = new Map<string, Descriptor>();
    let packCount = 0;
    if (existsSync(options.assetsDir)) {
      const entries = readdirSync(options.assetsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      type LoadedPack = { name: string; pack: Collection };
      const loaded: LoadedPack[] = [];
      const providerByResource = new Map<string, number>();
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = join(options.assetsDir, entry.name);
        const isPackDir =
          entry.isDirectory() &&
          (existsSync(join(full, 'pack.yaml')) || existsSync(join(full, 'manifest.json')));
        if (!isPackDir && !(entry.isFile() && entry.name.toLowerCase().endsWith('.zip'))) continue;
        try {
          const pack = await openAssetPack(full, { allowServer: true });
          const idx = loaded.length;
          loaded.push({ name: entry.name, pack });
          for (const descriptor of pack.catalog.resources) {
            if (!providerByResource.has(descriptor.id)) providerByResource.set(descriptor.id, idx);
          }
        } catch (error) {
          diagnostics.push(`Pack ${entry.name}: ${(error as Error).message}`);
        }
      }
      // Topologically order packs so cross-pack resource dependencies import after their providers.
      const ordered: LoadedPack[] = [];
      const visitState = new Uint8Array(loaded.length); // 0=unvisited, 1=visiting, 2=done
      const visitPack = (index: number, stack: string[]) => {
        if (visitState[index] === 2) return;
        const item = loaded[index]!;
        if (visitState[index] === 1) {
          diagnostics.push(
            `Pack ${item.name}: cyclic cross-pack dependency (${[...stack, item.name].join(' -> ')})`,
          );
          return;
        }
        visitState[index] = 1;
        const nextStack = [...stack, item.name];
        const deps = new Set<number>();
        for (const descriptor of item.pack.catalog.resources) {
          for (const dep of descriptor.dependencies) {
            if (dep.id.startsWith('engine:')) continue;
            const provider = providerByResource.get(dep.id);
            if (provider !== undefined && provider !== index) deps.add(provider);
          }
        }
        for (const depIndex of [...deps].sort((a, b) => a - b)) {
          visitPack(depIndex, nextStack);
        }
        visitState[index] = 2;
        ordered.push(item);
      };
      for (let i = 0; i < loaded.length; i++) visitPack(i, []);

      for (const item of ordered) {
        try {
          packCount++;
          const imported = await this.importPack(item.pack, item.name, resourceById);
          for (const descriptor of imported.descriptors) {
            resourceById.set(descriptor.id, descriptor);
          }
        } catch (error) {
          diagnostics.push(`Pack ${item.name}: ${(error as Error).message}`);
        }
      }
    }
    let worlds = 0;
    for (const zone of options.zones) {
      // A legacy pocket file is a one-time seed. Never republish it over later edits.
      if (zone.space?.pocket && this.has(zone.id)) continue;
      const file = resolve(options.worldsDir, zone.file);
      if (!existsSync(file)) continue;
      try {
        const raw = new Uint8Array(readFileSync(file));
        const bytes = new Uint8Array(raw.byteLength);
        bytes.set(raw);
        const decoded = await decode(new Blob([bytes]));
        const legacy: Ref[] = [];
        for (const id of [...(zone.dependencies ?? []), ...(decoded.libraryRefs ?? [])]) {
          // Pack files are import sources, not automatic environment dependencies.
          // Only resources actually referenced by the environment enter its manifest.
          const descriptor = resourceById.get(id);
          if (descriptor) legacy.push(reference(descriptor));
          else {
            diagnostics.push(
              `World ${zone.id}: referenced resource "${id}" was not found in migrated packs`,
            );
          }
        }
        const sourceKey = `world:${zone.id}`;
        const prior = this.db
          .query<{ source_hash: string; revision: string }, [string, string]>(
            'SELECT source_hash, revision FROM world_legacy_sources WHERE realm=? AND source_key=?',
          )
          .get(this.realm, sourceKey);
        const docSha = digest(bytes);
        const legacyRefs = uniqueRefs(legacy);
        const storedLegacy = this.worldRow(zone.id)?.legacy_refs;
        if (
          prior?.source_hash === docSha &&
          storedLegacy === JSON.stringify(legacyRefs) &&
          this.revisionRow(zone.id, prior.revision)
        ) {
          worlds++;
          continue;
        }
        // Only advance a stock world still following its previous import. An
        // authored publication or a deliberately pinned revision takes priority.
        const stock = managed['worlds/' + zone.file] === docSha;
        const pub = this.publicationRow(zone.id);
        if (stock && pub && (!prior || pub.published_revision !== prior.revision ||
            pub.active_revision !== prior.revision)) {
          diagnostics.push('Preserved edited or pinned sample world: ' + zone.id);
          continue;
        }
        const imported = await this.saveRevision({
          worldId: zone.id,
          bytes,
          config: zone,
          createdBy: 'legacy-migration',
          legacyRefs: uniqueRefs(legacy),
          sourceKey,
          authorizeDeclared: true,
          setActiveIfMissing: true,
        });
        if (stock && pub) this.activate(zone.id, imported.revision);
        worlds++;
      } catch (error) {
        diagnostics.push(`World ${zone.id}: ${(error as Error).message}`);
      }
    }
    return {
      packs: packCount,
      resources: resourceById.size,
      worlds,
      diagnostics,
    };
  }

  private async importPack(
    pack: Collection,
    packName: string,
    externalResources?: ReadonlyMap<string, Descriptor>,
  ): Promise<{ descriptors: Descriptor[] }> {
    const byOriginal = new Map<string, { ref: Ref; descriptor: Descriptor; projection?: Descriptor }>();
    const order: ResourceId[] = [];
    const visiting = new Set<ResourceId>();
    const visited = new Set<ResourceId>();
    const visit = (id: ResourceId) => {
      if (byOriginal.has(id) || visited.has(id) || visiting.has(id)) return;
      const descriptor = pack.catalog.resources.find((entry) => entry.id === id);
      if (!descriptor) return;
      visiting.add(id);
      for (const dep of descriptor.dependencies) {
        if (dep.id.startsWith('engine:')) continue;
        const local = pack.catalog.resources.find((entry) => entry.id === dep.id);
        if (local) visit(local.id);
      }
      visiting.delete(id);
      visited.add(id);
      order.push(id);
    };
    for (const descriptor of pack.catalog.resources) visit(descriptor.id);
    const items = [];
    for (const id of order) {
      const descriptor = pack.catalog.resources.find((entry) => entry.id === id)!;
      if (descriptor.kind === 'zone') continue;
      const bytes = await (await pack.read(descriptor)).arrayBuffer();
      const dependencies: Ref[] = [];
      for (const dep of descriptor.dependencies) {
        if (dep.id.startsWith('engine:')) {
          dependencies.push(dep);
          continue;
        }
        if (pack.catalog.resources.some((entry) => entry.id === dep.id)) {
          dependencies.push(dep);
        } else {
          const external = externalResources?.get(dep.id);
          if (external) {
            dependencies.push(reference(external));
          } else {
            throw Error(`Unresolved pack dependency ${dep.id} for ${descriptor.id}`);
          }
        }
      }
      items.push({
        sourceKey: `pack:${packName}:${descriptor.id}`,
        id: descriptor.id,
        kind: descriptor.kind,
        audience: descriptor.audience,
        bytes: new Uint8Array(bytes) as Uint8Array<ArrayBuffer>,
        dependencies,
        ...(descriptor.restrictions?.length ? { restrictions: descriptor.restrictions } : {}),
        ...(descriptor.restrictionProvenance?.length
          ? { restrictionProvenance: descriptor.restrictionProvenance }
          : {}),
        visibility: 'public' as const,
      });
    }
    const imported = await this.content.importLegacyPack(items);
    for (const [id, result] of imported) {
      byOriginal.set(id, {
        ref: reference(result.descriptor),
        descriptor: result.descriptor,
        ...(result.projection ? { projection: result.projection } : {}),
      });
    }
    return { descriptors: [...byOriginal.values()].map((entry) => entry.descriptor) };
  }
}
