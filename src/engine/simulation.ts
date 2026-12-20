import type { EngineBridge } from '../scripting/runtime';
import { clearClock, tickClock } from '../scripting/clock';
import { SceneData, entity, type Entity, type Script, type Value } from './scene';
import type { Zone, Destination } from './world';
import type { Point } from './terrain';
import { Vector3 } from 'three';
type Dispatch = (op: string, ...args: unknown[]) => number;
/** Authority is supplied by the host, independently of catalog or ownership. */
export interface ExecutionContext {
  side: 'client' | 'server';
  allowRestricted?: (id: string, script: Script, entity: Entity) => boolean;
}
export class Simulation {
  scene: SceneData;
  player: Point;
  goal?: Point;
  speed = 6;
  maxSlope = 46;
  private triggers = new Set<string>();
  private pending = new Set<string>();
  private created: Entity[] = [];
  private enabled = new Set<string>();
  private elapsed = 0;
  private dispatch: Dispatch;
  private scripted: string[] = [];
  transfer?: Destination;
  luaMS = 0;
  timeMS = 0;
  count = 0;
  constructor(
    public zone: Zone,
    bridge: EngineBridge,
    bootstrap: string,
    private log: (s: string) => void,
    spawn = zone.spawns.start,
    context: ExecutionContext = { side: 'client' },
  ) {
    this.player = {
      ...spawn,
      y: Math.max(zone.environment.water - 0.65, zone.terrain.sample(spawn.x, spawn.z)?.y ?? spawn.y),
    };
    this.scene = new SceneData(zone.entities);
    bridge.setGlobal('InkforgeHost', this.api);
    this.dispatch = bridge.executeRaw<Dispatch>(bootstrap);
    bridge.setGlobal('InkforgeHost', undefined);
    this.enabled = new Set(this.scene.enabled);
    for (const id of this.scene.world.keys()) {
      const e = this.scene.nodes.get(id)!;
      if (e.scripts.length || e.wires.length) this.scripted.push(id);
      for (const a of e.scripts) {
        const s = zone.scripts[a.script];
        if (!s) {
          log(e.name + ' · Missing ' + a.script);
          continue;
        }
        if ((s.audience ?? 'client') !== context.side) continue;
        const restricted = !!(s.profile === 'restricted' || e.build || zone.imports?.[a.script]);
        if (restricted && !context.allowRestricted?.(a.script, s, e)) {
          log(e.name + ' · Restricted script disabled · ' + a.script);
          continue;
        }
        const props = { ...s.defaults, ...a.props };
        if (
          restricted &&
          Object.values(props).some((v) => !['boolean', 'string', 'number'].includes(typeof v))
        )
          throw Error('Invalid restricted properties');
        this.dispatch(
          'attach',
          id,
          a.script,
          s.source,
          restricted ? undefined : props,
          restricted,
          ...(restricted ? Object.entries(props).flat() : []),
        );
      }
      for (const w of e.wires) {
        const target = this.scene.nodes.get(w.target);
        if (
          e.build &&
          (target?.build?.space !== e.build.space || target.build.creator !== e.build.creator)
        )
          continue;
        this.dispatch('wire', id, w.signal, w.target, w.method);
      }
    }
    for (const id of this.scripted) this.dispatch('ready', id);
    for (const id of this.scripted) if (this.enabled.has(id)) this.dispatch('enable', id, true);
    this.count = this.dispatch('count');
  }
  private api = (op: string, id: string, ...args: any[]): unknown => {
    const s = this.scene,
      e = s.nodes.get(id) ?? this.created.find((n) => n.id === id),
      [a, b, c, d] = args;
    switch (op) {
      case 'log':
        this.log((e?.name ?? id) + ' · ' + a);
        break;
      case 'find':
        return s.nodes.has(a) ? a : this.zone.entities.find((n) => n.name === a)?.id;
      case 'parent':
        return e?.parent;
      case 'child':
        return s.child(id, a);
      case 'position':
        return s.nodes.has(id)
          ? s.position(id)
          : e
            ? { x: e.transform.x, y: e.transform.y, z: e.transform.z }
            : undefined;
      case 'move':
        if (e && [a, b, c].every(Number.isFinite)) {
          const v = new Vector3(a, b, c);
          if (e.parent) v.applyMatrix4(s.world.get(e.parent)!.clone().invert());
          Object.assign(e.transform, { x: v.x, y: v.y, z: v.z });
          if (s.nodes.has(id)) s.refresh(id);
        }
        break;
      case 'get':
        if (
          e &&
          ['name', 'mesh', 'collider', 'trigger', 'light', 'enabled', 'active', 'clip'].includes(a)
        )
          return e[a as keyof Entity];
        break;
      case 'set':
        if (e && typeof a === 'string') {
          if ((a === 'active' || a === 'enabled') && typeof b === 'boolean') e[a] = b;
          else if (
            (a === 'mesh' || a === 'clip' || a === 'name' || a === 'light') &&
            typeof b === 'string'
          )
            e[a] = b;
          else if ((a === 'collider' || a === 'trigger') && Number.isFinite(b) && b >= 0) e[a] = b;
          else break;
          if (s.nodes.has(id)) s.refresh(id);
        }
        break;
      case 'destroy':
        if (s.nodes.has(id)) this.pending.add(id);
        else this.created = this.created.filter((n) => n.id !== id);
        break;
      case 'create':
        if (typeof a === 'string' && [b, c, d].every(Number.isFinite)) {
          const node = entity(a, { x: b, y: c, z: d });
          this.created.push(node);
          return node.id;
        }
        break;
      case 'near':
        return s.spatial.near(a, b, c);
      case 'terrain': {
        const p = this.zone.terrain.sample(a, b);
        return (
          p && {
            ...p,
            material: this.zone.library.surfaces[p.material].id,
            waterDepth: this.zone.terrain.depthAt(a, b, this.zone.environment.water),
          }
        );
      }
      case 'resource':
        return Object.hasOwn(this.zone.assets, a) ||
          Object.hasOwn(this.zone.scripts, a) ||
          Object.hasOwn(this.zone.prefabs, a)
          ? a
          : undefined;
      case 'zone':
        return { id: this.zone.id, name: this.zone.name };
      case 'transition':
        if (Object.hasOwn(this.zone.transitions, a)) this.transfer = this.zone.transitions[a];
        break;
    }
  };
  emit(id: string, signal: string, ...args: Value[]) {
    if (this.scene.enabled.has(id)) this.dispatch('emit', id, signal, ...args);
  }
  interact(id?: string) {
    const p = this.player;
    const target =
      id ??
      this.scene.spatial
        .near(p.x, p.z, 7)
        .filter((k) => this.scene.nodes.get(k)!.scripts.length)
        .sort((a, b) => this.distance(a) - this.distance(b))[0];
    if (target) this.emit(target, 'interacted', 'player');
  }
  private distance(id: string) {
    const p = this.scene.position(id);
    return Math.hypot(this.player.x - p.x, this.player.z - p.z);
  }
  private flush() {
    if (this.pending.size || this.created.length) {
      const removed = new Set<string>();
      for (const id of this.pending) for (const n of this.scene.branch(id)) removed.add(n.id);
      this.pending.clear();
      for (const id of [...removed].reverse()) this.dispatch('remove', id);
      this.scripted = this.scripted.filter((id) => !removed.has(id));
      this.zone.entities = this.zone.entities.filter((n) => !removed.has(n.id)).concat(this.created);
      this.created = [];
      this.scene = new SceneData(this.zone.entities);
      this.count = this.dispatch('count');
    }
    for (const id of this.scripted) {
      const now = this.scene.enabled.has(id);
      if (now !== this.enabled.has(id)) {
        this.dispatch('enable', id, now);
        if (now) this.enabled.add(id);
        else this.enabled.delete(id);
      }
    }
  }
  walk(x: number, z: number) {
    const p = this.zone.terrain.sample(x, z);
    if (!p || (p.slope > this.maxSlope && p.y > this.zone.environment.water - 0.65)) return false;
    const s = this.scene;
    for (const id of s.spatial.near(x, z, s.maxRadius + 0.28)) {
      const r = s.nodes.get(id)!.collider;
      if (!r) continue;
      const q = s.position(id),
        d = Math.hypot(x - q.x, z - q.z);
      if (d < r * s.world.get(id)!.getMaxScaleOnAxis() + 0.28 && d < this.distance(id)) return false;
    }
    this.player = { x, y: Math.max(this.zone.environment.water - 0.65, p.y), z };
    return true;
  }
  private step(dt: number) {
    if (this.goal) {
      const p = this.player,
        dx = this.goal.x - p.x,
        dz = this.goal.z - p.z,
        dist = Math.hypot(dx, dz);
      const k = Math.min(1, (this.speed * dt) / (dist || 1));
      if (
        dist < 0.001 ||
        (!this.walk(p.x + dx * k, p.z + dz * k) &&
          !(dx && this.walk(p.x + dx * k, p.z)) &&
          !(dz && this.walk(p.x, p.z + dz * k)))
      )
        this.goal = undefined;
    }
    const s = this.scene,
      next = new Set<string>();
    for (const id of s.spatial.near(this.player.x, this.player.z, s.maxRadius)) {
      const r = s.nodes.get(id)!.trigger;
      if (r && this.distance(id) <= r * s.world.get(id)!.getMaxScaleOnAxis()) {
        next.add(id);
        if (!this.triggers.has(id)) this.emit(id, 'entered', 'player');
      }
    }
    for (const id of this.triggers) if (!next.has(id)) this.emit(id, 'exited', 'player');
    this.triggers = next;
    const start = performance.now();
    tickClock(dt);
    if (this.count) this.dispatch('tick', true, dt);
    this.luaMS += performance.now() - start;
    this.flush();
  }
  update(dt: number) {
    const start = performance.now();
    this.luaMS = 0;
    this.elapsed += Math.min(0.25, dt);
    while (this.elapsed >= 1 / 60) {
      this.step(1 / 60);
      this.elapsed -= 1 / 60;
    }
    const luaStart = performance.now();
    if (this.count) this.dispatch('tick', false, dt);
    this.luaMS += performance.now() - luaStart;
    this.timeMS = performance.now() - start;
  }
  dispose() {
    for (const id of [...this.scripted].reverse()) this.dispatch('remove', id);
    this.scripted = [];
    this.count = 0;
    clearClock();
  }
}
