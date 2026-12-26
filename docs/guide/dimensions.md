# Dimensions & pocket spaces

Use an **authored Dimension** for permanent locations like a guildhall, cavern or island. Use a **Pocket Dimension** when each player or group needs their own private copy with independent ownership, access control and persistence.

## Create a Dimension in Studio

1. Open **F2 → Dimensions**, enter a name, pick a preset (**Exterior**, **Interior** or **Dungeon**) and click **New dimension**.
2. **Exterior** starts with an editable heightfield.
3. **Interior** starts with a removable foundation. Place structural prefabs from **Project → Prefabs → Structure**. Add a **Walkable box** component to pieces that need floor/wall collision (enable **Collision only** to hide helper boxes).
4. **Dungeon** uses an editable graph of spatial sections and connecting tunnels.
5. Place a **start** spawn over solid ground with headroom and save the file.
6. In the originating world, add a **Transfer** entity pointing to your new location's ID and spawn name, plus a return transfer inside the Dimension. No Lua script is required for doors and portals.

## Section-based dungeon editing

In a Dungeon Dimension, sections (chambers) and tunnels are the live editable geometry — everything regenerates collision and meshes immediately as you edit:

| Tool | What it does |
| --- | --- |
| **Select / Move / Resize / Rotate** | Manipulate any section in 3D with the gizmo. Connected tunnels follow, slope across elevations and curve around blocking rooms |
| **Add section** | Spawn a new connected room from the currently selected section using configurable width, length, height and tunnel size |
| **Draw Tunnel** | Click/drag between two existing sections to add loops, shortcuts or multi-elevation passages |
| **Cut Tunnel** | Remove a single tunnel while keeping both connected sections intact and sealing their openings |
| **Interior \| Skinned** | Toggle between inward-facing cutaway view (near walls disappear naturally as you orbit) and outward-facing solid rock shell |

Expand **Generation** to produce a new starting layout (with **Randomize seed** enabled by default). Use **Rock texture** to tune surface scale, variation and veins. Always verify **Environment → Player light** in Playtest, since Studio uses independent editor illumination.

## Deploy an authored Dimension

Copy the author `.inkforge` file into `Server/build/worlds/` and add a `spaces` entry alongside the node's `zones` in `realm.json`:

```json
"spaces": [
  { "id": "guildhall", "file": "amberwind/spaces/hall.inkforge" }
]
```

Restart the gateway. Authored Dimensions use the same remote authoring, maintenance and permission model as normal zones.

## Enable player-owned Pocket Dimensions

1. Add a top-level `pocketDimensions` policy block to `realm.json` and add `"pocketHost"` on at least one managed or independently registered node:

```json
"pocketHost": {
  "capacity": 8,
  "idleSeconds": 90
}
```

A dedicated pocket host node can use `"zones": []`.

2. Grant a player creation permission (for example with `cottage.json` applied via `gateway.exe access apply cottage.json`):

```json
{
  "op": "rule",
  "account": "alice",
  "key": "space.create.cottage",
  "value": true
}
```

3. Inside the game, open **Esc → Online → Dimensions**, choose a template, name the space and create it.
4. Use **Access** on any owned pocket to grant other players visit, edit, publish or manage rights.
5. In **Studio**, open **Dimensions → Open Remote Dimensions**, put the pocket into maintenance, edit, save (<kbd>Ctrl</kbd>+<kbd>S</kbd>) and bring it back online.

### Group / collective spaces

To let guilds or teams share ownership:

- Add `"collectives": { "wardens": "Silver Wardens" }` under `pocketDimensions`.
- Set `"collective": true` on the template.
- Grant the creator both the creation permission and `collective.wardens.manage`. Members of the `wardens` role can visit automatically.

### Safety limits & policy

Templates control `preset` (`interior`, `exterior` or `dungeon`), `extent` (`16`–`512`), ownership limits and budgets such as `limits.entities`, `limits.scale`, `limits.maxAssetBytes` and `limits.sections` (default `48` for dungeons).

- `allowGeometry` enables dungeon section editing (on by default for dungeons).
- `allowTerrain` enables exterior terrain brush strokes.
- Pocket dimensions never permit uploaded server code, custom AI/RPG catalogs or unrestricted transfer logic — `limits.scripts` stays at `0`.

### Reuse a model or prefab

In the scoped Studio session, open **Catalog**. Search for a compatible model or prefab, select its tile and click in the viewport to place it. To apply a material, select a solid first and choose the material from the catalog. Select an instance to change its revision explicitly or edit supported overrides. Save and bring the space online. A later resource publication leaves existing pins intact.

For a creator who needs to publish passive assets, grant `content.passive.create` and `content.passive.publish` separately from space permissions. Use the gateway import or prefab form, review dependencies and publish. Use sharing controls to grant reuse. A visitor can render a restricted placement during admission. Editing the room alone gives no right to duplicate the source.

Uploads reserve pending bytes and committed revisions consume the owner's logical quota. Placement consumes document and scene capacity. Use optional `limits.maxDocumentBytes` and `limits.prefabInstances` for tighter budgets. Expanded nodes still count toward `limits.entities`.

## Backup & recovery

Save Studio edits, drain hosts and shut down cleanly so gameplay checkpoints reach the gateway. Back up the gateway data directory (including the realm database, environment documents and content blobs), configuration and template sources together. Retain node data for local recovery. Unsaved edits stay in memory.

On upgrade, keep the old registry and `data/pocket-dimensions/<id>/` directories in place. Startup imports registered spaces with available templates. The first state checkout reads the old `properties.sqlite` if there is no gateway snapshot. The original files remain intact. Repeated startup skips an already imported pocket, so editing its old file will not update it. Verify placement, access and saved state through Studio and Player before retiring any backup.
