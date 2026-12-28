import { Bone, Matrix4, Skeleton } from 'three';
import { checkSkeletonCompatibility, skeletonSignature } from '../../../src/render/skeletonAssembly';
import { resolveResourceId, type Descriptor, type Ref } from '../../../src/resources/catalog';
import type { ModelRepresentation } from '../../../src/engine/representation';
import type { ContentRepository } from './content';
import { badRequest } from './errors';

interface SkinDocument {
  scene?: number;
  scenes: { nodes: number[] }[];
  nodes: { name?: string; children?: number[]; mesh?: number; skin?: number }[];
  skins: { joints: number[]; inverseBindMatrices?: number }[];
  meshes: { primitives: { attributes: Record<string, number> }[] }[];
  accessors: {
    bufferView: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
    sparse?: unknown;
  }[];
  bufferViews: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
  buffers: { uri?: string }[];
}

// Read only skin data. External buffers must be exact dependencies of this model.
function signatures(content: ContentRepository, ref: Ref) {
  const bytes = content.readRevisionSystem(ref.id, ref.revision).bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const glb = view.getUint32(0, true) === 0x46546c67;
  const end = glb ? 20 + view.getUint32(12, true) : bytes.length;
  const doc: SkinDocument = JSON.parse(new TextDecoder().decode(bytes.subarray(glb ? 20 : 0, end)));
  const readView = (b: SkinDocument['bufferViews'][number]) => {
    const uri = doc.buffers[b.buffer].uri;
    let buffer: Uint8Array;
    if (!uri && glb) buffer = bytes.subarray(end + 8);
    else if (uri?.startsWith('data:') && uri.includes(';base64,'))
      buffer = Buffer.from(uri.split(',')[1], 'base64');
    else {
      const descriptor = content.exactPublishedDescriptor(undefined, ref.id, ref.revision);
      const id = ref.id.slice(0, Math.max(ref.id.lastIndexOf('/'), ref.id.indexOf(':')) + 1) + uri;
      const deps = descriptor.dependencies.filter((d) => d.id === id);
      if (deps.length !== 1) throw Error('missing exact skin buffer');
      buffer = content.readRevisionSystem(deps[0].id, deps[0].revision).bytes;
    }
    return new DataView(buffer.buffer, buffer.byteOffset + (b.byteOffset ?? 0), b.byteLength);
  };
  const attribute = (index: number, weight: boolean) => {
    const a = doc.accessors[index];
    const b = doc.bufferViews[a.bufferView];
    const size =
      a.componentType === 5121
        ? 1
        : a.componentType === 5123
          ? 2
          : weight && a.componentType === 5126
            ? 4
            : 0;
    if (
      !size ||
      a.type !== 'VEC4' ||
      a.sparse ||
      !Number.isSafeInteger(a.count) ||
      a.count < 1 ||
      a.count > b.byteLength / (4 * size)
    )
      throw Error('invalid skin attribute');
    const data = readView(b);
    return {
      count: a.count,
      get(i: number, k: number) {
        const offset = (a.byteOffset ?? 0) + i * (b.byteStride ?? 4 * size) + k * size;
        return size === 1
          ? data.getUint8(offset)
          : size === 2
            ? data.getUint16(offset, true)
            : data.getFloat32(offset, true);
      },
    };
  };
  const reachable = new Set<number>();
  const pending = [...doc.scenes[doc.scene ?? 0].nodes];
  while (pending.length) {
    const node = pending.pop()!;
    if (reachable.has(node)) throw Error('invalid scene hierarchy');
    reachable.add(node);
    for (const child of doc.nodes[node].children ?? []) pending.push(child);
  }
  const nodes = [...reachable].map((id) => doc.nodes[id]);
  const used = new Set<number>();
  for (const node of nodes) {
    if (node.mesh === undefined || node.skin === undefined) continue;
    if (
      doc.meshes[node.mesh].primitives.some(
        (p) => p.attributes.JOINTS_0 !== undefined && p.attributes.WEIGHTS_0 !== undefined,
      )
    )
      used.add(node.skin);
  }
  if (!used.size) throw Error('no skinned mesh');
  return [...used].map((index) => {
    const { joints, inverseBindMatrices } = doc.skins[index];
    if (!joints.length || joints.length > 4096 || new Set(joints).size !== joints.length)
      throw Error('invalid joints');
    const bones = joints.map((id) => {
      const bone = new Bone();
      bone.name = doc.nodes[id].name ?? '';
      return bone;
    });
    const byNode = new Map(joints.map((id, i) => [id, bones[i]]));
    joints.forEach((id, i) => {
      for (const child of doc.nodes[id].children ?? []) {
        const bone = byNode.get(child);
        if (bone) bone.parent = bones[i];
      }
    });
    const matrices = bones.map(() => new Matrix4());
    if (inverseBindMatrices !== undefined) {
      const a = doc.accessors[inverseBindMatrices];
      if (a.sparse || a.type !== 'MAT4' || a.componentType !== 5126 || a.count !== joints.length)
        throw Error('invalid inverse bind accessor');
      const b = doc.bufferViews[a.bufferView];
      const data = readView(b);
      matrices.forEach((matrix, i) => {
        const offset = (a.byteOffset ?? 0) + i * (b.byteStride ?? 64);
        matrix.elements = matrix.elements.map((_, k) =>
          data.getFloat32(offset + k * 4, true),
        ) as typeof matrix.elements;
        if (!matrix.elements.every(Number.isFinite) || !matrix.determinant())
          throw Error('invalid bind matrix');
      });
    }
    const signature = skeletonSignature(new Skeleton(bones, matrices));
    const weighted = new Set<string>();
    for (const node of nodes) {
      if (node.skin !== index || node.mesh === undefined) continue;
      for (const { attributes } of doc.meshes[node.mesh].primitives) {
        const ids = attribute(attributes.JOINTS_0, false);
        const weights = attribute(attributes.WEIGHTS_0, true);
        if (ids.count !== weights.count) throw Error('inconsistent skin attribute counts');
        for (let i = 0; i < ids.count; i++) {
          for (let k = 0; k < 4; k++) {
            const w = weights.get(i, k);
            if (!Number.isFinite(w) || w < 0) throw Error('invalid joint weight');
            if (w <= 1e-6) continue;
            const name = signature.jointNames[ids.get(i, k)];
            if (!name) throw Error('invalid weighted joint');
            weighted.add(name);
          }
        }
      }
    }
    return { ...signature, weightedJoints: [...weighted] };
  });
}

type MetadataSkeleton = {
  readonly names: readonly string[];
  readonly parents: readonly (string | null)[];
};

function metadataSkeletons(descriptor: Descriptor | undefined, id: string): MetadataSkeleton[] {
  if (!descriptor || descriptor.kind !== 'model' || descriptor.capabilities?.format == null) {
    throw Error(`missing bundled engine model metadata for ${id}`);
  }
  const gltf = descriptor.capabilities.gltf;
  if (!gltf?.skeletons.length) throw Error(`engine model ${id} has no skinned skeleton`);
  return gltf.skeletons.map((names, index) => {
    const parents = gltf.skeletonParents?.[index] ?? names.map(() => null);
    return { names, parents };
  });
}

function structuralMatch(
  base: MetadataSkeleton | { jointNames: readonly string[]; parentNames: readonly (string | null)[] },
  part: MetadataSkeleton | { jointNames: readonly string[]; parentNames: readonly (string | null)[] },
): boolean {
  const baseNames = 'jointNames' in base ? base.jointNames : base.names;
  const baseParents = 'jointNames' in base ? base.parentNames : base.parents;
  const partNames = 'jointNames' in part ? part.jointNames : part.names;
  const partParents = 'jointNames' in part ? part.parentNames : part.parents;
  if (baseNames.length !== partNames.length) return false;
  // Only joint-to-joint parenting affects retargeting. A skeleton root attached
  // to a non-joint scene node (for example an Armature) is a root on both sides.
  const baseJoints = new Set(baseNames);
  const partJoints = new Set(partNames);
  const jointParent = (name: string | null | undefined, joints: ReadonlySet<string>) =>
    name && joints.has(name) ? name : null;
  const parentByName = new Map<string, string | null>();
  for (let index = 0; index < baseNames.length; index++) {
    const name = baseNames[index]!;
    if (parentByName.has(name)) return false;
    parentByName.set(name, jointParent(baseParents[index], baseJoints));
  }
  for (let index = 0; index < partNames.length; index++) {
    const name = partNames[index]!;
    if (
      !parentByName.has(name) ||
      parentByName.get(name) !== jointParent(partParents[index], partJoints)
    ) {
      return false;
    }
  }
  return true;
}

function metaForSignature(signature: {
  jointNames: readonly string[];
  parentNames: readonly (string | null)[];
}): MetadataSkeleton {
  return {
    names: signature.jointNames,
    parents: signature.parentNames.map((name) => name ?? null),
  };
}

export function validateModularAppearance(
  content: ContentRepository,
  representation: ModelRepresentation,
  refs: Ref[],
  engineResources: readonly Descriptor[] = content.engineResources ?? [],
) {
  if (!representation.parts?.length) return;
  const resolveLocator = (locator?: string) => {
    if (!locator) throw Error('missing model locator');
    const id = resolveResourceId(locator);
    if (id.startsWith('engine:')) {
      const descriptor = engineResources.find((entry) => entry.id === id && entry.kind === 'model');
      return { engine: true as const, id, skeletons: metadataSkeletons(descriptor, id) };
    }
    const ref = refs.find((item) => item.id === id);
    if (!ref) throw Error('missing exact model for ' + locator);
    return { engine: false as const, id, signatures: signatures(content, ref), ref };
  };
  try {
    const base = resolveLocator(representation.base);
    for (const mesh of new Set(representation.parts.map((p) => p.mesh))) {
      const part = resolveLocator(mesh);
      if (!base.engine && !part.engine) {
        if (part.signatures.length !== 1) throw Error('expected one skeleton on ' + mesh);
        // Match Studio preflight and CharacterVisual assembly: joint names and hierarchy must
        // match, while rest bind poses may differ (engine metadata cannot supply bind pose at all).
        const checks = base.signatures.map((s) =>
          checkSkeletonCompatibility(s, part.signatures[0], 1e-4, {
            allowBindPoseDifference: true,
          }),
        );
        if (checks.filter((c) => c.compatible).length !== 1) {
          throw Error('incompatible part ' + mesh + ': ' + (checks[0]?.reason ?? 'ambiguous base'));
        }
        continue;
      }
      if (base.engine) {
        if (part.engine) {
          if (!part.skeletons.some((partSkeleton) =>
            base.skeletons.some((baseSkeleton) => structuralMatch(baseSkeleton, partSkeleton)))) {
            throw Error('incompatible bundled part skeleton ' + mesh);
          }
        } else if (!part.signatures.some((partSignature) =>
          base.skeletons.some((baseSkeleton) =>
            structuralMatch(baseSkeleton, metaForSignature(partSignature))))) {
          throw Error('incompatible part ' + mesh + ' against bundled base skeleton');
        }
      } else if (part.engine) {
        if (!part.skeletons.some((partSkeleton) =>
          base.signatures.some((baseSignature) =>
            structuralMatch(metaForSignature(baseSignature), partSkeleton)))) {
          throw Error('incompatible bundled part ' + mesh + ' against gateway base skeleton');
        }
      }
    }
  } catch (error) {
    throw badRequest('Invalid appearance skeleton: ' + (error as Error).message);
  }
}
