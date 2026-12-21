import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { decode, encode, type Zone } from '../src/engine/world';
import { clientZone } from '../src/resources/project';
import { parseModel } from '../src/vendor/yam';

const [op, input, output] = Bun.argv.slice(2);
if (!input || !output || !['pack', 'unpack', 'publish'].includes(op))
  throw Error(
    'Use bun run zone unpack zone.inkforge folder or bun run zone pack|publish folder zone.inkforge',
  );
const safe = (name: string) => 'resource-' + encodeURIComponent(name);
if (op === 'unpack') {
  const blob = Bun.file(input);
  const zone = await decode(blob);
  const { terrain, library, scripts, assets, ...header } = zone;
  await mkdir(output);
  const write = (name: string, data: string | Uint8Array) =>
    writeFile(join(output, name), data, { flag: 'wx' });
  const yaml = (name: string, data: unknown) =>
    write(name, stringify(data, { lineWidth: 0, aliasDuplicateObjects: false }));
  const scriptPolicies = Object.fromEntries(
    Object.entries(scripts).map(([id, { profile, audience }]) => [id, { profile, audience }]),
  );
  await yaml('zone.yaml', { version: 1, ...header, grid: terrain.grid, scriptPolicies });
  await yaml('materials.yaml', library.surfaces);
  await write('elevation.f32', new Uint8Array(terrain.heights.buffer));
  await write('materials.u16', new Uint8Array(terrain.materials.buffer));
  await write('resources.u16', new Uint8Array(terrain.resources.buffer));
  await write('covers.u16', new Uint8Array(terrain.covers.buffer));
  await write('effects.u16', new Uint8Array(terrain.effects.buffer));
  const defaults: Record<string, unknown> = {};
  for (const [id, script] of Object.entries(scripts)) {
    defaults[id] = script.defaults;
    await write(safe(id) + '.lua', script.source);
  }
  await yaml('scripts.yaml', defaults);
  for (const [id, asset] of Object.entries(assets)) {
    if (asset.kind !== 'yam') continue;
    await write(safe(id) + '.yam.yaml', asset.source);
    asset.source = '';
  }
  await yaml('assets.yaml', assets);
  const images: Record<string, string> = {};
  for (const [name, data] of Object.entries(library.images)) {
    if (!data.startsWith('data:image/')) throw Error('Only embedded images are supported');
    const response = await fetch(data);
    images[name] = response.headers.get('Content-Type')!;
    await write(safe(name), new Uint8Array(await response.arrayBuffer()));
  }
  await yaml('images.yaml', images);
  console.log('Unpacked', zone.id, zone.entities.length, 'entities');
} else {
  const read = (file: string) => Bun.file(join(input, file));
  const yaml = async (file: string) => parse(await read(file).text(), { maxAliasCount: 50 });
  const { grid, version, scriptPolicies = {}, ...header } = await yaml('zone.yaml');
  if (version !== 1) throw Error('Unsupported format');
  const { Terrain } = await import('../src/engine/terrain');
  const terrain = new Terrain(grid);
  const [elevations, materials, resources, covers, effects] = await Promise.all([
    read('elevation.f32').arrayBuffer(),
    read('materials.u16').arrayBuffer(),
    read('resources.u16').arrayBuffer(),
    read('covers.u16').arrayBuffer(),
    read('effects.u16').arrayBuffer(),
  ]);
  if (
    elevations.byteLength !== terrain.heights.byteLength ||
    materials.byteLength !== terrain.materials.byteLength ||
    resources.byteLength !== terrain.resources.byteLength ||
    covers.byteLength !== terrain.covers.byteLength ||
    effects.byteLength !== terrain.effects.byteLength
  )
    throw Error('Grid and terrain buffers differ');
  terrain.heights.set(new Float32Array(elevations));
  terrain.materials.set(new Uint16Array(materials));
  terrain.resources.set(new Uint16Array(resources));
  terrain.covers.set(new Uint16Array(covers));
  terrain.effects.set(new Uint16Array(effects));
  const zone: Zone = {
    ...header,
    terrain,
    assets: await yaml('assets.yaml'),
    scripts: {},
    library: { surfaces: await yaml('materials.yaml'), images: {} },
  };
  for (const [id, defaults] of Object.entries(await yaml('scripts.yaml'))) {
    zone.scripts[id] = {
      profile: scriptPolicies[id]?.profile,
      audience: scriptPolicies[id]?.audience,
      defaults: defaults as Record<string, string | number | boolean>,
      source: await read(safe(id) + '.lua').text(),
    };
  }
  for (const [id, asset] of Object.entries(zone.assets)) {
    if (asset.kind !== 'yam') continue;
    asset.source = await read(safe(id) + '.yam.yaml').text();
    parseModel(asset.source);
  }
  for (const [name, mime] of Object.entries(await yaml('images.yaml'))) {
    const bytes = await read(safe(name)).arrayBuffer();
    zone.library.images[name] = 'data:' + mime + ';base64,' + Buffer.from(bytes).toString('base64');
  }
  const blob = op === 'publish' ? clientZone(zone) : encode(zone);
  await decode(blob);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, new Uint8Array(await blob.arrayBuffer()), { flag: 'wx' });
  console.log('Packed', zone.id, zone.entities.length, 'entities');
}
