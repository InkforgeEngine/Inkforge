import {
  collection,
  deriveModelCapabilities,
  reference,
  relativeContentPath,
  resourceId,
  sha256,
  validateCatalog,
  validateResourceCapabilities,
  contentPath,
  type Catalog,
  type Collection,
  type Descriptor,
  type Kind,
  type Ref,
  type ResourceCapabilities,
  type ResourceClipMetadata,
  type ResourceFormat,
  type ResourceGltfCounts,
  type ResourceGltfMetadata,
  type ResourceId,
  type ResourceModelCapabilities,
} from './catalog.ts';
import type { Resources } from './resolver';

export const ENGINE_CONTENT_ID = 'engine:content' as const;
export const ENGINE_CONTENT_INDEX_PATH = 'content.index.json' as const;
export const ENGINE_CONTENT_PUBLISHER = 'inkforge' as const;

export type EngineContentFormat = Exclude<ResourceFormat, 'yam'>;
export type EngineContentClipMetadata = ResourceClipMetadata;
export type EngineContentModelCapabilities = ResourceModelCapabilities;
export type EngineContentGltfMetadata = ResourceGltfMetadata;
export type EngineContentResourceMetadata = ResourceCapabilities & {
  readonly sha256: string;
  readonly revision: string;
};
export type EngineContentCounts = ResourceGltfCounts;

export interface EngineContentIndex {
  readonly schema: 1;
  readonly catalog: Catalog;
  readonly metadata: Readonly<Record<string, EngineContentResourceMetadata>>;
}

export interface EngineContentRuntime {
  readonly index: EngineContentIndex;
  readonly collection: Collection;
  readonly ref: Ref;
}

export interface EngineContentInspection {
  readonly kind: Extract<Kind, 'model' | 'texture' | 'binary' | 'content'>;
  readonly format: EngineContentFormat;
  readonly mediaType: string;
  readonly gltf?: EngineContentGltfMetadata;
  /** Relative paths (without the `engine:` namespace), sorted and unique. */
  readonly dependencies: readonly string[];
}

type GltfDocument = Record<string, unknown>;
type JsonRecord = Record<string, unknown>;

const MAX_METADATA_STRINGS = 1024;

function record(value: unknown, label: string): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Error(`Invalid ${label}`);
  }
  return value as JsonRecord;
}

function objectValue(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw Error(`Invalid ${label}`);
  }
  return value;
}

function optionalArray(value: unknown, label: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error(`Invalid ${label}`);
  return value;
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_METADATA_STRINGS)
    throw Error(`Invalid ${label}`);
  if (value.some((entry) => typeof entry !== 'string' || entry.length > 256))
    throw Error(`Invalid ${label}`);
  return [...value] as string[];
}

function validateDataUri(uri: string, owner: string, label: string) {
  const comma = uri.indexOf(',');
  if (!uri.startsWith('data:') || comma < 5) {
    throw Error(`Malformed embedded data URI in ${owner} (${label})`);
  }
  const header = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  if (!/^[a-zA-Z0-9!#$&^_.+-]+(?:\/[a-zA-Z0-9!#$&^_.+-]+)?(?:;[a-zA-Z0-9!#$&^_.+-]+=[^;,]+)*(?:;base64)?$/i.test(header)) {
    throw Error(`Unsupported embedded data URI in ${owner} (${label})`);
  }
  if (/;base64$/i.test(header)) {
    const cleaned = payload.replace(/\s/g, '');
    if (
      cleaned.length % 4 === 1 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) ||
      (payload.trim() !== payload && payload.trim().length !== payload.length)
    ) {
      throw Error(`Malformed base64 data URI in ${owner} (${label})`);
    }
  } else if (!payload || /[\u0000-\u001f]/.test(payload)) {
    throw Error(`Malformed embedded data URI in ${owner} (${label})`);
  }
}

/**
 * Resolve a relative glTF dependency URI to a path inside the engine content
 * source directory. Remote URLs, absolute paths, query/hash suffixes and any
 * directory escape are rejected with the source asset in the diagnostic.
 */
export function resolveContentDependency(
  uri: string,
  ownerRelativePath: string,
  label = 'dependency',
): string {
  if (typeof uri !== 'string' || !uri) {
    throw Error(`Empty ${label} URI in engine content asset ${ownerRelativePath}`);
  }
  if (uri.startsWith('data:')) {
    validateDataUri(uri, ownerRelativePath, label);
    return '';
  }
  if (
    uri.includes('\0') ||
    uri.includes('\\') ||
    uri.includes('?') ||
    uri.includes('#') ||
    uri.startsWith('/') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri) ||
    uri.startsWith('//')
  ) {
    throw Error(
      `Unsupported external ${label} URI "${uri}" in engine content asset ${ownerRelativePath}; ` +
        'only relative paths and embedded data URIs are allowed',
    );
  }
  const ownerParts = ownerRelativePath.split('/');
  ownerParts.pop();
  const parts = [...ownerParts];
  for (const rawPart of uri.split('/')) {
    let part: string;
    try {
      part = decodeURIComponent(rawPart);
    } catch {
      throw Error(`Malformed percent-encoding in ${label} URI "${uri}" in ${ownerRelativePath}`);
    }
    if (
      !part ||
      part === '.' ||
      part === '..' ||
      part.includes('/') ||
      part.includes('\\') ||
      part.includes('\0') ||
      part.length > 200
    ) {
      throw Error(`Invalid relative ${label} URI "${uri}" in ${ownerRelativePath}`);
    }
    parts.push(part);
  }
  const relative = parts.join('/');
  try {
    resourceId('engine:' + relative);
  } catch {
    throw Error(
      `Unsupported filename in ${label} dependency "${uri}" from ${ownerRelativePath}; ` +
        'content paths require [A-Za-z0-9._-] segments',
    );
  }
  if (relative === ownerRelativePath) {
    throw Error(`Asset ${ownerRelativePath} cannot depend on itself`);
  }
  return relative;
}

function collectGltfDependencies(
  document: JsonRecord | undefined,
  ownerRelativePath: string,
): { dependencies: string[]; embeddedBuffers: number; embeddedImages: number } {
  const dependencies: string[] = [];
  let embeddedBuffers = 0;
  let embeddedImages = 0;
  const buffers = optionalArray(document?.buffers, `gltf.buffers in ${ownerRelativePath}`);
  buffers.forEach((raw, index) => {
    const buffer = record(raw, `gltf buffer[${index}] in ${ownerRelativePath}`);
    integer(buffer.byteLength, `gltf buffer[${index}].byteLength in ${ownerRelativePath}`);
    if (buffer.uri === undefined) {
      embeddedBuffers++;
      return;
    }
    if (typeof buffer.uri !== 'string') {
      throw Error(`Invalid gltf buffer[${index}].uri in ${ownerRelativePath}`);
    }
    if (buffer.uri.startsWith('data:')) {
      resolveContentDependency(buffer.uri, ownerRelativePath, `buffer[${index}]`);
      embeddedBuffers++;
      return;
    }
    const dep = resolveContentDependency(buffer.uri, ownerRelativePath, `buffer[${index}]`);
    if (dep) dependencies.push(dep);
  });
  const images = optionalArray(document?.images, `gltf.images in ${ownerRelativePath}`);
  images.forEach((raw, index) => {
    const image = record(raw, `gltf image[${index}] in ${ownerRelativePath}`);
    if (image.uri === undefined) {
      if (image.bufferView === undefined) {
        throw Error(`gltf image[${index}] in ${ownerRelativePath} has neither uri nor bufferView`);
      }
      integer(image.bufferView, `gltf image[${index}].bufferView in ${ownerRelativePath}`);
      embeddedImages++;
      return;
    }
    if (typeof image.uri !== 'string') {
      throw Error(`Invalid gltf image[${index}].uri in ${ownerRelativePath}`);
    }
    if (image.uri.startsWith('data:')) {
      resolveContentDependency(image.uri, ownerRelativePath, `image[${index}]`);
      embeddedImages++;
      return;
    }
    const dep = resolveContentDependency(image.uri, ownerRelativePath, `image[${index}]`);
    if (dep) dependencies.push(dep);
  });
  return {
    dependencies: [...new Set(dependencies)].sort(),
    embeddedBuffers,
    embeddedImages,
  };
}

function inspectGltfDocument(
  doc: unknown,
  ownerRelativePath: string,
  binary: boolean,
): {
  metadata: EngineContentGltfMetadata;
  dependencies: readonly string[];
} {
  const document = record(doc, `glTF document in ${ownerRelativePath}`);
  const asset = record(document.asset, `glTF asset in ${ownerRelativePath}`);
  if (typeof asset.version !== 'string' || !/^2(?:\.\d+)?$/.test(asset.version)) {
    throw Error(`Unsupported or missing glTF asset.version in ${ownerRelativePath}`);
  }
  const counts = {
    buffers: optionalArray(document.buffers, `gltf.buffers in ${ownerRelativePath}`).length,
    bufferViews: optionalArray(document.bufferViews, `gltf.bufferViews in ${ownerRelativePath}`).length,
    accessors: optionalArray(document.accessors, `gltf.accessors in ${ownerRelativePath}`).length,
    images: optionalArray(document.images, `gltf.images in ${ownerRelativePath}`).length,
    textures: optionalArray(document.textures, `gltf.textures in ${ownerRelativePath}`).length,
    materials: optionalArray(document.materials, `gltf.materials in ${ownerRelativePath}`).length,
    meshes: optionalArray(document.meshes, `gltf.meshes in ${ownerRelativePath}`).length,
    nodes: optionalArray(document.nodes, `gltf.nodes in ${ownerRelativePath}`).length,
    skins: optionalArray(document.skins, `gltf.skins in ${ownerRelativePath}`).length,
    animations: optionalArray(document.animations, `gltf.animations in ${ownerRelativePath}`).length,
  };
  const { dependencies, embeddedBuffers, embeddedImages } = collectGltfDependencies(
    document,
    ownerRelativePath,
  );
  if (binary) {
    const unbacked = (document.buffers as unknown[] | undefined)?.filter(
      (buffer) => objectValue(buffer) && buffer.uri === undefined,
    ).length;
    if (unbacked !== undefined && unbacked > 1) {
      throw Error(`GLB ${ownerRelativePath} has more than one embedded buffer without a URI`);
    }
  } else if (
    (document.buffers as unknown[] | undefined)?.some(
      (buffer) => objectValue(buffer) && buffer.uri === undefined,
    )
  ) {
    throw Error(`glTF ${ownerRelativePath} has a buffer without an embedded GLB binary chunk`);
  }

  const accessors = optionalArray(document.accessors, `gltf.accessors in ${ownerRelativePath}`);
  const nodes = optionalArray(document.nodes, `gltf.nodes in ${ownerRelativePath}`);
  const clips: EngineContentClipMetadata[] = optionalArray(
    document.animations,
    `gltf.animations in ${ownerRelativePath}`,
  ).map((raw, index) => {
    const animation = record(raw, `gltf animation[${index}] in ${ownerRelativePath}`);
    let duration: number | null = null;
    const channels = optionalArray(
      animation.channels,
      `gltf animation[${index}].channels in ${ownerRelativePath}`,
    );
    for (const sampler of optionalArray(
      animation.samplers,
      `gltf animation[${index}].samplers in ${ownerRelativePath}`,
    )) {
      if (!objectValue(sampler)) continue;
      if (typeof sampler.input !== 'number' || !Number.isSafeInteger(sampler.input)) continue;
      const accessor = accessors[sampler.input];
      if (!objectValue(accessor) || !Array.isArray(accessor.max)) continue;
      const end = accessor.max[0];
      if (typeof end === 'number' && Number.isFinite(end) && end >= 0) {
        duration = Math.max(duration ?? 0, end);
      }
    }
    return {
      name: typeof animation.name === 'string' && animation.name ? animation.name : null,
      duration,
      channels: channels.length,
    };
  });
  const nodeLabel = (index: number) => {
    const node = nodes[index];
    return objectValue(node) && typeof node.name === 'string' && node.name
      ? node.name
      : `node[${index}]`;
  };
  const parents = new Array<number>(nodes.length).fill(-1);
  nodes.forEach((rawNode, parentIndex) => {
    if (!objectValue(rawNode)) return;
    for (const rawChild of optionalArray(
      rawNode.children,
      `gltf node[${parentIndex}].children in ${ownerRelativePath}`,
    )) {
      if (typeof rawChild !== 'number' || !Number.isSafeInteger(rawChild) || !nodes[rawChild]) {
        throw Error(`Invalid gltf node child in ${ownerRelativePath}`);
      }
      if (parents[rawChild] !== -1) {
        throw Error(`gltf node ${rawChild} has multiple parents in ${ownerRelativePath}`);
      }
      parents[rawChild] = parentIndex;
    }
  });
  const skins = optionalArray(document.skins, `gltf.skins in ${ownerRelativePath}`);
  const skeletons: string[][] = [];
  const skeletonParents: (string | null)[][] = [];
  skins.forEach((raw, index) => {
    const skin = record(raw, `gltf skin[${index}] in ${ownerRelativePath}`);
    const joints = optionalArray(
      skin.joints,
      `gltf skin[${index}].joints in ${ownerRelativePath}`,
    );
    const names: string[] = [];
    const parentsForSkin: (string | null)[] = [];
    for (const joint of joints) {
      if (typeof joint !== 'number' || !Number.isSafeInteger(joint) || !nodes[joint]) {
        throw Error(`Invalid gltf skin[${index}] joint in ${ownerRelativePath}`);
      }
      names.push(nodeLabel(joint));
      const parent = parents[joint]!;
      parentsForSkin.push(parent >= 0 ? nodeLabel(parent) : null);
    }
    skeletons.push(names);
    skeletonParents.push(parentsForSkin);
  });
  let bounds: { min: [number, number, number]; max: [number, number, number] } | undefined;
  const meshes = optionalArray(document.meshes, `gltf.meshes in ${ownerRelativePath}`);
  for (const rawMesh of meshes) {
    if (!objectValue(rawMesh)) continue;
    for (const rawPrimitive of optionalArray(
      rawMesh.primitives,
      `gltf mesh primitives in ${ownerRelativePath}`,
    )) {
      if (!objectValue(rawPrimitive) || !objectValue(rawPrimitive.attributes)) continue;
      const position = rawPrimitive.attributes.POSITION;
      if (typeof position !== 'number' || !Number.isSafeInteger(position)) continue;
      const accessor = accessors[position];
      if (!objectValue(accessor)) continue;
      const min = accessor.min;
      const max = accessor.max;
      if (
        !Array.isArray(min) ||
        min.length < 3 ||
        !Array.isArray(max) ||
        max.length < 3 ||
        ![...min.slice(0, 3), ...max.slice(0, 3)].every(
          (entry) => typeof entry === 'number' && Number.isFinite(entry),
        )
      ) {
        continue;
      }
      const lo: [number, number, number] = [min[0], min[1], min[2]];
      const hi: [number, number, number] = [max[0], max[1], max[2]];
      if (lo.some((value, axis) => value > hi[axis]!)) {
        throw Error(`Invalid POSITION accessor bounds in ${ownerRelativePath}`);
      }
      if (!bounds) {
        bounds = { min: lo, max: hi };
      } else {
        for (let axis = 0; axis < 3; axis++) {
          bounds.min[axis] = Math.min(bounds.min[axis]!, lo[axis]!);
          bounds.max[axis] = Math.max(bounds.max[axis]!, hi[axis]!);
        }
      }
    }
  }
  const extensionsUsed = optionalStringArray(document.extensionsUsed, `gltf.extensionsUsed`);
  const generator =
    asset.generator === undefined
      ? undefined
      : typeof asset.generator === 'string'
        ? asset.generator
        : (() => {
            throw Error(`Invalid gltf asset.generator in ${ownerRelativePath}`);
          })();
  return {
    metadata: {
      version: 2,
      ...(generator !== undefined ? { generator } : {}),
      ...(extensionsUsed ? { extensionsUsed } : {}),
      capabilities: modelCapabilities(counts, clips.length, skeletons),
      counts,
      clips,
      skeletons,
      skeletonParents,
      ...(bounds ? { bounds } : {}),
      embedded: { buffers: embeddedBuffers, images: embeddedImages },
    },
    dependencies,
  };
}

function inspectGlb(bytes: Uint8Array, ownerRelativePath: string) {
  if (bytes.byteLength < 20) throw Error(`Truncated GLB ${ownerRelativePath}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes[0] !== 0x67 ||
    bytes[1] !== 0x6c ||
    bytes[2] !== 0x54 ||
    bytes[3] !== 0x46
  ) {
    throw Error(`Invalid GLB header in ${ownerRelativePath}`);
  }
  const version = view.getUint32(4, true);
  if (version !== 2) throw Error(`Unsupported GLB version ${version} in ${ownerRelativePath}`);
  if (view.getUint32(8, true) !== bytes.byteLength) {
    throw Error(`GLB length mismatch in ${ownerRelativePath}`);
  }
  let offset = 12;
  let json: unknown;
  let binChunk = false;
  let first = true;
  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) throw Error(`Truncated GLB chunk in ${ownerRelativePath}`);
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + length > bytes.byteLength) {
      throw Error(`Truncated GLB chunk payload in ${ownerRelativePath}`);
    }
    const chunk = bytes.subarray(offset, offset + length);
    offset += length;
    if (first) {
      if (type !== 0x4e4f534a) throw Error(`GLB JSON chunk missing in ${ownerRelativePath}`);
      first = false;
      try {
        json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(chunk));
      } catch {
        throw Error(`Malformed GLB JSON chunk in ${ownerRelativePath}`);
      }
    } else if (type === 0x004e4942) {
      binChunk = true;
    } else if (type === 0x4e4f534a) {
      throw Error(`Duplicate GLB JSON chunk in ${ownerRelativePath}`);
    }
  }
  if (!json) throw Error(`Missing GLB JSON chunk in ${ownerRelativePath}`);
  const inspected = inspectGltfDocument(json, ownerRelativePath, true);
  const embeddedWithoutChunk = (json as GltfDocument).buffers;
  if (
    !binChunk &&
    Array.isArray(embeddedWithoutChunk) &&
    embeddedWithoutChunk.some((buffer) => objectValue(buffer) && buffer.uri === undefined)
  ) {
    throw Error(`GLB ${ownerRelativePath} declares an embedded buffer but has no BIN chunk`);
  }
  return inspected;
}

/**
 * Format-neutral engine content inspection. Known formats extract bounded
 * metadata and declared dependencies; unsupported formats are opaque content.
 */
export function inspectEngineContent(
  relativePath: string,
  bytes: Uint8Array,
): EngineContentInspection {
  const path = relativePath.replaceAll('\\', '/');
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  if (extension === 'gltf') {
    let doc: unknown;
    try {
      doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw Error(`Malformed glTF JSON in ${path}`);
    }
    const result = inspectGltfDocument(doc, path, false);
    return {
      kind: 'model',
      format: 'gltf',
      mediaType: 'model/gltf+json',
      gltf: result.metadata,
      dependencies: result.dependencies,
    };
  }
  if (extension === 'glb') {
    const result = inspectGlb(bytes, path);
    return {
      kind: 'model',
      format: 'glb',
      mediaType: 'model/gltf-binary',
      gltf: result.metadata,
      dependencies: result.dependencies,
    };
  }
  if (extension === 'png') return { kind: 'texture', format: 'image', mediaType: 'image/png', dependencies: [] };
  if (extension === 'jpg' || extension === 'jpeg') {
    return { kind: 'texture', format: 'image', mediaType: 'image/jpeg', dependencies: [] };
  }
  if (extension === 'webp') return { kind: 'texture', format: 'image', mediaType: 'image/webp', dependencies: [] };
  if (extension === 'bin') {
    return { kind: 'binary', format: 'binary', mediaType: 'application/octet-stream', dependencies: [] };
  }
  if (['txt', 'md', 'json', 'yaml', 'yml', 'lua'].includes(extension)) {
    return { kind: 'content', format: 'text', mediaType: 'text/plain', dependencies: [] };
  }
  return { kind: 'content', format: 'unknown', mediaType: 'application/octet-stream', dependencies: [] };
}

function modelCapabilities(
  counts: EngineContentGltfMetadata['counts'],
  clipCount: number,
  skeletons: readonly (readonly string[])[],
): EngineContentModelCapabilities {
  return deriveModelCapabilities(counts, clipCount, skeletons);
}

function normalizeResourceMetadata(
  raw: unknown,
  descriptor: Descriptor,
): EngineContentResourceMetadata {
  const metadata = record(raw, `engine content metadata for ${descriptor.id}`);
  if (metadata.sha256 !== descriptor.sha256 || metadata.revision !== descriptor.revision) {
    throw Error(`Engine content metadata does not match resource identity for ${descriptor.id}`);
  }
  const sha = descriptor.sha256;
  if (!sha) throw Error(`Engine content descriptor lacks digest for ${descriptor.id}`);
  if (metadata.format === 'yam') throw Error(`Invalid engine content format for ${descriptor.id}`);
  const capabilities = validateResourceCapabilities(
    { format: metadata.format, mediaType: metadata.mediaType, gltf: metadata.gltf },
    `engine content metadata for ${descriptor.id}`,
  );
  if (descriptor.capabilities && JSON.stringify(descriptor.capabilities) !== JSON.stringify(capabilities)) {
    throw Error(`Engine content descriptor capabilities mismatch for ${descriptor.id}`);
  }
  return {
    ...capabilities,
    sha256: sha,
    revision: descriptor.revision,
  };
}

function canonicalGltf(gltf: EngineContentGltfMetadata) {
  return {
    version: gltf.version,
    ...(gltf.generator !== undefined ? { generator: gltf.generator } : {}),
    ...(gltf.extensionsUsed ? { extensionsUsed: [...gltf.extensionsUsed] } : {}),
    capabilities: { ...gltf.capabilities },
    counts: { ...gltf.counts },
    clips: gltf.clips.map((clip) => ({
      name: clip.name,
      duration: clip.duration,
      channels: clip.channels,
    })),
    skeletons: gltf.skeletons.map((joints) => [...joints]),
    ...(gltf.skeletonParents
      ? { skeletonParents: gltf.skeletonParents.map((parents) => [...parents]) }
      : {}),
    ...(gltf.bounds
      ? { bounds: { min: [...gltf.bounds.min], max: [...gltf.bounds.max] } }
      : {}),
    embedded: { ...gltf.embedded },
  };
}

function sortedResources(resources: readonly Descriptor[]): Descriptor[] {
  return [...resources].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Compute the collection revision from the normalized descriptors and their
 * metadata. This binds metadata to the same revision as the catalog and makes
 * stale or altered metadata detectable at load time.
 */
export async function computeEngineContentRevision(
  resources: readonly Descriptor[],
  metadata: Readonly<Record<string, EngineContentResourceMetadata>>,
  catalogMeta: Pick<Catalog, 'publisher' | 'title' | 'description' | 'access'> = {},
): Promise<string> {
  const canonical = {
    version: 2,
    catalog: {
      publisher: catalogMeta.publisher ?? null,
      title: catalogMeta.title ?? null,
      description: catalogMeta.description ?? null,
      access: catalogMeta.access ?? null,
    },
    resources: sortedResources(resources).map((d) => ({
      id: d.id,
      revision: d.revision,
      sha256: d.sha256,
      kind: d.kind,
      audience: d.audience,
      size: d.size,
      capabilities: d.capabilities ?? null,
      ...(d.restrictions?.length ? { restrictions: d.restrictions } : {}),
      ...(d.restrictionProvenance?.length
        ? { restrictionProvenance: d.restrictionProvenance }
        : {}),
      dependencies: d.dependencies.map((dep) => ({
        id: dep.id,
        revision: dep.revision,
        sha256: dep.sha256,
      })),
    })),
    metadata: sortedResources(resources).map((d) => {
      const item = metadata[d.id];
      if (!item) throw Error('Missing engine content metadata for ' + d.id);
      return {
        id: d.id,
        revision: item.revision,
        sha256: item.sha256,
        format: item.format,
        mediaType: item.mediaType,
        ...(item.gltf ? { gltf: canonicalGltf(item.gltf) } : {}),
      };
    }),
  };
  return sha256(new Blob([JSON.stringify(canonical)]));
}

/** Validate the generated engine content index and its digest/metadata binding. */
export async function parseEngineContentIndex(raw: unknown): Promise<EngineContentIndex> {
  const index = record(raw, 'engine content index');
  if (index.schema !== 1) throw Error('Invalid engine content index schema');
  const catalog = validateCatalog(index.catalog as Catalog);
  if (catalog.id !== ENGINE_CONTENT_ID) {
    throw Error(`Engine content index must use catalog ID "${ENGINE_CONTENT_ID}"`);
  }
  if (catalog.requires.length) throw Error('Engine content catalog must not require other collections');
  const metadataMap = record(index.metadata, 'engine content metadata map');
  const keys = Object.keys(metadataMap);
  if (keys.some((key) => ['__proto__', 'prototype', 'constructor'].includes(key))) {
    throw Error('Invalid engine content metadata key');
  }
  if (keys.length !== catalog.resources.length) {
    throw Error('Engine content metadata does not match resource index');
  }
  const metadata: Record<string, EngineContentResourceMetadata> = {};
  for (const descriptor of catalog.resources) {
    if (!descriptor.sha256 || descriptor.size === undefined) {
      throw Error('Engine content descriptor lacks digest or size: ' + descriptor.id);
    }
    metadata[descriptor.id] = normalizeResourceMetadata(metadataMap[descriptor.id], descriptor);
  }
  const expected = await computeEngineContentRevision(catalog.resources, metadata, catalog);
  if (expected !== catalog.revision) {
    throw Error(
      `Engine content index revision mismatch: expected ${expected}, found ${catalog.revision}`,
    );
  }
  return { schema: 1, catalog, metadata };
}

export async function parseEngineContentIndexText(text: string): Promise<EngineContentIndex> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error('Malformed engine content index JSON');
  }
  return parseEngineContentIndex(raw);
}

export async function emptyEngineContentIndex(): Promise<EngineContentIndex> {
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

export function engineContentRef(index: EngineContentIndex): Ref {
  return reference({ id: index.catalog.id, revision: index.catalog.revision });
}

/** Return a clear compatibility error when a client/server pair disagree on bundled content. */
export function engineContentMismatch(
  local: Ref | { id: string; revision: string } | undefined,
  remote: Ref | { id: string; revision: string } | undefined,
): string | undefined {
  if (!local) {
    return 'Bundled engine content is missing; reinstall or rebuild Inkforge before joining a realm';
  }
  if (!remote || remote.id !== local.id || remote.revision !== local.revision) {
    return (
      'Bundled engine content is incompatible with this realm ' +
      `(client ${local.revision}, server ${remote?.revision ?? 'unknown'}). ` +
      'Update Inkforge to a matching version.'
    );
  }
  return undefined;
}

export type EngineContentLoader = (
  relativePath: string,
  descriptor: Descriptor,
) => Promise<Blob>;

/** Build a lazy collection over validated engine content descriptors. */
export function engineContentCollection(
  index: EngineContentIndex,
  load: EngineContentLoader,
): Collection {
  return collection(index.catalog, (descriptor) =>
    load(relativeContentPath(descriptor.id), descriptor),
  );
}

/** Metadata-only runtime used by authoritative servers. Payload reads are explicitly refused. */
export function metadataOnlyEngineContent(index: EngineContentIndex): EngineContentRuntime {
  return {
    index,
    ref: engineContentRef(index),
    collection: collection(index.catalog, async (descriptor) => {
      throw Error(
        `Engine content ${contentPath(descriptor.id)} is metadata-only on this server; ` +
          'asset bytes are bundled with gameplay clients',
      );
    }),
  };
}

export async function emptyEngineContentRuntime(): Promise<EngineContentRuntime> {
  return metadataOnlyEngineContent(await emptyEngineContentIndex());
}

export type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface LoadEngineContentOptions {
  indexUrl?: string;
  contentBase?: string;
  fetcher?: Fetcher;
}

/**
 * Fetch the generated engine content index and lazily fetch declared resource
 * paths from the client bundle. Missing files fail with the canonical asset path.
 */
export async function loadBundledEngineContent(
  options: LoadEngineContentOptions = {},
): Promise<EngineContentRuntime> {
  const fetcher = options.fetcher ?? fetch;
  const indexUrl = options.indexUrl ?? '/' + ENGINE_CONTENT_INDEX_PATH;
  const contentBase = (options.contentBase ?? '/content/').replace(/\/?$/, '/');
  const response = await fetcher(indexUrl, { cache: 'no-store' });
  if (!response.ok) {
    throw Error(
      `Bundled engine content index unavailable at ${indexUrl} (${response.status}); ` +
        'reinstall or rebuild Inkforge with its engine content',
    );
  }
  const index = await parseEngineContentIndexText(await response.text());
  const collection = engineContentCollection(index, async (relativePath, descriptor) => {
    const encoded = relativePath.split('/').map(encodeURIComponent).join('/');
    const resourceUrl = contentBase + encoded;
    let result: Response;
    try {
      result = await fetcher(resourceUrl, { cache: 'no-store' });
    } catch (error) {
      throw Error(
        `Bundled engine content missing for ${contentPath(descriptor.id)}: ${(error as Error).message}`,
      );
    }
    if (!result.ok) {
      throw Error(
        `Bundled engine content missing for ${contentPath(descriptor.id)} ` +
          `(${result.status} at ${resourceUrl})`,
      );
    }
    return result.blob();
  });
  return { index, collection, ref: engineContentRef(index) };
}

/** Mount a file-backed client bundle (development/tests) via a custom fetcher. */
export async function mountEngineContent(
  resources: Resources,
  runtime: EngineContentRuntime,
) {
  return resources.mount(runtime.collection);
}

export type { Descriptor, ResourceId };
