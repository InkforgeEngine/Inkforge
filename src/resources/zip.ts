import { BlobReader, BlobWriter, ZipReader, ZipWriter, type FileEntry } from '@zip.js/zip.js';
import {
  checkExternalNamespaces,
  collection,
  validateCatalog,
  sha256,
  type Collection,
} from './catalog';
import { verifyDescriptorCapabilities } from './capabilities';
import {
  evaluateExportPolicySync,
  ResourceExportBlockedError,
} from './restrictions';
const manifest = 'manifest.json';
const MiB = 1024 * 1024;
const options = { useWebWorkers: false };
function safe(name: string) {
  if (
    typeof name !== 'string' ||
    name.length > 255 ||
    /[\\:\x00-\x1f]/.test(name) ||
    name.split('/').some((p) => !p || p === '.' || p === '..')
  )
    throw Error('Unsafe pack member');
  return name;
}
async function read(entry: FileEntry, limit: number) {
  if (entry.uncompressedSize > limit) throw Error('Pack entry too large');
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        size += chunk.length;
        if (size > limit || size > entry.uncompressedSize) throw Error('Pack size exceeded');
        chunks.push(chunk.slice());
      },
    }),
    { ...options, checkSignature: true },
  );
  if (size !== entry.uncompressedSize) throw Error('Incorrect ZIP size');
  return new Blob(chunks);
}
/** Only the directory and manifest are read at mount. Paths never leave this module. */
export async function openPack(blob: Blob): Promise<Collection> {
  if (blob.size > 128 * MiB) throw Error('Archive too large');
  const reader = new ZipReader(new BlobReader(blob), options);
  const index = new Map<string, FileEntry>();
  let total = 0,
    count = 0;
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > 4097 || entry.encrypted || entry.symlink) throw Error('Unsupported pack entry');
      if (entry.directory) {
        safe(entry.filename.replace(/\/$/, ''));
        continue;
      }
      const name = safe(entry.filename);
      if (index.has(name)) throw Error('Duplicate pack member');
      total += entry.uncompressedSize;
      if (!Number.isSafeInteger(total) || total > 256 * MiB || entry.uncompressedSize > 32 * MiB)
        throw Error('Pack exceeds limits');
      index.set(name, entry);
    }
    const header = index.get(manifest);
    if (!header) throw Error('Missing manifest.json');
    const raw = JSON.parse(await (await read(header, MiB)).text());
    const catalog = validateCatalog(raw);
    checkExternalNamespaces(catalog);
    const members = new Map<string, FileEntry>();
    const used = new Set([manifest]);
    for (const [i, d] of catalog.resources.entries()) {
      const name = safe(raw.resources[i].file),
        file = index.get(name);
      if (!file || used.has(name) || d.size !== file.uncompressedSize)
        throw Error('Invalid pack index for ' + d.id);
      if (d.kind === 'zone' || d.audience !== 'client')
        throw Error('Asset ZIPs only accept client resources');
      members.set(d.id, file);
      used.add(name);
    }
    if (used.size !== index.size) throw Error('Unindexed pack member');
    return collection(catalog, (d) => read(members.get(d.id)!, d.size!));
  } finally {
    await reader.close();
  }
}
export async function writePack(source: Collection) {
  const catalog = validateCatalog(source.catalog);
  checkExternalNamespaces(catalog);
  const resources = catalog.resources.map((d, i) => ({ ...d, file: 'resources/' + i }));
  const byRevision = new Map(catalog.resources.map((d) => [`${d.id}@${d.revision}`, d]));
  const externalPrefixes = [
    'engine:',
    ...catalog.requires.flatMap((required) => [required.id, required.id + '/']),
  ];
  // Reject restricted content before reading any payload bytes.
  for (const d of catalog.resources) {
    const policy = evaluateExportPolicySync(
      d,
      (ref) => byRevision.get(`${ref.id}@${ref.revision}`),
      { externalPrefixes },
    );
    if (!policy.allowed) throw new ResourceExportBlockedError(d, policy);
  }
  const writer = new ZipWriter(new BlobWriter('application/zip'), options);
  for (const d of resources) {
    if (d.kind === 'zone' || d.audience !== 'client') throw Error('Cannot export zone or server bytes');
    const data = await source.read(d);
    if (data.size !== d.size || (await sha256(data)) !== d.sha256)
      throw Error('Invalid published bytes ' + d.id);
    await verifyDescriptorCapabilities(d, data);
    await writer.add(d.file, new BlobReader(data));
  }
  await writer.add(
    manifest,
    new BlobReader(new Blob([JSON.stringify({ ...catalog, resources }, null, 2)])),
  );
  return writer.close();
}
