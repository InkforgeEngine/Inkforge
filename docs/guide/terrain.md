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

Open **F2 → Terrain → Paint** and switch between **Base | Resource | Cover | Effect**:

- Overlay layers include a **Clear** brush to remove veins, grass or effects without touching the base stone.
- Compatibility rules are enforced automatically:
  - Resources require a base with `canContainResource` enabled and matching `allowedBlocks` (when listed).
  - Covers require a base with `canHostCover` enabled.
  - Painting a base to an incompatible material clears any invalid overlay atomically in the same undo step.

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
