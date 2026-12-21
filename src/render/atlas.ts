import * as T from 'three';
import {
  compositeKey,
  faceRegion,
  maps,
  rectangle,
  type CompositeSpec,
  type Face,
  type Library,
  type MaterialRole,
  type OpacityMode,
  type Region,
} from '../engine/materials';
import { composeRgba, parseHexColor, type CompositeChannel, type CompositeLayerInput, type RgbaImage } from './composite';

type DecodedSource = {
  ready: boolean;
  failed: boolean;
  image?: RgbaImage;
  listeners: Set<() => void>;
};

type LayerSpec = {
  role: MaterialRole;
  region?: Region;
  src?: string;
  maskSrc?: string;
  tint?: string;
  darkenFactor?: number;
  opacity?: OpacityMode;
};

export class Atlas {
  private materials = new Map<string, T.MeshStandardMaterial>();
  private blendMaterials = new Map<string, T.MeshStandardMaterial>();
  private sources = new Map<string, DecodedSource>();
  private textures = new Map<string, T.Texture>();
  constructor(
    private library: Library,
    private log: (s: string) => void,
  ) {}

  private loadSource(src: string, label: string, onReady: () => void): DecodedSource {
    let entry = this.sources.get(src);
    if (!entry) {
      entry = { ready: false, failed: false, listeners: new Set() };
      this.sources.set(src, entry);
      const img = new Image();
      const finish = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(img, 0, 0);
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
          entry!.image = { width: pixels.width, height: pixels.height, data: pixels.data };
          entry!.ready = true;
          for (const fn of entry!.listeners) fn();
          entry!.listeners.clear();
        } catch (error) {
          entry!.failed = true;
          this.log('Cannot read ' + label + ': ' + String(error));
        }
      };
      img.addEventListener('load', finish, { once: true });
      img.addEventListener(
        'error',
        () => {
          entry!.failed = true;
          this.log('Cannot decode ' + label);
        },
        { once: true },
      );
      img.src = src;
      if (img.complete && img.naturalWidth) finish();
    }
    if (!entry.ready && !entry.failed) entry.listeners.add(onReady);
    return entry;
  }

  private compositeTexture(
    cacheKey: string,
    layers: readonly LayerSpec[],
    channel: CompositeChannel,
    active: boolean,
  ): T.CanvasTexture {
    const prev = this.textures.get(cacheKey);
    if (prev) return prev as T.CanvasTexture;

    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    const baseTint = channel === 'color' ? parseHexColor(layers[0]?.tint) : [255, 255, 255];
    ctx.fillStyle = `rgb(${baseTint[0]},${baseTint[1]},${baseTint[2]})`;
    ctx.fillRect(0, 0, 1, 1);

    const map = new T.CanvasTexture(canvas);
    if (channel === 'color' || channel === 'emissive') map.colorSpace = T.SRGBColorSpace;
    map.wrapS = map.wrapT = T.RepeatWrapping;
    map.anisotropy = 4;
    this.textures.set(cacheKey, map);

    const repaint = () => {
      try {
        let targetW = 0;
        let targetH = 0;
        const inputs: CompositeLayerInput[] = [];
        for (const layer of layers) {
          const decoded = layer.src ? this.sources.get(layer.src)?.image : undefined;
          const mask = layer.maskSrc ? this.sources.get(layer.maskSrc)?.image : undefined;
          let rect: [number, number, number, number] | undefined;
          if (decoded && layer.region) {
            rect = rectangle(layer.region, decoded.width, decoded.height, active);
            targetW = Math.max(targetW, Math.round(rect[2]));
            targetH = Math.max(targetH, Math.round(rect[3]));
          }
          inputs.push({
            role: layer.role,
            image: decoded,
            mask,
            rect,
            tint: layer.tint,
            darkenFactor: layer.darkenFactor,
            opacity: layer.opacity,
          });
        }
        if (targetW === 0 || targetH === 0) {
          if (channel !== 'color') return;
          targetW = targetH = 4;
        }
        // Keep GPU texture dimensions bounded for crisp compositing across mixed-res atlases.
        targetW = Math.min(512, targetW);
        targetH = Math.min(512, targetH);
        const result = composeRgba(inputs, targetW, targetH, channel);
        map.dispose();
        canvas.width = result.width;
        canvas.height = result.height;
        const imageData = new ImageData(
          new Uint8ClampedArray(result.data),
          result.width,
          result.height,
        );
        ctx.putImageData(imageData, 0, 0);
        map.needsUpdate = true;
      } catch (error) {
        this.log(String(error));
      }
    };

    let allReady = true;
    for (const layer of layers) {
      if (layer.src) {
        const entry = this.loadSource(layer.src, layer.region?.texture ?? layer.role, repaint);
        if (!entry.ready && !entry.failed) allReady = false;
      }
      if (layer.maskSrc && layer.maskSrc !== layer.src) {
        const entry = this.loadSource(layer.maskSrc, layer.region?.texture ?? layer.role, repaint);
        if (!entry.ready && !entry.failed) allReady = false;
      }
    }
    if (allReady) repaint();
    return map;
  }

  private collectLayers(spec: CompositeSpec, face: Face, variant: number) {
    const entries: Array<{
      role: MaterialRole;
      region?: Region;
      channels?: ReturnType<typeof maps>;
      tint?: string;
      darkenFactor?: number;
      opacity?: OpacityMode;
    }> = [];
    const ordered = [
      { role: 'base' as const, surface: spec.base, useVariant: variant },
      ...(spec.resource ? [{ role: 'resource' as const, surface: spec.resource, useVariant: 0 }] : []),
      ...(spec.cover ? [{ role: 'cover' as const, surface: spec.cover, useVariant: 0 }] : []),
      ...(spec.effect ? [{ role: 'effect' as const, surface: spec.effect, useVariant: 0 }] : []),
    ];
    for (const { role, surface, useVariant } of ordered) {
      const r = faceRegion(surface, face, useVariant);
      const ch = r ? maps(r, this.library.images) : undefined;
      if (r && !ch?.color && role === 'base') this.log('Missing atlas ' + r.texture);
      entries.push({
        role,
        region: r,
        channels: ch,
        tint: surface.tint,
        darkenFactor: surface.darkenFactor,
        opacity: surface.opacity,
      });
    }
    return entries;
  }

  resolve = (spec: CompositeSpec, face: Face, active = false, variant = 0): T.MeshStandardMaterial => {
    const key = compositeKey(spec, face, active, variant);
    const old = this.materials.get(key);
    if (old) return old;

    const entries = this.collectLayers(spec, face, variant);
    const opacityMode = spec.base.opacity ?? 'opaque';
    const m = new T.MeshStandardMaterial({
      flatShading: true,
      vertexColors: true,
      // Layer tints are baked into the composited albedo canvas.
      color: '#ffffff',
      roughness: spec.base.roughness ?? 0.9,
      ...(opacityMode === 'cutout'
        ? { alphaTest: 0.5 }
        : opacityMode === 'translucent'
          ? { transparent: true, opacity: 0.85, depthWrite: false }
          : {}),
    });

    const colorLayers: LayerSpec[] = entries.map((e) => ({
      role: e.role,
      region: e.region,
      src: e.channels?.color,
      tint: e.tint,
      darkenFactor: e.darkenFactor,
      opacity: e.opacity,
    }));
    m.map = this.compositeTexture(`color|${key}`, colorLayers, 'color', active);

    if (entries.some((e) => e.channels?.normal)) {
      const normalLayers: LayerSpec[] = entries.map((e) => ({
        role: e.role,
        region: e.region,
        src: e.channels?.normal,
        maskSrc: e.channels?.color,
      }));
      m.normalMap = this.compositeTexture(`normal|${key}`, normalLayers, 'normal', active);
    }

    if (entries.some((e) => e.channels?.emissive)) {
      const emissiveLayers: LayerSpec[] = entries.map((e) => ({
        role: e.role,
        region: e.region,
        src: e.channels?.emissive,
        maskSrc: e.channels?.color,
      }));
      m.emissiveMap = this.compositeTexture(`emissive|${key}`, emissiveLayers, 'emissive', active);
      m.emissive.set(0xffffff);
    }

    const baseRegion = entries[0]?.region;
    const baseHeight = entries[0]?.channels?.height;
    if (baseHeight && baseRegion?.parallax && m.map) {
      const height = this.compositeTexture(
        `height|${key}`,
        [{ role: 'base', region: baseRegion, src: baseHeight }],
        'height',
        active,
      );
      const amount = T.MathUtils.clamp(baseRegion.parallax, -0.1, 0.1);
      m.customProgramCacheKey = () => 'inkforge-parallax';
      m.onBeforeCompile = (shader) => {
        shader.uniforms.relief = { value: height };
        shader.uniforms.reliefScale = { value: amount };
        shader.fragmentShader =
          'uniform sampler2D relief; uniform float reliefScale;\n' +
          shader.fragmentShader.replace(
            '#include <map_fragment>',
            `
       vec3 px=dFdx(-vViewPosition), py=dFdy(-vViewPosition);
       vec2 dx=dFdx(vMapUv), dy=dFdy(vMapUv);
       vec3 N=normalize(cross(px,py)), V=normalize(vViewPosition);
       vec3 T=normalize(cross(py,N)*dx.x+cross(N,px)*dy.x);
       vec3 B=normalize(cross(py,N)*dx.y+cross(N,px)*dy.y);
       vec2 shift=vec2(dot(V,T),dot(V,B))*(texture2D(relief,vMapUv).r-.5)*reliefScale/max(.3,dot(N,V));
       #define vMapUv (vMapUv + shift)
       #define vNormalMapUv (vNormalMapUv + shift)
       #define vEmissiveMapUv (vEmissiveMapUv + shift)
       #include <map_fragment>
      `,
          );
      };
    }

    this.materials.set(key, m);
    return m;
  };

  /**
   * Returns a cached shader material that smoothly blends composite A into composite B
   * using per-vertex `aBlend` weights perturbed by symmetric world-space XZ noise.
   */
  resolveBlend = (
    specA: CompositeSpec,
    specB: CompositeSpec,
    face: Face,
    variantA = 0,
    variantB = 0,
  ): T.MeshStandardMaterial => {
    const keyA = compositeKey(specA, face, false, variantA);
    const keyB = compositeKey(specB, face, false, variantB);
    const cacheKey = `blend|${keyA}|${keyB}`;
    const existing = this.blendMaterials.get(cacheKey);
    if (existing) return existing;

    const matA = this.resolve(specA, face, false, variantA);
    const matB = this.resolve(specB, face, false, variantB);
    if (!matA.map || !matB.map || keyA === keyB) return matA;

    const blendMat = new T.MeshStandardMaterial({
      flatShading: true,
      vertexColors: true,
      color: '#ffffff',
      roughness: ((specA.base.roughness ?? 0.9) + (specB.base.roughness ?? 0.9)) * 0.5,
      map: matA.map,
      ...(matA.normalMap ? { normalMap: matA.normalMap } : {}),
      ...(matA.emissiveMap ? { emissiveMap: matA.emissiveMap, emissive: new T.Color(0xffffff) } : {}),
    });

    const sign = keyA < keyB ? 1.0 : -1.0;
    const hasNormalB = !!matB.normalMap && !!blendMat.normalMap;
    const hasEmissiveB = !!matB.emissiveMap && !!blendMat.emissiveMap;

    blendMat.customProgramCacheKey = () =>
      `inkforge-terrain-blend-${hasNormalB ? 1 : 0}-${hasEmissiveB ? 1 : 0}`;
    blendMat.onBeforeCompile = (shader) => {
      shader.uniforms.uBlendMap = { value: matB.map };
      shader.uniforms.uBlendSign = { value: sign };
      if (hasNormalB) shader.uniforms.uBlendNormalMap = { value: matB.normalMap };
      if (hasEmissiveB) shader.uniforms.uBlendEmissiveMap = { value: matB.emissiveMap };

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute float aBlend;
varying float vInkBlend;
varying vec3 vInkWorld;`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
vInkBlend = aBlend;
vInkWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform sampler2D uBlendMap;
uniform float uBlendSign;
${hasNormalB ? 'uniform sampler2D uBlendNormalMap;' : ''}
${hasEmissiveB ? 'uniform sampler2D uBlendEmissiveMap;' : ''}
varying float vInkBlend;
varying vec3 vInkWorld;
float inkHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float inkValueNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(inkHash21(i), inkHash21(i + vec2(1.0, 0.0)), f.x),
    mix(inkHash21(i + vec2(0.0, 1.0)), inkHash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}`,
        )
        .replace(
          '#include <map_fragment>',
          `float inkBlendT = 0.0;
#ifdef USE_MAP
  float inkNoise = inkValueNoise2D(vInkWorld.xz * 0.28) * 0.55 + inkValueNoise2D(vInkWorld.xz * 0.95) * 0.45;
  float inkPerturb = (inkNoise - 0.5) * 0.42 * uBlendSign * smoothstep(0.0, 0.2, vInkBlend);
  inkBlendT = smoothstep(0.06, 0.94, clamp(vInkBlend + inkPerturb, 0.0, 1.0));
  vec4 sampledDiffuseColor = mix(texture2D(map, vMapUv), texture2D(uBlendMap, vMapUv), inkBlendT);
  diffuseColor *= sampledDiffuseColor;
#endif`,
        );

      if (hasEmissiveB) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <emissivemap_fragment>',
          `#ifdef USE_EMISSIVEMAP
  vec4 emissiveColor = mix(texture2D(emissiveMap, vEmissiveMapUv), texture2D(uBlendEmissiveMap, vEmissiveMapUv), inkBlendT);
  totalEmissiveRadiance *= emissiveColor.rgb;
#endif`,
        );
      }
      if (hasNormalB) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <normal_fragment_maps>',
          `#ifdef USE_NORMALMAP_TANGENTSPACE
  vec3 mapN = mix(texture2D(normalMap, vNormalMapUv).xyz, texture2D(uBlendNormalMap, vNormalMapUv).xyz, inkBlendT) * 2.0 - 1.0;
  mapN.xy *= normalScale;
  normal = normalize(tbn * mapN);
#endif`,
        );
      }
    };

    this.blendMaterials.set(cacheKey, blendMat);
    return blendMat;
  };

  dispose() {
    this.materials.forEach((m) => m.dispose());
    this.blendMaterials.forEach((m) => m.dispose());
    this.textures.forEach((t) => t.dispose());
    this.materials.clear();
    this.blendMaterials.clear();
    this.textures.clear();
    this.sources.clear();
  }
}
