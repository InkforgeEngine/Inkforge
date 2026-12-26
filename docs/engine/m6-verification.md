# M6 verification of player spaces

M6 starts at `85a6ebd` on `develop`. The existing pocket registry still owns the stable travel ID, template, personal or collective owner, invitations and lifecycle. Creation publishes the template-derived document in the environment repository. Saved work has immutable revisions and exact manifests. Activation selects the revision used by a host. See [migration and backup](../dimensions.md#hosting-and-recovery).

## Evidence

The Windows loopback harness runs packaged Studio and Player, a gateway with managed west and a separately launched east with its own settings, runtime copy, data and caches. Only east has pocket capacity (two slots, five seconds idle). The harness seeds a previous-format registry row and file before gateway startup. It drives the actual UI and checks live renderer state. HTTP assertions and focused tests supplement these checks.

| Checks | What was exercised |
| --- | --- |
| 1 | Studio opened Legacy garden as its registered owner and found the original marker. Player visited using retained access. The migration test checks document hash, grants, saved game key, reimport after editing and unchanged source. |
| 2–3 | Studio created New garden through Dimensions, entered maintenance and opened scoped authoring. |
| 4–5 | Studio placed the bundled female body model and two instances of the shared statue from the catalog. |
| 6–8 | The author published Garden figure from a gateway model, restricted sharing and placed it in both gardens. The harness compares account usage after publication and after both saves. |
| 9–10 | Studio renamed one instance, saved, brought the space online, reopened it and checked the override and exact revision pair. |
| 11–12 | East obtained the assigned document and closure from the gateway. A visiting Player checked meshes and materials for the restricted prefab and both statues, distinct decoded keys, the retained marker and bundled model readiness. |
| 13–15 | The visitor's detail and duplicate requests failed and author admission was denied. Studio granted edit, then reduced the invitation to visit. Registry tests cover personal and collective rights across restart and changes of manager. Separate grant tests exercise collective read access and revocation. |
| 16–17 | Gateway tests reject oversize documents, too many instances, out-of-bounds edits, active behaviour and a prefab with a transitive script dependency. Tests check pending and committed accounting, denied digest reuse, inherited placements and unauthorized extra copies. |
| 18–19 | Studio explicitly pinned one statue to revision 1 alongside revision 2. Player rendered both. The broader Studio workflow publishes an update and verifies prior pins. Direct model and material pins also have regression coverage. |
| 20 | Two Players entered the migrated garden. Checks include private appearance delivery, leaving and returning to replication interest, temporary fallback, live clear and reassignment, and persistence through travel. |
| 21–22 | Player waited for confirmed idle unloading twice and returned. After gateway and node restart Player re-entered the same garden. The state test separately rotates assignments, rejects an obsolete checkpoint and verifies reset leaves reusable content intact. |
| 23 | The broader multiplayer run covers authored worlds, dimensions, remote Studio saves, Player travel and return to local play. Offline preparation remains available. |

## Representative measurements

The full packaged multiplayer run on the development machine, with regression tests running concurrently for part of the run. Times include UI polling. The first pocket visit starts after Amberwind has warmed shared model dependencies. Transfer columns measure response bodies for runtime resources and projected documents, excluding protocol overhead, manifests and separate appearance traffic.

| Visit | Click to ready | Resource bytes | Document bytes | Active model leases in space / after return |
| --- | ---: | ---: | ---: | ---: |
| Legacy garden, first visit | 538 ms | 373 | 182,230 | 6 / 13 |
| New garden | 357 ms | 0 | 59,726 | 3 / 13 |
| Legacy garden after idle unload | 457 ms | 0 | 0 | 6 / 13 |
| Second reload after idle unload | 497 ms | 0 | 0 | 6 / 9 |
| After process restart | 665 ms | 0 | 0 | 6 / 13 |

- Legacy login through maintenance and editor open took 1,323 ms. New garden creation through invitation, rights changes and editor open took 1,743 ms. Initial node preparation for editing took 97 and 123 ms respectively.
- Four placements and an override grew the authored document by 2,225 bytes. Account usage held at 373 bytes after publishing the prefab and reusing it in both spaces. Its model dependencies remained shared.
- First hosted preparation took 90 ms for Legacy garden and 76 ms for New garden. Remaining waits for idle unload were 2.92 and 4.79 seconds. Repreparation took 83 and 117 ms. After restart preparation took 92 ms with seven disk hits.
- Each repeat visit hit the document cache. Cumulative model loads held at 11 across the first four visits while cache hits rose from 12 to 51, 77 and 103. Returning to Amberwind after the first visit restored its 13 leases with one local appearance scope; later returns held the same model loads and scope count.
- Persistent appearance cold join used 1,523,301 resource bytes and took 2,574 ms. Six repeated live clear/reassignment cycles took 78–84 ms each, fetched 0 additional resource bytes and kept cumulative model loads at 11 while appearance scopes reused and released without growth.

## Operational boundaries

- Discovery pages expose metadata. Studio resolves chosen dependencies as needed. Pocket edits are checked against the authorized placement set, template fields, expanded scene and passive closure. Server code, AI, behaviours and executable overrides are rejected. Lua privileges are unchanged. This is content policy, with no new hostile-code isolation.
- The node uses the common exact environment and admission routes. The former online node `/catalog` and `/resource` handlers and client fallback are gone. The test uses separate processes on one machine, with no shared world or content directory. It does not measure WAN performance.
- Mutable state is transferred as table rows independently of document revisions. Checkpoints run every 30 seconds and on orderly unload and shutdown. After an abrupt loss another host can restore only the last successful checkpoint. A returning host with a matching epoch can retain newer local writes. Snapshot PUTs are bounded by the gateway upload limit.
- Embedded definitions stay in the document. Existing exact references retain their pins. Invalid dependencies or incompatible templates require operator repair. Keep legacy sources and backups. Reset restores template content and clears gameplay state separately. M6 adds no instance deletion command. Destructive collection and remaining legacy cleanup belong to M7.
