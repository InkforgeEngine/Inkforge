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

## Runtime hydration (later milestones)

- Persisted authored documents, validated reference manifests, resolved runtime definitions and mutable simulation instances are separate layers.
- Runtime hydration resolves shared immutable resources by reference without persisting copies or republishing per zone.
- Multiple active resources and revisions remain reusable through a long-lived gateway session scope; zone transitions replace active world references, not the entire content universe.
- Engine, gateway and verified local cache are the intended online sources. Local projects/drafts and portable packs remain local/transfer sources.
- Independent external publisher registration/federation and static publishing are not product workflows. Generic transport code may remain where it directly supports gateway delivery or tests; product-facing configuration/docs for external publishers are removed.

## Character appearance and player spaces (later milestones)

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
