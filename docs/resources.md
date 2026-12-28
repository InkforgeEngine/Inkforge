# Asset packs, publishing and build spaces

## Place a beacon

Run this once from the project root. Choose an unused output filename when rebuilding.

```powershell
bun run pack:assets examples/beacons build/beacons.zip
bun run dev
```

1. Press **F2** and open **Library**. The bundled survey marker is already available under `engine:prefabs/marker`.
2. Choose **Mount ZIP pack** and open `build/beacons.zip`. Search for `beacon` and click `workshop:prefabs/beacon`. Studio copies its model and script dependencies into the zone in one undoable change.
3. Click the terrain close to the starting point, then **End placement**. Place another copy from **Prefabs** to give each beacon its own entity ID and timer.
4. Open **Lua**, choose `workshop:scripts/pulse` and review the source. Tick **Allow in playtest**, then **Playtest**. Press **E** beside the closest beacon. Open the console with the backtick key to see the on and off messages.
5. **Save** keeps the selected resources, original revision pins and authored entities together. You can reopen the zone without the archive. Mounts last for the current session. Reopen the pack to browse unused entries next time.

## Create a pack

Copy [the example folder](../examples/beacons) and change its namespace, IDs, payloads and references together. Use a new revision when changing published bytes. Each pack has a `pack.yaml` source file.

```yaml
id: workshop:beacons
revision: "1"
requires:
  - {id: engine:foundation, revision: "1"}
resources:
  - id: workshop:scripts/pulse
    revision: "1"
    kind: script
    file: pulse.lua
    dependencies: []
  - id: workshop:prefabs/beacon
    revision: "1"
    kind: prefab
    file: beacon.yaml
    dependencies:
      - {id: engine:models/marker, revision: "1"}
      - {id: workshop:scripts/pulse, revision: "1"}
```

Use `requires` for other collections and `dependencies` for each resource's direct references. Pass extra ZIPs to the builder in dependency order after the output filename. Mount those same prerequisites before the dependent pack in Studio. Foundation is preloaded. References use exact revision strings and may pin a lowercase SHA-256 digest.

| Kind | Contents |
| --- | --- |
| `model` | Yam YAML with a dependency for every namespaced material brush. Legacy brush names resolve through the zone palette. |
| `texture` | PNG, JPEG or WebP. |
| `material` | One [material definition](assets.md). Use resource IDs in texture fields. Declare color, normal, height and emissive references explicitly. Atlas sizes, active tiles and custom regions remain YAML-driven. |
| `script` | Lua source. The importer assigns the restricted profile. |
 | `prefab` | YAML with a name and one rooted node tree. Put the root first. Use local template IDs for parents and wires. See [beacon.yaml](../examples/beacons/beacon.yaml). |
 | `representation` | Reusable JSON modular visual definition (base model, optional region set, overlay/replacement parts and local transforms). |
| `model-regions` | Reusable JSON named triangle selections fingerprinted to one base model mesh. |

A resource or pack can prevent portable/raw redistribution with `restrictions: [export]` (or pack YAML `no-export: true`). Sharing visibility and grants remain independent: restricted-export resources can still be public, shared, placed, referenced and played inside Inkforge. Certain resources may only be used in-platform and cannot be exported; see [content architecture](engine/content-architecture.md#export-restrictions).

The builder hashes the bytes, writes a version 1 `manifest.json`, reopens the ZIP, checks the graph and stages the payloads. The ZIP adapter owns member names. Runtime consumers use IDs exclusively. Mounting reads the directory and manifest, then payloads load on demand with length, CRC and SHA-256 checks. ZIPs accept client assets only. The adapter rejects traversal, duplicates, unindexed files, encrypted entries and symlinks. Limits are 128 MiB compressed, 256 MiB expanded, 32 MiB per entry, 1 MiB of manifest and 4,096 resources.

## Resolve resources

An ID has a lowercase namespace and a case-sensitive logical name, for example `workshop:models/Beacon`. The host reserves `engine:` and `project:` for built-ins and local project content. IDs convey neither ownership nor script permission. A resolver can hold multiple exact revisions of one ID at the same time; exact refs and runtime handles resolve their pinned revision, while ambiguous bare references fail rather than resolving by mount order. Conflicts, missing dependencies and cycles fail before the index changes.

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

`importContent` returns a proposed set of document changes. Use `Session.install` and the authoring operations to commit edits in Studio. The model, texture and script definitions can be shared. A prefab describes an arrangement of those definitions. Instantiation gives the nodes new IDs and remaps internal references. Runtime simulation receives a separate zone copy. A zone's `imports` record identifies the original published inputs even after local edits.

The common `Collection` contract contains a catalog and an asynchronous `read(ref)` method. `projectZones` adapts the local file manifest, IndexedDB and native zone stores. For another live source use `collection(catalog, read)`, omit size and hash on mutable entries, and mount with `{ editable: true }`. Those reads bypass the immutable caches. Existing short IDs are still valid inside legacy zone documents.

## Publish and distribute

**Save** and **Back up author file** keep all project scripts. Mark authoritative code **Server only** in Lua. **Export client file** removes those scripts, their pins and their attachments from entities and prefab templates. Keep author files outside `public/`. Only trusted developer projects should be opened as author files.

```powershell
bun run zone unpack my-world.author.inkforge work/world
bun run zone pack work/world backups/world-v2.author.inkforge
bun run zone publish work/world public/world-v2.inkforge
```

`zone.yaml` carries `scriptPolicies` through this round trip. Legacy scripts default to the client project profile. Avoid putting secrets in client-visible metadata, script properties or other assets.

The [multiplayer host](../Server/README.md) serves approved zone projections and ZIP entries through authenticated HTTP. Each join mounts a fresh resolver with the bundled foundation, then uses `discover` and the shared download cache. The following sequence describes a separate publishing workflow for a host implementing `RevisionStore` with authorized dependency collections.

```ts
const candidate = await publish(identity, drafts, requires)
const snapshot = await stageRevision(candidate, dependencies)
await store.save(snapshot)
const visible = forClients(await store.open(identity))
// Serve visible.catalog and authorize every payload read through visible.read(ref).
```

`publish` snapshots bytes, projects client zones and calculates digests. `stageRevision` verifies the graph and bytes and checks supported definitions without executing Lua. A store must reject overwriting published revisions. Client discovery and byte requests must both use the projected collection. A future service must authenticate writers, validate namespace and build rights, enforce upload limits, validate media and review scripts before admission. Hashes check byte identity. They provide no proof of publisher identity.

On a client, implement `Transport.catalog` and `Transport.download`. Call `mountRemote(transport, identity)` from `src/host.ts` in dependency order. It refreshes catalog metadata first. Select an asset via `importContent` or a world via `loadPublishedZone(resources, ref)`. Each loads only its declared dependency graph. Published worlds use restricted script profiles. Use the same adapter for a shared region or a user collection. The test transport runs locally without a network service.

### Download cache

Open **Settings → Online** in runtime or Studio. The default limit is 256 MiB (`online.cacheLimitMiB` in `settings.yaml`). Enter 0 to disable persistence or a whole number up to 16,384 MiB. Lowering the limit evicts least-recently-used entries immediately. **Clear cache** leaves local projects, mounted ZIPs and the running scene intact.

The limit counts downloaded payload bytes. Database metadata, decoded objects and live renderer memory are separate. The cache also caps the index at 16,384 entries. Browser storage uses IndexedDB per origin. Desktop uses `%USERPROFILE%\InkforgeEngine\Cache\downloads.sqlite` across launches by default (configurable via `paths.cache` in `settings.yaml`). Matching hashes share verified bytes across revisions. Damaged entries trigger another download. Oversized assets and unavailable storage fall back to direct use. Bundled and editable local resources bypass this cache.

## Author in a scoped space

The host chooses the actor and space. Accept only the operation from a building tool. Keep the policy and actor identity outside the request and check them again on the authoritative host before persistence.

```ts
import { authorEntities, type BuildSpace } from '../src/engine/authoring'

const space: BuildSpace = {
  id: 'courtyard', zone: zone.id,
  bounds: { min: {x: 0, y: 0, z: 0}, max: {x: 32, y: 20, z: 32} },
  limits: { entities: 100, scripts: 8, scale: 3 },
  prefabs: ['workshop:prefabs/beacon'],
  permissions: { ada: ['build.place', 'build.transform', 'build.scripts', 'build.remove'] }
}
const result = authorEntities(zone, { role: 'player', actor: 'ada', space }, {
  op: 'place', prefab: 'workshop:prefabs/beacon', at: {x: 8, y: 2, z: 5}
})
zone.entities = result.nodes
```

Omit `bounds` for the entire finite terrain. Placement stamps the creator and space on every node. All nodes, including disabled descendants, count against shared quotas. Checks use world transforms and scaled collider or trigger radii. Give large meshes suitable colliders when their visible footprint matters. A player can transform, rename, toggle or remove their own entities with the matching grants. `build.configure` controls name and active state. Raw entity creation, arbitrary components, script source edits and cross-owner wiring remain unavailable to players.

Studio uses the same operation handler with `{ role: 'developer', access }` and its existing editor capabilities. Build grants never unlock the editor or approve Lua execution. See [script execution](lua.md#restricted-behaviours) for the runtime boundary.
