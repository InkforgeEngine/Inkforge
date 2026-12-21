import { Multiplayer, type Gateway, type NetworkTimeouts } from '../multiplayer/client';
import type { DownloadCache } from '../resources/cache';
import type { Route } from '../../Server/packages/shared/protocol';
import type { Network } from '../../Server/packages/shared/network';
import { Resources } from '../resources/resolver';
import { content, importContent } from '../resources/project';
import type { Descriptor } from '../resources/catalog';
import { History, Modes, type Mode, type Grant } from './access';
import { syncLandmarks, type Zone, instance, type Destination } from './world';
import { SceneData, instantiate, type Entity, type Prefab } from './scene';
import { authorEntities, type Operation } from './authoring';
import { surfaceRole } from './materials';
import { Stroke, type Brush, type Point } from './terrain';
import { Simulation } from './simulation';
import type { EngineBridge } from '../scripting/runtime';
export type Shelf = 'Scene' | 'Terrain' | 'Library' | 'Zone' | 'Lua';
type Store = { load(id: string): Promise<Zone>; save(zone: Zone): Promise<void> };
export class Session extends EventTarget {
  history: History;
  saved = 0;
  drafts = new Map<string, { source: string; defaults: string }>();
  applyDrafts() {
    if (!this.drafts.size) return true;
    this.access.edit('editor.scripts');
    const scripts = { ...this.zone.scripts };
    try {
      for (const [id, { source, defaults }] of this.drafts) {
        const props = JSON.parse(defaults);
        if (
          !props ||
          Array.isArray(props) ||
          typeof props !== 'object' ||
          Object.values(props).some((v) => !['boolean', 'number', 'string'].includes(typeof v))
        )
          throw Error(id + ' needs a JSON object of numbers, strings and booleans');
        this.bridge.setGlobal('InkforgeSource', source);
        const err = this.bridge.executeRaw<string | undefined>(
          'local f,err=load(InkforgeSource,"@resource","t",{}); InkforgeSource=nil; return err',
        );
        if (err) throw Error(id + ' · ' + err);
        scripts[id] = { ...scripts[id], source, defaults: props };
      }
      this.drafts.clear();
      this.change('scripts', scripts, 'editor.scripts');
      return true;
    } catch (error) {
      this.error(error);
      return false;
    }
  }
  sim?: Simulation;
  scene: SceneData;
  selected = '';
  shelf: Shelf = 'Scene';
  brush: Brush = {
    tool: 'Raise',
    radius: 3,
    strength: 0.32,
    falloff: 1,
    target: 1,
    material: 0,
    layer: 'base',
  };
  stroke?: Stroke;
  placement?: { prefab: Prefab; ref?: string };
  gizmo: 'translate' | 'rotate' = 'translate';
  snap = false;
  rotation = 0;
  scale = 1;
  consoleOpen = false;
  logs: string[] = [];
  message = '';
  stats = '';
  loading = false;
  version = 0;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    public zone: Zone,
    public access: Modes,
    private bridge: EngineBridge,
    private bootstrap: string,
    private store: Store,
    private resetUI: () => void,
    readonly resources = new Resources(),
    private readonly options: {
      undoLimit?: () => number;
      defaultSnap?: boolean;
      networkTimeouts?: () => NetworkTimeouts;
    } = {},
  ) {
    super();
    this.history = new History(access, options.undoLimit);
    this.snap = options.defaultSnap ?? false;
    this.scene = new SceneData(zone.entities);
    this.run(zone);
  }
  get active() {
    return this.sim?.zone ?? this.zone;
  }
  get graph() {
    return this.sim?.scene ?? this.scene;
  }
  get mode() {
    return this.access.mode;
  }
  get dirty() {
    return this.drafts.size > 0 || this.history.revision !== this.saved || !!this.stroke?.hasChanges;
  }
  get current() {
    return this.scene.nodes.get(this.selected);
  }
  subscribe = (fn: () => void) => {
    this.addEventListener('change', fn);
    return () => this.removeEventListener('change', fn);
  };
  notify = () => {
    this.version++;
    this.dispatchEvent(new Event('change'));
  };
  log = (s: string) => {
    if (!this.access.can('developer.console')) return;
    this.logs = [...this.logs.slice(-199), s];
    if (this.consoleOpen) this.notify();
  };
  toast = (text: string) => {
    this.message = text;
    this.notify();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.message = '';
      this.notify();
    }, 3800);
  };
  error = (e: unknown) => {
    this.log(String(e));
    this.toast(String(e));
  };
  private approvals = new Map<string, string>();
  approved(id: string) {
    return this.approvals.has(id) && this.approvals.get(id) === this.zone.scripts[id]?.source;
  }
  approve(id: string, allow: boolean) {
    this.access.edit('editor.scripts');
    this.access.require('developer.execute');
    if (allow) this.approvals.set(id, this.zone.scripts[id].source);
    else this.approvals.delete(id);
    this.notify();
  }
  private run(zone: Zone, spawn?: Point) {
    this.sim = new Simulation(instance(zone), this.bridge, this.bootstrap, this.log, spawn, {
      side: 'client',
      allowRestricted: (id, script) =>
        zone === this.zone &&
        this.mode === 'playtest' &&
        this.access.can('developer.execute') &&
        this.approvals.get(id) === script.source,
    });
  }
  private stop() {
    this.sim?.dispose();
    this.sim = undefined;
    this.resetUI();
  }
  remote?: Multiplayer;
  connect(gateway: Gateway, route: Route, cache?: DownloadCache, token?: string) {
    if (this.mode !== 'runtime' || this.loading || this.remote)
      throw Error('Return to local runtime to connect');
    this.remote = new Multiplayer(this, gateway, cache, token, this.options.networkTimeouts?.());
    try {
      this.remote.connect(route);
    } catch (e) {
      this.leave();
      throw e;
    }
  }
  join(zone: Zone, spawn: Point, network: Network, interact: (id: string) => void) {
    this.stop();
    return (this.sim = new Simulation(zone, this.bridge, this.bootstrap, this.log, spawn, {
      side: 'client',
      network,
      interact,
    }));
  }
  leave(reason?: string) {
    if (!this.remote) return;
    this.remote.dispose();
    this.remote = undefined;
    this.loading = false;
    this.stop();
    this.run(this.zone);
    if (reason) this.toast(reason);
    else this.notify();
  }
  dispose() {
    this.remote?.dispose();
    this.remote = undefined;
    clearTimeout(this.timer);
    this.stop();
  }
  modeTo(mode: Mode) {
    if (this.remote) return;
    this.finish();
    if (this.mode === 'editor' && !this.applyDrafts()) return;
    this.access.change(mode);
    this.stop();
    if (mode !== 'editor') this.run(this.zone);
    this.notify();
  }
  async transition(dest: Destination) {
    const prior = this.sim;
    if (!prior || this.loading || this.remote) return;
    this.loading = true;
    this.dispatchEvent(new Event('loading'));
    this.notify();
    try {
      const zone = dest.zone === this.zone.id ? this.zone : await this.store.load(dest.zone);
      const point = dest.point ?? zone.spawns[dest.spawn ?? 'start'];
      if (!point || !zone.terrain.inside(point.x, point.z))
        throw Error('Destination spawn missing or outside zone');
      if (this.sim !== prior) return;
      this.stop();
      try {
        this.run(zone, point);
      } catch (err) {
        this.run(this.zone);
        throw err;
      }
      this.dispatchEvent(new Event('loaded'));
    } catch (error) {
      this.error(error);
      this.dispatchEvent(new Event('loaderror'));
    } finally {
      this.loading = false;
      this.notify();
    }
  }
  async save() {
    this.access.edit('editor.save');
    this.finish();
    if (!this.applyDrafts()) return;
    const h = this.history,
      rev = h.revision;
    await this.store.save(this.zone);
    if (h === this.history) {
      this.saved = rev;
      this.toast('Saved ' + this.zone.name);
    }
  }
  replace(zone: Zone, saved = true) {
    this.access.edit('editor.access');
    if (!saved) this.access.edit('editor.terrain');
    const scene = new SceneData(zone.entities);
    this.finish();
    this.drafts.clear();
    this.approvals.clear();
    this.zone = zone;
    this.scene = scene;
    this.selected = '';
    this.placement = undefined;
    this.brush.layer = 'base';
    const firstBase = zone.library.surfaces.findIndex((s) => surfaceRole(s) === 'base');
    this.brush.material = firstBase >= 0 ? firstBase : 0;
    this.history = new History(this.access);
    this.saved = saved ? 0 : -1;
    this.notify();
  }
  select(id: string) {
    this.access.edit('editor.access');
    this.selected = id;
    this.shelf = 'Scene';
    this.placement = undefined;
    this.notify();
  }
  change<
    K extends
      | 'camera'
      | 'environment'
      | 'generator'
      | 'terrain'
      | 'name'
      | 'spawns'
      | 'transitions'
      | 'scripts'
      | 'prefabs'
      | 'library'
      | 'assets',
  >(key: K, value: Zone[K], grant: Grant) {
    this.access.edit(grant);
    const expected: Grant =
      key === 'scripts'
        ? 'editor.scripts'
        : ['terrain', 'camera', 'environment', 'generator', 'name', 'spawns', 'transitions'].includes(
              key,
            )
          ? 'editor.terrain'
          : 'editor.entities';
    this.access.edit(expected);
    const old = this.zone[key];
    const assign = (v: typeof old) => {
      Object.assign(this.zone, { [key]: v });
    };
    this.history.commit({ grant, apply: () => assign(value), revert: () => assign(old) });
    this.notify();
  }
  async mountPack(file: Blob) {
    this.access.edit('editor.entities');
    const { openPack } = await import('../resources/zip');
    const pack = await openPack(file);
    this.access.edit('editor.entities');
    const entries = this.resources.mount(pack);
    this.toast(pack.catalog.id + ' · ' + entries.length + ' resources available');
  }
  async install(d: Descriptor) {
    this.access.edit('editor.entities');
    const zone = this.zone,
      rev = this.history.revision;
    const grant = this.resources.plan(d).some((entry) => entry.kind === 'script')
      ? 'editor.scripts'
      : 'editor.entities';
    this.access.edit(grant);
    const previous = content(zone);
    const next = await importContent(zone, this.resources, d);
    this.access.edit('editor.entities');
    if (this.zone !== zone || this.history.revision !== rev) throw Error('Zone changed during import');
    this.history.commit({
      grant,
      apply: () => Object.assign(zone, next),
      revert: () => Object.assign(zone, previous),
    });
    this.notify();
  }
  private author(request: Operation) {
    const result = authorEntities(this.zone, { role: 'developer', access: this.access }, request);
    const previous = this.zone.entities,
      previousSpawns = this.zone.spawns,
      previousTransitions = this.zone.transitions;
    const synced = {
      entities: result.nodes,
      spawns: previousSpawns,
      transitions: previousTransitions,
    };
    syncLandmarks(synced, result.scene, previous);
    const nextSpawns = synced.spawns,
      nextTransitions = synced.transitions;
    const assign = (
      nodes: Entity[],
      spawns: Zone['spawns'],
      transitions: Zone['transitions'],
      scene = new SceneData(nodes),
    ) => {
      this.zone.entities = nodes;
      this.zone.spawns = spawns;
      this.zone.transitions = transitions;
      this.scene = scene;
    };
    assign(result.nodes, nextSpawns, nextTransitions, result.scene);
    this.history.commit(
      {
        grant: 'editor.entities',
        apply: () => assign(result.nodes, nextSpawns, nextTransitions),
        revert: () => assign(previous, previousSpawns, previousTransitions),
      },
      true,
    );
    this.selected = result.selected;
    this.notify();
  }
  edit(changes: Partial<Entity>) {
    if (this.current) this.author({ op: 'edit', id: this.selected, changes });
  }
  editId(id: string, changes: Partial<Entity>) {
    if (this.scene.nodes.has(id)) this.author({ op: 'edit', id, changes });
  }
  add(nodes: Entity[]) {
    this.author({ op: 'add', nodes });
  }
  remove() {
    if (this.current) this.author({ op: 'remove', id: this.selected });
  }
  prefab(name: string): Prefab {
    const nodes = structuredClone(this.scene.branch(this.selected));
    nodes[0] = this.scene.reparent(this.selected);
    return { name, nodes };
  }
  at(p: Point) {
    const x = this.snap ? Math.round(p.x) : p.x,
      z = this.snap ? Math.round(p.z) : p.z;
    return { x, z, y: this.zone.terrain.sample(x, z)?.y ?? p.y, yaw: this.rotation, scale: this.scale };
  }
  place(p: Point) {
    if (!this.placement) return;
    if (this.placement.ref) this.author({ op: 'place', prefab: this.placement.ref, at: this.at(p) });
    else this.add(instantiate(this.placement.prefab, this.at(p)));
  }
  paint(p: Point) {
    this.access.edit('editor.terrain');
    this.stroke ??= new Stroke(this.zone.terrain, { ...this.brush }, this.zone.library.surfaces);
    this.stroke.move(p);
  }
  finish() {
    if (this.stroke?.hasChanges) this.history.commit(this.stroke, true);
    if (this.stroke) {
      this.stroke = undefined;
      this.notify();
    }
  }
  step(redo = false) {
    this.finish();
    this.history.step(redo);
    if (
      this.placement &&
      !this.placement.ref &&
      this.placement.prefab.nodes.some(
        (node) => node.mesh && !Object.hasOwn(this.zone.assets, node.mesh),
      )
    )
      this.placement = undefined;
    if (this.placement?.ref && !Object.hasOwn(this.zone.prefabs, this.placement.ref))
      this.placement = undefined;
    this.notify();
  }
  diagnostics() {
    this.access.require('developer.debug');
    return this.stats;
  }
}
