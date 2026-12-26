# Dimensions and Pocket Dimensions

Use an authored Dimension for a permanent location such as a guildhall, cave or island. Use a Pocket Dimension when each player or group needs an independent copy with its own access list and revision history.

## Build and connect a location

1. In Studio open **Dimensions**, set a name and type, then choose **New dimension**. Exterior has a heightfield. Interior starts with a removable foundation. Dungeon starts with passages and chambers.
2. For an interior, place structural prefabs from **Project → Prefabs → Structure**. Add a **Walkable box** to a model that needs structural collision. Its origin is on the top face. **Collision only** hides the box while retaining the floor, walls and underside. Decorative meshes alone do not supply walkable triangles.
3. For a dungeon, sections and connecting tunnels are the authoritative editable model. Use the viewport toolbar or **Dimensions** panel tools: **Select**, **Move**, **Resize**, **Rotate**, **Draw Tunnel**, and **Cut Tunnel**, plus the **Interior | Skinned** view toggle. Click any section in the viewport to move (X/Y/Z), resize (width/height/length), or rotate it with the 3D transform gizmo; connected tunnels automatically follow, slope across elevations, and curve around blocking sections. Use **Add section** to spawn a new room connected to the selected section, **Draw Tunnel** to link existing sections into loops or shortcuts, and **Cut Tunnel** to remove a connection while keeping both sections intact. **Generation** produces a fresh starting layout (with **Randomize seed** enabled by default). **Rock texture** adjusts variation, scale and veins. Check **Environment → Player light** in Playtest because Studio uses independent editor illumination.
4. Place the **start** spawn over a floor with headroom. Test the approach in both directions. A vertical shaft needs a route up, such as stairs or a ramp. Save and export the author copy.
5. In the originating world add a transfer point. Choose the destination or enter its location ID and spawn name. Give the other side a return point. In play, approach and use **Travel**. A door needs no Lua script. The authority checks range, sight and admission.

### Deploy an authored Dimension

Copy the full author file into the server's `worlds` directory. Add a `spaces` array alongside the hosting node's `zones` in `realm.json`. Use the exact ID shown in Studio, unique across the realm.

```json
"spaces": [
  { "id": "guildhall", "file": "amberwind/spaces/hall.inkforge" }
]
```

Restart the gateway after changing deployment. From Studio's Remote dialog choose the authored world, put it in maintenance, edit, save and bring it online. Normal world permissions and server script approvals apply. Save publishes a gateway document revision. Bringing it online validates and activates the saved content. Keep author files and the server data directory private.

## Enable player spaces

1. Build with `bun run build:all`. Existing installs keep their configuration. Copy the top-level `pocketDimensions` block and the west node's `pocketHost` setting from [the example](../Server/example/realm.json) into the corresponding parts of `Server/build/realm.json`. A fresh example installation already includes both.
2. Register a player, then stop the gateway. In `Server/build`, save this as `cottage.json`, substituting the account name.

```json
{ "op": "rule", "account": "alice", "key": "space.create.cottage", "value": true }
```

3. From that directory run the following in PowerShell.

```powershell
.\gateway.exe access apply .\cottage.json
.\gateway.exe
```

4. Connect to the realm. Open **Esc → Online → Dimensions**, select **Personal Cottage**, name it and create it. Visit from gameplay. The return exit leads to the realm start. In Studio use **Dimensions → Open Remote Dimensions** for authoring. Put the pocket into maintenance, edit, save with Ctrl+S and bring it online. Restore a floor under the start spawn if saving reports missing support.
5. Use **Access** to grant other accounts visit, edit, publish or manage rights. Check with a second account. Removing creation permission stops new allocations and leaves existing ownership intact.

### Template policy

The gateway supplies the eligible templates and visible instances. Each template key selects a preset (`interior`, `exterior` or `dungeon`), extent (16–512), creation permission and ownership limit per owner. A curated `source` relative to `worlds` can supply the initial file. The preset must match and the source must satisfy pocket restrictions. Each creation makes a separate copy.

- To enable group ownership add `"collectives": { "wardens": "Silver Wardens" }` under `pocketDimensions` and set `"collective": true` on a template. Grant the creator both its creation permission and `collective.wardens.manage`. Members of the `wardens` role can visit. Management follows the current permission holder.
- Set `limits.entities`, `limits.scale`, `limits.maxAssetBytes` and `limits.sections` to bound content. Vertical bounds default to −64 through 128. Dungeon sections default to a budget of 48. `allowGeometry` enables dungeon editing and defaults on for dungeons. `allowTerrain` enables exterior brush strokes.
- The server checks edits and rechecks content on load. Pockets allow scene placement, camera and lighting changes within policy. They exclude code, changes to embedded assets and libraries, AI, RPG definitions and custom transfer logic. Keep `limits.scripts` at zero.
- Removing a template hides its instances while retaining their records. Tightening limits can prevent a saved world from mounting. Back up first, then restore compatible limits or recover a compatible document.

### Reuse a model or prefab

In the scoped Studio session, open **Catalog**. Search for a compatible model or prefab, select its tile and click in the viewport to place it. To apply a material, select a solid first and choose the material from the catalog. Select an instance to change its revision explicitly or edit supported overrides. Save and bring the space online. A later resource publication leaves existing pins intact.

For a creator who needs to publish passive assets, grant `content.passive.create` and `content.passive.publish` separately from space permissions. Use the gateway import or prefab form, review dependencies and publish. Use sharing controls to grant reuse. A visitor can render a restricted placement during admission. Editing the room alone gives no right to duplicate the source.

Uploads reserve pending bytes and committed revisions consume the owner's logical quota. Placement consumes document and scene capacity. Use optional `limits.maxDocumentBytes` and `limits.prefabInstances` for tighter budgets. Expanded nodes still count toward `limits.entities`.

### Hosting and recovery

A managed or independently registered node with `"pocketHost": { "capacity": 8, "idleSeconds": 90 }` can host eight mounted pockets. A dedicated node can use `"zones": []`. No per-instance deployment entries are required.

The gateway checks access and reserves capacity before moving a player. Concurrent admissions share the allocation. The gateway assigns one host and rejects checkpoints from obsolete assignments. Idle unloading waits for residents, reservations, editors, queued author operations and unsaved edits to clear. If all hosts are occupied, leave the current location running and retry after capacity frees up.

Save Studio edits, drain hosts and shut down cleanly so gameplay checkpoints reach the gateway. Back up the gateway data directory (including the realm database, environment documents and content blobs), configuration and template sources together. Retain node data for local recovery. Unsaved edits stay in memory.

On upgrade, keep the old registry and `data/pocket-dimensions/<id>/` directories in place. Startup imports registered spaces with available templates. The first state checkout reads the old `properties.sqlite` if there is no gateway snapshot. The original files remain intact. Repeated startup skips an already imported pocket, so editing its old file will not update it. Verify placement, access and saved state through Studio and Player before retiring any backup.

## World format and movement

The existing .inkforge container stores an optional `dimension` preset. A grid with `empty: true` retains horizontal bounds without heightfield samples. Structural entities store `solid` boxes or a `dungeon` section graph and finish settings. The engine rebuilds passage surfaces from that graph for rendering and collision. Keep the authored graph when moving files between installations.

Movement samples support below the feet, tests clearance and resolves obstacles in substeps. The same geometry supports client prediction, server movement, local NPC detours, sight and picking. NPCs have bounded local search. There is no global navigation mesh, player-to-player rigid-body simulation or guarantee that arbitrary edits produce a connected walkable route.
