# M5 correction verification

The correction starts at `d9a7a58` on `feat/resources-m5-character-appearance`. The packaged checks use disposable accounts and worlds. The independent run starts the east server separately from the gateway in its own working directory. West runs as a gateway-managed process. Both use the existing lease protocol.

## Acceptance evidence

| Requirement | Implementation and evidence |
| --- | --- |
| Same prefab, two revisions | Each instance carries its logical ID and exact source reference. Studio, server and Player use transient projections. The authoring tests cover serialization, dependency resolution, synchronization and overrides. |
| Per-instance editing and remote history | The inspector updates one instance. Remote entity and reference changes travel together. The packaged Mill test selects one revision, undoes and redoes the update, saves, reopens both sources, renames the older instance through the inspector and checks both rendered roots in Player. This exposed a refresh that removed the source while an edit was in progress. The fix keeps the previous sources available until hydration completes. A regression test holds a refresh pending while recording an override. |
| Concurrent libraries | Automated tests exercise disjoint exports and conflicting bare names. Identical exports can be shared. The existing bare export format cannot select between two conflicting definitions. There is no new per-export selector or packaged concurrent-library UI test. |
| Live assignment | The gateway persists the snapshot and sends the owning node a new opaque token. Packaged clients check local and observing visuals on clear and restore. The second client starts 3.5 seconds later and receives the current character. |
| Stale saves and transfers | The gateway test changes assignments between transfer reservation and claim, rejects the old lease and checks persistence after restart. Character saves cannot select an appearance. This is a controlled interleaving, without randomized race testing. |
| Stale asynchronous loads | The packaged test holds a hydrated scope across replacement, then resumes it and checks the active model and scope count. Client tests also exercise delayed loads. |
| Accounts interface | The existing Accounts panel shows the source, offers a published revision picker and previews the modular representation. Packaged automation selects a revision and uses Replace, Clear and Assign while connected. |
| Interest and authorization | The node reports peer leases from replication interest. The gateway checks owner, lease and interest on metadata and blob reads. The observer loses both routes with HTTP 403 on departure and renders the peer again on return. Gateway tests cover disconnect, renewed leases and transfer. |
| Private consumption | The observer renders private hair while discovery and representation lookup are restricted. Unauthorized clear returns 403. The gateway tests reject unrelated resource reads. A warm cache still requires an authorized scope. |
| Skeleton compatibility | The gateway reads skinned glTF/GLB data, checks active scene joints, hierarchy and weights, and rejects malformed bind data; rest bind-pose differences are accepted consistently with Studio preflight and runtime `CharacterVisual` assembly (engine metadata cannot supply bind pose). The direct validator test uses the real male base and buzzed hair, then changes a joint, changes hierarchy and corrupts inverse-bind accessor data. A gateway assignment test checks rejection preserves the existing row. These invalid cases run outside the packaged UI. |
| Canonical identity | The stored snapshot contains the validated representation and exact dependency references with verified digests. Gateway tests check the closure and restart identity. Delivery tokens rotate on assignment and serve a separate purpose. |
| Concurrent models and overrides | Two clients use different revisions of the same hero model and independently configured instances of the same skinned hair. Assertions check distinct model keys, peer and local tints, attached parts and rendered geometry. There is no pixel comparison or test of every material channel. |
| Temporary fallback | A client-side load failure triggers fallback. A subsequent account read confirms the saved part tint, and live restoration renders the model again. |
| Same-server and cross-server travel | The packaged owner travels from Amberwind to Mill on west, then to Harbor on east and back to Amberwind. The test checks the original model and modular part across travel. |
| Authored dimension | The owner enters Gallery and returns to Amberwind. |
| Existing owned pocket | The owner creates M5 Cave, visits and leaves, then selects the existing pocket, visits and leaves again. Pocket storage is unchanged. |
| Disconnect, reconnect and restart | Clients exit in the disposable realm. The gateway and game servers restart, and a fresh packaged Player reconnects in Harbor with the assigned base, part and tint. The gateway test also covers reconnect without restart. |

Engine-only world defaults rely on the admitting node because the gateway has an engine index without the bundled model bytes. Explicit modular assignments that need unavailable engine skeletons fail closed. Sparse skin accessors are unsupported. No character creation, inventory, equipment, animation authoring or M6 storage work is included.

## Measurements

One Windows loopback run of `bun desktop/multiplayer.ts --m5-only` used separately launched east and the packaged clients. The following are observations on this host.

| Workload | Observed result |
| --- | --- |
| Cold sign-in through visible base and part | 3,350.4 ms total. First appearance open through ready took 2,991.4 ms including concurrent environment work. Appearance resource bodies totaled 813,710 bytes. |
| Six live clear and restore cycles | PUT through ready took 81.8, 77.4, 77.6, 94.8, 88.1 and 91.8 ms. Median 85.0 ms, including polling. Each warm restore transferred zero additional resource body bytes. HTTP metadata, control and replication traffic are excluded. |
| Decoded cache and leases | 11 loads throughout. Cache hits rose by two per restore. Active model leases returned to 13 on every clear and 15 on every restore across the scene. Two appearance scopes were active with both players in interest, one after departure. |
| 100 shared model instance cycles | The character representation test uses synthetic skinned Three.js fixtures with the production visual and cache. First creation took 0.890 ms and subsequent creations averaged 0.332 ms. 200 acquisitions produced two loads and 198 hits. Each teardown left zero active leases. All 100 cloned skeletons and 300 cloned materials were disposed. |

These counters showed no increasing retention across the measured cycles. Travel checks verify appearance continuity. They do not measure long-running GPU memory or establish a bound on process memory.

## Review and reproduction

Independent review identified legacy undo, exact source dependencies, library conflicts, a late welcome race and unreachable skin data. The correction addresses each finding. The branch remains open for acceptance review.

| Command | Result |
| --- | --- |
| `bun run typecheck` | Passed |
| `bun test` | 343 passed in 58 files when run separately from packaging. Concurrent packaging runs exposed intermittent navigation timing failures. The navigation file also passed separately, 69 of 69. |
| `bun run build:studio` and `bun run build:desktop` | Windows packages built and exercised |
| `bun run --cwd Server build windows` and `bun run --cwd Server build linux` | Both built. Only Windows binaries were run. |
| `bun run smoke:multiplayer` | Passed with packaged Studio, Player, gateway and both server processes |
| `bun desktop/multiplayer.ts --m5-only` | Passed with east launched independently, including restart |
