import { test, expect } from 'bun:test';
import { validateModularAppearance } from '../packages/gateway/appearanceSkeleton';
import { reference } from '../../src/resources/catalog';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentRepository } from '../packages/gateway/content';

test('modular appearance validation accepts runtime-supported bind-pose differences and rejects malformed skeletons', () => {
  const dir = join(import.meta.dir, '../../public/content/models/characters/SuperheroBase');
  const ref = (name: string) => reference({ id: `test:models/${name}`, revision: '1' });
  const base = ref('Superhero_Male_FullBody.gltf');
  const hair = ref('Hair_Buzzed.gltf');
  const part = JSON.parse(readFileSync(join(dir, 'Hair_Buzzed.gltf'), 'utf8'));
  const sourceBin = new Uint8Array(readFileSync(join(dir, 'Hair_Buzzed.bin')));
  const shiftedBin = () => {
    const copy = new Uint8Array(sourceBin);
    const view = new DataView(copy.buffer);
    const accessor = part.accessors[part.skins[0].inverseBindMatrices];
    const bufferView = part.bufferViews[accessor.bufferView];
    const offset = (accessor.byteOffset ?? 0) + (bufferView.byteOffset ?? 0);
    const stride = bufferView.byteStride ?? 64;
    for (let i = 0; i < accessor.count; i++) {
      // Column-major MAT4 translation lives at elements 12, 13, 14.
      view.setFloat32(offset + i * stride + 12 * 4, view.getFloat32(offset + i * stride + 12 * 4, true) + 1, true);
    }
    return copy;
  };
  let partBin = sourceBin;
  const repo = {
    readRevisionSystem(id: string) {
      return {
        bytes:
          id === hair.id
            ? Buffer.from(JSON.stringify(part))
            : id.endsWith('/Hair_Buzzed.bin')
              ? partBin
              : readFileSync(join(dir, id.split('/').pop()!)),
      };
    },
    exactPublishedDescriptor() {
      return { dependencies: [ref('Hair_Buzzed.bin'), ref('Superhero_Male_FullBody.bin')] };
    },
  } as unknown as ContentRepository;
  const validate = () =>
    validateModularAppearance(repo, { base: base.id, parts: [{ mesh: hair.id }] }, [base, hair]);
  validate();
  const joint = part.skins[0].joints[0];
  const name = part.nodes[joint].name;
  part.nodes[joint].name = 'incompatible';
  expect(validate).toThrow(/missing base joint/);
  part.nodes[joint].name = name;
  const childJoint = part.skins[0].joints[1];
  const parent = part.nodes.find((node: { children?: number[] }) =>
    node.children?.includes(childJoint),
  )!;
  const siblings = parent.children;
  parent.children = siblings.filter((id: number) => id !== childJoint);
  expect(validate).toThrow(/hierarchy/);
  parent.children = siblings;
  // Studio preflight and CharacterVisual assembly already tolerate differing rest bind poses.
  partBin = shiftedBin();
  validate();
  partBin = sourceBin;
  // Malformed inverse bind accessor data is still rejected.
  const ibm = part.skins[0].inverseBindMatrices;
  const count = part.accessors[ibm].count;
  part.accessors[ibm].count = 1;
  expect(validate).toThrow(/inverse bind/);
  part.accessors[ibm].count = count;
  validate();
});
