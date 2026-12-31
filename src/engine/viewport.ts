import { surfaces } from './surfaces';
import {
  addTunnel,
  carve,
  removeSection,
  removeTunnel,
  routeTunnel,
  sectionAnchor,
  sectionLocalHit,
  tunnelLocalHit,
  type Dungeon,
  type DungeonSection,
} from './dungeon';
import { step as networkStep } from '../../Server/packages/shared/protocol';
import * as T from 'three';
import { Atlas } from '../render/atlas';
import { Visuals, type Provider } from '../render/entities';
import { Landscape } from '../render/landscape';
import { ModelAssetCache } from '../render/modelCache';
import { PlayerAvatarView } from '../render/playerVisual';
import { TargetOutline } from '../render/outline';

import { disposeMeshes } from '../render/mesh';
import { clamp, type Point } from './terrain';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { entity, matrix, transform } from './scene';
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from '../settingManager';
import { effectiveZone } from './gameplay/library';
import { inputArbiter } from '../ui/inputArbiter';
import {
  ConnectivityCache,
  NAV_CELL,
  NAV_TILE,
  TILE_COLUMNS,
  columnX,
  columnZ,
  createNav,
  profile,
  spanCeiling,
  spanClearanceAtHeight,
  spanCount,
  spanFloor,
  spanSlopeDeg,
  tileCoordAt,
  tileKey,
  tileWorldX,
  tileWorldZ,
  type BlockerBounds,
  type CorridorResult,
  type Nav,
} from './navigation';
import type { NavAgentState } from './navigation/director';
import type { AiNavigationDiagnostic } from './ai/simulation';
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
  private inputWasBlocked = false;
  private movementEpoch = 0;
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
  private editorGizmos = new T.Group();
  private editorGizmoPool = new Map<string, T.Object3D>();
  private editorGizmoHits: { id: string; center: T.Vector3; radius: number }[] = [];
  private triggerFillGeo = new T.SphereGeometry(1, 24, 16);
  private triggerFillMat = new T.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    side: T.DoubleSide,
  });
  private triggerWireGeo = new T.SphereGeometry(1, 16, 12);
  private triggerWireMat = new T.MeshBasicMaterial({
    color: 0x38bdf8,
    wireframe: true,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
  });
  private spawnerNpcFillMat = new T.MeshBasicMaterial({
    color: 0x8b5cf6,
    transparent: true,
    opacity: 0.12,
    depthWrite: false,
    side: T.DoubleSide,
  });
  private spawnerNpcWireMat = new T.MeshBasicMaterial({
    color: 0x8b5cf6,
    wireframe: true,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
  });
  private spawnerLootFillMat = new T.MeshBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.12,
    depthWrite: false,
    side: T.DoubleSide,
  });
  private spawnerLootWireMat = new T.MeshBasicMaterial({
    color: 0xf59e0b,
    wireframe: true,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
  });
  private spawnerMarkerGeo = new T.ConeGeometry(0.34, 0.72, 4);
  private spawnerNpcMarkerMat = new T.MeshBasicMaterial({ color: 0xc4b5fd, depthTest: false });
  private spawnerLootMarkerMat = new T.MeshBasicMaterial({ color: 0xfcd34d, depthTest: false });
  private respawnGeo = new T.OctahedronGeometry(0.42);
  private respawnMat = new T.MeshBasicMaterial({
    color: 0xf472b6,
    transparent: true,
    opacity: 0.95,
    depthTest: false,
  });
  private targetRing = new T.Line(
    new T.BufferGeometry(),
    new T.LineBasicMaterial({ color: 0xef4444, depthTest: false, transparent: true, opacity: 0.92 }),
  );
  private targetOutline = new TargetOutline();
  private dungeonOverlay = new T.Group();
  private dungeonHover?: { entityId: string; kind: 'section' | 'tunnel'; id: string };
  private dungeonOverlaySig = '';
  private navOverlay = new T.Group();
  private nav?: Nav;
  private navZone?: Zone;
  private navRev = -1;
  private navSig = '';
  private navBuild = 0;
  /** Playtest (director-driven) overlay rebuild state, independent of the editor's `navSig`. */
  private navSimSig = '';
  private navSimBase = '';
  private navSimBuild = 0;
  private diagnosticNavOverlay?: {
    entityId: string;
    navigation?: AiNavigationDiagnostic;
    hosted?: boolean;
  };
  private navCorridorStatus = 'none';
  private navConnectivity?: ConnectivityCache;
  private navConnectivityProfile = '';
  /**
   * Diagnostic approximation of scheduler-queued tiles: tiles we asked the Nav
   * to enqueue (requestTilesAround) minus those that have since appeared via
   * nav.tileAt. There is no public queue reader, so this is local bookkeeping.
   */
  private navPendingKeys = new Set<string>();
  private controlledDungeon?: {
    entityId: string;
    sectionId: string;
    startSec: DungeonSection;
    entityMatrix: T.Matrix4;
    invEntityMatrix: T.Matrix4;
  };
  private lastPointerEvent?: { clientX: number; clientY: number };
  private ghost = new T.Group();
  private ghostMat = new T.MeshBasicMaterial({
    color: 0xffda89,
    transparent: true,
    opacity: 0.53,
    depthWrite: false,
  });
  private ghostSource?: Session['placement'] | string;
  private replicas = new Map<number, PlayerAvatarView>();
  private lantern = new T.PointLight(0xffbd78, 13, 6.8, 1.85);
  private avatar: T.Group;
  private avatarView: PlayerAvatarView;
  private syncedAnimatedEntities = new Set<string>();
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
  private readonly models: ModelAssetCache;
  constructor(
    private canvas: HTMLCanvasElement,
    private session: Session,
    private presentation: { avatar: T.Group; providers: Map<string, Provider>; dispose: () => void },
    initialSettings?: ClientSettings,
  ) {
    if (initialSettings) this.settings = initialSettings;
    this.models = new ModelAssetCache(this.session.resources);
    this.session.modelStats = () => this.models.stats();
    this.avatarView = new PlayerAvatarView(this.models, presentation.avatar, (message) =>
      session.log(message),
    );
    session.modelState = (target) =>
      target === 'local'
        ? this.avatarView.modelState
        : typeof target === 'string'
          ? this.visuals?.modelState(target)
          : this.replicas.get(target)?.modelState;
    this.avatar = this.avatarView.root;
    this.scene.add(this.lantern);
    this.renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: false });
    this.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio || 1, this.settings.graphics.pixelRatioCap),
    );
    this.renderer.shadowMap.enabled = this.settings.graphics.shadows;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.circle.renderOrder = 5;
    this.circle.frustumCulled = false;
    this.editorGizmos.visible = false;
    this.targetRing.renderOrder = 6;
    this.targetRing.frustumCulled = false;
    this.targetRing.visible = false;
    this.dungeonOverlay.renderOrder = 10;
    this.navOverlay.renderOrder = 10;
    this.scene.add(
      this.avatar,
      this.circle,
      this.editorGizmos,
      this.targetRing,
      this.targetOutline.root,
      this.dungeonOverlay,
      this.navOverlay,
      this.ghost,
    );
    this.report = session.log;
    this.controls = new TransformControls(this.camera, canvas);
    this.controls.enabled = false;
    this.controls.setSize(0.72);
    this.scene.add(this.controls.getHelper(), this.pivot);
    this.controls.addEventListener('mouseUp', () => {
      const s = this.session;
      if (s.mode !== 'editor') return;
      if (this.controlledDungeon) {
        const cd = this.controlledDungeon;
        const node = s.scene.nodes.get(cd.entityId);
        const d = node?.dungeon;
        if (d) {
          this.pivot.updateMatrix();
          const localMat = this.pivot.matrix.clone().premultiply(cd.invEntityMatrix);
          const pos = new T.Vector3();
          const quat = new T.Quaternion();
          const scl = new T.Vector3();
          localMat.decompose(pos, quat, scl);
          const euler = new T.Euler().setFromQuaternion(quat, 'YXZ');
          const mode =
            s.dungeonTool === 'resize' ? 'scale' : s.dungeonTool === 'rotate' ? 'rotate' : 'translate';
          const r2 = (n: number) => Math.round(n * 100) / 100;
          const updated: DungeonSection = {
            ...cd.startSec,
            ...(mode === 'translate' ? { position: { x: r2(pos.x), y: r2(pos.y), z: r2(pos.z) } } : {}),
            ...(mode === 'scale'
              ? {
                  width: r2(clamp(cd.startSec.width * Math.abs(scl.x), 2, 128)),
                  height: r2(clamp(cd.startSec.height * Math.abs(scl.y), 2, 128)),
                  length: r2(clamp(cd.startSec.length * Math.abs(scl.z), 2, 128)),
                }
              : {}),
            ...(mode === 'rotate' ? { yaw: Math.round(((euler.y * 180) / Math.PI) * 10) / 10 } : {}),
          };
          const next: Dungeon = {
            ...d,
            sections: d.sections.map((sec) => (sec.id === cd.sectionId ? updated : sec)),
          };
          try {
            carve(next).dispose();
            s.editId(cd.entityId, { dungeon: next });
          } catch (err) {
            s.error(err);
          }
        }
        this.controlledDungeon = undefined;
        this.dungeonOverlaySig = '';
        return;
      }
      const e = s.current;
      if (!e || this.controlled !== s.scene.world.get(e.id)) return;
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
    window.addEventListener('keyup', (e) => {
      if (this.keys.delete(e.code) && !this.keys.size) this.session.remote?.setDirection(0, 0);
    }, opts);
    window.addEventListener(
      'blur',
      () => {
        this.releaseInput();
      },
      opts,
    );
    this.session.projectWorld = (x, y, z) => this.projectWorld({ x, y, z });
    this.session.actorPosition = (actorId) => this.avatarPosition(actorId);
    inputArbiter.setMovementReleaseHandler(() => this.releaseInput());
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
    return this.visuals.pick(this.ray) ?? this.pickEditorGizmo();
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
  avatarPosition(sender: string): Point | undefined {
    const s = this.session;
    if (!s.sim) return undefined;
    const localActor = s.sim.context.localActorId ?? s.realm?.account ?? 'player:local';
    if (sender === localActor) {
      return { x: this.avatar.position.x, y: this.avatar.position.y + 1.9, z: this.avatar.position.z };
    }
    const peerId = s.actorPlayerIds.get(sender);
    if (peerId !== undefined) {
      const view = this.replicas.get(peerId);
      const peer = s.remote?.others.get(peerId);
      const pos = view ? view.root.position : peer;
      if (pos) return { x: pos.x, y: pos.y + 1.9, z: pos.z };
    }
    return undefined;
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
    if (!s.sim && s.dungeonSelection) {
      const node = s.scene.nodes.get(s.dungeonSelection.entityId);
      const d = node?.dungeon;
      const mat = s.scene.world.get(s.dungeonSelection.entityId);
      if (d && mat) {
        if (s.dungeonSelection.kind === 'section') {
          const sec = d.sections.find((x) => x.id === s.dungeonSelection!.id);
          if (sec) {
            const center = new T.Vector3(
              sec.position.x,
              sec.position.y + sec.height * 0.5,
              sec.position.z,
            ).applyMatrix4(mat);
            const r = Math.hypot(sec.width, sec.length, sec.height) * 0.5;
            this.focusPoint(center, Math.max(8, r * 2.2));
            return;
          }
        } else {
          const tun = d.tunnels.find((x) => x.id === s.dungeonSelection!.id);
          if (tun) {
            const pts = routeTunnel(tun, d.sections);
            if (pts.length >= 2) {
              const mid = pts[Math.floor(pts.length / 2)];
              const center = new T.Vector3(mid.x, mid.y + tun.height * 0.5, mid.z).applyMatrix4(mat);
              this.focusPoint(center, Math.max(8, tun.width * 3.5));
              return;
            }
          }
        }
      }
    }
    if (!s.sim && s.current) {
      // Include child geometry even when the selected parent is an empty grouping node.
      const bounds = new T.Box3();
      for (const node of s.scene.branch(s.selected)) {
        const matrix = s.scene.world.get(node.id)!;
        const visualBox = this.visuals.boundsFor(node.id);
        const box = visualBox ?? new T.Box3().setFromObject(this.visuals.prototype(node));
        if (box.isEmpty()) bounds.expandByPoint(new T.Vector3().setFromMatrixPosition(matrix));
        else if (visualBox) bounds.union(box);
        else bounds.union(box.applyMatrix4(matrix));
      }
      const { center, radius } = bounds.getBoundingSphere(new T.Sphere());
      const halfFov = T.MathUtils.degToRad(this.camera.fov / 2);
      this.focusPoint(center, Math.max(5, (1.3 * radius) / Math.sin(halfFov)));
    }
  };
  releaseInput() {
    this.keys.clear();
    this.session.remote?.cancelMovement();
    this.rmb = undefined;
    this.up();
    if (this.session.sim) this.session.sim.goal = undefined;
  }
  setDiagnosticNavOverlay(
    data?: {
      entityId: string;
      navigation?: AiNavigationDiagnostic;
      hosted?: boolean;
    },
  ) {
    this.diagnosticNavOverlay = data;
    this.navSimSig = '';
    this.navSimBase = '';
  }
  private key = (e: KeyboardEvent) => {
    if (inputArbiter.hasNativeDialog()) return;
    const targetEl = e.target as HTMLElement;
    const typing = inputArbiter.isTypingTarget(targetEl);
    const inDiagPanel = Boolean(targetEl?.closest?.('.ai-diag-panel, .net-diag-panel'));
    if (!typing && !e.metaKey && !e.altKey && e.code === 'F9') {
      const s = this.session;
      if (e.ctrlKey || e.shiftKey) {
        if (!s.sim && s.access.can('developer.debug')) {
          e.preventDefault();
          if (e.repeat) return;
          const names = ['human', 'critter', 'large'];
          s.navProfile = names[(names.indexOf(s.navProfile) + 1) % names.length];
          s.toast(`Navigation profile: ${s.navProfile}`);
          s.notify();
        }
        return;
      }
      if (!s.sim && s.access.can('developer.debug')) {
        e.preventDefault();
        if (e.repeat) return;
        s.navDebug = !s.navDebug;
        s.toast(`Navigation overlay: ${s.navDebug ? 'on' : 'off'} (${s.navProfile})`);
        s.notify();
      }
      return;
    }
    if (typing || inDiagPanel || e.ctrlKey || e.metaKey || e.altKey) return;
    if (inputArbiter.blocksGameplayHotkeys(e.target)) return;
    const s = this.session;
    if (e.repeat) return;
    if (['KeyW', 'KeyA', 'KeyS', 'KeyD'].includes(e.code) && !inputArbiter.blocksMovement(e.target)) {
      if (s.sim && s.remote && !this.keys.size) {
        s.remote.cancelMovement();
        this.held = undefined;
        this.drag = undefined;
      }
      this.keys.add(e.code);
    }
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
          return Boolean(n && (n.npc || n.faction || sim.ai.getAgent(id)));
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
    if (e.code === 'Escape' && s.sim && s.runtimePlacement) {
      e.preventDefault();
      s.cancelRuntimePlacement();
      return;
    }
    if (e.code === 'KeyR' && s.sim && s.runtimePlacement) {
      s.runtimePlacement.yaw = (s.runtimePlacement.yaw + 15) % 360;
      s.notify();
      return;
    }
    if (e.code === 'Escape' && s.mode === 'editor') {
      if (s.placement) {
        s.placement = undefined;
        s.notify();
      } else if (s.dungeonDrawFrom) {
        s.dungeonDrawFrom = undefined;
        s.notify();
      } else if (s.dungeonTool !== 'select') {
        s.dungeonTool = 'select';
        s.notify();
      } else if (s.dungeonSelection) {
        s.dungeonSelection = undefined;
        s.notify();
      } else if (s.shelf !== 'Scene') {
        s.shelf = 'Scene';
        s.notify();
      } else if (s.selected) {
        s.select('');
      }
    }
    if (
      (e.code === 'Delete' || e.code === 'Backspace') &&
      s.mode === 'editor' &&
      s.dungeonSelection &&
      s.access.can('editor.entities')
    ) {
      const sel = s.dungeonSelection;
      const node = s.scene.nodes.get(sel.entityId);
      const d = node?.dungeon;
      if (d) {
        try {
          const next = sel.kind === 'section' ? removeSection(d, sel.id) : removeTunnel(d, sel.id);
          carve(next).dispose();
          s.editId(sel.entityId, { dungeon: next });
          s.dungeonSelection = undefined;
          s.notify();
        } catch (err) {
          s.error(err);
        }
        return;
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
  private pickDungeon(
    e: Pick<PointerEvent, 'clientX' | 'clientY'>,
    prefer?: 'section' | 'tunnel',
  ): { entityId: string; kind: 'section' | 'tunnel'; id: string } | undefined {
    const b = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(
      new T.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, 1 - ((e.clientY - b.top) / b.height) * 2),
      this.camera,
    );
    const s = this.session;
    let best: { entityId: string; kind: 'section' | 'tunnel'; id: string; dist: number } | undefined;
    for (const node of s.scene.nodes.values()) {
      if (!node.dungeon || !s.scene.enabled.has(node.id)) continue;
      const mat = s.scene.world.get(node.id);
      if (!mat) continue;
      const inv = mat.clone().invert();
      const lo = this.ray.ray.origin.clone().applyMatrix4(inv);
      const ld = this.ray.ray.direction.clone().transformDirection(inv).normalize();
      if (prefer !== 'tunnel') {
        for (const sec of node.dungeon.sections) {
          const t = sectionLocalHit(lo, ld, sec);
          if (t !== undefined && (!best || t < best.dist)) {
            best = { entityId: node.id, kind: 'section', id: sec.id, dist: t };
          }
        }
      }
      if (prefer !== 'section') {
        for (const tun of node.dungeon.tunnels) {
          const t = tunnelLocalHit(lo, ld, tun, node.dungeon.sections);
          if (t !== undefined && (!best || t < best.dist)) {
            best = { entityId: node.id, kind: 'tunnel', id: tun.id, dist: t };
          }
        }
      }
    }
    return best ? { entityId: best.entityId, kind: best.kind, id: best.id } : undefined;
  }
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
      if (s.runtimePlacement) {
        if (p) {
          const rp = s.runtimePlacement;
          const dist = Math.hypot(p.x - s.sim.player.x, p.z - s.sim.player.z);
          const land = s.active.terrain.sample(p.x, p.z);
          const valid = dist <= rp.range && (!land || land.slope <= 38);
          if (valid) {
            s.commitRuntimePlacement(p);
          } else {
            s.toast(dist > rp.range ? 'Out of placement range' : 'Terrain is too steep');
          }
        }
        this.drag = undefined;
        return;
      }
      const pickedId = this.visuals.pick(this.ray, true);
      const pickedEntity = pickedId ? s.sim.scene.nodes.get(pickedId) : undefined;
      if (pickedEntity && (pickedEntity.npc || pickedEntity.faction || s.sim.ai.getAgent(pickedEntity.id))) {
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
      } else if (!inputArbiter.blocksMovement()) {
        this.prepareClickMovement();
        s.sim.goal = p;
        this.held = { x: e.clientX, y: e.clientY };
      }
    } else if (s.shelf === 'Terrain' && s.access.can('editor.terrain')) {
      if (p) s.paint(p);
    } else if (s.placement) {
      if (p) s.place(p);
    } else {
      const hasDungeon = s.zone.entities.some((n) => n.dungeon);
      if (hasDungeon && s.access.can('editor.entities')) {
        if (s.dungeonTool === 'cutTunnel') {
          const hit = this.pickDungeon(e, 'tunnel');
          if (hit) {
            const node = s.scene.nodes.get(hit.entityId);
            if (node?.dungeon) {
              try {
                const next = removeTunnel(node.dungeon, hit.id);
                carve(next).dispose();
                s.editId(hit.entityId, { dungeon: next });
                if (s.dungeonSelection?.id === hit.id) s.dungeonSelection = undefined;
                s.toast('Cut tunnel');
                s.notify();
              } catch (err) {
                s.error(err);
              }
            }
          }
          return;
        }
        if (s.dungeonTool === 'drawTunnel') {
          const hit = this.pickDungeon(e, 'section');
          if (hit) {
            if (!s.dungeonDrawFrom) {
              s.dungeonDrawFrom = { entityId: hit.entityId, sectionId: hit.id };
              s.dungeonSelection = hit;
              s.selected = hit.entityId;
              s.notify();
            } else if (
              s.dungeonDrawFrom.entityId === hit.entityId &&
              s.dungeonDrawFrom.sectionId !== hit.id
            ) {
              const node = s.scene.nodes.get(hit.entityId);
              if (node?.dungeon) {
                try {
                  const res = addTunnel(
                    node.dungeon,
                    s.dungeonDrawFrom.sectionId,
                    hit.id,
                    s.dungeonNewTunnel,
                  );
                  carve(res.dungeon).dispose();
                  s.editId(hit.entityId, { dungeon: res.dungeon });
                  s.dungeonSelection = { entityId: hit.entityId, kind: 'tunnel', id: res.tunnelId };
                  s.dungeonDrawFrom = undefined;
                  s.notify();
                } catch (err) {
                  s.error(err);
                }
              }
            } else {
              s.dungeonDrawFrom = undefined;
              s.notify();
            }
          }
          return;
        }
        if (s.shelf === 'Dimensions' || s.dungeonSelection || s.dungeonTool !== 'select') {
          const hit = this.pickDungeon(e);
          if (hit) {
            s.dungeonSelection = hit;
            s.selected = hit.entityId;
            s.notify();
            return;
          }
          if (s.dungeonSelection) {
            s.dungeonSelection = undefined;
            s.notify();
            return;
          }
        }
      }
      s.select(this.visuals.pick(this.ray) ?? this.pickEditorGizmo() ?? '');
    }
  };
  private up = () => {
    const quickRmb = this.rmb && !this.rmb.moved;
    this.rmb = undefined;
    this.held = undefined;
    this.drag = undefined;
    if (quickRmb && this.session.sim && this.session.runtimePlacement) {
      this.session.cancelRuntimePlacement();
      return;
    }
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
      this.lastPointerEvent = { clientX: e.clientX, clientY: e.clientY };
      const hit = this.hit(e);
      if (s.sim) s.aimPoint = hit;
      else if (s.zone.entities.some((n) => n.dungeon) && !this.controls.dragging) {
        const prefer =
          s.dungeonTool === 'cutTunnel'
            ? 'tunnel'
            : s.dungeonTool === 'drawTunnel'
              ? 'section'
              : undefined;
        const dh =
          s.shelf === 'Dimensions' || s.dungeonTool !== 'select' || s.dungeonSelection
            ? this.pickDungeon(e, prefer)
            : undefined;
        const prev = this.dungeonHover;
        if (prev?.entityId !== dh?.entityId || prev?.kind !== dh?.kind || prev?.id !== dh?.id) {
          this.dungeonHover = dh;
        }
      }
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
    } else if (d.button === 1 && !s.sim) this.panScreen(-dx, dy, c.distance / this.canvas.clientHeight);
    else if (d.button === 0) {
      const p = this.hit(e);
      if (s.sim) {
        if (inputArbiter.blocksMovement()) return;
        // Dragging updates the same destination without cancelling in-flight steps.
        if (!this.held) this.prepareClickMovement();
        s.sim.goal = p;
        this.held = { x: e.clientX, y: e.clientY };
      } else if (s.stroke && p) s.paint(p);
    }
  };
  private prepareClickMovement() {
    if (!this.session.remote) return;
    this.keys.clear();
    this.session.remote.cancelMovement();
  }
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
    const moveBlocked = inputArbiter.blocksMovement() || s.isLocalPlayerDead;
    const epoch = s.remote?.movementEpoch ?? 0;
    if ((moveBlocked && !this.inputWasBlocked) || epoch !== this.movementEpoch) this.releaseInput();
    this.movementEpoch = epoch;
    this.inputWasBlocked = moveBlocked;
    const x = moveBlocked ? 0 : Number(this.keys.has('KeyD')) - Number(this.keys.has('KeyA')),
      z = moveBlocked ? 0 : Number(this.keys.has('KeyS')) - Number(this.keys.has('KeyW'));
    if (!moveBlocked && s.sim && this.held)
      s.sim.goal = this.hit({ clientX: this.held.x, clientY: this.held.y });
    if (s.sim && s.remote) {
      const cos = Math.cos(c.yaw), sin = Math.sin(c.yaw);
      s.remote.setDirection(cos * x + sin * z, cos * z - sin * x);
    } else if (x || z) {
      if (s.sim) this.pan(x, z, Math.max(0.12, s.sim.speed * dt));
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
      this.avatarView.setRepresentation(s.playerAppearance ?? null);
      const p = s.remote?.renderPlayer ?? sim.player;
      const distance = Math.hypot(this.lastPlayer.x - p.x, this.lastPlayer.z - p.z);
      if (s.remote?.localYaw !== undefined) {
        this.avatar.rotation.y = s.remote.localYaw;
        s.playerYaw = s.remote.localYaw;
      } else if (!s.remote && distance > 0.003) {
        this.avatar.rotation.y = Math.atan2(this.lastPlayer.x - p.x, this.lastPlayer.z - p.z);
        s.playerYaw = this.avatar.rotation.y;
      }
      this.avatarView.setDead(s.isLocalPlayerDead);
      this.avatarView.updateLocomotion(distance, dt, s.remote ? networkStep : 0, s.remote?.localSpeed);
      this.avatarView.update(dt);
      this.lastPlayer.copy(p);
      this.avatar.position.copy(p);
      c.focus.lerp(
        new T.Vector3(p.x, p.y + (s.active.terrain.grid.empty ? 1.4 : 2.45), p.z),
        1 - Math.exp(-dt * 14),
      );
    }
    const players = s.remote?.others;
    for (const [id, view] of this.replicas)
      if (!players?.has(id)) {
        this.scene.remove(view.root);
        view.dispose();
        this.replicas.delete(id);
      }
    if (players)
      for (const [id, p] of players) {
        let view = this.replicas.get(id);
        if (!view) {
          view = new PlayerAvatarView(this.models, this.presentation.avatar, (message) =>
            this.report(message),
          );
          view.root.position.copy(p);
          this.replicas.set(id, view);
          this.scene.add(view.root);
        }
        const sample = s.remote?.presentation.sample(`p:${id}`);
        const display = sample ?? p;
        const distance = Math.hypot(display.x - view.root.position.x, display.z - view.root.position.z);
        view.setRepresentation(s.remote?.appearances.get(id) ?? null);
        view.setDead(s.isPeerDead(id));
        view.updateLocomotion(distance, dt, networkStep, sample?.speed);
        view.update(dt);
        view.root.position.copy(display);
        view.root.rotation.y = display.yaw;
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
  private clearDungeonOverlay() {
    this.dungeonOverlay.traverse((o) => {
      if (o instanceof T.Line || o instanceof T.LineSegments || o instanceof T.Mesh) {
        o.geometry.dispose();
        if (o.material instanceof T.Material) o.material.dispose();
      }
    });
    this.dungeonOverlay.clear();
  }
  private drawDungeonOverlay() {
    const s = this.session;
    const show =
      !s.sim &&
      (s.shelf === 'Dimensions' ||
        !!s.dungeonSelection ||
        s.dungeonTool !== 'select' ||
        !!s.dungeonDrawFrom);
    if (!show) {
      if (this.dungeonOverlay.children.length) {
        this.clearDungeonOverlay();
        this.dungeonOverlaySig = '';
      }
      return;
    }
    const dragging = !!this.controls.dragging && !!this.controlledDungeon;
    const dragKey = dragging
      ? `${this.pivot.position.x.toFixed(2)},${this.pivot.position.y.toFixed(2)},${this.pivot.position.z.toFixed(2)},${this.pivot.scale.x.toFixed(2)},${this.pivot.scale.y.toFixed(2)},${this.pivot.scale.z.toFixed(2)},${this.pivot.rotation.y.toFixed(2)}`
      : '';
    const hoverKey = this.dungeonHover ? `${this.dungeonHover.kind}:${this.dungeonHover.id}` : '';
    const selKey = s.dungeonSelection ? `${s.dungeonSelection.kind}:${s.dungeonSelection.id}` : '';
    const drawKey = s.dungeonDrawFrom
      ? `${s.dungeonDrawFrom.sectionId}:${this.lastPointerEvent?.clientX ?? 0}:${this.lastPointerEvent?.clientY ?? 0}:${s.dungeonNewTunnel.width}:${s.dungeonNewTunnel.height}`
      : '';
    const dSig = `${s.zone.id}:${s.history.revision}:${s.dungeonTool}:${selKey}:${hoverKey}:${dragKey}:${drawKey}`;
    if (dSig === this.dungeonOverlaySig) return;
    this.dungeonOverlaySig = dSig;
    this.clearDungeonOverlay();

    for (const node of s.scene.nodes.values()) {
      const d = node.dungeon;
      const mat = s.scene.world.get(node.id);
      if (!d || !mat || !s.scene.enabled.has(node.id)) continue;
      const invMat = mat.clone().invert();

      let previewSec: DungeonSection | undefined;
      if (dragging && this.controlledDungeon?.entityId === node.id) {
        const cd = this.controlledDungeon;
        this.pivot.updateMatrix();
        const localMat = this.pivot.matrix.clone().premultiply(invMat);
        const pos = new T.Vector3();
        const quat = new T.Quaternion();
        const scl = new T.Vector3();
        localMat.decompose(pos, quat, scl);
        const euler = new T.Euler().setFromQuaternion(quat, 'YXZ');
        const mode =
          s.dungeonTool === 'resize' ? 'scale' : s.dungeonTool === 'rotate' ? 'rotate' : 'translate';
        previewSec = {
          ...cd.startSec,
          ...(mode === 'translate' ? { position: { x: pos.x, y: pos.y, z: pos.z } } : {}),
          ...(mode === 'scale'
            ? {
                width: clamp(cd.startSec.width * Math.abs(scl.x), 2, 128),
                height: clamp(cd.startSec.height * Math.abs(scl.y), 2, 128),
                length: clamp(cd.startSec.length * Math.abs(scl.z), 2, 128),
              }
            : {}),
          ...(mode === 'rotate' ? { yaw: (euler.y * 180) / Math.PI } : {}),
        };
      }
      const sections = previewSec
        ? d.sections.map((sec) => (sec.id === previewSec!.id ? previewSec! : sec))
        : d.sections;

      for (const sec of sections) {
        const isSel =
          s.dungeonSelection?.entityId === node.id &&
          s.dungeonSelection.kind === 'section' &&
          s.dungeonSelection.id === sec.id;
        const isDrawStart =
          s.dungeonDrawFrom?.entityId === node.id && s.dungeonDrawFrom.sectionId === sec.id;
        const isHover =
          this.dungeonHover?.entityId === node.id &&
          this.dungeonHover.kind === 'section' &&
          this.dungeonHover.id === sec.id;
        const color = isDrawStart ? 0x7effff : isSel ? 0xffc676 : isHover ? 0xe8d9a8 : 0x64748b;
        const opacity = isSel || isDrawStart ? 0.95 : isHover ? 0.75 : 0.32;
        const box = new T.BoxGeometry(sec.width, sec.height, sec.length);
        const edges = new T.EdgesGeometry(box);
        box.dispose();
        const wire = new T.LineSegments(
          edges,
          new T.LineBasicMaterial({ color, transparent: true, opacity, depthTest: false }),
        );
        wire.position.set(sec.position.x, sec.position.y + sec.height * 0.5, sec.position.z);
        wire.rotation.y = ((sec.yaw ?? 0) * Math.PI) / 180;
        wire.applyMatrix4(mat);
        wire.renderOrder = isSel || isDrawStart ? 12 : 10;
        this.dungeonOverlay.add(wire);
      }

      for (const tun of d.tunnels) {
        const pts = routeTunnel(tun, sections);
        if (pts.length < 2) continue;
        const isSel =
          s.dungeonSelection?.entityId === node.id &&
          s.dungeonSelection.kind === 'tunnel' &&
          s.dungeonSelection.id === tun.id;
        const isHover =
          this.dungeonHover?.entityId === node.id &&
          this.dungeonHover.kind === 'tunnel' &&
          this.dungeonHover.id === tun.id;
        const isCutHover = isHover && s.dungeonTool === 'cutTunnel';
        const color = isCutHover ? 0xef4444 : isSel ? 0xffc676 : isHover ? 0xf5c86b : 0x475569;
        const opacity = isCutHover || isSel ? 1 : isHover ? 0.85 : 0.55;
        const linePts = pts.map((pt) =>
          new T.Vector3(pt.x, pt.y + tun.height * 0.5, pt.z).applyMatrix4(mat),
        );
        const line = new T.Line(
          new T.BufferGeometry().setFromPoints(linePts),
          new T.LineBasicMaterial({ color, transparent: true, opacity, depthTest: false }),
        );
        line.renderOrder = isCutHover || isSel ? 13 : 9;
        this.dungeonOverlay.add(line);
      }

      if (s.dungeonTool === 'drawTunnel' && s.dungeonDrawFrom?.entityId === node.id) {
        const fromSec = sections.find((x) => x.id === s.dungeonDrawFrom!.sectionId);
        if (fromSec) {
          let targetPt: T.Vector3 | undefined;
          const hoverSec =
            this.dungeonHover?.entityId === node.id &&
            this.dungeonHover.kind === 'section' &&
            this.dungeonHover.id !== fromSec.id
              ? sections.find((x) => x.id === this.dungeonHover!.id)
              : undefined;
          if (hoverSec) {
            const p = sectionAnchor(hoverSec);
            targetPt = new T.Vector3(p.x, p.y + s.dungeonNewTunnel.height * 0.5, p.z);
          } else if (this.lastPointerEvent) {
            const b = this.canvas.getBoundingClientRect();
            this.ray.setFromCamera(
              new T.Vector2(
                ((this.lastPointerEvent.clientX - b.left) / b.width) * 2 - 1,
                1 - ((this.lastPointerEvent.clientY - b.top) / b.height) * 2,
              ),
              this.camera,
            );
            const lo = this.ray.ray.origin.clone().applyMatrix4(invMat);
            const ld = this.ray.ray.direction.clone().transformDirection(invMat).normalize();
            if (Math.abs(ld.y) > 1e-4) {
              const tHit = (fromSec.position.y + s.dungeonNewTunnel.height * 0.5 - lo.y) / ld.y;
              if (tHit > 0) targetPt = lo.addScaledVector(ld, tHit);
            }
          }
          if (targetPt) {
            const startPt = new T.Vector3(
              fromSec.position.x,
              fromSec.position.y + s.dungeonNewTunnel.height * 0.5,
              fromSec.position.z,
            );
            const delta = targetPt.clone().sub(startPt);
            const len = delta.length();
            if (len > 0.2) {
              const previewGeo = new T.BoxGeometry(
                s.dungeonNewTunnel.width,
                s.dungeonNewTunnel.height,
                len,
              );
              const previewMesh = new T.Mesh(
                previewGeo,
                new T.MeshBasicMaterial({
                  color: hoverSec ? 0x7effff : 0xffc676,
                  transparent: true,
                  opacity: 0.28,
                  depthTest: false,
                  depthWrite: false,
                }),
              );
              previewMesh.position.copy(startPt).lerp(targetPt, 0.5);
              previewMesh.lookAt(targetPt);
              previewMesh.applyMatrix4(mat);
              previewMesh.renderOrder = 14;
              this.dungeonOverlay.add(previewMesh);
            }
          }
        }
      }
    }
  }
  private clearNavOverlay() {
    this.navOverlay.traverse((o) => {
      if (o instanceof T.Line || o instanceof T.LineSegments || o instanceof T.Mesh) {
        o.geometry.dispose();
        if (o.material instanceof T.Material) o.material.dispose();
      }
    });
    this.navOverlay.clear();
  }
  private clearNavSimSignature() {
    this.navSimSig = '';
    this.navSimBase = '';
  }
  private drawPlaytestNavOverlay() {
    const s = this.session;
    const clear = () => {
      if (this.navOverlay.children.length) this.clearNavOverlay();
      this.clearNavSimSignature();
    };
    const allowLocalDebug = s.access.can('developer.debug') || s.access.can('developer.ai.inspect');
    const allowHostedDebug = Boolean(s.remote?.canInspectAi() && this.diagnosticNavOverlay?.hosted);
    if (!s.sim?.isAuthoritative && allowHostedDebug) {
      if (!s.navDebug || this.controls.dragging) {
        clear();
        return;
      }
      const nav = this.diagnosticNavOverlay?.navigation;
      if (!nav) {
        clear();
        return;
      }
      const pts = nav.remainingPath && nav.remainingPath.length > 0 ? nav.remainingPath : nav.path;
      const dest = nav.destination;
      const sig = `hosted:${this.diagnosticNavOverlay?.entityId}:${nav.status}:${pts.length}:${nav.waypoint}:${dest ? `${dest.x.toFixed(1)},${dest.y.toFixed(1)},${dest.z.toFixed(1)}` : '-'}:${nav.failureReason ?? ''}`;
      if (sig === this.navSimSig) return;
      this.navSimSig = sig;
      this.navSimBase = sig;
      this.clearNavOverlay();
      const color =
        nav.status === 'moving'
          ? 0x7dd968
          : nav.status === 'pending'
            ? 0xff9f43
            : nav.status === 'failed'
              ? 0xef4444
              : 0x9ca3af;
      const opacity = nav.status === 'moving' || nav.status === 'failed' ? 0.95 : nav.status === 'pending' ? 0.85 : 0.45;
      const addLoop = (points: T.Vector3[], c: number, op: number, order: number) => {
        const loop = new T.LineLoop(
          new T.BufferGeometry().setFromPoints(points),
          new T.LineBasicMaterial({ color: c, transparent: true, opacity: op, depthTest: false }),
        );
        loop.renderOrder = order;
        this.navOverlay.add(loop);
      };
      const addDiamond = (cx: number, cy: number, cz: number, r: number, c: number, op: number, order: number) => {
        addLoop(
          [
            new T.Vector3(cx + r, cy, cz),
            new T.Vector3(cx, cy, cz + r),
            new T.Vector3(cx - r, cy, cz),
            new T.Vector3(cx, cy, cz - r),
          ],
          c,
          op,
          order,
        );
      };
      if (pts.length >= 2) {
        const line = new T.Line(
          new T.BufferGeometry().setFromPoints(pts.map((p) => new T.Vector3(p.x, p.y + 0.15, p.z))),
          new T.LineBasicMaterial({ color, transparent: true, opacity, depthTest: false }),
        );
        line.renderOrder = 11;
        this.navOverlay.add(line);
      }
      if (pts.length > 0) {
        const wp = pts[0];
        addDiamond(wp.x, wp.y + 0.18, wp.z, 0.32, 0x5ad1ff, 1, 12);
      }
      if (dest) {
        const ring: T.Vector3[] = [];
        for (let i = 0; i < 16; i++) {
          const a = (i * Math.PI) / 8;
          ring.push(new T.Vector3(dest.x + Math.cos(a) * 0.35, dest.y + 0.15, dest.z + Math.sin(a) * 0.35));
        }
        addLoop(ring, color, opacity, 11);
        if (nav.status === 'failed') addDiamond(dest.x, dest.y + 0.17, dest.z, 0.62, 0xef4444, 1, 12);
      }
      return;
    }
    if (!s.navDebug || !allowLocalDebug) {
      clear();
      return;
    }
    if (this.controls.dragging) {
      clear();
      return;
    }
    try {
      const sim = s.sim;
      const director = sim?.navDirector;
      if (!sim || !director) {
        clear();
        return;
      }
      // Focus: the Tab-targeted entity when it has a director state, otherwise
      // the first active agents (bounded to 8 paths).
      const drawn: NavAgentState[] = [];
      const focusId = this.diagnosticNavOverlay?.entityId || s.targetId;
      const focus = focusId ? director.state(focusId) : undefined;
      if (focus) {
        drawn.push(focus);
      } else {
        const nodes = sim.scene?.nodes;
        if (nodes) {
          for (const id of nodes.keys()) {
            if (drawn.length >= 8) break;
            const st = director.state(id);
            if (!st) continue;
            if (st.status === 'pending' || st.status === 'moving' || st.status === 'failed')
              drawn.push(st);
          }
        }
      }
      const destKey = (st: NavAgentState) =>
        st.destination
          ? `${st.destination.x.toFixed(2)},${st.destination.y.toFixed(2)},${st.destination.z.toFixed(2)}`
          : '-';
      const baseSig = `sim:${drawn
        .map(
          (st) =>
            `${st.entityId}:${st.status}:${st.path.length}:${destKey(st)}:${st.failureReason ?? ''}`,
        )
        .join('|')}`;
      const sig = `${baseSig}#${drawn.map((st) => st.waypoint).join(',')}`;
      if (sig === this.navSimSig) return;
      const now = performance.now();
      const moving = drawn.some((st) => st.status === 'moving');
      // Waypoint drift while moving is throttled to 100 ms; agent set / status /
      // path length / destination changes rebuild immediately.
      if (this.navSimSig && this.navSimBase === baseSig && moving && now - this.navSimBuild < 100)
        return;
      this.navSimSig = sig;
      this.navSimBase = baseSig;
      this.navSimBuild = now;
      this.clearNavOverlay();
      if (!drawn.length) return;
      const colorFor = (status: NavAgentState['status']) =>
        status === 'moving'
          ? 0x7dd968
          : status === 'pending'
            ? 0xff9f43
            : status === 'failed'
              ? 0xef4444
              : 0x9ca3af;
      const opacityFor = (status: NavAgentState['status']) =>
        status === 'moving' ? 0.95 : status === 'pending' ? 0.85 : status === 'failed' ? 0.95 : 0.35;
      const addLoop = (points: T.Vector3[], color: number, opacity: number, order: number) => {
        const loop = new T.LineLoop(
          new T.BufferGeometry().setFromPoints(points),
          new T.LineBasicMaterial({
            color,
            transparent: true,
            opacity,
            depthTest: false,
          }),
        );
        loop.renderOrder = order;
        this.navOverlay.add(loop);
      };
      const addRing = (
        cx: number,
        cy: number,
        cz: number,
        radius: number,
        color: number,
        opacity: number,
      ) => {
        const pts: T.Vector3[] = [];
        for (let i = 0; i < 16; i++) {
          const a = (i * Math.PI) / 8;
          pts.push(new T.Vector3(cx + Math.cos(a) * radius, cy, cz + Math.sin(a) * radius));
        }
        addLoop(pts, color, opacity, 11);
      };
      const addDiamond = (
        cx: number,
        cy: number,
        cz: number,
        radius: number,
        color: number,
        opacity: number,
        order: number,
      ) => {
        addLoop(
          [
            new T.Vector3(cx + radius, cy, cz),
            new T.Vector3(cx, cy, cz + radius),
            new T.Vector3(cx - radius, cy, cz),
            new T.Vector3(cx, cy, cz - radius),
          ],
          color,
          opacity,
          order,
        );
      };
      for (const st of drawn) {
        const color = colorFor(st.status);
        const opacity = opacityFor(st.status);
        const pathLen = st.path.length;
        if (pathLen > 0) {
          const wi = Math.max(0, Math.min(st.waypoint, pathLen - 1));
          // Remaining path from the active waypoint onward, lifted +0.15.
          if (pathLen - wi >= 2) {
            const pts: T.Vector3[] = [];
            for (let i = wi; i < pathLen; i++) {
              const p = st.path[i];
              pts.push(new T.Vector3(p.x, p.y + 0.15, p.z));
            }
            const line = new T.Line(
              new T.BufferGeometry().setFromPoints(pts),
              new T.LineBasicMaterial({ color, transparent: true, opacity, depthTest: false }),
            );
            line.renderOrder = 11;
            this.navOverlay.add(line);
          }
          // Active waypoint highlight (distinct cyan diamond).
          const wp = st.path[wi];
          addDiamond(wp.x, wp.y + 0.18, wp.z, 0.32, 0x5ad1ff, 1, 12);
        }
        const dest = st.destination;
        if (dest) {
          addRing(dest.x, dest.y + 0.15, dest.z, 0.35, color, opacity);
          if (st.status === 'failed') {
            // Emphasised red diamond at the failed destination.
            addDiamond(dest.x, dest.y + 0.17, dest.z, 0.62, 0xef4444, 1, 12);
          }
        }
      }
    } catch {
      // Playtest transitions can dispose the simulation underneath us; never
      // let navigation diagnostics break the frame.
      clear();
    }
  }
  /**
   * Record the tile keys `nav.requestTilesAround(x, z, radius)` enqueues so
   * the overlay can approximate the scheduler's pending set (there is no queue
   * reader on the Nav public API).
   */
  private trackRequestedTiles(x: number, z: number, radius: number): void {
    const r = Math.max(0, radius);
    const r2 = r * r + 1e-9;
    const minTx = Math.floor((x - r) / NAV_TILE);
    const maxTx = Math.floor((x + r) / NAV_TILE);
    const minTz = Math.floor((z - r) / NAV_TILE);
    const maxTz = Math.floor((z + r) / NAV_TILE);
    for (let tz = minTz; tz <= maxTz; tz++) {
      const zMin = tz * NAV_TILE;
      const zMax = zMin + NAV_TILE;
      const cz = z < zMin ? zMin : z > zMax ? zMax : z;
      const dz = z - cz;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const xMin = tx * NAV_TILE;
        const xMax = xMin + NAV_TILE;
        const cx = x < xMin ? xMin : x > xMax ? xMax : x;
        const dx = x - cx;
        if (dx * dx + dz * dz > r2) continue;
        this.navPendingKeys.add(tileKey(tx, tz));
      }
    }
  }
  private drawNavOverlay() {
    const s = this.session;
    if (s.sim) {
      // Playtest overlay: editor rebuild state is reset so re-entering editor
      // rebuilds from scratch.
      this.navSig = '';
      this.drawPlaytestNavOverlay();
      return;
    }
    this.clearNavSimSignature();
    const show = !s.sim && s.navDebug && s.access.can('developer.debug');
    if (!show) {
      if (this.navOverlay.children.length) {
        this.clearNavOverlay();
        this.navSig = '';
      }
      return;
    }
    if (this.controls.dragging) {
      if (this.navOverlay.children.length) {
        this.clearNavOverlay();
        this.navSig = '';
      }
      return;
    }
    // Keep the same Nav across geometry edits (only recreate when the zone
    // itself changes); geometry invalidations drop stale tiles and bump the
    // service revision.
    if (this.navZone !== s.zone || !this.nav) {
      this.nav?.dispose();
      this.nav = createNav({ zone: s.zone, scene: s.scene }, { generation: 'auto' });
      this.navZone = s.zone;
      this.navRev = s.history.revision;
      this.navConnectivity = undefined;
      this.navConnectivityProfile = '';
      this.navPendingKeys.clear();
      this.navCorridorStatus = 'none';
      this.navSig = '';
    } else if (s.history.revision !== this.navRev) {
      try {
        this.nav.invalidateGeometry();
      } catch {
        // Overlay diagnostics must never break the frame.
      }
      this.navRev = s.history.revision;
      this.navPendingKeys.clear();
      this.navSig = '';
    }
    const nav = this.nav;
    // Drain a small slice of the scheduler queue per frame (<= ~2 ms).
    try {
      nav.tick(2);
    } catch {
      // tick is documented never to throw; keep the overlay defensive anyway.
    }
    const focus = this.rig.focus;
    const { tx: focusTx, tz: focusTz } = tileCoordAt(focus.x, focus.z);
    const hardSig = `${s.zone.id}:${s.history.revision}:${s.navProfile}:${s.selected}:${nav.revision}:${nav.blockerRevision}`;
    const sig = `${hardSig}:${focusTx}:${focusTz}:${nav.pending()}:${this.navCorridorStatus}`;
    if (sig === this.navSig) return;
    const now = performance.now();
    // Focus-tile / pending / corridor drift is throttled to one rebuild per
    // 250 ms; profile / revision / blocker / selection / zone changes rebuild
    // immediately via the hard-signature prefix.
    if (this.navSig.startsWith(hardSig + ':') && now - this.navBuild < 250) return;
    this.navSig = sig;
    this.navBuild = now;
    this.clearNavOverlay();
    // Enqueue-only low-priority request: never stall the frame on builds.
    nav.requestTilesAround(focus.x, focus.z, 40, 0);
    this.trackRequestedTiles(focus.x, focus.z, 40);
    const p = profile(s.navProfile);
    if (!this.navConnectivity || this.navConnectivityProfile !== s.navProfile) {
      this.navConnectivity = new ConnectivityCache(p);
      this.navConnectivityProfile = s.navProfile;
    }
    this.navConnectivity.sync(nav.revision);
    const cache = this.navConnectivity;
    const teal = new T.Color(0x35d0ba);
    const green = new T.Color(0x7dd968);
    const red = new T.Color(0xb34141);
    const pos: number[] = [];
    const col: number[] = [];
    const half = NAV_CELL / 2;
    const columns = TILE_COLUMNS * TILE_COLUMNS;
    const maxQuads = 40000;
    let quads = 0;

    surface: for (let tz = focusTz - 3; tz <= focusTz + 3; tz++) {
      for (let tx = focusTx - 3; tx <= focusTx + 3; tx++) {
        const tile = nav.tileAt((tx + 0.5) * NAV_TILE, (tz + 0.5) * NAV_TILE);
        if (!tile) continue;
        for (let c = 0; c < columns; c++) {
          const n = spanCount(tile, c);
          if (!n) continue;
          const x0 = columnX(tile, c) - half;
          const x1 = x0 + NAV_CELL;
          const z0 = columnZ(tile, c) - half;
          const z1 = z0 + NAV_CELL;
          for (let i = 0; i < n; i++) {
            if (quads >= maxQuads) break surface;
            const floor = spanFloor(tile, c, i);
            const ceiling = spanCeiling(tile, c, i);
            const clearance = spanClearanceAtHeight(tile, c, i, p.height);
            const slope = spanSlopeDeg(tile, c, i);
            const valid = slope <= p.maxSlope && ceiling - floor >= p.height && clearance >= p.radius;
            const color = valid ? (Math.round(floor * 2) % 2 === 0 ? teal : green) : red;
            const y = floor + 0.03;
            pos.push(x0, y, z0, x0, y, z1, x1, y, z1, x0, y, z0, x1, y, z1, x1, y, z0);
            for (let k = 0; k < 6; k++) col.push(color.r, color.g, color.b);
            quads++;
          }
        }
      }
    }
    if (quads > 0) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
      geo.setAttribute('color', new T.Float32BufferAttribute(col, 3));
      const mesh = new T.Mesh(
        geo,
        new T.MeshBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: 0.55,
          depthWrite: false,
          side: T.DoubleSide,
        }),
      );
      mesh.renderOrder = 10;
      this.navOverlay.add(mesh);
    }

    const edges: number[] = [];
    for (let tz = focusTz - 3; tz <= focusTz + 3; tz++) {
      for (let tx = focusTx - 3; tx <= focusTx + 3; tx++) {
        const tile = nav.tileAt((tx + 0.5) * NAV_TILE, (tz + 0.5) * NAV_TILE);
        if (!tile) continue;
        let low = Infinity;
        for (let c = 0; c < columns; c++) {
          const n = spanCount(tile, c);
          for (let i = 0; i < n; i++) {
            const f = spanFloor(tile, c, i);
            if (f < low) low = f;
          }
        }
        const y = (Number.isFinite(low) ? low : 0) + 0.06;
        const x0 = tx * NAV_TILE;
        const x1 = x0 + NAV_TILE;
        const z0 = tz * NAV_TILE;
        const z1 = z0 + NAV_TILE;
        edges.push(
          x0,
          y,
          z0,
          x1,
          y,
          z0,
          x1,
          y,
          z0,
          x1,
          y,
          z1,
          x1,
          y,
          z1,
          x0,
          y,
          z1,
          x0,
          y,
          z1,
          x0,
          y,
          z0,
        );
      }
    }
    if (edges.length) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(edges, 3));
      const lines = new T.LineSegments(
        geo,
        new T.LineBasicMaterial({
          color: 0xffdc78,
          transparent: true,
          opacity: 0.8,
          depthTest: false,
        }),
      );
      lines.renderOrder = 10;
      this.navOverlay.add(lines);
    }

    // Portal crossings between adjacent built tiles in the focus ring: short
    // segments perpendicular to the shared edge, colour-coded by edge axis.
    const PORTAL_SEGMENT_CAP = 2000;
    const portalPos: number[] = [];
    const portalCol: number[] = [];
    const portalXColor = new T.Color(0x5ad1ff);
    const portalZColor = new T.Color(0xd17dff);
    let portalSegments = 0;
    portal: for (let tz = focusTz - 3; tz <= focusTz + 3; tz++) {
      for (let tx = focusTx - 3; tx <= focusTx + 3; tx++) {
        const tile = nav.tileAt((tx + 0.5) * NAV_TILE, (tz + 0.5) * NAV_TILE);
        if (!tile) continue;
        for (let axisIdx = 0; axisIdx < 2; axisIdx++) {
          const axis: 'x' | 'z' = axisIdx === 0 ? 'x' : 'z';
          const ntx = axis === 'x' ? tx + 1 : tx;
          const ntz = axis === 'z' ? tz + 1 : tz;
          const neighbor = nav.tileAt((ntx + 0.5) * NAV_TILE, (ntz + 0.5) * NAV_TILE);
          if (!neighbor) continue;
          let crossings: ReturnType<ConnectivityCache['crossings']>;
          try {
            crossings = cache.crossings(tile, neighbor, axis);
          } catch {
            continue;
          }
          const tint = axis === 'x' ? portalXColor : portalZColor;
          for (const cr of crossings) {
            if (portalSegments >= PORTAL_SEGMENT_CAP) break portal;
            const y = cr.sample.y + 0.05;
            if (axis === 'x') {
              portalPos.push(cr.sample.x - 0.3, y, cr.sample.z, cr.sample.x + 0.3, y, cr.sample.z);
            } else {
              portalPos.push(cr.sample.x, y, cr.sample.z - 0.3, cr.sample.x, y, cr.sample.z + 0.3);
            }
            portalCol.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b);
            portalSegments++;
          }
        }
      }
    }
    if (portalPos.length) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(portalPos, 3));
      geo.setAttribute('color', new T.Float32BufferAttribute(portalCol, 3));
      const lines = new T.LineSegments(
        geo,
        new T.LineBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: 0.9,
          depthTest: false,
        }),
      );
      lines.renderOrder = 11;
      this.navOverlay.add(lines);
    }

    // Pending tiles (diagnostic approximation: requested locally, not yet built).
    const pendingPos: number[] = [];
    for (const key of this.navPendingKeys) {
      const sep = key.indexOf(',');
      const tx = Number(key.slice(0, sep));
      const tz = Number(key.slice(sep + 1));
      if (!Number.isInteger(tx) || !Number.isInteger(tz)) continue;
      if (nav.tileAt((tx + 0.5) * NAV_TILE, (tz + 0.5) * NAV_TILE)) {
        this.navPendingKeys.delete(key);
        continue;
      }
      const x0 = tileWorldX(tx);
      const x1 = x0 + NAV_TILE;
      const z0 = tileWorldZ(tz);
      const z1 = z0 + NAV_TILE;
      const y = focus.y - 0.5;
      pendingPos.push(
        x0,
        y,
        z0,
        x1,
        y,
        z0,
        x1,
        y,
        z0,
        x1,
        y,
        z1,
        x1,
        y,
        z1,
        x0,
        y,
        z1,
        x0,
        y,
        z1,
        x0,
        y,
        z0,
      );
    }
    if (pendingPos.length) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(pendingPos, 3));
      const lines = new T.LineSegments(
        geo,
        new T.LineBasicMaterial({
          color: 0xfacc15,
          transparent: true,
          opacity: 0.35,
          depthTest: false,
        }),
      );
      lines.renderOrder = 10;
      this.navOverlay.add(lines);
    }

    // Dynamic query-time blockers as translucent red boxes.
    let blockerList: BlockerBounds[] = [];
    try {
      blockerList = nav.blockers();
    } catch {
      blockerList = [];
    }
    for (const b of blockerList) {
      const w = Math.abs(b.maxX - b.minX);
      const h = Math.abs(b.maxY - b.minY);
      const d = Math.abs(b.maxZ - b.minZ);
      if (!Number.isFinite(w + h + d) || w <= 0 || h <= 0 || d <= 0) continue;
      const box = new T.Mesh(
        new T.BoxGeometry(w, h, d),
        new T.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.35,
          depthWrite: false,
        }),
      );
      box.position.set((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2);
      box.renderOrder = 10;
      this.navOverlay.add(box);
    }

    this.navCorridorStatus = 'none';
    const from = s.zone.spawns.start;
    const to = s.current ? s.scene.position(s.current.id) : undefined;
    if (from && to && Math.hypot(to.x - from.x, to.z - from.z) > 2) {
      const res = nav.findPath(from, to, s.navProfile);
      const pathColor =
        res.status === 'complete' ? 0xffe066 : res.status === 'partial' ? 0xff9f43 : 0xef4444;
      if (res.points.length >= 2) {
        const pts = res.points.map((pt) => new T.Vector3(pt.x, pt.y + 0.08, pt.z));
        const line = new T.Line(
          new T.BufferGeometry().setFromPoints(pts),
          new T.LineBasicMaterial({ color: pathColor, depthTest: false }),
        );
        line.renderOrder = 11;
        this.navOverlay.add(line);
      }
      const ring = (pt: Point) => {
        const pts: T.Vector3[] = [];
        for (let i = 0; i < 16; i++) {
          const a = (i * Math.PI) / 8;
          pts.push(new T.Vector3(pt.x + Math.cos(a) * 0.28, pt.y + 0.08, pt.z + Math.sin(a) * 0.28));
        }
        const loop = new T.LineLoop(
          new T.BufferGeometry().setFromPoints(pts),
          new T.LineBasicMaterial({
            color: pathColor,
            transparent: true,
            opacity: 0.9,
            depthTest: false,
          }),
        );
        loop.renderOrder = 11;
        this.navOverlay.add(loop);
      };
      const first = res.points[0] ?? from;
      const last = res.points[res.points.length - 1] ?? to;
      ring(first);
      if (last !== first) ring(last);

      // Hierarchical tile corridor + level route (diagnostic, must never throw).
      let corridor: CorridorResult | undefined;
      try {
        corridor = nav.corridorFor(from, to, s.navProfile);
      } catch {
        corridor = undefined;
      }
      if (corridor) {
        this.navCorridorStatus = corridor.status;
        const corridorColor =
          corridor.status === 'found' ? 0xffc857 : corridor.status === 'blocked' ? 0xe05252 : 0xff9f43;
        const corridorPos: number[] = [];
        for (const cell of corridor.corridor) {
          const tile = nav.tileAt((cell.tx + 0.5) * NAV_TILE, (cell.tz + 0.5) * NAV_TILE);
          if (!tile) continue;
          let low = Infinity;
          for (let c = 0; c < columns; c++) {
            const n = spanCount(tile, c);
            for (let i = 0; i < n; i++) {
              const f = spanFloor(tile, c, i);
              if (f < low) low = f;
            }
          }
          const y = (Number.isFinite(low) ? low : 0) + 0.02;
          const x0 = tileWorldX(cell.tx);
          const x1 = x0 + NAV_TILE;
          const z0 = tileWorldZ(cell.tz);
          const z1 = z0 + NAV_TILE;
          corridorPos.push(x0, y, z0, x0, y, z1, x1, y, z1, x0, y, z0, x1, y, z1, x1, y, z0);
        }
        if (corridorPos.length) {
          const geo = new T.BufferGeometry();
          geo.setAttribute('position', new T.Float32BufferAttribute(corridorPos, 3));
          const mesh = new T.Mesh(
            geo,
            new T.MeshBasicMaterial({
              color: corridorColor,
              transparent: true,
              opacity: 0.22,
              depthTest: false,
              depthWrite: false,
              side: T.DoubleSide,
            }),
          );
          mesh.renderOrder = 10;
          this.navOverlay.add(mesh);
        }
        const levelPos: number[] = [];
        const diamond = 1.4;
        for (const item of corridor.levels) {
          const tile = nav.tileAt((item.tx + 0.5) * NAV_TILE, (item.tz + 0.5) * NAV_TILE);
          if (!tile) continue;
          let levelFloor: number | undefined;
          try {
            levelFloor = cache.levels(tile)[item.level]?.floor;
          } catch {
            levelFloor = undefined;
          }
          if (levelFloor === undefined || !Number.isFinite(levelFloor)) continue;
          const cx = tileWorldX(item.tx) + NAV_TILE / 2;
          const cz = tileWorldZ(item.tz) + NAV_TILE / 2;
          const y = levelFloor + 0.05;
          levelPos.push(
            cx + diamond,
            y,
            cz,
            cx,
            y,
            cz + diamond,
            cx,
            y,
            cz + diamond,
            cx - diamond,
            y,
            cz,
            cx - diamond,
            y,
            cz,
            cx,
            y,
            cz - diamond,
            cx,
            y,
            cz - diamond,
            cx + diamond,
            y,
            cz,
          );
        }
        if (levelPos.length) {
          const geo = new T.BufferGeometry();
          geo.setAttribute('position', new T.Float32BufferAttribute(levelPos, 3));
          const levels = new T.LineSegments(
            geo,
            new T.LineBasicMaterial({
              color: corridorColor,
              transparent: true,
              opacity: 0.95,
              depthTest: false,
            }),
          );
          levels.renderOrder = 11;
          this.navOverlay.add(levels);
        }
      }
    }
    this.navSig = `${hardSig}:${focusTx}:${focusTz}:${nav.pending()}:${this.navCorridorStatus}`;
  }
  private editorSphereGizmo(fillMat: T.Material, wireMat: T.Material, renderOrder = 2): T.Group {
    const group = new T.Group();
    const fill = new T.Mesh(this.triggerFillGeo, fillMat);
    const wire = new T.Mesh(this.triggerWireGeo, wireMat);
    fill.renderOrder = renderOrder;
    wire.renderOrder = renderOrder + 1;
    fill.frustumCulled = false;
    wire.frustumCulled = false;
    group.add(fill, wire);
    return group;
  }
  private syncEditorGizmos(s: Session) {
    this.editorGizmoHits = [];
    if (s.sim) {
      this.editorGizmos.visible = false;
      return;
    }
    this.editorGizmos.visible = true;
    const seen = new Set<string>();
    const acquire = (key: string, build: () => T.Object3D) => {
      let group = this.editorGizmoPool.get(key);
      if (!group) {
        group = build();
        this.editorGizmoPool.set(key, group);
        this.editorGizmos.add(group);
      }
      group.visible = true;
      seen.add(key);
      return group;
    };
    for (const e of s.zone.entities) {
      if ((!e.spawner && !e.respawnPool && !e.trigger) || !s.scene.nodes.has(e.id)) continue;
      const p = s.scene.position(e.id);
      const trigger = typeof e.trigger === 'number' && e.trigger > 0 ? e.trigger * s.scene.world.get(e.id)!.getMaxScaleOnAxis() : 0;
      if (trigger > 0) {
        const g = acquire('trigger:' + e.id, () =>
          this.editorSphereGizmo(this.triggerFillMat, this.triggerWireMat),
        );
        g.position.set(p.x, p.y, p.z);
        g.scale.setScalar(trigger);
        this.editorGizmoHits.push({
          id: e.id,
          center: new T.Vector3(p.x, p.y, p.z),
          radius: trigger,
        });
      }
      if (e.spawner) {
        const sp = e.spawner;
        const npc = sp.kind === 'npc';
        const radius = typeof sp.radius === 'number' && sp.radius > 0 ? sp.radius : 0;
        const g = acquire(`spawner:${sp.kind}:${radius > 0 ? 'sphere' : 'marker'}:${e.id}`, () => {
          const group = new T.Group();
          if (radius > 0) {
            group.add(
              this.editorSphereGizmo(
                npc ? this.spawnerNpcFillMat : this.spawnerLootFillMat,
                npc ? this.spawnerNpcWireMat : this.spawnerLootWireMat,
                2,
              ),
            );
          }
          const marker = new T.Mesh(
            this.spawnerMarkerGeo,
            npc ? this.spawnerNpcMarkerMat : this.spawnerLootMarkerMat,
          );
          marker.position.y = 0.45;
          marker.renderOrder = 6;
          marker.frustumCulled = false;
          group.add(marker);
          return group;
        });
        g.position.set(p.x, p.y, p.z);
        if (radius > 0) {
          const sphere = g.children[0];
          sphere.scale.setScalar(radius);
          this.editorGizmoHits.push({
            id: e.id,
            center: new T.Vector3(p.x, p.y, p.z),
            radius,
          });
        }
        this.editorGizmoHits.push({
          id: e.id,
          center: new T.Vector3(p.x, p.y + 0.45, p.z),
          radius: 0.8,
        });
      }
      if (typeof e.respawnPool === 'string' && e.respawnPool.trim()) {
        const g = acquire('respawn:' + e.id, () => {
          const marker = new T.Mesh(this.respawnGeo, this.respawnMat);
          marker.position.y = 0.5;
          marker.renderOrder = 6;
          marker.frustumCulled = false;
          return marker;
        });
        g.position.set(p.x, p.y, p.z);
        this.editorGizmoHits.push({
          id: e.id,
          center: new T.Vector3(p.x, p.y + 0.5, p.z),
          radius: 0.75,
        });
      }
    }
    for (const [key, group] of this.editorGizmoPool) {
      if (seen.has(key)) continue;
      this.editorGizmos.remove(group);
      this.editorGizmoPool.delete(key);
    }
  }
  private pickEditorGizmo(): string | undefined {
    if (this.session.sim || !this.editorGizmoHits.length) return undefined;
    const { origin, direction } = this.ray.ray;
    let best: { id: string; dist: number } | undefined;
    for (const hit of this.editorGizmoHits) {
      const ox = origin.x - hit.center.x;
      const oy = origin.y - hit.center.y;
      const oz = origin.z - hit.center.z;
      const b = ox * direction.x + oy * direction.y + oz * direction.z;
      const c = ox * ox + oy * oy + oz * oz - hit.radius * hit.radius;
      const disc = b * b - c;
      if (disc < 0) continue;
      const root = Math.sqrt(disc);
      let t = -b - root;
      if (t < 0) t = -b + root;
      if (t < 0) continue;
      if (!best || t < best.dist) best = { id: hit.id, dist: t };
    }
    return best?.id;
  }
  private overlays() {
    const s = this.session,
      t = s.zone.terrain;
    const selDungeon =
      !s.sim &&
      !s.placement &&
      s.dungeonSelection?.kind === 'section' &&
      s.access.can('editor.entities') &&
      ['select', 'move', 'resize', 'rotate'].includes(s.dungeonTool)
        ? s.dungeonSelection
        : undefined;
    const dungeonNode = selDungeon ? s.scene.nodes.get(selDungeon.entityId) : undefined;
    const dungeonSec = dungeonNode?.dungeon?.sections.find((x) => x.id === selDungeon?.id);
    const dungeonMat = selDungeon ? s.scene.world.get(selDungeon.entityId) : undefined;

    if (selDungeon && dungeonSec && dungeonMat) {
      const sameTarget =
        this.controlledDungeon?.entityId === selDungeon.entityId &&
        this.controlledDungeon?.sectionId === selDungeon.id &&
        this.controlledDungeon?.startSec === dungeonSec;
      if (!sameTarget && !this.controls.dragging) {
        this.controlled = undefined;
        this.controlledDungeon = {
          entityId: selDungeon.entityId,
          sectionId: selDungeon.id,
          startSec: dungeonSec,
          entityMatrix: dungeonMat.clone(),
          invEntityMatrix: dungeonMat.clone().invert(),
        };
        const localM = new T.Matrix4().compose(
          new T.Vector3(dungeonSec.position.x, dungeonSec.position.y, dungeonSec.position.z),
          new T.Quaternion().setFromAxisAngle(
            new T.Vector3(0, 1, 0),
            ((dungeonSec.yaw ?? 0) * Math.PI) / 180,
          ),
          new T.Vector3(1, 1, 1),
        );
        localM
          .premultiply(dungeonMat)
          .decompose(this.pivot.position, this.pivot.quaternion, this.pivot.scale);
        this.controls.enabled = true;
        this.controls.attach(this.pivot);
      }
      const mode =
        s.dungeonTool === 'resize' ? 'scale' : s.dungeonTool === 'rotate' ? 'rotate' : 'translate';
      this.controls.setMode(mode);
      this.controls.setTranslationSnap(s.snap ? 1 : null);
      this.controls.setRotationSnap(s.snap ? Math.PI / 12 : null);
      this.controls.setScaleSnap(s.snap ? 0.25 : null);
    } else {
      if (this.controlledDungeon) {
        this.controlledDungeon = undefined;
        this.controls.detach();
        this.controls.enabled = false;
      }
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
        this.controls.setScaleSnap(null);
      }
    }
    this.drawDungeonOverlay();
    this.drawNavOverlay();
    this.syncEditorGizmos(s);
    const brush = s.shelf === 'Terrain',
      placing = !!s.placement;
    const p =
      brush || placing
        ? this.pointer
        : s.current && !s.dungeonSelection
          ? s.scene.position(s.selected)
          : undefined;
    this.ghost.visible = !!p && placing && !s.sim;
    this.circle.visible = !!p && !s.sim;
    if (s.sim) {
      if (s.runtimePlacement && this.pointer) {
        const rp = s.runtimePlacement;
        const prefab = s.active.prefabs[rp.prefab];
        if (prefab?.nodes?.length) {
          const key = `runtime:${rp.prefab}`;
          if (this.ghostSource !== key) {
            this.ghost.clear();
            this.ghostSource = key;
            const groups = new Map<string, T.Group>();
            for (const e of prefab.nodes) {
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
          const dist = Math.hypot(this.pointer.x - s.sim.player.x, this.pointer.z - s.sim.player.z);
          const land = s.active.terrain.sample(this.pointer.x, this.pointer.z);
          const valid = dist <= rp.range && (!land || land.slope <= 38);
          this.ghostMat.color.setHex(valid ? 0x6ee7b7 : 0xf87171);
          this.ghost.position.set(this.pointer.x, this.pointer.y, this.pointer.z);
          this.ghost.rotation.y = (rp.yaw * Math.PI) / 180;
          this.ghost.scale.setScalar(1);
          this.ghost.visible = true;
        } else {
          this.ghost.visible = false;
        }
      } else {
        this.ghost.visible = false;
      }
      const target = s.targetId ? s.graph.nodes.get(s.targetId) : undefined;
      if (s.targetId && !target) {
        s.setTarget('');
      }
      if (!target || !s.graph.enabled.has(target.id)) {
        this.targetRing.visible = false;
        this.targetOutline.clear();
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
        this.targetOutline.update(this.visuals.visualKey(target.id), obj);
        this.targetOutline.setColor(hex);
      } else {
        this.targetOutline.clear();
      }
      return;
    }
    this.targetRing.visible = false;
    this.targetOutline.hide();
    if (!p) return;
    if (placing) {
      this.ghostMat.color.setHex(0xffda89);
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
      s.remote?.cancelMovement();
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
    const renderZone = s.sim ? a : s.authoringRenderZone();
    if (
      this.zone !== a ||
      this.terrain !== a.terrain ||
      this.library !== renderZone.library ||
      this.assets !== renderZone.assets
    ) {
      this.release();
      this.zone = a;
      this.terrain = a.terrain;
      this.library = renderZone.library;
      this.assets = renderZone.assets;
      this.atlas = new Atlas(renderZone.library, this.report);
      this.landscape = new Landscape(this.scene, renderZone, this.atlas);
      this.landscape.applySettings(this.settings.graphics);
      this.visuals = new Visuals(
        renderZone,
        this.atlas,
        this.report,
        this.presentation.providers,
        this.models,
      );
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
    const nextAnimated = new Set<string>();
    const perfNow = performance.now();
    if (s.remote) {
      for (const [entityId, anim] of s.remote.entityAnimations) {
        if (!anim.active || !anim.clip) continue;
        nextAnimated.add(entityId);
        const receivedAt = s.remote.entityAnimationTimestamps.get(entityId) ?? perfNow;
        const speed = anim.speed ?? 1;
        const drift =
          anim.playing && !anim.hold ? Math.max(0, (perfNow - receivedAt) / 1000) * speed : 0;
        const phase =
          anim.hold || anim.phase === undefined ? undefined : anim.phase + drift;
        this.visuals.setEntityAnimation(entityId, {
          state: anim.clip,
          revision: anim.revision,
          loop: anim.loop,
          playing: anim.playing,
          hold: anim.hold,
          speed: anim.speed,
          ...(phase !== undefined ? { phase } : {}),
          fadeIn: anim.fade,
        });
      }
    } else if (s.sim?.isAuthoritative) {
      for (const snap of s.sim.getActiveAnimations()) {
        if (!snap.active || !snap.stateId) continue;
        nextAnimated.add(snap.entityId);
        this.visuals.setEntityAnimation(snap.entityId, {
          state: snap.stateId,
          revision: snap.revision,
          loop: snap.loop,
          playing: snap.playing,
          hold: snap.hold,
          speed: snap.speed,
          ...(snap.hold || snap.phaseOmitted ? {} : { phase: snap.phase }),
          fadeIn: snap.fadeIn,
        });
      }
    }
    for (const prevId of this.syncedAnimatedEntities) {
      if (!nextAnimated.has(prevId)) {
        this.visuals.setEntityAnimation(prevId, undefined);
      }
    }
    this.syncedAnimatedEntities = nextAnimated;
    this.visuals.sync(s.graph, this.time, s.remote?.presentation.nodeSamples());
    this.visuals.clearSightline(this.camera.position, s.sim ? this.avatar.position : undefined);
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
      let navStats = '';
      const navDirector = s.sim?.navDirector;
      if (navDirector) {
        try {
          const ds = navDirector.stats();
          const activeAgents = ds.pendingAgents + ds.movingAgents;
          navStats = ` · nav ${activeAgents}/${ds.agents} agents · ${ds.pendingAgents} pending · ${ds.navPending} queued · ${ds.nav.mode}`;
          const targetId = s.targetId;
          const target = targetId ? navDirector.state(targetId) : undefined;
          if (target) {
            const label = s.sim?.scene?.nodes.get(targetId)?.name || targetId;
            const reason = target.failureReason ? ` ${target.failureReason}` : '';
            navStats += ` · [${label}] ${target.status} wp${target.waypoint}/${target.path.length} repl${target.replans}${reason}`;
          }
        } catch {
          navStats = '';
        }
      }
      s.stats = `${Math.round(1000 / ms)} fps · ${ms.toFixed(1)} ms · ${info.calls} draws · ${info.triangles.toLocaleString()} tris · ${visible}/${chunks.size} chunks · ${s.graph.nodes.size} entities · ${s.sim?.count ?? 0} scripts · sim ${(s.sim?.timeMS ?? 0).toFixed(2)} ms · Lua ${(s.sim?.luaMS ?? 0).toFixed(2)} ms · mesh ${this.landscape.meshMS.toFixed(1)} ms${navStats}`;
      const net = s.remote?.networkDiagnostics;
      if (net) {
        s.stats += ` · RTT ${net.rttMs.toFixed(0)} ms · jitter ${net.jitterMs.toFixed(1)} ms · buffer ${net.bufferMs.toFixed(0)} ms · inputs ${net.pendingInputs} pending (ack ${net.acknowledged}/${net.sequence}) · correction ${net.correctionMeters.toFixed(3)} m`;
      }
      this.frames = 0;
      this.lastStats = now;
      if (s.consoleOpen) s.notify();
    }
    this.frame = requestAnimationFrame(this.render);
  };
  dispose() {
    this.stopped = true;
    inputArbiter.setMovementReleaseHandler(undefined);
    this.session.projectWorld = undefined;
    this.session.actorPosition = undefined;
    this.session.modelState = undefined;
    this.session.modelStats = undefined;
    cancelAnimationFrame(this.frame);
    this.abort.abort();
    this.resizeObserver.disconnect();
    this.release();
    this.avatarView.dispose();
    for (const view of this.replicas.values()) view.dispose();
    this.replicas.clear();
    this.models.dispose();
    this.controls.dispose();
    this.circle.geometry.dispose();
    this.circle.material.dispose();
    this.triggerFillGeo.dispose();
    this.triggerFillMat.dispose();
    this.triggerWireGeo.dispose();
    this.triggerWireMat.dispose();
    this.spawnerNpcFillMat.dispose();
    this.spawnerNpcWireMat.dispose();
    this.spawnerLootFillMat.dispose();
    this.spawnerLootWireMat.dispose();
    this.spawnerMarkerGeo.dispose();
    this.spawnerNpcMarkerMat.dispose();
    this.spawnerLootMarkerMat.dispose();
    this.respawnGeo.dispose();
    this.respawnMat.dispose();
    this.editorGizmoPool.clear();
    this.targetRing.geometry.dispose();
    this.targetRing.material.dispose();
    this.targetOutline.dispose();
    this.clearDungeonOverlay();
    this.nav?.dispose();
    this.nav = undefined;
    this.navZone = undefined;
    this.navRev = -1;
    this.navSig = '';
    this.clearNavSimSignature();
    this.navSimBuild = 0;
    this.navCorridorStatus = 'none';
    this.navConnectivity = undefined;
    this.navConnectivityProfile = '';
    this.navPendingKeys.clear();
    this.clearNavOverlay();
    this.ghostMat.dispose();
    disposeMeshes(this.avatar);
    disposeMeshes(this.presentation.avatar);
    this.presentation.dispose();
    this.renderer.resetState();
    this.renderer.dispose();
  }
}
