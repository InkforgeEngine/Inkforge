import * as T from 'three';
import type { Zone } from '../engine/world';
import type { ClientSettings } from '../settingManager';
import { key, type Point } from '../engine/terrain';
import { Atlas } from './atlas';
import { chunkMesh, disposeMeshes } from './mesh';
export class Landscape {
  chunks = new Map<string, T.Group>();
  meshMS = 0;
  visible = 0;
  maxChunkRadius = 16;
  water: T.Mesh<T.PlaneGeometry, T.ShaderMaterial>;
  sky: T.Mesh<T.SphereGeometry, T.ShaderMaterial>;
  sun = new T.DirectionalLight(0xffecd0);
  ambient = new T.HemisphereLight(0xfff9f0, 0xb3c3dd);
  constructor(
    private scene: T.Scene,
    private zone: Zone,
    private atlas: Atlas,
  ) {
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, {
      left: -34,
      right: 34,
      top: 34,
      bottom: -34,
      near: 1,
      far: 160,
    });
    this.sun.shadow.normalBias = 0.035;
    this.sun.shadow.bias = -0.00025;
    this.sun.shadow.camera.updateProjectionMatrix();
    scene.add(this.sun, this.sun.target, this.ambient);
    const t = zone.terrain;
    this.sky = new T.Mesh(
      new T.SphereGeometry(900, 32, 16),
      new T.ShaderMaterial({
        side: T.BackSide,
        depthWrite: false,
        uniforms: { sky: { value: new T.Color() }, horizon: { value: new T.Color() } },
        vertexShader: `varying vec3 dir;
    void main(){dir=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader: `varying vec3 dir;uniform vec3 sky,horizon;
    void main(){
      vec3 d=normalize(dir);
      vec3 c=mix(horizon,sky,smoothstep(-.06,.42,d.y));
      float sun=max(0.,dot(d,normalize(vec3(.53,.252,-1.))));
      gl_FragColor=vec4(c+vec3(1.,.73,.39)*(.25*pow(sun,18.)+.88*smoothstep(.9988,.999,sun)),1.);
      #include <colorspace_fragment>
    }`,
      }),
    );
    this.water = new T.Mesh(
      new T.PlaneGeometry(t.width, t.depth).rotateX(-Math.PI / 2),
      new T.ShaderMaterial({
        uniforms: {
          time: { value: 0 },
          base: { value: new T.Color() },
          fog: { value: new T.Color() },
          distanceMax: { value: 100 },
        },
        transparent: true,
        depthWrite: false,
        side: T.DoubleSide,
        vertexShader: `varying vec3 world;
    void main(){world=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(world,1.);}`,
        fragmentShader: `varying vec3 world;uniform float time,distanceMax;uniform vec3 base,fog;
    void main(){
      vec2 p=world.xz;
      vec3 v=normalize(cameraPosition-world);
      float depth=length(world-cameraPosition);
      float wave=sin(p.y*6.+time+sin(p.x*1.6+p.y*.5+time*.32))+sin(p.y*10.-time*1.2+sin(p.x*2.4));
      float glitter=smoothstep(1.7,1.95,wave)*smoothstep(.0,.65,sin(p.x*3.-time))*max(0.,1.-depth*.015);
      vec3 water=mix(base,vec3(.35,.84,.89),pow(1.-abs(v.y),3.))+wave*.015+glitter*.42;
      gl_FragColor=vec4(mix(water,fog,smoothstep(distanceMax*.24,distanceMax,depth)),.87);
      #include <colorspace_fragment>
    }`,
      }),
    );
    this.water.position.set(t.width / 2, 0, t.depth / 2);
    scene.add(this.water, this.sky);
    scene.fog = new T.Fog(0xffffff, 10, 120);
  }
  applySettings(graphics: ClientSettings['graphics']) {
    this.maxChunkRadius = graphics.maxChunkRadius;
    this.sun.castShadow = graphics.shadows;
    if (
      this.sun.shadow.mapSize.x !== graphics.shadowMapSize ||
      this.sun.shadow.mapSize.y !== graphics.shadowMapSize
    ) {
      this.sun.shadow.dispose();
      this.sun.shadow.map = null;
      this.sun.shadow.mapSize.set(graphics.shadowMapSize, graphics.shadowMapSize);
      this.sun.shadow.camera.updateProjectionMatrix();
    }
  }
  frame(camera: T.Camera, target: Point, time: number) {
    const e = this.zone.environment;
    const fog = this.scene.fog as T.Fog;
    fog.color.set(e.fog);
    fog.near = e.distance * 0.24;
    fog.far = e.distance;
    this.ambient.intensity = e.ambient;
    this.sun.intensity = e.sun;
    this.sun.target.position.copy(target);
    this.sun.position.copy(target).add(new T.Vector3(-36, 55, 23));
    this.water.visible = this.sky.visible = !this.zone.terrain.grid.empty;
    if (this.zone.terrain.grid.empty) {
      this.scene.background = new T.Color(e.sky);
      return;
    }
    this.water.position.y = e.water;
    const u = this.water.material.uniforms;
    u.time.value = time;
    u.base.value.set(e.waterColor);
    u.fog.value.set(e.fog);
    u.distanceMax.value = e.distance;
    this.sky.position.copy(camera.position);
    this.sky.material.uniforms.sky.value.set(e.sky);
    this.sky.material.uniforms.horizon.value.set(e.fog);
    const t = this.zone.terrain,
      { chunk, cell, width, depth } = t.grid;
    const size = chunk * cell;
    const x = Math.floor(camera.position.x / size),
      z = Math.floor(camera.position.z / size);
    const radius = Math.min(this.maxChunkRadius, Math.ceil(e.distance / size));
    for (const [k, group] of this.chunks) {
      const [i, j] = group.userData.coord;
      if (Math.max(Math.abs(i - x), Math.abs(j - z)) > radius || t.dirty.has(k)) {
        disposeMeshes(group);
        this.chunks.delete(k);
      }
    }
    t.dirty.clear();
    const start = performance.now();
    let added = 0;
    outer: for (let ring = 0; ring <= radius; ring++)
      for (let j = Math.max(0, z - ring); j <= z + ring && j * chunk < depth; j++)
        for (let i = Math.max(0, x - ring); i <= x + ring && i * chunk < width; i++) {
          if (Math.max(Math.abs(i - x), Math.abs(j - z)) !== ring || this.chunks.has(key(i, j)))
            continue;
          const group = chunkMesh(
            t,
            i,
            j,
            this.zone.library,
            this.atlas.resolve,
            this.atlas.resolveBlend,
          );
          group.userData.coord = [i, j];
          this.scene.add(group);
          this.chunks.set(key(i, j), group);
          if (++added >= 3 || performance.now() - start > 8) break outer;
        }
    if (added) this.meshMS = performance.now() - start;
  }
  dispose() {
    for (const group of this.chunks.values()) disposeMeshes(group);
    this.sun.shadow.dispose();
    this.scene.remove(this.sun, this.sun.target, this.ambient, this.sky, this.water);
    this.sky.geometry.dispose();
    this.sky.material.dispose();
    this.water.geometry.dispose();
    this.water.material.dispose();
  }
}
