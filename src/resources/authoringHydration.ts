import { parse as parseYaml } from 'yaml';
import type { Zone } from '../engine/world';
import {
  clearResourceLibraries,
  parseLibrary,
  rememberResourceLibraries,
  type GameLibrary,
} from '../engine/gameplay/library';
import {
  parseModel,
} from '../vendor/yam';
import {
  parseAiPayload,
  parseMaterialPayload,
  parseRpgPayload,
  rpgResourceReferences,
} from './authoringSchemas';
import { validatePrefab } from './project';
import type { GatewayContentSession } from './gatewayContent';
import type { Resources } from './resolver';
import type { Descriptor, Ref } from './catalog';
import type { Prefab } from '../engine/scene';
import type { ModelRepresentation } from '../engine/representation';

export type HydratedAuthoringResources = {
  descriptors: Map<string, Descriptor>;
  refsById: Map<string, Ref[]>;
};

async function blobDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const type =
    bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
      ? 'png'
      : bytes[0] === 255 && bytes[1] === 216
        ? 'jpeg'
        : String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
          ? 'webp'
          : '';
  if (!type) throw Error('Expected PNG, JPEG or WebP texture');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `data:image/${type};base64,${btoa(binary)}`;
}

const refKey = (ref: Pick<Ref, 'id' | 'revision'>) => `${ref.id}@${ref.revision}`;

/**
 * Hydrate exact gateway resource references into a non-persistent GameLibrary
 * used by Studio viewport, pickers, playtest and simulation. Authored zone
 * fields keep logical IDs; pinned descriptors and runtime library data are
 * resolved from the authenticated gateway session only.
 */
export async function hydrateAuthoringResources(
  zone: Zone,
  resources: Resources,
  gateway: GatewayContentSession | undefined,
): Promise<HydratedAuthoringResources> {
  resources.clearPreferredExact();
  clearResourceLibraries(zone);
  const refs = zone.resourceRefs ?? [];
  if (!gateway || !refs.length) return { descriptors: new Map(), refsById: new Map() };
  const closure = await gateway.resolveAuthoringRefs(refs);
  const descriptors = new Map<string, Descriptor>();
  const refsById = new Map<string, Ref[]>();
  const logicalCounts = new Map<string, number>();
  for (const descriptor of closure.descriptors) {
    descriptors.set(refKey(descriptor), descriptor);
    const list = refsById.get(descriptor.id) ?? [];
    if (!list.some((entry) => entry.revision === descriptor.revision)) {
      list.push({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      });
    }
    refsById.set(descriptor.id, list);
    logicalCounts.set(descriptor.id, (logicalCounts.get(descriptor.id) ?? 0) + 1);
  }
  const multipleRevisions = [...logicalCounts.entries()].filter(([, count]) => count > 1);
  if (multipleRevisions.length) {
    throw Error(
      'Studio authoring hydration cannot represent multiple exact revisions of the same logical resource in one environment: ' +
        multipleRevisions
          .map(([id, count]) => `${id} (${refsById.get(id)?.map((ref) => ref.revision).join(', ')}; ${count} revisions)`)
          .join('; '),
    );
  }

  const blobs = new Map<string, Promise<Blob>>();
  const read = (descriptor: Descriptor) => {
    const key = refKey(descriptor);
    let pending = blobs.get(key);
    if (!pending) {
      pending = closure.read({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      });
      blobs.set(key, pending);
    }
    return pending;
  };

  const textures = new Map<string, string>();
  const textureFor = async (descriptor: Descriptor): Promise<string> => {
    const existing = textures.get(descriptor.id);
    if (existing) return existing;
    const url = await blobDataUrl(await read(descriptor));
    textures.set(descriptor.id, url);
    return url;
  };

  const scripts: NonNullable<GameLibrary['scripts']> = {};
  const prefabs: NonNullable<GameLibrary['prefabs']> = {};
  const assets: NonNullable<GameLibrary['assets']> = {};
  const surfaces: NonNullable<NonNullable<GameLibrary['materials']>['surfaces']> = [];
  const images: Record<string, string> = {};
  const libraries: GameLibrary[] = [];

  for (const descriptor of closure.descriptors) {
    if (descriptor.id.startsWith('engine:')) continue;
    if (descriptor.audience === 'client' && logicalCounts.get(descriptor.id) === 1) {
      resources.setPreferredExact({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      });
    }
    if (descriptor.kind === 'texture') {
      images[descriptor.id] = await textureFor(descriptor);
      continue;
    }
    if (descriptor.kind === 'script') {
      const source = await (await read(descriptor)).text();
      scripts[descriptor.id] = {
        source,
        defaults: {},
        profile: 'restricted',
        audience: descriptor.audience,
      };
      continue;
    }
    if (descriptor.kind === 'prefab') {
      const raw = await (await read(descriptor)).text();
      const parsed = parseYaml(raw, { maxAliasCount: 30 }) as unknown;
      validatePrefab(parsed as never);
      prefabs[descriptor.id] = parsed as Prefab;
      continue;
    }
    if (descriptor.kind === 'model') {
      if (
        descriptor.capabilities?.format === 'gltf' ||
        descriptor.capabilities?.format === 'glb'
      ) {
        continue;
      }
      const source = await (await read(descriptor)).text();
      const runtime = parseModel(source);
      assets[descriptor.id] = { kind: 'yam', source, runtime };
      continue;
    }
    if (descriptor.kind === 'material') {
      const source = await (await read(descriptor)).text();
      const surface = parseMaterialPayload(source, descriptor.id);
      for (const dependency of descriptor.dependencies) {
        if (dependency.id.startsWith('engine:')) continue;
        const dep = descriptors.get(refKey(dependency));
        if (!dep || dep.kind !== 'texture') continue;
        images[dependency.id] = await textureFor(dep);
      }
      surfaces.push(surface);
      continue;
    }
    if (descriptor.kind === 'library') {
      const raw = await (await read(descriptor)).text();
      const library = parseLibrary(raw);
      libraries.push({ ...library, id: library.id ?? descriptor.id });
      continue;
    }
    if (descriptor.kind === 'rpg') {
      const raw = await (await read(descriptor)).text();
      parseRpgPayload(raw, descriptor.id);
      libraries.push({ version: 1, id: descriptor.id, rpg: raw });
      continue;
    }
    if (descriptor.kind === 'ai') {
      const raw = await (await read(descriptor)).text();
      const ai = parseAiPayload(raw, descriptor.id);
      libraries.push({ version: 1, id: descriptor.id, rpg: '', ai });
      continue;
    }
    if (descriptor.kind === 'representation') {
      // Validate but keep representation payloads available for future hydration.
      const raw = await (await read(descriptor)).text();
      parseYaml(raw, { maxAliasCount: 30 });
    }
  }

  const aggregate: GameLibrary = {
    version: 1,
    id: 'gateway:resources',
    name: 'Gateway resources',
    rpg: '',
    ...(Object.keys(scripts).length ? { scripts } : {}),
    ...(Object.keys(prefabs).length ? { prefabs } : {}),
    ...(Object.keys(assets).length ? { assets } : {}),
    ...(surfaces.length || Object.keys(images).length
      ? { materials: { surfaces, images } }
      : {}),
  };
  const combined = [
    aggregate,
    ...libraries,
  ].filter(
    (lib) =>
      lib.rpg.trim() ||
      lib.ai ||
      lib.scripts ||
      lib.prefabs ||
      lib.assets ||
      lib.materials?.surfaces?.length ||
      Object.keys(lib.materials?.images ?? {}).length,
  );
  if (combined.length) rememberResourceLibraries(zone, combined);
  return { descriptors, refsById };
}

/** Scan authored fields for logical resource IDs that require exact environment pins. */
export function referencedAuthoringResourceIds(zone: Zone): Set<string> {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (
      typeof value === 'string' &&
      /^[a-z][a-z0-9.-]*:/i.test(value) &&
      !value.startsWith('engine:') &&
      !value.startsWith('project:')
    ) {
      out.add(value);
    }
  };
  const node = (entity: Zone['entities'][number]) => {
    add(entity.mesh);
    add(entity.representation?.base);
    for (const part of entity.representation?.parts ?? []) add(part.mesh);
    add(entity.solid?.material);
    for (const attachment of entity.scripts) add(attachment.script);
    add(entity.prefab);
    for (const override of entity.prefabOverrides ?? []) {
      if (override.remove || override.path.length === 0) continue;
      const value = override.value;
      if (override.path[0] === 'scripts' && Array.isArray(value)) {
        for (const attachment of value) {
          if (attachment && typeof attachment === 'object') {
            add((attachment as { script?: unknown }).script);
          }
        }
      } else if (override.path[0] === 'mesh' && override.path.length === 1) {
        add(value);
      } else if (override.path[0] === 'solid' && value && typeof value === 'object') {
        if (override.path.length === 1) add((value as { material?: unknown }).material);
        else if (override.path.length === 2 && override.path[1] === 'material') add(value);
      } else if (override.path[0] === 'representation') {
        if (override.path.length === 1 && value && typeof value === 'object') {
          const representation = value as {
            base?: string;
            parts?: Array<{ mesh?: string }>;
          };
          add(representation.base);
          for (const part of representation.parts ?? []) add(part.mesh);
        } else if (override.path.length === 2 && override.path[1] === 'base') {
          add(value);
        } else if (override.path[1] === 'parts') {
          if (override.path.length === 3 && value && typeof value === 'object') {
            add((value as { mesh?: unknown }).mesh);
          } else if (override.path.length === 4 && override.path[3] === 'mesh') {
            add(value);
          }
        }
      }
    }
  };
  for (const entity of zone.entities) node(entity);
  for (const prefab of Object.values(zone.prefabs)) {
    for (const entity of prefab.nodes) node(entity);
  }
  for (const [id, asset] of Object.entries(zone.assets)) {
    add(id);
    if (asset.kind !== 'yam') continue;
    try {
      const model = parseModel(asset.source);
      for (const spec of model.brushes.values()) {
        for (const token of String(spec).split('+')) {
          add(token.trim().split('#')[0]);
        }
      }
    } catch {
      // Invalid local Yam is reported by validation; ignore scanning errors here.
    }
  }
  if (zone.rpg) {
    try {
      for (const ref of rpgResourceReferences(parseRpgPayload(zone.rpg, 'zone.rpg'))) {
        add(ref.id);
      }
    } catch {
      // Invalid RPG text is reported by existing validation.
    }
  }
  return out;
}
