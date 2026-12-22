import { parse, stringify } from 'yaml';
import {
  faceRegion,
  imageKey,
  maps,
  paletteHasActiveVariant,
  rectangle,
  resolvePaletteMaterial,
  surfaceRole,
  toContentPath,
  type CompositeSpec,
  type Face,
  type Library,
  type OpacityMode,
  type PaletteMaterial,
  type Region,
  type Surface,
} from '../engine/materials';
import { composeRgba, type CompositeLayerInput, type RgbaImage } from './composite';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

function deflateStored(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blocks = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  let pos = 0;
  // zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (FCHECK valid, no dict, fastest)
  out[pos++] = 0x78;
  out[pos++] = 0x01;
  for (let i = 0; i < blocks; i++) {
    const start = i * MAX_BLOCK;
    const end = Math.min(raw.length, start + MAX_BLOCK);
    const len = end - start;
    const isFinal = i === blocks - 1 ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(start, end), pos);
    pos += len;
  }
  const adler = adler32(raw);
  const view = new DataView(out.buffer);
  view.setUint32(pos, adler, false);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Pure TypeScript RGBA -> PNG base64 encoder (stored DEFLATE blocks with valid CRC32 & Adler32).
 * Works identically in headless Bun tests and browsers without DOM dependencies.
 */
export function encodeRgbaToPngBase64(img: RgbaImage): string {
  const w = Math.max(1, Math.round(img.width));
  const h = Math.max(1, Math.round(img.height));
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, w, false);
  iv.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = w * 4;
  const scanlines = new Uint8Array((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1);
    scanlines[dst] = 0; // filter type None
    scanlines.set(img.data.subarray(y * stride, y * stride + stride), dst + 1);
  }

  const idat = deflateStored(scanlines);
  const cIhdr = pngChunk('IHDR', ihdr);
  const cIdat = pngChunk('IDAT', idat);
  const cIend = pngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let off = 0;
  png.set(sig, off);
  off += sig.length;
  png.set(cIhdr, off);
  off += cIhdr.length;
  png.set(cIdat, off);
  off += cIdat.length;
  png.set(cIend, off);
  return bytesToBase64(png);
}

function encodeRgbaToDataUrl(img: RgbaImage): string {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const imageData = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
      ctx.putImageData(imageData, 0, 0);
      return canvas.toDataURL('image/png');
    }
  }
  return 'data:image/png;base64,' + encodeRgbaToPngBase64(img);
}

const decodedCache = new Map<string, RgbaImage>();

async function defaultDecodeImage(dataUri: string): Promise<RgbaImage | undefined> {
  const cached = decodedCache.get(dataUri);
  if (cached) return cached;
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined;
  const img = new Image();
  img.src = dataUri;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const out: RgbaImage = { width: pixels.width, height: pixels.height, data: pixels.data };
  decodedCache.set(dataUri, out);
  return out;
}

export function composeSpecToRgba(
  spec: CompositeSpec,
  library: Library,
  face: Face,
  active: boolean,
  decodedImages: Map<string, RgbaImage>,
  maxSize = 128,
): RgbaImage {
  const ordered = [
    { role: 'base' as const, surface: spec.base },
    ...(spec.resource ? [{ role: 'resource' as const, surface: spec.resource }] : []),
    ...(spec.cover ? [{ role: 'cover' as const, surface: spec.cover }] : []),
    ...(spec.effect ? [{ role: 'effect' as const, surface: spec.effect }] : []),
  ];

  let targetW = 0;
  let targetH = 0;
  const layers: CompositeLayerInput[] = [];

  for (const { role, surface } of ordered) {
    // Avoid leaking a cover designed for top/sides onto the bottom face.
    if (face === 'bottom' && role === 'cover' && !surface.faces.bottom && !surface.faces.all) {
      continue;
    }
    const r = faceRegion(surface, face, 0);
    const ch = r ? maps(r, library.images) : undefined;
    const decoded = ch?.color ? decodedImages.get(ch.color) : undefined;
    let rect: [number, number, number, number] | undefined;
    if (decoded && r) {
      try {
        rect = rectangle(r, decoded.width, decoded.height, active);
        targetW = Math.max(targetW, Math.round(rect[2]));
        targetH = Math.max(targetH, Math.round(rect[3]));
      } catch {
        rect = undefined;
      }
    }
    layers.push({
      role,
      image: decoded,
      rect,
      tint: surface.tint,
      darkenFactor: surface.darkenFactor,
      opacity: surface.opacity,
    });
  }

  if (targetW === 0 || targetH === 0) {
    const s = Math.max(1, Math.min(maxSize, 16));
    return composeRgba(layers, s, s, 'color');
  }
  const scale = Math.min(1, maxSize / Math.max(targetW, targetH));
  const w = Math.max(1, Math.round(targetW * scale));
  const h = Math.max(1, Math.round(targetH * scale));
  return composeRgba(layers, w, h, 'color');
}

export async function renderPaletteSwatch(
  library: Library,
  spec: CompositeSpec,
  face: Face = 'top',
  active = false,
  size = 64,
  decodeImage: (dataUri: string) => Promise<RgbaImage | undefined> = defaultDecodeImage,
): Promise<string> {
  const decoded = new Map<string, RgbaImage>();
  const surfaces = [spec.base, spec.resource, spec.cover, spec.effect].filter(Boolean);
  for (const s of surfaces) {
    if (!s) continue;
    const r = faceRegion(s, face, 0);
    const src = r ? maps(r, library.images).color : undefined;
    if (src && !decoded.has(src)) {
      const img = await decodeImage(src).catch(() => undefined);
      if (img) decoded.set(src, img);
    }
  }
  const rgba = composeSpecToRgba(spec, library, face, active, decoded, size);
  return encodeRgbaToDataUrl(rgba);
}

export interface PaletteExportOptions {
  zoneName?: string;
  includeSurfaces?: boolean;
  size?: number;
  decodeImage?: (dataUri: string) => Promise<RgbaImage | undefined>;
}

interface ExportVariantBlock {
  image: string;
  faces?: {
    top: string;
    sides: string;
    bottom: string;
  };
}

interface ExportMaterialDefinition {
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

interface ExportMaterialBlock {
  name: string;
  kind: 'plain' | 'composite';
  roughness: number;
  opacity: OpacityMode;
  hasActiveVariant: boolean;
  inactive: ExportVariantBlock;
  active: ExportVariantBlock;
  definition?: ExportMaterialDefinition;
}

function buildDefinition(mat: PaletteMaterial): ExportMaterialDefinition | undefined {
  const def: ExportMaterialDefinition = {
    ...(mat.base !== undefined ? { base: mat.base } : {}),
    ...(mat.resource !== undefined ? { resource: mat.resource } : {}),
    ...(mat.cover !== undefined ? { cover: mat.cover } : {}),
    ...(mat.effect !== undefined ? { effect: mat.effect } : {}),
    ...(mat.tint !== undefined ? { tint: mat.tint } : {}),
    ...(mat.activeSurface !== undefined ? { activeSurface: mat.activeSurface } : {}),
    ...(mat.activeTint !== undefined ? { activeTint: mat.activeTint } : {}),
    ...(mat.roughness !== undefined ? { roughness: mat.roughness } : {}),
    ...(mat.opacity !== undefined ? { opacity: mat.opacity } : {}),
  };
  return Object.keys(def).length > 0 ? def : undefined;
}

export async function exportPaletteYaml(
  library: Library,
  options: PaletteExportOptions = {},
): Promise<string> {
  const maxSize = options.size ?? 128;
  const decodeImage = options.decodeImage ?? defaultDecodeImage;
  const paletteEntries: PaletteMaterial[] = [...(library.palette ?? [])];
  const seenIds = new Set(paletteEntries.map((m) => m.id));
  const includeSurfaces = options.includeSurfaces ?? paletteEntries.length === 0;

  if (includeSurfaces) {
    for (const s of library.surfaces) {
      if (surfaceRole(s) !== 'base' || seenIds.has(s.id)) continue;
      seenIds.add(s.id);
      paletteEntries.push({
        id: s.id,
        name: s.name,
        kind: 'plain',
        base: s.id,
        ...(s.roughness !== undefined ? { roughness: s.roughness } : {}),
        ...(s.opacity !== undefined ? { opacity: s.opacity } : {}),
      });
    }
  }

  // Decode all referenced color textures once.
  const decodedImages = new Map<string, RgbaImage>();
  for (const dataUri of Object.values(library.images)) {
    if (!decodedImages.has(dataUri)) {
      const img = await decodeImage(dataUri).catch(() => undefined);
      if (img) decodedImages.set(dataUri, img);
    }
  }

  const normalizeRegionPaths = (r: Region): Region => ({
    ...r,
    texture: toContentPath(r.texture),
    ...(r.normalTexture ? { normalTexture: toContentPath(r.normalTexture) } : {}),
    ...(r.emissiveTexture ? { emissiveTexture: toContentPath(r.emissiveTexture) } : {}),
    ...(r.heightTexture ? { heightTexture: toContentPath(r.heightTexture) } : {}),
  });

  const normalizeSurfacePaths = (raw: Surface): Surface => {
    const sf = structuredClone(raw);
    const faces: Surface['faces'] = {};
    for (const [k, r] of Object.entries(sf.faces)) {
      if (r) faces[k as Face] = normalizeRegionPaths(r);
    }
    sf.faces = faces;
    if (sf.variants) {
      sf.variants = sf.variants.map(normalizeRegionPaths);
    }
    return sf;
  };

  const referencedSurfaces = new Map<string, Surface>();
  const trackSurface = (ref: string | undefined) => {
    if (!ref) return;
    const found = library.surfaces.find((sf) => sf.id === ref);
    if (found && !referencedSurfaces.has(found.id)) {
      referencedSurfaces.set(found.id, normalizeSurfacePaths(found));
    }
  };

  const materials: Record<string, ExportMaterialBlock> = {};
  for (const mat of paletteEntries) {
    trackSurface(mat.base);
    trackSurface(mat.activeSurface);
    if (mat.kind === 'composite') {
      trackSurface(mat.resource);
      trackSurface(mat.cover);
      trackSurface(mat.effect);
    }

    const inactiveSpec = resolvePaletteMaterial(mat, library.surfaces, false);
    const activeSpec = resolvePaletteMaterial(mat, library.surfaces, true);
    const hasActiveVariant = paletteHasActiveVariant(mat, library.surfaces);

    const bakeVariant = (spec: CompositeSpec, active: boolean): ExportVariantBlock => {
      const top = encodeRgbaToDataUrl(
        composeSpecToRgba(spec, library, 'top', active, decodedImages, maxSize),
      );
      const sides = encodeRgbaToDataUrl(
        composeSpecToRgba(spec, library, 'sides', active, decodedImages, maxSize),
      );
      const bottom = encodeRgbaToDataUrl(
        composeSpecToRgba(spec, library, 'bottom', active, decodedImages, maxSize),
      );
      if (top === sides && top === bottom) {
        return { image: top };
      }
      return {
        image: top,
        faces: { top, sides, bottom },
      };
    };

    const roughness = mat.roughness ?? inactiveSpec.base.roughness ?? 0.9;
    const opacity: OpacityMode = mat.opacity ?? inactiveSpec.base.opacity ?? 'opaque';
    const definition = buildDefinition(mat);

    materials[mat.id] = {
      name: mat.name,
      kind: mat.kind,
      roughness,
      opacity,
      hasActiveVariant,
      inactive: bakeVariant(inactiveSpec, false),
      active: bakeVariant(activeSpec, true),
      ...(definition ? { definition } : {}),
    };
  }

  const exportedSurfaces = [...referencedSurfaces.values()];

  return stringify({
    version: 1,
    ...(options.zoneName ? { zone: options.zoneName } : {}),
    materials,
    ...(exportedSurfaces.length > 0 ? { surfaces: exportedSurfaces } : {}),
  });
}

export interface PaletteImportResult {
  library: Library;
  addedMaterials: number;
  updatedMaterials: number;
  addedSurfaces: number;
  missingTextures: string[];
  firstMaterialId?: string;
}

export function importPaletteYaml(yamlText: string, library: Library): PaletteImportResult {
  const doc = parse(yamlText, { maxAliasCount: 50 });
  if (!doc || typeof doc !== 'object' || !doc.materials || typeof doc.materials !== 'object') {
    throw Error('Invalid palette YAML: missing "materials" map');
  }

  const nextSurfaces: Surface[] = structuredClone(library.surfaces);
  const nextImages: Record<string, string> = { ...library.images };
  const nextPalette: PaletteMaterial[] = structuredClone(library.palette ?? []);
  let addedSurfaces = 0;
  let addedMaterials = 0;
  let updatedMaterials = 0;
  let firstMaterialId: string | undefined;

  // Merge additive top-level surfaces array (updating existing IDs in-place to preserve terrain indices).
  if (Array.isArray(doc.surfaces)) {
    for (const raw of doc.surfaces) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) continue;
      const incoming = structuredClone(raw) as Surface;
      incoming.id = incoming.id.trim();
      incoming.name = typeof incoming.name === 'string' && incoming.name.trim() ? incoming.name : incoming.id;
      incoming.role = surfaceRole(incoming);
      incoming.faces = incoming.faces && typeof incoming.faces === 'object' ? incoming.faces : {};
      const existingIdx = nextSurfaces.findIndex((sf) => sf.id === incoming.id);
      if (existingIdx >= 0) {
        nextSurfaces[existingIdx] = incoming;
      } else {
        nextSurfaces.push(incoming);
        addedSurfaces++;
      }
    }
  }

  const upsertSurface = (sf: Surface) => {
    const idx = nextSurfaces.findIndex((v) => v.id === sf.id);
    if (idx >= 0) nextSurfaces[idx] = sf;
    else {
      nextSurfaces.push(sf);
      addedSurfaces++;
    }
  };

  for (const [rawId, entry] of Object.entries(doc.materials as Record<string, any>)) {
    if (!entry || typeof entry !== 'object') continue;
    const id = rawId.trim();
    if (!id) continue;
    if (!firstMaterialId) firstMaterialId = id;

    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name : id;
    const kind: 'plain' | 'composite' = entry.kind === 'composite' ? 'composite' : 'plain';
    const roughness = typeof entry.roughness === 'number' && Number.isFinite(entry.roughness) ? entry.roughness : undefined;
    const opacity: OpacityMode | undefined =
      entry.opacity === 'opaque' || entry.opacity === 'cutout' || entry.opacity === 'translucent'
        ? entry.opacity
        : undefined;

    let mat: PaletteMaterial;
    if (entry.definition && typeof entry.definition === 'object') {
      const def = entry.definition as ExportMaterialDefinition;
      const defRoughness =
        typeof def.roughness === 'number' && Number.isFinite(def.roughness)
          ? def.roughness
          : undefined;
      const defOpacity: OpacityMode | undefined =
        def.opacity === 'opaque' || def.opacity === 'cutout' || def.opacity === 'translucent'
          ? def.opacity
          : undefined;
      mat = {
        id,
        name,
        kind,
        ...(typeof def.base === 'string' && def.base ? { base: def.base } : {}),
        ...(typeof def.resource === 'string' && def.resource ? { resource: def.resource } : {}),
        ...(typeof def.cover === 'string' && def.cover ? { cover: def.cover } : {}),
        ...(typeof def.effect === 'string' && def.effect ? { effect: def.effect } : {}),
        ...(typeof def.tint === 'string' && def.tint ? { tint: def.tint } : {}),
        ...(typeof def.activeSurface === 'string' && def.activeSurface
          ? { activeSurface: def.activeSurface }
          : {}),
        ...(typeof def.activeTint === 'string' && def.activeTint ? { activeTint: def.activeTint } : {}),
        ...(defRoughness !== undefined ? { roughness: defRoughness } : {}),
        ...(defOpacity !== undefined ? { opacity: defOpacity } : {}),
      };
    } else {
      // Fallback for minimal / legacy palette.yaml files lacking authoring metadata.
      const existingBase = nextSurfaces.find((sf) => sf.id === id && surfaceRole(sf) === 'base');
      let baseId = existingBase?.id;
      let activeSurfaceId: string | undefined;

      if (!baseId && typeof entry.inactive?.image === 'string' && entry.inactive.image.startsWith('data:image/')) {
        const key = imageKey(`palette_${id}.png`);
        nextImages[key] = entry.inactive.image;
        baseId = id;
        upsertSurface({
          id: baseId,
          name,
          role: 'base',
          faces: { all: { texture: key } },
          ...(roughness !== undefined ? { roughness } : {}),
          ...(opacity !== undefined ? { opacity } : {}),
        });
      }

      if (
        entry.hasActiveVariant === true &&
        typeof entry.active?.image === 'string' &&
        entry.active.image.startsWith('data:image/')
      ) {
        const actKey = imageKey(`palette_${id}_active.png`);
        nextImages[actKey] = entry.active.image;
        activeSurfaceId = `${id}_active`;
        upsertSurface({
          id: activeSurfaceId,
          name: `${name} (Active)`,
          role: 'base',
          faces: { all: { texture: actKey } },
          ...(roughness !== undefined ? { roughness } : {}),
          ...(opacity !== undefined ? { opacity } : {}),
        });
      }

      mat = {
        id,
        name,
        kind: 'plain',
        ...(baseId ? { base: baseId } : {}),
        ...(activeSurfaceId ? { activeSurface: activeSurfaceId } : {}),
        ...(roughness !== undefined ? { roughness } : {}),
        ...(opacity !== undefined ? { opacity } : {}),
      };
    }

    const palIdx = nextPalette.findIndex((m) => m.id === id);
    if (palIdx >= 0) {
      nextPalette[palIdx] = mat;
      updatedMaterials++;
    } else {
      nextPalette.push(mat);
      addedMaterials++;
    }
  }

  // Detect any referenced texture files that are not yet present in library.images.
  const referencedKeys = new Set<string>();
  const checkTex = (path: string | undefined) => {
    if (!path) return;
    const k = imageKey(path);
    if (!Object.hasOwn(nextImages, k)) referencedKeys.add(path);
  };
  for (const mat of nextPalette) {
    for (const ref of [mat.base, mat.resource, mat.cover, mat.effect, mat.activeSurface]) {
      if (!ref) continue;
      const sf = nextSurfaces.find((s) => s.id === ref);
      if (!sf) continue;
      for (const r of [...Object.values(sf.faces), ...(sf.variants ?? [])]) {
        if (!r) continue;
        checkTex(r.texture);
        checkTex(r.normalTexture);
        checkTex(r.emissiveTexture);
        checkTex(r.heightTexture);
      }
    }
  }

  return {
    library: {
      surfaces: nextSurfaces,
      images: nextImages,
      palette: nextPalette,
    },
    addedMaterials,
    updatedMaterials,
    addedSurfaces,
    missingTextures: [...referencedKeys].sort(),
    firstMaterialId,
  };
}
