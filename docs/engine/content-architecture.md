# Gateway-managed content architecture

This document records the accepted pre-implementation contracts for the gateway-managed content work. It is the reference for M1 and the later runtime, authoring, appearance and personal-space migrations.

## Boundaries

- **Gateway**: authoritative for accounts, sessions, roles/permissions, namespaces, resource records, immutable revisions, ownership and access policies, quotas, verified blob storage, discovery, authorized delivery, world/manifest authority, character persistence and orchestration. It remains one Bun process with its SQLite database and local storage.
- **Game servers**: authoritative simulation and runtime state. They consume only resources for hosted environments and never require shared filesystem access to the gateway.
- **Studio**: local authoring/offline playtest plus authenticated gateway browsing, import, save/publish and authoring workflows. Local projects, drafts and portable packs remain valid.
- **Player**: consumes admitted content through the same resource infrastructure, with permitted personal-space authoring.
- **Engine-bundled content**: read-only `engine:` resources shipped with Inkforge. Never uploaded, copied or owned by a gateway.
- **Resolvers/caches**: lazy metadata-first resolution and digest-verified bytes. Cached bytes never prove authorization.

## Content identity and ownership

- Resource IDs are stable `namespace:path` values. `engine:`, `project:`, `world:`, `gateway:` and deployment-reserved namespaces cannot be claimed by content authors.
- The gateway allocates namespaces and records their owner. Resource IDs never depend on zone, game server, filesystem path, current owner name or display name.
- Owners are stable owner references (`account:<lowercase account>` or `collective:<name>`). Ownership may be transferred without changing a resource ID.
- Account and collective identities reuse the existing account/access infrastructure. No separate creator identity system is introduced.
- A resource is one of the existing `Kind` values with explicit `audience` (`client` or `server`). Reusable definitions (models, materials, prefabs, scripts, representations, gameplay definitions) are independent resources; `GameLibrary` is an optional composition, not an ownership or distribution unit.

## Revisions, dependencies and publication

- A resource has immutable revisions. Each revision stores kind, audience, byte size, SHA-256 digest, dependency `Ref`s and verified capability metadata.
- Blobs are content-addressed by verified SHA-256. Uploads are bounded and hash-checked. Logical quota accounting counts committed resource bytes per owner even when physical blobs deduplicate.
- A resource has an optional published revision pointer and may carry one or more draft revisions. Drafts are visible to the owner and explicit editors; published revisions are discoverable/readable under the resource access policy.
- Every descriptor dependency must name an exact `id`, `revision` and digest. Client resources may not depend on server-audience resources. Published client resources expose a resolvable client dependency closure.
- A gateway-projected catalog contains descriptors only. Payloads are fetched lazily and verified. `Resources`/`ContentScope`/`DownloadCache` contracts remain the transport foundation.
- Multiple revisions of one resource ID may coexist in a gateway session and, later, in one world. Resolved reference identities and dependency-closure identities distinguish them; byte caches remain digest-keyed and decoded caches must account for the exact closure.

## Permissions and access

The following capabilities are distinct and use the existing role/arbitrary-permission system:

- discover in an authoring catalog;
- read/consume content;
- place/reference it in authored content;
- edit its definition;
- duplicate/export;
- publish;
- execute attached behaviour.

For M1:

- Any authenticated account may discover/read public published content.
- Creating/uploading, editing and publishing require authoring permission (`content.create`/`content.edit`/`content.publish` or the existing Studio world authoring permissions; `content.manage` grants operator authority). The gateway's built-in `admin` role receives `content.*`.
- `restricted` content is listed/readable only by its owner, explicit grants and accounts with `content.manage`/`content.read`. `private` content is not listed and is readable only by the owner, explicit grants and `content.read`/`content.manage`.
- Explicit grants are per-resource account/collective `read` or `edit` permissions. Editing a shared resource requires ownership or an edit grant; publishing requires edit access and publish authority.
- Unauthorized discovery, catalog projection, payload reads, edits, access changes and publication are rejected at the gateway.
- Server-private (`audience: server`) resources are excluded from client catalogs and must never be delivered to a client session. Later milestones will authorize game-server node fetches with credentials scoped to hosted worlds.
- Execution authority is separate from read/use/ownership. No new execution capability is enabled in M1. Passive prefabs must remain usable without script execution privileges, while required behaviour that cannot execute must reject activation rather than silently stripping behaviour. Existing restrictions stay in force until replaced.

## Sharing and revocation

- Revoking an authoring grant removes future edit/publish attempts only.
- Explicitly withdrawing runtime consumption rights from a published environment is a separate operation that identifies affected references and requires validation before changing a deployed manifest.
- Publish-time checks and the world manifest must not silently break deployed worlds because an unrelated sharing setting changed. Later milestones implement reference inspection and administrative handling; M1 records grants and visibility but does not migrate worlds.

## Runtime hydration (M2 server boundary)

- Persisted authored documents, validated reference manifests, resolved runtime definitions and mutable simulation instances are separate layers.
- Runtime hydration resolves shared immutable resources by reference without persisting copies or republishing per zone.
- M2 gives servers an authenticated, exact-revision resolver over each environment manifest; `Resources` supports multiple revisions of one logical ID, and byte/model caches are keyed accordingly. The long-lived client scope and client-side multi-revision delivery remain M3.
- Engine, gateway and verified local cache are the intended online sources. Local projects/drafts and portable packs remain local/transfer sources.
- Independent external publisher registration/federation and static publishing are not product workflows. Generic transport code may remain where it directly supports gateway delivery or tests; product-facing configuration/docs for external publishers are removed.

## Character appearance and player spaces (later milestones; M2 does not expand them)

- Authoritative appearance is persisted per character at the gateway, independent of zones/RPG libraries, using shared resource references. A gateway/authored default applies only when a character has no established appearance.
- Player-owned spaces reuse pocket ownership/collective/collaborator permissions. Owners/collaborators place content they may use; admitted visitors consume placed content through the environment's runtime dependency context without acquiring authoring rights.
- Storage quotas count owned uploaded revisions, never references to shared content and never physical deduplicated bytes as a loophole. Placement, entity, complexity and simulation limits remain separate.
- Pocket script execution restrictions remain unchanged during the content repository work.

## M1 contract

M1 establishes the gateway resource repository, authenticated API and the first real Studio consumer:

- Configurable `paths.content`, `content.maxUploadBytes` and `content.accountQuotaBytes` under `server.yaml`.
- SQLite records for namespaces, resources, immutable revisions, access grants and usage accounting; local content-addressed blob storage.
- Authorized HTTP endpoints for blob upload, resource commit/save/publish, discovery/detail, blob read, access changes and a client-safe catalog projection.
- Client gateway source/session: metadata-only catalog discovery, lazy verified reads, session token auth, gateway model upload (GLB/self-contained glTF plus external glTF companion files), draft/publish.
- Studio gateway content workspace: connect/sign in, import a supported model, save draft/publish, browse and preview via the existing model resource/cache path without importing into a zone; gateway models are discoverable through the existing Studio model picker infrastructure.
- Local/offline authoring remains functional. No zone/authoring format migration is needed in M1.

## Migration inventory

| Area | Current location | M1 action | Later action |
| --- | --- | --- | --- |
| Gateway settings/paths | `Server/packages/shared/settings.ts`, `Server/build.ts` | Add content path, upload/quota defaults and validation | Adjust admin settings surface if needed |
| Gateway DB/realm | `Server/packages/gateway/realm.ts`, `access.ts` | Add content schema, repository, auth wrappers, audit | World document/manifest tables, character appearance |
| Gateway HTTP | `Server/packages/gateway/index.ts` | Add `/content/*` routes and body limit | Node-scoped content/world delivery |
| Permissions | `Server/packages/shared/permissions.ts` | Add `content.*` keys, helpers, admin role | Execution policy keys and world composition context |
| Resource contracts | `src/resources/catalog.ts`, `resolver.ts`, `capabilities.ts`, `cache.ts` | Reuse unchanged; add client gateway source/session; resolver replace/refresh only if needed for mounted gateway catalog | Closure-keyed decode/model caches, persistent gateway scope |
| R1 publishers/sources | `src/resources/sources.ts`, `staticPublisher.ts`, `contentScope.ts` | Keep internal generic pieces; do not expose external publisher workflow in Studio | Remove/doc-nonproduct federation config; gateway-backed scope wiring |
| Studio UI | `src/editor/*`, `src/host.ts`, `src/multiplayer/*` | Add gateway content modal, model import/publish, preview, picker descriptors | World/prefab/material/script/RPG authoring against gateway records |
| Local zones/worlds | `src/engine/world.ts`, `src/resources/project.ts`, `src/host.ts` | Leave unchanged; continue local authoring | Reference manifests, hydrated runtime boundary, remove per-zone copying/republication |
| Server content prep | `Server/packages/server/content.ts`, `world.ts`, `author.ts` | Leave unchanged | Gateway world docs/manifests, server content scope, remove ambient assets and `world:*` publication |
| Client multiplayer | `src/multiplayer/client.ts`, `src/engine/session.ts`, `src/engine/viewport.ts` | Mount gateway catalog for Studio picker/preview; keep game download path | Long-lived gateway scope, hydration, cache closure fixes, transitions |
| Appearance | `src/engine/gameplay/appearance.ts`, server `world.ts` | Leave unchanged | Gateway character appearance + resource refs |
| Pockets | `Server/packages/gateway/pockets.ts`, `shared/pocket.ts`, `authoring.ts` | Leave unchanged | Reference manifests, quotas, grants, validation |
| Tests/docs | `tests/content_foundation.test.ts`, `Server/tests/*`, `docs/engine/*` | Add M1 gateway/Studio tests; document architecture | Update legacy-path tests as migrations replace them |

## M2 contract and implementation status

Implemented on `feat/resources-m2-gateway-worlds`:

- **World repository**: `WorldRepository` stores immutable authored environment revisions in SQLite with document blobs under `paths.content/worlds/`, immutable `EnvironmentManifest`s, separate `published_revision` and `active_revision` pointers, and world lifecycle/access through existing realm permissions and maintenance workflows. Authored worlds are not generic content resources.
- **Migration**: gateway startup imports existing pack definitions/libraries and configured authored world files idempotently. Source files are read-only and preserved. Legacy packs remain import sources; only resources referenced by an environment enter its manifest. Unchanged source hashes/keys do not create duplicate revisions. M6 extends import to registered pockets.
- **Manifests**: declared roots come from exact `Zone.resourceRefs`, legacy pack references, `config.dependencies`, and `zone.libraryRefs` pinned at save/migration. Exact transitive closures are computed separately for server and client audiences. Mixed-audience libraries/prefabs are stored as server raw plus a deterministic client projection (`*.client`); projections are not location-specific. Engine references remain dependencies resolved against bundled engine content.
- **Server node authorization**: existing node keys authenticate `/node/worlds/*` routes. A node can read only environments assigned to it and only exact resource revisions present in that environment's manifest closure. It cannot enumerate arbitrary private account resources or fetch unrelated blobs. Gateway authority remains authoritative; node credentials do not grant account permissions.
- **Server consumption**: `GatewayNodeClient` fetches documents/manifests/resources over HTTP with bounded timeouts, bounded concurrency and SHA-256/size verification. Its disk/memory cache is only a verified byte cache; authorization and manifest membership always come from the gateway. Managed gateway child nodes and independently started nodes use the same contract and require no shared world/asset filesystem.
- **Hydration and delivery**: `prepare()` resolves the exact manifest through the existing `Resources` system, hydrates server libraries/prefabs/scripts into runtime definitions without writing them back to the authored document, validates audience/kind/capability/dependency references, and creates a client projection keyed by original resource IDs/revisions. The transitional client delivery adapter (removed in M6) served `/catalog` and `/resource` by resource identity + exact revision (never digest-only addressing) for the admitted environment. Client rendering of gateway-hosted glTF models and concurrent client-side revisions still requires the M3 long-lived session scope.
- **Revision availability**: publication pointers are discovery pointers only. Catalog projection includes current published revisions for discovery plus exact older dependency revisions required to keep published dependents resolvable. Publishing a newer dependency does not make older dependents disappear or silently substitute the newer revision. Existing environment manifests keep their pinned revisions across later publications and restarts.
- **Reusable kinds**: the gateway validates `model`, `texture`, `binary`, `content`, `material`, `prefab`, `representation`, `model-regions`, `script`, `rpg`, `ai` and `library` using the existing engine parsers (`inspectEngineContent`, `readMaterials`, `validatePrefab`, `parseRepresentationPayload`, `parseModelRegionsPayload`, `parseLibrary`/`clientLibrary`). Prefabs/materials/representations/region sets record referenced resource dependencies; client-audience prefabs/libraries may not contain server-authoritative AI or server scripts. Script resource execution continues to use existing restriction rules; no script execution privileges are expanded.
- **Errors, upload limits and sessions**: content and node HTTP APIs use structured `GatewayError` codes/statuses; unexpected errors are logged and returned as generic `internal_error`. Legacy gateway routes retain their existing response shapes. Uploads authenticate before reading bodies and use bounded reads. The HTTP listener starts with `max(16 MiB, content.maxUploadBytes + 1 MiB)` and the configured upload limit is enforced consistently; lowering `content.maxUploadBytes` at runtime is immediate, while raising above the active listener ceiling is rejected with explicit restart-required feedback (admin info reports both limits). Client gateway sessions expire or invalidate on revocation, cancel pending requests and unmount their catalog without clearing verified byte caches; account revocation also clears author save tokens and closes active editor sessions, and save tokens are bound to the originating login session lifetime.
- **Transitional/legacy paths**: local/offline `prepare()` retains local files. Pocket hosting switched to the gateway in M6. Server inline zone scripts and library content remain authored/embedded in zone documents; explicit shared `Zone.resourceRefs`/library references are manifest-based. M3 removes the remaining client adapter, client multi-revision limitation and per-environment client projection work; M4 moves full authoring UI and import/duplicate semantics.
- **Storage maintenance**: expired pending upload rows are cleared at startup/next upload; blob files are retained. Destructive unreferenced-blob collection is intentionally deferred until complete reference tracking across revisions, environment manifests, drafts and pending uploads is implemented; published revisions are never removed merely because they are no longer current. Operator backup includes the content storage directory.

Detailed operational notes and workflow traces are in [Gateway-managed world documents](/engine/gateway-worlds).

## M3 contract and implementation status

Implemented on `feat/resources-m3-client-content`:

- **Persistent gateway session scope**: `GatewayContentSession` now owns separate authoring discovery and admitted-environment runtime collections on the shared client `Resources` resolver. Environment admission metadata/document/resource requests use account-session authorization checked against the live admitted environment revision; server-private and unrelated private resources never enter client manifests or responses. Logout/revocation/expiry cancels in-flight work and unmounts session-owned catalogs while preserving verified raw cache bytes.
- **Admission-scoped runtime delivery**: gateway adds `/content/runtime/environments/:worldId/:revision`, `/document` and `/resources/:id/blob?revision=...`. Game servers send the exact environment reference in `Welcome` and no longer serve gateway environments through ambient `/catalog` and `/resource` projections. M6 removed the remaining online fallback for pockets.
- **Exact revision identity and runtime handles**: `Resources` supports multiple exact revisions of one logical resource and aliases deterministic internal runtime handles (`runtime:...`) back to exact refs without persisting them. Hydration binds manifest descriptors, rewrites prefab/entity/representation/material/script references to exact runtime handles, and rejects ambiguous bare references. Authored prefabs/libraries/Yam models can reuse gateway resources without copying definitions into the environment document.
- **Dependency-aware decoded caches**: `Resources.decode` and `ModelAssetCache` key decoded/model assets by the exact resolved dependency closure, not root bytes alone. Byte-identical glTF roots with different external texture revisions decode to distinct assets; exact old instances keep old dependencies. The model cache supports concurrent revisions, reference-counted leases, bounded LRU retention and invalidation by logical ID; in-flight loads are coalesced.
- **Environment revision identity**: a world revision identifies both the exact authored document bytes and its resolved `EnvironmentManifest`; identical document bytes cannot map to two different manifests under one revision. Published-versus-active pointers remain separate.
- **Runtime integration**: client hydration feeds the existing renderer/model factories; gateway-hosted glTF/GLB/Yam models, materials/textures, prefabs and scripts render through normal gameplay entities. Runtime spawns and late joiners use server replication referencing already-authorized environment resources; clients cannot expand access with arbitrary refs. Session scope, environment references and exact revisions survive same-server/cross-server travel and gateway/server restarts.
- **Cache and authorization separation**: raw cache entries are digest-addressed and survive session/account transitions; access always requires a currently mounted exact reference, so cached bytes never grant authorization. Environment departure releases runtime aliases/descriptors and model leases; shared authoring discovery and reusable decoded assets remain where appropriate.
- **Known boundaries**: full Studio reference-based authoring/placement/definition editing remains M4; persistent character appearance remains M5; player-owned pocket repository migration remains M6. Independent external publisher registration/federation remains non-product generic infrastructure.

M3 verification adds runtime resource authorization/revocation, concurrent revision and closure-cache tests, client hydration tests for Yam/material/texture definitions, repeated environment transition checks, and packaged Player/Studio rendering of gateway-backed models, prefabs and runtime spawns.

## M4/M5 authoring and character appearance status

Studio keeps the logical prefab ID and an exact `prefabRef` on each pinned instance. The resource library indexes exact sources alongside unambiguous logical lookups. Navigation, synchronization, undo and remote edits preserve the instance's source, dependency closure and overrides. The renderer derives transient handles from the projection. Multiple library revisions may contribute disjoint or identical exports. Conflicting bare exports require disambiguation.

The gateway owns a validated representation and exact client dependency closure per realm and account. A default can initialize an unassigned character once. Explicit clears suppress future automatic initialization. The Accounts panel previews and assigns published revisions. Live edits rotate the delivery token, update the current lease holder and replicate to the character and interested observers. Transfers read the current assignment at claim time. Ordinary character saves do not carry authority over appearance.

The game server reports peer leases from replication interest to the gateway and waits for acknowledgement before advertising peer tokens. Both snapshot and resource requests check the current lease, assignment and interest. Cached data still requires a live scope. Character replacement and departure invalidate pending loads and release the previous scope and model leases.

See [M5 verification](m5-verification.md) for coverage, measurements and validation boundaries.

## M6 player spaces

The registry owns allocation, template policy and access. The environment repository owns authored revisions and exact manifests. The assigned node checks out mutable state separately. Scoped Studio uses passive gateway discovery and placement. See [M6 verification](m6-verification.md) and [hosting and recovery](/guide/dimensions#hosting-and-recovery).

## Content and replication boundary

Authored content belongs to the resource infrastructure. Gameplay replication carries entity identity, references, initial instance state and subsequent runtime state changes. A model, prefab, representation, region selection or other authored definition is never sized against or embedded in a gameplay packet.

### What is replicated

- **Entity lifecycle and mutable state**: node index/ID, transform, enabled/active state, collision/trigger/interaction fields, parent/name/faction/NPC/prefab identifiers, clip/light/simple mesh locator, and interaction actions. These are instance properties, not definitions.
- **Explicit visual state**: `Op.Node` carries one of: retain the hydrated visual, explicitly clear to no visual, reset to the entity's simple mesh/fallback, or an opaque appearance reference (an authenticated appearance ID). Protocol version 5 replaced the former inline representation string with this compact field.
- **Player appearance**: existing character appearance tokens and interest-based delivery remain unchanged; entity visuals reuse the same authorized runtime appearance metadata and exact resource closure mechanism without player ownership semantics.

### What stays in content delivery

- **Reusable definitions**: independent gateway resources of kind `model`, `texture`, `material`, `binary`, `content`, `prefab`, `representation`, `model-regions`, `rpg`, `ai`, `library` and `script`. Revisions carry exact dependency refs/digests and are resolved through `Resources`, the environment manifest and the verified download cache.
- **Representations**: a `ModelRepresentation` is an authored visual definition (base model, optional region set, ordered overlay/replacement parts and local transforms). Creators may publish reusable `representation` resources or embed a representation directly in a prefab, entity, RPG player or NPC definition. Embedded definitions remain portable inside zone documents; the server hydrates exact pins and resolves them through the content scope at runtime.
- **Region sets**: `model-regions` is a client resource containing named triangle selections fingerprinted to a base model mesh (`mesh:<index>:<hash>`). A representation references it by resource locator. Region sets are reusable across representations, validate against the exact base model revision and mesh fingerprints, and are delivered as part of the appearance's client closure.
- **Authorized appearance snapshots**: the authoritative server converts a hydrated entity visual to logical locators plus exact dependency pins and registers it with the gateway for the current world revision. The gateway validates the dependency closure (including base/region/target compatibility and mixed engine/gateway skeleton compatibility), stores a world-scoped snapshot and returns an opaque ID. Clients fetch the snapshot and its exact client closure through the lease-, zone- and environment-revision-checked runtime appearance route. Public resources may be added dynamically when not named by the initial manifest; private and server-audience resources remain excluded. Cached bytes never replace the live admission check.

### Instance reuse and changes

- Identical visual keys within a world revision register once. Entities, prefab instances, nested prefab nodes, RPG defaults and Lua-spawned instances reuse the same appearance ID.
- Late joiners and visibility re-entry replay the latest node packets; no full definition is resent for an existing appearance ID.
- A runtime appearance or equipment change is a new visual key. It registers a new snapshot/token and sends only the changed entity reference; clients release unused scopes through reference-counted leases and caches.
- Explicit clearing sends the no-visual state; removing an authored override sends the reset state so the client falls back to its simple mesh. Authored documents are never rewritten by runtime changes.

### Export restrictions

Content policy has three independent dimensions: `audience` (client/server delivery), `visibility` plus grants (discovery and access), and `restrictions` (permitted distribution operations). The initial restriction is `export`; canonical descriptors use `restrictions: ['export']`. Pack manifests may also use the author-facing `no-export: true` shorthand at pack or member level. Member declarations are additive and cannot weaken a pack-level restriction.

A descriptor's declared restrictions are immutable per revision and carry provenance (`operator`, `pack`, `source`, or `creator`). Effective restrictions are the union of declared restrictions, restrictions inherited over the exact pinned dependency graph, and current operator policy. Operator policy is enforced at policy evaluation time and can tighten previously published revisions without mutating their declared policy. Creator-declared restrictions on original content may be added or removed on a new revision; inherited, pack/source, and operator restrictions cannot be cleared by a creator.

Restrictions apply to content export, not to in-platform use. Preview, placement, reference-based authoring, Lua use, world save/publication, authorised streaming/caching, and reference-only world documents remain available. Portable packs, raw content copies, and any packaging operation whose closure contains restricted content fail with structured blockers identifying the path and provenance. `writePack` rejects restricted material before reading payload bytes; gateway portable export revalidates the current policy before packaging. Missing or unresolved non-engine dependency information fails closed. Raw restricted resources cannot be duplicated into independent redistributable resources, while dependent prefabs/representations may be authored or duplicated and retain the effective restriction.

Local/offline studio records the same declared policy in zone snapshots and mounted resources. Local enforcement is cooperative (users controlling their filesystem can copy files), and the feature is deliberately not DRM. Authorised clients still receive bytes needed for rendering.

### Representation limits

Validation bounds are resource-safety and complexity bounds, not transport bounds: 32 parts per representation, 128 replacement targets per part, 128 named regions per region set, 64-character part IDs, 512-character resource locators, bounded transforms and validated triangle intervals. Selections can exceed 8 KiB; no representation size limit is derived from the 16 KiB packet ceiling. Gameplay node packets stay bounded independently of authored complexity (representative spawn/update packets are under 512 bytes for a >8 KiB representation in the replication tests).

### Future resource types

To add a new authored resource kind, keep the same boundary:

1. Add the kind to the catalog/content kind unions and validation in the shared parsers; derive exact required dependencies and enforce audience/visibility rules at publication and import.
2. Add authoring, staging, local project/export and gateway migration paths alongside `model-regions` and `representation`; do not create a parallel registry or world-local distribution path.
3. Hydrate it through `Resources` and environment manifests into runtime handles, rejecting missing/ambiguous/private dependencies before simulation or rendering.
4. If it participates in a visual/appearance closure, add it to the gateway and client appearance allow-lists and validate its type/base/compatibility with the same checks used for region sets and modular parts.
5. Replicate instance state or an opaque authorized reference in gameplay packets. Never serialize the resource payload in `Op.Node`; if a new resource needs distribution, extend the content session and runtime authorization route rather than gameplay packet budgets.
