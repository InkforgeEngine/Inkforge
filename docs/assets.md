# Models and atlas materials

Choose **Library → Import materials + images**. In one file selection, include the YAML definitions and their referenced images. Use a staging folder if they normally live in different directories. Texture names resolve case-insensitively by basename. Use distinct filenames across a zone. Importing an existing material ID replaces it in place so painted indices remain stable.

## Paint an atlas tile

```yaml
id: granite
name: Rough granite
textures:
  all: Textures/Atlas/LunarRay/earth.png#0,1@2x2
```

The part after # gives zero-based column and row from the top left. The part after @ gives columns × rows. Each reference has its own grid. An image with no suffix uses its entire area. Select the new surface in **Terrain → Paint**.

```yaml
id: iron
name: Iron vein
overlay:
  all: Textures/Atlas/LunarRay/ore.png#0,1@2x3
```

An overlay definition imports its texture as a standalone surface. Multi-layer ore compositing is outside this format. To give a model different faces, use `top`, `bottom` and `sides` under `textures`, with `all` as the fallback.

## Switch a model between two states

```yaml
id: button
name: Momentary button
visual:
  texture: Textures/Atlas/LunarRay/logic-buttons.png
  emissiveTexture: Textures/Atlas/LunarRay/logic-buttons_EM.png
  atlasCols: 2
  atlasRows: 4
  tile: [0, 3]
  activeTile: [1, 3]
```

Use `button` as a Yam brush and call `self.entity:Set("active", true)` on its owner. The normal and emissive maps use the same rectangle. Matching `_NRM`, `_EM` and `_HEIGHT` siblings are picked up if you include them. Explicit `normalTexture`, `emissiveTexture` and `heightTexture` override the naming convention.

For view-dependent relief, supply a grayscale height map and set `parallax: 0.025` alongside `heightTexture`. The single-offset shader shifts colour, normal and emission sampling. Ground collision, silhouettes and height queries stay unchanged. This is a lightweight approximation.

Use [the named-region example](atlas-example.yaml) for arbitrary grids, padding and pixel rectangles. A rectangle contains x, y, width and height in pixels. Padding insets each edge. The renderer copies each region into a separate repeating texture before generating mipmaps. A material can also declare `variants` as a list of additional texture references selected deterministically per terrain cell.

## Bring in a Yam model

Choose **Library → Import Yam model** and select a YAML export. The local SDK handles validation, per-layer resolution, corner deformation, group ownership and pose sampling. The renderer centres the XZ footprint and leaves the base at Y zero. Edit **Clip** to select an animation by name. An empty clip plays the first one. The rest of the entity transform remains independent.

```yaml
gridsize: [1, 1]
brushes:
  1: button
Layers:
  button:
    content: "1"
```

Brush IDs resolve to matching material names. A compound brush first tries the full name, then its cover on the top and sides, and its base below. An unresolved brush uses the first surface. Material and model imports leave embedded gameplay code inert. Attach an Inkforge script explicitly in the inspector.

The adapter triangulates quads and includes interior faces. Use moderate model sizes. Geometry and textures are shared. Repeated static single-mesh entities use GPU instancing while retaining separate IDs for picking.
