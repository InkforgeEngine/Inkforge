# Remote authoring & maintenance

Edit live server-hosted worlds directly inside **Inkforge Studio** — using the exact same terrain, scene, prefab, RPG, Lua and dungeon tools you use offline.

## The maintenance lifecycle

Each world manages its operational state independently (other zones on the same server keep running normally) and persists its state across restarts:

| State | Gameplay players | Authorized Studio editors |
| --- | --- | --- |
| **`online`** | Can join and play normally | Blocked from editing until maintenance starts |
| **`closing`** | Receives server-managed countdown announcements (`300, 180, 120, 60, 30, 15, 10, 5..1 s`) | Can cancel or enter maintenance immediately |
| **`maintenance`** | Admission blocked (even for admins); active players are saved and disconnected | Full authoring, saving and validation access |

## Step-by-step workflow

1. Grant an account access (for example `gateway.exe access add alice admin`, or narrower `world.<zoneId>.*` permissions).
2. In Studio, press <kbd>F2</kbd> while connected or open **Esc → Online → Zones** (you can also pick **Manage zones without joining** on the sign-in screen).
3. Select the target zone and choose **Take offline** (immediate) or **Schedule** (notice countdown).
4. Once in **maintenance**, click **Open in Studio**. The header pill shows the realm, revision (`rN`), state, collaborator count and sync status.
5. Edit terrain, entities, prefabs, scripts, RPG definitions or dungeons — changes sync incrementally as deltas.
6. Press <kbd>Ctrl</kbd>+<kbd>S</kbd> (**Save**) to persist changes on the server without ending maintenance.
7. Choose **Worlds → Bring online** to validate resources, reload the runtime (preserving surviving entity persistence) and resume normal gameplay admission. If validation fails, the world stays in maintenance and reports actionable diagnostics.

In maintenance, an editor with `world.<id>.edit` can **Discard** the shared unsaved draft back to the last saved document, or **Revert** it to the published document. Both operations replace the document for every connected editor and require the current revision; a stale reset is rejected and the editor reloads the latest draft.

## World-scoped permissions

| Permission | What it allows |
| --- | --- |
| `world.list` | See worlds in the Remote Worlds browser |
| `world.<id>.read` | Open world content in Studio |
| `world.<id>.maintenance` | Schedule, cancel or enter maintenance |
| `world.<id>.edit` | Edit entities, hierarchy, terrain, prefabs and fields |
| `world.<id>.resources` | Upload models, textures and blobs |
| `world.<id>.scripts` | Edit client/restricted Lua scripts |
| `world.<id>.scripts.server` | Author trusted `audience: server` Lua scripts |
| `world.<id>.save` | Persist changes without ending maintenance |
| `world.<id>.publish` | Validate and bring a saved world back online |

Default `admin` includes `world.*`. Editing shared RPG definitions requires `edit`, `scripts` and `scripts.server` on the world.

The Remote Worlds dialog and the in-editor Zone panel explain when the signed-in account is read-only or is missing save, publish or maintenance permission. Lost authoring connections and revocations remain visible in the header (`sync error`) and the Zone panel instead of disappearing with the transient toast.

## Editing shared libraries on a live realm

Authorized Studio users (`world.scripts.server`) can create, inspect and update shared **`GameLibrary`** packs across zones using the **Shared** button in Studio's header (or the scope bar inside **Materials**, **Lua**, and **RPG**):

- `GET /libraries` lists available libraries along with `affectedZones`.
- `GET /libraries/:id` loads the library source.
- `PUT /libraries/:id` validates and saves changes (accepting namespaced `namespace:path` IDs and automatically creating a loose pack folder containing `pack.yaml` and `library.json` under `assets/` if the library is new). When affected zones are currently `online`, the response returns a warning noting that running zones keep their active snapshot until reloaded.

## Player-owned spaces in `realm.json`

Add an optional `space` block to any zone to reuse the exact same maintenance, editing, saving and publishing workflow with bounded quotas and owner/collaborator access:

```json
{
  "id": "parcel_alice",
  "file": "parcel_alice.inkforge",
  "space": {
    "owner": "alice",
    "collaborators": ["bob"],
    "bounds": { "min": { "x": 0, "y": -20, "z": 0 }, "max": { "x": 64, "y": 64, "z": 64 } },
    "limits": { "entities": 500, "scripts": 20, "scale": 4, "maxAssetBytes": 2097152 },
    "allowTerrain": false,
    "allowScripts": true
  }
}
```

Space ownership never grants `scripts.server` — player-authored scripts are always forced to `audience: client` and `profile: restricted`.
