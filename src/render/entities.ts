import { stone, type DungeonViewMode } from './stone';
import { carve } from '../engine/dungeon';
import * as T from 'three';
import { matrix as entityMatrix, type Entity, type SceneData } from '../engine/scene';
import type { Zone, Asset } from '../engine/world';

import { parseCompositeSpec } from '../engine/materials';
import { Yam, disposeMeshes } from './mesh';
import type { Asset as YamAsset } from '../vendor/yam';
import type { Atlas } from './atlas';
import { type ModelAssetCache } from './modelCache';
import {
  CharacterVisual,
  type CharacterAnimationDiagnostics,
  type CharacterAnimationRequest,
} from './characterVisual';
import {
  representationKey,
  resolveEntityRepresentation,
  type ModelRepresentation,
} from '../engine/representation';
import { locomotionClip, VisualGait } from '../engine/animation/locomotion';
import { step as networkStep } from '../../Server/packages/shared/protocol';

export type Provider = (asset: Asset, e: Entity) => T.Group;
export interface EntityPresentationSample {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Yaw in radians, matching the multiplayer presentation stream. */
  readonly yaw: number;
  readonly speed: number;
}
const signatureFor = (e: Entity, mesh: string | undefined) =>
  JSON.stringify([e.dungeon, e.solid, mesh, e.active, e.clip, e.light, e.lightOffsetX, e.lightOffsetY, e.lightOffsetZ]);
type ResourceVisual = {
  readonly ref: string;
  signature: string;
  generation: number;
  readonly root: T.Group;
  placeholder?: T.Group;
  visual?: CharacterVisual;
  representation?: ModelRepresentation;
  state: 'loading' | 'failed' | 'ready';
  error?: string;
  disposed: boolean;
};
export class Visuals {
  root = new T.Group();
  private prototypes = new Map<string, T.Group>();
  private objects = new Map<string, T.Group>();
  private resourceObjects = new Map<string, ResourceVisual>();
  private resourceSerial = 0;
  private animated = new Set<T.Group>();
  private instances = new Map<string, { batch: T.InstancedMesh; index: number }>();
  private obscuring = new Set<string>();
  private dungeonView: DungeonViewMode = 'interior';
  private dungeonMaterials = new Map<string, { interior: T.Material; skinned: T.Material }>();

  providers = new Map<string, Provider>();
  private graph?: SceneData;
  constructor(
    private zone: Zone,
    private atlas: Atlas,
    private log: (s: string) => void,
    custom: Map<string, Provider>,
    private models?: ModelAssetCache,
  ) {
    this.providers = new Map(custom);
    this.providers.set('yam', (a, e) => {
      const model = a.runtime
        ? new Yam(a.runtime as YamAsset)
        : Yam.fromYaml(a.source);
      return model.build(zone.library, atlas.resolve, !!e.active, e.clip);
    });
  }
  private entityLocalMesh(e: Entity): string | undefined {
    const base = e.representation?.base;
    if (base && Object.hasOwn(this.zone.assets, base)) return base;
    if (!e.mesh && e.npc && e.id.startsWith('spawner_npc_')) return '__inkforge_npc';
    // Transient cache IDs and interaction actions survive Op.Node replication.
    if (!e.mesh && e.id.startsWith('spawner_loot_') && e.interactions?.some(a => a.id === 'collect'))
      return '__inkforge_loot_cache';
    return e.mesh;
  }
  private entitySignature(e: Entity): string {
    return signatureFor(e, this.entityLocalMesh(e));
  }
  visualKey(id: string): string {
    const resource = this.resourceObjects.get(id);
    if (resource) {
      return [
        'resource',
        resource.ref,
        resource.signature,
        resource.generation,
        resource.state,
        resource.visual?.version ?? 0,
      ].join(':');
    }
    const object = this.objects.get(id);
    return object ? `object:${object.userData.signature ?? ''}:${object.uuid}` : '';
  }
  prototype(e: Entity) {
    const mesh = this.entityLocalMesh(e);
    const sig = signatureFor(e, mesh);
    let source = this.prototypes.get(sig);
    if (!source) {
      const asset = this.zone.assets[mesh ?? ''];
      try {
        const view = mesh === e.mesh ? e : { ...e, mesh };
        source = asset && this.providers.get(asset.kind)?.(asset, view);
      } catch (error) {
        this.log(e.name + ' · ' + error);
      }
      source ??= new T.Group();
      if (mesh === '__inkforge_npc' && !asset) {
        const body = new T.Mesh(new T.CapsuleGeometry(0.31, 0.72), new T.MeshStandardMaterial({ color: 0x487783 }));
        body.position.y = 0.67;
        const head = new T.Mesh(new T.SphereGeometry(0.24), new T.MeshStandardMaterial({ color: 0xd7c5a6 }));
        head.position.y = 1.5;
        source.add(body, head);
      }
      if (mesh === '__inkforge_loot_cache' && !asset) {
        const part = (w: number, h: number, d: number, y: number, color: number, x = 0) => {
          const piece = new T.Mesh(new T.BoxGeometry(w, h, d), new T.MeshStandardMaterial({ color }));
          piece.position.set(x, y, 0);
          source!.add(piece);
        };
        part(0.82, 0.42, 0.55, 0.21, 0x804427);
        part(0.86, 0.14, 0.59, 0.48, 0xb36b35);
        for (const x of [-0.29, 0.29]) part(0.07, 0.56, 0.61, 0.28, 0x40352d, x);
        part(0.13, 0.15, 0.62, 0.4, 0xf0bc53);
      }
      if (e.dungeon) {
        const mats = {
          interior: stone(e.dungeon, 'interior'),
          skinned: stone(e.dungeon, 'skinned'),
        };
        this.dungeonMaterials.set(sig, mats);
        const mesh = new T.Mesh(carve(e.dungeon), mats[this.dungeonView]);
        mesh.userData.isDungeon = true;
        source.add(mesh);
      }
      if (e.solid && !e.solid.hidden) {
        const { width, height, depth, color, material } = e.solid;
        const box = new T.BoxGeometry(width, height, depth).translate(0, -height / 2, 0);
        const mat = material
          ? this.atlas.resolve(
              parseCompositeSpec(material, this.zone.library.surfaces, this.zone.library.palette, !!e.active),
              'top',
              !!e.active,
            )
          : new T.MeshStandardMaterial({ color });
        source.add(new T.Mesh(box, mat));
      }
      if (e.light) {
        const light = new T.PointLight(e.light, 12, 9);
        light.position.set(e.lightOffsetX ?? 0, e.lightOffsetY ?? 1.8, e.lightOffsetZ ?? 0);
        source.add(light);
      }
      source.traverse((o) => {
        if (o instanceof T.Mesh) o.castShadow = o.receiveShadow = true;
      });
      this.prototypes.set(sig, source);
    }
    return source;
  }
  setDungeonView(mode: DungeonViewMode) {
    if (mode === this.dungeonView) return;
    this.dungeonView = mode;
    for (const [sig, mats] of this.dungeonMaterials) {
      this.prototypes.get(sig)?.traverse((o) => {
        if (o instanceof T.Mesh && o.userData.isDungeon) o.material = mats[mode];
      });
    }
    for (const obj of this.objects.values()) {
      const mats = this.dungeonMaterials.get(obj.userData.signature);
      if (!mats) continue;
      obj.traverse((o) => {
        if (o instanceof T.Mesh && o.userData.isDungeon) o.material = mats[mode];
      });
    }
  }
  objectFor(id: string): T.Group | undefined {
    return this.objects.get(id);
  }
  boundsFor(id: string): T.Box3 | undefined {
    const obj = this.objects.get(id);
    if (!obj) return undefined;
    obj.updateWorldMatrix(true, true);
    const record = this.resourceObjects.get(id);
    if (record?.visual) {
      const conservative = record.visual.bounds();
      if (conservative && !conservative.isEmpty()) return conservative;
    }
    const box = new T.Box3().setFromObject(obj);
    return box.isEmpty() ? undefined : box;
  }
  /** Inspection hook for resource-backed model entities (used by Studio diagnostics/tests). */
  modelState(id: string):
    | {
        ref: string;
        state: ResourceVisual['state'];
        key?: string;
        format?: string;
        parts?: number;
        meshes?: number;
        materials?: number;
        textureFingerprints?: readonly string[];
        animation?: CharacterAnimationDiagnostics;
        error?: string;
      }
    | undefined {
    const record = this.resourceObjects.get(id);
    if (!record) return undefined;
    const base = record.visual?.baseAsset;
    return {
      ref: record.ref,
      state: record.state,
      ...(record.visual ? { animation: record.visual.animationDiagnostics } : {}),
      ...(base
        ? {
            key: base.key,
            format: base.format,
            meshes: base.meshCount,
            materials: base.materialCount,
            ...(base.textureFingerprints
              ? { textureFingerprints: base.textureFingerprints }
              : {}),
          }
        : {}),
      ...(record.visual ? { parts: record.visual.partCount } : {}),
      ...(record.error ? { error: record.error } : {}),
    };
  }
  private placeholder(state: 'loading' | 'failed'): T.Group {
    const group = new T.Group();
    const geometry = new T.BoxGeometry(0.7, 1.4, 0.7);
    const material = new T.MeshBasicMaterial({
      color: state === 'loading' ? 0x7aa2c8 : 0xc85a5a,
      wireframe: true,
      transparent: true,
      opacity: state === 'loading' ? 0.55 : 0.8,
      depthWrite: false,
    });
    const mesh = new T.Mesh(geometry, material);
    mesh.position.y = 0.7;
    group.add(mesh);
    return group;
  }
  private disposePlaceholder(group: T.Group): void {
    group.traverse((object) => {
      if (!(object instanceof T.Mesh)) return;
      object.geometry.dispose();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of materials) material?.dispose();
    });
    group.removeFromParent();
    group.clear();
  }
  private markResourceFailed(record: ResourceVisual, e: Entity, error: Error): void {
    if (record.disposed) return;
    if (record.placeholder) {
      this.disposePlaceholder(record.placeholder);
      record.placeholder = undefined;
    }
    record.state = 'failed';
    record.error = error.message;
    record.root.userData.modelState = 'failed';
    record.placeholder = this.placeholder('failed');
    record.root.add(record.placeholder);
    this.log(`${e.name} · model ${record.ref} · ${error.message}`);
  }
  private lastSyncTime?: number;
  private animRequests = new Map<string, CharacterAnimationRequest>();
  private locomotion = new Map<string, VisualGait>();

  private applyPresentationTransforms(
    scene: SceneData,
    dt: number,
    samples?: ReadonlyMap<string, EntityPresentationSample>,
  ): void {
    if (!samples) return;
    for (const id of this.locomotion.keys()) {
      const entity = scene.nodes.get(id);
      if (entity && (!samples.has(id) || !scene.enabled.has(id))) {
        if (this.locomotion.delete(id) && !entity.clip && !this.animRequests.has(id)) {
          this.resourceObjects.get(id)?.visual?.clearAnimation(true);
        }
      }
    }
    // Scene nodes are flattened into render batches. Propagate the sampled
    // parent matrix to attachments without writing into SceneData.world.
    const render = (id: string, parent?: T.Matrix4) => {
      const entity = scene.nodes.get(id);
      if (!entity || !scene.enabled.has(id)) return;
      const sample = samples.get(id);
      const transform = entityMatrix(
        sample
          ? {
              ...entity.transform,
              x: sample.x,
              y: sample.y,
              z: sample.z,
              yaw: (sample.yaw * 180) / Math.PI,
            }
          : entity.transform,
      );
      if (parent) transform.premultiply(parent);
      const object = this.objects.get(id);
      if (object) {
        object.matrix.copy(transform);
        object.matrixWorldNeedsUpdate = true;
      }
      const instance = this.instances.get(id);
      if (instance) {
        instance.batch.setMatrixAt(instance.index, transform);
        instance.batch.instanceMatrix.needsUpdate = true;
        instance.batch.boundingSphere = null;
      }
      if (sample) this.updateEntityLocomotion(entity, sample.speed, dt);
      for (const child of scene.children.get(id) ?? []) render(child, transform);
    };
    for (const id of samples.keys()) {
      const parent = scene.nodes.get(id)?.parent;
      let ancestor = parent;
      while (ancestor && !samples.has(ancestor)) ancestor = scene.nodes.get(ancestor)?.parent;
      if (!ancestor) render(id, parent ? scene.world.get(parent) : undefined);
    }
  }

  private updateEntityLocomotion(entity: Entity, speed: number, dt: number): void {
    if (entity.clip || this.animRequests.has(entity.id)) {
      this.locomotion.delete(entity.id);
      return;
    }
    if (!Number.isFinite(speed) || speed < 0) return;
    const record = this.resourceObjects.get(entity.id);
    const visual = record?.visual;
    if (!visual || record?.state !== 'ready') return;
    const gait = this.locomotion.get(entity.id) ?? new VisualGait();
    this.locomotion.set(entity.id, gait);
    const state = gait.update(speed, dt, networkStep * 3);
    const profile = visual.profile;
    const clip = profile
      ? locomotionClip(profile, state)
      : visual.baseAsset?.clips.has(state)
        ? state
        : undefined;
    if (clip) visual.applyAnimation({ state: clip, loop: true, restart: false });
    else if (visual.animationDiagnostics.activeState && !visual.hasDefaultAnimation)
      visual.clearAnimation(true);
  }

  setEntityAnimation(id: string, request: CharacterAnimationRequest | undefined): void {
    if (!request) {
      this.animRequests.delete(id);
      this.resourceObjects.get(id)?.visual?.clearAnimation(true);
      return;
    }
    this.animRequests.set(id, request);
    this.resourceObjects.get(id)?.visual?.applyAnimation(request);
  }

  private entityRepresentation(e: Entity): ModelRepresentation | undefined {
    const representation = resolveEntityRepresentation(e);
    if (!representation?.base) return undefined;
    const baseLocal = Object.hasOwn(this.zone.assets, representation.base);
    if (baseLocal) {
      if (representation.parts?.length) {
        this.log(`${e.name} · modular parts require a resource-backed base model`);
      }
      return undefined;
    }
    if (!/^[a-z][a-z0-9.-]*:/i.test(representation.base)) {
      this.log(`${e.name} · unknown model reference ${representation.base}`);
      return undefined;
    }
    return representation;
  }
  private startResourceLoad(record: ResourceVisual, e: Entity): void {
    this.applyResourceRepresentation(record, e);
  }
  private applyResourceRepresentation(record: ResourceVisual, e: Entity): void {
    const representation = record.representation;
    if (!representation) return;
    const entityId = e.id;
    const generation = ++record.generation;
    record.state = 'loading';
    record.root.userData.modelState = 'loading';
    if (!this.models) {
      this.markResourceFailed(record, e, Error('model loader is unavailable'));
      return;
    }
    if (!record.visual) {
      record.visual = new CharacterVisual(this.models, (message) =>
        this.log(`${e.name} · ${message}`),
      );
      record.root.add(record.visual.root);
    }
    void record.visual
      .setRepresentation(representation)
      .then((result) => {
        if (
          record.disposed ||
          this.resourceObjects.get(entityId) !== record ||
          record.generation !== generation
        ) {
          if (record.disposed) record.visual?.dispose();
          return;
        }
        if (result.state === 'ready') {
          if (record.placeholder) {
            this.disposePlaceholder(record.placeholder);
            record.placeholder = undefined;
          }
          record.state = 'ready';
          record.root.userData.modelState = 'ready';
          const base = record.visual?.baseAsset;
          if (base) {
            record.root.userData.modelKey = base.key;
            record.root.userData.modelFormat = base.format;
          }
          const pendingAnim =
            this.animRequests.get(entityId) ?? (e.clip ? { state: e.clip, loop: true } : undefined);
          if (pendingAnim) record.visual?.applyAnimation(pendingAnim);
        } else if (result.state === 'failed') {
          this.markResourceFailed(record, e, Error(result.error ?? 'model load failed'));
        } else {
          this.markResourceFailed(
            record,
            e,
            Error(result.error ?? `unexpected model state: ${result.state}`),
          );
        }
      })
      .catch((error) => {
        if (
          record.disposed ||
          this.resourceObjects.get(entityId) !== record ||
          record.generation !== generation
        ) {
          if (record.disposed) record.visual?.dispose();
          return;
        }
        this.markResourceFailed(record, e, error instanceof Error ? error : Error(String(error)));
      });
  }
  private syncResourceModel(e: Entity, s: SceneData): void {
    const representation = this.entityRepresentation(e);
    if (!representation) {
      this.removeResourceVisual(e.id);
      return;
    }
    const ref = representation.base!;
    const key = representationKey(representation);
    let record = this.resourceObjects.get(e.id);
    if (record && record.ref !== ref) {
      this.removeResourceVisual(e.id);
      record = undefined;
    }
    if (!record) {
      const root = new T.Group();
      root.userData.id = e.id;
      root.userData.resourceModel = ref;
      root.matrixAutoUpdate = false;
      root.matrix.copy(s.world.get(e.id)!);
      root.visible = s.enabled.has(e.id);
      const placeholder = this.placeholder('loading');
      root.add(placeholder);
      record = {
        ref,
        signature: key,
        generation: ++this.resourceSerial,
        root,
        placeholder,
        representation,
        state: 'loading',
        disposed: false,
      };
      root.userData.modelState = 'loading';
      this.resourceObjects.set(e.id, record);
      this.objects.set(e.id, root);
      this.root.add(root);
      this.startResourceLoad(record, e);
    } else if (record.signature !== key) {
      record.signature = key;
      record.representation = representation;
      this.applyResourceRepresentation(record, e);
    } else if (
      representation.animationProfile &&
      record.visual?.animationDiagnostics.error &&
      this.models?.hasResource(representation.animationProfile)
    ) {
      record.visual.retryFailedAnimationProfile();
    }
    record.root.visible = s.enabled.has(e.id);
    record.root.matrix.copy(s.world.get(e.id)!);
    record.root.matrixWorldNeedsUpdate = true;
    const explicitAnim = this.animRequests.get(e.id);
    if (explicitAnim) {
      record.visual?.applyAnimation(explicitAnim);
    } else if (e.clip && record.visual?.animationDiagnostics.activeState !== e.clip) {
      record.visual?.applyAnimation({ state: e.clip, loop: true, restart: false });
    } else if (
      !e.clip &&
      record.visual?.animationDiagnostics.activeState &&
      !record.visual.hasDefaultAnimation &&
      !this.locomotion.has(e.id)
    ) {
      record.visual.clearAnimation(true);
    }
  }
  private removeResourceVisual(id: string): void {
    const record = this.resourceObjects.get(id);
    if (!record) return;
    record.disposed = true;
    this.resourceObjects.delete(id);
    this.animRequests.delete(id);
    this.locomotion.delete(id);
    if (record.placeholder) {
      this.disposePlaceholder(record.placeholder);
      record.placeholder = undefined;
    }
    record.visual?.dispose();
    record.visual = undefined;
    if (this.objects.get(id) === record.root) this.objects.delete(id);
    record.root.removeFromParent();
    record.root.clear();
  }
  private individual(e: Entity, s: SceneData) {
    const proto = this.prototype(e);
    const o = proto.clone();
    o.userData.id = e.id;
    o.userData.signature = this.entitySignature(e);
    o.matrixAutoUpdate = false;
    o.matrix.copy(s.world.get(e.id)!);
    o.visible = s.enabled.has(e.id);
    this.objects.set(e.id, o);
    this.root.add(o);
    if (proto.userData.animate) this.animated.add(o);
  }
  sync(s: SceneData, time: number, sampleEntity?: ReadonlyMap<string, EntityPresentationSample>): void {
    if (s !== this.graph) {
      this.reset();
      this.graph = s;
      const groups = new Map<string, Entity[]>();
      for (const e of s.nodes.values()) {
        if (this.entityRepresentation(e)) {
          this.syncResourceModel(e, s);
          continue;
        }
        if (!this.entityLocalMesh(e) && !e.light && !e.solid && !e.dungeon) continue;
        const k = this.entitySignature(e);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(e);
      }
      for (const [key, proto] of this.prototypes)
        if (!groups.has(key) && key.startsWith('[{')) {
          const mats = this.dungeonMaterials.get(key);
          proto.traverse((o) => {
            if (o instanceof T.Mesh && !o.userData.isDungeon) o.material.dispose();
          });
          if (mats) {
            mats.interior.dispose();
            mats.skinned.dispose();
            this.dungeonMaterials.delete(key);
          }
          disposeMeshes(proto);
          this.prototypes.delete(key);
        }
      for (const list of groups.values()) {
        const proto = this.prototype(list[0]),
          m = proto.children[0];
        if (
          list.length >= 5 &&
          proto.children.length === 1 &&
          m instanceof T.Mesh &&
          !proto.userData.animate &&
          !list.some((e) => e.scripts.length || e.interactive)
        ) {
          const batch = new T.InstancedMesh(m.geometry, m.material, list.length);
          batch.castShadow = batch.receiveShadow = true;
          batch.userData.hideWhenObstructing = proto.userData.hideWhenObstructing;
          batch.userData.signature = this.entitySignature(list[0]);
          batch.userData.ids = list.map((e) => e.id);
          list.forEach((e, index) => {
            batch.setMatrixAt(
              index,
              s.enabled.has(e.id) ? s.world.get(e.id)! : new T.Matrix4().makeScale(0, 0, 0),
            );
            this.instances.set(e.id, { batch, index });
          });
          this.root.add(batch);
        } else for (const e of list) this.individual(e, s);
      }
    } else
      for (const id of s.changed) {
        const e = s.nodes.get(id);
        if (!e) {
          if (this.instances.has(id)) {
            this.graph = undefined;
            return this.sync(s, time, sampleEntity);
          }
          this.removeResourceVisual(id);
          const old = this.objects.get(id);
          if (old) {
            old.removeFromParent();
            this.animated.delete(old);
            this.objects.delete(id);
          }
          continue;
        }
        if (this.entityRepresentation(e)) {
          if (this.instances.has(id)) {
            this.graph = undefined;
            return this.sync(s, time, sampleEntity);
          }
          if (!this.resourceObjects.has(id)) {
            const old = this.objects.get(id);
            if (old) {
              old.removeFromParent();
              this.animated.delete(old);
              this.objects.delete(id);
            }
          }
          this.syncResourceModel(e, s);
          continue;
        }
        if (this.resourceObjects.has(id)) this.removeResourceVisual(id);
        const old = this.objects.get(id),
          inst = this.instances.get(id);
        if (inst) {
          if (inst.batch.userData.signature !== this.entitySignature(e)) {
            this.graph = undefined;
            return this.sync(s, time, sampleEntity);
          }
          inst.batch.setMatrixAt(
            inst.index,
            s.enabled.has(id) ? s.world.get(id)! : new T.Matrix4().makeScale(0, 0, 0),
          );
          inst.batch.instanceMatrix.needsUpdate = true;
          inst.batch.boundingSphere = null;
        } else if (!old || old.userData.signature !== this.entitySignature(e)) {
          if (old) {
            old.removeFromParent();
            this.animated.delete(old);
          }
          this.individual(e, s);
        } else {
          old.visible = s.enabled.has(id);
          old.matrix.copy(s.world.get(id)!);
          old.matrixWorldNeedsUpdate = true;
        }
      }
    // Network presentation is a render-only overlay. SceneData remains the
    // authoritative local transform used by simulation and collision systems.
    const dt =
      this.lastSyncTime === undefined ? 0 : Math.min(0.25, Math.max(0, time - this.lastSyncTime));
    this.applyPresentationTransforms(s, dt, sampleEntity);
    for (const id of s.changed) this.obscuring.delete(id);
    s.changed.clear();
    this.lastSyncTime = time;
    if (dt > 0) {
      for (const record of this.resourceObjects.values()) {
        if (!record.disposed && record.state === 'ready') record.visual?.update(dt);
      }
    }
    for (const o of this.animated) {
      const proto = this.prototypes.get(o.userData.signature)!;
      proto.userData.animate(time);
      proto.traverse((child) => child.updateWorldMatrix(true, false));
      const copy = (from: T.Object3D, to: T.Object3D) => {
        from.children.forEach((c, i) => {
          const dest = to.children[i];
          dest.matrixAutoUpdate = false;
          dest.matrix.copy(c.matrix);
          dest.matrixWorldNeedsUpdate = true;
          copy(c, dest);
        });
      };
      copy(proto, o);
    }
  }
  /** Hide only the scenery instances between the camera and the player's torso. */
  clearSightline(camera: T.Vector3, player?: T.Vector3) {
    const graph = this.graph;
    if (!graph) return;
    const hidden = new Set<string>();
    if (player) {
      const target = player.clone();
      target.y += 1.2;
      const distance = camera.distanceTo(target);
      const ray = new T.Ray(camera, target.sub(camera).normalize());
      const bounds = new T.Box3();
      const hit = new T.Vector3();
      for (const id of graph.spatial.near(player.x, player.z, distance + 6)) {
        const object = this.instances.get(id)?.batch ?? this.objects.get(id);
        if (!object?.userData.hideWhenObstructing || !graph.enabled.has(id)) continue;
        const mesh = object instanceof T.InstancedMesh ? object : object.children[0];
        if (!(mesh instanceof T.Mesh)) continue;
        const geometry = mesh.geometry;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        bounds.copy(geometry.boundingBox!).applyMatrix4(graph.world.get(id)!);
        if (bounds.containsPoint(camera) ||
            (ray.intersectBox(bounds, hit) && camera.distanceTo(hit) < distance)) hidden.add(id);
      }
    }
    const setVisible = (id: string, visible: boolean) => {
      if (!graph.enabled.has(id)) return;
      const instance = this.instances.get(id);
      if (instance) {
        const { batch, index } = instance;
        batch.setMatrixAt(index, visible ? graph.world.get(id)! : new T.Matrix4().makeScale(0, 0, 0));
        batch.instanceMatrix.needsUpdate = true;
        batch.boundingSphere = null;
      } else {
        const object = this.objects.get(id);
        if (object) object.visible = visible;
      }
    };
    for (const id of this.obscuring) if (!hidden.has(id)) setVisible(id, true);
    for (const id of hidden) if (!this.obscuring.has(id)) setVisible(id, false);
    this.obscuring = hidden;
  }

  pick(ray: T.Raycaster, interactive = false) {
    for (const hit of ray.intersectObject(this.root, true)) {
      let o: T.Object3D | null = hit.object;
      while (o && o.parent !== this.root) o = o.parent;
      const id = hit.instanceId !== undefined ? o?.userData.ids[hit.instanceId] : o?.userData.id;
      if (
        id &&
        this.graph?.enabled.has(id) &&
        (!interactive ||
          this.graph.nodes.get(id)!.scripts.length ||
          this.graph.nodes.get(id)!.interactive)
      )
        return id as string;
    }
  }
  private reset() {
    for (const id of [...this.resourceObjects.keys()]) this.removeResourceVisual(id);
    this.animRequests.clear();
    this.locomotion.clear();
    this.lastSyncTime = undefined;
    for (const child of this.root.children) if (child instanceof T.InstancedMesh) child.dispose();
    this.root.clear();
    this.objects.clear();
    this.instances.clear();
    this.obscuring.clear();
    this.animated.clear();
  }
  dispose() {
    this.reset();
    for (const mats of this.dungeonMaterials.values()) {
      mats.interior.dispose();
      mats.skinned.dispose();
    }
    this.dungeonMaterials.clear();
    for (const proto of this.prototypes.values()) disposeMeshes(proto);
    this.prototypes.clear();
    this.root.removeFromParent();
  }
}
