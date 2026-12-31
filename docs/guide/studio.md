# Inkforge Studio

Press <kbd>F2</kbd> inside Studio to open the full world editor around the live 3D viewport. You never need to close the editor to test your work — click **Playtest** to run a clean copy of your zone and press <kbd>Esc</kbd> to return to editing.

![Inkforge Studio with a selected signal and move gizmo](/studio.png)

## Workspace tour

- **Scene hierarchy** — organise entities, folders, spawns and transfer markers in one unified tree. Single-click selects, double-click or <kbd>F</kbd> focuses, drag rows to reparent while preserving world transforms, and right-click for rename, duplicate (<kbd>Ctrl</kbd>+<kbd>D</kbd>), child creation, prefab creation and delete (<kbd>Del</kbd>).
- **Inspector** — edit transforms, components, meshes, animations, colliders, triggers, lights, Walkable Box materials (from the registered Palette or raw base surfaces), interactions, NPC archetypes, AI overrides and attached Lua scripts with declarative property defaults.
- **Project browser (bottom dock)** — browse models, prefabs, scripts and `Materials/Palette` using virtual folders and search (textures are managed inside the Materials workspace). Shared library items show a `shared` badge; right-click local items to **Copy to Shared**. Drag models straight into the viewport or drag scripts straight onto entities.
- **Zone panel** — dimensions, generation controls, lighting, fog, water, drifting sky clouds, camera defaults, shared libraries (`libraryRefs` with **Manage / Create Shared Libraries…**), landmarks and saved zones.
- **Terrain panel** — sculpt and paint registered **Palette** materials (all layers in one stroke) or individual composite layers (`Base | Resource | Cover | Effect`).
- **Materials & Palette workspace** — create plain and composite registered materials using clickable Layer Slot Cards, slice atlases visually, configure PBR channel maps (`_nrm`, `_em`, `_height`, parallax), browse loaded textures, and export/import self-contained `palette.yaml` files for YamAssetStudio. See [Terrain & materials](/guide/terrain).
- **Shared Libraries (top bar)** — click **Shared (N)** in the header from any workspace to attach, detach, or create `GameLibrary` packs shared across zones (models, prefabs, scripts, materials/palette, textures and RPG definitions). See [Assets & packs](/guide/assets#sharing-content-across-zones).
- **Gateway content (top bar)** — click **Gateway** to sign in to a gateway, import a `.glb`/`.gltf` model (with companion buffers/images) into gateway-hosted content, save a draft or publish it, browse authorized content and preview models without importing them into the current zone. Published gateway models are also available through Studio model pickers. See [Gateway-managed content](/guide/assets#gateway-managed-content).
- **Dimensions panel** — create exterior, interior or dungeon locations and manipulate dungeon sections/tunnels directly in 3D.
- **RPG workspace** — database-first catalog editor for items, skills, effects, rarities, classes, NPC archetypes, starting loadout, dialogue, narrative and encounters.
- **AI workspace** — catalog editor for reusable behaviours, actions, composite considerations, affordance channels/profiles, personalities, situations and Lua fact providers in local or shared scopes. Select entities in Scene to configure affordances, behaviour, personality and runtime overrides in the Inspector; see [AI authoring & runtime](/guide/ai).
- **Lua IDE** — full-workspace multi-tab script editor with virtual folders, client/server toggle and property default hints; AI Lua steps and fact providers link directly to their owning modules.

## From blank terrain to a playable zone

1. Press <kbd>F2</kbd> and open **Zone**. Set width/depth (for example `128` cells, cell size `1`), tweak **Noise & materials**, and click **New zone**. Assets, prefabs, scripts and materials carry over into the new zone.
2. Open **Terrain** and drag to raise, lower, flatten, terrace, smooth or paint. Undo and redo (<kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Ctrl</kbd>+<kbd>Y</kbd>) apply per whole stroke.
3. Open **Project** (or **Library**) and drag a model into the viewport. Press <kbd>R</kbd> to rotate before placing, or toggle grid snapping in the placement bar.
4. Select the entity in **Scene**, attach a Lua script from the **Project** browser, and edit its exposed properties in the Inspector.
5. Select an entity (with any children and wires) and choose **Create prefab** to make a reusable template you can place or spawn from Lua at runtime.
6. Click **Save** (<kbd>Ctrl</kbd>+<kbd>S</kbd>) to store the zone locally, or **Playtest** to try it immediately.

::: tip Safe regeneration
Adjusting generator controls does not erase your work. Clicking **Regenerate** asks for confirmation before replacing the heightfield, keeps entity transforms intact, and leaves **Randomize seed** enabled by default so you can explore fresh layouts quickly without leaving the current panel.
:::

## Add a scene object

Open **Hierarchy → Add** to place an object at the camera focus. To put it under another object, right-click the parent and choose **Add child…**. The same menu offers folders, plain entities, solid boxes, point lights, trigger volumes, portals, spawn points and spawners.

### Give players a choice of respawn locations

1. Place a **Respawn point** at a campsite. In the inspector, set **Pool** to **camp** and click **Use this pool for zone respawns**.
2. Place another point at a second campsite. It inherits the selected pool.
3. Choose **Nearest to death** or **Random** under **Selection**. The setting applies to the whole zone.

Players still enter at **start**. Explicit respawn destinations and player-specific spawn points take priority. The zone falls back to **start** if the active pool has no enabled points. Choose **Zone start** under **Zone respawn** to turn off pool selection.

### Replenish NPCs and loot

Place an **NPC spawner** and choose an NPC archetype or a prefab. For a roaming pack, choose an archetype with movement AI, set **Max alive** to 3, **Radius** to 6 and **Respawn (s)** to 30. When a wolf dies, the timer starts. After 30 seconds the spawner fills the missing places. A source prefab needs one root actor. It can include visual children, but no nested NPCs or spawners.

Place a **Loot spawner** and pick an item under **Loot source** for a single-item cache. For rolled drops, choose **Registered loot table** and enter a table ID registered by the game. Players use **Collect** to move items into their inventory. A partially collected cache remains until empty.

A radius of zero places objects at the marker. A respawn time of zero creates a single wave. The server manages the population in multiplayer. Disabling a spawner removes its remaining objects.

### Connect a trigger

Place a **Trigger volume**, set its radius and wire its **entered** or **exited** signal to a target method. The wireframe shows the area while editing.

## Spawns & zone transfers

Spawns and transfers are ordinary first-class entities you can group inside folders (like `Spawns` in Amberwind Vale):

- Choose **Player spawn** or **Portal / zone transfer** from **Hierarchy → Add**, or use the header shortcuts.
- Teal pins mark **spawns**; gold arrows mark **transfers**. These guides only appear while editing.
- Select a transfer entity, choose the destination zone and target spawn name, and move it into place with the gizmo.

When a player approaches a transfer in gameplay, they can travel directly — no Lua script is required. You can also trigger travel from Lua via `World.Transition("ridge")` locally or `Net.Travel(sender, "ridge")` on a server.

## Editor camera & shortcuts

| Input | Editor action |
| --- | --- |
| Right-drag / Wheel | Orbit / zoom |
| <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> | Fly / pan along the camera's look direction (including elevation) |
| Middle-drag or <kbd>Shift</kbd> + drag | Pan camera |
| <kbd>F</kbd> | Focus the selected entity |
| <kbd>R</kbd> | Rotate placement preview |
| <kbd>Ctrl</kbd> + <kbd>D</kbd> | Duplicate selection |
| <kbd>Ctrl</kbd> + <kbd>S</kbd> | Save zone including open Lua drafts |
| <kbd>Ctrl</kbd> + <kbd>Z</kbd> / <kbd>Ctrl</kbd> + <kbd>Y</kbd> | Undo / redo |
| <kbd>Esc</kbd> | Cancel active brush/placement or exit Playtest |

## Saving & exporting

- **Studio saves** live in `~/InkforgeEngine/Zones` by default (configurable via `paths.zones` in `settings.yaml`).
- **Back up author file** exports a complete `.inkforge` file including private server-side scripts. Keep author files private.
- **Export client file** produces a stripped client-safe `.inkforge` file with server-only scripts removed.
- **Export policy:** if any resource in the export closure declares an `export` restriction, Studio explains the blocking path and refuses the export. Restricted content remains usable, placeable, referenceable and playable inside Inkforge; reference-only world documents can still be saved.
- **Remote authoring** lets you edit live server-hosted worlds directly in Studio — see [Remote authoring & maintenance](/multiplayer/remote-authoring).
