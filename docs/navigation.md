# Navigation

Inkforge's navigation system is a custom tiled, multi-span grid that shares the engine's
existing physical geometry — heightfield terrain, structural solids and dungeon passages —
with the movement primitives in `src/engine/movement.ts`. There is no separate navmesh
format, no WASM dependency and no per-archetype navigation data.

Status: **Phase 1 complete** (profiles, shared geometry, basic queries, Studio overlay).
Phases 2–4 are designed but not implemented — see the roadmap at the end.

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
keeps the legacy behaviour bit-for-bit; passing a profile scales the head probes
(`0.21h / 0.52h / 0.96h`), the headroom ray (`0.78h`), the structure-ray extension
(`max(0.26, radius)`) and the entity collider skin (`max(0.28, radius)`). The per-substep
drop limit `from.y - 0.14` is unchanged — it limits downward displacement per substep, not
the traversable drop; `stepDown` is the navigation-side equivalent.

## Shared multi-span dataset

`src/engine/navigation/tile.ts` and `geometry.ts` build tiles of 16 × 16 units at a 0.5-unit
sampling resolution (32 × 32 columns). Every X/Z column can hold up to 16 independently
navigable spans — a bridge over a road, a two-storey building and crossing dungeon passages
are all first-class. Span facts live in parallel typed arrays (no per-span objects):

| Array                    | Fact                                                 |
| ------------------------ | ---------------------------------------------------- |
| `floors: Float32Array`   | Floor elevation (1 unit = 1 m)                       |
| `ceilings: Float32Array` | Ceiling elevation; topmost open span gets floor + 64 |
| `clearance: Uint8Array`  | Horizontal clearance in 0.1-unit steps, 255 = ≥ 1.6  |
| `slopes: Uint8Array`     | Surface slope in degrees                             |
| `counts` / `offsets`     | Per-column span count and prefix-sum                 |

Generation per column: terrain boundary from `Terrain.sample` (material `65535` holes
excluded), then a downward `Surfaces.hit` sweep when the scene has structural geometry
(`solidRevision > 0`), deduplicated within 0.05. Structural slope comes from four offset
probe rays. A span is kept only if `support()` confirms it is standable; horizontal
clearance is the minimum over 8 directional rays plus terrain-cliff fraction samples.
Movement profiles are applied at **query time** — one shared dataset serves every archetype.

Tiles are generated lazily and independently; nothing eagerly builds a 4096² world.
Measured on Windows (Bun 1.4.4): terrain-only tile 0.65–1.0 ms, structural tile ~2.5–2.9 ms.

## Query service

`src/engine/navigation/query.ts` exposes a world-scoped service that is independent of the
grid representation:

```ts
const nav = createNav({ zone, scene }, { maxExpansions?: 8000, maxTilesPerQuery?: 48, tileRadius?: 64 });
nav.closestPoint(point, 'human');            // Point | undefined
nav.findPath(from, to, 'human', { maxExpansions? }); // PathResult
nav.isReachable(from, to, 'human');          // boolean
nav.randomPointNear(point, radius, 'human'); // Point | undefined
nav.stats();                                 // { tiles, spans, buildMs, bytes }
nav.dispose();
```

`findPath` snaps both ends to the nearest profile-valid span, runs a bounded A* across spans
and neighbouring tiles (8-connected, tiles generated on demand within `tileRadius` and the
per-query tile budget), then greedily shortcuts the raw span path. Every shortcut candidate
and every final waypoint pair is validated by stepping the segment through `walk()` with the
query profile — including vertical agreement on arrival and threading the simulated walker
state across segments — so shortcuts cannot cut underneath floating geometry such as
open-riser stairs.

Outcome semantics — only `complete` confirms arrival:

| Status        | Meaning                                                    |
| ------------- | ---------------------------------------------------------- |
| `complete`    | Movement-verified path from start to goal                  |
| `partial`     | Verified up to the last valid waypoint; **not** an arrival |
| `unreachable` | Search space exhausted — provably no route                 |
| `budget`      | Expansion/tile budget hit — **not** provably unreachable   |
| `unavailable` | No valid navigation data at the start or goal              |

Measured (128² scene, warm tiles): 64 m path ≈ 0.9–1 ms, ~50 m building ascent (stairs,
fresh tiles) ≈ 53–151 ms; 24 `randomPointNear` calls ≈ 0.15 ms. A 64×64 zone (16 tiles,
16,384 spans) builds in ~12 ms and costs ~0.25 MB.

## Studio overlay

A diagnostic view of the generated geometry — not an authoring workflow. Available in the
editor for accounts with `developer.debug`:

- **F9** toggles the overlay; **Ctrl+F9** cycles the movement profile (`human → critter → large`).
- Teal/green quads are profile-walkable spans (colour alternates by elevation so stacked
  floors are distinguishable); dark red quads are spans that exist but fail the selected
  profile (too steep, too low, too narrow).
- Amber lines mark tile boundaries.
- A yellow/orange/red polyline shows a test path from the zone spawn to the selected entity,
  coloured by query status.

Editing the zone recreates the navigation service on the next overlay frame, so the
diagnostics always reflect the current authored state (Phase 1 has no incremental
invalidation; Phase 2 replaces full recreation with per-tile rebuilds).

Tiles generate progressively around the camera focus (≤ 24 per rebuild, gated to 250 ms).

## Verification

```powershell
bun run typecheck
bun test tests/navigation.test.ts
```

The navigation tests cover: tile/dataset representation, profile filtering (1.4 m ceiling
admits a critter but not a human; a 1.2-unit opening admits a human but not a large agent),
automatic stairs and bridge connectivity, multi-span columns, slope limits, terrain holes,
interior dimensions, query outcome semantics (partial/budget never claim arrival), movement
regression for profile-less `walk()`/`advance()`, and generation/query performance smoke.

## Phase 1 limitations

- Bounded local A* only — long routes (many tiles) are expensive because there is no
  hierarchical portal layer yet.
- Dynamic obstacles (spawned tents/campfires) are **not** reflected: Phase 1 datasets are
  static per `solidRevision`/terrain state; spawned colliders are still enforced by
  `walk()` at runtime, so verified paths are never unsafe, but they can be stale until
  Phase 2 adds blocker overlays and invalidation.
- Clearance is quantized at 0.1 units and capped at 1.6; water is ignored (no swim/wade
  profiles); ceiling clearance is per-column only.
- The overlay is editor-only and mouse/keyboard oriented, matching the rest of Studio.

## Roadmap

| Phase | Scope                                                                                                                              |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 2     | Portal/hierarchical routing for long paths; dynamic blocker overlay + revision-keyed invalidation; new walkable structure overlays |
| 3     | `stepLocomotion()` integration behind `Nav`; profile-driven movement; remove the 128-node `detour()`; Lua navigation bindings      |
| 4     | Crowd: simple local separation first (no DetourCrowd)                                                                              |
| Later | Water regions with independent elevations and wade/swim profiles; terrain LOD and disk paging driven by profiling                  |

Design decisions and the backend comparison (custom multi-span grid vs Recast/Detour) that
produced this architecture are recorded in the Phase 1 investigation; Recast remains a
fallback if fundamental performance or correctness problems appear.
