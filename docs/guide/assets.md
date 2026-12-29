# Assets & packs

Inkforge uses the same namespaced resource system everywhere — in Studio, on the Player client, and on dedicated game servers.

## Engine-bundled content

Inkforge ships a general-purpose engine content mount from `public/content/`. Files are placed in nested folders without registering each file in TypeScript; relative directory structure and filenames become deterministic resource IDs.

| Representation | Example |
| --- | --- |
| Internal catalog ID | `engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf` |
| Canonical virtual path | `engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf` |

`engine://...` is the creator-facing virtual path; catalogs always store the internal `engine:...` ID. `resolveResourceId()` and `Resources` accept either representation. Engine content is mounted globally alongside `engine:foundation`, is read-only, and is never copied into zones, prefabs, or shared libraries when referenced.

The bundled reference assets under `public/content/` include LunarRay CC0 character models, modular clothing and outfits, and `UAL1_Standard.glb` / `UAL2_Standard.glb` animation banks (see `THIRD-PARTY-NOTICES.md`). Models, their external `.bin` buffers and textures are indexed lazily. `.bin` buffers are `binary` resources, not independently selectable models.

### Indexing and dependencies

The generated `public/content.index.json` contains the catalog plus per-resource metadata. Run `bun run content:index` to refresh it manually; Vite development and production builds regenerate it automatically when files change. `Server/build.ts` emits the metadata-only copy at `Server/build/content/index.json`.

- Recursive paths are sorted; hidden entries (starting with `.`) are skipped and symlinks are rejected.
- Each file is capped at 32 MiB and an engine content collection at 4,096 resources. Path segments must use `[A-Za-z0-9._-]`.
- `.gltf` JSON and `.glb` containers are indexed without Three.js: external buffer/image URIs become declared catalog dependencies, embedded `data:` URIs and GLB `BIN` chunks are recorded in metadata, clip names/durations plus skeleton joint names are extracted, and capabilities distinguish renderable static/skinned models from animation-only libraries. `UAL1_Standard.glb` and `UAL2_Standard.glb` are indexed as `animationOnly` resources and are excluded from placeable model pickers.
- Missing external dependencies, malformed glTF/GLB, unsafe relative paths (`..`), backslashes, query/hash suffixes, absolute paths and remote URLs fail indexing with the offending asset name.
- Unknown formats are stored as opaque `content` resources without a loader.

Dedicated servers receive only metadata and descriptors; they validate/resolve engine references but never advertise engine binary resources as downloadable. Packaged servers require a valid `content/index.json` and fail startup with its path and parser diagnostic when it is missing or invalid; only direct TypeScript development runs fall back to empty metadata with a warning. Rebuilds preserve `worlds/`, `assets/`, `data/`, `server.yaml` and `realm.json`.

Client and server exchange their engine content revision during multiplayer admission. A missing index or mismatched revision fails with an engine-content compatibility message instead of rendering an incorrect asset. Referencing engine content from an authored pack requires declaring `engine:content` in that pack's `requires` list (matching the server/client bundled revision); package publication and prefabs preserve the engine reference rather than copying its bytes.

## Mounting a pack in Studio

To try the bundled beacon example, build it into a ZIP from the repository root:

```powershell
bun run pack:assets examples/beacons build/beacons.zip
bun run desktop
```

1. Press <kbd>F2</kbd> and open **Library**.
2. Click **Mount ZIP pack** and pick `build/beacons.zip`.
3. Search for `beacon` and click `workshop:prefabs/beacon`. Studio imports its model and script dependencies in a single undoable step.
4. Click the terrain to place instances, then **Save** the zone. Saved zones keep the imported assets even after the ZIP is unmounted.

## Creating an asset pack

Create a folder with a `pack.yaml` manifest:

```yaml
id: workshop:beacons
revision: "1"
requires:
  - { id: engine:foundation, revision: "1" }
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
      - { id: engine:models/marker, revision: "1" }
      - { id: workshop:scripts/pulse, revision: "1" }
```

| Resource kind | Contents |
| --- | --- |
| `model` | YamAssetStudio YAML export or indexed resource-backed `.gltf`/`.glb` model |
| `texture` | PNG, JPEG or WebP image |
| `binary` | External `.bin` glTF buffer dependency; never a selectable model |
| `content` | Generic/opaque engine content without a dedicated loader |
| `material` | Composite material definition (see [Terrain & materials](/guide/terrain)) |
| `script` | Lua source file (optional `kind` and `audience` metadata) |
| `prefab` | Rooted entity tree with local template IDs and internal wires |
| `library` | Shared `GameLibrary` YAML/JSON for RPG catalogs, scripts, dialogue and encounters |
| `representation` | Reusable modular visual definition (base model, optional region set, overlay/replacement parts and local transforms) |
| `model-regions` | Named triangle selections fingerprinted to one base model mesh |
| `ai` | Reusable AI definitions (channels, profiles, behaviours, actions, personalities, situations) |
| `rpg` | RPG catalog payload (items, powers, effects, rarities, classes, NPC archetypes, dialogue, narrative, encounters) |

Package the folder with:

```powershell
bun run pack:assets my-pack build/my-pack.zip
```

Pass prerequisite ZIPs in dependency order after the output path if your pack depends on other custom packs.

## Importing YamAssetStudio models

In Studio, choose **Library → Import Yam model** and select a `.yaml` export. Inkforge validates layers, corner deformation, groups and animation poses, centres the XZ footprint and seats the base at `Y = 0`. Set **Clip** in the Inspector to play a named animation.

```yaml
gridsize: [1, 1]
brushes:
  1: button
Layers:
  button:
    content: "1"
```

Imported models and materials never execute embedded code automatically. Attach Lua scripts explicitly in the Inspector.

## glTF/GLB models

Scene Inspector **Mesh** lists both local Yam assets and placeable bundled glTF/GLB models. Selecting a bundled model stores its virtual reference (for example `engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf`) on the entity; it never copies model bytes into the zone or prefab. `.bin` dependencies, textures and animation-only banks are not offered as placeable models.

Resource-backed loading uses the normal `Resources` resolver and catalog dependency closure for buffers and textures, verifies sizes/digests, and maps relative glTF URIs to declared resources only. Models are cached by resource identity plus content digest; concurrent requests share one in-flight decode, failed loads are not cached permanently, and resource revisions use distinct cache entries. Each entity receives an independent skeleton/mixer and cloned materials while geometry, textures and immutable clips remain shared. Missing or loading models show a small wireframe placeholder and failed loads report a diagnostic without retrying every frame.

Modular character assembly, skeleton compatibility checks, shared immutable geometry/textures/clips, independent per-entity skeletons/mixers/materials, model regions and authorized appearance replication are implemented.

### Animation profiles and playback (C4)

Skeletal and prop animation for glTF/GLB entities is driven through three layers:

1. **Authored `animation-profile` resources (`kind: 'animation-profile'`, `audience: 'client'`):** Optional JSON documents mapping logical semantic state IDs (for example `idle`, `walk`, `run`, `attack`, `open`, `close`) to embedded base-model clips or exact-pinned external model banks (`UAL1_Standard.glb`, `UAL2_Standard.glb`, or custom banks). Profiles configure `default`, `loop`, `speed` (`0.05–4`), `onComplete` (`return` | `hold`), and `fadeIn` crossfade duration (`0–2s`). External banks inherit export restrictions automatically through the descriptor dependency closure. Unprofiled glTF entities remain valid and can play embedded base-model clips directly by name.
2. **Authoritative simulation controller:** `Simulation.animations` (`src/engine/animation/controller.ts`) manages single-layer (`fullBody`) authoritative playback state, ownership arbitration (`default < locomotion < ambient < ai < script < gameplay`), monotonic revisions/tokens, exact-once completion (including held poses), and distinct interruption events (`animation_interrupted`). Intrinsic clip durations are resolved headlessly from glTF metadata without Three.js; explicit `durationSec` overrides are wall-clock time and are never double-scaled by speed. Automatic locomotion derives strictly from actual physical displacement, never navigation intent.
3. **Multiplayer replication and client playback:** Protocol v6 adds bounded server → client `Op.Anim` (`15`) packets coalesced per entity per tick on semantic transitions, with late-join snapshots carrying live elapsed `phase` and `hold` state. On the client, `CharacterVisual` and `ModelInstance` drive independent per-instance `AnimationMixer`s with crossfading, async-load generation guards, and `adaptClipForSkeleton` (preserving target bone lengths, dropping constant non-`pelvis` translation and scale tracks, height-scaling `pelvis` displacement, and adapting rotations through the rest-pose world basis). Studio's `GatewayModelPreview` uses an independently owned `ModelInstance` and exposes clip selection, Play/Pause/Stop/Restart, and elapsed/duration readouts.

Yam models continue to use their existing `Yam.build` / global-time playback path via the Inspector **Clip** field.

## Gateway-managed content

A gateway is the normal authority and repository for shared online content. Engine content stays bundled and read-only; gateway resources are created, owned, revised and shared through the gateway that the Studio is connected to.

1. Press <kbd>F2</kbd> and click **Gateway** in the Studio header.
2. Sign in to a configured gateway. Authorized accounts receive a personal namespace (`u-<account>`) and a quota.
3. Under **Import a model into the gateway**, choose a `.gltf` or `.glb` file and any companion `.bin`/image files it references. Set optional title/description and visibility, then:
   - **Save draft** stores an unpublished revision visible only to the owner/editors.
   - **Publish model** commits the immutable revision and makes it discoverable according to visibility.
4. **Available content** lists authorized resources. Select one to inspect revisions, dependencies and ownership. **Preview** resolves the exact revision and its dependency closure through the gateway without importing it into the current zone.
5. A draft can be published later with **Publish draft**.

Gateway uploads are stored in the gateway's local content directory (`paths.content`, default `data/content`) with content-addressed blobs and SQLite metadata. `content.maxUploadBytes` bounds a single upload and `content.accountQuotaBytes` bounds logical storage per account (deduplicated blobs still count per committed revision). Local zones, drafts and ZIP packs continue to work offline; the Gateway button is not required for local authoring.

Public published resources are discoverable by any authenticated account of that gateway. Restricted/private resources are discoverable only by their owner, explicit grants and accounts with content operator permissions. Server-audience resources are excluded from client catalogs and rejected for client discovery/reads unless the caller owns them or has operator authority. Gateway-managed content supports every resource kind listed under [Creating an asset pack](#creating-an-asset-pack) above, including `representation`, `model-regions`, `rpg` and `ai`.

## Sharing content across zones

Put shared **models**, **prefabs**, **Lua scripts**, **materials/palette/textures**, **RPG definitions**, factions, dialogue, narrative entries and encounters inside a **`GameLibrary`** pack (like the bundled `public/packs/vale/`):

```yaml
format: 1
id: vale:shared
revision: "1"
resources:
  - id: vale:shared/library
    kind: library
    audience: client
    revision: "1"
    file: library.yaml
```

### Managing shared libraries in Studio

1. Click **Shared** in Studio's top header (or **`+ Shared Libraries…`** in **Materials**, **Lua**, **RPG**, or **Zone → Shared libraries**).
2. Under **Create New Shared Library**, enter a namespaced ID (e.g. `mygame:shared/core`) and display name, then click **Create & Attach**.
   - Offline: saved to Studio storage so any zone on your machine can attach it.
   - Connected to a live realm: automatically creates a loose pack directory under `assets/` on the gateway (`pack.yaml` + `library.json`) via `PUT /libraries/:id`.
3. Switch the **Scope** bar inside **Materials**, **Lua**, or **RPG** between **This Zone (Local)** and any attached shared library to edit shared content directly.
4. To promote existing local content, right-click any local model (such as `Tree.yaml`), prefab or script in the **Project** dock and choose **Copy to Shared** — or click **Copy to Shared** on any local material in **Materials → Palette** (copies referenced surfaces and textures automatically).
5. Open any other zone, click **Shared**, and click **Attach**. Shared models, prefabs, scripts and palette materials appear immediately in the Project browser (tagged `shared`) and render live in the viewport.

Multiple regions share one source of truth without duplicating catalogs — local zone definitions override shared entries by ID, and local terrain surface indices (`0..N-1`) stay intact while shared surfaces append after them. When you paint terrain with a shared-library material, Studio materializes only that material's referenced surfaces and images into the zone's local library (appended after existing local surfaces) so terrain indices, saves and portable exports stay stable; the shared library remains the source for new paints and other content.

## Using packs on a server

Drop any mix of `.zip` archives, loose `pack.yaml` source folders or extracted `manifest.json` folders into `Server/build/assets/`. The gateway imports and validates packs from `paths.assets` at startup (idempotent, source files are never modified) and serves each zone only the exact resources recorded in its environment manifest, including dependencies referenced by its `dependencies` graph. Unused packs in `assets/` are not served to clients joining a zone that does not depend on them. Legacy `server.autoloadAssets` values are accepted but ignored.

## Source-control workflow for zones

Unpack any `.inkforge` container into readable YAML, Lua and binary terrain files for Git diffs:

```powershell
bun run zone unpack public/starter.inkforge work/vale
bun run zone pack work/vale backups/vale-author.inkforge
bun run zone publish work/vale public/vale-client.inkforge
```

- `pack` produces an author file containing all scripts (keep private).
- `publish` strips `audience: server` scripts to produce a client-safe file.
