import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { stringify as yamlStringify } from 'yaml';
import { origin, type Entity, type Prefab } from '../../src/engine/scene';

type Vec3 = [number, number, number];
type Bounds = { min: Vec3; max: Vec3 };
type Solid = NonNullable<Entity['solid']>;
type SolidNode = { x: number; y: number; z: number; solid: Solid };
type PackBase = {
  slug: string;
  namespace: string;
  packId: string;
  libraryId: string;
  title: string;
  description: string;
  source: string;
  license: string;
  restricted?: boolean;
};
type PackSpec = PackBase & {
  from?: (name: string) => string;
  textureDir?: string;
  gltfRewrite?: (raw: string) => string;
};

type PrefabEntry = {
  id: string;
  file: string;
  prefab: Prefab;
  category: string;
  model: string;
  size: Vec3;
};

function option(name: string, fallback?: string) {
  const i = process.argv.indexOf('--' + name);
  const value = i >= 0 ? process.argv[i + 1] : undefined;
  if (typeof value === 'string' && value) return value;
  if (fallback !== undefined) return fallback;
  throw Error(`Missing --${name}`);
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const roundSize = (n: number) => Math.max(0.02, round(n));

/** Shift authored collision boxes to the horizontal center of the model's source bounds. */
export function centerSolidNodes(solids: SolidNode[], bounds: Bounds): SolidNode[] {
  const x = round((bounds.min[0] + bounds.max[0]) / 2);
  const z = round((bounds.min[2] + bounds.max[2]) / 2);
  return solids.map((solid) => ({ ...solid, x: round(solid.x + x), z: round(solid.z + z) }));
}

function snake(name: string) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function title(name: string) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function nodeMatrix(node: Record<string, unknown>) {
  if (Array.isArray(node.matrix)) return new Matrix4().fromArray(node.matrix as number[]);
  const t = (node.translation as number[] | undefined) ?? [0, 0, 0];
  const r = (node.rotation as number[] | undefined) ?? [0, 0, 0, 1];
  const s = (node.scale as number[] | undefined) ?? [1, 1, 1];
  return new Matrix4().compose(
    new Vector3(t[0], t[1], t[2]),
    new Quaternion(r[0], r[1], r[2], r[3]),
    new Vector3(s[0], s[1], s[2]),
  );
}

function modelBounds(doc: {
  nodes?: Record<string, unknown>[];
  scenes?: { nodes?: number[] }[];
  scene?: number;
  meshes?: { primitives?: { attributes?: { POSITION?: number } }[] }[];
  accessors?: { min?: number[]; max?: number[] }[];
}): Bounds {
  const nodes = doc.nodes ?? [];
  const meshes = doc.meshes ?? [];
  const accessors = doc.accessors ?? [];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const visit = (index: number, parent: Matrix4) => {
    const node = nodes[index];
    if (!node) return;
    const world = parent.clone().multiply(nodeMatrix(node));
    if (typeof node.mesh === 'number') {
      for (const primitive of meshes[node.mesh]?.primitives ?? []) {
        const accessor = accessors[primitive.attributes?.POSITION ?? -1];
        if (!accessor?.min || !accessor?.max) continue;
        for (let i = 0; i < 8; i++) {
          const x = i & 1 ? accessor.max[0] : accessor.min[0];
          const y = i & 2 ? accessor.max[1] : accessor.min[1];
          const z = i & 4 ? accessor.max[2] : accessor.min[2];
          const v = new Vector3(x, y, z).applyMatrix4(world);
          min[0] = Math.min(min[0], v.x);
          min[1] = Math.min(min[1], v.y);
          min[2] = Math.min(min[2], v.z);
          max[0] = Math.max(max[0], v.x);
          max[1] = Math.max(max[1], v.y);
          max[2] = Math.max(max[2], v.z);
        }
      }
    }
    for (const child of (node.children as number[] | undefined) ?? []) visit(child, world);
  };
  const scene = doc.scenes?.[doc.scene ?? 0];
  if (scene?.nodes) {
    for (const root of scene.nodes) visit(root, new Matrix4());
  } else {
    for (let i = 0; i < nodes.length; i++) visit(i, new Matrix4());
  }
  if (![min[0], min[1], min[2], max[0], max[1], max[2]].every(Number.isFinite)) {
    throw Error('Model has no POSITION accessor bounds');
  }
  return { min, max };
}

function sizeOf(bounds: Bounds): Vec3 {
  return [
    round(bounds.max[0] - bounds.min[0]),
    round(bounds.max[1] - bounds.min[1]),
    round(bounds.max[2] - bounds.min[2]),
  ];
}

function solidBox(width: number, height: number, depth: number, x = 0, y: number, z = 0) {
  return {
    x,
    y,
    z,
    solid: {
      width: roundSize(width),
      height: roundSize(height),
      depth: roundSize(depth),
      color: '#8a7f70',
      hidden: true,
    } satisfies Solid,
  };
}

const fantasyContainers: Record<string, true> = Object.fromEntries(
  [
    'Barrel',
    'Barrel_Apples',
    'Barrel_Holder',
    'Bookcase_2',
    'Cabinet',
    'Chest_Wood',
    'Crate_Metal',
    'Crate_Wooden',
    'FarmCrate_Apple',
    'FarmCrate_Carrot',
    'FarmCrate_Empty',
    'Nightstand_Shelf',
    'Shelf_Arch',
    'Shelf_Simple',
    'Shelf_Small_Bottles',
    'Workbench_Drawers',
  ].map((name) => [name, true]),
);
const fantasyTools: Record<string, true> = Object.fromEntries(
  [
    'Anvil',
    'Anvil_Log',
    'Axe_Bronze',
    'Dummy',
    'Pickaxe_Bronze',
    'Shield_Wooden',
    'Sword_Bronze',
    'WeaponStand',
    'Whetstone',
    'Workbench',
  ].map((name) => [name, true]),
);
const fantasyPickups: Record<string, true> = Object.fromEntries(
  [
    'Bag',
    'Book_5',
    'Book_7',
    'Book_Simplified_Single',
    'Book_Stack_1',
    'Book_Stack_2',
    'Bottle_1',
    'Carrot',
    'Chalice',
    'Coin',
    'Coin_Pile',
    'Coin_Pile_2',
    'Key_Gold',
    'Key_Metal',
    'Mug',
    'Potion_1',
    'Potion_2',
    'Potion_4',
    'Pouch_Large',
    'Scroll_1',
    'Scroll_2',
    'SmallBottle',
    'SmallBottles_1',
    'Vase_2',
    'Vase_4',
  ].map((name) => [name, true]),
);
const fantasyDecor: Record<string, true> = Object.fromEntries(
  [
    'Banner_1',
    'Banner_1_Cloth',
    'Banner_2',
    'Banner_2_Cloth',
    'BookGroup_Medium_1',
    'BookGroup_Medium_2',
    'BookGroup_Medium_3',
    'BookGroup_Small_1',
    'BookGroup_Small_2',
    'BookGroup_Small_3',
    'CandleStick',
    'CandleStick_Stand',
    'CandleStick_Triple',
    'Candle_1',
    'Candle_2',
    'Chandelier',
    'Chain_Coil',
    'Lantern_Wall',
    'Peg_Rack',
    'Rope_1',
    'Rope_2',
    'Rope_3',
    'Table_Fork',
    'Table_Knife',
    'Table_Plate',
    'Table_Spoon',
    'Torch_Metal',
    'Vase_Rubble_Medium',
  ].map((name) => [name, true]),
);

function fantasyCategory(name: string) {
  if (Object.hasOwn(fantasyContainers, name)) return 'containers';
  if (Object.hasOwn(fantasyTools, name)) return 'tools';
  if (Object.hasOwn(fantasyPickups, name)) return 'pickups';
  if (Object.hasOwn(fantasyDecor, name)) return 'decor';
  return 'furniture';
}

function villageCategory(name: string) {
  if (name.startsWith('Floor_')) return 'structure/floor';
  if (name.startsWith('Wall_')) return 'structure/wall';
  if (name.startsWith('Roof_')) return 'structure/roof';
  if (name.startsWith('Overhang_')) return 'structure/overhang';
  if (name.startsWith('Stairs_') || name.startsWith('Stair_')) return 'structure/stairs';
  if (name.startsWith('Door_') || name.startsWith('DoorFrame_')) return 'structure/door';
  if (name.startsWith('Window_') || name.startsWith('WindowShutters_')) return 'structure/window';
  if (name.startsWith('Balcony_')) return 'structure/balcony';
  if (name.startsWith('Corner_')) return 'structure/corner';
  if (name.startsWith('HoleCover_')) return 'structure/holecover';
  return 'props';
}

function solidNodesForVillage(name: string, bounds: Bounds): { x: number; y: number; z: number; solid: Solid }[] {
  const [w, h, d] = sizeOf(bounds);
  const top = round(bounds.max[1]);
  if (name.startsWith('Floor_')) return [solidBox(w, 0.02, d, 0, 0.01)];
  if (name.startsWith('Wall_')) {
    if (name === 'Wall_Arch' || name.startsWith('Wall_BottomCover')) return [];
    if (name.includes('_Door_')) {
      const openingWidth = 1.12;
      const openingHeight = 2.32;
      const side = round((w - openingWidth) / 2);
      if (side < 0.02) return [solidBox(w, h, d, 0, top)];
      const out = [
        solidBox(side, h, d, -round(openingWidth / 2 + side / 2), top),
        solidBox(side, h, d, round(openingWidth / 2 + side / 2), top),
      ];
      const lintel = round(h - openingHeight);
      if (lintel >= 0.02) out.push(solidBox(openingWidth, lintel, d, 0, top));
      return out;
    }
    return [solidBox(w, h, d, 0, top)];
  }
  if (/^Stairs_Exterior_(Straight(_L|_R|_Center)?|NoFirstStep)$/.test(name)) {
    // Four 0.25 m risers with 0.5 m treads align with the 0.5 m navigation cell so
    // each column stays on one tread while movement can step between them.
    const stepHeights = [0.25, 0.5, 0.75, 1];
    return stepHeights.map((stepHeight, i) =>
      solidBox(w, stepHeight, 0.5, 0, stepHeight, round(0.75 - i * 0.5)),
    );
  }
  if (/^Stair_Interior_/.test(name)) {
    // Nine 0.33 m risers over 0.5 m treads fit the 4.5 m interior staircase run.
    const steps = 9;
    return Array.from({ length: steps }, (_, i) => {
      const stepHeight = round(((i + 1) * 3) / steps);
      return solidBox(w, stepHeight, 0.5, 0, stepHeight, round(-0.25 - i * 0.5));
    });
  }
  if (/^Stairs_Exterior_Platform/.test(name)) return [solidBox(w, h, d, 0, top)];
  if (name.startsWith('Stairs_')) return [];
  if (name.startsWith('Roof_') || name.startsWith('Overhang_')) {
    if (w < 0.2 || d < 0.2 || h < 0.1) return [];
    return [solidBox(w, h, d, 0, top)];
  }
  if (name.startsWith('Balcony_') || name.startsWith('HoleCover_')) {
    return [solidBox(w, h, d, 0, top)];
  }
  if (name.startsWith('Corner_') || name.startsWith('Door_') || name.startsWith('DoorFrame_')) {
    return [];
  }
  if (name.startsWith('Window_') || name.startsWith('WindowShutters_')) return [];
  if (name.startsWith('Prop_')) {
    if (/^Prop_(Brick|ExteriorBorder|Vine)/.test(name)) return [];
    return [solidBox(w, h, d, 0, top)];
  }
  return [];
}

function solidNodesForProps(name: string, category: string, bounds: Bounds) {
  if (category === 'pickups' || category === 'decor') return [];
  const [w, h, d] = sizeOf(bounds);
  if (w < 0.2 || h < 0.1 || d < 0.15) return [];
  if (category === 'furniture' && (w < 0.4 || h < 0.2 || d < 0.25)) return [];
  return [solidBox(w, h, d, 0, round(bounds.max[1]))];
}

function makeNodes(
  name: string,
  meshId: string,
  solids: { x: number; y: number; z: number; solid: Solid }[],
  tags: string[],
  rootId: string,
): Entity[] {
  const root: Entity = {
    id: rootId,
    name,
    enabled: true,
    transform: { ...origin() },
    mesh: meshId,
    tags: ['content', ...tags],
    scripts: [],
    wires: [],
  };
  const nodes = [root];
  if (solids.length === 1) {
    const s = solids[0];
    nodes.push({
      id: `${rootId}_solid`,
      parent: rootId,
      name: `${name} Collision`,
      enabled: true,
      transform: { ...origin(), x: s.x, y: s.y, z: s.z },
      solid: s.solid,
      tags: ['collision'],
      scripts: [],
      wires: [],
    });
  } else {
    solids.forEach((s, i) => {
      nodes.push({
        id: `${rootId}_solid_${i + 1}`,
        parent: rootId,
        name: `${name} Collision ${i + 1}`,
        enabled: true,
        transform: { ...origin(), x: s.x, y: s.y, z: s.z },
        solid: s.solid,
        tags: ['collision'],
        scripts: [],
        wires: [],
      });
    });
  }
  return nodes;
}

function preparePack(spec: PackSpec, sourceRoot: string, outRoot: string) {
  const started = performance.now();
  const sourceDir = join(sourceRoot, spec.source);
  if (!existsSync(sourceDir)) throw Error(`Source pack not found: ${sourceDir}`);
  const destDir = join(outRoot, spec.slug);
  const modelsDir = join(destDir, 'models');
  const prefabsDir = join(destDir, 'prefabs');
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(prefabsDir, { recursive: true });

  const sourceFiles = readdirSync(sourceDir);
  const gltfNames = sourceFiles.filter((f) => f.endsWith('.gltf')).sort();
  for (const file of sourceFiles) {
    if (file.endsWith('.gltf')) {
      const raw = readFileSync(join(sourceDir, file), 'utf8');
      writeFileSync(join(modelsDir, file), spec.gltfRewrite ? spec.gltfRewrite(raw) : raw);
    } else if (file.endsWith('.bin') || file.endsWith('.png')) {
      copyFileSync(join(sourceDir, file), join(modelsDir, file));
    }
  }
  if (spec.textureDir) {
    if (!existsSync(spec.textureDir)) throw Error(`Texture source not found: ${spec.textureDir}`);
    for (const file of readdirSync(spec.textureDir)) {
      if (file.toLowerCase().endsWith('.png')) {
        copyFileSync(join(spec.textureDir, file), join(modelsDir, file));
      }
    }
  }
  const licensePath = join(sourceDir, spec.license);
  if (!existsSync(licensePath)) throw Error(`License file not found: ${licensePath}`);
  copyFileSync(licensePath, join(destDir, 'LICENSE.txt'));

  type ModelInfo = {
    name: string;
    file: string;
    bounds: Bounds;
    size: Vec3;
    deps: string[];
    doc: Record<string, unknown>;
  };
  const models: ModelInfo[] = [];
  const textureNames = new Set<string>();
  const binaryNames = new Set<string>();
  for (const file of gltfNames) {
    const name = file.slice(0, -5);
    const doc = JSON.parse(readFileSync(join(modelsDir, file), 'utf8')) as {
      buffers?: { uri?: string }[];
      images?: { uri?: string }[];
    };
    const uris = new Set<string>();
    for (const buffer of doc.buffers ?? []) {
      if (!buffer.uri) continue;
      if (!/^[A-Za-z0-9._-]+$/.test(buffer.uri))
        throw Error(`Unsupported buffer URI ${file}:${buffer.uri}`);
      if (!existsSync(join(modelsDir, buffer.uri)))
        throw Error(`Missing buffer ${file}:${buffer.uri}`);
      uris.add(buffer.uri);
      binaryNames.add(buffer.uri);
    }
    for (const image of doc.images ?? []) {
      if (!image.uri) continue;
      if (!/^[A-Za-z0-9._-]+$/.test(image.uri))
        throw Error(`Unsupported image URI ${file}:${image.uri}`);
      if (!existsSync(join(modelsDir, image.uri)))
        throw Error(`Missing image ${file}:${image.uri}`);
      uris.add(image.uri);
      textureNames.add(image.uri);
    }
    const bounds = modelBounds(doc as never);
    models.push({
      name,
      file,
      bounds,
      size: sizeOf(bounds),
      deps: [...uris].sort(),
      doc: doc as Record<string, unknown>,
    });
  }

  const prefabs: PrefabEntry[] = [];
  for (const model of models) {
    const category = spec.slug === 'fantasy-props'
      ? fantasyCategory(model.name)
      : spec.slug === 'medieval-village'
        ? villageCategory(model.name)
        : model.name.startsWith('SM_Debris_')
          ? 'debris'
          : 'loot';
    const displayName = spec.slug === 'coop-salvage'
      ? title(model.name.replace(/^SM_(Loot|Debris)_/, ''))
      : title(model.name);
    const prefabName = spec.slug === 'coop-salvage'
      ? snake(model.name.replace(/^SM_(Loot|Debris)_/, ''))
      : snake(model.name);
    const prefabId = `${spec.namespace}:prefabs/${category}/${prefabName}`;
    const file = `prefabs/${category}/${prefabName}.prefab.yaml`;
    const tags = [
      `pack/${spec.namespace}`,
      `category/${category}`,
      `model/${snake(model.name)}`,
      'placement/mesh',
    ];
    const sockets = ((model.doc.nodes as { name?: string }[] | undefined) ?? [])
      .map((n) => n.name)
      .filter((n): n is string => typeof n === 'string' && n.startsWith('Socket_'));
    for (const socket of new Set(sockets)) tags.push(`socket/${socket}`);
    const stateMatch = model.name.match(/^(.*)_(Intact|Cracked|Broken)$/);
    if (stateMatch) {
      tags.push(`family/${snake(stateMatch[1].replace(/^SM_Loot_/, ''))}`);
      tags.push(`condition/${stateMatch[2].toLowerCase()}`);
    }
    let solids: { x: number; y: number; z: number; solid: Solid }[] = [];
    if (spec.slug === 'fantasy-props') solids = solidNodesForProps(model.name, category, model.bounds);
    else if (spec.slug === 'medieval-village') solids = solidNodesForVillage(model.name, model.bounds);
    solids = centerSolidNodes(solids, model.bounds);
    const rootId = `${prefabName}_root`;
    const prefab: Prefab = {
      name: displayName,
      nodes: makeNodes(displayName, `${spec.namespace}:models/${model.file}`, solids, tags, rootId),
    };
    prefabs.push({ id: prefabId, file, prefab, category, model: model.name, size: model.size });
  }

  mkdirSync(join(destDir, 'prefabs'), { recursive: true });
  for (const entry of prefabs) {
    const full = join(destDir, entry.file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, yamlStringify(entry.prefab, { lineWidth: 0 }));
  }

  const prefabFiles = Object.fromEntries(prefabs.map((p) => [p.id, p.file]));
  const library = {
    version: 1,
    id: spec.libraryId,
    name: `${spec.title} Prefab Catalog`,
    prefabFiles,
  };
  writeFileSync(join(destDir, 'library.yaml'), yamlStringify(library, { lineWidth: 0 }));

  const resources: Record<string, unknown>[] = [];
  for (const bin of [...binaryNames].sort()) {
    resources.push({
      id: `${spec.namespace}:models/${bin}`,
      revision: '1',
      kind: 'binary',
      file: `models/${bin}`,
      dependencies: [],
    });
  }
  for (const tex of [...textureNames].sort()) {
    resources.push({
      id: `${spec.namespace}:models/${tex}`,
      revision: '1',
      kind: 'texture',
      file: `models/${tex}`,
      dependencies: [],
    });
  }
  for (const model of models) {
    resources.push({
      id: `${spec.namespace}:models/${model.file}`,
      revision: '1',
      kind: 'model',
      file: `models/${model.file}`,
      dependencies: model.deps.map((dep) => ({
        id: `${spec.namespace}:models/${dep}`,
        revision: '1',
      })),
    });
  }
  resources.push({
    id: spec.libraryId,
    revision: '1',
    kind: 'library',
    audience: 'client',
    file: 'library.yaml',
    dependencies: models
      .map((model) => ({ id: `${spec.namespace}:models/${model.file}`, revision: '1' }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
  const pack: Record<string, unknown> = {
    format: 1,
    id: spec.packId,
    revision: '1',
    title: spec.title,
    description: spec.description,
    ...(spec.restricted ? { restrictions: ['export'] } : {}),
    requires: [{ id: 'engine:foundation', revision: '1' }],
    resources,
  };
  writeFileSync(join(destDir, 'pack.yaml'), yamlStringify(pack, { lineWidth: 0 }));

  const categories = new Map<string, PrefabEntry[]>();
  for (const entry of prefabs) {
    const list = categories.get(entry.category) ?? [];
    list.push(entry);
    categories.set(entry.category, list);
  }
  const readme = [
    `# ${spec.title}`,
    '',
    `- Pack ID: \`${spec.packId}\``,
    `- Shared library: \`${spec.libraryId}\``,
    `- Namespace: \`${spec.namespace}\``,
    `- Source: \`${spec.source}\``,
    `- License: see \`LICENSE.txt\` (copied verbatim from the source collection)`,
    `- Export policy: ${spec.restricted ? 'restricted (`restrictions: [export]` at pack level; raw resource bytes cannot be exported)' : 'exportable'}`,
    `- Models: ${models.length} · binaries: ${binaryNames.size} · textures: ${textureNames.size} · prefabs: ${prefabs.length}`,
    '',
    '## Resource conventions',
    '',
    `- Models, buffers and textures live together in \`models/\` so relative glTF URIs stay bare filenames with no \`..\` segments.`,
    `- Model resources: \`${spec.namespace}:models/<original filename>\`.`,
    `- Prefab IDs: \`${spec.namespace}:prefabs/<category>/<snake_name>\`.`,
    `- Pack prefabs are ordinary mesh/collision placement definitions. They do not attach scripts, interactions, loot tables or RPG stats; functional prefabs belong in the project using this pack.`,
    `- Coordinates are the source glTF convention: Y up, metres, prefab transform scale 1. Solid colliders use hidden box geometry and a top pivot; hanging/tiny/decorative items have no collider.`,
    ...(spec.restricted
      ? [
          '',
          '## Restricted source note',
          '',
          'The glTF image URIs were rewritten in this working copy from `../Textures/<file>` to `<file>` and the required PNGs were copied from the vendor texture folder. Original source files were not modified. This pack is not exportable and must not be redistributed as raw assets.',
        ]
      : []),
    '',
    '## Prefab catalog',
    ...([...categories.entries()].flatMap(([category, entries]) => [
      '',
      `### ${category} (${entries.length})`,
      '',
      ...entries.map(
        (entry) =>
          `- \`${entry.model}\` → \`${entry.id}\` (${entry.size[0]} × ${entry.size[1]} × ${entry.size[2]} m)`,
      ),
    ])),
    '',
  ].join('\n');
  writeFileSync(join(destDir, 'README.md'), readme);
  const bytes = readdirSync(modelsDir).reduce(
    (sum, file) => sum + (readFileSync(join(modelsDir, file)).length),
    0,
  );
  console.log(
    `Prepared ${spec.slug}: ${models.length} models, ${textureNames.size} textures, ${binaryNames.size} binaries, ${prefabs.length} prefabs, ${(bytes / 1024 / 1024).toFixed(2)} MiB models, ${Math.round(performance.now() - started)} ms`,
  );
  return { models: models.length, prefabs: prefabs.length, resources: resources.length };
}

if (import.meta.main) {
  const sourceRoot = resolve(option('source', process.env.INKFORGE_ASSET_PACK_SOURCE));
  const outRoot = resolve(option('out', 'content/packs'));
  const salvageTextures = resolve(
    option(
      'salvage-textures',
      process.env.INKFORGE_SALVAGE_TEXTURES ??
        join(sourceRoot, '..', 'prod13_coopsalvagelootkit_standard3d_gltf_fbx', 'Textures'),
    ),
  );
const specs: PackSpec[] = [
  {
    slug: 'fantasy-props',
    namespace: 'fantasyprops',
    packId: 'fantasyprops:shared',
    libraryId: 'fantasyprops:shared/library',
    title: 'Fantasy Props MegaKit',
    description: 'Fantasy Props MegaKit by Quaternius (CC0 1.0). Optional placeable prop catalog.',
    source: 'Fantasy_Props_MegaKit',
    license: 'License_Standard.txt',
  },
  {
    slug: 'medieval-village',
    namespace: 'medievalvillage',
    packId: 'medievalvillage:shared',
    libraryId: 'medievalvillage:shared/library',
    title: 'Medieval Village MegaKit',
    description: 'Medieval Village MegaKit by Quaternius (CC0 1.0). Optional modular structure and prop catalog.',
    source: 'Medieval_Village_MegaKit',
    license: 'License_Standard.txt',
  },
  {
    slug: 'coop-salvage',
    namespace: 'salvage',
    packId: 'salvage:shared',
    libraryId: 'salvage:shared/library',
    title: 'Co-op Salvage Loot Kit',
    description: 'Co-op Salvage Loot Kit by Vo Nam Khanh. Optional restricted loot catalog.',
    source: 'Coop_Salvage_LootKit',
    license: 'LICENSE.txt',
    restricted: true,
    textureDir: salvageTextures,
    gltfRewrite: (raw) => {
      if (!raw.includes('"../Textures/')) return raw;
      return raw.replaceAll('"../Textures/', '"');
    },
  },
];
  for (const spec of specs) preparePack(spec, sourceRoot, outRoot);
}
