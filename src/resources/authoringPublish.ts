import { parse, stringify } from 'yaml';
import type { Zone } from '../engine/world';
import { applyLibraries, librariesFor } from '../engine/gameplay/library';
import {
  hasAuthoritativeAiFields,
  stripAuthoritativeAiFields,
} from '../engine/ai/definitions';
import type { Region, Surface } from '../engine/materials';
import type { ModelRepresentation } from '../engine/representation';
import type { Prefab } from '../engine/scene';
import { parseModel } from '../vendor/yam';
import { validatePrefab } from './project';
import {
  payloadRequiredReferences,
  serializeAiDefinitions,
  serializeMaterial,
  serializePrefab,
  serializeRepresentation,
} from './authoringSchemas';
import {
  reference,
  resourceId,
  type Audience,
  type Descriptor,
  type Kind,
  type Ref,
  type ResourceId,
  type ResourceRestriction,
} from './catalog';
import type { ContentResourceDetail, ContentVisibility } from '../../Server/packages/shared/content';
import type { GatewayContentSession } from './gatewayContent';

export type PublicationDependency =
  | { ref: Ref; stepKey?: undefined }
  | { stepKey: string; ref?: undefined };

export type PublicationStep = {
  key: string;
  id: ResourceId;
  kind: Kind;
  audience: Audience;
  visibility: ContentVisibility;
  bytes: Uint8Array<ArrayBuffer>;
  dependencies: PublicationDependency[];
  restrictions?: ResourceRestriction[];
  title?: string;
  description?: string;
  source: string;
};

export type PublicationPlan = {
  namespace: string;
  rootKey: string;
  rootId: ResourceId;
  rootKind: Kind;
  steps: PublicationStep[];
  publish: boolean;
};

export type PublicationRequest = {
  path?: string;
  title?: string;
  description?: string;
  visibility?: ContentVisibility;
  /** Creator-declared restrictions for all newly created steps in this plan. */
  restrictions?: ResourceRestriction[];
  publish?: boolean;
};

type PlannerContext = {
  gateway: GatewayContentSession;
  zone: Zone;
  effective: Zone;
  namespace: string;
  visibility: ContentVisibility;
  restrictions?: ResourceRestriction[];
  catalogById: Map<string, Descriptor>;
  usedIds: Set<string>;
  steps: Map<string, PublicationStep>;
  pending: Map<string, Promise<string>>;
  resolvedExisting: Map<string, Descriptor | undefined>;
};

function safeSegment(value: string, fallback = 'resource') {
  const cleaned = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => segment.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[-.]+/, ''))
    .join('/');
  return cleaned || fallback;
}

function localBaseId(id: string) {
  return id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
}

function localKey(kind: Kind, id: string) {
  return `${kind}:${id}`;
}

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
}

function asRef(descriptor: Descriptor): Ref {
  return reference({
    id: descriptor.id,
    revision: descriptor.revision,
    ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
  });
}

async function lookupExisting(
  ctx: PlannerContext,
  id: string,
): Promise<Descriptor | undefined> {
  if (!id || !id.includes(':') || id.startsWith('engine:')) return undefined;
  if (ctx.catalogById.has(id)) return ctx.catalogById.get(id);
  if (ctx.resolvedExisting.has(id)) return ctx.resolvedExisting.get(id);
  let found: Descriptor | undefined;
  try {
    const detail = await ctx.gateway.detail(id);
    const revision =
      detail.revisions.find((entry) => entry.revision === detail.publishedRevision) ??
      detail.revisions[detail.revisions.length - 1];
    if (revision && revision.state === 'published') {
      found = {
        id: revision.id,
        revision: revision.revision,
        sha256: revision.sha256,
        kind: revision.kind,
        audience: revision.audience,
        size: revision.size,
        dependencies: revision.dependencies,
        ...(revision.capabilities ? { capabilities: revision.capabilities } : {}),
        ...(revision.restrictions?.length ? { restrictions: revision.restrictions } : {}),
        ...(revision.restrictionProvenance?.length
          ? { restrictionProvenance: revision.restrictionProvenance }
          : {}),
      };
    }
  } catch {
    found = undefined;
  }
  ctx.resolvedExisting.set(id, found);
  return found;
}

function allocId(
  ctx: PlannerContext,
  kind: Kind,
  localId: string,
  path?: string,
): ResourceId {
  const folder =
    kind === 'model'
      ? 'models'
      : kind === 'material'
        ? 'materials'
        : kind === 'texture'
          ? 'textures'
          : kind === 'script'
            ? 'scripts'
            : kind === 'prefab'
              ? 'prefabs'
              : kind === 'representation'
                ? 'representations'
                : kind === 'model-regions'
                  ? 'model-regions'
                : kind === 'rig-calibration'
                  ? 'rig-calibrations'
                : kind === 'animation-profile'
                  ? 'animation-profiles'
                : kind === 'ui'
                  ? 'ui'
                : kind === 'rpg'
                  ? 'rpg'
                  : kind === 'ai'
                    ? 'ai'
                    : 'content';
  const suffix =
    kind === 'model'
      ? '.yaml'
      : kind === 'material'
        ? '.yaml'
        : kind === 'script'
          ? '.lua'
          : kind === 'prefab'
            ? '.json'
            : kind === 'representation' ||
                kind === 'model-regions' ||
                kind === 'rig-calibration' ||
                kind === 'animation-profile' ||
                kind === 'ai'
              ? '.json'
              : kind === 'rpg' || kind === 'ui'
                ? '.yaml'
                : '';
  const basePath = path
    ? safeSegment(path, 'resource')
    : `${folder}/${safeSegment(localBaseId(localId), 'resource')}${suffix}`;
  let targetPath = basePath;
  let attempt = 1;
  while (true) {
    const id = resourceId(`${ctx.namespace}:${targetPath}`);
    if (!ctx.usedIds.has(id) && !ctx.catalogById.has(id)) {
      ctx.usedIds.add(id);
      return id;
    }
    if (path) {
      throw Error(`Gateway resource already exists: ${id}`);
    }
    attempt++;
    const dot = basePath.lastIndexOf('.');
    targetPath =
      dot > basePath.lastIndexOf('/')
        ? `${basePath.slice(0, dot)}-${attempt}${basePath.slice(dot)}`
        : `${basePath}-${attempt}`;
  }
}

function addDependency(dependencies: PublicationDependency[], dependency: PublicationDependency) {
  if (dependency.ref) {
    const key = `${dependency.ref.id}@${dependency.ref.revision}`;
    if (
      dependencies.some(
        (entry) => entry.ref && `${entry.ref.id}@${entry.ref.revision}` === key,
      )
    ) {
      return;
    }
    dependencies.push(dependency);
    return;
  }
  if (dependencies.some((entry) => entry.stepKey === dependency.stepKey)) return;
  dependencies.push(dependency);
}

function registerStep(
  ctx: PlannerContext,
  key: string,
  id: ResourceId,
  step: Omit<PublicationStep, 'key' | 'id' | 'visibility'>,
) {
  const existing = ctx.steps.get(key);
  if (existing) return existing.id;
  ctx.steps.set(key, {
    key,
    id,
    visibility: ctx.visibility,
    ...(ctx.restrictions !== undefined ? { restrictions: ctx.restrictions } : {}),
    ...step,
  });
  return id;
}

function parseDataUrl(url: string): { bytes: Uint8Array<ArrayBuffer>; ext: string } {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.*)$/s.exec(url);
  if (!match) throw Error('Expected an embedded PNG, JPEG or WebP image');
  const binary = atob(match[2]!);
  const bytes = new Uint8Array(binary.length) as Uint8Array<ArrayBuffer>;
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const ext = match[1] === 'jpeg' || match[1] === 'jpg' ? 'jpg' : match[1]!;
  return { bytes, ext };
}

async function planLocalScript(
  ctx: PlannerContext,
  localId: string,
  options: PublicationRequest = {},
): Promise<string> {
  const key = localKey('script', localId);
  const pending = ctx.pending.get(key);
  if (pending) return pending;
  const task = (async () => {
    const script = ctx.effective.scripts[localId];
    if (!script) throw Error(`Local script "${localId}" is unavailable`);
    if (ctx.effective.assets[localId] || ctx.effective.prefabs[localId]) {
      throw Error(`Local resource ID collision for "${localId}"`);
    }
    const id = allocId(ctx, 'script', localId, options.path);
    const audience: Audience = script.audience === 'server' ? 'server' : 'client';
    registerStep(ctx, key, id, {
      kind: 'script',
      audience,
      bytes: bytesOf(script.source),
      dependencies: [],
      ...(options.title ? { title: options.title } : {}),
      ...(options.description ? { description: options.description } : {}),
      source: `Local script ${localId}`,
    });
    return id;
  })();
  ctx.pending.set(key, task);
  try {
    return await task;
  } catch (error) {
    ctx.pending.delete(key);
    throw error;
  }
}

async function planLocalTexture(
  ctx: PlannerContext,
  textureKey: string,
): Promise<string> {
  const key = localKey('texture', textureKey);
  const pending = ctx.pending.get(key);
  if (pending) return pending;
  const task = (async () => {
    if (textureKey.includes(':')) {
      const existing = await lookupExisting(ctx, textureKey);
      if (existing?.kind === 'texture') return existing.id;
    }
    const data = ctx.effective.library.images[textureKey] ?? ctx.zone.library.images[textureKey];
    if (!data) throw Error(`Texture "${textureKey}" is unavailable in the project`);
    const parsed = parseDataUrl(data);
    const id = allocId(
      ctx,
      'texture',
      textureKey,
      `textures/${safeSegment(localBaseId(textureKey), 'texture')}.${parsed.ext}`,
    );
    registerStep(ctx, key, id, {
      kind: 'texture',
      audience: 'client',
      bytes: parsed.bytes,
      dependencies: [],
      source: `Local texture ${textureKey}`,
    });
    return id;
  })();
  ctx.pending.set(key, task);
  try {
    return await task;
  } catch (error) {
    ctx.pending.delete(key);
    throw error;
  }
}

async function resolveTextureReference(
  ctx: PlannerContext,
  value: string,
  dependencies: PublicationDependency[],
): Promise<string> {
  if (value.includes(':') && !value.startsWith('engine:')) {
    const existing = await lookupExisting(ctx, value);
    if (existing?.kind === 'texture') {
      addDependency(dependencies, { ref: asRef(existing) });
      return existing.id;
    }
  }
  const target = await planLocalTexture(ctx, value);
  const key = localKey('texture', value);
  if (ctx.steps.has(key)) addDependency(dependencies, { stepKey: key });
  else {
    const existing = await lookupExisting(ctx, target);
    if (existing) addDependency(dependencies, { ref: asRef(existing) });
  }
  return target;
}

async function planLocalMaterial(
  ctx: PlannerContext,
  surfaceId: string,
  options: PublicationRequest = {},
): Promise<string> {
  const key = localKey('material', surfaceId);
  const pending = ctx.pending.get(key);
  if (pending) return pending;
  const task = (async () => {
    const surface = ctx.effective.library.surfaces.find((entry) => entry.id === surfaceId);
    if (!surface) throw Error(`Local material "${surfaceId}" is unavailable`);
    const id = allocId(ctx, 'material', surfaceId, options.path);
    const dependencies: PublicationDependency[] = [];
    const copy = structuredClone(surface);
    const rewriteRegion = async (region: Region | undefined) => {
      if (!region) return;
      for (const field of ['texture', 'normalTexture', 'emissiveTexture', 'heightTexture'] as const) {
        const value = region[field];
        if (value === undefined) continue;
        region[field] = await resolveTextureReference(ctx, value, dependencies);
      }
    };
    for (const region of Object.values(copy.faces)) await rewriteRegion(region);
    for (const region of copy.variants ?? []) await rewriteRegion(region);
    copy.id = id;
    registerStep(ctx, key, id, {
      kind: 'material',
      audience: 'client',
      bytes: bytesOf(serializeMaterial(copy)),
      dependencies,
      ...(options.title ? { title: options.title } : {}),
      ...(options.description ? { description: options.description } : {}),
      source: `Local material ${surfaceId}`,
    });
    return id;
  })();
  ctx.pending.set(key, task);
  try {
    return await task;
  } catch (error) {
    ctx.pending.delete(key);
    throw error;
  }
}

async function resolveMaterialReference(
  ctx: PlannerContext,
  value: string,
  dependencies: PublicationDependency[],
): Promise<string> {
  if (value.includes(':') && !value.startsWith('engine:')) {
    const existing = await lookupExisting(ctx, value);
    if (existing?.kind === 'material') {
      addDependency(dependencies, { ref: asRef(existing) });
      return existing.id;
    }
  }
  const local = ctx.effective.library.surfaces.find(
    (entry) => entry.id === value || entry.name === value,
  );
  if (!local) {
    if (value.includes(':') && !value.startsWith('engine:')) {
      throw Error(`Material resource "${value}" is unavailable on the gateway`);
    }
    return value;
  }
  const target = await planLocalMaterial(ctx, local.id);
  addDependency(dependencies, { stepKey: localKey('material', local.id) });
  return target;
}

async function planLocalModel(
  ctx: PlannerContext,
  assetId: string,
  options: PublicationRequest = {},
): Promise<string> {
  const key = localKey('model', assetId);
  const pending = ctx.pending.get(key);
  if (pending) return pending;
  const task = (async () => {
    const asset = ctx.effective.assets[assetId];
    if (!asset) throw Error(`Local model "${assetId}" is unavailable`);
    if (asset.kind !== 'yam') {
      throw Error(`Local model "${assetId}" has unsupported format "${asset.kind}"`);
    }
    const parsed = parseModel(asset.source);
    const document = parse(asset.source, { maxAliasCount: 30 }) as Record<string, unknown>;
    const dependencies: PublicationDependency[] = [];
    const brushes = document.brushes as Record<string, string> | undefined;
    if (brushes) {
      for (const [brushId, specification] of Object.entries(brushes)) {
        const tokens: string[] = [];
        for (const rawToken of String(specification).split('+')) {
          const trimmed = rawToken.trim();
          if (!trimmed) continue;
          const hash = trimmed.indexOf('#');
          const base = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
          const suffix = hash >= 0 ? trimmed.slice(hash) : '';
          tokens.push((await resolveMaterialReference(ctx, base, dependencies)) + suffix);
        }
        brushes[brushId] = tokens.join('+');
      }
    }
    const id = allocId(ctx, 'model', assetId, options.path);
    registerStep(ctx, key, id, {
      kind: 'model',
      audience: 'client',
      bytes: bytesOf(stringify(document)),
      dependencies,
      ...(options.title ? { title: options.title } : {}),
      ...(options.description ? { description: options.description } : {}),
      source: `Local Yam model ${assetId} (${parsed.layers.length} layers)`,
    });
    return id;
  })();
  ctx.pending.set(key, task);
  try {
    return await task;
  } catch (error) {
    ctx.pending.delete(key);
    throw error;
  }
}

async function resolveModelReference(
  ctx: PlannerContext,
  value: string,
  dependencies: PublicationDependency[],
): Promise<string> {
  if (value.startsWith('engine:')) return value;
  if (value.includes(':')) {
    const existing = await lookupExisting(ctx, value);
    if (existing?.kind === 'model') {
      addDependency(dependencies, { ref: asRef(existing) });
      return existing.id;
    }
    const local = ctx.effective.assets[value];
    if (local) {
      const target = await planLocalModel(ctx, value);
      addDependency(dependencies, { stepKey: localKey('model', value) });
      return target;
    }
    throw Error(`Model resource "${value}" is not published or authorized`);
  }
  if (!ctx.effective.assets[value]) {
    throw Error(`Model "${value}" is not available in the project`);
  }
  const target = await planLocalModel(ctx, value);
  addDependency(dependencies, { stepKey: localKey('model', value) });
  return target;
}

async function resolveRegionSetReference(
  ctx: PlannerContext,
  value: string,
  dependencies: PublicationDependency[],
): Promise<string> {
  if (value.startsWith('engine:')) return value;
  const local = ctx.zone.modelRegionResources?.find((entry) => entry.id === value);
  if (local) {
    const key = localKey('model-regions', value);
    const existing = ctx.steps.get(key);
    if (existing) {
      addDependency(dependencies, { stepKey: key });
      return existing.id;
    }
    const regionDependencies: PublicationDependency[] = [];
    const base = await resolveModelReference(ctx, local.value.base, regionDependencies);
    if (base.startsWith('engine:')) {
      addDependency(regionDependencies, { ref: reference(local.baseRef) });
    } else {
      const baseRef = regionDependencies.find((entry) => entry.ref?.id === base)?.ref;
      if (!baseRef || baseRef.revision !== local.baseRef.revision ||
          (local.baseRef.sha256 && baseRef.sha256 !== local.baseRef.sha256)) {
        throw Error(`Published base for model region set "${value}" does not match its authored revision`);
      }
    }
    const id = allocId(ctx, 'model-regions', value);
    registerStep(ctx, key, id, {
      kind: 'model-regions',
      audience: 'client',
      bytes: bytesOf(JSON.stringify({ ...local.value, base })),
      dependencies: regionDependencies,
      source: `Local model region set ${value}`,
    });
    addDependency(dependencies, { stepKey: key });
    return id;
  }
  const existing = await lookupExisting(ctx, value);
  if (!existing || existing.kind !== 'model-regions') {
    throw Error(`Model region set "${value}" is unavailable or not a model region set`);
  }
  addDependency(dependencies, { ref: asRef(existing) });
  return existing.id;
}

async function resolveRigCalibrationReference(
  ctx: PlannerContext,
  value: string,
  dependencies: PublicationDependency[],
): Promise<string> {
  if (value.startsWith('engine:')) return value;
  const local = ctx.zone.rigCalibrationResources?.find((entry) => entry.id === value);
  if (local) {
    const key = localKey('rig-calibration', value);
    const existing = ctx.steps.get(key);
    if (existing) {
      addDependency(dependencies, { stepKey: key });
      return existing.id;
    }
    const id = allocId(ctx, 'rig-calibration', value);
    registerStep(ctx, key, id, {
      kind: 'rig-calibration',
      audience: 'client',
      bytes: bytesOf(JSON.stringify(local.value)),
      dependencies: [],
      ...(local.restrictions?.length ? { restrictions: [...local.restrictions] } : {}),
      title: local.title,
      source: `Local rig calibration ${value}`,
    });
    addDependency(dependencies, { stepKey: key });
    return id;
  }
  const existing = await lookupExisting(ctx, value);
  if (!existing || existing.kind !== 'rig-calibration') {
    throw Error(`Rig calibration "${value}" is unavailable or not a rig-calibration`);
  }
  addDependency(dependencies, { ref: asRef(existing) });
  return existing.id;
}

async function resolveAnimationProfileReference(
  ctx: PlannerContext,
  value: string,
  dependencies: PublicationDependency[],
): Promise<string> {
  if (value.startsWith('engine:')) return value;
  const local = ctx.zone.animationProfileResources?.find((entry) => entry.id === value);
  if (local) {
    const key = localKey('animation-profile', value);
    const existing = ctx.steps.get(key);
    if (existing) {
      addDependency(dependencies, { stepKey: key });
      return existing.id;
    }
    const profileDependencies: PublicationDependency[] = [];
    const clips = [];
    for (const clip of local.value.clips) {
      if (clip.bank) {
        const bank = await resolveModelReference(ctx, clip.bank, profileDependencies);
        clips.push({ ...clip, bank });
      } else {
        clips.push(clip);
      }
    }
    const id = allocId(ctx, 'animation-profile', value);
    registerStep(ctx, key, id, {
      kind: 'animation-profile',
      audience: 'client',
      bytes: bytesOf(JSON.stringify({ ...local.value, clips })),
      dependencies: profileDependencies,
      ...(local.restrictions?.length ? { restrictions: [...local.restrictions] } : {}),
      title: local.title,
      source: `Local animation profile ${value}`,
    });
    addDependency(dependencies, { stepKey: key });
    return id;
  }
  const existing = await lookupExisting(ctx, value);
  if (!existing || existing.kind !== 'animation-profile') {
    throw Error(`Animation profile "${value}" is unavailable or not an animation-profile`);
  }
  addDependency(dependencies, { ref: asRef(existing) });
  return existing.id;
}

async function planLocalPrefab(
  ctx: PlannerContext,
  prefabId: string,
  options: PublicationRequest = {},
): Promise<string> {
  const key = localKey('prefab', prefabId);
  const pending = ctx.pending.get(key);
  if (pending) return pending;
  const task = (async () => {
    const source = ctx.effective.prefabs[prefabId];
    if (!source) throw Error(`Local prefab "${prefabId}" is unavailable`);
    const prefab: Prefab = structuredClone(source);
    const dependencies: PublicationDependency[] = [];
    for (const node of prefab.nodes) {
      if (hasAuthoritativeAiFields(node)) {
        throw Error(
          `Prefab "${prefabId}" contains server-authoritative AI fields; publish it as server content with a client projection instead`,
        );
      }
      if (node.mesh) node.mesh = await resolveModelReference(ctx, node.mesh, dependencies);
      if (node.representation) {
        if (node.representation.base) {
          node.representation.base = await resolveModelReference(
            ctx,
            node.representation.base,
            dependencies,
          );
        }
        for (const part of node.representation.parts ?? []) {
          part.mesh = await resolveModelReference(ctx, part.mesh, dependencies);
        }
        if (node.representation.regionSet) {
          node.representation.regionSet = await resolveRegionSetReference(
            ctx, node.representation.regionSet, dependencies,
          );
        }
        if (node.representation.rigCalibration) {
          node.representation.rigCalibration = await resolveRigCalibrationReference(
            ctx, node.representation.rigCalibration, dependencies,
          );
        }
        if (node.representation.animationProfile) {
          node.representation.animationProfile = await resolveAnimationProfileReference(
            ctx, node.representation.animationProfile, dependencies,
          );
        }
      }
      if (node.solid?.material) {
        node.solid.material = await resolveMaterialReference(
          ctx,
          node.solid.material,
          dependencies,
        );
      }
      for (const attachment of node.scripts) {
        if (!attachment.script.includes(':') || attachment.script.startsWith('engine:')) {
          const localScript = attachment.script;
          const target = await planLocalScript(ctx, localScript);
          if (ctx.steps.get(localKey('script', localScript))?.audience === 'server') {
            throw Error(
              `Prefab "${prefabId}" attaches server-only script "${localScript}"; publish server-prefab projections instead`,
            );
          }
          attachment.script = target;
          addDependency(dependencies, { stepKey: localKey('script', localScript) });
        } else {
          const existing = await lookupExisting(ctx, attachment.script);
          if (!existing || existing.kind !== 'script' || existing.audience !== 'client') {
            throw Error(
              `Script resource "${attachment.script}" is unavailable or server-only; client prefabs require client-visible scripts`,
            );
          }
          addDependency(dependencies, { ref: asRef(existing) });
        }
      }
    }
    validatePrefab(prefab);
    const id = allocId(ctx, 'prefab', prefabId, options.path);
    registerStep(ctx, key, id, {
      kind: 'prefab',
      audience: 'client',
      bytes: bytesOf(serializePrefab(prefab)),
      dependencies,
      title: options.title ?? prefab.name,
      ...(options.description ? { description: options.description } : {}),
      source: `Local prefab ${prefabId} (${prefab.nodes.length} nodes)`,
    });
    return id;
  })();
  ctx.pending.set(key, task);
  try {
    return await task;
  } catch (error) {
    ctx.pending.delete(key);
    throw error;
  }
}

async function createContext(
  gateway: GatewayContentSession,
  zone: Zone,
  visibility: ContentVisibility,
  restrictions?: ResourceRestriction[],
): Promise<PlannerContext> {
  if (!gateway.namespace) await gateway.list({ limit: 1 });
  const catalogById = new Map<string, Descriptor>();
  for (const descriptor of gateway.catalog?.resources ?? []) {
    if (!catalogById.has(descriptor.id)) catalogById.set(descriptor.id, descriptor);
  }
  const attached = librariesFor(zone);
  return {
    gateway,
    zone,
    effective: attached?.length ? applyLibraries(zone, attached) : zone,
    namespace: gateway.namespace,
    visibility,
    ...(restrictions !== undefined ? { restrictions } : {}),
    catalogById,
    usedIds: new Set(),
    steps: new Map(),
    pending: new Map(),
    resolvedExisting: new Map(),
  };
}

function finishPlan(ctx: PlannerContext, rootKey: string, publish: boolean): PublicationPlan {
  const steps = [...ctx.steps.values()];
  const root = ctx.steps.get(rootKey);
  if (!root) throw Error('Publication plan has no root resource');
  return {
    namespace: ctx.namespace,
    rootKey,
    rootId: root.id,
    rootKind: root.kind,
    steps,
    publish,
  };
}

export async function planProjectPrefabPublication(
  gateway: GatewayContentSession,
  zone: Zone,
  prefabId: string,
  request: PublicationRequest = {},
): Promise<PublicationPlan> {
  const ctx = await createContext(gateway, zone, request.visibility ?? 'public', request.restrictions);
  const rootId = await planLocalPrefab(ctx, prefabId, request);
  const rootKey = localKey('prefab', prefabId);
  const step = ctx.steps.get(rootKey);
  if (!step) throw Error('Prefab publication plan was not created');
  step.id = rootId as ResourceId;
  return finishPlan(ctx, rootKey, request.publish === true);
}

export async function planProjectMaterialPublication(
  gateway: GatewayContentSession,
  zone: Zone,
  surfaceId: string,
  request: PublicationRequest = {},
): Promise<PublicationPlan> {
  const ctx = await createContext(gateway, zone, request.visibility ?? 'public', request.restrictions);
  const rootId = await planLocalMaterial(ctx, surfaceId, request);
  const rootKey = localKey('material', surfaceId);
  const step = ctx.steps.get(rootKey);
  if (!step) throw Error('Material publication plan was not created');
  step.id = rootId as ResourceId;
  return finishPlan(ctx, rootKey, request.publish === true);
}

export async function planProjectModelPublication(
  gateway: GatewayContentSession,
  zone: Zone,
  assetId: string,
  request: PublicationRequest = {},
): Promise<PublicationPlan> {
  const ctx = await createContext(gateway, zone, request.visibility ?? 'public', request.restrictions);
  await planLocalModel(ctx, assetId, request);
  const rootKey = localKey('model', assetId);
  return finishPlan(ctx, rootKey, request.publish === true);
}

export async function planProjectScriptPublication(
  gateway: GatewayContentSession,
  zone: Zone,
  scriptId: string,
  request: PublicationRequest = {},
): Promise<PublicationPlan> {
  const ctx = await createContext(gateway, zone, request.visibility ?? 'public', request.restrictions);
  await planLocalScript(ctx, scriptId, request);
  const rootKey = localKey('script', scriptId);
  return finishPlan(ctx, rootKey, request.publish === true);
}

export async function planProjectGameplayPublication(
  gateway: GatewayContentSession,
  zone: Zone,
  kind: 'rpg' | 'ai',
  request: PublicationRequest = {},
): Promise<PublicationPlan> {
  const visibility = request.visibility ?? 'public';
  const ctx = await createContext(gateway, zone, visibility, request.restrictions);
  const effective = ctx.effective;
  let source =
    kind === 'rpg'
      ? effective.rpg ?? zone.rpg ?? ''
      : serializeAiDefinitions(effective.ai ?? zone.ai ?? {});
  if (!source.length) throw Error(`The project has no ${kind.toUpperCase()} definitions to publish`);
  const id = allocId(
    ctx,
    kind,
    request.path ?? `${kind}-package`,
    request.path ?? `${kind}-package.${kind === 'rpg' ? 'yaml' : 'json'}`,
  );
  const dependencies: PublicationDependency[] = [];
  if (kind === 'rpg' && zone.modelRegionResources?.length) {
    const document = parse(source);
    const visit = async (value: unknown): Promise<void> => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const item of value) await visit(item);
        return;
      }
      const record = value as Record<string, unknown>;
      if (typeof record.regionSet === 'string' &&
          zone.modelRegionResources?.some((entry) => entry.id === record.regionSet)) {
        record.regionSet = await resolveRegionSetReference(ctx, record.regionSet, dependencies);
      }
      for (const child of Object.values(record)) await visit(child);
    };
    await visit(document);
    source = stringify(document);
  }
  const bytes = bytesOf(source);
  const refs = payloadRequiredReferences(kind, id, bytes);
  for (const required of refs) {
    let planned = false;
    for (const step of ctx.steps.values()) {
      if (step.id === required.id && step.kind === required.kind) {
        planned = true;
        break;
      }
    }
    if (planned) continue;
    const existing = await lookupExisting(ctx, required.id);
    if (!existing || existing.kind !== required.kind) {
      throw Error(
        `RPG/AI package references ${required.kind} "${required.id}", which is not published or authorized`,
      );
    }
    addDependency(dependencies, { ref: asRef(existing) });
  }
  const key = localKey(kind, id);
  registerStep(ctx, key, id, {
    kind,
    audience: kind === 'ai' ? 'server' : 'client',
    bytes,
    dependencies,
    ...(request.title ? { title: request.title } : {}),
    ...(request.description ? { description: request.description } : {}),
    source: `Project ${kind.toUpperCase()} definitions`,
  });
  return finishPlan(ctx, key, request.publish === true);
}

export async function planMaterialFromTextures(
  gateway: GatewayContentSession,
  request: PublicationRequest & {
    role?: Surface['role'];
    textures: {
      color: string;
      normal?: string;
      emissive?: string;
      height?: string;
      tile?: [number, number];
      atlasCols?: number;
      atlasRows?: number;
    };
  },
): Promise<PublicationPlan> {
  const oriented = await createContext(
    gateway,
    gatewayAudienceZone(),
    request.visibility ?? 'public',
    request.restrictions,
  );
  const dependencies: PublicationDependency[] = [];
  const refs: Ref[] = [];
  const getTexture = async (id: string) => {
    const existing = await lookupExisting(oriented, id);
    if (!existing || existing.kind !== 'texture') {
      throw Error(`Texture resource "${id}" is unavailable or not a texture`);
    }
    if (!refs.some((ref) => ref.id === existing.id && ref.revision === existing.revision)) {
      refs.push(asRef(existing));
    }
    return existing.id;
  };
  const color = await getTexture(request.textures.color);
  const normal = request.textures.normal ? await getTexture(request.textures.normal) : undefined;
  const emissive = request.textures.emissive
    ? await getTexture(request.textures.emissive)
    : undefined;
  const height = request.textures.height ? await getTexture(request.textures.height) : undefined;
  for (const ref of refs) addDependency(dependencies, { ref });
  const region: Region = {
    texture: color,
    ...(normal ? { normalTexture: normal } : {}),
    ...(emissive ? { emissiveTexture: emissive } : {}),
    ...(height ? { heightTexture: height } : {}),
    ...(request.textures.tile ? { tile: request.textures.tile } : {}),
    ...(request.textures.atlasCols ? { atlasCols: request.textures.atlasCols } : {}),
    ...(request.textures.atlasRows ? { atlasRows: request.textures.atlasRows } : {}),
  };
  const leaf = request.path?.split('/').pop()?.replace(/\.[^.]+$/, '') ?? 'material';
  const surface: Surface = {
    id: leaf,
    name: request.title ?? leaf,
    role: request.role ?? 'base',
    opacity: 'opaque',
    faces: { all: region },
  };
  const id = allocId(oriented, 'material', request.path ?? `${leaf}.yaml`, request.path);
  const key = localKey('material', id);
  registerStep(oriented, key, id, {
    kind: 'material',
    audience: 'client',
    bytes: bytesOf(serializeMaterial(surface)),
    dependencies,
    ...(request.title ? { title: request.title } : {}),
    ...(request.description ? { description: request.description } : {}),
    source: `Material referencing gateway textures ${refs.map((ref) => ref.id).join(', ')}`,
  });
  return finishPlan(oriented, key, request.publish === true);
}

function gatewayAudienceZone(): Zone {
  // Planning-only context for resources that reference existing gateway content
  // and do not need a live world document.
  const bases: Zone['library'] = { surfaces: [], images: {} };
  return {
    id: 'gateway-authoring',
    name: 'Gateway authoring',
    terrain: undefined as never,
    generator: undefined as never,
    environment: undefined as never,
    spawns: {},
    transitions: {},
    metadata: {},
    entities: [],
    prefabs: {},
    scripts: {},
    assets: {},
    library: bases,
  };
}

export async function planGatewayPrefabPublication(
  gateway: GatewayContentSession,
  request: PublicationRequest & {
    model: string;
    material?: string;
  },
): Promise<PublicationPlan> {
  const ctx = await createContext(
    gateway,
    gatewayAudienceZone(),
    request.visibility ?? 'public',
    request.restrictions,
  );
  const model = await lookupExisting(ctx, request.model);
  if (!model || model.kind !== 'model') {
    throw Error(`Model resource "${request.model}" is unavailable or not a model`);
  }
  const dependencies: PublicationDependency[] = [];
  addDependency(dependencies, { ref: asRef(model) });
  let material: Descriptor | undefined;
  if (request.material) {
    material = await lookupExisting(ctx, request.material);
    if (!material || material.kind !== 'material') {
      throw Error(`Material resource "${request.material}" is unavailable or not a material`);
    }
    addDependency(dependencies, { ref: asRef(material) });
  }
  const leaf = request.path?.split('/').pop()?.replace(/\.[^.]+$/, '') ?? 'prefab';
  const name = request.title?.trim() || leaf;
  const prefab: Prefab = {
    name,
    nodes: [
      {
        id: 'gateway-root',
        name,
        enabled: true,
        transform: { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 1 },
        mesh: model.id,
        scripts: [],
        wires: [],
      },
      ...(material
        ? [
            {
              id: 'gateway-material-panel',
              name: 'Material panel',
              parent: 'gateway-root',
              enabled: true,
              transform: { x: 1.2, y: 0.5, z: 0, pitch: 0, yaw: 0, roll: 0, scale: 0.8 },
              solid: {
                width: 1,
                height: 1,
                depth: 0.2,
                color: '#ffffff',
                material: material.id,
              },
              scripts: [],
              wires: [],
            },
          ]
        : []),
    ],
  };
  validatePrefab(prefab);
  const id = allocId(ctx, 'prefab', request.path ?? `${leaf}.json`, request.path ?? `prefabs/${leaf}.json`);
  const key = localKey('prefab', id);
  registerStep(ctx, key, id, {
    kind: 'prefab',
    audience: 'client',
    bytes: bytesOf(serializePrefab(prefab)),
    dependencies,
    title: name,
    ...(request.description ? { description: request.description } : {}),
    source: `Gateway prefab ${model.id}${material ? ` + ${material.id}` : ''}`,
  });
  return finishPlan(ctx, key, request.publish === true);
}

export async function planRepresentationPublication(
  gateway: GatewayContentSession,
  request: PublicationRequest & ModelRepresentation & { base: string },
  zone: Zone = gatewayAudienceZone(),
): Promise<PublicationPlan> {
  const ctx = await createContext(
    gateway,
    zone,
    request.visibility ?? 'public',
    request.restrictions,
  );
  const dependencies: PublicationDependency[] = [];
  const base = await resolveModelReference(ctx, request.base, dependencies);
  const parts: NonNullable<ModelRepresentation['parts']> = [];
  for (const part of request.parts ?? []) {
    parts.push({
      ...part,
      mesh: await resolveModelReference(ctx, part.mesh, dependencies),
    });
  }
  let regionSet: string | undefined;
  if (request.regionSet) {
    regionSet = await resolveRegionSetReference(ctx, request.regionSet, dependencies);
  }
  let rigCalibration: string | undefined;
  if (request.rigCalibration) {
    rigCalibration = await resolveRigCalibrationReference(
      ctx,
      request.rigCalibration,
      dependencies,
    );
  }
  let animationProfile: string | undefined;
  if (request.animationProfile) {
    animationProfile = await resolveAnimationProfileReference(
      ctx,
      request.animationProfile,
      dependencies,
    );
  }
  const representation: ModelRepresentation = {
    base,
    ...(parts.length ? { parts } : {}),
    ...(regionSet ? { regionSet } : {}),
    ...(rigCalibration ? { rigCalibration } : {}),
    ...(animationProfile ? { animationProfile } : {}),
    offset: request.offset,
    rotation: request.rotation,
    scale: request.scale,
  };
  const leaf = request.path?.split('/').pop()?.replace(/\.[^.]+$/, '') ?? 'representation';
  const id = allocId(ctx, 'representation', request.path ?? `${leaf}.json`, request.path);
  const key = localKey('representation', id);
  registerStep(ctx, key, id, {
    kind: 'representation',
    audience: 'client',
    bytes: bytesOf(serializeRepresentation(representation)),
    dependencies,
    ...(request.title ? { title: request.title } : {}),
    ...(request.description ? { description: request.description } : {}),
    source: `Modular representation ${base} + ${parts.length} part(s)`,
  });
  return finishPlan(ctx, key, request.publish === true);
}

function orderedSteps(plan: PublicationPlan): PublicationStep[] {
  const byKey = new Map(plan.steps.map((step) => [step.key, step]));
  const ordered: PublicationStep[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (key: string) => {
    if (visited.has(key)) return;
    if (visiting.has(key)) throw Error('Cyclic publication dependency plan');
    const step = byKey.get(key);
    if (!step) throw Error(`Missing publication plan step ${key}`);
    visiting.add(key);
    for (const dependency of step.dependencies) {
      if (dependency.stepKey) visit(dependency.stepKey);
    }
    visiting.delete(key);
    visited.add(key);
    ordered.push(step);
  };
  visit(plan.rootKey);
  return ordered;
}

export function describePublicationPlan(plan: PublicationPlan): string[] {
  return orderedSteps(plan).map((step) => {
    const deps = step.dependencies.length;
    return `${step.source} → ${step.id} (${step.kind}, ${step.bytes.byteLength} B${deps ? `, ${deps} dependencies` : ''})`;
  });
}

export async function executePublicationPlan(
  gateway: GatewayContentSession,
  plan: PublicationPlan,
  publish = plan.publish,
): Promise<{
  root: ContentResourceDetail;
  committed: Map<string, Ref>;
}> {
  if (!gateway.namespace) await gateway.list({ limit: 1 });
  if (plan.namespace !== gateway.namespace) {
    throw Error('Gateway account or namespace changed while preparing the publication');
  }
  const ordered = orderedSteps(plan);
  const committed = new Map<string, Ref>();
  for (const step of ordered) {
    const uploaded = await gateway.uploadBlob(new Blob([step.bytes]));
    const dependencies: Ref[] = [];
    for (const dependency of step.dependencies) {
      if (dependency.ref) {
        dependencies.push(dependency.ref);
      } else {
        const ref = committed.get(dependency.stepKey);
        if (!ref) throw Error(`Dependency ${dependency.stepKey} was not committed`);
        dependencies.push(ref);
      }
    }
    const detail = await gateway.commit(
      {
        id: step.id,
        kind: step.kind,
        audience: step.audience,
        visibility: step.visibility,
        ...(step.title ? { title: step.title } : {}),
        ...(step.description ? { description: step.description } : {}),
        ...(step.restrictions !== undefined ? { restrictions: step.restrictions } : {}),
        sha256: uploaded.sha256,
        dependencies,
        publish: false,
      },
      false,
    );
    const review =
      detail.revisions.find((entry) => entry.revision === detail.draftRevision) ??
      detail.revisions[detail.revisions.length - 1];
    if (!review) throw Error(`Gateway did not return a revision for ${step.id}`);
    committed.set(step.key, {
      id: step.id,
      revision: review.revision,
      ...(review.sha256 ? { sha256: review.sha256 } : {}),
    });
  }
  let root: ContentResourceDetail;
  if (publish) {
    for (const step of ordered) {
      if (step.key === plan.rootKey) continue;
      const committedRef = committed.get(step.key);
      if (!committedRef) throw Error(`Publication step ${step.id} was not committed`);
      const publishedDetail = await gateway.publish(step.id, committedRef.revision, false);
      const published = publishedDetail.revisions.find(
        (entry) => entry.revision === publishedDetail.publishedRevision,
      );
      if (published) {
        committed.set(step.key, {
          id: published.id,
          revision: published.revision,
          ...(published.sha256 ? { sha256: published.sha256 } : {}),
        });
      }
    }
    root = await gateway.publish(plan.rootId, undefined, false);
  } else {
    root = await gateway.detail(plan.rootId);
  }
  await gateway.refreshCatalog().catch(() => undefined);
  return { root, committed };
}

/** Strip runtime-only fields before serializing local definitions for comparison. */
export function normalizedPrefabForPublish(prefab: Prefab): Prefab {
  return {
    ...prefab,
    nodes: prefab.nodes.map((node) => stripAuthoritativeAiFields(node) as typeof node),
  };
}
