import { stringify } from 'yaml';
import {
  faceRegion,
  maps,
  paletteHasActiveVariant,
  rectangle,
  resolvePaletteMaterial,
  surfaceRole,
  type CompositeSpec,
  type Face,
  type Library,
  type OpacityMode,
  type PaletteMaterial,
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

interface ExportMaterialBlock {
  name: string;
  kind: 'plain' | 'composite';
  roughness: number;
  opacity: OpacityMode;
  hasActiveVariant: boolean;
  inactive: ExportVariantBlock;
  active: ExportVariantBlock;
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

  const materials: Record<string, ExportMaterialBlock> = {};
  for (const mat of paletteEntries) {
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

    materials[mat.id] = {
      name: mat.name,
      kind: mat.kind,
      roughness,
      opacity,
      hasActiveVariant,
      inactive: bakeVariant(inactiveSpec, false),
      active: bakeVariant(activeSpec, true),
    };
  }

  return stringify({
    version: 1,
    ...(options.zoneName ? { zone: options.zoneName } : {}),
    materials,
  });
}
