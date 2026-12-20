import { parse } from 'yaml';
type Pair = [number, number];
type Rect = [number, number, number, number];
export interface Region {
  texture: string;
  atlasCols?: number;
  atlasRows?: number;
  tile?: Pair;
  activeTile?: Pair;
  rect?: Rect;
  padding?: number;
  normalTexture?: string;
  emissiveTexture?: string;
  heightTexture?: string;
  parallax?: number;
}
export type Face = 'top' | 'bottom' | 'sides' | 'all';
export interface Surface {
  id: string;
  name: string;
  tint?: string;
  roughness?: number;
  faces: Partial<Record<Face, Region>>;
  variants?: Region[];
}
export interface Library {
  surfaces: Surface[];
  images: Record<string, string>;
}
export function region(ref: string | Region): Region {
  if (typeof ref !== 'string') return ref;
  const match = /^([^#]+)(?:#(\d+),(\d+)@(\d+)x(\d+))?$/.exec(ref);
  if (!match) throw Error('Invalid atlas reference ' + ref);
  const [, texture, x, y, w, h] = match;
  return x === undefined ? { texture } : { texture, tile: [+x, +y], atlasCols: +w, atlasRows: +h };
}
export function rectangle(r: Region, width: number, height: number, active = false): Rect {
  const { atlasCols: c = 1, atlasRows: h = 1, padding: p = 0 } = r;
  const [x, y] = (active && r.activeTile) || r.tile || [0, 0];
  if (
    ![c, h, x, y, p].every(Number.isInteger) ||
    c < 1 ||
    h < 1 ||
    x < 0 ||
    x >= c ||
    y < 0 ||
    y >= h ||
    p < 0
  )
    throw Error('Invalid grid or tile in ' + r.texture);
  const [u, v, w, d] = r.rect ?? [(width * x) / c, (height * y) / h, width / c, height / h];
  if (
    ![u, v, w, d].every(Number.isFinite) ||
    u < 0 ||
    v < 0 ||
    w <= p * 2 ||
    d <= p * 2 ||
    u + w > width + 1e-6 ||
    v + d > height + 1e-6
  )
    throw Error('Atlas region outside ' + r.texture);
  return [u + p, v + p, w - p * 2, d - p * 2];
}
export function readMaterials(source: string): Surface[] {
  const doc = parse(source, { maxAliasCount: 50 });
  const entries = doc.materials ?? [doc];
  return entries.map((item: any) => {
    const { id, name = id, tint, roughness } = item;
    if (typeof id !== 'string' || !id.trim()) throw Error('Material needs an id');
    const faces: Surface['faces'] = {};
    const refs = item.textures ?? item.overlay ?? { all: item.visual ?? item };
    function resolve(ref: any): Region {
      if (ref?.atlas) {
        const atlas = doc.atlases?.[ref.atlas];
        const named = atlas?.regions?.[ref.region];
        if (!named) throw Error('Unknown region ' + ref.region);
        const { regions, ...base } = atlas;
        ref = { ...base, ...named };
      }
      const r = region(ref);
      if (typeof r?.texture !== 'string') throw Error('Missing texture for ' + id);
      const {
        texture,
        atlasCols,
        atlasRows,
        padding,
        tile,
        rect,
        activeTile,
        normalTexture,
        emissiveTexture,
        heightTexture,
        parallax,
      } = r;
      return {
        texture,
        atlasCols,
        atlasRows,
        padding,
        tile,
        rect,
        activeTile,
        normalTexture,
        emissiveTexture,
        heightTexture,
        parallax,
      };
    }
    for (const f of ['top', 'sides', 'bottom', 'all'] as const) if (refs[f]) faces[f] = resolve(refs[f]);
    if (!Object.keys(faces).length) throw Error('No texture for ' + id);
    return { id, name, tint, roughness, faces, variants: item.variants?.map(resolve) };
  });
}
export function imageKey(path: string) {
  if (/^[a-z][a-z0-9.-]*:/.test(path)) return path;
  return path.replaceAll('\\', '/').split('/').pop()!.toLowerCase();
}
export function maps(r: Region, images: Library['images']) {
  const file = imageKey(r.texture);
  const find = (path: string | undefined, suffix: string) =>
    path
      ? images[imageKey(path)]
      : file.includes(':')
        ? undefined
        : images[file.replace(/(\.[^.]+)$/, suffix + '$1')];
  return {
    color: images[file],
    normal: find(r.normalTexture, '_nrm'),
    emissive: find(r.emissiveTexture, '_em'),
    height: find(r.heightTexture, '_height'),
  };
}
