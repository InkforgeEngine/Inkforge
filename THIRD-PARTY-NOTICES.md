# Third-party notices

## LunarRay character and animation reference assets

The files under `public/content/models/characters/SuperheroBase/`,
`public/content/models/characters/Clothing/` and
`public/content/animations/characters/` are copied unmodified from LunarRay:

- Project: LunarRay (`https://github.com/Therosin/LunarRay`)
- Asset introduction revision: `fca9a81867d8459d27c0d65c444e325bb0e0f3f7`
  (`Add unified animation timeline DSL, skeletal blending, and CC0
  character/object assets (#30)`)
- Source locations:
  - `package/Assets/Characters/Models/SuperheroBase/`
  - `package/Assets/Clothing/Modular Parts/` (renamed to `Modular_Parts` for resource path rules)
  - `package/Assets/Clothing/Outfits/`
  - `package/Assets/Animations/Characters/UAL1_Standard.glb`
  - `package/Assets/Animations/Characters/UAL2_Standard.glb`
- License: **CC0 1.0 Universal** for all bundled character, animation,
  clothing and object assets added under `package/Assets/`, as explicitly
  stated in the asset-introduction commit messages (`fca9a81`, `39b7381` and
  `7446e8a`). No standalone license file was present in the asset
  subdirectories; this notice records the upstream provenance and license
  declaration for Inkforge's copies.

The LunarRay repository itself is GPL-3.0; the CC0 asset dedication above is
specific to the asset directories and does not apply to LunarRay source code.

Inkforge's own copied TypeScript YamAssetStudio SDK remains covered by its
existing notice in `src/vendor/yam/LICENSE`.
