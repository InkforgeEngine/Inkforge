import { existsSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative } from 'node:path';
import { parse } from 'yaml';
import {
  checkExternalNamespaces,
  collection,
  mergeResourceRestrictions,
  normalizeResourceRestrictions,
  reference,
  sha256,
  validateCatalog,
  type Audience,
  type Collection,
  type CollectionAccess,
  type Descriptor,
  type Draft,
  type Ref,
  type ResourceId,
  type ResourceRestrictionProvenance,
} from './catalog';
import { verifyDescriptorCapabilities } from './capabilities';
import { parseLibrary, resolvePackLibrary } from '../engine/gameplay/library';
import { openPack } from './zip';

const MAX_MEMBER_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RESOURCES = 4096;

type PackYamlSource = Omit<Draft, 'data' | 'audience'> & {
  file: string;
  audience?: Audience;
  noExport?: unknown;
  'no-export'?: unknown;
};
type PackYamlDoc = Ref & {
  requires?: Ref[];
  publisher?: string;
  title?: string;
  description?: string;
  access?: CollectionAccess;
  restrictions?: unknown;
  noExport?: unknown;
  'no-export'?: unknown;
  resources: PackYamlSource[];
};

export type OpenPackOptions = {
  /** Allow `audience: 'server'` script and library resources (for server-side `assets/` loading). */
  allowServer?: boolean;
};

async function resolveSafeMember(base: string, rel: string): Promise<{ path: string; size: number }> {
  if (
    typeof rel !== 'string' ||
    !rel ||
    isAbsolute(rel) ||
    rel.includes(':') ||
    /[\\\x00-\x1f]/.test(rel) ||
    rel.split('/').some((p) => !p || p === '.' || p === '..')
  ) {
    throw Error('Invalid pack member path: ' + String(rel));
  }
  const path = await realpath(join(base, rel));
  const local = relative(base, path);
  if (local.startsWith('..') || isAbsolute(local)) {
    throw Error('Pack member outside source folder: ' + rel);
  }
  const info = await stat(path);
  if (!info.isFile()) throw Error('Pack member is not a file: ' + rel);
  if (info.size > MAX_MEMBER_BYTES) throw Error('Pack member too large: ' + rel);
  return { path, size: info.size };
}

/**
 * Open a loose directory asset pack containing either `pack.yaml` (source layout)
 * or `manifest.json` (published/extracted layout). Reads bytes lazily on demand.
 */
export async function openDirectoryPack(
  folder: string,
  options: OpenPackOptions = {},
): Promise<Collection> {
  const base = await realpath(folder);
  const packYamlPath = join(base, 'pack.yaml');
  const manifestPath = join(base, 'manifest.json');
  const hasYaml = existsSync(packYamlPath);
  const hasManifest = existsSync(manifestPath);
  if (hasYaml && hasManifest) {
    throw Error(`Asset folder contains both pack.yaml and manifest.json: ${folder}`);
  }
  if (!hasYaml && !hasManifest) {
    throw Error(`Asset folder must contain pack.yaml or manifest.json: ${folder}`);
  }

  if (hasYaml) {
    const meta = await resolveSafeMember(base, 'pack.yaml');
    if (meta.size > MAX_MANIFEST_BYTES) throw Error('pack.yaml exceeds 1 MiB limit');
    const doc = parse(await Bun.file(meta.path).text(), { maxAliasCount: 50 }) as PackYamlDoc;
    if (!doc || !Array.isArray(doc.resources) || doc.resources.length > MAX_RESOURCES) {
      throw Error('Invalid pack.yaml structure');
    }
    const packRestrictions =
      normalizeResourceRestrictions(
        doc.restrictions,
        doc.noExport ?? doc['no-export'],
        `pack ${doc.id} restrictions`,
      ) ?? [];
    const members = new Map<ResourceId, string>();
    const preloaded = new Map<ResourceId, Blob>();
    const descriptors: Descriptor[] = [];
    for (const entry of doc.resources) {
      const { file, ...item } = entry;
      const memberNoExport = item.noExport ?? item['no-export'];
      if (
        memberNoExport === false &&
        packRestrictions.includes('export')
      ) {
        throw Error(
          `Pack resource ${item.id} cannot override mandatory pack restriction export`,
        );
      }
      const restrictions = mergeResourceRestrictions(
        packRestrictions,
        normalizeResourceRestrictions(
          item.restrictions,
          memberNoExport,
          `restrictions for ${item.id}`,
        ),
      );
      const restrictionProvenance: ResourceRestrictionProvenance[] | undefined = restrictions?.map(
        (restriction) => ({
          restriction,
          authority: 'pack' as const,
          source: doc.id,
        }),
      );
      const audience: Audience = item.audience ?? 'client';
      if (item.kind === 'zone') throw Error('Zones are not permitted in asset packs');
      if (audience === 'server' && !options.allowServer) {
        throw Error('Only client assets are permitted in asset packs');
      }
      const resolved = await resolveSafeMember(base, file);
      let data: Blob;
      const ref = reference(item);
      if (item.kind === 'library') {
        const libRaw = await Bun.file(resolved.path).text();
        const lib = parseLibrary(libRaw);
        const relDir = posix.dirname(file.replaceAll('\\', '/'));
        const resolvedLib = await resolvePackLibrary(lib, async (subPath) => {
          const joined = relDir === '.' ? subPath : posix.join(relDir, subPath);
          const sub = await resolveSafeMember(base, joined);
          return Bun.file(sub.path).text();
        });
        data = new Blob([JSON.stringify(resolvedLib)]);
        preloaded.set(ref.id, data);
      } else {
        data = new Blob([await Bun.file(resolved.path).arrayBuffer()]);
      }
      const capabilities = await verifyDescriptorCapabilities(
        { id: ref.id, kind: item.kind, capabilities: item.capabilities },
        data,
      );
      const digest = await sha256(data);
      members.set(ref.id, resolved.path);
      descriptors.push({
        ...ref,
        kind: item.kind,
        audience,
        dependencies: item.dependencies ?? [],
        ...(capabilities ? { capabilities } : {}),
        ...(restrictions?.length ? { restrictions } : {}),
        ...(restrictionProvenance?.length ? { restrictionProvenance } : {}),
        size: data.size,
        sha256: digest,
      });
    }
    const catalog = validateCatalog({
      format: 1,
      id: doc.id,
      revision: doc.revision,
      requires: doc.requires ?? [],
      resources: descriptors,
      ...(doc.publisher !== undefined ? { publisher: doc.publisher } : {}),
      ...(doc.title !== undefined ? { title: doc.title } : {}),
      ...(doc.description !== undefined ? { description: doc.description } : {}),
      ...(doc.access !== undefined ? { access: doc.access } : {}),
    });
    checkExternalNamespaces(catalog);
    return collection(catalog, async (d) => {
      const cached = preloaded.get(d.id);
      if (cached) return cached;
      return new Blob([await Bun.file(members.get(d.id)!).arrayBuffer()]);
    });
  }

  const meta = await resolveSafeMember(base, 'manifest.json');
  if (meta.size > MAX_MANIFEST_BYTES) throw Error('manifest.json exceeds 1 MiB limit');
  const raw = JSON.parse(await Bun.file(meta.path).text());
  const catalog = validateCatalog(raw);
  checkExternalNamespaces(catalog);
  const members = new Map<ResourceId, string>();
  const used = new Set<string>();
  for (const [i, d] of catalog.resources.entries()) {
    if (d.kind === 'zone' || d.audience !== 'client') {
      throw Error('Asset packs only accept client resources');
    }
    const rel = raw.resources[i]?.file;
    const resolved = await resolveSafeMember(base, rel);
    if (used.has(resolved.path) || d.size !== resolved.size) {
      throw Error('Invalid pack index for ' + d.id);
    }
    used.add(resolved.path);
    members.set(d.id, resolved.path);
  }
  return collection(catalog, async (d) => new Blob([await Bun.file(members.get(d.id)!).arrayBuffer()]));
}

/** Open either a `.zip` asset pack or a loose directory pack (`pack.yaml` or `manifest.json`). */
export async function openAssetPack(path: string, options: OpenPackOptions = {}): Promise<Collection> {
  const info = await stat(path);
  if (info.isDirectory()) return openDirectoryPack(path, options);
  return openPack(new Blob([await Bun.file(path).arrayBuffer()]));
}

/**
 * Recursively discover `.zip` packs and loose asset directories (`pack.yaml` or `manifest.json`)
 * under `assetsDir`. Hidden entries (starting with `.`) are skipped.
 */
export async function discoverAssetDirectory(
  assetsDir: string,
  options: OpenPackOptions = {},
): Promise<Collection[]> {
  if (!existsSync(assetsDir)) return [];
  const discovered: Collection[] = [];
  const seenIds = new Set<string>();

  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (existsSync(join(full, 'pack.yaml')) || existsSync(join(full, 'manifest.json'))) {
          const pack = await openDirectoryPack(full, options);
          if (seenIds.has(pack.catalog.id)) {
            throw Error(`Duplicate asset catalog ID "${pack.catalog.id}" in ${full}`);
          }
          seenIds.add(pack.catalog.id);
          discovered.push(pack);
        } else {
          await walk(full);
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
        const pack = await openPack(new Blob([await Bun.file(full).arrayBuffer()]));
        if (seenIds.has(pack.catalog.id)) {
          throw Error(`Duplicate asset catalog ID "${pack.catalog.id}" in ${full}`);
        }
        seenIds.add(pack.catalog.id);
        discovered.push(pack);
      }
    }
  }

  await walk(assetsDir);
  return orderCollections(discovered);
}

/** Topologically sort collections by `catalog.requires`, verifying revisions and detecting cycles. */
export function orderCollections(
  collections: readonly Collection[],
  preloadedIds: readonly string[] = ['engine:foundation', 'engine:content'],
): Collection[] {
  const byId = new Map<string, Collection>();
  for (const col of collections) {
    if (byId.has(col.catalog.id)) {
      throw Error(`Duplicate asset catalog ID "${col.catalog.id}"`);
    }
    byId.set(col.catalog.id, col);
  }
  const preloaded = new Set(preloadedIds);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: Collection[] = [];

  function visit(col: Collection) {
    const id = col.catalog.id;
    if (visited.has(id)) return;
    if (visiting.has(id)) throw Error(`Cyclic collection dependency involving "${id}"`);
    visiting.add(id);
    for (const req of col.catalog.requires) {
      if (preloaded.has(req.id)) continue;
      const target = byId.get(req.id);
      if (!target) {
        throw Error(`Collection "${id}" requires missing collection "${req.id}@${req.revision}"`);
      }
      if (target.catalog.revision !== req.revision) {
        throw Error(
          `Collection "${id}" requires "${req.id}@${req.revision}" but found revision "${target.catalog.revision}"`,
        );
      }
      visit(target);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(col);
  }

  for (const col of collections) visit(col);
  return ordered;
}
