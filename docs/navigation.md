# Navigation

Inkforge's navigation system is a custom tiled, multi-span grid that shares the engine's
existing physical geometry — heightfield terrain, structural solids and dungeon passages —
with the movement primitives in `src/engine/movement.ts`. There is no separate navmesh
format, no WASM dependency and no per-archetype navigation data.

Status: **Phase 3 complete** — NPC navigation and locomotion integration over the Phase 1–2
foundation: scheduled-only generation (worker-preferred), persistent per-NPC navigation
state, task and Lua integration, Studio playtest diagnostics. Phase 4 (crowd avoidance
beyond the built-in separation) remains — see the roadmap.

## How it fits together

```text
NPC mind / Lua behaviour
        |
        v
Movement intention            (Phase 3)
        |
        v
World-scoped navigation service      src/engine/navigation/query.ts
        |
        v
Path following and locomotion        (Phase 3)
        |
        v
Existing physical movement validation   src/engine/movement.ts walk()/advance()
```

Navigation recommends; movement disposes. Every emitted path is verified by stepping it
through `walk()`/`advance()`, so a `complete` path is followable by construction.

## Movement profiles

Profiles are reusable engine-level movement configurations in
`src/engine/navigation/profiles.ts`, referenced by name from NPC archetypes (Phase 3) and
queries. They replace the actor dimensions that used to be hardcoded inside `walk()`.

| Profile           | Radius | Height | Step up | Step down | Max slope |
| ----------------- | -----: | -----: | ------: | --------: | --------: |
| `human` (default) |   0.28 |   1.75 |     0.4 |       1.1 |       46° |
| `critter`         |   0.20 |   0.80 |    0.35 |       0.7 |       52° |
| `large`           |   0.80 |   2.40 |     0.5 |       0.9 |       38° |

The human values derive from the original `walk()` constants: body-radius skin 0.26–0.28,
head probe at 1.68 → height 1.75, slope 46°. Calling `walk()`/`advance()` without a profile
keeps the legacy behaviour bit-for-bit. With an explicit profile the actor's **own**
dimensions are used — no human minimums are inherited — and the probes scale with them:
head probes `0.21h / 0.52h / 0.96h`, headroom ray `0.21h → 0.99h`, structure-ray extension
`+radius`, collider skin `radius`, collider vertical filter `height`. Two lateral probes of
length `radius` are added at the destination so a body cannot clip a wall beside its
direction of travel; these apply to explicit profiles only. Like the band clearance above,
the lateral probes are a **bounded sampling approximation** (two rays at one height), not a
continuous swept-collider test; the walk verification as a whole is the guarantee that
paths do not clip. The per-substep drop limit `from.y - 0.14` is unchanged — it limits
downward displacement per substep, not the traversable drop; `stepDown` is the
navigation-side equivalent.

## Shared multi-span dataset

`src/engine/navigation/tile.ts` and `geometry.ts` build tiles of 16 × 16 units at a 0.5-unit
sampling resolution (32 × 32 columns). Every X/Z column can hold up to 16 independently
navigable spans — a bridge over a road, a two-storey building and crossing dungeon passages
are all first-class. Span facts live in parallel typed arrays (no per-span objects):

| Array                    | Fact                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `floors: Float32Array`   | Floor elevation (1 unit = 1 m)                                        |
| `ceilings: Float32Array` | Ceiling elevation; topmost open span gets floor + 64                  |
| `clearance: Uint8Array`  | Horizontal clearance per height band, in 0.1-unit steps (255 = ≥ 1.6) |
| `slopes: Uint8Array`     | Surface slope in degrees                                              |
| `counts` / `offsets`     | Per-column span count and prefix-sum                                  |

**Clearance is recorded in three height bands** (probe heights 0.3 / 0.9 / 1.6 above the
span floor) so one shared dataset distinguishes short and tall actors:
`spanClearanceAtHeight(tile, col, i, height)` returns the conservative minimum over the
bands an actor of that height actually meets. A 1.4 m lintel therefore leaves a critter
(0.8) unaffected while reducing a human's (1.75) clearance — no per-profile duplication.
This is a **sampling approximation, not a swept-collider guarantee**: obstacles are probed
at three discrete heights and eight directions per band, quantized to 0.1 units; geometry
that falls between probe heights or directions can be missed by the dataset. The physical
`walk()` verification is the authority — a path that would actually clip is reported
`partial`, never `complete`.

Generation per column: terrain boundary from `Terrain.sample` (material `65535` holes
excluded), then a downward `Surfaces.hit` sweep when the scene has structural geometry
(`solidRevision > 0`). The sweep starts above the highest real surface — terrain **and**
structure — so tall buildings and elevated platforms are never invisible; the previous
terrain-relative bound dropped anything more than 32 units above the ground. **Sweep
limits:** the start height is `min(512, max(8, max(terrain, structural) + 4))` and the sweep
descends up to 512 units, recording at most 32 boundaries per column and 16 spans per
column — anything above the 512 cap, or beyond 32 stacked surfaces in one column, is not
indexed. A span is kept only if `support()` confirms it is standable. Clearance is quantized
**down** (never up), and structural slope comes from four offset probe rays.

Tiles are generated lazily and independently; nothing eagerly builds a 4096² world.
Measured on Windows (Bun 1.4.4): terrain-only tile 0.65 ms, plain structural tile ~11 ms,
heavy structural tile ~25 ms.

## Query service

`src/engine/navigation/query.ts` exposes a world-scoped service independent of the grid
representation:

```ts
const nav = createNav({ zone, scene }, { maxExpansions?: 8000, maxTilesPerQuery?: 48, tileRadius?: 64 });
nav.closestPoint(point, 'human');            // Point | undefined — cheap standable sampling
nav.findPath(from, to, 'human', { maxExpansions?, timeLimitMs? }); // PathResult (+ timeLimited flag on budget)
nav.checkReachability(from, to, 'human');    // { reachable, status, path }
nav.isReachable(from, to, 'human');          // boolean convenience
nav.randomPointNear(point, radius, 'human'); // Point | undefined — radius enforced after snapping
nav.randomReachablePointNear(origin, radius, 'human'); // { point?, status } — connectivity proven
nav.stats();                                 // { tiles, spans, buildMs, bytes }
nav.dispose();
```

`findPath` first snaps both ends to the nearest profile-valid span and verifies the
physical connection from the ORIGINAL start position to the snapped start — a snap that
would silently move the actor across an obstruction yields `partial` with no verified
points, and a successful path's first point is always the original start. It then runs a
bounded A* across spans and neighbouring tiles (tiles generated on demand within
`tileRadius` and the per-query tile budget) and greedily shortcuts the raw span path.
Every shortcut candidate and every final waypoint pair is validated by stepping the
segment through `walk()` with the query profile — the verification carries the ACTUAL
simulated walker position across segments (never a waypoint overwrite) and closes any
residual displacement with extra substeps, so completion is never claimed through an
unverified positional correction, and shortcuts cannot cut underneath floating geometry
such as open-riser stairs.

**Endpoint snapping treats the requested Y as a level hint.** The destination floor may sit
up to 1.75 units _below_ the requested point (a request given at head height resolves to the
floor beneath it) and up to 0.75 units above it, with a 2.0 unit horizontal cap. A request
naming a different storey is refused rather than substituted.

Outcome semantics — only `complete` confirms arrival:

| Status        | Meaning                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `complete`    | Movement-verified path from start to goal                                                                                                |
| `partial`     | Verified up to the last valid waypoint; **not** an arrival                                                                               |
| `unreachable` | Search space exhausted — provably no route                                                                                               |
| `budget`      | Expansion, tile-budget, search-radius or wall-clock cut — **not** provably unreachable (`PathResult.timeLimited` marks a wall-clock cut) |
| `unavailable` | No valid navigation data at the start or goal                                                                                            |

A search that is constrained — by the expansion cap, the tile budget, the search radius, or
the per-query build-time budget — always reports `budget`, never `unreachable`. The same
applies to `randomReachablePointNear`: exhausting its finite sample attempts proves
nothing, so the aggregate outcome is `budget` (individual candidates may still be proven
`unreachable`). Callers that need to distinguish "proven unreachable" from "not yet known"
must use `checkReachability`, whose `status` preserves that distinction; `isReachable` is
only a convenience wrapper.

## Scheduled tile generation

Tile building is time-budgeted, not just count-budgeted: `NavOptions.maxBuildMsPerQuery`
(default **24 ms**) bounds synchronous tile builds per query. When the budget is spent,
still-needed tiles are queued at high priority and the query returns `budget` — the
production pattern is _query, drain, retry_:

```ts
let result = nav.findPath(from, to, 'human');
while (result.status === 'budget' && nav.pending() > 0) {
  while (nav.pending() > 0) nav.tick(8); // background drain, bounded per call
  result = nav.findPath(from, to, 'human');
}
```

**Generation modes** (`NavOptions.generation`):

| Mode                 | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'inline'` (default) | Incremental, resumable draft generation on the calling thread. Tiles are built column-by-column in time-checked slices: a heavy structural tile (~90 ms atomic) progresses in ~0.7 ms slices, so ticks and query gates overshoot by at most one slice plus one column (measured worst case on the dense fixture: `tick(4)` median 4.1 ms; an occasional slice/finish overshoot to ~15–26 ms was observed on the densest tile). Drafts are byte-identical to atomic builds regardless of slice boundaries.                                                                                                |
| `'worker'`           | Off-thread generation from transferable geometry snapshots. One faces snapshot per geometry revision (~154 KB / 4,368 triangles on the heavy fixture; ~15 ms cold when the surface cache is unbuilt, ~0.16 ms warm) plus ~2.4 KB terrain slices per tile. The main thread only dispatches and integrates: measured **~0.05 ms per tile** (integration median 0.014 ms), and draining 24 heavy tiles costs **3.8 ms total main-thread work (~1.1% of wall)**. Results carry the geometry revision and stale results are discarded — invalidation during in-flight generation never publishes stale tiles. |
| `'auto'`             | Worker when one can be constructed, silently falling back to inline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Both modes share the same generation core and produce byte-identical tiles. Worker
construction: Vite bundles `nav-worker.ts` natively for the browser/desktop client
(same pattern as the terrain generator worker); the authoritative server ships a
pre-bundled `runtime/nav-worker.js` beside the executable, exactly like `glue.wasm`,
located via `INK_RUNTIME_DIR`.

- `nav.tick(budgetMs = 4)` dispatches (worker mode: posts the due snapshot, then queued
  tiles in priority order under a 16 in-flight cap) or steps drafts (inline mode) within
  the budget. Dispatch is not budget-bound (sub-0.1 ms); the snapshot and drafts are.
- `nav.requestTilesAround(x, z, radius, priority?)` enqueues prefetch or diagnostic tiles
  without building.
- `ensureTile` and `ensureAround` are explicitly **synchronous build primitives** that
  bypass the query budgets; bounded generation uses `requestTilesAround` + `tick`.
- Setting `maxBuildMsPerQuery: 0` disables synchronous generation entirely — every query
  path queues tiles and returns `budget`/undefined; in worker mode even the snapshot is
  deferred to `tick`. This is the supported mode for production callers that must never
  generate tiles synchronously.
- `nav.pending()` reports un-integrated work (queued + in-flight); `stats()` reports
  tile/span totals, `hierarchyBytes`, `mode`, `inFlight`, `workerError` and
  `workerTileErrors`. Studio's overlay drains via `tick` each frame with
  `generation: 'auto'`; the authoritative server simulation uses `generation: 'auto'`
  with `maxBuildMsPerQuery: 0` and drains through its fixed tick.

**Worker lifecycle.** A constructed Worker object is not a functioning worker, so the Nav
runs a small state machine: `starting` until the snapshot acknowledgement arrives, `ready`
thereafter. Failures are detected from worker `onerror`/`onmessageerror` events, structured
error envelopes (tile errors carry the failing request's identity; a tile is retried once,
then dropped with a counter, escalating to worker failure after > 4 tile errors), and a
lazily evaluated liveness watchdog (`workerLivenessMs`, default 10 s — checked on `tick`
and query entry, no timers, so nothing strands for any host that pumps ticks or queries).
On failure the worker is terminated, in-flight capacity is released and entries requeue;
bounded reconstruction retries (`workerRetries`, default 2) re-dispatch only after the new
snapshot ack, with revision guards intact. When retries are exhausted, `generation: 'auto'`
switches permanently to inline generation (the queue drains through drafts), while explicit
`generation: 'worker'` exposes the failure — the queue is dropped, `stats().workerError` is
set and queries short-circuit to `unavailable` rather than stalling. `dispose()` is
idempotent and late worker messages publish nothing.

**Ownership model.** Each `Nav` instance leases at most one worker from a shared
process-wide pool (`src/engine/navigation/worker-pool.ts`, default cap 4,
`INK_NAV_WORKER_CAP`), constructed through `NavOptions.workerFactory` (default: the
Vite-bundled worker source on the client, the packaged `runtime/nav-worker.js` via
`INK_RUNTIME_DIR` on the server), with a per-instance in-flight request cap of 16.
**Availability follows outstanding work, not zone lifetime**: a Nav that has no queued or
in-flight work for `workerIdleReleaseMs` (default 3000 ms wall) releases its worker back to
the pool and lazily re-acquires (re-posting the geometry snapshot) when work arrives again.
Dispose returns the worker to the pool for reuse instead of killing it, transport errors
retire it, and when the cap is exhausted further zones fall back to inline generation
automatically.

**Shared work budget.** Cross-zone navigation work is paced by a process-wide sliding
window of **actual execution time** (`src/engine/navigation/budget.ts`): sustained
allowance 12 ms per 50 ms window (`INK_NAV_BUDGET_WINDOW_MS` /
`INK_NAV_BUDGET_PER_WINDOW_MS`) plus a **bounded burst ceiling** of 12 + 24 = 36 ms
(`INK_NAV_BUDGET_DEBT_MS`). Callers reserve a slice, run the query with that slice as a
real wall-clock deadline (`findPath(..., { timeLimitMs })`), and reconcile the reservation
with the measured elapsed time, so a query that takes 30 ms consumes 30 ms (overruns eat
the burst; underruns credit back). A single query can take up to the remaining burst
ceiling (at most ~36 ms — the request slice grows 12 → 24 → 32 ms on time-limited
retries), and once the burst is spent further claims return 0 until the sliding window
ages the charges out. What this does **not** guarantee: hard preemption of an in-flight
query, zero overshoot at the deadline (checked every few expansions/substeps), or that
`usedMs` never exceeds the sustained `budgetMs` — it can reach the burst ceiling after
reconciliation.

## NPC navigation integration

`NavDirector` (`src/engine/navigation/director.ts`) turns movement intentions into
budgeted navigation and physical movement. One director lives inside every authoritative
`Simulation` — the same class runs Studio playtest and the authoritative server, so NPC
movement, replication (`scene.refresh` → `Op.Node` broadcasts) and persistence behave
identically in both. Non-authoritative clients never tick it.

- **Intent ownership (AI vs Lua).** Every intent records its `owner` (`'ai'` or `'lua'`,
  default `'lua'`). Lua/scripted intents take precedence: an AI submission refuses
  (`moveToPoint`/`moveToEntity` return `false`) while a Lua-owned intent is active, while
  Lua replaces AI. `cancel(id, owner)` only cancels an intent of that owner. Events carry
  the owner, and the AI manager ignores non-AI events (a Lua arrival never completes an
  unrelated AI task). With `useBuiltInLocomotion: false` the AI submits, replaces and
  cancels nothing, and AI-owned intents are never self-driven — disabling built-in
  locomotion reliably disables built-in movement, while Lua-controlled movement keeps
  working.
- **Intents** are submitted once at AI decision time: Wander samples a standable
  **reachable** destination (from the NPC's current floor), ApproachEntity/Socialize
  navigate to the live target entity, InvestigateStimulus walks to the stimulus position,
  FleeDanger navigates to the scorer's away-point (a legacy defect steered toward the
  threat — fixed), Idle and InteractEntity cancel. Decision-making is unchanged: the
  utility scorer, traits, perception, memories and Lua hooks all keep their existing
  contracts; navigation executes intentions, it does not decide them. The AI resolves
  point targets through `groundPoint(x, z, hintY)` (the standing floor at that XZ at or
  below the hint — never probing above it) before submitting.
- **Request pipeline**: at most 4 new path requests per tick, 8 in flight, one outstanding
  per agent, with a request backoff. Each request claims a time slice (default 16 ms
  growing 16 → 32 ms on time-limited retries, `queryBudgetMs`/`queryMaxMs`) and runs
  with that as its wall-clock deadline; `PathResult.timeLimited` distinguishes a
  wall-clock cut from a semantic constraint. A `budget` result with tiles pending retries
  when the queue drains; a time-limited `budget` retries on backoff with a grown slice (up
  to `maxTimeRetries`, then fails `budget`). When the shared window truncates a claim
  below the intended slice (other zones consumed the burst), the attempt does not consume
  the growth retry — it waits and retries the same slice (bounded: 6 consecutive truncated
  waits, then fails `budget`), so budget contention delays a query instead of failing a
  viable route. A non-time-limited constrained `budget` (expansion cap, radius) retries
  only on backoff and fails `budget` after 3 tries — never a retry storm. Unreachable
  targets fail in ≤ 4 requests with a 5 s cooldown (matched in X, Z **and** Y); the AI's
  failure handler switches the task so no target is retried continuously.
- **Movement** follows waypoints through `advance()` with the entity's movement profile
  (slope, steps, collision all physical). Explicit point destinations preserve the
  caller's level Y exactly — the navigation snap validates or refuses it (`unavailable`);
  `groundPoint` is used only for agent bodies and entity targets. A body whose authored
  transform is off-floor is grounded at its own position before movement/arrival checks.
  Arrival requires horizontal proximity within the stop distance and vertical agreement
  within `max(0.3, stepUp)` for the profile; waypoint advancement requires both horizontal
  reach and vertical agreement, so a waypoint on another floor is never skipped. Stuck,
  displacement, target-moved and invalidation-marked paths replan (bounded: 3 per intent,
  2 s cooldown); a complete path that ends at the body's XZ but fails arrival (e.g. the
  wrong level) accumulates the stuck timer instead of spinning silently. Entities the AI
  does not drive — `useBuiltInLocomotion: false` NPCs and plain scripted entities — are
  self-driven by the director's tick (Lua-owned intents only), exactly one movement per
  entity per tick.
- **Structural changes** (spawned camps, deployables, Lua-created geometry) invalidate the
  affected tiles through the same expanded-bounds invalidation as Phase 2; an in-flight
  route replans when any remaining **segment** (from the body's current position through
  its remaining waypoints) intersects the invalidated bounds expanded by the profile's
  clearance margin — not merely when a waypoint lies inside. Removing the obstruction
  restores the direct route. Moving NPCs are never navigation geometry — lightweight
  separation between moving actors on the same level (Δy ≤ 1.2) handles crowding.
- **Lua API** (see [docs/lua/world.md](lua/world.md#navigation)):
  `entity:NavigateTo(x, y, z)`, `entity:NavigateToEntity(id)`, `entity:StopNavigation()`,
  `entity:GetNavigationState()`, `World.FindReachableNear(x, z, radius)` (a **proven
  reachable** point near `(x, z)` reachable from `(x, z)`, or `nil` while navigation data is
  pending or inconclusive), plus `navigation.arrived` (carries the entity's **actual
  arrival position**) / `navigation.failed` (reason, including `budget`) /
  `navigation.interrupted` entity signals. All navigation requests go through the
  director's scheduler; Lua never generates tiles synchronously. Lua requests use the
  entity's `ai.movementProfile` when one is configured.
- **Cleanup**: intents and cooldowns for destroyed entities are pruned on the next tick.
- **Studio diagnostics**: the F9 overlay renders during playtest as well — remaining
  paths, active waypoints, destinations and failure states for the targeted (or up to 8)
  NPCs, plus aggregate agents/pending/queue/mode in the stats line.

### Phase 3 measurements

Committed benchmark: `bun run bench:navigation` (`tests/navigation-benchmark.ts`) — 64×64 flat
zone, NPC entities driven by `NavDirector` (external `follow` + director tick, mirroring
the AI loop), agents kept **continuously moving** (destinations re-issued on arrival; the
`moving` column shows the average count actively moving during sampling, and
`distMoved` confirms real travel). Times are per tick, ms; a 60 Hz frame is 16.7 ms.

| Phase                   |        NPCs |           tick median |             tick p95 |           tick max |          frame median |            frame p95 |          frame max | moving avg | dist moved |
| ----------------------- | ----------: | --------------------: | -------------------: | -----------------: | --------------------: | -------------------: | -----------------: | ---------: | ---------: |
| warm                    |           4 |                 0.006 |                0.017 |               37.3 |                 0.018 |                0.050 |               38.4 |    2.9 / 4 |        212 |
| warm                    |          16 |                 0.014 |                0.042 |               26.1 |                 0.052 |                0.229 |               26.1 |  15.3 / 16 |       1101 |
| warm                    |          64 |                 0.061 |                 3.63 |               22.0 |                 0.210 |                 3.77 |               22.1 |  53.6 / 64 |       3832 |
| cold                    | 4 / 16 / 64 | 0.009 / 0.018 / 0.067 | 0.025 / 0.036 / 4.22 | 12.8 / 22.6 / 24.2 | 0.037 / 0.071 / 0.247 | 0.084 / 0.167 / 4.70 | 12.8 / 22.7 / 24.2 |          — |          — |
| replan (invalidate 1/s) | 4 / 16 / 64 | 0.011 / 0.022 / 0.082 |  0.086 / 2.31 / 9.80 | 12.4 / 23.3 / 31.1 | 0.039 / 0.083 / 0.308 |  0.151 / 2.66 / 9.95 | 12.4 / 23.4 / 31.3 |          — |          — |
| 4 zones × 16 NPCs       |          64 |                     — |                    — |                  — |                 0.098 |                0.563 |              37.61 |  29.1 / 64 |       1043 |

- **Warm steady state**: tick medians are tens of microseconds (movement, decisions and
  smoothing), p95 is a few ms at 64 NPCs, and the max spikes (~22–37 ms) are navigation
  queries and worker replies landing on a tick — the burst the shared budget allows.
- **Cold start**: tile generation is off-thread/scheduled, so tick medians stay sub-ms and
  maxima ~12–24 ms (snapshot dispatch + worker warm-up).
- **Replan storm** (wrong-direction invalidation every second): p95 reaches 9.8 ms and
  67 of 1200 ticks end in `budget` failures at 64 NPCs — each invalidation clears the
  connectivity caches and corridor LRU, so mass replanning is the known heavy path; the
  benchmark reports it rather than hiding it.
- **Multi-zone**: four independent 16-NPC zones stay at **~4.1 % of a 60 Hz frame**
  (frame mean 0.69 ms over 600 ticks) but the shared budget throttles concurrent
  queries: on average only ~29 of 64 agents are moving at once. The throttling is the
  budget working as designed; single-zone 64 NPCs keeps ~54/64 moving.

**Why workers for the server**: with multiple zones and NPC navigation active, inline
slicing still consumes simulation-thread budget on every tick, scaling linearly with
zones. Measured draining four heavy zones concurrently: inline occupies **99.85%** of
the main thread versus **7.12%** with workers (~1.8% per zone) — identical tile bytes.
Worker total wall time is somewhat longer (transfer + snapshot rebuild + first-tile JIT
warm-up), which is the correct trade for predictable simulation latency.

## Hierarchical routing

Queries farther apart than `NavOptions.corridorThreshold` tiles (default 2, i.e. 32 units)
first compute a **tile corridor** with `findTileCorridor`
(`src/engine/navigation/portals.ts`): tile spans are clustered into routable levels
(consecutive floors within 1.0 unit merge — a staircase links the ground and upper clusters),
portal crossings between adjacent tiles mirror the local A* compatibility rule exactly, and
an A* over `(tile, level)` nodes produces the corridor. The corridor is cached per
(profile, geometry revision, blocker revision, start/goal tiles).

- Corridor `found` → the detailed local A* is constrained to the corridor tiles plus a
  1-tile padding ring. **The hierarchy is an optimisation, never an authoritative proof**:
  its level clusters group spans by elevation (not internal connectivity) and its
  crossings mirror strict span validity without the local search's step-approach exemption,
  so a corridor verdict can be wrong in either direction. Consequently, a corridor
  `blocked`, or a corridor-`found` local search that fails, falls back to ONE unconstrained
  local search within the remaining query budget. `unreachable` is only ever concluded by
  an UNCONSTRAINED local search exhausting its space; resource limits report `budget`.
- Corridor results are cached per (profile, geometry revision, blocker revision, resolved
  start level, resolved goal level) — queries between different floors of the same tile
  pair never share results — and only `found` corridors are cached; failures are recomputed
  at most once per query.
- Corridor `budget` (cold cache, tiles not yet built) degrades to the unconstrained
  Phase 1 local search rather than failing.
- Short queries skip the hierarchy entirely and behave exactly as Phase 1.
- `nav.corridorFor(from, to, profileName?)` exposes the corridor for diagnostics, bounded
  by the same build budget as queries.

Connectivity caches are keyed by profile and synced to the geometry revision
(`ConnectivityCache.sync`), so edits and invalidations recompute crossings lazily.
Crossings are retained per level pair (up to 32, spatially spread along the tile edge)
with their two participating spans, and blocker filtering applies the exact local span
predicate to those endpoints — blocking one crossing never seals a level pair that still
has an open crossing.

## Dynamic geometry

**Temporary blockers** never touch the dataset. `nav.addBlocker({ minX, maxX, minZ, maxZ,
minY, maxY })` registers a query-time exclusion: spans whose column lies inside the blocker
and whose `[floor, floor + height)` range overlaps it are rejected during snapping, search,
smoothing and verification alike (portal crossings filter live too, via a cache subclass).
`nav.removeBlocker(ref)` restores connectivity immediately — no rebuilds. Sealing the only
route with complete tile data yields a provable `unreachable`; blocking one of several
routes lets the search discover alternatives.

**Structural changes** (new bridges, platforms, moved walls) go through
`nav.invalidateGeometry(bounds?, previousBounds?)`: a tile is disposed when the rectangle
formed by expanding its bounds by the geometry sampling reach (`CLEARANCE_LIMIT` + 0.01 on
each side) intersects the given bounds — a change just outside a tile still invalidates
that tile, because clearance sampling reads faces up to that reach beyond tile edges. When
`previousBounds` is provided (geometry that moved), both the old and new affected regions
are invalidated. The geometry revision bumps, connectivity and corridor caches invalidate,
and affected tiles rebuild lazily through the scheduler. A newly placed bridge becomes
routable after invalidation; removing it and invalidating again restores the previous
verdicts.

## Known approximations

- **Step-approach clearance.** A column whose stored clearance misses the profile radius by
  at most one quantum (0.1 unit) may still be entered when it borders a climbable step-up
  span, because the clearance probe next to a stair's first riser is dominated by that
  riser. Real walls have no step neighbour and stay blocked, and physical verification
  remains the authority — a path that would actually clip is reported `partial`, not
  `complete`.
- **Corner cutting** is blocked only where the orthogonal columns' data is available; when
  a neighbouring tile is outside the search region the diagonal is allowed and the physical
  verification decides. The corner check is a data optimisation, not a physical rule.
- Clearance is quantized at 0.1 units and capped at 1.6; water is ignored (no swim/wade
  profiles); ceiling clearance is per column only.
- Dynamic obstacles (spawned tents/campfires) are **not** reflected: datasets are static per
  `solidRevision`/terrain state. Spawned colliders are still enforced by `walk()` at
  runtime, so verified paths are never unsafe, but they can be stale.
- The overlay is editor-only and mouse/keyboard oriented, matching the rest of Studio.

## Studio overlay

A diagnostic view of the generated geometry — not an authoring workflow. Available in the
editor for accounts with `developer.debug`:

- **F9** toggles the overlay; **Ctrl+F9** (or Shift+F9) cycles the movement profile
  (`human → critter → large`).
- Teal/green quads are profile-walkable spans (colour alternates by elevation so stacked
  floors are distinguishable); dark red quads are spans that exist but fail the selected
  profile (too steep, too low, too narrow).
- Amber lines mark tile boundaries.
- A yellow/orange/red polyline shows a test path from the zone spawn to the selected entity,
  coloured by query status.

Tiles generate progressively around the camera focus (≤ 24 per rebuild, gated to 250 ms) and
the navigation data is regenerated when the zone changes or an edit is made.

Phase 2 additions (same F9 overlay, `developer.debug`, editor mode):

- **Portals** — compatible crossings between adjacent built tiles drawn as short segments
  across each tile edge (cyan for east/west edges, purple for north/south), computed via a
  viewport-owned connectivity cache synced to the navigation revision.
- **Hierarchical route** — alongside the spawn → selection test path, the corridor tiles
  render as translucent quads and the level route as small diamonds, coloured by corridor
  status (found amber, blocked red, budget orange).
- **Pending tiles** — queued, not-yet-built tiles show as faint yellow wireframes while the
  scheduler drains them (~2 ms per frame).
- **Dynamic blockers** — every registered blocker renders as a translucent red box.
- The overlay no longer recreates the navigation service on edits: it calls
  `invalidateGeometry()` and lets the scheduler rebuild affected tiles.

## Verification

```powershell
bun run typecheck
bun test tests/navigation.test.ts
```

69 navigation unit tests cover: tile/dataset representation, multi-span columns, profile
filtering (a 1.4 m ceiling admits a critter but not a human; a 1.2-unit opening admits a
human but not a large agent), automatic stairs and bridge connectivity, slope limits, terrain
holes, interior dimensions, query outcome semantics (partial/budget never claim arrival),
radius-constrained searches reporting `budget` rather than `unreachable`, endpoint snapping
refusing to substitute another storey or move the start across an obstruction, physically
verified budget-limited paths, goals blocked by entity colliders reporting `partial`,
sampling radius enforced after snapping, sampling exhaustion reported as `budget`, elevated
structures beyond the old sweep height, diagonal corner obstructions, the step-approach
clearance exemption, and profile-less movement regression — plus Phase 2: bounded
generation (budget → drain → complete), tick time budgets, request priority, corridor use on
long routes, corridor-proven unreachability, blocker rerouting and restoration,
ground-level immunity to elevated blockers, sealed-route proof, bridge invalidation
lifecycle, bounds-scoped invalidation, and hierarchy skipping on short routes — plus the
correction pass: per-crossing blocker isolation, cross-floor corridor cache separation
(including poisoned-cache protection), step-exemption routes completing past blocked
corridors, out-of-padding alternatives after failed corridor constraints, expanded
invalidation reach with moved-geometry bounds, and fully scheduled zero-budget
generation — plus the generation-latency pass: worker-mode byte-identity, in-flight
staleness discarding, priority and in-flight-cap dispatch, scheduled-only zero-sync
worker queries, and inline/auto mode identity — plus the worker lifecycle pass: startup
failure with inline fallback (auto) and exposed unavailability (worker mode), snapshot
acknowledgement timeouts via the liveness watchdog, tile errors retried once then dropped
without affecting other entries, worker termination with outstanding requests, bounded
retry recovery with a replacement worker, stale responses never publishing, and clean
mid-flight disposal — all through an injectable worker factory. The Phase 3 correction
pass adds: time-limited queries (`timeLimited` flag, bounded wall time), sliding-window
budget with reconciled actual time and burst ceiling, pooled worker idle release and lazy
re-acquire (byte-identical after re-acquire).

`tests/npc-navigation.test.ts` (23 tests) covers end-to-end NPC behaviour through the
integrated stack (Simulation → AI decisions → director → worker generation): wandering
with actual arrival, obstruction+interact, stairs, flee-away, mid-flight replan and
recovery, unreachable and constrained-budget failures without retry storms, Lua-driven
movement with signals, zone disposal under pending generation, two concurrent zones under
the shared budget, the replication marker — plus the correction pass: AI/Lua intent
ownership (`useBuiltInLocomotion: false`, Lua precedence, event owner gate), multi-storey
floor semantics (preserved levels, floor-aware arrival/waypoints/cooldowns), between-waypoint
invalidation replans, destroyed-entity pruning, same-floor-only separation, speed
resolution (intent/entity/override), Lua profile propagation and actual arrival signal
coordinates, same-XZ stuck recovery, proven `samplePointNear`/`FindReachableNear`, and
Lua `FindReachableNear` pending/data semantics.

`Server/tests/npc_replication.test.ts` verifies a moving NPC's transform reaches an
attached participant as decoded `Op.Node` packets through the real `World` tick/replication
path. `bun run bench:navigation` reproduces the Phase 3 measurements above.

## Phase 1 → Phase 2 measurements

Identical fixtures, single Windows machine (Bun 1.4.4), Phase 1 measured at commit
`4baa6f8` via a git worktree:

| Measurement                           | Phase 1                     | Phase 2                                                                                                |
| ------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| Flat 128² diagonal, cold synchronous  | 38.5 ms, 231 exp, 30 tiles  | 121 ms via drain-retry, 231 exp, 64 tiles                                                              |
| Flat 128² diagonal, warm              | 3.13 ms median              | 3.12 ms median                                                                                         |
| Two-storey ascent, cold synchronous   | 101 ms, 215 exp             | 103 ms via drain-retry, 215 exp                                                                        |
| Two-storey ascent, warm               | 16.0 ms median              | 16.4 ms median                                                                                         |
| Structural tile build                 | 6.4 ms median               | 7.4 ms median (single-run noise)                                                                       |
| Worst-case dense structural tile      | —                           | ~85–103 ms atomic (heavy fixture)                                                                      |
| Memory, 128² fully built              | 1.11 MB tiles, 65,536 spans | 1.11 MB tiles + 0.82 MB hierarchy (total ≈ 1.96 MB after one corridor query; `stats().hierarchyBytes`) |
| Inline `tick` (bounded slicing)       | —                           | `tick(4)` median 4.1 ms; dense-tile slice/finish overshoot to ~15–26 ms observed                       |
| Worker main-thread per tile           | —                           | ~0.05 ms (integration median 0.014 ms); 24 heavy tiles = 3.8 ms total                                  |
| Four heavy zones drained concurrently | —                           | inline 99.85% main-thread busy vs worker **7.12%**; identical tile bytes                               |

Warm-path performance, memory and short-route behaviour are unchanged. The cost of bounded
generation is cold long-distance latency: a first query that exceeds its 24 ms build budget
returns `budget` (possibly after exploring the tiles it already has), and completion needs
the drain-retry round. Studio's overlay and the future server loop avoid this by draining
in the background before queries need the data. Total memory now includes the hierarchy
caches (`stats().hierarchyBytes` — connectivity levels, portal crossings and cached
corridors), which the earlier "identical memory" comparison did not account for.

## Phase 2 limitations

- Cold long-distance queries pay a drain-retry round (see the measurements above); warm
  queries are unchanged. The build budget bounds tile _generation_, not total search wall
  time — an A* over already-built tiles still runs to its expansion cap.
- Tile generation is incremental in inline mode (column slices) and fully off-thread in
  worker mode; neither has real-time bounds. Inline slices overshoot by one slice plus one
  column (observed up to ~26 ms on the densest tile); worker mode overshoots only on the
  one-time per-revision snapshot dispatch (~10 ms) and first-tile JIT warm-up.
- Workers are opt-in (`generation: 'worker' | 'auto'`); the default remains inline until
  host applications adopt them (Studio already opts in via `'auto'`). Asynchronous worker
  failure is fully recoverable (`'auto'` falls back inline permanently; `'worker'` exposes
  the failure and short-circuits queries), and the lifecycle is regression-tested through
  an injectable worker factory.
- The hierarchy clusters spans by elevation, not internal connectivity, and its crossings
  omit step-approach exemptions — it is strictly an optimisation. Any corridor failure
  falls back to an unconstrained local search within the remaining budget, so corridor
  mistakes cost performance, never correctness.
- Corridor granularity is the tile (16 units); corridor `budget` on cold caches falls back
  to unconstrained local search rather than failing.
- Blockers are checked at span/column granularity (column centre inside the blocker rect);
  sub-cell-precision blocker shapes are approximated by their bounds.
- **Phase 3 limits:** a single synchronous navigation query can take up to the shared
  burst ceiling (~36 ms) and NPC request ticks show max spikes in that range; there is no
  hard preemption inside a query. Geometry invalidation clears the connectivity caches and
  corridor LRU, so a mass replan storm (invalidate every second across a 64-NPC zone) sees
  p95 ~10 ms and some `budget` failures. Under four concurrent zones the shared budget
  throttles query throughput (~29 of 64 agents moving on average), deliberately trading
  movement rate for a bounded simulation thread. The legacy `detour()` remains only as the
  no-director fallback; NPC crowd avoidance beyond the built-in separation is not started.

## Roadmap

| Phase | Scope                                                                                                                                                                                                                                           |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ~~2~~ | ~~Portal/hierarchical routing; dynamic blockers; invalidation; scheduled generation~~ **done**                                                                                                                                                  |
| ~~3~~ | ~~`stepLocomotion()` integration behind `Nav`; server-side background draining; profile-driven movement; remove the 128-node `detour()`; Lua navigation bindings~~ **done** (the legacy `detour` remains as the no-director fallback path only) |
| 4     | Crowd: simple local separation first (no DetourCrowd)                                                                                                                                                                                           |
| Later | Water regions with independent elevations and wade/swim profiles; terrain LOD and disk paging driven by profiling                                                                                                                               |

The backend comparison (custom multi-span grid vs Recast/Detour) that produced this
architecture is recorded in the Phase 1 investigation; Recast remains a fallback if
fundamental performance or correctness problems appear.
