import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { validateModelRegionSet, type ModelRegionSet } from '../engine/representation';
import {
  parseRigCalibrationPayload,
  type RigCalibration,
} from '../engine/animation/calibration';
import {
  parseAnimationProfilePayload,
  type AnimationProfile,
} from '../engine/animation/profile';
import { adaptClipForSkeleton, type AdaptClipOptions } from './animationRetarget';
import {
  reference,
  resolveResourceId,
  resourceId,
  type Descriptor,
  type Ref,
  type ResourceId,
} from '../resources/catalog';
import type { Resources } from '../resources/resolver';
import {
  analyzeModelSkeletons,
  checkSkeletonCompatibility,
  consolidateInstanceSkeletons,
  disposeSkinnedSkeletonResources,
  type SkeletonCompatibility,
  type SkeletonSignature,
} from './skeletonAssembly';

/** Minimal resolver surface consumed by the render-side model cache. */
export type ModelResourceSource = Pick<Resources, 'describe' | 'read'> & {
  closureKey?: (ref: Ref | ResourceId | string) => string;
};

/**
 * Exact decoded-model identity. Root bytes alone are insufficient: a glTF
 * document can keep the same bytes while an external buffer or texture resolves
 * to a different revision. Include the full exact dependency closure.
 */
export function modelClosureKey(
  resources: ModelResourceSource,
  ref: Ref | ResourceId | string,
): string {
  const visiting = new Set<string>();
  const visit = (target: Ref | ResourceId | string): string => {
    const descriptor = resources.describe(target);
    const key = `${descriptor.id}@${descriptor.revision}#${descriptor.sha256 ?? ''}`;
    if (visiting.has(key)) throw Error('Cyclic model dependency ' + key);
    visiting.add(key);
    const dependencies = descriptor.dependencies.map((dependency) => visit(dependency)).sort();
    visiting.delete(key);
    return `${key}(${dependencies.join(',')})`;
  };
  return visit(ref);
}

export type ModelFormat = 'gltf' | 'glb';

export interface ModelClip {
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  readonly clip: T.AnimationClip;
}

export interface LoadedModelAsset {
  readonly ref: Ref;
  readonly key: string;
  readonly format: ModelFormat;
  readonly template: T.Object3D;
  readonly animations: readonly T.AnimationClip[];
  readonly clips: ReadonlyMap<string, ModelClip>;
  readonly bounds: T.Box3;
  /** Conservative bind/animation envelope; C4 may refine with clip-specific bounds. */
  readonly animatedBounds?: T.Box3;
  readonly skeletonCount: number;
  readonly skeletons: readonly SkeletonSignature[];
  readonly skinned: boolean;
  /** Actual parsed geometry/material/texture counts for packaged render verification. */
  readonly meshCount?: number;
  readonly materialCount?: number;
  /** Deterministic samples of decoded material textures, not transport URLs. */
  readonly textureFingerprints?: readonly string[];
  readonly disposed: boolean;
  dispose(): void;
}

export interface PlayClipAssetOptions {
  readonly loop?: boolean;
  readonly speed?: number;
  readonly phase?: number;
  readonly hold?: boolean;
  readonly fadeIn?: number;
  readonly restart?: boolean;
}

export interface ModelInstance {
  readonly root: T.Object3D;
  readonly asset: LoadedModelAsset;
  readonly clips: ReadonlyMap<string, ModelClip>;
  readonly mixer: T.AnimationMixer;
  readonly skeletonCount: number;
  readonly disposed: boolean;
  playClip(name: string, options?: { loop?: boolean }): T.AnimationAction | undefined;
  playClipAsset(clip: T.AnimationClip, options?: PlayClipAssetOptions): T.AnimationAction | undefined;
  stopClip(name?: string): void;
  update(dt: number): void;
  dispose(): void;
}

export type ModelLoader = (
  resources: ModelResourceSource,
  descriptor: Descriptor,
) => Promise<LoadedModelAsset>;

/** Compare a modular part's skeleton against a character's base skeleton. */
export function checkModelSkeletonCompatibility(
  base: LoadedModelAsset,
  part: LoadedModelAsset,
  options: { allowBindPoseDifference?: boolean } = {},
): SkeletonCompatibility {
  if (!base.skinned || base.skeletons.length === 0) {
    return { compatible: false, reason: 'base model has no skinned skeleton' };
  }
  if (!part.skinned || part.skeletons.length === 0) {
    return { compatible: false, reason: 'part model has no skinned skeleton' };
  }
  if (part.skeletons.length !== 1) {
    return {
      compatible: false,
      reason: `part model has ${part.skeletons.length} skeletons; modular parts require exactly one`,
    };
  }
  const partSignature = part.skeletons[0]!;
  if (base.skeletons.length === 1) {
    return {
      ...checkSkeletonCompatibility(base.skeletons[0]!, partSignature, 1e-4, options),
      baseSkeletonIndex: 0,
      partSkeletonIndex: 0,
    };
  }
  const matches: { index: number; result: SkeletonCompatibility }[] = [];
  let firstFailure: SkeletonCompatibility | undefined;
  for (const [index, signature] of base.skeletons.entries()) {
    const result = checkSkeletonCompatibility(signature, partSignature, 1e-4, options);
    if (result.compatible) matches.push({ index, result });
    else firstFailure ??= result;
  }
  if (matches.length === 1) {
    return {
      ...matches[0]!.result,
      baseSkeletonIndex: matches[0]!.index,
      partSkeletonIndex: 0,
    };
  }
  if (matches.length > 1) {
    return { compatible: false, reason: 'part matches multiple base skeletons ambiguously' };
  }
  return {
    compatible: false,
    reason: `no base skeleton matches part (${firstFailure?.reason ?? 'no compatible skeleton'})`,
  };
}

export interface ModelLease {
  readonly asset: LoadedModelAsset;
  release(): void;
}

export interface ModelCacheOptions {
  loader?: ModelLoader;
  maxEntries?: number;
}

export type ModelCacheStats = {
  loaded: number;
  pending: number;
  entries: number;
  activeLeases: number;
  acquires: number;
  loads: number;
  cacheHits: number;
  inflightJoins: number;
};

interface CacheEntry {
  readonly key: string;
  readonly ref: Ref;
  descriptor: Descriptor;
  state: 'loading' | 'ready' | 'failed';
  asset?: LoadedModelAsset;
  load?: Promise<LoadedModelAsset>;
  leases: number;
  evicted: boolean;
  lastUsed: number;
}

const RESOURCE_MODEL_BASE = 'inkforge-model-resource://root/';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function bytesOf(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  return data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Parse the JSON container of a glTF or GLB resource without loading any
 * Three.js objects. Used by resource-backed loading and headless tests.
 */
export function readGltfContainer(data: ArrayBuffer | ArrayBufferView): {
  format: ModelFormat;
  bytes: Uint8Array;
  json: Record<string, unknown>;
  jsonText?: string;
} {
  const bytes = bytesOf(data);
  const glb =
    bytes.length >= 12 &&
    bytes[0] === 0x67 &&
    bytes[1] === 0x6c &&
    bytes[2] === 0x54 &&
    bytes[3] === 0x46;
  if (glb) {
    if (bytes.length < 20) throw Error('Truncated GLB model');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(8, true) !== bytes.byteLength) throw Error('GLB model length mismatch');
    const jsonLength = view.getUint32(12, true);
    if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLength > bytes.byteLength) {
      throw Error('Malformed GLB JSON chunk');
    }
    let json: unknown;
    try {
      json = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + jsonLength)),
      );
    } catch {
      throw Error('Malformed GLB JSON chunk');
    }
    if (!isRecord(json)) throw Error('GLB JSON chunk must be an object');
    return { format: 'glb', bytes, json };
  }
  let jsonText: string;
  try {
    jsonText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw Error('Malformed glTF UTF-8 document');
  }
  let json: unknown;
  try {
    json = JSON.parse(jsonText);
  } catch {
    throw Error('Malformed glTF JSON document');
  }
  if (!isRecord(json)) throw Error('glTF document must be an object');
  return { format: 'gltf', bytes, json, jsonText };
}

/** Resolve a glTF relative dependency URI against the owning resource ID. */
export function resolveModelDependency(
  ownerId: ResourceId,
  uri: string,
): { readonly kind: 'embedded' } | { readonly kind: 'resource'; readonly id: ResourceId } {
  if (typeof uri !== 'string' || !uri) throw Error(`Empty model dependency URI in ${ownerId}`);
  if (uri.startsWith('data:')) {
    if (!/^data:[^,]*,[\s\S]*$/.test(uri)) {
      throw Error(`Malformed embedded data URI in ${ownerId}`);
    }
    return { kind: 'embedded' };
  }
  if (
    uri.includes('\0') ||
    uri.includes('\\') ||
    uri.includes('?') ||
    uri.includes('#') ||
    uri.startsWith('/') ||
    uri.startsWith('//') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)
  ) {
    throw Error(
      `Unsupported external model dependency "${uri}" in ${ownerId}; only relative paths and embedded data URIs are allowed`,
    );
  }
  const colon = ownerId.indexOf(':');
  if (colon <= 0) throw Error(`Invalid model resource identity ${ownerId}`);
  const namespace = ownerId.slice(0, colon);
  const ownerParts = ownerId.slice(colon + 1).split('/');
  if (ownerParts.length < 1) throw Error(`Invalid model resource identity ${ownerId}`);
  ownerParts.pop();
  const parts = [...ownerParts];
  for (const rawPart of uri.split('/')) {
    let part: string;
    try {
      part = decodeURIComponent(rawPart);
    } catch {
      throw Error(`Malformed percent-encoding in model dependency "${uri}" in ${ownerId}`);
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
      throw Error(`Invalid relative model dependency "${uri}" in ${ownerId}`);
    }
    parts.push(part);
  }
  let target: ResourceId;
  try {
    target = resourceId(`${namespace}:${parts.join('/')}`);
  } catch {
    throw Error(
      `Unsupported model dependency path "${uri}" in ${ownerId}; resource paths require [A-Za-z0-9._-] segments`,
    );
  }
  if (target === ownerId) throw Error(`Model ${ownerId} cannot depend on itself`);
  return { kind: 'resource', id: target };
}

function dependencyUris(document: Record<string, unknown>): string[] {
  const uris = new Set<string>();
  const collect = (section: string) => {
    const list = document[section];
    if (list === undefined) return;
    if (!Array.isArray(list)) throw Error(`Invalid glTF ${section} array`);
    list.forEach((entry, index) => {
      if (!isRecord(entry)) throw Error(`Invalid glTF ${section}[${index}]`);
      const uri = entry.uri;
      if (uri === undefined) return;
      if (typeof uri !== 'string' || !uri) {
        throw Error(`Invalid glTF ${section}[${index}].uri`);
      }
      if (!uri.startsWith('data:')) uris.add(uri);
    });
  };
  collect('buffers');
  collect('images');
  return [...uris].sort();
}

/**
 * Resolve every external glTF/GLB dependency through the resource resolver.
 * The returned blobs are verified and can be exposed as temporary object URLs.
 */
export async function resolveModelResourceBundle(
  resources: ModelResourceSource,
  ref: Ref | ResourceId | string,
): Promise<{
  descriptor: Descriptor;
  format: ModelFormat;
  bytes: Uint8Array;
  json: Record<string, unknown>;
  jsonText?: string;
  external: ReadonlyMap<string, Blob>;
}> {
  const descriptor = resources.describe(ref);
  if (descriptor.kind !== 'model') {
    throw Error(`Resource ${descriptor.id} is a ${descriptor.kind}, not a model`);
  }
  const rootBlob = await resources.read(descriptor);
  const container = readGltfContainer(await rootBlob.arrayBuffer());
  const declared = new Map(descriptor.dependencies.map((dependency) => [dependency.id, dependency]));
  const external = new Map<string, Blob>();
  for (const uri of dependencyUris(container.json)) {
    const resolved = resolveModelDependency(descriptor.id, uri);
    if (resolved.kind === 'embedded') continue;
    const dependency = declared.get(resolved.id);
    if (!dependency) {
      throw Error(
        `Model ${descriptor.id} references undeclared dependency ${resolved.id} ("${uri}")`,
      );
    }
    const dependencyDescriptor = resources.describe(dependency);
    if (
      !['binary', 'texture', 'content', 'model'].includes(dependencyDescriptor.kind)
    ) {
      throw Error(
        `Model ${descriptor.id} dependency ${dependencyDescriptor.id} has unsupported kind ${dependencyDescriptor.kind}`,
      );
    }
    external.set(uri, await resources.read(dependency));
  }
  return {
    descriptor,
    format: container.format,
    bytes: container.bytes,
    json: container.json,
    ...(container.jsonText !== undefined ? { jsonText: container.jsonText } : {}),
    external,
  };
}

function textureValues(value: unknown, out: Set<T.Texture>, depth = 0): void {
  if (depth > 4 || !value || typeof value !== 'object') return;
  if ((value as { isTexture?: boolean }).isTexture) {
    out.add(value as T.Texture);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) textureValues(item, out, depth + 1);
    return;
  }
  if ('uniforms' in value && isRecord((value as { uniforms?: unknown }).uniforms)) {
    for (const item of Object.values((value as { uniforms: Record<string, unknown> }).uniforms)) {
      textureValues(item, out, depth + 1);
    }
  }
}

function collectSceneResources(root: T.Object3D): {
  geometries: Set<T.BufferGeometry>;
  materials: Set<T.Material>;
  textures: Set<T.Texture>;
} {
  const geometries = new Set<T.BufferGeometry>();
  const materials = new Set<T.Material>();
  const textures = new Set<T.Texture>();
  root.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    geometries.add(object.geometry);
    const list = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of list) {
      if (!material) continue;
      materials.add(material);
      for (const value of Object.values(material)) textureValues(value, textures);
    }
  });
  return { geometries, materials, textures };
}

function disposeSceneResources(root: T.Object3D): void {
  const { geometries, materials, textures } = collectSceneResources(root);
  disposeSkinnedSkeletonResources(root);
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();
}

/**
 * Sample decoded texture pixels from loaded Three materials. This intentionally
 * inspects the actual renderer objects rather than descriptor metadata so a
 * packaged test can distinguish materials/textures selected for a model.
 */
function inspectRenderedModel(root: T.Object3D): {
  meshCount: number;
  materialCount: number;
  textureFingerprints: string[];
} {
  const meshes = new Set<T.Mesh>();
  const materials = new Set<T.Material>();
  root.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    meshes.add(object);
    const list = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of list) if (material) materials.add(material);
  });
  let canvas: HTMLCanvasElement | undefined;
  const canSample =
    typeof document !== 'undefined' && typeof document.createElement === 'function';
  const sampled = new Map<T.Texture, string>();
  const fingerprint = (texture: T.Texture): string | undefined => {
    const cached = sampled.get(texture);
    if (cached) return cached;
    if (!canSample) return undefined;
    const image = texture.image as
      | { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number }
      | undefined;
    const width = image?.width ?? image?.naturalWidth ?? 0;
    const height = image?.height ?? image?.naturalHeight ?? 0;
    if (!width || !height) return undefined;
    try {
      canvas ??= document.createElement('canvas');
      canvas.width = 4;
      canvas.height = 4;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return undefined;
      context.clearRect(0, 0, 4, 4);
      context.drawImage(texture.image as CanvasImageSource, 0, 0, 4, 4);
      const pixels = context.getImageData(0, 0, 4, 4).data;
      let hash = 2166136261;
      for (const value of pixels) {
        hash ^= value;
        hash = Math.imul(hash, 16777619);
      }
      const value = `${width}x${height}:${(hash >>> 0).toString(16)}`;
      sampled.set(texture, value);
      return value;
    } catch {
      return undefined;
    }
  };
  const fingerprints: string[] = [];
  for (const material of materials) {
    for (const key of Object.keys(material).sort()) {
      const values = new Set<T.Texture>();
      textureValues((material as unknown as Record<string, unknown>)[key], values, 1);
      for (const texture of values) {
        const value = fingerprint(texture);
        if (value) fingerprints.push(value);
      }
    }
  }
  return {
    meshCount: meshes.size,
    materialCount: materials.size,
    textureFingerprints: fingerprints,
  };
}

/** Create a loaded model asset from a resource-backed glTF/GLB descriptor. */
export async function loadGltfModel(
  resources: ModelResourceSource,
  descriptor: Descriptor,
): Promise<LoadedModelAsset> {
  const bundle = await resolveModelResourceBundle(resources, descriptor);
  const createdUrls: string[] = [];
  const urls = new Map<string, string>();
  for (const [uri, blob] of bundle.external) {
    const url = URL.createObjectURL(blob);
    createdUrls.push(url);
    urls.set(RESOURCE_MODEL_BASE + uri, url);
  }
  let rejected: Error | undefined;
  const manager = new T.LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url;
    const mapped = urls.get(url);
    if (mapped) return mapped;
    rejected ??= Error(
      `Model ${descriptor.id} requested an undeclared or unsupported external URL: ${url}`,
    );
    return 'data:application/octet-stream;base64,AA==';
  });
  let scene: T.Group;
  let animations: T.AnimationClip[];
  try {
    const loader = new GLTFLoader(manager);
    const input = bundle.format === 'gltf' ? (bundle.jsonText ?? '') : bundle.bytes.slice().buffer;
    const parseTimeoutMs = 30000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gltf = await Promise.race([
      loader.parseAsync(input, RESOURCE_MODEL_BASE),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Error(`Model ${descriptor.id} timed out while parsing glTF`)),
          parseTimeoutMs,
        );
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (rejected) throw rejected;
    scene = gltf.scene;
    animations = gltf.animations ?? [];
  } catch (error) {
    if (rejected) throw rejected;
    throw Error(`Failed to load model ${descriptor.id}: ${(error as Error).message}`);
  } finally {
    for (const url of createdUrls) URL.revokeObjectURL(url);
  }
  scene.updateMatrixWorld(true);
  const bounds = modelGeometryBounds(scene);
  const clips = new Map<string, ModelClip>();
  let unnamed = 0;
  for (const clip of animations) {
    const name = clip.name || `Clip_${++unnamed}`;
    let unique = name;
    let suffix = 1;
    while (clips.has(unique)) unique = `${name}_${suffix++}`;
    clips.set(unique, { id: unique, name: unique, duration: clip.duration, clip });
  }
  let skinned = false;
  let skeletonCount = 0;
  scene.traverse((object) => {
    if (!(object instanceof T.SkinnedMesh)) return;
    skinned = true;
    if (object.skeleton) skeletonCount++;
  });
  const skeletons = analyzeModelSkeletons(scene);
  const animatedBounds = conservativeAnimatedBounds(scene, bounds, skeletons);
  const rendered = inspectRenderedModel(scene);
  const ref = reference({
    id: descriptor.id,
    revision: descriptor.revision,
    ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
  });
  let disposed = false;
  const asset: LoadedModelAsset = {
    ref,
    key: modelClosureKey(resources, reference(descriptor)),
    format: bundle.format,
    template: scene,
    animations,
    clips,
    bounds,
    animatedBounds,
    skeletonCount,
    skeletons,
    skinned,
    meshCount: rendered.meshCount,
    materialCount: rendered.materialCount,
    textureFingerprints: rendered.textureFingerprints,
    get disposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeSceneResources(scene);
      scene.removeFromParent();
      scene.clear();
    },
  };
  return asset;
}

function modelGeometryBounds(root: T.Object3D): T.Box3 {
  const box = new T.Box3();
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    const geometry = object.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) {
      box.union(geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
    }
  });
  return box;
}

function cloneInstanceMaterials(root: T.Object3D): T.Material[] {
  const cloned = new Set<T.Material>();
  root.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    const cloneOne = (material: T.Material) => {
      const copy = material.clone();
      cloned.add(copy);
      return copy;
    };
    if (Array.isArray(object.material)) object.material = object.material.map(cloneOne);
    else if (object.material) object.material = cloneOne(object.material);
  });
   return [...cloned];
}

/**
 * Give every runtime skeleton its own inverse-bind matrix array. Three's
 * Skeleton.clone() and SkeletonUtils.clone() share the template's array of
 * Matrix4 objects, so rebinds/inversions must not mutate the cached asset or
 * sibling character instances.
 */
function isolateInstanceSkeletonBinds(root: T.Object3D): void {
  const skeletons = new Set<T.Skeleton>();
  root.traverse((object) => {
    if (object instanceof T.SkinnedMesh && object.skeleton) skeletons.add(object.skeleton);
  });
  for (const skeleton of skeletons) {
    skeleton.boneInverses = skeleton.boneInverses.map((matrix) => matrix.clone());
  }
}

/**
 * Conservative static envelope for skeletal poses. Horizontal reach uses the
 * furthest weighted bone from the skeleton root, independent of the current
 * animation clip. C4 must refine per-clip/root-motion bounds with its animation
 * controller rather than doing full per-frame CPU skinning here.
 */
function conservativeAnimatedBounds(
  scene: T.Object3D,
  bindBounds: T.Box3,
  skeletons: readonly SkeletonSignature[],
): T.Box3 {
  const box = bindBounds.clone();
  if (box.isEmpty() || skeletons.length === 0) return box;
  scene.updateMatrixWorld(true);
  const point = new T.Vector3();
  const origin = new T.Vector3();
  let rootX = (box.min.x + box.max.x) / 2;
  let rootZ = (box.min.z + box.max.z) / 2;
  let reach = 0;
  let foundRoot = false;
  scene.traverse((object) => {
    if (!(object instanceof T.SkinnedMesh) || !object.skeleton) return;
    const root = object.skeleton.bones[0];
    if (!root) return;
    root.getWorldPosition(origin);
    if (!foundRoot) {
      rootX = origin.x;
      rootZ = origin.z;
      foundRoot = true;
    }
    for (const bone of object.skeleton.bones) {
      bone.getWorldPosition(point);
      reach = Math.max(reach, Math.hypot(point.x - origin.x, point.y - origin.y, point.z - origin.z));
    }
  });
  const halfX = Math.max(box.max.x - rootX, rootX - box.min.x);
  const halfZ = Math.max(box.max.z - rootZ, rootZ - box.min.z);
  const radius = Math.max(0.25, reach + 0.25, halfX, halfZ);
  box.min.x = Math.min(box.min.x, rootX - radius);
  box.max.x = Math.max(box.max.x, rootX + radius);
  box.min.z = Math.min(box.min.z, rootZ - radius);
  box.max.z = Math.max(box.max.z, rootZ + radius);
  box.min.y -= 0.1;
  box.max.y = Math.max(box.max.y, box.min.y + radius * 1.15);
  return box;
}

/** Create an independent render instance from a cached model template. */
export function createModelInstance(asset: LoadedModelAsset): ModelInstance {
  if (asset.disposed) throw Error(`Model ${asset.key} has been disposed`);
  const root = asset.skinned
    ? SkeletonUtils.clone(asset.template)
    : asset.template.clone(true);
  const materials = cloneInstanceMaterials(root);
  const skeletonCount = consolidateInstanceSkeletons(root);
  isolateInstanceSkeletonBinds(root);
  const mixer = new T.AnimationMixer(root);
  let activeAction: T.AnimationAction | undefined;
  let disposed = false;
  const playClipAsset = (
    clip: T.AnimationClip,
    options: PlayClipAssetOptions = {},
  ): T.AnimationAction | undefined => {
    if (disposed) return undefined;
    const loop = options.loop ?? true;
    const speed =
      typeof options.speed === 'number' && Number.isFinite(options.speed) ? options.speed : 1;
    const fadeIn =
      typeof options.fadeIn === 'number' && Number.isFinite(options.fadeIn) && options.fadeIn > 0
        ? options.fadeIn
        : 0;
    const nextAction = mixer.clipAction(clip);
    const sameClip = activeAction === nextAction;
    const blend = !options.hold && fadeIn > 0;
    if (!blend && !sameClip) mixer.stopAllAction();
    if (!sameClip || options.restart !== false) nextAction.reset();
    nextAction.enabled = true;
    nextAction.setLoop(loop ? T.LoopRepeat : T.LoopOnce, loop ? Infinity : 1);
    nextAction.clampWhenFinished = !loop || options.hold === true;
    nextAction.setEffectiveTimeScale(options.hold ? 0 : speed);
    nextAction.setEffectiveWeight(1);
    if (options.hold) {
      nextAction.time =
        typeof options.phase === 'number' && Number.isFinite(options.phase)
          ? Math.min(clip.duration, Math.max(0, options.phase))
          : clip.duration;
    } else if (typeof options.phase === 'number' && Number.isFinite(options.phase) && options.phase >= 0) {
      nextAction.time = loop && clip.duration > 0 ? options.phase % clip.duration : options.phase;
    }
    // setEffectiveWeight cancels scheduled fades, so schedule the blend last.
    if (blend && activeAction && !sameClip) nextAction.crossFadeFrom(activeAction, fadeIn, false);
    nextAction.play();
    // Apply pose immediately for held snapshots so frame 0 renders the final pose.
    if (options.hold) {
      mixer.update(0);
    }
    activeAction = nextAction;
    return nextAction;
  };
  const instance: ModelInstance = {
    root,
    asset,
    clips: asset.clips,
    mixer,
    skeletonCount,
    get disposed() {
      return disposed;
    },
    playClip(name, options = {}) {
      if (disposed) return undefined;
      const clip = asset.clips.get(name);
      if (!clip) return undefined;
      return playClipAsset(clip.clip, { loop: options.loop ?? true, fadeIn: 0 });
    },
    playClipAsset,
    stopClip(name) {
      if (disposed) return;
      if (name === undefined) {
        mixer.stopAllAction();
        activeAction = undefined;
        return;
      }
      const clip = asset.clips.get(name);
      if (clip) {
        const existing = mixer.existingAction(clip.clip);
        existing?.stop();
        if (existing === activeAction) activeAction = undefined;
      }
    },
    update(dt) {
      if (!disposed) mixer.update(dt);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      disposeSkinnedSkeletonResources(root);
      for (const material of materials) material.dispose();
      root.removeFromParent();
      root.clear();
    },
  };
  return instance;
}

/**
 * Render-side model cache keyed by canonical resource ID and content digest.
 * Failed loads are removed so a later request can retry; revision changes use
 * distinct keys and explicitly invalidated entries are released after leases end.
 */
export class ModelAssetCache {
  hasResource(ref: string): boolean {
    try {
      this.resources.describe(ref);
      return true;
    } catch {
      return false;
    }
  }

  async loadRegionSet(ref: string, base: string): Promise<ModelRegionSet> {
    const descriptor = this.resources.describe(ref);
    if (descriptor.kind !== 'model-regions') throw Error(`Resource ${ref} is not a model region set`);
    const key = `${descriptor.id}@${descriptor.revision}#${descriptor.sha256 ?? ''}`;
    let pending = this.regionSets.get(key);
    if (!pending) {
      pending = this.resources.read(descriptor).then(async (blob) =>
        validateModelRegionSet(JSON.parse(await blob.text()), ref),
      );
      this.regionSets.set(key, pending);
      void pending.catch(() => {
        if (this.regionSets.get(key) === pending) this.regionSets.delete(key);
      });
      if (this.regionSets.size > this.maxEntries) this.regionSets.delete(this.regionSets.keys().next().value!);
    }
    const result = await pending;
    const actual = this.resources.describe(base);
    const baseId = resolveResourceId(result.base);
    // Bundled packs reference the installed engine catalog without pinning its revision.
    const expected = descriptor.dependencies.find((dependency) => dependency.id === baseId) ??
      (baseId.startsWith('engine:') ? this.resources.describe(baseId) : undefined);
    if (!expected || actual.id !== expected.id || actual.revision !== expected.revision ||
        (expected.sha256 !== undefined && actual.sha256 !== expected.sha256)) {
      throw Error(`Region set ${ref} belongs to a different base model revision`);
    }
    return result;
  }

  async loadRigCalibration(ref: string): Promise<RigCalibration> {
    const descriptor = this.resources.describe(ref);
    if (descriptor.kind !== 'rig-calibration') {
      throw Error(`Resource ${ref} is not a rig-calibration`);
    }
    const key = `${descriptor.id}@${descriptor.revision}#${descriptor.sha256 ?? ''}`;
    let pending = this.rigCalibrations.get(key);
    if (!pending) {
      pending = this.resources.read(descriptor).then(async (blob) =>
        parseRigCalibrationPayload(await blob.text(), ref),
      );
      this.rigCalibrations.set(key, pending);
      void pending.catch(() => {
        if (this.rigCalibrations.get(key) === pending) this.rigCalibrations.delete(key);
      });
      if (this.rigCalibrations.size > this.maxEntries) {
        this.rigCalibrations.delete(this.rigCalibrations.keys().next().value!);
      }
    }
    return pending;
  }

  async loadAnimationProfile(ref: string): Promise<{
    profile: AnimationProfile;
    bankRefs: ReadonlyMap<string, Ref>;
  }> {
    const descriptor = this.resources.describe(ref);
    if (descriptor.kind !== 'animation-profile') {
      throw Error(`Resource ${ref} is not an animation-profile`);
    }
    const key = `${descriptor.id}@${descriptor.revision}#${descriptor.sha256 ?? ''}`;
    let pending = this.animationProfiles.get(key);
    if (!pending) {
      pending = this.resources.read(descriptor).then(async (blob) => {
        const profile = parseAnimationProfilePayload(await blob.text(), ref);
        const bankRefs = new Map<string, Ref>();
        for (const clip of profile.clips) {
          if (!clip.bank || clip.bank.startsWith('engine:') || bankRefs.has(clip.bank)) continue;
          try {
            const bankId = resolveResourceId(clip.bank);
            const pin = descriptor.dependencies.find((dep) => dep.id === bankId);
            if (pin) bankRefs.set(clip.bank, pin);
          } catch {
            // Leave unpinned locators to fall back to resolver lookup.
          }
        }
        return { profile, bankRefs };
      });
      this.animationProfiles.set(key, pending);
      void pending.catch(() => {
        if (this.animationProfiles.get(key) === pending) this.animationProfiles.delete(key);
      });
      if (this.animationProfiles.size > this.maxEntries) {
        this.animationProfiles.delete(this.animationProfiles.keys().next().value!);
      }
    }
    return pending;
  }

  getAdaptedClip(
    bank: LoadedModelAsset,
    target: LoadedModelAsset,
    clipName: string,
    options?: AdaptClipOptions,
  ): T.AnimationClip {
    const clip = bank.clips.get(clipName)?.clip;
    if (!clip) {
      throw Error(`Animation clip "${clipName}" not found in ${bank.ref.id}`);
    }
    const hasOptions = Boolean(options?.calibration || options?.adjustments);
    if (bank.key === target.key && !hasOptions) return clip;
    if (bank.skeletons.length !== 1 || target.skeletons.length !== 1) {
      throw Error(
        `Cannot adapt clip "${clipName}": expected exactly one skeleton on bank and target (got ${bank.skeletons.length} and ${target.skeletons.length})`,
      );
    }
    const optionsKey = hasOptions
      ? JSON.stringify({
          calibration: options?.calibration,
          adjustments: options?.adjustments,
        })
      : '';
    const cacheKey = `${bank.key}::${target.key}::${clipName}::${optionsKey}`;
    const hit = this.adaptedClips.get(cacheKey);
    if (hit) return hit;
    const bankSig = bank.skeletons[0]!;
    const targetSig = target.skeletons[0]!;
    const adapted = adaptClipForSkeleton(clip, bankSig, targetSig, options);
    this.adaptedClips.set(cacheKey, adapted);
    if (this.adaptedClips.size > this.maxEntries * 8) {
      this.adaptedClips.delete(this.adaptedClips.keys().next().value!);
    }
    return adapted;
  }

  private readonly regionSets = new Map<string, Promise<ModelRegionSet>>();
  private readonly rigCalibrations = new Map<string, Promise<RigCalibration>>();
  private readonly animationProfiles = new Map<
    string,
    Promise<{ profile: AnimationProfile; bankRefs: ReadonlyMap<string, Ref> }>
  >();
  private readonly adaptedClips = new Map<string, T.AnimationClip>();
  private readonly entries = new Map<string, CacheEntry>();
  private readonly loader: ModelLoader;
  private readonly maxEntries: number;
  private clock = 0;
  private isDisposed = false;
  private activeLeases = 0;
  private acquires = 0;
  private loads = 0;
  private cacheHits = 0;
  private inflightJoins = 0;

  constructor(
    private readonly resources: ModelResourceSource,
    options: ModelCacheOptions = {},
  ) {
    this.loader = options.loader ?? loadGltfModel;
    this.maxEntries = options.maxEntries ?? 64;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1) {
      throw Error('Model cache maxEntries must be a positive integer');
    }
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  loadedCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.state === 'ready') count++;
    return count;
  }

  pendingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.state === 'loading') count++;
    return count;
  }

  stats(): ModelCacheStats {
    return {
      loaded: this.loadedCount(),
      pending: this.pendingCount(),
      entries: this.entries.size,
      activeLeases: this.activeLeases,
      acquires: this.acquires,
      loads: this.loads,
      cacheHits: this.cacheHits,
      inflightJoins: this.inflightJoins,
    };
  }

  private releaseEntry(entry: CacheEntry, wasEvicted: boolean): void {
    entry.leases = Math.max(0, entry.leases - 1);
    if (entry.leases === 0 && (wasEvicted || entry.evicted)) {
      entry.evicted = true;
      entry.asset?.dispose();
      entry.asset = undefined;
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    }
    this.prune();
  }

  private evictEntry(entry: CacheEntry): void {
    entry.evicted = true;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (entry.state === 'ready' && entry.leases === 0) {
      entry.asset?.dispose();
      entry.asset = undefined;
    }
  }

  private prune(protectedKey?: string): void {
    while (this.entries.size > this.maxEntries) {
      let victim: CacheEntry | undefined;
      for (const entry of this.entries.values()) {
        if (entry.key === protectedKey || entry.evicted) continue;
        if (entry.state !== 'ready' || entry.leases > 0) continue;
        if (!victim || entry.lastUsed < victim.lastUsed) victim = entry;
      }
      if (!victim) break;
      this.evictEntry(victim);
    }
  }

  async acquire(ref: Ref | ResourceId | string): Promise<ModelLease> {
    if (this.isDisposed) throw Error('Model asset cache has been disposed');
    // Authorization is checked before any cache lookup: a cached template may
    // not substitute for a currently resolvable/authorized exact reference.
    const normalized: Ref | ResourceId =
      typeof ref === 'string'
        ? resolveResourceId(ref)
        : { ...ref, id: resolveResourceId(ref.id) };
    const descriptor = this.resources.describe(normalized);
    if (descriptor.kind !== 'model') {
      throw Error(`Resource ${descriptor.id} is a ${descriptor.kind}, not a model`);
    }
    this.acquires++;
    const key = modelClosureKey(
      this.resources,
      reference({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      }),
    );
    let entry = this.entries.get(key);
    if (entry?.state === 'ready') this.cacheHits++;
    else if (entry?.state === 'loading') this.inflightJoins++;
    if (!entry || entry.state === 'failed') {
      this.loads++;
      if (entry) this.entries.delete(key);
      const entryRef = reference({
        id: descriptor.id,
        revision: descriptor.revision,
        ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
      });
      entry = {
        key,
        ref: entryRef,
        descriptor,
        state: 'loading',
        leases: 0,
        evicted: false,
        lastUsed: ++this.clock,
      };
      const loadingEntry = entry;
      this.entries.set(key, entry);
      loadingEntry.load = this.loader(this.resources, descriptor)
        .then((asset) => {
          if (loadingEntry.evicted || this.isDisposed) {
            asset.dispose();
            throw Error('Model load was cancelled');
          }
          loadingEntry.asset = asset;
          loadingEntry.state = 'ready';
          loadingEntry.load = undefined;
          this.prune(key);
          return asset;
        })
        .catch((error) => {
          if (this.entries.get(key) === loadingEntry) this.entries.delete(key);
          loadingEntry.state = 'failed';
          loadingEntry.load = undefined;
          loadingEntry.asset?.dispose();
          loadingEntry.asset = undefined;
          throw error;
        });
    }
    try {
      await entry.load;
    } catch (error) {
      throw error;
    }
    if (entry.evicted || this.isDisposed || !entry.asset) {
      throw Error('Model load was cancelled');
    }
    entry.leases++;
    this.activeLeases++;
    entry.lastUsed = ++this.clock;
    this.prune(key);
    let released = false;
    return {
      asset: entry.asset,
      release: () => {
        if (released) return;
        released = true;
        this.activeLeases = Math.max(0, this.activeLeases - 1);
        const current = entry as CacheEntry;
        this.releaseEntry(current, current.evicted);
        this.prune();
      },
    };
  }

  /** Evict a resource identity (or all entries when omitted); active leases finish first. */
  invalidate(id?: Ref | ResourceId | string): void {
    if (id === undefined) {
      for (const entry of [...this.entries.values()]) this.evictEntry(entry);
      return;
    }
    let target: ResourceId;
    try {
      target = this.resources.describe(id as Ref | ResourceId | string).id;
    } catch {
      try {
        target = typeof id === 'string' ? resolveResourceId(id) : resolveResourceId(id.id);
      } catch {
        return;
      }
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.descriptor.id === target) this.evictEntry(entry);
    }
    for (const key of [...this.rigCalibrations.keys()]) {
      if (key.startsWith(`${target}@`)) this.rigCalibrations.delete(key);
    }
    for (const key of [...this.animationProfiles.keys()]) {
      if (key.startsWith(`${target}@`)) this.animationProfiles.delete(key);
    }
    for (const key of [...this.adaptedClips.keys()]) {
      if (key.includes(`${target}@`)) this.adaptedClips.delete(key);
    }
  }

  /** Dispose all cached templates and reject new acquisitions; active leases release them. */
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.invalidate();
    for (const entry of this.entries.values()) entry.evicted = true;
    this.entries.clear();
    this.regionSets.clear();
    this.rigCalibrations.clear();
    this.animationProfiles.clear();
    this.adaptedClips.clear();
  }
}
