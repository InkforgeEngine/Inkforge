import { parse } from 'yaml';

type Pair = [number, number];
type Rect = [number, number, number, number];

export type MaterialRole = 'base' | 'resource' | 'cover' | 'effect';
export type OpacityMode = 'opaque' | 'cutout' | 'translucent';
export type FeatherMode = 'none' | 'short' | 'medium';
export type Face = 'top' | 'bottom' | 'sides' | 'all';

export interface Region {
  texture: string;
  atlasCols?: number;
  atlasRows?: number;
  tile?: Pair;
  activeTile?: Pair;
  rect?: Rect;
  padding?: number;
  spriteFrame?: number;
  frameHeight?: number;
  normalTexture?: string;
  emissiveTexture?: string;
  heightTexture?: string;
  parallax?: number;
}

export interface Surface {
  id: string;
  name: string;
  role: MaterialRole;
  opacity?: OpacityMode;
  tint?: string;
  roughness?: number;
  canHostCover?: boolean;
  canContainResource?: boolean;
  allowedBlocks?: string[];
  darkenFactor?: number;
  feather?: FeatherMode;
  blend?: boolean;
  faces: Partial<Record<Face, Region>>;
  variants?: Region[];
}

export interface CompositeSpec {
  base: Surface;
  resource?: Surface;
  cover?: Surface;
  effect?: Surface;
}

export interface PaletteMaterial {
  id: string;
  name: string;
  kind: 'plain' | 'composite';
  base?: string;
  resource?: string;
  cover?: string;
  effect?: string;
  tint?: string;
  activeSurface?: string;
  activeTint?: string;
  roughness?: number;
  opacity?: OpacityMode;
}

export interface Library {
  surfaces: Surface[];
  images: Record<string, string>;
  palette?: PaletteMaterial[];
}

const DEFAULT_ATLAS_GRID = 16;

function parseOpacity(value: unknown): OpacityMode | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'cutout':
    case 'alpha':
    case 'alphatest':
      return 'cutout';
    case 'translucent':
    case 'transparent':
    case 'fluid':
      return 'translucent';
    case 'opaque':
      return 'opaque';
    default:
      return undefined;
  }
}

function parseFeather(value: unknown): FeatherMode | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'none':
    case 'off':
    case 'sharp':
    case '0':
      return 'none';
    case 'short':
    case 'narrow':
    case '1':
      return 'short';
    case 'medium':
    case 'med':
    case 'wide':
    case '2':
      return 'medium';
    default:
      return undefined;
  }
}

function parseRole(value: unknown): MaterialRole | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'base':
    case 'block':
      return 'base';
    case 'resource':
    case 'ore':
      return 'resource';
    case 'cover':
      return 'cover';
    case 'effect':
    case 'fx':
      return 'effect';
    default:
      return undefined;
  }
}

export function region(ref: string | Region): Region {
  if (typeof ref !== 'string') return ref;
  const match = /^([^#]+)(?:#(\d+),(\d+)(?:@(\d+)(?:[xX,](\d+))?)?)?$/.exec(ref.trim());
  if (!match) throw Error('Invalid atlas reference ' + ref);
  const [, texture, x, y, w, h] = match;
  if (x === undefined) return { texture: texture.trim() };
  const cols = w === undefined ? DEFAULT_ATLAS_GRID : +w;
  const rows = h === undefined ? cols : +h;
  return { texture: texture.trim(), tile: [+x, +y], atlasCols: cols, atlasRows: rows };
}

export function rectangle(r: Region, width: number, height: number, active = false): Rect {
  const { atlasCols: c = 1, atlasRows: h = 1, padding: p = 0 } = r;
  if (r.spriteFrame !== undefined && r.frameHeight && r.frameHeight > 0 && height >= r.frameHeight) {
    const maxFrames = Math.max(1, Math.floor(height / r.frameHeight));
    const frame = Math.max(0, Math.min(maxFrames - 1, Math.floor(r.spriteFrame)));
    const w = width;
    const d = r.frameHeight;
    if (w <= p * 2 || d <= p * 2) throw Error('Atlas region outside ' + r.texture);
    return [p, frame * d + p, w - p * 2, d - p * 2];
  }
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

function inferRole(item: any): MaterialRole {
  const explicit = parseRole(item.role ?? item.layer);
  if (explicit) return explicit;
  const overlay = item.overlay;
  if (
    item.darkenFactor !== undefined ||
    (overlay && (overlay.spriteFrame !== undefined || overlay.frameHeight !== undefined))
  ) {
    return 'effect';
  }
  if (
    item.allowedBlocks !== undefined ||
    item.dropItem !== undefined ||
    item.minYield !== undefined ||
    item.maxYield !== undefined
  ) {
    return 'resource';
  }
  if (
    overlay !== undefined &&
    (item.foliage !== undefined ||
      item.foliageDensity !== undefined ||
      item.feather !== undefined ||
      item.biomeBlend !== undefined ||
      item.blend !== undefined)
  ) {
    return 'cover';
  }
  if (overlay !== undefined) return 'resource';
  return 'base';
}

export function readMaterials(source: string): Surface[] {
  const doc = parse(source, { maxAliasCount: 50 });
  const entries = doc.materials ?? [doc];
  return entries.map((item: any) => {
    const { id, name = id, tint, roughness } = item;
    if (typeof id !== 'string' || !id.trim()) throw Error('Material needs an id');
    const role = inferRole(item);
    const faces: Surface['faces'] = {};
    const container = item.textures ?? item.overlay;
    const refs = container ?? (item.visual ? { all: item.visual } : item.texture ? { all: item } : undefined);
    const sharedCols = container?.atlasCols;
    const sharedRows = container?.atlasRows;
    const sharedTile = container?.tile;
    const sharedSpriteFrame = container?.spriteFrame;
    const sharedFrameHeight = container?.frameHeight;

    function resolve(ref: any, faceKey?: Face): Region {
      if (ref?.atlas) {
        const atlas = doc.atlases?.[ref.atlas];
        const named = atlas?.regions?.[ref.region];
        if (!named) throw Error('Unknown region ' + ref.region);
        const { regions, ...base } = atlas;
        ref = { ...base, ...named };
      }
      const r = region(ref);
      if (typeof r?.texture !== 'string') throw Error('Missing texture for ' + id);
      const faceTile =
        faceKey === 'top'
          ? container?.topTile
          : faceKey === 'sides'
            ? container?.sidesTile
            : faceKey === 'bottom'
              ? container?.bottomTile
              : undefined;
      return {
        texture: r.texture,
        atlasCols: r.atlasCols ?? sharedCols,
        atlasRows: r.atlasRows ?? sharedRows,
        padding: r.padding,
        tile: r.tile ?? faceTile ?? sharedTile,
        rect: r.rect,
        activeTile: r.activeTile,
        spriteFrame: r.spriteFrame ?? sharedSpriteFrame,
        frameHeight: r.frameHeight ?? sharedFrameHeight,
        normalTexture: r.normalTexture,
        emissiveTexture: r.emissiveTexture,
        heightTexture: r.heightTexture,
        parallax: r.parallax,
      };
    }

    if (refs && typeof refs === 'object') {
      for (const f of ['top', 'sides', 'bottom', 'all'] as const) {
        if (refs[f]) faces[f] = resolve(refs[f], f);
      }
    }

    const canBeTextureless = role === 'effect' || role === 'resource';
    if (!Object.keys(faces).length && !canBeTextureless) {
      throw Error('No texture for ' + id);
    }

    const allowedBlocks = Array.isArray(item.allowedBlocks)
      ? item.allowedBlocks.filter((b: unknown): b is string => typeof b === 'string' && !!b.trim()).map((b: string) => b.trim())
      : undefined;

    const surface: Surface = {
      id: id.trim(),
      name,
      role,
      faces,
      ...(parseOpacity(item.opacity) ? { opacity: parseOpacity(item.opacity) } : {}),
      ...(tint !== undefined ? { tint } : {}),
      ...(roughness !== undefined ? { roughness } : {}),
      ...(typeof item.canHostCover === 'boolean' ? { canHostCover: item.canHostCover } : {}),
      ...(typeof item.canContainResource === 'boolean'
        ? { canContainResource: item.canContainResource }
        : {}),
      ...(allowedBlocks?.length ? { allowedBlocks } : {}),
      ...(typeof item.darkenFactor === 'number' && Number.isFinite(item.darkenFactor)
        ? { darkenFactor: item.darkenFactor }
        : {}),
      ...(parseFeather(item.feather) ? { feather: parseFeather(item.feather) } : {}),
      ...(typeof (item.blend ?? item.biomeBlend) === 'boolean'
        ? { blend: item.blend ?? item.biomeBlend }
        : {}),
      ...(Array.isArray(item.variants) ? { variants: item.variants.map((v: any) => resolve(v)) } : {}),
    };
    return surface;
  });
}

export function surfaceRole(s: Surface): MaterialRole {
  return s.role;
}

function matchesBlockId(allowed: string, baseId: string): boolean {
  const a = allowed.toLowerCase();
  const b = baseId.toLowerCase();
  if (a === b) return true;
  const bare = b.includes(':') ? b.slice(b.indexOf(':') + 1) : b;
  const bareBase = bare.includes('/') ? bare.slice(bare.lastIndexOf('/') + 1) : bare;
  return a === bare || a === bareBase;
}

export function canHostResource(base: Surface | undefined, resource: Surface | undefined): boolean {
  if (!base || !resource) return false;
  if (base.role !== 'base' || resource.role !== 'resource') return false;
  if (base.canContainResource === false) return false;
  if (resource.allowedBlocks?.length) {
    return resource.allowedBlocks.some((allowed) => matchesBlockId(allowed, base.id));
  }
  return base.canContainResource === true;
}

export function canHostCover(base: Surface | undefined, cover: Surface | undefined): boolean {
  if (!base || !cover) return false;
  if (base.role !== 'base' || cover.role !== 'cover') return false;
  if (base.canHostCover === false) return false;
  if (cover.allowedBlocks?.length) {
    return cover.allowedBlocks.some((allowed) => matchesBlockId(allowed, base.id));
  }
  return true;
}

export function canApplyEffect(base: Surface | undefined, effect: Surface | undefined): boolean {
  if (!base || !effect) return false;
  return base.role === 'base' && effect.role === 'effect';
}

export function resolveFeather(base: Surface, resource?: Surface, cover?: Surface): FeatherMode {
  if (resource) return 'none';
  if (cover) return cover.feather ?? 'medium';
  return base.feather ?? 'short';
}

export function allowsBlend(base: Surface, resource?: Surface, cover?: Surface): boolean {
  if (resource) return false;
  if (cover) return cover.blend ?? true;
  return base.blend ?? true;
}

export function faceRegion(surface: Surface, face: Face, variant = 0): Region | undefined {
  if (variant > 0 && surface.variants?.[variant - 1]) return surface.variants[variant - 1];
  const f = surface.faces;
  if (surface.role === 'base') {
    return f[face] ?? f.all ?? f.top ?? f.sides ?? f.bottom;
  }
  // Overlays respect explicit face declarations so a cover with top/sides never leaks onto bottom.
  return f[face] ?? f.all;
}

export function compositeKey(spec: CompositeSpec, face: Face, active = false, variant = 0): string {
  const fTag = face === 'top' ? 'top' : face === 'bottom' ? 'bottom' : 'sides';
  return `layer:b=${spec.base.id};r=${spec.resource?.id ?? ''};c=${spec.cover?.id ?? ''};e=${spec.effect?.id ?? ''};f=${fTag};a=${active ? 1 : 0};v=${variant}`;
}

function findSurface(surfaces: readonly Surface[], ref: string | undefined): Surface | undefined {
  if (!ref || !ref.trim()) return undefined;
  const trimmed = ref.trim();
  return (
    surfaces.find((s) => s.id === trimmed) ??
    surfaces.find((s) => matchesBlockId(trimmed, s.id))
  );
}

export function findPaletteMaterial(
  palette: readonly PaletteMaterial[] | undefined,
  raw: string | undefined,
): PaletteMaterial | undefined {
  if (!palette?.length || !raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const exact = palette.find((m) => m.id === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  return (
    palette.find((m) => m.id.toLowerCase() === lower) ??
    palette.find((m) => m.name.toLowerCase() === lower)
  );
}

export function resolvePaletteMaterial(
  mat: PaletteMaterial,
  surfaces: readonly Surface[],
  active = false,
): CompositeSpec {
  const baseRef = active && mat.activeSurface ? mat.activeSurface : mat.base;
  const resolvedBase = findSurface(surfaces, baseRef);
  const tintOverride = active ? (mat.activeTint ?? mat.tint) : mat.tint;
  const hasOverride =
    tintOverride !== undefined ||
    mat.roughness !== undefined ||
    mat.opacity !== undefined ||
    (active && !!mat.activeSurface);

  let base: Surface;
  if (resolvedBase) {
    if (hasOverride) {
      base = {
        ...resolvedBase,
        id: active ? `pal:${mat.id}#active` : `pal:${mat.id}`,
        name: mat.name,
        ...(tintOverride !== undefined ? { tint: tintOverride } : {}),
        ...(mat.roughness !== undefined ? { roughness: mat.roughness } : {}),
        ...(mat.opacity !== undefined ? { opacity: mat.opacity } : {}),
      };
    } else {
      base = resolvedBase;
    }
  } else {
    base = {
      id: active ? `pal:${mat.id}#active` : `pal:${mat.id}`,
      name: mat.name,
      role: 'base',
      faces: {},
      tint: tintOverride ?? '#cccccc',
      ...(mat.roughness !== undefined ? { roughness: mat.roughness } : {}),
      ...(mat.opacity !== undefined ? { opacity: mat.opacity } : {}),
    };
  }

  if (mat.kind !== 'composite') {
    return { base };
  }
  const resource = findSurface(surfaces, mat.resource);
  const cover = findSurface(surfaces, mat.cover);
  const effect = findSurface(surfaces, mat.effect);
  return {
    base,
    ...(resource && resource.role === 'resource' ? { resource } : {}),
    ...(cover && cover.role === 'cover' ? { cover } : {}),
    ...(effect && effect.role === 'effect' ? { effect } : {}),
  };
}

export function paletteHasActiveVariant(
  mat: PaletteMaterial,
  surfaces: readonly Surface[],
): boolean {
  if (mat.activeSurface || (mat.activeTint && mat.activeTint !== mat.tint)) return true;
  const refs = [mat.base, ...(mat.kind === 'composite' ? [mat.resource, mat.cover, mat.effect] : [])];
  for (const ref of refs) {
    const s = findSurface(surfaces, ref);
    if (!s) continue;
    for (const r of Object.values(s.faces)) {
      if (r?.activeTile) return true;
    }
    if (s.variants?.some((v) => !!v.activeTile)) return true;
  }
  return false;
}

export function parseCompositeSpec(
  raw: string,
  surfaces: readonly Surface[],
  palette?: readonly PaletteMaterial[],
  active = false,
): CompositeSpec {
  const palMatch = findPaletteMaterial(palette, raw);
  if (palMatch) return resolvePaletteMaterial(palMatch, surfaces, active);

  const fallback = surfaces.find((s) => s.role === 'base') ?? surfaces[0];
  if (!raw || !raw.trim()) return { base: fallback };
  const exact = surfaces.find((s) => s.id === raw.trim());
  if (exact && exact.role === 'base') return { base: exact };

  const tokens = raw
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean);
  let base: Surface | undefined;
  let resource: Surface | undefined;
  let cover: Surface | undefined;
  let effect: Surface | undefined;

  for (const tok of tokens) {
    const match = surfaces.find((s) => s.id === tok) ?? surfaces.find((s) => matchesBlockId(tok, s.id));
    if (!match) continue;
    if (match.role === 'base' && !base) base = match;
    else if (match.role === 'resource' && !resource) resource = match;
    else if (match.role === 'cover' && !cover) cover = match;
    else if (match.role === 'effect' && !effect) effect = match;
  }

  return {
    base: base ?? fallback,
    ...(resource ? { resource } : {}),
    ...(cover ? { cover } : {}),
    ...(effect ? { effect } : {}),
  };
}

export function imageKey(path: string) {
  const norm = path.trim().replaceAll('\\', '/');
  const uriMatch = /^([a-z][a-z0-9.-]*):\/\/(.+)$/i.exec(norm);
  if (uriMatch) {
    const ns = uriMatch[1].toLowerCase();
    const rest = uriMatch[2].replace(/^\/+/, '');
    if (ns === 'content' || ns === 'project') {
      return rest.split('/').pop()!.toLowerCase();
    }
    return `${ns}:${rest}`;
  }
  if (/^[a-z][a-z0-9.-]+:/.test(norm)) return norm;
  return norm.split('/').pop()!.toLowerCase();
}

export function toContentPath(path: string): string {
  const norm = path.trim().replaceAll('\\', '/');
  if (/^[a-z][a-z0-9.-]*:\/\//i.test(norm)) {
    const idx = norm.indexOf('://');
    const ns = norm.slice(0, idx).toLowerCase();
    const rest = norm.slice(idx + 3).replace(/^\/+/, '');
    return `${ns}://${rest}`;
  }
  const nsMatch = /^([a-z][a-z0-9.-]+):(.+)$/i.exec(norm);
  if (nsMatch) {
    return `${nsMatch[1].toLowerCase()}://${nsMatch[2].replace(/^\/+/, '')}`;
  }
  const base = norm.split('/').pop()!.toLowerCase();
  return `content://textures/${base}`;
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
