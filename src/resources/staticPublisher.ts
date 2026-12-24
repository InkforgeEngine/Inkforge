import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  publisherId,
  reference,
  sha256,
  validateCatalog,
  type Catalog,
  type Collection,
  type PublisherId,
  type Ref,
  type ResourceId,
} from './catalog';
import { verifyDescriptorCapabilities } from './capabilities';

export interface StaticPublisherCollection {
  readonly id: ResourceId;
  readonly revision: string;
  readonly catalog: string;
  readonly catalogSha256: string;
}

export interface StaticPublisherIndex {
  readonly schema: 1;
  readonly publisher: PublisherId;
  readonly collections: readonly StaticPublisherCollection[];
}

export interface WriteStaticPublisherOptions {
  readonly publisher: PublisherId;
  /** Collections to publish. Only public client collections are accepted by default. */
  readonly collections: readonly Collection[];
  /** Optional subdirectory for the publisher index (default: index.json). */
  readonly indexFile?: string;
}

function hexPath(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function collectionCatalogPath(catalog: Catalog): string {
  return `catalogs/${hexPath(catalog.id)}/${hexPath(catalog.revision)}.json`;
}

/**
 * Write the minimal independent static publisher layout:
 *   index.json
 *   catalogs/<namespace>/<path>/<revision>/catalog.json
 *   resources/<sha256>
 *
 * Any static file server can host the resulting directory. It requires no
 * Inkforge game server or central service.
 */
export async function writeStaticPublisher(
  rootDir: string,
  options: WriteStaticPublisherOptions,
): Promise<StaticPublisherIndex> {
  const root = resolve(rootDir);
  const publisher = publisherId(options.publisher);
  if (!Array.isArray(options.collections)) throw Error('Invalid static publisher collections');
  const seen = new Set<string>();
  const writtenBlobs = new Set<string>();
  const entries: StaticPublisherCollection[] = [];

  for (const source of options.collections) {
    const original = validateCatalog(source.catalog);
    if (original.publisher !== undefined && original.publisher !== publisher) {
      throw Error(
        `Collection ${original.id} claims publisher "${original.publisher}", writer is "${publisher}"`,
      );
    }
    const catalog = validateCatalog({ ...original, publisher });
    const access = catalog.access ?? { visibility: 'public' as const };
    if (access.visibility !== 'public') {
      throw Error(
        `Static public publisher cannot host ${access.visibility} collection ${catalog.id}; ` +
          'use an authorized private source instead',
      );
    }
    const key = `${catalog.id}@${catalog.revision}`;
    if (seen.has(key)) throw Error(`Duplicate static publisher collection ${key}`);
    seen.add(key);
    for (const descriptor of catalog.resources) {
      if (descriptor.audience !== 'client') {
        throw Error(`Static public publisher cannot host server resource ${descriptor.id}`);
      }
      if (!descriptor.sha256 || descriptor.size === undefined) {
        throw Error(`Published resource ${descriptor.id} lacks digest or size`);
      }
      const relative = `resources/${descriptor.sha256}`;
      const data = await source.read(descriptor);
      if (data.size !== descriptor.size) throw Error(`Size mismatch ${descriptor.id}`);
      if ((await sha256(data)) !== descriptor.sha256) throw Error(`Hash mismatch ${descriptor.id}`);
      await verifyDescriptorCapabilities(descriptor, data);
      if (!writtenBlobs.has(descriptor.sha256)) {
        const target = join(root, relative);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, new Uint8Array(await data.arrayBuffer()));
        writtenBlobs.add(descriptor.sha256);
      }
    }
    const relativeCatalog = collectionCatalogPath(catalog);
    const catalogText = JSON.stringify(catalog, null, 2) + '\n';
    const catalogBytes = new TextEncoder().encode(catalogText);
    const catalogSha256 = await sha256(new Blob([catalogBytes as unknown as BlobPart]));
    const catalogFile = join(root, relativeCatalog);
    await mkdir(dirname(catalogFile), { recursive: true });
    await writeFile(catalogFile, catalogBytes);
    entries.push({
      id: catalog.id,
      revision: catalog.revision,
      catalog: relativeCatalog,
      catalogSha256,
    });
  }

  entries.sort((a, b) => a.id.localeCompare(b.id) || a.revision.localeCompare(b.revision));
  const index: StaticPublisherIndex = {
    schema: 1,
    publisher,
    collections: entries,
  };
  const indexFile = options.indexFile ?? 'index.json';
  if (
    typeof indexFile !== 'string' ||
    !indexFile ||
    indexFile.includes('\\') ||
    indexFile.startsWith('/') ||
    indexFile.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw Error('Invalid static publisher index file path');
  }
  const target = join(root, indexFile);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(index, null, 2) + '\n');
  return index;
}

/** Resolve a collection ref within a static publisher index for tests/tools. */
export function staticPublisherEntry(index: StaticPublisherIndex, ref: Ref) {
  reference(ref);
  return index.collections.find(
    (entry) => entry.id === ref.id && entry.revision === ref.revision,
  );
}
