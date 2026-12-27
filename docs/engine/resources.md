# Resource system & caching

Both client and server share the same unified resource resolver (`src/resources/catalog.ts`, `resolver.ts`, `zip.ts`, `directory.ts`, `project.ts`). Catalog metadata, publisher authority, independent HTTP/portable sources, revision-aware scopes and generalized capability metadata are documented in [Independent content sources](/engine/content-sources). Gateway-managed content is authoritative for hosted play: authored zones, prefabs and shared libraries resolve through exact environment manifests and runtime resource scopes, while local/offline authoring and playtesting continue to use portable packs and `libraryRefs`.

## Resolver & ZIP adapter contract

- Resource IDs use `<namespace>:<logical-path>` (lowercase namespace, case-sensitive path). `engine:` and `project:` are reserved.
- One resolver instance can hold multiple exact revisions of a logical ID when they are reachable through distinct references. `describe`/`read` with an exact ref resolve that revision; gateway runtime handles (`runtime:...`) are deterministic internal aliases for exact refs and must not be persisted in authored data. Bare logical IDs are preferred only for discovery; ambiguous bare references in hydrated definitions are rejected rather than resolved by mount order. Conflicts, missing dependencies and cycles still fail atomically before mutating the index.
- Resource kinds are `model`, `texture`, `material`, `script`, `prefab`, `zone`, `library`, `binary`, `content`, `representation`, `model-regions`, `ai` and `rpg`. `binary` is used for `.bin` glTF buffers and is never a model selection.
- Engine content has canonical virtual paths: `engine://models/example.gltf` and internal `engine:models/example.gltf` resolve to the same descriptor. Use `resolveResourceId()`, `contentPath()` and `relativeContentPath()` from `src/resources/catalog.ts`; catalog documents store internal IDs.
- ZIP packs are capped at **128 MiB** compressed, **256 MiB** expanded, **32 MiB** per entry, **1 MiB** manifest and **4,096** resources. Traversal, duplicates, unindexed files, encrypted entries and symlinks are rejected.

## Engine content collection

Engine source files live in `public/content/` and are discovered recursively without manual TypeScript registration. `src/resources/engineContentNode.ts` generates the deterministic index at `public/content.index.json`; Vite regenerates it during development/build and `Server/build.ts` writes a metadata-only copy to `Server/build/content/index.json`.

- Paths preserve relative folders/filenames using `[A-Za-z0-9._-]` segments; hidden entries, symlinks, files over 32 MiB and collections over 4,096 entries are rejected.
- Each descriptor carries size, SHA-256 digest and a content revision. The catalog revision is computed over normalized descriptors and metadata so stale/tampered metadata fails validation.
- `.gltf` and `.glb` are inspected headlessly (no Three.js/DOM): external buffer/image URIs become declared dependencies, embedded `data:` URIs and GLB binary chunks are recorded, clip durations, skeleton hierarchy (`skeletonParents`), geometry bounds and model capabilities populate metadata. Missing deps, path traversal, absolute/remote URIs, malformed documents and unsupported path names fail indexing. The same generic `ResourceCapabilities` contract is now attached to descriptors from all publishers, not only engine content.
- `engine:content` is published with publisher `inkforge`, public access and descriptor capabilities; it is exposed to scopes through the normal trusted-source provider (`engineSource`) rather than being the only origin supporting capability metadata.
- Unknown formats are indexed as opaque `content`. `engineContentCollection()` loads bytes lazily through the resolver, verifies digest/size on read, and caches immutable bytes once verified.
- The client mount loads the generated index and lazily fetches `/content/<relative-path>` on first read. The dedicated server mounts a `metadataOnlyEngineContent()` collection: `describe()`/`plan()` and reference validation work, payload reads fail explicitly, and engine entries never enter downloadable world catalogs.
- Publication/import preserves `engine:` references in zones, prefabs and shared libraries without copying bytes. `importContent()` skips engine dependency payloads; importing an engine resource directly is rejected. External packs cannot use the reserved engine namespace and must declare `engine:content` in `requires` when depending on bundled resources.
- Multiplayer admission sends the client's `engine:content` reference; the server rejects a mismatched hello and the client also compares the `Welcome.engineContent` revision before downloading a zone. Missing/incompatible bundled content produces an explicit error instead of a silent render mismatch.
- Generated asset provenance and CC0 licensing are recorded in `THIRD-PARTY-NOTICES.md`.

```ts
import { Resources } from '../src/resources/resolver'
import { foundation } from '../src/resources/foundation'
import { openPack } from '../src/resources/zip'
import { importContent } from '../src/resources/project'
import { instantiate } from '../src/engine/scene'

const assets = new Resources()
assets.mount(await foundation())
assets.mount(await openPack(file))
const id = 'workshop:prefabs/beacon'
const required = assets.plan(id) // descriptors only
const edited = await importContent(zone, assets, id)
const nodes = instantiate(edited.prefabs[id], { x: 8, y: 2, z: 5 }, id)
```

## Publication & `RevisionStore`

```ts
const candidate = await publish(identity, drafts, requires)
const snapshot = await stageRevision(candidate, dependencies)
await store.save(snapshot)
const visible = forClients(await store.open(identity))
// Serve visible.catalog and authorize every payload read through visible.read(ref).
```

`publish` snapshots bytes, projects stripped client zones and computes digests. `stageRevision` verifies the graph and bytes without executing Lua.

## Decoded cache identity and gateway runtime scope

- `Resources.decode` keys decoded values by the exact ID/revision/digest plus the resolved dependency closure. A byte-identical root model whose external texture/material dependency changed revision decodes to a separate entry; existing instances remain pinned to the old decoded asset.
- `ModelAssetCache` uses the same closure key and shares immutable geometry/animation assets while never sharing mutable instances. Entries are bounded LRU, leases are reference-counted, in-flight loads coalesce, and `invalidate(logicalId)` evicts all revisions after active leases release.
- `GatewayContentSession` manages an authenticated, persistent client scope: authoring discovery catalog plus admitted-environment runtime catalogs on the same resolver. Runtime documents/resources are fetched only for the exact admitted environment revision; sign-out, revocation or expiry cancels pending requests and unmounts session-owned catalogs. Verified raw cache bytes survive transitions, but access always requires a currently mounted exact reference.
- Environment departure releases runtime aliases/descriptors and model leases without invalidating shared authoring catalogs or reusable decoded assets. Repeated transitions reuse the verified client document and decoded model assets; neither cache grows by another full resource universe per zone.

## Download cache

- Controlled via `online.cacheLimitMiB` in `settings.yaml` (default `256` MiB, range `0–16384`; index capped at `16,384` entries).
- LRU eviction runs immediately when lowering the cap.
- Storage backend: SQLite (`~/InkforgeEngine/Cache/downloads.sqlite`) on desktop; IndexedDB (`InkforgeDownloads`) in browser preview.
- Matching SHA-256 hashes deduplicate bytes across revisions. Damaged entries re-download automatically. Bundled and editable local sources bypass the cache.

## Scoped authoring (`authorEntities`)

Both Studio and player-owned build spaces share `authorEntities()` with policy checks enforced outside the request:

```ts
import { authorEntities, type BuildSpace } from '../src/engine/authoring'

const space: BuildSpace = {
  id: 'courtyard',
  zone: zone.id,
  bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 32, y: 20, z: 32 } },
  limits: { entities: 100, scripts: 8, scale: 3 },
  prefabs: ['workshop:prefabs/beacon'],
  permissions: { ada: ['build.place', 'build.transform', 'build.scripts', 'build.remove'] }
}

const result = authorEntities(
  zone,
  { role: 'player', actor: 'ada', space },
  { op: 'place', prefab: 'workshop:prefabs/beacon', at: { x: 8, y: 2, z: 5 } }
)
zone.entities = result.nodes
```

## Script digests in memory

- **Client / Studio:** `hashZoneScripts(zone)` computes lowercase SHA-256 digests and `getScriptDigests(zone)` reads them from memory.
- **Server:** `World.scriptDigests` exposes a `ReadonlyMap<string, string>` of digests computed at world load in `Server/packages/server/content.ts`.

## `.inkforge` container format

Starts with magic bytes `INKF`, followed by a little-endian `uint32` header length and a UTF-8 JSON header. Version 1 appends raw terrain `heights` (`float32`, count `(width + 1) * (depth + 1)`) and four `uint16` orthogonal cell layer buffers (`materials`, `resources`, `covers`, `effects`). Runtime state, camera orbit, undo stacks and render caches are never serialized into the container.
