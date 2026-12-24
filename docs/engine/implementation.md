# Architecture & measurements

## Module boundaries

- **Single `Session` & canvas:** `Modes` gates edits and history. Studio runs the same simulation code as the Player distribution. Entering the editor stops running scripts; Playtest clones the authored zone and discards the clone on exit.
- **Zone & scene:** `Zone` owns terrain buffers, palette, environment, entity records and resources. Spatial queries use 16-unit sectors. Matrices derive from local transforms via Three.js helpers. Meshes, instance indices, GPU buffers and cameras are disposable views.
- **Terrain & composite materials:** One shared vertex grid including borders; sample edits dirty incident chunks. Collision and raycasting solve the same piecewise planar triangles as the index buffer. Holes reserve material index `65535`. Version 1 `.inkforge` stores `heights` plus four orthogonal cell layer buffers (`materials`, `resources`, `covers`, `effects`).
- **Simulation & Lua:** A 60 Hz fixed accumulator drives movement, triggers, timers and `OnFixedUpdate`. Script execution uses Wasmoon-backed `WebLuaBridge`. Client and server hash loaded scripts into memory (`getScriptDigests(zone)` / `World.scriptDigests`) for inspection and future integrity verification; no manual hash allowlists gate execution.
- **Dimensions & movement:** Empty grids retain bounds without heightfield samples. Structural entities store `solid` boxes or a `dungeon` section graph from which rendering and collision rebuild. Movement samples support below feet, checks clearance and resolves obstacles in substeps.
- **Rendering:** Terrain generation above 65,536 cells uses a worker. Mesh building runs on the render thread with a per-frame scheduling budget. Chunks cull against the camera frustum, capped at `maxChunkRadius` (default 16).

## Local benchmark snapshot

Single Windows run (Bun 1.4.4, cell size `1`, `64`-cell chunks). Chunk time is the median of 16 headless builds without GPU upload.

| Side (m) | Generate (ms) | Encode (ms) | Decode (ms) | Chunk (ms) | File (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 128 | 43.00 | 4.22 | 12.83 | 10.70 | 0.79 |
| 512 | 130.48 | 5.18 | 28.58 | 9.80 | 2.20 |
| 1024 | 519.74 | 3.98 | 94.15 | 7.92 | 6.71 |
| 2048 | 1812.27 | 12.80 | 388.91 | 8.81 | 24.72 |

With `1,877` entities, 600 fixed updates averaged `0.61 ms` (2 scripts), `0.69 ms` (100 scripts) and `2.89 ms` (1,000 scripts). Initializing 1,000 attachments took `954 ms`. Reproduce with `bun run profile`.

## Verification workflow

```powershell
# Typecheck + headless unit & integration tests (incl. server tests)
bun run typecheck
bun test

# Full cross-platform build + packaged desktop multiplayer smoke test (ports 7310-7312 free)
bun run build:all
bun run smoke:multiplayer

# Individual offline packaged desktop smoke checks
bun desktop/smoke.ts --studio
bun run smoke:desktop
```

## Known engineering scope & limits

- Heightfields have a single water plane per zone (no hydrology, terrain LOD or disk paging). Max dimension is `4096` cells per axis.
- Reliable ordered WebSocket transport at 20 Hz server ticks (can stall under packet loss).
- Single gateway per realm (no gateway federation).
- Server zones run in separate Wasmoon VMs with per-call `luaTimeoutMs` timeouts, but without hard per-script memory quotas against hostile Lua.
- Linux cold-start Lua mounting remains an unresolved reliability issue in WSL testing: the default `luaTimeoutMs` can time out before the gateway restarts and recovers the child server. Native Linux hardware and larger timeout settings still require verification.
- No mobile control scheme or non-Windows desktop packaging yet.
