import { test, expect } from 'bun:test';
import { validateModularAppearance } from '../packages/gateway/appearanceSkeleton';
import { reference } from '../../src/resources/catalog';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentRepository } from '../packages/gateway/content';

test('actual skin data controls modular compatibility, including inverse binds', () => {
  const dir = join(import.meta.dir, '../../public/content/models/characters/SuperheroBase');
  const ref = (name: string) => reference({ id: `test:models/${name}`, revision: '1' });
  const base = ref('Superhero_Male_FullBody.gltf');
  const hair = ref('Hair_Buzzed.gltf');
  const part = JSON.parse(readFileSync(join(dir, 'Hair_Buzzed.gltf'), 'utf8'));
  const repo = {
    readRevisionSystem(id: string) {
      return {
        bytes:
          id === hair.id
            ? Buffer.from(JSON.stringify(part))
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
  delete part.skins[0].inverseBindMatrices;
  expect(validate).toThrow(/inverse bind/);
});
