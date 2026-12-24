import * as T from 'three';

interface OutlineProxy {
  readonly source: T.Mesh;
  readonly proxy: T.Mesh;
  readonly skinned: boolean;
}

function installOutlineShader(
  material: T.MeshBasicMaterial,
  partTransform?: T.Matrix4,
): void {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n  transformed *= 1.03;',
    );
    if (!partTransform) return;
    shader.uniforms.inkforgePartTransform = { value: partTransform.clone() };
    shader.vertexShader = `uniform mat4 inkforgePartTransform;\n${shader.vertexShader}`;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <skinning_vertex>',
      `#include <skinning_vertex>\n  transformed = ( inkforgePartTransform * vec4( transformed, 1.0 ) ).xyz;`,
    );
    shader.vertexShader = shader.vertexShader.replace(
      '#include <skinnormal_vertex>',
      `#include <skinnormal_vertex>\n  objectNormal = mat3( inkforgePartTransform ) * objectNormal;`,
    );
  };
  material.customProgramCacheKey = () =>
    partTransform ? 'inkforge-target-outline-part-v1' : 'inkforge-target-outline-v1';
}

/**
 * Resource-backed target outline that mirrors nested mesh transforms and uses
 * the source skeleton for skinned meshes. Geometry is shared (never cloned or
 * mutated); proxy structure is rebuilt when the visual revision changes, so
 * async model loading and modular part replacement cannot leave stale geometry.
 */
export class TargetOutline {
  readonly root = new T.Group();
  readonly material = new T.MeshBasicMaterial({
    color: 0xef4444,
    side: T.BackSide,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
  });
  private proxies: OutlineProxy[] = [];
  private extraMaterials = new Set<T.MeshBasicMaterial>();
  private source?: T.Object3D;
  private sourceKey = '';

  constructor() {
    this.root.name = 'target-outline';
    this.root.matrixAutoUpdate = false;
    this.root.renderOrder = 4;
    this.root.visible = false;
    installOutlineShader(this.material);
  }

  setColor(hex: number): void {
    this.material.color.setHex(hex);
    for (const material of this.extraMaterials) material.color.setHex(hex);
  }

  private materialFor(source: T.Mesh): T.MeshBasicMaterial {
    const partTransform = source.userData.partTransform as T.Matrix4 | undefined;
    if (!partTransform) return this.material;
    const material = this.material.clone();
    installOutlineShader(material, partTransform);
    this.extraMaterials.add(material);
    return material;
  }

  private disposeExtraMaterials(): void {
    for (const material of this.extraMaterials) material.dispose();
    this.extraMaterials.clear();
  }

  private visibleInSource(source: T.Object3D, node: T.Object3D): boolean {
    if (!source.visible) return false;
    let current: T.Object3D | null = node;
    while (current) {
      if (!current.visible) return false;
      if (current === source) break;
      current = current.parent;
    }
    return true;
  }

  private rebuild(key: string, source: T.Object3D): void {
    this.root.clear();
    this.disposeExtraMaterials();
    this.proxies = [];
    this.source = source;
    this.sourceKey = key;
    source.updateWorldMatrix(true, true);
    source.traverse((child) => {
      if (!(child instanceof T.Mesh)) return;
      const visible = this.visibleInSource(source, child);
      const material = this.materialFor(child);
      if (child instanceof T.SkinnedMesh) {
        const proxy = new T.SkinnedMesh(child.geometry, material);
        proxy.name = `outline:${child.name || child.uuid}`;
        proxy.matrixAutoUpdate = false;
        proxy.frustumCulled = false;
        proxy.castShadow = false;
        proxy.receiveShadow = false;
        proxy.visible = visible;
        this.root.add(proxy);
        this.proxies.push({ source: child, proxy, skinned: true });
        return;
      }
      const proxy = new T.Mesh(child.geometry, material);
      proxy.name = `outline:${child.name || child.uuid}`;
      proxy.matrixAutoUpdate = false;
      proxy.frustumCulled = false;
      proxy.castShadow = false;
      proxy.receiveShadow = false;
      proxy.visible = visible;
      this.root.add(proxy);
      this.proxies.push({ source: child, proxy, skinned: false });
    });
  }

  /** Rebuild when the visual revision changes, then mirror current transforms and pose. */
  update(key: string, source: T.Object3D | undefined): void {
    if (!source || !key) {
      this.clear();
      return;
    }
    if (this.source !== source || this.sourceKey !== key) this.rebuild(key, source);
    source.updateWorldMatrix(true, true);
    this.root.matrix.copy(source.matrixWorld);
    this.root.matrixWorldNeedsUpdate = true;
    const inverse = new T.Matrix4().copy(source.matrixWorld).invert();
    for (const entry of this.proxies) {
      const local = new T.Matrix4().multiplyMatrices(inverse, entry.source.matrixWorld);
      entry.proxy.matrix.copy(local);
      entry.proxy.matrixWorldNeedsUpdate = true;
      entry.proxy.visible = this.visibleInSource(source, entry.source);
      if (entry.skinned) {
        const sourceMesh = entry.source as T.SkinnedMesh;
        const proxy = entry.proxy as T.SkinnedMesh;
        proxy.skeleton = sourceMesh.skeleton;
        proxy.bindMode = sourceMesh.bindMode;
        proxy.bindMatrix.copy(sourceMesh.bindMatrix);
        proxy.bindMatrixInverse.copy(sourceMesh.bindMatrixInverse);
      }
    }
    this.root.visible = true;
    this.root.updateMatrixWorld(true);
  }

  hide(): void {
    this.root.visible = false;
  }

  clear(): void {
    if (this.root.children.length) this.root.clear();
    this.disposeExtraMaterials();
    this.proxies = [];
    this.source = undefined;
    this.sourceKey = '';
    this.root.visible = false;
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
  }
}
