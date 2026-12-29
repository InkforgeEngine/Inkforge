# Optional content packs

The prepared external asset collections live in `content/packs/` and are generated from the curated source directories. External packs `content/packs/fantasy-props/`, `content/packs/medieval-village/` and `content/packs/coop-salvage/` are intentionally ignored by Git; `content/packs/coop-salvage/` contains export-restricted vendor assets that must stay outside the public repository. The authored demo library `content/packs/contentdemo/` is tracked.

## Sources and preparation

Curated source root (outside the repository):

```text
E:/GAMEDEV/Assets/Packs/
  Fantasy_Props_MegaKit/
  Medieval_Village_MegaKit/
  Coop_Salvage_LootKit/
```

Restricted Salvage textures are copied from the vendor's adjacent texture directory:

```text
E:/GAMEDEV/Assets/prod13_coopsalvagelootkit_standard3d_gltf_fbx/Textures/
```

Prepare the three asset libraries and their prefab catalogs without modifying the source directories:

```powershell
bun tools/content/prepare.ts `
  --source E:/GAMEDEV/Assets/Packs `
  --out content/packs `
  --salvage-textures E:/GAMEDEV/Assets/prod13_coopsalvagelootkit_standard3d_gltf_fbx/Textures
```

The script copies model, buffer, texture and license files into independent pack directories, rewrites Salvage glTF image URIs to the copied texture names, computes conservative structural limits, and writes `pack.yaml`, `library.yaml`, per-prefab YAML and a short README. It never writes into the source directory.

## Pack boundaries and policy

See [docs/content/functional-packs.md](../docs/content/functional-packs.md) for the full data-driven asset inventory, reusable gameplay behavior library (`behaviors:shared`), functional prefab packs, and export-restriction architecture.

| Pack | ID / namespace | Prefabs | Export policy |
| --- | --- | --- | --- |
| Fantasy Props MegaKit | `fantasyprops:shared` | 94 | Export permitted (CC0) |
| Medieval Village MegaKit | `medievalvillage:shared` | 176 | Export permitted (CC0) |
| Co-op Salvage Loot Kit | `salvage:shared` | 96 | `restrictions: [export]` declared on the pack; the loader applies it to every resource |
| Content demonstration library | `contentdemo:shared` | demo-only definitions | No restriction |

The packs are optional. They are not listed in `public/project.yaml`, the demo zone is a separate resource outside the default starter world, and no pack bytes are fetched at client startup or copied into `Server/build/assets` by the default build.

The Salvage restriction is enforced through the existing typed restriction model. It blocks portable exports that contain restricted bytes; it does not make the content private or unusable inside Inkforge. Reference-only world authoring and export remain possible.

## Resource conventions

- Stable resource IDs use `<namespace>:models/<OriginalFile>.gltf`, `<namespace>:models/<OriginalFile>.bin`, `<namespace>:models/<TextureName>.png`, and `<namespace>:prefabs/<category>/<snake_case_name>`.
- Model descriptors declare their buffer and texture dependencies explicitly in `pack.yaml`.
- Library prefabs use `prefabFiles` in `library.yaml`; they are resolved by `openDirectoryPack` during local pack opening or gateway migration. Gateway publication stores the resolved library, and mixed-audience libraries are split into a server raw resource plus a `.client` projection.
- Structural prefabs (Medieval Village floors, walls, doorway components and stairs) use hidden box `solid` nodes so collision and navigation see the actual opening and stair treads. Interactable props that require collision (containers and the appraisal ledger) use a circular `collider` on the root. Solid interactive entities are also supported: interaction sight ignores the target entity's own solid subtree while unrelated solids still block. Loose collectible pickups remain collider-free.
- Generic gameplay Lua lives once in `content/packs/contentdemo/scripts/` (`container.lua`, `pickup.lua`, `interact.lua`). Its props are scalar values only (`capacity`, `lootTable`, `requiresItem`, `requiresCount`, `consumeItem`, `loreKey`, `grantItem`, `item`, `count`, `persist`, `respawnSeconds`, `key`, `label`, `emptyLabel`, `message`, `doneMessage`, `bonusItem`, `bonusCount`).
- Demo-specific registrations and RPG definitions (items, loot tables, narrative objectives, prefab prop values) belong to `content/packs/contentdemo/` and the demonstration zone, not to the asset packs or engine code.

## Demonstration zone

`public/content-demo.inkforge` (zone ID `contentdemo`) is a separate flat 32 m yard that references all four libraries:

- A modular 6 x 6 m building assembled from Medieval Village floors, walls, a doorway and a 1 m loft with stairs.
- Decorative Fantasy Props and Medieval Village placeables.
- Configurable container prefabs (chest, strongbox with key requirement, bookcase, supply crates) and collectible prefabs.
- Shared demo RPG definitions for a journal quest, sample loot tables and item definitions.
- Salvage collectibles including Intact, Cracked and Broken clock variants that stay distinct in inventory.

Regenerate the zone after changing the demo generator:

```powershell
bun run content:demo
```

The demo library is `content/packs/contentdemo/` and is referenced as `contentdemo:shared/library`. Its generic scripts are server-audience; the gateway serves the derived client library projection with server scripts removed.

## Local use

The packs are loose directories or ZIPs under an authorised asset directory.

- Directories: `bun run content:demo` only uses the packs; to mount in Studio interactively, build an exportable pack archive with `bun tools/pack.ts content/packs/fantasy-props <out.zip>` (same for `medieval-village`) and mount it through Studio's **Catalog → Mount ZIP** control. After signing into a gateway in Studio's **Gateway** dialog, pin a pack's `.client` library with **Use by reference** to browse its prefabs under **Project → Prefabs** (prefab preview is the viewport placement ghost; model preview is in the Gateway dialog). Salvage is export-restricted, so `tools/pack.ts`/`writePack` refuses to write a portable archive containing its bytes; deliver it through a gateway instead.
- Gateway: copy the loose pack directories into the gateway's configured `assetsDir` (or point `paths.assets` at `content/packs`). On startup the gateway imports each pack into its content repository, preserves the `export` restrictions and creates client projections as needed. The demonstration zone can be included in the realm configuration with `id: contentdemo`, `file: content-demo.inkforge`.

## Verification

```powershell
bun test tests/content_packs.test.ts tests/content_slice.test.ts Server/tests/content_packs_gateway.test.ts
bun run smoke:content
```

`smoke:content` requires the built desktop/server artifacts (`bun run build:all`), the prepared content packs described above, and free ports 7310–7311 (do not run it concurrently with `smoke:multiplayer`). It starts a disposable packaged `gateway.exe` and managed `server.exe`, imports the three packs plus the demo library, and launches packaged Studio and Player:

- Studio joins `contentdemo` and verifies the exact 94 Fantasy Props + 176 Medieval Village + 96 Salvage prefabs, renders one model from each pack (including the export-restricted Salvage model fetched through gateway delivery), and confirms the Salvage `export` restriction on the client descriptor without running gameplay interactions.
- Player joins `contentdemo`, renders the same packs, takes the Intact/Cracked/Broken clock pickups separately, takes the Brass Key, opens a supply crate, and verifies inventory and the journal's `find_key` objective.

The headless test files also cover full container/locked-strongbox flows, inventory-full rejection, persistence across reload, pickup respawn, modular doorway/stairs navigation, library projection and export restriction policy without requiring packaged binaries.
