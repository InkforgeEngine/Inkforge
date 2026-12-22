import {
  BackSide,
  Data3DTexture,
  FrontSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  RedFormat,
  RepeatWrapping,
} from 'three';
import type { Dungeon } from '../engine/dungeon';

export type DungeonViewMode = 'interior' | 'skinned';

// One mipmapped volume shared by all rock faces. Sampling in the authored coordinate
// system keeps grain fixed through triangulation changes, including sloping ceilings.
let noise: Data3DTexture | undefined;
function rockNoise() {
  if (noise) return noise;
  const size = 64,
    bytes = new Uint8Array(size ** 3);
  let n = 398721;
  for (let i = 0; i < bytes.length; i++) {
    n ^= n << 13;
    n ^= n >>> 17;
    n ^= n << 5;
    bytes[i] = n & 255;
  }
  const t = new Data3DTexture(bytes, size, size, size);
  t.format = RedFormat;
  t.wrapS = t.wrapT = t.wrapR = RepeatWrapping;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  noise = t;
  return t;
}

export function stone(d: Dungeon, mode: DungeonViewMode = 'interior') {
  const exterior = mode === 'skinned';
  const mat = new MeshStandardMaterial({
    vertexColors: !exterior,
    color: exterior ? 0x9b8f80 : 0xffffff,
    roughness: exterior ? 0.94 : 0.9,
    side: exterior ? BackSide : FrontSide,
  });
  mat.customProgramCacheKey = () => (exterior ? 'inkforge-rock-exterior-1' : 'inkforge-rock-2');
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      rockField: { value: rockNoise() },
      rockScale: { value: d.finish?.scale ?? 1 },
      rockStrength: { value: d.finish?.variation ?? 0.85 },
      rockVeins: { value: d.finish?.veins ?? 0.32 },
      rockSeed: { value: (d.settings.seed % 4093) / 4093 },
    });
    shader.vertexShader =
      'varying vec3 vRock;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n vRock=position;',
      );
    const colorBlock = exterior
      ? `
 #include <color_fragment>
 vec3 rp=vRock*rockScale+rockSeed*vec3(83.,37.,147.);
 vec3 facet=-normalize(cross(dFdx(vRock),dFdy(vRock)));
 float top=smoothstep(.35,.85,facet.y);
 float broad=mineral(rp*.31);
 vec3 folded=rp+vec3(.45,-.27,.23)*broad;
 float block=mineral(folded*vec3(.92,1.32,.83));
 float chips=mineral(folded*3.1+block*.22);
 float grit=mineral(rp*16.7);
 float dust=mineral(rp*72.);
 float relief=.54*block+.26*chips+.07*grit+.018*dust;
 float ridge=mineral(folded*vec3(.36,.58,.39)+11.)+.19*block+.045*chips;
 float vein=(1.-smoothstep(.003,.018+fwidth(ridge),abs(ridge)))*smoothstep(.0,.27,broad);
 float planes=.16*smoothstep(.07,.1,relief)-.12*smoothstep(.09,.12,-relief);
 vec3 hue=mix(vec3(.56,.54,.52),vec3(.78,.68,.56),smoothstep(-.3,.35,broad+.3*block));
 hue=mix(hue,vec3(.66,.60,.46),top*.72);
 float grain=.82+.82*relief+.48*broad+planes+.2*grit+.14*dust;
 float fault=abs(mineral(folded*.65+9.3)+.14*block+.028*chips);
 float edge=(1.-smoothstep(.002,.01+fwidth(fault),fault))*smoothstep(.045,.19,abs(block));
 grain*=1.-edge*.28;
 vec3 stoneColor=hue*clamp(grain,.34,1.38)+vec3(.42,.38,.31)*vein*rockVeins*.6;
 diffuseColor.rgb*=mix(vec3(1.),stoneColor,rockStrength);
 `
      : `
 #include <color_fragment>
 vec3 rp=vRock*rockScale+rockSeed*vec3(83.,37.,147.);
 vec3 facet=normalize(cross(dFdx(vRock),dFdy(vRock)));
 float path=smoothstep(.55,.92,facet.y);
 float broad=mineral(rp*.31);
 vec3 folded=rp+vec3(.45,-.27,.23)*broad;
 float block=mineral(folded*vec3(.92,1.32,.83));
 float chips=mineral(folded*3.1+block*.22);
 float grit=mineral(rp*16.7);
 float dust=mineral(rp*72.);
 float relief=.54*block+.26*chips+.07*grit+.018*dust;
 float ridge=mineral(folded*vec3(.36,.58,.39)+11.)+.19*block+.045*chips;
 float vein=(1.-smoothstep(.003,.016+fwidth(ridge),abs(ridge)))*smoothstep(.0,.27,broad);
 float planes=.15*smoothstep(.07,.1,relief)-.11*smoothstep(.09,.12,-relief);
 vec3 hue=mix(vec3(.63,.78,1.),vec3(.99,1.10,1.08),smoothstep(-.32,.32,broad+.35*block));
 hue=mix(hue,vec3(1.32,1.27,1.16),path*.81);
 float grain=.86+.78*relief+.52*broad+planes+.18*grit+.13*dust;
 float fault=abs(mineral(folded*.65+9.3)+.14*block+.028*chips);
 float edge=(1.-smoothstep(.002,.009+fwidth(fault),fault))*smoothstep(.045,.19,abs(block));
 grain*=1.-edge*.25*(1.-path*.75);
 vec3 stoneColor=hue*clamp(grain,.32,1.45)+vec3(.49,.67,.73)*vein*rockVeins;
 diffuseColor.rgb*=mix(vec3(1.),stoneColor,rockStrength);
 `;
    shader.fragmentShader =
      `
 varying vec3 vRock;
 uniform highp sampler3D rockField;
 uniform float rockScale,rockStrength,rockVeins,rockSeed;
 float mineral(vec3 p){return texture(rockField,p/64.0).r-.5;}
 ` +
      shader.fragmentShader
        .replace('#include <color_fragment>', colorBlock)
        .replace(
          '#include <normal_fragment_maps>',
          `
 #include <normal_fragment_maps>
 vec3 sx=dFdx(-vViewPosition),sy=dFdy(-vViewPosition);
 vec3 rx=cross(sy,normal),ry=cross(normal,sx);
 float det=dot(sx,rx);
 float disp=(relief*.13+grit*.003+rockVeins*vein*.008)/rockScale;
 vec3 gradient=sign(det)*(dFdx(disp)*rx+dFdy(disp)*ry);
 normal=normalize(max(abs(det),1e-10)*normal-rockStrength*gradient);
 `,
        );
  };
  return mat;
}
