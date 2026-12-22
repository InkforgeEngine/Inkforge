import { stone, type DungeonViewMode } from './stone';
import { carve } from '../engine/dungeon';
import * as T from 'three';
import type { Entity, SceneData } from '../engine/scene';
import type { Zone, Asset } from '../engine/world';

import { parseCompositeSpec } from '../engine/materials';
import { Yam, disposeMeshes } from './mesh';
import type { Atlas } from './atlas';

export type Provider = (asset: Asset, e: Entity) => T.Group;
const signature = (e: Entity) => JSON.stringify([e.dungeon, e.solid, e.mesh, e.active, e.clip, e.light]);
export class Visuals {
  root = new T.Group();
  private prototypes = new Map<string, T.Group>();
  private objects = new Map<string, T.Group>();
  private animated = new Set<T.Group>();
  private instances = new Map<string, { batch: T.InstancedMesh; index: number }>();
  private dungeonView: DungeonViewMode = 'interior';
  private dungeonMaterials = new Map<string, { interior: T.Material; skinned: T.Material }>();

  providers = new Map<string, Provider>();
  private graph?: SceneData;
  constructor(
    private zone: Zone,
    private atlas: Atlas,
    private log: (s: string) => void,
    custom: Map<string, Provider>,
  ) {
    this.providers = new Map(custom);
    this.providers.set('yam', (a, e) =>
      Yam.fromYaml(a.source).build(zone.library, atlas.resolve, !!e.active, e.clip),
    );
  }
  prototype(e: Entity) {
    const sig = signature(e);
    let source = this.prototypes.get(sig);
    if (!source) {
      const asset = this.zone.assets[e.mesh ?? ''];
      try {
        source = asset && this.providers.get(asset.kind)?.(asset, e);
      } catch (error) {
        this.log(e.name + ' · ' + error);
      }
      source ??= new T.Group();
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
        light.position.y = 1.8;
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
    const box = new T.Box3().setFromObject(obj);
    return box.isEmpty() ? undefined : box;
  }
  private individual(e: Entity, s: SceneData) {
    const proto = this.prototype(e);
    const o = proto.clone();
    o.userData.id = e.id;
    o.userData.signature = signature(e);
    o.matrixAutoUpdate = false;
    o.matrix.copy(s.world.get(e.id)!);
    o.visible = s.enabled.has(e.id);
    this.objects.set(e.id, o);
    this.root.add(o);
    if (proto.userData.animate) this.animated.add(o);
  }
  sync(s: SceneData, time: number): void {
    if (s !== this.graph) {
      this.reset();
      this.graph = s;
      const groups = new Map<string, Entity[]>();
      for (const e of s.nodes.values()) {
        if (!e.mesh && !e.light && !e.solid && !e.dungeon) continue;
        const k = signature(e);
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
          batch.userData.signature = signature(list[0]);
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
        const e = s.nodes.get(id)!,
          old = this.objects.get(id),
          inst = this.instances.get(id);
        if (inst) {
          if (inst.batch.userData.signature !== signature(e)) {
            this.graph = undefined;
            return this.sync(s, time);
          }
          inst.batch.setMatrixAt(
            inst.index,
            s.enabled.has(id) ? s.world.get(id)! : new T.Matrix4().makeScale(0, 0, 0),
          );
          inst.batch.instanceMatrix.needsUpdate = true;
          inst.batch.boundingSphere = null;
        } else if (!old || old.userData.signature !== signature(e)) {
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
    s.changed.clear();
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
    for (const child of this.root.children) if (child instanceof T.InstancedMesh) child.dispose();
    this.root.clear();
    this.objects.clear();
    this.instances.clear();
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
    this.root.removeFromParent();
  }
}
