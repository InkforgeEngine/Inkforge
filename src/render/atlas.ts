import * as T from 'three';
import {
  maps,
  rectangle,
  type Library,
  type Region,
  type Face,
  type Surface,
} from '../engine/materials';
export class Atlas {
  private materials = new Map<string, T.MeshStandardMaterial>();
  private images = new Map<string, HTMLImageElement>();
  private textures = new Map<string, T.Texture>();
  constructor(
    private library: Library,
    private log: (s: string) => void,
  ) {}
  private texture(src: string, region: Region, active: boolean, color: boolean) {
    const key = JSON.stringify([region, active, color, src.length, src.slice(-40)]);
    const prev = this.textures.get(key);
    if (prev) return prev;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 1, 1);
    const map = new T.CanvasTexture(canvas);
    if (color) map.colorSpace = T.SRGBColorSpace;
    map.wrapS = map.wrapT = T.RepeatWrapping;
    map.anisotropy = 4;
    this.textures.set(key, map);
    let img = this.images.get(src);
    if (!img) {
      img = new Image();
      img.src = src;
      this.images.set(src, img);
    }
    const crop = () => {
      try {
        const [x, y, w, h] = rectangle(region, img!.width, img!.height, active);
        map.dispose();
        canvas.width = Math.round(w);
        canvas.height = Math.round(h);
        ctx.drawImage(img!, x, y, w, h, 0, 0, canvas.width, canvas.height);
        map.needsUpdate = true;
      } catch (error) {
        this.log(String(error));
      }
    };
    if (img.complete && img.naturalWidth) crop();
    else {
      img.addEventListener('load', crop, { once: true });
      img.onerror = () => this.log('Cannot decode ' + region.texture);
    }
    return map;
  }
  resolve = (surface: Surface, face: Face, active = false, variant = 0): T.MeshStandardMaterial => {
    const f = surface.faces;
    const key = surface.id + '|' + (f[face] ? face : 'all') + '|' + active + '|' + variant;
    const old = this.materials.get(key);
    if (old) return old;
    const r = surface.variants?.[variant - 1] ?? f[face] ?? f.all ?? f.top ?? f.sides ?? f.bottom;
    const m = new T.MeshStandardMaterial({
      flatShading: true,
      vertexColors: true,
      color: surface.tint ?? '#ffffff',
      roughness: surface.roughness ?? 0.9,
    });
    if (r) {
      const channels = maps(r, this.library.images);
      if (channels.color) m.map = this.texture(channels.color, r, active, true);
      else this.log('Missing atlas ' + r.texture);
      if (channels.normal) m.normalMap = this.texture(channels.normal, r, active, false);
      if (channels.emissive) {
        m.emissiveMap = this.texture(channels.emissive, r, active, true);
        m.emissive.set(0xffffff);
      }
      if (channels.height && r.parallax && m.map) {
        const height = this.texture(channels.height, r, active, false);
        const amount = T.MathUtils.clamp(r.parallax, -0.1, 0.1);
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
    }
    this.materials.set(key, m);
    return m;
  };
  dispose() {
    this.materials.forEach((m) => m.dispose());
    this.textures.forEach((t) => t.dispose());
  }
}
