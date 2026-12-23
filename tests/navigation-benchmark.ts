/**
 * Navigation benchmark (NPC integration, main-thread cost).
 *
 * Run:
 *   bun tests/navigation-benchmark.ts
 *   bun run bench:navigation
 *
 * Bypasses Lua/scripting/AI: constructs the zone, SceneData and NavDirector
 * directly (like the older .local/nav-exp/phase3-bench.ts scratch) so the
 * numbers isolate navigation work on the authoritative main thread. The
 * director keeps its production defaults (pooled worker tile generation,
 * shared sliding-window budget, query pipeline, separation).
 *
 * Fixture: 64×64 flat zone, N = 4 / 16 / 64 NPC entities on a deterministic
 * grid. Agents are kept CONTINUOUSLY MOVING during every phase: each frame
 * simulates the AI drive order by calling an external follow() for every agent
 * (speed 3.6 u/s) and then dir.tick(1/60); an agent whose intent arrives or
 * fails is immediately given a new deterministic destination.
 *
 * Phases:
 *   warm    — tiles pre-built, steady-state moving agents (1200 ticks)
 *   cold    — tiles NOT built, intents submitted, first 600 ticks incl. worker drain
 *   replan  — warm, then invalidate a region every 1 s sim (1200 ticks)
 *   multi   — 4 independent zones × 16 NPCs each (600 ticks), combined frame cost
 *
 * Output: one JSON line per measurement, then a human-readable table and a
 * final JSON summary line. No assertions beyond sanity checks (throw on a
 * broken fixture, e.g. nothing moved at all).
 */
import { entity, SceneData, type Entity } from '../src/engine/scene';
import { makeZone, type Zone } from '../src/engine/world';
import { Terrain, defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { NavDirector } from '../src/engine/navigation/director';
import { navigationBudgetStats } from '../src/engine/navigation/budget';

const DT = 1 / 60;
const SPEED = 3.6;

const library = {
  surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
    id,
    name: id,
    role: 'base' as const,
    faces: {},
  })),
  images: {},
};

function flatZone(name: string, width = 64, depth = 64): Zone {
  const grid = { ...defaults, width, depth };
  const terrain = new Terrain(grid);
  terrain.heights.fill(0);
  terrain.materials.fill(0);
  return makeZone(name, library, grid, settings, terrain);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Fixture = {
  zone: Zone;
  scene: SceneData;
  dir: NavDirector;
  agents: Entity[];
  positions: Map<string, { x: number; y: number; z: number }>;
};

function makeFixture(name: string, n: number, seed: number): Fixture {
  const zone = flatZone(name, 64, 64);
  const agents: Entity[] = [];
  for (let i = 0; i < n; i++) {
    const x = 5 + (i % 8) * 7;
    const z = 5 + Math.floor(i / 8) * 7;
    const a = entity(`NPC${i}`, { x, y: 0, z });
    agents.push(a);
    zone.entities.push(a);
  }
  const scene = new SceneData(zone.entities);
  const dir = new NavDirector(zone, scene, {
    // Keep the benchmark self-contained and reproducible; worker usage is the
    // director default (pooled acquirePooledNavigationWorker).
    onNavEvent: undefined,
  });
  const positions = new Map<string, { x: number; y: number; z: number }>();
  for (const a of agents) positions.set(a.id, { ...scene.position(a.id) });
  return { zone, scene, dir, agents, positions };
}

const yieldTurn = () => new Promise<void>((r) => setTimeout(r, 0));

/** Drain all scheduled tile generation for a director (cold warm-up). */
async function warmTiles(dir: NavDirector, radius = 64): Promise<number> {
  dir.nav.requestTilesAround(32, 32, radius, 0);
  let guard = 0;
  while ((dir.nav.pending() > 0 || dir.nav.stats().inFlight > 0) && guard++ < 5000) {
    dir.nav.tick(8);
    await yieldTurn();
  }
  // One more turn so trailing worker messages settle.
  await yieldTurn();
  return guard;
}

type Distribution = { median: number; p95: number; max: number; mean: number };

const round = (v: number, digits = 4): number => {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
};

function distribution(samples: number[]): Distribution {
  if (!samples.length) return { median: 0, p95: 0, max: 0, mean: 0 };
  const s = [...samples].sort((a, b) => a - b);
  const median =
    s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const p95 = s[Math.min(s.length - 1, Math.max(0, Math.ceil(0.95 * s.length) - 1))];
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    median: round(median),
    p95: round(p95),
    max: round(s[s.length - 1]),
    mean: round(sum / s.length),
  };
}

type Instrumented = {
  restore(): void;
  queryMs(): number;
  resetQuery(): void;
};

function instrumentQueries(dir: NavDirector): Instrumented {
  const nav = dir.nav as unknown as {
    findPath: (...args: unknown[]) => unknown;
  };
  const orig = nav.findPath.bind(dir.nav);
  let total = 0;
  let calls = 0;
  nav.findPath = (...args: unknown[]) => {
    const t0 = performance.now();
    try {
      return orig(...args);
    } finally {
      total += performance.now() - t0;
      calls++;
    }
  };
  return {
    restore: () => {
      nav.findPath = orig;
    },
    queryMs: () => total,
    resetQuery: () => {
      total = 0;
      calls = 0;
    },
  };
}

type PhaseResult = {
  bench: 'navigation';
  phase: string;
  n: number;
  ticks: number;
  tickMs: Distribution;
  frameMs: Distribution;
  followMs: Distribution;
  reissueMs: Distribution;
  queryMs: Distribution;
  actualMs: Distribution;
  movingAvgPerTick: number;
  movingMin: number;
  movingMax: number;
  movingSamples: number;
  movingEnough: boolean;
  totalDistanceMoved: number;
  arrivals: number;
  failures: number;
  requests: number;
  replans: number;
  tiles: number;
  pending: number;
  elapsedWallMs: number;
  budgetUsedMs: number;
  budgetBurstMs: number;
};

type PhaseOptions = {
  ticks: number;
  warm: boolean;
  invalidateEveryTicks?: number;
  yieldEveryTick?: boolean;
};

async function runPhase(
  phase: string,
  n: number,
  seed: number,
  options: PhaseOptions,
): Promise<PhaseResult> {
  const fixture = makeFixture(`Bench-${phase}-${n}`, n, seed);
  const { scene, dir, agents, positions } = fixture;
  const rng = mulberry32(seed);
  const probe = instrumentQueries(dir);
  const tickSamples: number[] = [];
  const frameSamples: number[] = [];
  const followSamples: number[] = [];
  const reissueSamples: number[] = [];
  const querySamples: number[] = [];
  const actualSamples: number[] = [];
  let totalDistance = 0;
  let arrivals = 0;
  let failures = 0;
  let movingSamples = 0;
  let movingMin = Infinity;
  let movingMax = 0;
  let invalidations = 0;

  try {
    if (options.warm) await warmTiles(dir);

    const submit = (a: Entity) => {
      const tx = 8 + rng() * 48;
      const tz = 8 + rng() * 48;
      dir.moveToPoint(a.id, tx, 0, tz, { stopDistance: 0.7 });
    };
    for (const a of agents) submit(a);

    const startedAt = performance.now();
    for (let tick = 0; tick < options.ticks; tick++) {
      const tFrame0 = performance.now();
      let reissueMs = 0;
      let followMs = 0;
      for (const a of agents) {
        const st = dir.state(a.id);
        if (st?.status === 'arrived' || st?.status === 'failed') {
          if (st.status === 'arrived') arrivals++;
          else failures++;
          const tR0 = performance.now();
          submit(a);
          reissueMs += performance.now() - tR0;
        }
        const tF0 = performance.now();
        dir.follow(a.id, a, DT, SPEED);
        followMs += performance.now() - tF0;
      }
      probe.resetQuery();
      const actualBefore = navigationBudgetStats().totalActualMs;
      const tTick0 = performance.now();
      dir.tick(DT);
      const tickMs = performance.now() - tTick0;
      const actualMs = navigationBudgetStats().totalActualMs - actualBefore;
      const frameMs = performance.now() - tFrame0;

      let moving = 0;
      for (const a of agents) {
        const pos = scene.position(a.id);
        const prev = positions.get(a.id)!;
        totalDistance += Math.hypot(pos.x - prev.x, pos.z - prev.z);
        prev.x = pos.x;
        prev.y = pos.y;
        prev.z = pos.z;
        if (dir.state(a.id)?.status === 'moving') moving++;
      }
      movingSamples += moving;
      if (moving < movingMin) movingMin = moving;
      if (moving > movingMax) movingMax = moving;

      tickSamples.push(tickMs);
      frameSamples.push(frameMs);
      followSamples.push(followMs);
      reissueSamples.push(reissueMs);
      querySamples.push(probe.queryMs());
      actualSamples.push(actualMs);

      if (options.invalidateEveryTicks && (tick + 1) % options.invalidateEveryTicks === 0) {
        dir.invalidate({ minX: 20, minZ: 20, maxX: 44, maxZ: 44 });
        invalidations++;
      }
      if (options.yieldEveryTick) await yieldTurn();
      else if (tick % 20 === 19) await yieldTurn();
    }
    const elapsedWallMs = performance.now() - startedAt;
    const stats = dir.stats();
    const navStats = dir.nav.stats();
    const budget = navigationBudgetStats();
    const movingAvg = movingSamples / options.ticks;
    const result: PhaseResult = {
      bench: 'navigation',
      phase,
      n,
      ticks: options.ticks,
      tickMs: distribution(tickSamples),
      frameMs: distribution(frameSamples),
      followMs: distribution(followSamples),
      reissueMs: distribution(reissueSamples),
      queryMs: distribution(querySamples),
      actualMs: distribution(actualSamples),
      movingAvgPerTick: round(movingAvg, 2),
      movingMin: movingMin === Infinity ? 0 : movingMin,
      movingMax,
      movingSamples,
      movingEnough: movingAvg >= n / 2,
      totalDistanceMoved: round(totalDistance, 2),
      arrivals,
      failures,
      requests: stats.requests,
      replans: stats.replans,
      tiles: navStats.tiles,
      pending: dir.nav.pending(),
      elapsedWallMs: round(elapsedWallMs, 1),
      budgetUsedMs: round(budget.usedMs, 2),
      budgetBurstMs: budget.burstMs,
    };
    if (invalidations > 0) {
      (result as PhaseResult & { invalidations: number }).invalidations = invalidations;
    }
    console.log(JSON.stringify(result));
    if (!result.movingEnough) {
      console.log(
        `[bench] WARNING ${phase} n=${n}: movingAgents avg=${result.movingAvgPerTick}/${n} ` +
          `(min=${movingMin}, max=${movingMax}) < N/2; steady-state movement is not representative`,
      );
    }
    if (result.totalDistanceMoved <= 0 && options.ticks > 0) {
      throw new Error(`benchmark sanity: ${phase} n=${n} moved nothing`);
    }
    return result;
  } finally {
    probe.restore();
    dir.dispose();
  }
}

type MultiResult = {
  bench: 'navigation';
  phase: 'multi';
  zones: number;
  nPerZone: number;
  totalAgents: number;
  ticks: number;
  frameMs: Distribution;
  busyMsPerFrameAvg: number;
  busySharePct: number;
  movingAvgPerTick: number;
  movingEnough: boolean;
  totalDistanceMoved: number;
  arrivals: number;
  failures: number;
  requests: number;
  replans: number;
  tiles: number;
  elapsedWallMs: number;
  budgetUsedMs: number;
  budgetBurstMs: number;
};

async function runMultiZone(zones = 4, nPerZone = 16, ticks = 600): Promise<MultiResult> {
  const fixtures: {
    dir: NavDirector;
    agents: Entity[];
    positions: Map<string, { x: number; y: number; z: number }>;
    probe: Instrumented;
    submit: (a: Entity) => void;
  }[] = [];
  const frameSamples: number[] = [];
  let totalDistance = 0;
  let arrivals = 0;
  let failures = 0;
  let movingSamples = 0;
  let movingMin = Infinity;
  let movingMax = 0;

  try {
    for (let z = 0; z < zones; z++) {
      const fixture = makeFixture(`Bench-multi-${z}`, nPerZone, 0x5000 + z * 97);
      await warmTiles(fixture.dir);
      const rng = mulberry32(0x9000 + z * 131);
      const submit = (a: Entity) => {
        fixture.dir.moveToPoint(a.id, 8 + rng() * 48, 0, 8 + rng() * 48, { stopDistance: 0.7 });
      };
      for (const a of fixture.agents) submit(a);
      fixtures.push({
        dir: fixture.dir,
        agents: fixture.agents,
        positions: fixture.positions,
        probe: instrumentQueries(fixture.dir),
        submit,
      });
    }

    const totalAgents = zones * nPerZone;
    const startedAt = performance.now();
    for (let tick = 0; tick < ticks; tick++) {
      const tFrame0 = performance.now();
      for (const f of fixtures) {
        for (const a of f.agents) {
          const st = f.dir.state(a.id);
          if (st?.status === 'arrived' || st?.status === 'failed') {
            if (st.status === 'arrived') arrivals++;
            else failures++;
            f.submit(a);
          }
          f.dir.follow(a.id, a, DT, SPEED);
        }
        f.dir.tick(DT);
      }
      const frameMs = performance.now() - tFrame0;
      frameSamples.push(frameMs);
      let moving = 0;
      for (const f of fixtures) {
        for (const a of f.agents) {
          // positions were captured against each fixture's scene; read via the
          // entity transform (writeTransform mutates entity.transform directly).
          const pos = a.transform;
          const prev = f.positions.get(a.id)!;
          totalDistance += Math.hypot(pos.x - prev.x, pos.z - prev.z);
          prev.x = pos.x;
          prev.y = pos.y;
          prev.z = pos.z;
          if (f.dir.state(a.id)?.status === 'moving') moving++;
        }
      }
      movingSamples += moving;
      if (moving < movingMin) movingMin = moving;
      if (moving > movingMax) movingMax = moving;
      if (tick % 20 === 19) await yieldTurn();
    }
    const elapsedWallMs = performance.now() - startedAt;
    let requests = 0;
    let replans = 0;
    let tiles = 0;
    for (const f of fixtures) {
      const st = f.dir.stats();
      requests += st.requests;
      replans += st.replans;
      tiles += st.nav.tiles;
    }
    const frameDist = distribution(frameSamples);
    const busyMsPerFrameAvg = round(frameDist.mean, 4);
    const busySharePct = round((busyMsPerFrameAvg / (DT * 1000)) * 100, 2);
    const movingAvg = movingSamples / ticks;
    const budget = navigationBudgetStats();
    const result: MultiResult = {
      bench: 'navigation',
      phase: 'multi',
      zones,
      nPerZone,
      totalAgents,
      ticks,
      frameMs: frameDist,
      busyMsPerFrameAvg,
      busySharePct,
      movingAvgPerTick: round(movingAvg, 2),
      movingEnough: movingAvg >= totalAgents / 2,
      totalDistanceMoved: round(totalDistance, 2),
      arrivals,
      failures,
      requests,
      replans,
      tiles,
      elapsedWallMs: round(elapsedWallMs, 1),
      budgetUsedMs: round(budget.usedMs, 2),
      budgetBurstMs: budget.burstMs,
    };
    console.log(JSON.stringify(result));
    if (!result.movingEnough) {
      console.log(
        `[bench] WARNING multi: movingAgents avg=${movingAvg.toFixed(1)}/${totalAgents} ` +
          `(min=${movingMin}, max=${movingMax}) < N/2; shared budget throttles concurrent zones ` +
          `(usedMs=${budget.usedMs.toFixed(2)}, burstMs=${budget.burstMs})`,
      );
    }
    if (totalDistance <= 0) throw new Error('benchmark sanity: multi-zone moved nothing');
    return result;
  } finally {
    for (const f of fixtures) {
      f.probe.restore();
      f.dir.dispose();
    }
  }
}

function fmt(n: number, digits = 3): string {
  return Number.isFinite(n) ? n.toFixed(digits) : '-';
}

function printTable(rows: PhaseResult[], multi: MultiResult): void {
  const header = [
    'phase',
    'N',
    'ticks',
    'tickMed',
    'tickP95',
    'tickMax',
    'frameMed',
    'frameP95',
    'frameMax',
    'followAvg',
    'queryAvg',
    'actualAvg',
    'movingAvg',
    'moveEnough',
    'distMoved',
    'arrived',
    'failed',
    'tiles',
    'requests',
    'replans',
  ];
  const table: string[][] = [header];
  for (const r of rows) {
    table.push([
      r.phase,
      String(r.n),
      String(r.ticks),
      fmt(r.tickMs.median),
      fmt(r.tickMs.p95),
      fmt(r.tickMs.max),
      fmt(r.frameMs.median),
      fmt(r.frameMs.p95),
      fmt(r.frameMs.max),
      fmt(r.followMs.mean),
      fmt(r.queryMs.mean),
      fmt(r.actualMs.mean),
      `${r.movingAvgPerTick}/${r.n}`,
      String(r.movingEnough),
      fmt(r.totalDistanceMoved, 1),
      String(r.arrivals),
      String(r.failures),
      String(r.tiles),
      String(r.requests),
      String(r.replans),
    ]);
  }
  table.push([
    'multi-4x16',
    String(multi.totalAgents),
    String(multi.ticks),
    '-',
    '-',
    '-',
    fmt(multi.frameMs.median),
    fmt(multi.frameMs.p95),
    fmt(multi.frameMs.max),
    '-',
    '-',
    '-',
    `${multi.movingAvgPerTick}/${multi.totalAgents}`,
    String(multi.movingEnough),
    fmt(multi.totalDistanceMoved, 1),
    String(multi.arrivals),
    String(multi.failures),
    String(multi.tiles),
    String(multi.requests),
    String(multi.replans),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((row) => row[i].length)));
  const line = (row: string[]) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ');
  console.log('\n=== Navigation benchmark (ms per tick; 60 Hz frame = 16.667 ms) ===');
  console.log(line(table[0]));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (let i = 1; i < table.length; i++) console.log(line(table[i]));
  console.log('');
  console.log(
    `multi-zone combined: ${multi.zones} zones x ${multi.nPerZone} NPCs = ${multi.totalAgents} agents, ` +
      `frame mean=${fmt(multi.frameMs.mean)}ms median=${fmt(multi.frameMs.median)}ms p95=${fmt(multi.frameMs.p95)}ms ` +
      `max=${fmt(multi.frameMs.max)}ms -> main-thread busy share=${fmt(multi.busyMsPerFrameAvg)}ms / 16.667ms = ${multi.busySharePct}% of a 60 Hz frame` +
      ` (movingAgents avg=${multi.movingAvgPerTick}/${multi.totalAgents}, distance moved=${fmt(multi.totalDistanceMoved, 1)})`,
  );
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const rows: PhaseResult[] = [];
const Ns = [4, 16, 64];

console.log(
  `[bench] navigation benchmark starting: dt=${DT.toFixed(5)}s speed=${SPEED} u/s; ` +
    'warm tiles pre-built, cold from unbuilt tiles, replan storm invalidates region every 60 ticks',
);

for (const n of Ns) {
  rows.push(await runPhase('warm', n, 0x1000 + n, { ticks: 1200, warm: true }));
}
for (const n of Ns) {
  rows.push(await runPhase('cold', n, 0x2000 + n, { ticks: 600, warm: false, yieldEveryTick: true }));
}
for (const n of Ns) {
  rows.push(
    await runPhase('replan', n, 0x3000 + n, {
      ticks: 1200,
      warm: true,
      invalidateEveryTicks: 60,
      yieldEveryTick: true,
    }),
  );
}
const multi = await runMultiZone(4, 16, 600);

printTable(rows, multi);
console.log(JSON.stringify({ bench: 'navigation', summary: rows, multi }));

const warmWarnings = rows.filter((r) => r.phase === 'warm' && !r.movingEnough);
if (warmWarnings.length > 0) {
  console.log(
    `[bench] NOTE: ${warmWarnings.length} warm phase(s) had fewer than N/2 moving agents; see movingAgents column above.`,
  );
}
