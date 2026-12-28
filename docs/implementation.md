# Inkforge conversion record

## Audit of the working tree

| State | Decision |
| --- | --- |
| Functional | Retain React entry in main.tsx, declarative UI renderer, anchors and store, WebLuaBridge with Wasmoon and bundled VFS, clock, CodeMirror and Web Audio. |
| Needs structure | Separate App's bridge bootstrap from lifetime of each scene. Keep viewport resize, draw and disposal with Three. Introduce fixed updates and explicit input ownership. |
| Needs generalisation | Replace the old completion examples with entity callbacks. Replace shell metadata, network-wide Vite binding and Deno desktop target. |
| Obsolete | The staged cleanup already removed the game definitions, renderer, parties, save system and game tests. Preserve those deletions. No active dungeon references remain. |
| Missing | No active simulation, world storage, terrain, selection, desktop configuration, asset adapter or entity scripts. The existing canvas is empty. |

Baseline on Windows passed Bun typecheck and Vite production build. YamAssetStudio's MIT TypeScript SDK is designed to be copied. Use its source and preserve attribution. The supplied YAML includes 2×2, 2×3 and 2×4 references. The atlas importer reads each grid or rectangle separately and discovers optional sibling maps. Keep external art out of source control.

## Delivery sequence

1. Runtime-first mode gates and host configuration, followed by terrain contracts, brush transactions and persistence.
2. Scene, spatial queries, prefabs, lifecycle and Lua signals with headless checks.
3. SDK adapter, streamed rendering, controls and an original playable example.
4. Integrated editor and saved resources. Verify the full workflow in browser and package for Windows.
5. Measure increasingly large zones and document tradeoffs.

## Visual direction

A sunlit, faceted highland lake fills the canvas. Compact slate tools with one amber accent frame the scene only while editing. Runtime orientation and input hints give way to scene navigation, inspector and a single playtest action in the editor. Water drifts, camera motion eases and hover previews track the actual ground.

## Delivered boundaries

- The application mounts one Session and one canvas. Modes gates edits and history. Studio starts the same simulation as the player distribution. Entering editor shuts the running scripts down. Playtest clones the authored zone and releases the clone on stop.
- Zone owns the grid, palette, environment, entity records and resources. The sector index uses 16-unit buckets. Matrices use Three math helpers and are derived from local transforms. Meshes, instance indices, WebGL buffers and camera objects are disposable views.
- Terrain uses one shared vertex grid, including borders. A sample edit marks every incident chunk. Queries solve the same piecewise planar triangles as the index buffer. The raycaster walks cells in XZ and splits at each diagonal. Holes reserve material index 65535. Water has its own plane and query.
- A 60 Hz accumulator advances movement, trigger detection, timers and fixed Lua callbacks. Script dispatch uses the existing Wasmoon-backed WebLuaBridge and keeps local connections in each zone closure. The current host runs a single active simulation with a shared clock.
- [Resource catalogs and publication](resources.md) cover the common asynchronous resolver, ZIP and directory adapters, revision storage contract, remote cache and shared authoring operations. The bundled and editable providers keep the existing zone files readable. [Configuration](configuration.md) covers `SettingManager`, `settings.yaml` and `gateways.json`.
- The world manifest maps stable IDs to exported resources. A transfer issues loading, loaded or loaderror events and creates a new instance. The browser uses IndexedDB. The Studio host exposes named zone operations restricted to its zone directory.
- Terrain generation above 65,536 cells uses a worker. Mesh building runs on the rendering thread with a per-frame scheduling budget. Chunk visibility uses the camera frustum. CPU elevation and material buffers remain resident for editing and collision. The renderer caps the surrounding radius at 16 chunks, so tiny chunks can expose the draw boundary before fog.
- Default terrain generation uses the first four palette entries for base, shore, rock and snow. Replace these entries in place or pass another index palette to generate. The project provider creates the sample avatar and scenery in src/project/art.ts.

## Local measurements

One Windows run using Bun 1.4.4, cell size 1 and 64-cell chunks. The headless benchmark includes the starter definitions in the encoded file. Each chunk measurement is the middle sample of 16 builds, with no GPU upload. Timings vary with warm-up, machine load and hardware.

| Side in metres | Generate ms | Encode ms | Decode ms | Chunk ms | File MiB |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 128 | 43.00 | 4.22 | 12.83 | 10.70 | 0.79 |
| 512 | 130.48 | 5.18 | 28.58 | 9.80 | 2.20 |
| 1024 | 519.74 | 3.98 | 94.15 | 7.92 | 6.71 |
| 2048 | 1812.27 | 12.80 | 388.91 | 8.81 | 24.72 |

With 1,877 entities, 600 fixed updates averaged 0.61 ms for two simple counter scripts, 0.69 ms for 100 and 2.89 ms for 1,000. Initializing the 1,000 attachments took 954 ms. Complex project scripts can cost much more. Reproduce with `bun run profile`.

A Chrome run at 1360 × 800 on a 2048² terrain with no entities sampled 60 fps during playtest, with 14 visible and 49 resident terrain chunks. A separate starter-zone sample with 1,877 entities and two signal scripts recorded 57 fps, 54 draws and 554,688 triangles. These are short local observations, not sustained performance targets.

## Verify changes

Install the [server workspace](../Server/README.md) alongside the engine. Run `bun test` and `bun run typecheck`. For browser coverage, start `bun run dev` and run the following in a separate terminal with Playwright CLI and Chrome. Use a fresh disposable browser session. The test saves a trial zone to that browser.

```powershell
npx --yes @playwright/cli open http://127.0.0.1:3000 --browser=chrome
npx --yes @playwright/cli run-code --filename=tests/workflow.js
npx --yes @playwright/cli reload
npx --yes @playwright/cli run-code --filename=tests/markers.workflow.js
npx --yes @playwright/cli close
```

Run `bun run build:all` and `bun run smoke:multiplayer` on Windows to check the packaged player and Studio clients against the same disposable realm. The test needs ports 7310–7312 free. With the optional content packs prepared under `content/packs/` (see [content/README.md](../content/README.md)), `bun run smoke:content` checks packaged Studio and Player against a disposable gateway hosting those packs; it needs ports 7310–7311 free and must not run concurrently with `smoke:multiplayer`. For separate offline checks, run `bun desktop/smoke.ts --studio` and `bun run smoke:desktop`. Each launches its compiled host hidden, waits for the rendered scene and checks mode and capability state. Both builds check download cache access. Studio also checks the zone directory through its native transport. To exercise remote reuse in a disposable browser context, build the beacon ZIP from the guide, open the Vite server with playwright-cli and run `playwright-cli run-code --filename=tests/resources.workflow.js`.

## Scope and limits

- Walking combines terrain and water with transformed structural surfaces, clearance tests and obstacle sliding. NPCs can search locally around obstacles. Transfer points support direct travel. Scripts remain responsible for project-specific rules.
- Interaction checks require the target to be within range and visible. When testing sight to a target, solids belonging to the target entity and its descendants are ignored so solid interactive props can be used from outside; unrelated solids still block, and generic `clearSight` calls without a target retain full occlusion.
- [Dimensions and the world format](dimensions.md) cover empty grids, overlapping floors, dungeon geometry and restricted instances. Heightfields have one water elevation per zone and no hydrology, terrain LOD or disk paging.
- Generation and zone bounds are finite, up to 4096 cells per axis. The format uses whole-zone containers. Imported images and full terrain buffers can consume significant memory. Large histories of regenerations are more expensive than brush deltas.
- Local playtest runs a private project copy. Connected sessions use the [authoritative zone runtime](../Server/README.md). Editor capabilities remain local policy. Only reviewed scripts should run with project privileges.
- The bundled example and authoring UI target desktop mouse and keyboard. Browser preview works with WebGL 2. No mobile control scheme or non-Windows desktop packages were tested.
