import { Box3, BufferGeometry, Color, Float32BufferAttribute, Vector3 as V } from 'three';
import { ConvexHull, type Face } from 'three/addons/math/ConvexHull.js';
import type { Point } from './terrain';

export type DungeonSection = {
  id: string;
  name?: string;
  position: Point;
  width: number;
  length: number;
  height: number;
  yaw?: number;
  color: string;
  roughness?: number;
  seed?: number;
};

export type DungeonTunnel = {
  id: string;
  from: string;
  to: string;
  width: number;
  height: number;
  color: string;
  roughness?: number;
  seed?: number;
  fromOffset?: Point;
  toOffset?: Point;
};

export type DungeonGenerationSettings = {
  seed: number;
  sections: number;
  minSize: number;
  maxSize: number;
  minHeight: number;
  maxHeight: number;
  tunnelWidth: number;
  tunnelHeight: number;
  connectivity: number;
  rise: number;
  roughness: number;
};

export const generation: DungeonGenerationSettings = {
  seed: 112,
  sections: 8,
  minSize: 6,
  maxSize: 12,
  minHeight: 4,
  maxHeight: 7,
  tunnelWidth: 4,
  tunnelHeight: 4,
  connectivity: 0.35,
  rise: 0.18,
  roughness: 0.55,
};

export type Dungeon = {
  finish?: { variation: number; scale: number; veins: number };
  settings: DungeonGenerationSettings;
  sections: DungeonSection[];
  tunnels: DungeonTunnel[];
};

const random = (seed: number) => () =>
  (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;

const DEFAULT_SECTION_COLOR = '#59647a';
const DEFAULT_TUNNEL_COLOR = '#525c70';
const MAX_WALKABLE_SLOPE = 0.45; // ~24 degrees

const round2 = (n: number) => Math.round(n * 100) / 100;

function rotateY(x: number, z: number, deg = 0): { x: number; z: number } {
  if (!deg) return { x, z };
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { x: x * c + z * s, z: -x * s + z * c };
}

function nextId(prefix: string, items: readonly { id: string }[]): string {
  const used = new Set(items.map((x) => x.id));
  let i = items.length + 1;
  while (used.has(`${prefix}_${i}`)) i++;
  return `${prefix}_${i}`;
}

export function sectionAnchor(sec: DungeonSection, offset?: Point): Point {
  if (!offset) return { ...sec.position };
  const rot = rotateY(offset.x, offset.z, sec.yaw ?? 0);
  return {
    x: sec.position.x + rot.x,
    y: sec.position.y + offset.y,
    z: sec.position.z + rot.z,
  };
}

function sectionHorizontalRadius(sec: DungeonSection): number {
  return Math.hypot(sec.width, sec.length) * 0.5;
}

function distPointToSegXZ(px: number, pz: number, ax: number, az: number, bx: number, bz: number) {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const cx = ax + dx * t;
  const cz = az + dz * t;
  return { dist: Math.hypot(px - cx, pz - cz), t, cx, cz };
}

/**
 * Compute mind-map routed waypoints for a tunnel between its two sections.
 * When the straight segment passes through a non-endpoint section whose vertical
 * range overlaps the tunnel, the route curves smoothly around the nearer clear side.
 */
export function routeTunnel(tunnel: DungeonTunnel, sections: readonly DungeonSection[]): Point[] {
  const fromSec = sections.find((s) => s.id === tunnel.from);
  const toSec = sections.find((s) => s.id === tunnel.to);
  if (!fromSec || !toSec) return [];
  const a = sectionAnchor(fromSec, tunnel.fromOffset);
  const b = sectionAnchor(toSec, tunnel.toOffset);
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const segLen = Math.hypot(dx, dz);
  if (segLen < 0.05) return [a, b];

  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y) + tunnel.height;

  // Find the most intrusive blocking non-endpoint section.
  let blocker: { sec: DungeonSection; clearance: number; side: number; t: number } | undefined;
  let worstPenetration = 0;

  for (const sec of sections) {
    if (sec.id === fromSec.id || sec.id === toSec.id) continue;
    // Check vertical overlap.
    if (sec.position.y + sec.height + 0.5 < minY || sec.position.y - 0.5 > maxY) continue;
    const hit = distPointToSegXZ(sec.position.x, sec.position.z, a.x, a.z, b.x, b.z);
    if (hit.t <= 0.05 || hit.t >= 0.95) continue;
    const radius = sectionHorizontalRadius(sec);
    const minClear = radius + tunnel.width * 0.5 + 0.35;
    const pen = minClear - hit.dist;
    if (pen > worstPenetration) {
      worstPenetration = pen;
      // Pick side away from center of blocking section.
      const cross = dx * (sec.position.z - a.z) - dz * (sec.position.x - a.x);
      const side = cross >= 0 ? -1 : 1;
      blocker = { sec, clearance: radius + tunnel.width * 0.75 + 1.0, side, t: hit.t };
    }
  }

  if (!blocker) return [a, b];

  // Perpendicular unit vector on XZ plane pointing toward the detour side.
  const nx = (-dz / segLen) * blocker.side;
  const nz = (dx / segLen) * blocker.side;
  const ctrlX = blocker.sec.position.x + nx * blocker.clearance;
  const ctrlZ = blocker.sec.position.z + nz * blocker.clearance;

  // Quadratic curve sampled into 2 intermediate waypoints (3 smooth segments total).
  const waypoints: Point[] = [a];
  for (const t of [0.33, 0.67]) {
    const inv = 1 - t;
    waypoints.push({
      x: round2(inv * inv * a.x + 2 * inv * t * ctrlX + t * t * b.x),
      y: round2(a.y + (b.y - a.y) * t),
      z: round2(inv * inv * a.z + 2 * inv * t * ctrlZ + t * t * b.z),
    });
  }
  waypoints.push(b);
  return waypoints;
}

export function generateDungeon(extent: number, g: DungeonGenerationSettings = generation): Dungeon {
  const settings: DungeonGenerationSettings = { ...g };
  const rand = random(settings.seed);
  const targetCount = Math.max(1, Math.min(48, Math.round(settings.sections)));
  const minS = Math.max(2, Math.min(settings.minSize, settings.maxSize));
  const maxS = Math.max(minS, settings.maxSize);
  const minH = Math.max(2, Math.min(settings.minHeight, settings.maxHeight));
  const maxH = Math.max(minH, settings.maxHeight);
  const tW = Math.max(1, settings.tunnelWidth);
  const tH = Math.max(2, settings.tunnelHeight);

  const pickSize = () => round2(minS + rand() * (maxS - minS));
  const pickHeight = () => round2(minH + rand() * (maxH - minH));
  const margin = Math.max(maxS, tW) * 0.55 + 1;
  const bound = (v: number) => Math.min(extent - margin, Math.max(margin, v));

  const sections: DungeonSection[] = [
    {
      id: 'sec_1',
      name: 'Entry Chamber',
      position: { x: round2(extent / 2), y: 0, z: round2(extent / 2) },
      width: pickSize(),
      length: pickSize(),
      height: pickHeight(),
      yaw: 0,
      color: DEFAULT_SECTION_COLOR,
      roughness: settings.roughness,
      seed: settings.seed + 1,
    },
  ];
  const tunnels: DungeonTunnel[] = [];

  const overlaps = (x: number, y: number, z: number, w: number, l: number, h: number) => {
    const r = Math.hypot(w, l) * 0.5 + tW * 0.6;
    for (const s of sections) {
      if (s.position.y + s.height + 1 < y || s.position.y - 1 > y + h) continue;
      if (Math.hypot(x - s.position.x, z - s.position.z) < sectionHorizontalRadius(s) + r) return true;
    }
    return false;
  };

  for (let i = 1; i < targetCount; i++) {
    let placed: DungeonSection | undefined;
    let parent: DungeonSection | undefined;
    const width = pickSize();
    const length = pickSize();
    const height = pickHeight();

    for (let attempt = 0; attempt < 24; attempt++) {
      const candidateParent = sections[Math.floor(rand() * sections.length)];
      const angle = rand() * Math.PI * 2;
      const minGap =
        sectionHorizontalRadius(candidateParent) + Math.hypot(width, length) * 0.5 + tW + 2;
      const dist = minGap + rand() * Math.max(4, extent * 0.2);
      const x = round2(bound(candidateParent.position.x + Math.cos(angle) * dist));
      const z = round2(bound(candidateParent.position.z + Math.sin(angle) * dist));
      const actualDist = Math.hypot(x - candidateParent.position.x, z - candidateParent.position.z);
      if (actualDist < sectionHorizontalRadius(candidateParent) + 2.5) continue;
      const maxRise = actualDist * Math.min(settings.rise, MAX_WALKABLE_SLOPE);
      const y = round2(candidateParent.position.y + (rand() * 2 - 1) * maxRise);
      if (!overlaps(x, y, z, width, length, height) || attempt === 23) {
        parent = candidateParent;
        placed = {
          id: `sec_${sections.length + 1}`,
          name: `Section ${sections.length + 1}`,
          position: { x, y, z },
          width,
          length,
          height,
          yaw: Math.round((rand() * 360) / 15) * 15 % 360,
          color: DEFAULT_SECTION_COLOR,
          roughness: settings.roughness,
          seed: settings.seed + sections.length * 31 + 7,
        };
        break;
      }
    }
    if (placed && parent) {
      sections.push(placed);
      tunnels.push({
        id: `tun_${tunnels.length + 1}`,
        from: parent.id,
        to: placed.id,
        width: tW,
        height: tH,
        color: DEFAULT_TUNNEL_COLOR,
        roughness: settings.roughness,
        seed: settings.seed + tunnels.length * 53 + 13,
      });
    }
  }

  // Add loop / shortcut tunnels between nearby unconnected sections based on connectivity.
  const hasPair = (a: string, b: string) =>
    tunnels.some((t) => (t.from === a && t.to === b) || (t.from === b && t.to === a));
  const candidates: { a: DungeonSection; b: DungeonSection; dist: number }[] = [];
  for (let i = 0; i < sections.length; i++) {
    for (let j = i + 1; j < sections.length; j++) {
      const a = sections[i];
      const b = sections[j];
      if (hasPair(a.id, b.id)) continue;
      const dist = Math.hypot(a.position.x - b.position.x, a.position.z - b.position.z);
      const slope = Math.abs(a.position.y - b.position.y) / Math.max(0.01, dist);
      if (slope <= MAX_WALKABLE_SLOPE && dist > 1) candidates.push({ a, b, dist });
    }
  }
  candidates.sort((p, q) => p.dist - q.dist);
  const maxExtras = Math.floor(candidates.length * Math.max(0, Math.min(1, settings.connectivity)));
  for (let i = 0; i < maxExtras && tunnels.length < sections.length * 2; i++) {
    const { a, b } = candidates[i];
    if (rand() <= settings.connectivity + 0.15) {
      tunnels.push({
        id: `tun_${tunnels.length + 1}`,
        from: a.id,
        to: b.id,
        width: tW,
        height: tH,
        color: DEFAULT_TUNNEL_COLOR,
        roughness: settings.roughness,
        seed: settings.seed + tunnels.length * 53 + 13,
      });
    }
  }

  return { settings, sections, tunnels };
}

export function addConnectedSection(
  d: Dungeon,
  parentId: string,
  opts: {
    width: number;
    length: number;
    height: number;
    tunnelWidth: number;
    tunnelHeight: number;
    extent?: number;
  },
): { dungeon: Dungeon; sectionId: string; tunnelId: string } {
  const parent = d.sections.find((s) => s.id === parentId) ?? d.sections[0];
  const minDist =
    sectionHorizontalRadius(parent) + Math.hypot(opts.width, opts.length) * 0.5 + opts.tunnelWidth + 3;

  let chosenPos: Point | undefined;
  for (let i = 0; i < 12; i++) {
    const angle = (i * Math.PI * 2) / 12;
    const x = round2(parent.position.x + Math.cos(angle) * minDist);
    const z = round2(parent.position.z + Math.sin(angle) * minDist);
    const y = parent.position.y;
    if (
      opts.extent &&
      (x < opts.width * 0.5 || x > opts.extent - opts.width * 0.5 || z < opts.length * 0.5 || z > opts.extent - opts.length * 0.5)
    )
      continue;
    const r = Math.hypot(opts.width, opts.length) * 0.5 + 1.5;
    const clear = d.sections.every((s) => {
      if (s.position.y + s.height + 0.5 < y || s.position.y - 0.5 > y + opts.height) return true;
      return Math.hypot(x - s.position.x, z - s.position.z) >= sectionHorizontalRadius(s) + r;
    });
    if (clear) {
      chosenPos = { x, y, z };
      break;
    }
  }
  chosenPos ??= {
    x: round2(parent.position.x + minDist),
    y: parent.position.y,
    z: parent.position.z,
  };

  const sectionId = nextId('sec', d.sections);
  const tunnelId = nextId('tun', d.tunnels);
  const newSection: DungeonSection = {
    id: sectionId,
    name: `Section ${d.sections.length + 1}`,
    position: chosenPos,
    width: round2(opts.width),
    length: round2(opts.length),
    height: round2(opts.height),
    yaw: 0,
    color: parent.color,
    roughness: d.settings.roughness,
    seed: (d.settings.seed + d.sections.length * 37 + 19) >>> 0,
  };
  const newTunnel: DungeonTunnel = {
    id: tunnelId,
    from: parent.id,
    to: sectionId,
    width: round2(opts.tunnelWidth),
    height: round2(opts.tunnelHeight),
    color: DEFAULT_TUNNEL_COLOR,
    roughness: d.settings.roughness,
    seed: (d.settings.seed + d.tunnels.length * 59 + 23) >>> 0,
  };
  return {
    dungeon: {
      ...d,
      sections: [...d.sections, newSection],
      tunnels: [...d.tunnels, newTunnel],
    },
    sectionId,
    tunnelId,
  };
}

export function removeSection(d: Dungeon, sectionId: string): Dungeon {
  if (d.sections.length <= 1) throw Error('A dungeon needs at least one section');
  const nextSections = d.sections.filter((s) => s.id !== sectionId);
  if (nextSections.length === d.sections.length) return d;
  return {
    ...d,
    sections: nextSections,
    tunnels: d.tunnels.filter((t) => t.from !== sectionId && t.to !== sectionId),
  };
}

export function addTunnel(
  d: Dungeon,
  fromId: string,
  toId: string,
  opts: { width: number; height: number; color?: string },
): { dungeon: Dungeon; tunnelId: string } {
  if (fromId === toId) throw Error('Cannot connect a section to itself');
  if (!d.sections.some((s) => s.id === fromId) || !d.sections.some((s) => s.id === toId)) {
    throw Error('Tunnel endpoint section does not exist');
  }
  const exists = d.tunnels.some(
    (t) => (t.from === fromId && t.to === toId) || (t.from === toId && t.to === fromId),
  );
  if (exists) throw Error('Sections are already directly connected');
  const tunnelId = nextId('tun', d.tunnels);
  const tunnel: DungeonTunnel = {
    id: tunnelId,
    from: fromId,
    to: toId,
    width: round2(opts.width),
    height: round2(opts.height),
    color: opts.color ?? DEFAULT_TUNNEL_COLOR,
    roughness: d.settings.roughness,
    seed: (d.settings.seed + d.tunnels.length * 59 + 29) >>> 0,
  };
  return {
    dungeon: { ...d, tunnels: [...d.tunnels, tunnel] },
    tunnelId,
  };
}

export function removeTunnel(d: Dungeon, tunnelId: string): Dungeon {
  return {
    ...d,
    tunnels: d.tunnels.filter((t) => t.id !== tunnelId),
  };
}

export function validateDungeon(d: Dungeon, max = 128) {
  if (
    d.finish &&
    ![d.finish.variation, d.finish.veins, d.finish.scale].every(
      (v, i) => Number.isFinite(v) && v >= (i === 2 ? 0.1 : 0) && v <= (i === 2 ? 8 : 1),
    )
  )
    throw Error('Invalid rock finish');
  const s = d.settings;
  if (
    !s ||
    !Object.keys(generation).every((k) => Number.isFinite(s[k as keyof DungeonGenerationSettings])) ||
    s.minSize < 2 ||
    s.maxSize < s.minSize ||
    s.minHeight < 2 ||
    s.maxHeight < s.minHeight ||
    s.tunnelWidth < 1 ||
    s.tunnelHeight < 2 ||
    s.connectivity < 0 ||
    s.connectivity > 1 ||
    s.rise < 0 ||
    s.rise > 0.5 ||
    s.roughness < 0 ||
    s.roughness > 1
  )
    throw Error('Invalid dungeon generation settings');
  if (!Array.isArray(d.sections) || !d.sections.length || d.sections.length > max)
    throw Error('Invalid dungeon or section quota exceeded');
  if (!Array.isArray(d.tunnels) || d.tunnels.length > max * 3)
    throw Error('Invalid dungeon tunnel quota exceeded');

  const sectionIds = new Set<string>();
  for (const sec of d.sections) {
    if (typeof sec.id !== 'string' || !sec.id || sectionIds.has(sec.id))
      throw Error('Duplicate or invalid section id');
    sectionIds.add(sec.id);
    if (
      ![sec.position.x, sec.position.y, sec.position.z, sec.width, sec.length, sec.height].every(
        (v) => Number.isFinite(v) && Math.abs(v) < 8192,
      ) ||
      sec.width < 2 ||
      sec.width > 128 ||
      sec.length < 2 ||
      sec.length > 128 ||
      sec.height < 2 ||
      sec.height > 128 ||
      (sec.yaw !== undefined && !Number.isFinite(sec.yaw)) ||
      (sec.roughness !== undefined && (!Number.isFinite(sec.roughness) || sec.roughness < 0 || sec.roughness > 1)) ||
      !/^#[a-f0-9]{6}$/i.test(sec.color)
    )
      throw Error('Invalid section dimensions');
  }

  const tunnelIds = new Set<string>();
  for (const tun of d.tunnels) {
    if (typeof tun.id !== 'string' || !tun.id || tunnelIds.has(tun.id))
      throw Error('Duplicate or invalid tunnel id');
    tunnelIds.add(tun.id);
    if (
      tun.from === tun.to ||
      !sectionIds.has(tun.from) ||
      !sectionIds.has(tun.to) ||
      !Number.isFinite(tun.width) ||
      !Number.isFinite(tun.height) ||
      tun.width < 1 ||
      tun.width > 64 ||
      tun.height < 2 ||
      tun.height > 64 ||
      (tun.roughness !== undefined && (!Number.isFinite(tun.roughness) || tun.roughness < 0 || tun.roughness > 1)) ||
      !/^#[a-f0-9]{6}$/i.test(tun.color)
    )
      throw Error('Invalid tunnel definition');
  }
}

// Raycast in dungeon entity-local space against an oriented section box.
export function sectionLocalHit(origin: V, dir: V, sec: DungeonSection): number | undefined {
  const yawRad = ((sec.yaw ?? 0) * Math.PI) / 180;
  const c = Math.cos(-yawRad);
  const s = Math.sin(-yawRad);
  const ox0 = origin.x - sec.position.x;
  const oz0 = origin.z - sec.position.z;
  const lo = new V(ox0 * c + oz0 * s, origin.y - sec.position.y, -ox0 * s + oz0 * c);
  const ld = new V(dir.x * c + dir.z * s, dir.y, -dir.x * s + dir.z * c);
  const min = new V(-sec.width * 0.5, 0, -sec.length * 0.5);
  const max = new V(sec.width * 0.5, sec.height, sec.length * 0.5);
  let tmin = -Infinity;
  let tmax = Infinity;
  for (const axis of ['x', 'y', 'z'] as const) {
    if (Math.abs(ld[axis]) < 1e-8) {
      if (lo[axis] < min[axis] || lo[axis] > max[axis]) return undefined;
      continue;
    }
    let t1 = (min[axis] - lo[axis]) / ld[axis];
    let t2 = (max[axis] - lo[axis]) / ld[axis];
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return undefined;
  }
  const t = tmin >= 0 ? tmin : tmax >= 0 ? tmax : undefined;
  return t;
}

// Raycast in dungeon entity-local space against routed tunnel segments.
export function tunnelLocalHit(
  origin: V,
  dir: V,
  tunnel: DungeonTunnel,
  sections: readonly DungeonSection[],
): number | undefined {
  const pts = routeTunnel(tunnel, sections);
  if (pts.length < 2) return undefined;
  const radius = Math.max(0.75, tunnel.width * 0.55);
  const halfH = tunnel.height * 0.5;
  let best: number | undefined;
  const dNorm = dir.clone().normalize();

  for (let i = 0; i < pts.length - 1; i++) {
    const a = new V(pts[i].x, pts[i].y + halfH, pts[i].z);
    const b = new V(pts[i + 1].x, pts[i + 1].y + halfH, pts[i + 1].z);
    const ab = b.clone().sub(a);
    const abLenSq = ab.lengthSq();
    if (abLenSq < 1e-6) continue;
    const ao = origin.clone().sub(a);
    const dd = dNorm.dot(dNorm);
    const da = dNorm.dot(ab);
    const aa = abLenSq;
    const do_ = dNorm.dot(ao);
    const aoa = ab.dot(ao);
    const denom = dd * aa - da * da;
    let s = denom > 1e-6 ? (da * aoa - aa * do_) / denom : 0;
    s = Math.max(0, s);
    let t = (da * s + aoa) / aa;
    if (t < 0) {
      t = 0;
      s = Math.max(0, -do_ / dd);
    } else if (t > 1) {
      t = 1;
      s = Math.max(0, (da - do_) / dd);
    }
    const pRay = origin.clone().addScaledVector(dNorm, s);
    const pSeg = a.clone().addScaledVector(ab, t);
    if (pRay.distanceTo(pSeg) <= radius) {
      if (best === undefined || s < best) best = s;
    }
  }
  return best;
}

// A brush is a convex hull. Carve only the exposed boundary of their union,
// dropping shared walls and assigning coplanar ties once.
function subtract(poly: V[], planes: Face[], normal: V, keepTie: boolean) {
  const out: V[][] = [];
  for (const plane of planes) {
    const dist = poly.map((p) => plane.normal.dot(p) - plane.constant);
    if (dist.every((d) => d >= -1e-6)) {
      if (dist.every((d) => d <= 1e-6)) {
        if (keepTie && normal.dot(plane.normal) > 0.9999) return [...out, poly];
        continue;
      }
      return [...out, poly];
    }
    if (dist.every((d) => d <= 1e-6)) continue;
    const inside: V[] = [];
    const outside: V[] = [];
    poly.forEach((p, i) => {
      const j = (i + 1) % poly.length;
      const u = dist[i];
      const v = dist[j];
      if (u <= 0) inside.push(p);
      if (u >= 0) outside.push(p);
      if (u * v < 0) {
        const cut = p.clone().lerp(poly[j], u / (u - v));
        inside.push(cut);
        outside.push(cut);
      }
    });
    if (outside.length >= 3) out.push(outside);
    poly = inside;
    if (poly.length < 3) break;
  }
  return out;
}

function buildSectionBrush(sec: DungeonSection, fallbackSeed: number, fallbackRough: number) {
  const rand = random((sec.seed ?? fallbackSeed) >>> 0);
  const rough = sec.roughness ?? fallbackRough;
  const hw = sec.width * 0.5;
  const hl = sec.length * 0.5;
  const h = sec.height;
  const pts: V[] = [];

  const pushLocal = (x: number, y: number, z: number) => {
    const r = rotateY(x, z, sec.yaw ?? 0);
    pts.push(new V(sec.position.x + r.x, sec.position.y + y, sec.position.z + r.z));
  };

  // Chamfered rectangular room (flat floor at y = 0, flat/tapered ceiling at y = height).
  const chamfer = Math.min(hw, hl) * (0.14 + rough * 0.14);
  const ring: [number, number][] = [
    [-hw + chamfer, -hl],
    [hw - chamfer, -hl],
    [hw, -hl + chamfer],
    [hw, hl - chamfer],
    [hw - chamfer, hl],
    [-hw + chamfer, hl],
    [-hw, hl - chamfer],
    [-hw, -hl + chamfer],
  ];
  for (const [rx, rz] of ring) {
    const jit = 1 - rand() * 0.12 * rough;
    const x = rx * jit;
    const z = rz * jit;
    const topTaper = 1 - rough * (0.06 + rand() * 0.16);
    const roof = h * (1 + rand() * 0.18 * rough);
    pushLocal(x, 0, z);
    pushLocal(x * topTaper, roof, z * topTaper);
  }
  const hull = new ConvexHull().setFromPoints(pts);
  return { faces: hull.faces, box: new Box3().setFromPoints(pts), color: new Color(sec.color) };
}

function buildSegmentBrush(
  a: Point,
  b: Point,
  width: number,
  height: number,
  color: string,
  seed: number,
  rough: number,
  startSpan: number,
  endSpan: number,
) {
  const rand = random(seed >>> 0);
  const pts: V[] = [];

  // For sloped segments, start/end the ramp strictly inside the connected room footprints
  // so neither room's flat floor is ever carved downward into a sunken trench at its center.
  const mouth = (p: Point, q: Point, span: number) => {
    const length = Math.hypot(q.x - p.x, q.z - p.z);
    if (!length || p.y === q.y) return p;
    const t = Math.min(0.42, (span * 0.35) / length);
    return { x: p.x + (q.x - p.x) * t, y: p.y, z: p.z + (q.z - p.z) * t };
  };

  if (Math.hypot(a.x - b.x, a.z - b.z) < 0.01 && a.y !== b.y) b = { ...b, x: a.x, z: a.z };
  const start = mouth(a, b, startSpan);
  const end = mouth(b, a, endSpan);
  const stops = a.y !== b.y ? [start, end] : [a, b];

  for (const p of stops) {
    for (let j = 0; j < 8; j++) {
      const angle = ((j + 0.5) * Math.PI) / 4;
      const r = width * 0.5 * (1 - rand() * 0.16 * rough);
      const x = p.x + r * Math.cos(angle);
      const z = p.z + r * Math.sin(angle);
      const rise = height * (1 + rand() * 0.2 * rough);
      const taper = 1 - rough * (0.1 + rand() * 0.28);
      pts.push(new V(x, p.y, z), new V(p.x + (x - p.x) * taper, p.y + rise, p.z + (z - p.z) * taper));
    }
  }
  const hull = new ConvexHull().setFromPoints(pts);
  return { faces: hull.faces, box: new Box3().setFromPoints(pts), color: new Color(color) };
}

export function carve(d: Dungeon) {
  validateDungeon(d);
  const brushes: { faces: Face[]; box: Box3; color: Color }[] = [];

  for (const [i, sec] of d.sections.entries()) {
    brushes.push(buildSectionBrush(sec, d.settings.seed + i * 31, d.settings.roughness));
  }

  for (const [i, tun] of d.tunnels.entries()) {
    const pts = routeTunnel(tun, d.sections);
    const fromSec = d.sections.find((s) => s.id === tun.from)!;
    const toSec = d.sections.find((s) => s.id === tun.to)!;
    const baseSeed = tun.seed ?? d.settings.seed + 1000 + i * 53;
    const rough = tun.roughness ?? d.settings.roughness;
    for (let k = 0; k < pts.length - 1; k++) {
      const startSpan = k === 0 ? Math.min(fromSec.width, fromSec.length) : tun.width;
      const endSpan = k === pts.length - 2 ? Math.min(toSec.width, toSec.length) : tun.width;
      brushes.push(
        buildSegmentBrush(
          pts[k],
          pts[k + 1],
          tun.width,
          tun.height,
          tun.color,
          baseSeed + k * 7,
          rough,
          startSpan,
          endSpan,
        ),
      );
    }
  }

  const vertices: number[] = [];
  const colors: number[] = [];
  let budget = 400000;
  for (const [i, brush] of brushes.entries()) {
    const others = brushes
      .map((b, j) => ({ ...b, j }))
      .filter((b) => b.j !== i && b.box.intersectsBox(brush.box));
    for (const face of brush.faces) {
      let pieces = [[0, 1, 2].map((k) => face.getEdge(k).head().point)];
      for (const b of others) {
        budget -= pieces.length;
        if (budget < 0) throw Error('Too many overlapping dungeon sections');
        pieces = pieces.flatMap((poly) => subtract(poly, b.faces, face.normal, i < b.j));
        if (!pieces.length) break;
      }
      const tint = brush.color
        .clone()
        .multiplyScalar(0.98 + 0.02 * Math.cos(face.midpoint.x + face.midpoint.z));
      for (const poly of pieces)
        for (let k = 2; k < poly.length; k++) {
          for (const p of [poly[0], poly[k], poly[k - 1]]) {
            vertices.push(p.x, p.y, p.z);
            colors.push(tint.r, tint.g, tint.b);
          }
          if (vertices.length > 450000) throw Error('Dungeon triangle budget exceeded');
        }
    }
  }
  const mesh = new BufferGeometry();
  mesh.setAttribute('position', new Float32BufferAttribute(vertices, 3));
  mesh.setAttribute('color', new Float32BufferAttribute(colors, 3));
  mesh.computeVertexNormals();
  return mesh;
}
