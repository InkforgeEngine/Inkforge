# Gateway-managed world documents

M2 makes the gateway the authoritative repository for authored environments while game servers remain authoritative for live simulation.

## Responsibilities

- **Gateway**: stores immutable authored world documents and `EnvironmentManifest`s, assigns environments to nodes, authorizes exact resource reads, and keeps publication/activation pointers.
- **Game servers** (managed children or independently started remote nodes): authenticate with their existing node key, fetch the assigned environment document/manifest and exact resource bytes over HTTP, hydrate runtime definitions, and run simulation/persistence locally.
- **Players/Studio**: Studio saves a new authored revision while a world is in maintenance; reloading/bringing online activates the latest published revision. Ordinary admission and travel use the active environment revision.

## World and manifest model

`world_environments`, `world_revisions`, `world_publications` and `world_legacy_sources` live in the gateway SQLite database. Document bytes are content-addressed under `paths.content/worlds/` (default `data/content/worlds`). World identity is its stable zone/world ID; an environment revision identifies both the exact authored document bytes and its resolved `EnvironmentManifest` (computed revision hash). Identical document bytes with different resolved manifests therefore cannot collide.

Each revision stores a validated `EnvironmentManifest`:

- `serverRoots` / `clientRoots`: exact declared refs and client-safe projections.
- `server`: exact transitive closure including server-private resources.
- `client`: client-visible closure only; no server-audience descriptors.
- `engineDependencies`: exact engine refs resolved by the bundled engine content index.
- metrics: resource counts, closure bytes and distinct exact revisions.

Publication pointers and resolution are distinct:

- `published_revision` is the latest saved/published environment revision used when a server is brought online.
- `active_revision` is the revision currently hosted by game servers. Saves update `published_revision` only; activation happens through the existing maintenance reload/bring-online lifecycle.
- Resource dependencies are pinned to exact revisions at environment save/migration. Publishing a newer revision of a shared model/texture/prefab never silently changes an existing environment or makes older dependents disappear.

Authored worlds are not generic content resources. They may reference shared resources via existing library refs, config dependencies, or `Zone.resourceRefs: Ref[]`; shared resources are hydrated at runtime and never written back into the authored document.

## Reusable definition kinds

Gateway content accepts and validates:

- `model`, `texture`, `binary`, `content`
- `material` (single material via existing `readMaterials`)
- `prefab` (existing `validatePrefab`; node mesh/script/representation references must be declared dependencies)
- `script` (UTF-8 Lua source; audience remains client/server)
- `library` (existing `parseLibrary`; resolved, no `scriptFiles`/`prefabFiles`; client libraries cannot contain server scripts or authoritative AI)

Mixed-audience libraries/prefabs imported from legacy packs are stored as raw server resources plus deterministic client projections (`<id>.client`) using existing `clientLibrary`/`stripAuthoritativeAiFields`. These projections are audience/format projections, not location-specific copies. `GameLibrary` remains an optional composition mechanism.

## Authenticated node delivery

Existing node keys authenticate:

- `GET /node/worlds` — assigned environment summaries and revisions.
- `GET /node/worlds/:id/current|published|revision/:rev` — immutable bundle and manifest.
- `GET /node/worlds/:id/document?revision=...` — authored document bytes.
- `PUT /node/worlds/:id/document` with an author save token — publishes a new authored revision.
- `GET /node/worlds/:id/resources/:resourceId/blob?worldRevision=...&revision=...` — exact resource bytes, only when that exact ref belongs to the assigned environment manifest.

Nodes cannot read unassigned environments or arbitrary private account resources. Node credentials do not grant account permissions. Node and content upload routes authenticate before reading request bodies; author save tokens are bound to the originating live login session and are revoked with account logout/session revocation/password reset. `GatewayNodeClient` caches verified bytes locally (`<server data>/content-cache/<sha>` and bounded memory) but always validates manifest membership/authorization through gateway metadata; cached bytes never establish authorization. Managed gateway children and independent remote nodes use the same protocol and never require shared world/asset directories.

## Server preparation and client runtime consumption

`prepare()` mounts foundation, engine content, and the exact gateway manifest closure into the existing `Resources` resolver (multi-revision capable), then hydrates server library/prefab/script definitions plus shared model/material availability into runtime zone content without mutating the authored document. Prefab validation resolves exact model/script revisions from the owning resource's declared dependencies and rejects ambiguous unpinned revisions. Validation still uses existing engine/prefab/representation/RPG/AI checks and rejects unresolved/incompatible dependencies with diagnostics. Gateway-backed hosted environments no longer publish an ambient `/catalog` or `/resource` delivery projection; server-side manifests carry separate `server` and `client` closures.

`Welcome` carries the authoritative environment reference (`worldId`, `revision`). The client uses its authenticated gateway session to fetch:

- `GET /content/runtime/environments/:worldId/:revision` — exact metadata, manifest split, client document digest/size and projections; only when the authenticated account has a live admission to that exact environment revision.
- `GET /content/runtime/environments/:worldId/:revision/document` — the projected client authored document (server-private resource references and private fields stripped by the same projection rules).
- `GET /content/runtime/environments/:worldId/:revision/resources/:resourceId/blob?revision=...` — exact resource bytes from the admitted client closure only; never digest-addressed, never server-private or unrelated private resources.

The client's persistent gateway session mounts that client closure into the shared `Resources` resolver, binds deterministic internal runtime handles preserving exact revisions, hydrates prefab/material/Yam/script definitions into the existing runtime structures, and renders shared glTF/GLB models and prefabs through the normal renderer/model cache. Multiple exact revisions of one logical resource can coexist; ambiguous bare references in hand-authored definitions are rejected rather than resolved by mount order. The server remains the source of runtime-spawned resource requirements: a spawned entity's resource must already belong to its environment's client closure or be introduced by an authorized server update; clients cannot expand access by supplying arbitrary refs.

Client caches remain authorization-neutral: verified raw bytes may survive environment release, sign-out and restart, but resolver access requires a current mounted exact reference. Model/decoded cache keys include the exact resolved dependency closure, so a byte-identical glTF whose external texture revision changes produces a distinct decoded asset while old instances keep the old asset. Leaving an environment unmounts its runtime collection and releases leases without invalidating shared authoring catalogs; signing out/revoking the session cancels in-flight requests and unmounts all session-owned runtime catalogs.

## Remaining compatibility paths

- Player-owned pocket hosting still uses the legacy server `/catalog` and `/resource` path until M6 migrates pocket repositories. Gateway-hosted authored worlds use only the runtime environment endpoints above.
- Local/offline authoring and playtesting continue to use local files and portable packs.
- Server-side world hydration remains authoritative for simulation; no gameplay tick or entity state is routed through the gateway.

## Migration

Gateway startup runs idempotent migration before serving:

1. Discovery under `paths.assets` (zip and loose packs) imports definitions and resolved libraries into the content repository using source keys/hashes. Source files are never modified/deleted.
2. Configured authored worlds under `paths.worlds` are decoded and saved as immutable environment revisions. Resources referenced by config dependencies and `zone.libraryRefs` are pinned; unreferenced pack resources are imported but do not become environment dependencies automatically.
3. Repeat runs with the same source content create no duplicate revisions. If a source file changes, a new environment revision is published while `active_revision` remains unchanged until explicit reload.

Player-owned pocket documents remain on the legacy pocket filesystem path until M6; their authored references do not enter the content repository yet.

## Storage maintenance

- Expired pending upload rows (>24h) are removed so they stop reserving quota.
- Blob files and committed/published revisions are retained; pending/orphan blob deletion is deferred until complete reference tracking across draft revisions, environment manifests and pending uploads exists. Do not run destructive GC against shared content storage.
- `paths.content` contains both resource blobs and world documents; include it in cold backups.

## Verification and observed baseline

`Server/tests/gateway_worlds.test.ts` builds the real gateway/server binaries and verifies:

- migration of sample Vale library and fixtures plus real glTF model/prefab shared resources,
- a gateway-managed server and an independently started server using its own working directory with empty `worlds/` and `assets/`,
- both servers fetching shared blobs into separate local caches with no shared filesystem,
- unauthorized node manifest/blob rejection and server-private resource isolation,
- exact revision 1 remaining resolvable after model revision 2 is published,
- gateway/server restart after moving source worlds/assets away, with no duplicate revisions.

Observed on this workstation: cold environment preparation ~0.3–0.8 s per world; warm restart with disk cache hits ~0.1 s for the 10-resource gallery; manifest bundle ~25 KiB for two worlds; independent remote cache ~3 verified resource blobs for initial two worlds. `Server/tests/realm.test.ts` verifies ordinary admission, movement, interaction, and cross-server travel through the same delivery path. `Server/tests/gateway_runtime_client.test.ts` verifies admission-scoped runtime delivery, private placed resource consumption without authoring discovery, exact concurrent revisions, session revocation, repeated environment transitions with cached document/model reuse, and gateway Yam/material validation. `tests/client_environment.test.ts` verifies client hydration of exact Yam/material/texture revisions; `tests/resources.test.ts` verifies decoded-cache closure identity when root bytes stay identical. Packaged Studio/Player smoke verification renders real gateway-hosted glTF entities and a shared multi-revision prefab, verifies cross-server decoded cache reuse, and checks the Gateway Content modal sign-in workflow.
