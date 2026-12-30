import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  contentResourceId,
  parseResourceRestrictions,
  reference,
  sha256,
  validateCatalog,
  type Descriptor,
  type ResourceRestriction,
  type ResourceRestrictionProvenance,
} from './catalog.ts';
import {
  ENGINE_CONTENT_ID,
  ENGINE_CONTENT_PUBLISHER,
  computeEngineContentRevision,
  inspectEngineContent,
  parseEngineContentIndex,
  parseEngineContentIndexText,
  type EngineContentIndex,
  type EngineContentResourceMetadata,
} from './engineContent.ts';

export const MAX_ENGINE_CONTENT_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_ENGINE_CONTENT_RESOURCES = 4096;

type PendingResource = {
  relativePath: string;
  id: Descriptor['id'];
  size: number;
  sha256: string;
  inspection: ReturnType<typeof inspectEngineContent>;
};

export interface EngineContentBuildOptions {
  sourceDir?: string;
  /** Optional generated index path; avoided when scanning sourceDir recursively. */
  outputFile?: string;
  /**
   * Operator-declared restrictions keyed by resource ID or relative path.
   * Bundled engine content is operator-owned shared content.
   */
  restrictions?: Readonly<Record<string, readonly ResourceRestriction[]>>;
}

export interface EngineContentWriteResult {
  index: EngineContentIndex;
  outputFile: string;
  changed: boolean;
}

function posixPath(value: string) {
  return value.split(sep).join('/');
}

function compareAscii(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Build the deterministic engine content index from a recursive source
 * directory. Files are discovered without explicit registration; hidden entries,
 * the output index itself and unsupported path names are rejected or excluded.
 */
export async function buildEngineContentIndex(
  options: EngineContentBuildOptions = {},
): Promise<EngineContentIndex> {
  const source = resolve(options.sourceDir ?? 'public/content');
  const outputRaw = options.outputFile ? resolve(options.outputFile) : undefined;
  const output = outputRaw ? await realpath(outputRaw).catch(() => outputRaw) : undefined;
  const samePath = (a: string, b: string) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!existsSync(source)) {
    const metadata: Record<string, EngineContentResourceMetadata> = {};
    const catalogMeta = {
      publisher: ENGINE_CONTENT_PUBLISHER,
      access: { visibility: 'public' as const },
    };
    const revision = await computeEngineContentRevision([], metadata, catalogMeta);
    return {
      schema: 1,
      catalog: {
        format: 1,
        id: ENGINE_CONTENT_ID,
        revision,
        requires: [],
        resources: [],
        ...catalogMeta,
      },
      metadata,
    };
  }
  const base = await realpath(source);
  const pending: PendingResource[] = [];
  const seen = new Set<string>();

  async function walk(dir: string, relDir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => compareAscii(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        throw Error(`Engine content symbolic links are not supported: ${rel}`);
      }
      if (output && samePath(await realpath(full).catch(() => full), output)) continue;
      const normalized = posixPath(relative(base, full));
      if (normalized === '..' || normalized.startsWith('../')) {
        throw Error(`Engine content path escapes source directory: ${rel}`);
      }
      if (info.isDirectory()) {
        await walk(full, normalized);
        continue;
      }
      if (!info.isFile()) {
        throw Error(`Unsupported engine content entry: ${rel}`);
      }
      if (pending.length >= MAX_ENGINE_CONTENT_RESOURCES) {
        throw Error(`Engine content exceeds ${MAX_ENGINE_CONTENT_RESOURCES} resources`);
      }
      if (info.size > MAX_ENGINE_CONTENT_FILE_BYTES) {
        throw Error(
          `Engine content file exceeds ${MAX_ENGINE_CONTENT_FILE_BYTES} bytes: ${normalized}`,
        );
      }
      if (seen.has(normalized)) throw Error(`Duplicate engine content path: ${normalized}`);
      seen.add(normalized);
      let id: Descriptor['id'];
      try {
        id = contentResourceId(normalized);
      } catch {
        throw Error(
          `Engine content path "${normalized}" is not a valid resource path; ` +
            'use [A-Za-z0-9._-] path segments and filenames',
        );
      }
      const bytes = new Uint8Array(await readFile(full));
      const digest = await sha256(new Blob([bytes]));
      let inspection;
      try {
        inspection = inspectEngineContent(normalized, bytes);
      } catch (error) {
        throw Error(`Engine content indexing failed for ${normalized}: ${(error as Error).message}`);
      }
      pending.push({ relativePath: normalized, id, size: bytes.byteLength, sha256: digest, inspection });
    }
  }

  await walk(base, '');
  pending.sort((a, b) => compareAscii(a.relativePath, b.relativePath));
  const byPath = new Map(pending.map((item) => [item.relativePath, item]));
  const restrictions = options.restrictions ?? {};
  const knownPaths = new Set(pending.flatMap((item) => [item.relativePath, item.id]));
  for (const key of Object.keys(restrictions)) {
    if (!knownPaths.has(key)) throw Error(`Unknown engine content restriction target: ${key}`);
  }
  const metadata: Record<string, EngineContentResourceMetadata> = {};
  const descriptors: Descriptor[] = [];
  for (const item of pending) {
    const dependencies = item.inspection.dependencies.map((relativePath) => {
      const target = byPath.get(relativePath);
      if (!target) {
        throw Error(
          `Engine content dependency missing: ${item.relativePath} references "${relativePath}"`,
        );
      }
      if (target.relativePath === item.relativePath) {
        throw Error(`Engine content self-dependency: ${item.relativePath}`);
      }
      return reference({
        id: target.id,
        revision: target.sha256,
        sha256: target.sha256,
      });
    });
    dependencies.sort((a, b) => compareAscii(a.id, b.id));
    if (new Set(dependencies.map((dep) => dep.id)).size !== dependencies.length) {
      throw Error(`Duplicate engine content dependency in ${item.relativePath}`);
    }
    const capabilities = {
      format: item.inspection.format,
      mediaType: item.inspection.mediaType,
      ...(item.inspection.gltf ? { gltf: item.inspection.gltf } : {}),
    };
    const declared = parseResourceRestrictions(
      restrictions[item.id] ?? restrictions[item.relativePath],
      `restrictions for ${item.id}`,
    );
    const restrictionProvenance: ResourceRestrictionProvenance[] | undefined = declared?.map(
      (restriction) => ({
        restriction,
        authority: 'operator' as const,
        source: ENGINE_CONTENT_ID,
      }),
    );
    const descriptor: Descriptor = Object.freeze({
      id: item.id,
      revision: item.sha256,
      sha256: item.sha256,
      kind: item.inspection.kind,
      audience: 'client',
      size: item.size,
      dependencies: Object.freeze(dependencies),
      capabilities,
      ...(declared?.length ? { restrictions: declared } : {}),
      ...(restrictionProvenance?.length ? { restrictionProvenance } : {}),
    });
    descriptors.push(descriptor);
    metadata[item.id] = {
      sha256: item.sha256,
      revision: item.sha256,
      ...capabilities,
    };
  }
  const catalogMeta = {
    publisher: ENGINE_CONTENT_PUBLISHER,
    access: { visibility: 'public' as const },
  };
  const revision = await computeEngineContentRevision(descriptors, metadata, catalogMeta);
  const catalog = validateCatalog({
    format: 1,
    id: ENGINE_CONTENT_ID,
    revision,
    requires: [],
    resources: descriptors,
    ...catalogMeta,
  });
  return parseEngineContentIndex({ schema: 1, catalog, metadata });
}

/** Generate the engine content index, writing only when its canonical JSON changes. */
export async function writeEngineContentIndex(
  options: EngineContentBuildOptions & { outputFile: string },
): Promise<EngineContentWriteResult> {
  const index = await buildEngineContentIndex(options);
  const outputFile = resolve(options.outputFile);
  await mkdir(dirname(outputFile), { recursive: true });
  const next = JSON.stringify(index, null, 2) + '\n';
  let existing: string | undefined;
  try {
    existing = await readFile(outputFile, 'utf8');
  } catch {
    existing = undefined;
  }
  const changed = existing !== next;
  if (changed) {
    const temporary = `${outputFile}.${process.pid}.tmp`;
    await writeFile(temporary, next, 'utf8');
    await rename(temporary, outputFile);
  }
  return { index, outputFile, changed };
}

export async function readEngineContentIndexFile(path: string): Promise<EngineContentIndex> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw Error(`Engine content index unavailable at ${path}: ${(error as Error).message}`);
  }
  return parseEngineContentIndexText(text);
}

/** Resolve the packaged server metadata index path next to the executable. */
export function serverEngineContentIndexPath(installDir: string): string {
  return join(installDir, 'content', 'index.json');
}
