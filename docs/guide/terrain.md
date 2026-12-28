# Terrain & materials

Inkforge terrain stores an editable heightfield alongside **four independent material layers** per cell, matching the YamAssetStudio / LunarRay material model.

## Composite material layers

Instead of treating a transparent ore texture as a standalone block, Inkforge composites layers in order over an opaque substrate:

`base → resource → cover → effect`

| Layer | Role | Examples |
| --- | --- | --- |
| **Base** | Solid terrain or voxel substrate (`textures:`) | `stone`, `dirt`, `sand`, `water`, `lava` |
| **Resource** | Transparent ore vein or harvestable overlay (`overlay:` + `allowedBlocks`) | `iron`, `copper`, `gold`, `branches` |
| **Cover** | Surface foliage or ground cover (`overlay:` + `feather` / `biomeBlend` / `foliage`) | `grass`, `snow` |
| **Effect** | Surface tint, moisture or damage overlay (`darkenFactor` / `spriteFrame`) | `wet`, `crack` |

Because an opaque base always seeds the canvas, transparent pixels in an ore or grass overlay naturally reveal the stone or dirt underneath — never a black background.

## Painting layers in Studio

Open **F2 → Terrain → Paint** and switch between **Palette | Base | Resource | Cover | Effect**:

- **Palette** paints a registered plain or composite material — stamping its base, resource, cover and effect layers together in a single undoable stroke.
- Overlay layers include a **Clear** brush to remove veins, grass or effects without touching the base stone.
- Compatibility rules are enforced automatically:
  - Resources require a base that allows them (`canContainResource` is not `false`, and matching `allowedBlocks` when listed).
  - Covers require a base that allows them (`canHostCover` is not `false`, and matching `allowedBlocks` when listed).
  - Painting a base to an incompatible material clears any invalid overlay atomically in the same undo step.

## Materials & Palette workspace

Open **F2 → Materials** to define reusable **Plain** and **Composite** materials used across terrain, Walkable Boxes and YamAssetStudio models.

### Palette tab (registered materials)

- Click **+ Plain Material**, **+ Composite Material**, or **Register Base Surfaces** to populate the palette.
- Every material slot (**Base surface**, **Resource overlay**, **Cover overlay**, **Effect overlay**, **Active surface override**) is a clickable **Layer Slot Card** showing a live thumbnail and compatibility hints.
- Clicking a slot opens the picker modal where you can choose an existing surface or switch to **From Texture / Atlas** to upload an image, slice an atlas cell, attach PBR maps and click **Create & Assign** in one step.
- Set **Active surface override** or **Active tint override** (or pick an `activeTile` on the atlas) for two-state models like switches and signals.
- Use **Scope** (`This Zone (Local)` or an attached shared library) to author materials shared across zones, or click **Copy to Shared** on a local material to copy it along with its referenced surfaces and textures.
- Click **Edit Surface Maps…** in the Live Preview pane to jump directly to that base surface's per-face regions and PBR channel maps.

### Visual atlas slicer & PBR channel maps

Both the slot picker modal and the **Surfaces** tab embed an interactive **Atlas Slicer**:

- Switch between **Standalone (1×1)** and **Atlas Grid** (`2×2`, `2×3`, `2×4`, `3×2`, `4×4`, `8×8`, `16×16`), or use pixel presets (`16px`, `32px`, `64px`, `128px`) or custom `C`/`R` counts.
- Click cells directly to assign **Tile** (amber highlight) and **Active Tile** (teal highlight).
- Directly beneath the slicer, **PBR Channel Maps** lets you inspect, auto-detect, override, or upload **Normal (`_nrm`)**, **Emissive (`_em`)**, and **Height (`_height`)** maps plus adjust **Parallax relief** (`-0.1` to `0.1`, typical `0.025`). Atlas grid, tile and `activeTile` coordinates apply identically across all channels.

### Textures tab

Open **Textures** to browse every image loaded in the current scope (including bundled textures like `field.svg`), inspect it with the atlas slicer, click chips to jump to surfaces referencing it, delete unused textures, or pick any cell and click **Create Material** directly.

## `palette.yaml` export & import (YamAssetStudio)

Click **Export palette.yaml** inside **Materials → Palette** (with optional **Include bases** toggle) to export a self-contained YAML file that YamAssetStudio loads directly to preview your exact composite and active/inactive materials:

```yaml
version: 1
zone: Amberwind Vale
materials:
  bark:
    name: Bark
    kind: composite
    roughness: 0.9
    opacity: opaque
    hasActiveVariant: false
    inactive:
      image: data:image/png;base64,...
      faces: # omitted when top, sides, and bottom are identical
        top: data:image/png;base64,...
        sides: data:image/png;base64,...
        bottom: data:image/png;base64,...
    active:
      image: data:image/png;base64,...
    definition: # additive Inkforge metadata (ignored by YamAssetStudio)
      base: bark_surf
      cover: moss_overlay
surfaces: # additive authoring metadata using canonical content paths
  - id: bark_surf
    name: Bark Surface
    role: base
    faces:
      all:
        texture: content://textures/bark.png
        atlasCols: 2
        atlasRows: 2
        tile: [0, 0]
```

Exported surface metadata always uses canonical content paths (`content://textures/...`, `engine://...`, `<namespace>://...`) instead of raw filesystem paths.

To reuse a palette in another zone, click **Import palette.yaml** (you can select the `.yaml` file together with its texture images in one picker). Inkforge merges `surfaces` in-place by ID so terrain indices stay intact, restores all composite layers, tints, active variants, atlas coordinates and PBR maps, and warns if any referenced content-path textures are still missing. Older minimal `palette.yaml` files without `definition`/`surfaces` also import cleanly using the embedded PNG images.

## Terrain blending

Blending between adjacent cells is separate from composite layering. Neighbouring materials that allow blending feather smoothly across shared corners using subtle noise variation. Exposed resource veins disable feathering so ore edges stay crisp and readable.

## Defining materials in YAML

Choose **Library → Import materials + images** and select your YAML definitions together with the referenced PNG/JPEG/WebP files in one picker. Texture references resolve case-insensitively by filename.

### Atlas tile reference

```yaml
id: granite
name: Rough granite
textures:
  all: Textures/Atlas/earth.png#0,1@2x2
```

- `#col,row` is the zero-based cell from the top left.
- `@colsxrows` is the grid layout for that image.
- Omitting the suffix uses the full image.
- Use `top`, `bottom` and `sides` under `textures` (with `all` as fallback) for face-specific art.

### Transparent ore overlay

```yaml
id: iron
name: Iron vein
role: resource
allowedBlocks: [stone, granite]
overlay:
  all: Textures/Atlas/ore.png#0,1@2x3
```

You can also omit `role:` — Inkforge infers it automatically from YAML fields (`darkenFactor`/`spriteFrame` → `effect`; `allowedBlocks`/`dropItem`/`minYield`/`maxYield` → `resource`; `overlay` with `foliage`/`feather`/`biomeBlend`/`blend` → `cover`; remaining `overlay` → `resource`; everything else → `base`).

### Relief maps, emission & state switching

Supply sibling `_NRM`, `_EM` and `_HEIGHT` images (or set `normalTexture`, `emissiveTexture`, `heightTexture` explicitly) to add shading depth and glow. Set `parallax: 0.025` with a grayscale height map for subtle view-dependent relief.

For two-state Yam models (like switches or signals):

```yaml
id: button
name: Momentary button
visual:
  texture: Textures/Atlas/logic-buttons.png
  emissiveTexture: Textures/Atlas/logic-buttons_EM.png
  atlasCols: 2
  atlasRows: 4
  tile: [0, 3]
  activeTile: [1, 3]
```

Call `self.entity:Set("active", true)` from Lua to swap to `activeTile`.

### Variants & custom rectangles

Add `variants` as a list of extra texture references to break up repetition deterministically across cells. For irregular atlases with padding, supply pixel rectangles (`x`, `y`, `width`, `height`, optional `padding`) instead of `#col,row@colsxrows`.
