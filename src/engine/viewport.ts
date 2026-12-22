import { surfaces } from './surfaces';
import { step as networkStep } from '../../Server/packages/shared/protocol';
import * as T from 'three';
import { Atlas } from '../render/atlas';
import { Visuals, type Provider } from '../render/entities';
import { Landscape } from '../render/landscape';

import { disposeMeshes } from '../render/mesh';
import { clamp, type Point } from './terrain';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { entity, matrix, transform } from './scene';
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from '../settingManager';
import type { Session } from './session';
import type { Zone } from './world';

const rig = (distance: number, pitch: number) => ({ distance, pitch, yaw: 0, focus: new T.Vector3() });
export class EngineViewport {
  readonly scene = new T.Scene();
  readonly camera = new T.PerspectiveCamera(51, 1, 0.12, 1400);
  private renderer: T.WebGLRenderer;
  private resizeObserver: ResizeObserver;
  private frame = 0;
  private previous = performance.now();
  private held?: { x: number; y: number };
  private stopped = false;
  private abort = new AbortController();
  private keys = new Set<string>();
  private runtime = rig(16, 0.116);
  private editor = rig(29, 0.74);
  private zone?: Zone;
  private landscape!: Landscape;
  private atlas!: Atlas;
  itemModel(id: string) {
    return this.visuals.prototype(entity(id, {}, id)).clone();
  }
  private visuals!: Visuals;
  private ray = new T.Raycaster();
  private pointer?: Point;
  private drag?: { button: number; x: number; y: number };
  private rmb?: { x: number; y: number; moved: boolean };
  private circle = new T.Line(
    new T.BufferGeometry(),
    new T.LineBasicMaterial({ color: 0xffdc78, depthTest: false, transparent: true }),
  );
  private targetRing = new T.Line(
    new T.BufferGeometry(),
    new T.LineBasicMaterial({ color: 0xef4444, depthTest: false, transparent: true, opacity: 0.92 }),
  );
  private targetOutline = new T.Group();
  private targetOutlineMat = new T.MeshBasicMaterial({
    color: 0xef4444,
    side: T.BackSide,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
  });
  private targetOutlineKey = '';
  private ghost = new T.Group();
  private ghostMat = new T.MeshBasicMaterial({
    color: 0xffda89,
    transparent: true,
    opacity: 0.53,
    depthWrite: false,
  });
  private ghostSource?: Session['placement'];
  private replicas = new Map<number, T.Group>();
  private lantern = new T.PointLight(0xffbd78, 13, 6.8, 1.85);
  private avatar: T.Group;
  private lastStats = performance.now();
  private frames = 0;
  private time = 0;
  private controls: TransformControls;
  private pivot = new T.Object3D();
  private controlled?: T.Matrix4;
  private lastMode = '';
  private terrain?: Zone['terrain'];
  private assets?: Zone['assets'];
  private library?: Zone['library'];
  private editZone?: Zone;
  private lastPlayer = new T.Vector3();
  private report: (s: string) => void;
  private settings: ClientSettings = structuredClone(DEFAULT_CLIENT_SETTINGS);
  constructor(
    private canvas: HTMLCanvasElement,
    private session: Session,
    private presentation: { avatar: T.Group; providers: Map<string, Provider>; dispose: () => void },
    initialSettings?: ClientSettings,
  ) {
    if (initialSettings) this.settings = initialSettings;
    this.avatar = presentation.avatar;
    this.scene.add(this.lantern);
    this.renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: false });
    this.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio || 1, this.settings.graphics.pixelRatioCap),
    );
    this.renderer.shadowMap.enabled = this.settings.graphics.shadows;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.circle.renderOrder = 5;
    this.circle.frustumCulled = false;
    this.targetRing.renderOrder = 6;
    this.targetRing.frustumCulled = false;
    this.targetRing.visible = false;
    this.targetOutline.renderOrder = 4;
    this.targetOutline.matrixAutoUpdate = false;
    this.targetOutline.visible = false;
    this.scene.add(this.avatar, this.circle, this.targetRing, this.targetOutline, this.ghost);
    this.report = session.log;
    this.controls = new TransformControls(this.camera, canvas);
    this.controls.enabled = false;
    this.controls.setSize(0.72);
    this.scene.add(this.controls.getHelper(), this.pivot);
    this.controls.addEventListener('mouseUp', () => {
      const s = this.session,
        e = s.current;
      if (!e || s.mode !== 'editor' || this.controlled !== s.scene.world.get(e.id)) return;
      this.pivot.updateMatrix();
      const m = this.pivot.matrix.clone();
      if (e.parent) m.premultiply(s.scene.world.get(e.parent)!.clone().invert());
      try {
        s.edit({ transform: transform(m) });
      } catch (err) {
        s.error(err);
        this.controlled = undefined;
      }
    });
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    const opts = { signal: this.abort.signal };
    canvas.addEventListener('contextmenu', (e) => e.preventDefault(), opts);
    canvas.addEventListener('pointerdown', this.down, opts);
    canvas.addEventListener('pointermove', this.move, opts);
    canvas.addEventListener('pointerup', this.up, opts);
    canvas.addEventListener('pointercancel', this.up, opts);
    canvas.addEventListener(
      'pointerleave',
      () => {
        if (!this.drag) this.pointer = undefined;
      },
      opts,
    );
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey && session.sim) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        const c = this.rig;
        const camera = session.sim?.zone.camera;
        c.distance = clamp(
          c.distance * Math.exp(e.deltaY * 0.001 * this.settings.controls.zoomSensitivity),
          camera?.min ?? 3,
          session.sim ? (camera?.max ?? 39) : Math.max(60, session.active.environment.distance * 0.84),
        );
      },
      { ...opts, passive: false },
    );
    window.addEventListener('keydown', this.key, opts);
    window.addEventListener('keyup', (e) => this.keys.delete(e.code), opts);
    window.addEventListener(
      'blur',
      () => {
        this.keys.clear();
        this.up();
      },
      opts,
    );
    this.session.projectWorld = (x, y, z) => this.projectWorld({ x, y, z });
    this.render();
  }
  applySettings(next: ClientSettings) {
    this.settings = next;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, next.graphics.pixelRatioCap));
    this.renderer.shadowMap.enabled = next.graphics.shadows;
    this.landscape?.applySettings(next.graphics);
    this.resize();
  }
  get rig() {
    return this.session.sim ? this.runtime : this.editor;
  }
  private resize() {
    const w = Math.max(1, this.canvas.clientWidth),
      h = Math.max(1, this.canvas.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }
  get element() {
    return this.canvas;
  }
  pickTerrain(clientX: number, clientY: number) {
    return this.hit({ clientX, clientY });
  }
  pickEntity(clientX: number, clientY: number) {
    this.hit({ clientX, clientY });
    return this.visuals.pick(this.ray);
  }
  drawMarkers?: () => void;
  private runtimeFrameListeners = new Set<() => void>();
  addRuntimeFrame(fn: () => void): () => void {
    this.runtimeFrameListeners.add(fn);
    return () => this.runtimeFrameListeners.delete(fn);
  }
  entityTopPosition(id: string): Point | undefined {
    const s = this.session;
    const node = s.graph.nodes.get(id);
    if (!node) return undefined;
    const box = this.visuals?.boundsFor(id);
    if (box) {
      const center = box.getCenter(new T.Vector3());
      return { x: center.x, y: box.max.y + 0.35, z: center.z };
    }
    const pos = s.graph.position(id);
    return { x: pos.x, y: pos.y + 1.85, z: pos.z };
  }
  projectWorld(p: Point): { x: number; y: number; visible: boolean } {
    this.camera.updateMatrixWorld();
    const v = new T.Vector3(p.x, p.y, p.z).project(this.camera);
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    return {
      x: (v.x * 0.5 + 0.5) * w,
      y: (-v.y * 0.5 + 0.5) * h,
      visible: v.z >= -1 && v.z <= 1,
    };
  }
  focusPoint = (point: Point, distance = 12) => {
    if (this.session.mode !== 'editor') return;
    this.editor.focus.copy(point);
    // Very large groups can span farther than the zone fog permits.
    this.editor.distance = Math.min(
      distance,
      Math.max(5, this.session.zone.environment.distance * 0.65),
    );
  };
  focus = () => {
    const s = this.session;
    if (!s.sim && s.current) {
      // Include child geometry even when the selected parent is an empty grouping node.
      const bounds = new T.Box3();
      for (const node of s.scene.branch(s.selected)) {
        const matrix = s.scene.world.get(node.id)!;
        const box = new T.Box3().setFromObject(this.visuals.prototype(node));
        if (box.isEmpty()) bounds.expandByPoint(new T.Vector3().setFromMatrixPosition(matrix));
        else bounds.union(box.applyMatrix4(matrix));
      }
      const { center, radius } = bounds.getBoundingSphere(new T.Sphere());
      const halfFov = T.MathUtils.degToRad(this.camera.fov / 2);
      this.focusPoint(center, Math.max(5, (1.3 * radius) / Math.sin(halfFov)));
    }
  };
  releaseInput() {
    this.keys.clear();
    this.up();
    if (this.session.sim) this.session.sim.goal = undefined;
  }
  private key = (e: KeyboardEvent) => {
    if (document.querySelector('dialog[open]')) return;
    if (
      (e.target as HTMLElement).closest('input,select,textarea,[contenteditable=true]') ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey
    )
      return;
    const s = this.session;
    this.keys.add(e.code);
    if (e.repeat) return;
    if (e.code === 'KeyF') this.focus();
    if (e.code === 'Tab' && s.sim) {
      e.preventDefault();
      const sim = s.sim;
      const p = sim.player;
      const candidates = sim.scene.spatial
        .near(p.x, p.z, 36)
        .filter((id) => {
          if (!sim.scene.enabled.has(id)) return false;
          const n = sim.scene.nodes.get(id);
          return Boolean(n && (n.npc || n.faction));
        })
        .sort((a, b) => {
          const pa = sim.scene.position(a);
          const pb = sim.scene.position(b);
          return Math.hypot(pa.x - p.x, pa.z - p.z) - Math.hypot(pb.x - p.x, pb.z - p.z);
        });
      if (candidates.length) {
        const idx = candidates.indexOf(s.targetId);
        s.setTarget(candidates[(idx + 1) % candidates.length]);
      } else {
        s.setTarget('');
      }
      return;
    }
    if (e.code === 'Escape' && s.mode === 'editor') {
      if (s.placement) {
        s.placement = undefined;
        s.notify();
      } else if (s.shelf !== 'Scene') {
        s.shelf = 'Scene';
        s.notify();
      } else if (s.selected) {
        s.select('');
      }
    }
    if (
      e.code === 'Delete' &&
      s.mode === 'editor' &&
      s.shelf === 'Scene' &&
      s.current &&
      s.access.can('editor.entities')
    ) {
      if (!s.scene.children.get(s.selected)?.size || confirm('Delete this hierarchy?')) {
        try {
          s.remove();
        } catch (err) {
          s.error(err);
        }
      }
    }
    if (e.code === 'KeyR' && s.placement) {
      s.rotation = (s.rotation + 15) % 360;
      s.notify();
    }
  };
  private hit(e: Pick<PointerEvent, 'clientX' | 'clientY'>) {
    const b = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(
      new T.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, 1 - ((e.clientY - b.top) / b.height) * 2),
      this.camera,
    );
    const { origin, direction } = this.ray.ray;
    this.pointer = this.session.active.terrain.raycast(origin, direction);
    const cullBackfaces = !this.session.sim && this.session.dungeonView === 'interior';
    const hit = surfaces(this.session.graph).hit(
      origin,
      direction,
      this.pointer ? origin.distanceTo(this.pointer) : Infinity,
      -2,
      cullBackfaces,
    );
    if (hit) this.pointer = { x: hit.x, y: hit.y, z: hit.z };
    return this.pointer;
  }
  private down = (e: PointerEvent) => {
    if (this.controls.dragging) return;
    this.canvas.focus();
    this.canvas.setPointerCapture(e.pointerId);
    const button = e.shiftKey ? 1 : e.button;
    this.drag = { button, x: e.clientX, y: e.clientY };
    if (button === 2) {
      this.rmb = { x: e.clientX, y: e.clientY, moved: false };
      return;
    }
    if (button !== 0) return;
    const s = this.session,
      p = this.hit(e);
    if (s.sim) {
      s.aimPoint = p;
      const pickedId = this.visuals.pick(this.ray, true);
      const pickedEntity = pickedId ? s.sim.scene.nodes.get(pickedId) : undefined;
      if (pickedEntity && (pickedEntity.npc || pickedEntity.faction)) {
        s.setTarget(pickedId!);
      }
      if (s.selectedWeapon) {
        s.triggerWeaponAction('primary');
        this.drag = undefined;
        return;
      }
      if (pickedId) {
        const entityActions = s.sim.nearbyInteractions().filter((o) => o.entityId === pickedId);
        if (entityActions.length > 1) {
          s.dispatchEvent(new CustomEvent('focusInteraction', { detail: pickedId }));
        } else if (entityActions.length === 1) {
          s.sim.interact(pickedId, entityActions[0].actionId);
        } else if (!pickedEntity?.npc && !pickedEntity?.faction) {
          s.sim.interact(pickedId);
        }
        this.drag = undefined;
      } else {
        s.sim.goal = p;
        this.held = { x: e.clientX, y: e.clientY };
      }
    } else if (s.shelf === 'Terrain' && s.access.can('editor.terrain')) {
      if (p) s.paint(p);
    } else if (s.placement) {
      if (p) s.place(p);
    } else s.select(this.visuals.pick(this.ray) ?? '');
  };
  private up = () => {
    const quickRmb = this.rmb && !this.rmb.moved;
    this.rmb = undefined;
    this.held = undefined;
    this.drag = undefined;
    if (quickRmb && this.session.sim && this.session.selectedWeapon) {
      this.session.triggerWeaponAction('secondary');
    }
    this.session.finish();
  };
  private move = (e: PointerEvent) => {
    const s = this.session,
      c = this.rig,
      d = this.drag;
    if (this.rmb && Math.hypot(e.clientX - this.rmb.x, e.clientY - this.rmb.y) > 5) {
      this.rmb.moved = true;
    }
    if (!d) {
      const hit = this.hit(e);
      if (s.sim) s.aimPoint = hit;
      return;
    }
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y;
    d.x = e.clientX;
    d.y = e.clientY;
    if (d.button === 2) {
      const s = this.settings.controls.orbitSensitivity;
      const flip = this.settings.controls.invertY ? -1 : 1;
      c.yaw -= dx * 0.006 * s;
      c.pitch = clamp(
        c.pitch - dy * 0.005 * s * flip,
        this.session.sim ? 0.11 : -1.48,
        this.session.sim ? 1.53 : 1.48,
      );
    } else if (d.button === 1 && !s.sim)
      this.panScreen(-dx, dy, c.distance / this.canvas.clientHeight);
    else if (d.button === 0) {
      const p = this.hit(e);
      if (s.sim) {
        s.sim.goal = p;
        this.held = { x: e.clientX, y: e.clientY };
      } else if (s.stroke && p) s.paint(p);
    }
  };
  private pan(x: number, z: number, k: number) {
    const c = this.rig,
      cos = Math.cos(c.yaw),
      sin = Math.sin(c.yaw);
    const dx = (cos * x + sin * z) * k,
      dz = (cos * z - sin * x) * k;
    if (this.session.sim) {
      const sim = this.session.sim;
      sim.goal = { x: sim.player.x + dx, y: 0, z: sim.player.z + dz };
    } else {
      const t = this.session.zone.terrain;
      c.focus.x = clamp(c.focus.x + dx, 0, t.width);
      c.focus.z = clamp(c.focus.z + dz, 0, t.depth);
      c.focus.y = t.sample(c.focus.x, c.focus.z)?.y ?? c.focus.y;
    }
  }
  private fly(rightInput: number, forwardInput: number, k: number) {
    const c = this.rig,
      t = this.session.zone.terrain,
      cosP = Math.cos(c.pitch),
      sinP = Math.sin(c.pitch),
      cosY = Math.cos(c.yaw),
      sinY = Math.sin(c.yaw);
    const fx = -sinY * cosP,
      fy = -sinP,
      fz = -cosY * cosP;
    const rx = cosY,
      rz = -sinY;
    c.focus.x = clamp(c.focus.x + (rx * rightInput + fx * forwardInput) * k, 0, t.width);
    c.focus.y = clamp(c.focus.y + fy * forwardInput * k, -256, 512);
    c.focus.z = clamp(c.focus.z + (rz * rightInput + fz * forwardInput) * k, 0, t.depth);
  }
  private panScreen(rightInput: number, upInput: number, k: number) {
    const c = this.rig,
      t = this.session.zone.terrain,
      cosP = Math.cos(c.pitch),
      sinP = Math.sin(c.pitch),
      cosY = Math.cos(c.yaw),
      sinY = Math.sin(c.yaw);
    const rx = cosY,
      rz = -sinY;
    const ux = -sinY * sinP,
      uy = cosP,
      uz = -cosY * sinP;
    c.focus.x = clamp(c.focus.x + (rx * rightInput + ux * upInput) * k, 0, t.width);
    c.focus.y = clamp(c.focus.y + uy * upInput * k, -256, 512);
    c.focus.z = clamp(c.focus.z + (rz * rightInput + uz * upInput) * k, 0, t.depth);
  }
  private cameraFrame(dt: number) {
    const s = this.session,
      c = this.rig;
    const x = Number(this.keys.has('KeyD')) - Number(this.keys.has('KeyA')),
      z = Number(this.keys.has('KeyS')) - Number(this.keys.has('KeyW'));
    if (s.sim && this.held) s.sim.goal = this.hit({ clientX: this.held.x, clientY: this.held.y });
    if (x || z) {
      if (s.sim)
        this.pan(
          x,
          z,
          s.remote ? s.sim.speed * networkStep : Math.max(0.12, s.sim.speed * dt),
        );
      else this.fly(x, -z, dt * c.distance * 0.74);
    }
    if (s.sim) {
      const sim = s.sim;
      s.remote?.update(dt);
      sim.update(dt);
      if (sim.transfer) {
        const dest = sim.transfer;
        sim.transfer = undefined;
        void s.transition(dest);
      }
      const p = sim.player;
      if (this.lastPlayer.distanceToSquared(p as T.Vector3) > 0.00001) {
        this.avatar.rotation.y = Math.atan2(this.lastPlayer.x - p.x, this.lastPlayer.z - p.z);
        s.playerYaw = this.avatar.rotation.y;
      }
      this.lastPlayer.copy(p);
      if (s.remote && Math.hypot(this.avatar.position.x - p.x, this.avatar.position.z - p.z) < 2)
        this.avatar.position.lerp(p, 1 - Math.exp(-dt * 36));
      else this.avatar.position.copy(p);
      c.focus.lerp(
        new T.Vector3(p.x, p.y + (s.active.terrain.grid.empty ? 1.4 : 2.45), p.z),
        1 - Math.exp(-dt * 14),
      );
    }
    const players = s.remote?.others;
    for (const [id, avatar] of this.replicas)
      if (!players?.has(id)) {
        this.scene.remove(avatar);
        this.replicas.delete(id);
      }
    if (players)
      for (const [id, p] of players) {
        let avatar = this.replicas.get(id);
        if (!avatar) {
          avatar = this.avatar.clone();
          avatar.position.copy(p);
          this.replicas.set(id, avatar);
          this.scene.add(avatar);
        }
        avatar.position.lerp(
          p,
          Math.hypot(avatar.position.x - p.x, avatar.position.z - p.z) > 5 ? 1 : 1 - Math.exp(-dt * 18),
        );
        avatar.rotation.y = p.yaw;
      }
    const h = Math.cos(c.pitch) * c.distance;
    this.camera.position
      .set(Math.sin(c.yaw) * h, Math.sin(c.pitch) * c.distance, Math.cos(c.yaw) * h)
      .add(c.focus);
    const ground = s.active.terrain.sample(this.camera.position.x, this.camera.position.z);
    if (ground)
      this.camera.position.y = Math.max(ground.y + (s.sim ? 0.8 : 0.35), this.camera.position.y);
    if (s.sim) {
      const delta = this.camera.position.clone().sub(c.focus);
      const hit = surfaces(s.graph).hit(c.focus, delta, delta.length());
      if (hit) this.camera.position.copy(hit).addScaledVector(delta.normalize(), -0.18);
    }
    this.lantern.visible = !!s.sim && s.active.dimension === 'dungeon';
    this.lantern.intensity = s.active.environment.lantern ?? 13;
    this.lantern.position.copy(c.focus).add(new T.Vector3(0.85, 0.45, 0.45));
    this.camera.lookAt(c.focus);
    this.camera.updateMatrixWorld();
  }
  private overlays() {
    const s = this.session,
      t = s.zone.terrain;
    const selection =
      !s.sim && !s.placement && s.current && s.shelf === 'Scene' && s.access.can('editor.entities')
        ? s.scene.world.get(s.selected)
        : undefined;
    if (selection !== this.controlled) {
      this.controlled = selection;
      this.controls.enabled = !!selection;
      if (selection) {
        selection.decompose(this.pivot.position, this.pivot.quaternion, this.pivot.scale);
        this.controls.attach(this.pivot);
      } else this.controls.detach();
    }
    if (selection) {
      this.controls.setMode(s.gizmo);
      this.controls.setTranslationSnap(s.snap ? 1 : null);
      this.controls.setRotationSnap(s.snap ? Math.PI / 12 : null);
    }
    const brush = s.shelf === 'Terrain',
      placing = !!s.placement;
    const p = brush || placing ? this.pointer : s.current ? s.scene.position(s.selected) : undefined;
    this.ghost.visible = !!p && placing && !s.sim;
    this.circle.visible = !!p && !s.sim;
    if (s.sim) {
      const target = s.targetId ? s.graph.nodes.get(s.targetId) : undefined;
      if (s.targetId && !target) {
        s.setTarget('');
      }
      if (!target || !s.graph.enabled.has(target.id)) {
        this.targetRing.visible = false;
        this.targetOutline.visible = false;
        if (this.targetOutlineKey) {
          this.targetOutline.clear();
          this.targetOutlineKey = '';
        }
        return;
      }
      const hostile = s.sim.isFactionHostile('player', target.faction);
      const hex = hostile ? 0xef4444 : 0xf5c86b;
      (this.targetRing.material as T.LineBasicMaterial).color.setHex(hex);
      const pos = s.graph.position(target.id);
      const pulse = 1 + 0.045 * Math.sin(this.time * 4.5);
      const radius =
        Math.max(0.75, (target.collider ?? 0.65) * 1.35, target.transform.scale * 0.85) * pulse;
      const ringPts: T.Vector3[] = [];
      for (let i = 0; i <= 64; i++) {
        const a = (i * Math.PI) / 32;
        const x = pos.x + Math.cos(a) * radius;
        const z = pos.z + Math.sin(a) * radius;
        ringPts.push(new T.Vector3(x, (s.active.terrain.sample(x, z)?.y ?? pos.y) + 0.06, z));
      }
      this.targetRing.geometry.setFromPoints(ringPts);
      this.targetRing.visible = true;

      const obj = this.visuals.objectFor(target.id);
      if (obj) {
        const key = `${target.id}:${obj.userData.signature ?? ''}`;
        if (this.targetOutlineKey !== key) {
          this.targetOutline.clear();
          this.targetOutlineKey = key;
          obj.traverse((child) => {
            if (!(child instanceof T.Mesh)) return;
            const geo = child.geometry;
            if (!geo.boundingBox) geo.computeBoundingBox();
            const c = geo.boundingBox ? geo.boundingBox.getCenter(new T.Vector3()) : new T.Vector3();
            const m = new T.Mesh(geo, this.targetOutlineMat);
            m.renderOrder = 4;
            const sLocal = 1.07;
            m.position.copy(child.position).add(c.clone().multiplyScalar(1 - sLocal));
            m.quaternion.copy(child.quaternion);
            m.scale.copy(child.scale).multiplyScalar(sLocal);
            this.targetOutline.add(m);
          });
        }
        this.targetOutlineMat.color.setHex(hex);
        this.targetOutline.matrix.copy(obj.matrix);
        this.targetOutline.matrixWorldNeedsUpdate = true;
        this.targetOutline.visible = true;
      } else {
        this.targetOutline.visible = false;
      }
      return;
    }
    this.targetRing.visible = false;
    this.targetOutline.visible = false;
    if (this.targetOutlineKey) {
      this.targetOutline.clear();
      this.targetOutlineKey = '';
    }
    if (!p) return;
    if (placing) {
      const at = s.at(p);
      if (this.ghostSource !== s.placement) {
        this.ghost.clear();
        this.ghostSource = s.placement;
        const groups = new Map<string, T.Group>();
        for (const e of s.placement!.prefab.nodes) {
          const g = this.visuals.prototype(e).clone();
          g.traverse((o) => {
            if (o instanceof T.Mesh) o.material = this.ghostMat;
            if (o instanceof T.Light) o.visible = false;
          });
          if (groups.size) {
            g.matrixAutoUpdate = false;
            g.matrix.copy(matrix(e.transform));
          }
          (groups.get(e.parent ?? '') ?? this.ghost).add(g);
          groups.set(e.id, g);
        }
      }
      this.ghost.position.copy(at);
      this.ghost.rotation.y = (at.yaw * Math.PI) / 180;
      this.ghost.scale.setScalar(at.scale);
    }
    const r = brush
      ? s.brush.radius
      : placing
        ? s.scale
        : Math.max(0.7, s.current?.transform.scale ?? 1);
    const points = [];
    for (let i = 0; i <= 96; i++) {
      const a = (i * Math.PI) / 48,
        x = p.x + Math.cos(a) * r,
        z = p.z + Math.sin(a) * r;
      points.push(new T.Vector3(x, (t.sample(x, z)?.y ?? p.y) + 0.055, z));
    }
    this.circle.geometry.setFromPoints(points);
  }
  private release() {
    this.visuals?.dispose();
    this.landscape?.dispose();
    this.atlas?.dispose();
    this.ghostSource = undefined;
  }
  private render = () => {
    if (this.stopped) return;
    const now = performance.now(),
      dt = Math.min(0.1, (now - this.previous) / 1000);
    this.previous = now;
    const s = this.session,
      a = s.active;
    if (this.lastMode !== s.mode || this.zone !== a) {
      this.held = undefined;
      this.drag = undefined;
      this.pointer = undefined;
      this.keys.clear();
      this.lastMode = s.mode;
      if (s.sim || this.editZone !== a) this.rig.focus.copy(s.sim?.player ?? a.spawns.start);
      if (s.sim) {
        const c = a.camera ?? { distance: 16, pitch: 22, yaw: 0, min: 3, max: 39 };
        this.rig.yaw = T.MathUtils.degToRad(c.yaw);
        this.rig.pitch = T.MathUtils.degToRad(c.pitch);
        this.rig.distance = clamp(c.distance, c.min, c.max);
        this.rig.focus.y += a.terrain.grid.empty ? 1.4 : 2.45;
        this.lastPlayer.copy(s.sim.player);
        this.avatar.position.copy(s.sim.player);
      }
      if (!s.sim) this.editZone = a;
      this.avatar.visible = !!s.sim;
      this.time = 0;
    }
    if (
      this.zone !== a ||
      this.terrain !== a.terrain ||
      this.library !== a.library ||
      this.assets !== a.assets
    ) {
      this.release();
      this.zone = a;
      this.terrain = a.terrain;
      this.library = a.library;
      this.assets = a.assets;
      this.atlas = new Atlas(a.library, this.report);
      this.landscape = new Landscape(this.scene, a, this.atlas);
      this.landscape.applySettings(this.settings.graphics);
      this.visuals = new Visuals(a, this.atlas, this.report, this.presentation.providers);
      this.scene.add(this.visuals.root);
    }
    if (s.sim) this.time += dt;
    this.cameraFrame(dt);
    this.landscape.frame(this.camera, this.rig.focus, this.time);
    const hasDungeon = a.dimension === 'dungeon' || a.entities.some((e) => e.dungeon);
    if (!s.sim && hasDungeon) {
      const fog = this.scene.fog as T.Fog;
      fog.color.set('#141922');
      fog.near = Math.max(a.environment.distance * 0.24, 180);
      fog.far = Math.max(a.environment.distance, 420);
      if (a.terrain.grid.empty) this.scene.background = new T.Color('#141922');
      this.landscape.ambient.intensity = Math.max(a.environment.ambient, 1.55);
      this.landscape.sun.intensity = Math.max(a.environment.sun, 1.45);
      const camDir = new T.Vector3().subVectors(this.camera.position, this.rig.focus);
      if (camDir.lengthSq() > 1e-4) {
        camDir.normalize();
        const right = new T.Vector3().crossVectors(new T.Vector3(0, 1, 0), camDir).normalize();
        this.landscape.sun.target.position.copy(this.rig.focus);
        this.landscape.sun.position
          .copy(this.rig.focus)
          .addScaledVector(camDir, 45)
          .addScaledVector(right, -22)
          .add(new T.Vector3(0, 36, 0));
      }
    }
    this.visuals.setDungeonView(s.sim ? 'interior' : s.dungeonView);
    this.visuals.sync(s.graph, this.time);
    this.overlays();
    if (!s.sim) this.drawMarkers?.();
    else for (const fn of this.runtimeFrameListeners) fn();
    this.renderer.render(this.scene, this.camera);
    this.frames++;
    if (now - this.lastStats > 700 && s.access.can('developer.debug')) {
      const ms = (now - this.lastStats) / this.frames,
        info = this.renderer.info.render;
      const frustum = new T.Frustum().setFromProjectionMatrix(
        new T.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse),
      );
      const chunks = this.landscape.chunks;
      const visible = [...chunks.values()].filter((g) =>
        g.children.some((o) => frustum.intersectsObject(o)),
      ).length;
      s.stats = `${Math.round(1000 / ms)} fps · ${ms.toFixed(1)} ms · ${info.calls} draws · ${info.triangles.toLocaleString()} tris · ${visible}/${chunks.size} chunks · ${s.graph.nodes.size} entities · ${s.sim?.count ?? 0} scripts · sim ${(s.sim?.timeMS ?? 0).toFixed(2)} ms · Lua ${(s.sim?.luaMS ?? 0).toFixed(2)} ms · mesh ${this.landscape.meshMS.toFixed(1)} ms`;
      this.frames = 0;
      this.lastStats = now;
      if (s.consoleOpen) s.notify();
    }
    this.frame = requestAnimationFrame(this.render);
  };
  dispose() {
    this.stopped = true;
    this.session.projectWorld = undefined;
    cancelAnimationFrame(this.frame);
    this.abort.abort();
    this.resizeObserver.disconnect();
    this.release();
    this.controls.dispose();
    this.circle.geometry.dispose();
    this.circle.material.dispose();
    this.targetRing.geometry.dispose();
    this.targetRing.material.dispose();
    this.targetOutline.clear();
    this.targetOutlineMat.dispose();
    this.ghostMat.dispose();
    disposeMeshes(this.avatar);
    this.presentation.dispose();
    this.renderer.resetState();
    this.renderer.dispose();
  }
}
