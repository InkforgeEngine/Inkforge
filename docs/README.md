# Author a world

## From blank terrain to a playable zone

1. Launch Studio or the Vite development server and press **F2**. **Zone** holds terrain dimensions, generation settings, lighting, fog, water, camera settings and destinations.
2. Set width and depth to 128 cells and cell size to 1. Pick a seed. Expand **Noise & materials** to change octaves, amplitude, scale, warp, terracing, water and material thresholds. Choose **New zone** and give it a name. It starts with fresh terrain and no placed entities. Assets, prefabs, scripts and materials are copied from the current zone.
3. In **Terrain**, drag to raise or lower the ground. Flatten targets an elevation. Terrace uses a height interval. Smooth samples the surrounding vertices. Paint chooses a discrete surface and dithers the edges. Try a stroke across the centre where the four default chunks meet. Undo and redo each work on an entire stroke.
4. Open **Library** and choose a model such as the bundled Yam waypost. Click the terrain to place it. **R** rotates the preview. Adjust scale or enable grid snapping. Choose **End placement** when done.
5. In **Scene**, select the object, set a name, add components and attach a script. The move and rotate handles operate in world space. Numeric fields use local coordinates, degrees and uniform scale. Reparenting preserves world transforms. Use **F** to focus the selection.
6. Choose **Create prefab** and give it a name. The library now includes its child hierarchy, scripts and signal connections. Place two instances. Change an exposed property on just one. [Try a Lua behaviour](lua.md).
7. **Save** writes the authored zone. Open **Zone → Saved zones** to reopen it. Use **Back up author file** for a private portable copy. **Export client file** strips server-only scripts. See [resource publishing](resources.md) for details. Playtest runs a separate copy and **Esc** restores your editor view.

Changing generator controls only prepares the next operation. **Regenerate** asks before replacing the heightfield. It leaves entity transforms in place. Use **Snap to ground** to reseat root objects when needed. Change water in **Environment** to move it independently of the terrain.

| Input | Runtime or playtest | Editor |
| --- | --- | --- |
| Left click or hold | Walk toward ground or click a scripted object | Select, place or paint |
| Right drag, wheel | Orbit, zoom | Orbit, zoom |
| WASD | Camera-relative movement | Pan |
| Middle drag or Shift + drag | | Pan |
| E | Interact with nearest scripted entity within seven units | |
| F2 | Enter editor with access | Return to runtime |
| Esc | Stop playtest | Cancel placement or brush |
| Ctrl + S | | Save zone including Lua drafts |
| Ctrl + Z, Ctrl + Y | | Undo, redo outside text editors |
| Backquote | Toggle console in playtest | Toggle console |

## Storage and publishing

Studio saves each zone in `%USERPROFILE%\InkforgeEngine\Zones` by default (configurable via `paths.zones` in `settings.yaml` — see [client configuration](configuration.md)). Browser saves are in IndexedDB for the current origin. The two stores are independent. A saved zone has a stable ID displayed below **Zone**. Open an exported file to move between hosts.

To make an exported zone the starting area, put its client file under `public/` and edit `public/project.yaml`. Replace the example ID with the ID shown in the editor.

```yaml
version: 1
start: amberwind
zones:
  amberwind: /starter.inkforge
  5ae6a247-f4a8-4e90-a927-05a7670f7dbe: /ridge.inkforge
```

In **Scene**, click an entity to select it. Double-click its row or press **F** to frame it and its children. Click a named spawn or transfer in the hierarchy to center its marker. Teal pins mark spawns and gold arrows mark transfers. These labels appear only in the editor.

For travel, create a spawn at a selection in the destination zone and save it. Open the source, select the departure location, choose **Zone → Spawns & transitions**, select the destination, set the spawn and add a transition called `ridge`. Without a selection, the editor places markers at the view center. You can place or move a departure marker later in the same panel. Older same-zone links initially show the arrival location. Older cross-zone links need a marker placed in the source zone.

Markers are visual guides. Call `World.Transition("ridge")` from a local Lua callback or `Net.Travel(sender, "ridge")` from an approved server behaviour to start travel. Include both files in the local manifest or configure both [hosted zones](../Server/README.md). Local runtime starts with the bundled starting file. The editor can resolve other saved zones locally when testing.

## Work in source control

```powershell
bun run zone unpack public/starter.inkforge work/vale
bun run zone pack work/vale backups/vale-v2.author.inkforge
bun run zone publish work/vale public/vale-v2.inkforge
```

Use a new output directory or filename. The unpacker separates zone definitions, models, Lua sources, property defaults, image files, surface definitions and binary terrain. In the folder, `materials.yaml` holds the resolved surface array with stable indices. Keep its order unless you remap `materials.u16`. Terrain uses row-major little-endian float32 vertex elevations and uint16 cell indices. Height count is (width + 1) × (depth + 1). Packing validates dimensions, model YAML and the resulting scene before writing.

The portable container starts with INKF, a little-endian uint32 header length and a UTF-8 JSON header. Version 1 stores both raw terrain channels after the header. Prefab placements serialize differences against their template. Runtime state, camera orbit, undo history and render caches stay out of the file.
