# Navigation

Inkforge's navigation system is a custom tiled, multi-span grid that shares the engine's
existing physical geometry — heightfield terrain, structural solids and dungeon passages —
with the movement primitives in `src/engine/movement.ts`. There is no separate navmesh
format, no WASM dependency and no per-archetype navigation data.

Status: **Phase 2 complete** — scheduled generation, hierarchical routing, dynamic
geometry, extended Studio diagnostics — on top of the Phase 1 dataset, profiles, query API
and physical verification semantics, which are all retained. Phases 3–4 are next — see the
roadmap.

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
nav.findPath(from, to, 'human', { maxExpansions? }); // PathResult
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

| Status        | Meaning                                                                               |
| ------------- | ------------------------------------------------------------------------------------- |
| `complete`    | Movement-verified path from start to goal                                             |
| `partial`     | Verified up to the last valid waypoint; **not** an arrival                            |
| `unreachable` | Search space exhausted — provably no route                                            |
| `budget`      | Expansion, tile-budget or search-radius constraint hit — **not** provably unreachable |
| `unavailable` | No valid navigation data at the start or goal                                         |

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

- `nav.tick(budgetMs = 4)` builds queued tiles (highest priority first, ties nearest the
  latest query focus) until the time budget is spent. **Tile generation is atomic, not
  real-time**: a tick cannot preempt a tile mid-build, so a single tick overshoots by up to
  one full tile build. There are no hard real-time bounds. Measured on the heavy structural
  fixture (dense 8×8 cluster, 365 solids): a worst-case dense tile builds in ~85–103 ms, so
  `tick(2)` on a freshly enqueued heavy queue costs ~70–130 ms per tick (one tile); on
  terrain-only queues `tick(2)` costs ~2–3 ms (3–4 tiles). Callers with tight frame budgets
  should keep heavy tiles drained ahead of time via background priority prefetch.
- `nav.requestTilesAround(x, z, radius, priority?)` enqueues prefetch or diagnostic tiles
  without building.
- `ensureTile` and `ensureAround` are explicitly **synchronous build primitives** that
  bypass the query budgets; bounded generation uses `requestTilesAround` + `tick`.
- Setting `maxBuildMsPerQuery: 0` disables synchronous generation entirely — every query
  path (snapping, local search, corridor, sampling) queues tiles and returns
  `budget`/undefined, and the caller drains via `tick`. This is the supported mode for
  production callers that must never generate tiles synchronously.
- `nav.pending()` reports the queue depth. Studio's overlay drains ~2 ms per frame; the
  authoritative server simulation will do the same in Phase 3.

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

53 navigation tests cover: tile/dataset representation, multi-span columns, profile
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
invalidation reach with moved-geometry bounds, and fully scheduled zero-budget generation.

## Phase 1 → Phase 2 measurements

Identical fixtures, single Windows machine (Bun 1.4.4), Phase 1 measured at commit
`4baa6f8` via a git worktree:

| Measurement                          | Phase 1                     | Phase 2                                                                                                |
| ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| Flat 128² diagonal, cold synchronous | 38.5 ms, 231 exp, 30 tiles  | 121 ms via drain-retry, 231 exp, 64 tiles                                                              |
| Flat 128² diagonal, warm             | 3.13 ms median              | 3.12 ms median                                                                                         |
| Two-storey ascent, cold synchronous  | 101 ms, 215 exp             | 103 ms via drain-retry, 215 exp                                                                        |
| Two-storey ascent, warm              | 16.0 ms median              | 16.4 ms median                                                                                         |
| Structural tile build                | 6.4 ms median               | 7.4 ms median (single-run noise)                                                                       |
| Worst-case dense structural tile     | —                           | ~85–103 ms (heavy fixture, atomic)                                                                     |
| Memory, 128² fully built             | 1.11 MB tiles, 65,536 spans | 1.11 MB tiles + 0.82 MB hierarchy (total ≈ 1.96 MB after one corridor query; `stats().hierarchyBytes`) |
| Per-tile synchronous batch           | 73 ms median                | `tick(2)`: ~2–3 ms median on terrain, ~70–130 ms when a heavy tile is due                              |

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
- Tile generation is atomic with no real-time bounds: a `tick` overshoots by up to one
  full tile build, which on the worst-case dense structural fixture is ~85–103 ms.
- The hierarchy clusters spans by elevation, not internal connectivity, and its crossings
  omit step-approach exemptions — it is strictly an optimisation. Any corridor failure
  falls back to an unconstrained local search within the remaining budget, so corridor
  mistakes cost performance, never correctness.
- Corridor granularity is the tile (16 units); corridor `budget` on cold caches falls back
  to unconstrained local search rather than failing.
- Blockers are checked at span/column granularity (column centre inside the blocker rect);
  sub-cell-precision blocker shapes are approximated by their bounds.
- NPC locomotion integration, Lua navigation bindings, crowd behaviour and AI authoring
  remain Phase 3+.

## Roadmap

| Phase | Scope                                                                                                                                                          |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ~~2~~ | ~~Portal/hierarchical routing; dynamic blockers; invalidation; scheduled generation~~ **done**                                                                 |
| 3     | `stepLocomotion()` integration behind `Nav`; server-side background draining; profile-driven movement; remove the 128-node `detour()`; Lua navigation bindings |
| 4     | Crowd: simple local separation first (no DetourCrowd)                                                                                                          |
| Later | Water regions with independent elevations and wade/swim profiles; terrain LOD and disk paging driven by profiling                                              |

The backend comparison (custom multi-span grid vs Recast/Detour) that produced this
architecture is recorded in the Phase 1 investigation; Recast remains a fallback if
fundamental performance or correctness problems appear.
