import type { MaterialRole, OpacityMode } from '../engine/materials';

export type RgbaImage = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

export type CompositeChannel = 'color' | 'normal' | 'emissive' | 'height';

export type CompositeLayerInput = {
  role: MaterialRole;
  image?: RgbaImage;
  /** Optional albedo alpha mask used when compositing non-color channels (e.g. normal/emissive). */
  mask?: RgbaImage;
  rect?: [number, number, number, number];
  tint?: string;
  darkenFactor?: number;
  opacity?: OpacityMode;
};

export function parseHexColor(hex?: string): [number, number, number] {
  if (!hex || typeof hex !== 'string') return [255, 255, 255];
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return [255, 255, 255];
}

function sampleRectPixel(
  img: RgbaImage,
  rect: [number, number, number, number] | undefined,
  u: number,
  v: number,
): [number, number, number, number] {
  const rx = rect ? rect[0] : 0;
  const ry = rect ? rect[1] : 0;
  const rw = rect ? rect[2] : img.width;
  const rh = rect ? rect[3] : img.height;
  const sx = Math.min(img.width - 1, Math.max(0, Math.floor(rx + u * rw)));
  const sy = Math.min(img.height - 1, Math.max(0, Math.floor(ry + v * rh)));
  const idx = (sy * img.width + sx) * 4;
  return [img.data[idx], img.data[idx + 1], img.data[idx + 2], img.data[idx + 3]];
}

const LAYER_ORDER: Record<MaterialRole, number> = {
  base: 0,
  resource: 1,
  cover: 2,
  effect: 3,
};

/**
 * Pure RGBA pixel compositor matching LunarRay's orthogonal layer order:
 * Base -> Resource -> Cover -> Effect (darkenFactor, then overlay).
 * Works identically in browser Canvas/WebGL and headless Bun tests.
 */
export function composeRgba(
  layers: readonly CompositeLayerInput[],
  targetWidth: number,
  targetHeight: number,
  channel: CompositeChannel = 'color',
): RgbaImage {
  const w = Math.max(1, Math.round(targetWidth));
  const h = Math.max(1, Math.round(targetHeight));
  const out = new Uint8ClampedArray(w * h * 4);

  const ordered = [...layers].sort((a, b) => LAYER_ORDER[a.role] - LAYER_ORDER[b.role]);
  const base = ordered.find((l) => l.role === 'base');
  const baseTint = channel === 'color' ? parseHexColor(base?.tint) : ([255, 255, 255] as [number, number, number]);

  // Seed canvas with the appropriate neutral or base fill — never leak transparent black into opaque bases.
  if (channel === 'color') {
    const transparentBase = !base?.image && base?.opacity && base.opacity !== 'opaque';
    const [r, g, b, a] = transparentBase ? [0, 0, 0, 0] : [baseTint[0], baseTint[1], baseTint[2], 255];
    for (let i = 0; i < out.length; i += 4) {
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
    }
  } else if (channel === 'normal') {
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 128;
      out[i + 1] = 128;
      out[i + 2] = 255;
      out[i + 3] = 255;
    }
  } else if (channel === 'height') {
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 128;
      out[i + 1] = 128;
      out[i + 2] = 128;
      out[i + 3] = 255;
    }
  } else {
    // emissive
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 255;
    }
  }

  for (const layer of ordered) {
    if (layer.role === 'effect' && channel === 'color' && layer.darkenFactor !== undefined) {
      const d = Math.max(0.15, Math.min(1, layer.darkenFactor));
      if (d < 0.99) {
        for (let i = 0; i < out.length; i += 4) {
          out[i] = Math.round(out[i] * d);
          out[i + 1] = Math.round(out[i + 1] * d);
          out[i + 2] = Math.round(out[i + 2] * d);
        }
      }
    }

    if (!layer.image) continue;
    const [tr, tg, tb] =
      channel === 'color' ? parseHexColor(layer.tint) : ([255, 255, 255] as [number, number, number]);
    const tintR = tr / 255;
    const tintG = tg / 255;
    const tintB = tb / 255;
    const isBase = layer.role === 'base';

    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w;
        const [sr, sg, sb, saRaw] = sampleRectPixel(layer.image, layer.rect, u, v);
        const maskAlpha =
          !isBase && channel !== 'color' && layer.mask
            ? sampleRectPixel(layer.mask, layer.rect, u, v)[3]
            : saRaw;
        const o = (y * w + x) * 4;
        const srcR = sr * tintR;
        const srcG = sg * tintG;
        const srcB = sb * tintB;

        if (isBase) {
          if (channel === 'color' && layer.opacity && layer.opacity !== 'opaque') {
            out[o] = Math.round(srcR);
            out[o + 1] = Math.round(srcG);
            out[o + 2] = Math.round(srcB);
            out[o + 3] = saRaw;
          } else {
            out[o] = Math.round(srcR);
            out[o + 1] = Math.round(srcG);
            out[o + 2] = Math.round(srcB);
            out[o + 3] = 255;
          }
          continue;
        }

        const sa = maskAlpha / 255;
        if (sa <= 0) continue;
        const da = out[o + 3] / 255;
        const outA = sa + da * (1 - sa);
        if (outA <= 0) continue;
        if (sa >= 0.999) {
          out[o] = Math.round(srcR);
          out[o + 1] = Math.round(srcG);
          out[o + 2] = Math.round(srcB);
          out[o + 3] = 255;
        } else {
          out[o] = Math.round((srcR * sa + out[o] * da * (1 - sa)) / outA);
          out[o + 1] = Math.round((srcG * sa + out[o + 1] * da * (1 - sa)) / outA);
          out[o + 2] = Math.round((srcB * sa + out[o + 2] * da * (1 - sa)) / outA);
          out[o + 3] = Math.round(outA * 255);
        }
      }
    }
  }

  return { width: w, height: h, data: out };
}
