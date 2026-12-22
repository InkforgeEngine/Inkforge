# Resource system & caching

Both client and server share the same unified resource resolver (`src/resources/catalog.ts`, `resolver.ts`, `zip.ts`, `directory.ts`, `project.ts`).

## Resolver & ZIP adapter contract

- Resource IDs use `<namespace>:<logical-path>` (lowercase namespace, case-sensitive path). `engine:` and `project:` are reserved.
- One resolver instance selects exactly one revision per ID. Conflicts, missing dependencies and cycles fail atomically before mutating the index.
- ZIP packs are capped at **128 MiB** compressed, **256 MiB** expanded, **32 MiB** per entry, **1 MiB** manifest and **4,096** resources. Traversal, duplicates, unindexed files, encrypted entries and symlinks are rejected.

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
