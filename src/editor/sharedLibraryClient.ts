import { imageKey } from '../engine/materials';
import {
  librariesFor,
  libraryResourceText,
  parseLibrary,
  rememberLibraries,
  type GameLibrary,
} from '../engine/gameplay/library';
import type { Session } from '../engine/session';
import { SceneData } from '../engine/scene';
import { hydrateZoneLibraries, storage } from '../host';
import type { Descriptor } from '../resources/catalog';

export type SharedLibraryEntry = {
  id: string;
  name?: string;
  pack?: string;
  affectedZones?: { id: string; state: string }[];
  gateway?: boolean;
};

export type SaveLibraryOutcome = {
  affectedZones?: { id: string; state: string }[];
  warning?: string;
};

export async function listAvailableLibraries(s: Session): Promise<SharedLibraryEntry[]> {
  const seen = new Map<string, SharedLibraryEntry>();
  for (const d of s.resources.list('library')) {
    seen.set(d.id, { id: d.id });
  }
  if (s.gatewayContent) {
    try {
      const page = await s.gatewayContent.list({ kind: 'library', includeDrafts: true, limit: 200 });
      for (const item of page.resources) {
        seen.set(item.id, {
          id: item.id,
          name: item.title ?? item.id,
          gateway: true,
        });
      }
    } catch {
      // Keep locally mounted libraries discoverable if gateway listing fails.
    }
    return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  if (s.remoteAuthor) {
    try {
      const res = await fetch(new URL('/libraries', s.remoteAuthor.gateway.url), {
        headers: { Authorization: 'Bearer ' + s.remoteAuthor.token },
      });
      if (res.ok) {
        const data = (await res.json()) as {
          libraries?: {
            id: string;
            pack?: string;
            name?: string;
            affectedZones?: { id: string; state: string }[];
          }[];
        };
        for (const lib of data.libraries ?? []) {
          seen.set(lib.id, {
            id: lib.id,
            name: lib.name,
            pack: lib.pack,
            affectedZones: lib.affectedZones,
          });
        }
      }
    } catch {
      // Ignore network list errors when browsing offline fallback.
    }
  } else {
    const local = await storage.listLibraries().catch(() => []);
    for (const lib of local) {
      seen.set(lib.id, { id: lib.id, name: lib.name });
    }
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function loadSharedLibrary(s: Session, id: string): Promise<GameLibrary> {
  const gateway = s.gatewayContent;
  if (gateway) {
    const pinned = s.zone.resourceRefs?.find((entry) => entry.id === id);
    if (pinned) {
      try {
        const text = await (await s.resources.read(pinned)).text();
        return parseLibrary(text);
      } catch {
        // Fall through to direct authorized fetch/hydration.
      }
    }
    const catalog = gateway.catalog?.resources.find(
      (entry) => entry.id === id && entry.kind === 'library',
    );
    if (catalog) {
      try {
        const text = await (await s.resources.read(catalog)).text();
        return parseLibrary(text);
      } catch {
        // Fall through to direct authorized fetch.
      }
    }
    try {
      const detail = await gateway.detail(id);
      const revision =
        detail.revisions.find((entry) => entry.revision === detail.publishedRevision) ??
        detail.revisions[detail.revisions.length - 1];
      if (revision) {
        return parseLibrary(await (await gateway.fetchBlob(id, revision.revision)).text());
      }
    } catch {
      // Fall through to legacy file-backed lookup for migrated worlds.
    }
  }
  if (s.remoteAuthor && !s.gatewayContent) {
    const res = await fetch(
      new URL(`/libraries/${encodeURIComponent(id)}`, s.remoteAuthor.gateway.url),
      { headers: { Authorization: 'Bearer ' + s.remoteAuthor.token } },
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw Error(err.error || `Could not load shared library ${id}`);
    }
    const data = (await res.json()) as { raw: string };
    return parseLibrary(data.raw);
  }
  const existing = (librariesFor(s.zone) ?? []).find((l) => l.id === id);
  if (existing) return structuredClone(existing);
  const loaded = await storage.loadLibrary(id);
  if (!loaded) throw Error(`Shared library not found: ${id}`);
  return loaded;
}

export async function saveSharedLibrary(
  s: Session,
  id: string,
  nextLib: GameLibrary,
): Promise<SaveLibraryOutcome> {
  const stamped: GameLibrary = { ...nextLib, version: 1, id };
  const out: SaveLibraryOutcome = {};
  if (s.gatewayContent) {
    const gateway = s.gatewayContent;
    if (!gateway.canAuthor()) throw Error('This account lacks content authoring permission');
    const existingDetail = await gateway.detail(id).catch(() => undefined);
    const existingDescriptor = gateway.catalog?.resources.find(
      (entry) => entry.id === id && entry.kind === 'library',
    );
    if (!existingDetail && !existingDescriptor && !id.startsWith(gateway.namespace + ':')) {
      throw Error(`Library ${id} is not available for gateway authoring`);
    }
    const pinned = s.zone.resourceRefs?.find((entry) => entry.id === id);
    const previousRevision =
      existingDetail?.revisions.find(
        (entry) => entry.revision === (pinned?.revision ?? existingDetail.publishedRevision),
      ) ?? undefined;
    const bytes = new TextEncoder().encode(libraryResourceText(stamped)) as Uint8Array<ArrayBuffer>;
    const uploaded = await gateway.uploadBlob(new Blob([bytes]));
    const canPublish = gateway.canPublish();
    const detail = await gateway.commit(
      {
        id,
        kind: 'library',
        audience: existingDescriptor?.audience ?? previousRevision?.audience ?? 'client',
        visibility: existingDetail?.visibility ?? 'public',
        ...(existingDetail?.title ? { title: existingDetail.title } : {}),
        ...(existingDetail?.description ? { description: existingDetail.description } : {}),
        sha256: uploaded.sha256,
        dependencies: previousRevision?.dependencies ?? [],
        publish: canPublish,
      },
      false,
    );
    await gateway.refreshCatalog().catch(() => undefined);
    out.warning = canPublish
      ? `Published library revision r${detail.publishedRevision}; environments pinned to older revisions are unchanged. Use Gateway → Use by reference to update this environment explicitly.`
      : `Saved library draft revision; publish it in Gateway content before another environment can use it.`;
    s.notify();
    return out;
  }
  if (s.remoteAuthor) {
    const res = await fetch(
      new URL(`/libraries/${encodeURIComponent(id)}`, s.remoteAuthor.gateway.url),
      {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + s.remoteAuthor.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ raw: libraryResourceText(stamped) }),
      },
    );
    const data = (await res.json()) as {
      error?: string;
      affectedZones?: { id: string; state: string }[];
      warning?: string;
    };
    if (!res.ok) throw Error(data.error || `Failed to save shared library ${id}`);
    out.affectedZones = data.affectedZones;
    out.warning = data.warning;
  } else {
    await storage.saveLibrary(id, stamped);
  }
  const existing = librariesFor(s.zone) ?? [];
  const replaced = existing.some((lib) => lib.id === id)
    ? existing.map((lib) => (lib.id === id ? stamped : lib))
    : [...existing, stamped];
  rememberLibraries(s.zone, replaced);
  s.notify();
  return out;
}

function gatewayLibraryDescriptor(s: Session, id: string): Descriptor | undefined {
  const gateway = s.gatewayContent;
  if (gateway) {
    const descriptor = gateway.catalog?.resources.find(
      (entry) => entry.id === id && entry.kind === 'library',
    );
    if (descriptor) return descriptor;
  }
  const pinned = s.zone.resourceRefs?.find((entry) => entry.id === id);
  return pinned
    ? {
        id: pinned.id,
        revision: pinned.revision,
        ...(pinned.sha256 ? { sha256: pinned.sha256 } : {}),
        kind: 'library',
        audience: 'client',
        dependencies: [],
      }
    : undefined;
}

export async function attachLibrary(s: Session, id: string): Promise<void> {
  const gateway = s.gatewayContent;
  const descriptor = gatewayLibraryDescriptor(s, id);
  if (gateway && descriptor) {
    await s.ensureAuthoringResource(descriptor);
    const refs = s.zone.libraryRefs ?? [];
    if (!refs.includes(id)) {
      s.change('libraryRefs', [...refs, id], 'editor.scripts');
    }
    s.scene = new SceneData(s.zone.entities);
    s.notify();
    return;
  }
  const refs = s.zone.libraryRefs ?? [];
  if (refs.includes(id)) return;
  s.change('libraryRefs', [...refs, id], 'editor.scripts');
  await hydrateZoneLibraries(s.zone, s.resources);
  s.scene = new SceneData(s.zone.entities);
  s.notify();
}

export async function detachLibrary(s: Session, id: string): Promise<void> {
  const refs = s.zone.libraryRefs ?? [];
  if (refs.includes(id)) {
    const next = refs.filter((r) => r !== id);
    s.change('libraryRefs', next.length ? next : undefined, 'editor.scripts');
  }
  if (s.zone.resourceRefs?.some((ref) => ref.id === id)) {
    await s.detachAuthoringResource(id);
  } else {
    await hydrateZoneLibraries(s.zone, s.resources);
  }
  s.scene = new SceneData(s.zone.entities);
  s.notify();
}

export async function createAndAttachLibrary(
  s: Session,
  rawId: string,
  displayName?: string,
): Promise<GameLibrary> {
  const id = rawId.trim();
  if (!/^[a-z][a-z0-9.-]*:[A-Za-z0-9_./-]{1,96}$/.test(id) || id.includes('..')) {
    throw Error('Library ID must be namespaced (e.g. mygame:shared/core)');
  }
  const lib: GameLibrary = {
    version: 1,
    id,
    name: displayName?.trim() || id,
    rpg: '{}',
    scripts: {},
    prefabs: {},
    assets: {},
    materials: { surfaces: [], palette: [], images: {} },
  };
  if (s.gatewayContent) {
    const gateway = s.gatewayContent;
    if (!gateway.canAuthor() || !gateway.canPublish()) {
      throw Error('Creating a shared gateway library requires content authoring and publishing permission');
    }
    const bytes = new TextEncoder().encode(libraryResourceText(lib)) as Uint8Array<ArrayBuffer>;
    const uploaded = await gateway.uploadBlob(new Blob([bytes]));
    const detail = await gateway.commit(
      {
        id,
        kind: 'library',
        audience: 'client',
        visibility: 'public',
        title: displayName?.trim() || id,
        sha256: uploaded.sha256,
        dependencies: [],
        publish: true,
      },
      true,
    );
    const revision = detail.revisions.find(
      (entry) => entry.revision === detail.publishedRevision,
    );
    if (!revision) throw Error('Gateway did not return the published library revision');
    const descriptor: Descriptor & { size: number; sha256: string } = {
      id: revision.id,
      revision: revision.revision,
      sha256: revision.sha256,
      size: revision.size,
      kind: 'library',
      audience: revision.audience,
      dependencies: revision.dependencies,
      ...(revision.restrictions?.length ? { restrictions: revision.restrictions } : {}),
      ...(revision.restrictionProvenance?.length
        ? { restrictionProvenance: revision.restrictionProvenance }
        : {}),
    };
    await s.ensureAuthoringResource(descriptor);
    const refs = s.zone.libraryRefs ?? [];
    if (!refs.includes(id)) s.change('libraryRefs', [...refs, id], 'editor.scripts');
    s.notify();
    return lib;
  }
  await saveSharedLibrary(s, id, lib);
  await attachLibrary(s, id);
  return lib;
}

/**
 * Copy a local asset, prefab, script, or palette material (plus its referenced surfaces & images)
 * into a target shared library.
 */
export async function copyToSharedLibrary(
  s: Session,
  targetLibId: string,
  payload:
    | { kind: 'model'; id: string }
    | { kind: 'prefab'; id: string }
    | { kind: 'script'; id: string }
    | { kind: 'palette'; id: string },
): Promise<SaveLibraryOutcome> {
  const lib = await loadSharedLibrary(s, targetLibId);
  const next: GameLibrary = structuredClone(lib);
  const z = s.zone;

  if (payload.kind === 'model') {
    const asset = z.assets[payload.id];
    if (!asset) throw Error(`Model not found: ${payload.id}`);
    next.assets = { ...(next.assets ?? {}), [payload.id]: structuredClone(asset) };
  } else if (payload.kind === 'prefab') {
    const prefab = z.prefabs[payload.id];
    if (!prefab) throw Error(`Prefab not found: ${payload.id}`);
    next.prefabs = { ...(next.prefabs ?? {}), [payload.id]: structuredClone(prefab) };
    // Also copy referenced models & scripts used by prefab nodes so the prefab works standalone.
    for (const node of prefab.nodes) {
      if (node.mesh && z.assets[node.mesh] && !next.assets?.[node.mesh]) {
        next.assets = { ...(next.assets ?? {}), [node.mesh]: structuredClone(z.assets[node.mesh]) };
      }
      for (const att of node.scripts) {
        if (z.scripts[att.script] && !next.scripts?.[att.script]) {
          next.scripts = { ...(next.scripts ?? {}), [att.script]: structuredClone(z.scripts[att.script]) };
        }
      }
    }
  } else if (payload.kind === 'script') {
    const script = z.scripts[payload.id];
    if (!script) throw Error(`Script not found: ${payload.id}`);
    next.scripts = { ...(next.scripts ?? {}), [payload.id]: structuredClone(script) };
  } else if (payload.kind === 'palette') {
    const mat = (z.library.palette ?? []).find((m) => m.id === payload.id);
    if (!mat) throw Error(`Palette material not found: ${payload.id}`);
    const mats = next.materials ?? { surfaces: [], palette: [], images: {} };
    const surfaces = [...(mats.surfaces ?? [])];
    const palette = [...(mats.palette ?? [])];
    const images = { ...(mats.images ?? {}) };

    const palIdx = palette.findIndex((m) => m.id === mat.id);
    if (palIdx >= 0) palette[palIdx] = structuredClone(mat);
    else palette.push(structuredClone(mat));

    for (const ref of [mat.base, mat.resource, mat.cover, mat.effect, mat.activeSurface]) {
      if (!ref) continue;
      const sf = z.library.surfaces.find((x) => x.id === ref);
      if (!sf) continue;
      const sfIdx = surfaces.findIndex((x) => x.id === sf.id);
      if (sfIdx >= 0) surfaces[sfIdx] = structuredClone(sf);
      else surfaces.push(structuredClone(sf));
      for (const r of [...Object.values(sf.faces), ...(sf.variants ?? [])]) {
        if (!r) continue;
        for (const tex of [r.texture, r.normalTexture, r.emissiveTexture, r.heightTexture]) {
          if (!tex) continue;
          const resolved = imageKey(tex);
          if (z.library.images[resolved]) images[resolved] = z.library.images[resolved];
          else if (z.library.images[tex]) images[tex] = z.library.images[tex];
        }
      }
    }
    next.materials = { surfaces, palette, images };
  }

  return saveSharedLibrary(s, targetLibId, next);
}
