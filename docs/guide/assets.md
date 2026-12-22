# Assets & packs

Inkforge uses the same namespaced resource system everywhere — in Studio, on the Player client, and on dedicated game servers.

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
| `model` | YamAssetStudio YAML export with dependencies for namespaced brushes |
| `texture` | PNG, JPEG or WebP image |
| `material` | Composite material definition (see [Terrain & materials](/guide/terrain)) |
| `script` | Lua source file (optional `kind` and `audience` metadata) |
| `prefab` | Rooted entity tree with local template IDs and internal wires |
| `library` | Shared `GameLibrary` YAML/JSON for RPG catalogs, scripts, dialogue and encounters |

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

Multiple regions share one source of truth without duplicating catalogs — local zone definitions override shared entries by ID, and local terrain surface indices (`0..N-1`) stay intact while shared surfaces append after them.

## Using packs on a server

Drop any mix of `.zip` archives, loose `pack.yaml` source folders or extracted `manifest.json` folders into `Server/build/assets/`. With `server.autoloadAssets: true` (the default in `server.yaml`), servers discover and validate packs automatically at boot and serve each zone **only** the packs listed in its `packs` array or referenced by its `dependencies`.

## Source-control workflow for zones

Unpack any `.inkforge` container into readable YAML, Lua and binary terrain files for Git diffs:

```powershell
bun run zone unpack public/starter.inkforge work/vale
bun run zone pack work/vale backups/vale-author.inkforge
bun run zone publish work/vale public/vale-client.inkforge
```

- `pack` produces an author file containing all scripts (keep private).
- `publish` strips `audience: server` scripts to produce a client-safe file.
