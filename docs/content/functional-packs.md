# Functional Content Packs & Reusable Behavior Architecture

This document records the data-driven asset inventory, pack ownership and restriction model, reusable behavior contracts, and engine limitations guiding functional content authoring across **Fantasy Props**, **Medieval Village**, **Co-op Salvage**, and bundled **engine character/animation** resources.

---

## 1. Asset Classification & Functional Coverage Inventory

All counts and properties below come from inspecting the prepared `pack.yaml`, `library.yaml`, `.prefab.yaml`, and glTF/GLB JSON metadata directly (not inferred from filenames).

### Source packs & engine content

| Source | Pack ID | License / Export | Models | Animations (native) | Multi-part / Sockets |
|---|---|---|---:|---:|---|
| `content/packs/fantasy-props` | `fantasyprops:shared` | CC0 1.0 · **Exportable** | 94 (94 bin, 13 tex) | **1** (`Chest_Wood.gltf`, 4 clips) | `Chest_Wood.gltf` has 6 nodes / 3 joints; 93 others are single-node static |
| `content/packs/medieval-village` | `medievalvillage:shared` | CC0 1.0 · **Exportable** | 176 (176 bin, 22 tex) | **0** | 8 `Door_*` leaves have left-hinge pivot at local `(0, y, 0)`; 4 shutter closed/open pairs |
| `content/packs/coop-salvage` | `salvage:shared` | Restricted · **`export` blocked** | 96 (96 bin, 13 tex) | **0** | 47 `Socket_Grab_1H`, 43 `Socket_Grab_2H_L/R`, 6 debris (0 sockets); 20 × 3-state condition families |
| `public/content.index.json` | `engine:content` | Bundled | 42 (40 skinned, 2 anim-only) | **2 banks** (86 clips total) | Shared 65-joint humanoid skeleton (`UAL1_Standard.glb` 43 + `UAL2_Standard.glb` 43) |

### Functional families across packs

| Family | Fantasy Props (94) | Medieval Village (176) | Co-op Salvage (96) | Engine Content (42) |
|---|---|---|---|---|
| **Structural & modular** | 0 | 153 structure + 14 arch/fence (`2×2 m` grid, `3.0 m` story, `1.12×2.32 m` door openings) | 0 | — |
| **Furniture & dressing** | ~34 (beds, tables, benches, shelves, banners, tableware) | 13 (vines `MASK`, bricks, curbs) | 0 | — |
| **Containers & storage** | 19 (`Chest_Wood` animated + 18 static: barrels, farm crate empty/apple/carrot, cabinets, bags) | 1 (`Prop_Crate`, static) | 3 (single-mesh portable cases: safebox, toolbox, jewel casket) | — |
| **Doors, gates & movable** | 0 | 8 `Door_*` (hinge-pivoted at origin) + 4 `DoorFrame_*` + 8 shutter pairs + `Prop_Wagon` | 0 | — |
| **Pickups & valuables** | 30 (keys, coins, scrolls, books, potions, carrot, weapons/tools, vases) | 0 | 30 standalone + 60 condition-variant loot items (all `≤ 0.504 m`) | — |
| **Destructible / damageable** | `Vase_2` / `Vase_4` → `Vase_Rubble_Medium` pair; crate/barrel fill swaps | 0 damaged/broken variants | **20 families × 3 states** (`Intact` / `Cracked` / `Broken` = 60 models) + 6 debris shards | — |
| **Crafting & workstations** | 7 (`anvil`, `anvil_log`, `whetstone`, `workbench`, `workbench_drawers`, `cauldron`, `book_stand`) | 0 | 0 | — |
| **Lighting & machinery** | 8 static fixtures (no emissives: `torch_metal`, `lantern_wall`, `chandelier`, 5 candles) + `stall_cart_empty`, `whetstone` | `Prop_Wagon` (static) | 5 emissive retro instruments + 8 industrial/power components | — |
| **Characters & animations** | — | — | — | 2 full bodies, 8 hair/brows, 4 outfits, 26 modular parts, 2 UAL banks (86 clips) |

---

## 2. Pack Ownership & Dependency Architecture

Packs are separated by **responsibility and export policy** so original vendor sources stay untouched and restricted assets never contaminate exportable packs:

```text
engine:foundation@1 + engine:content (40 characters + 2 UAL banks)
  ├── fantasyprops:shared          (CC0, exportable — raw models/bins/textures/placement prefabs)
  ├── medievalvillage:shared       (CC0, exportable — raw models/bins/textures/placement prefabs)
  ├── salvage:shared               (RESTRICTED: [export] — raw models/bins/textures/placement prefabs)
  └── behaviors:shared             (CC0, exportable — reusable Lua behavior scripts only)
        ├── fantasyfunc:shared     (CC0, exportable — refs fantasyprops + behaviors)
        ├── medievalfunc:shared    (CC0, exportable — refs medievalvillage + behaviors)
        └── salvagefunc:shared     (INHERITS [export] from salvage:shared — refs salvage + behaviors)
              └── contentdemo      (demonstration zone referencing all libraries by ID, zero embedded bytes)
```

### Export restriction & provenance guarantees
- `salvage:shared` declares pack-level `restrictions: [export]` with provenance `{ restriction: 'export', authority: 'pack', source: 'salvage:shared' }`.
- `salvagefunc:shared` references `salvage:models/*` by exact dependency pin; `evaluateExportPolicySync` and `ContentRepository.effectivePolicyForDescriptor` automatically propagate `export` restrictions across the closure (`allowed: false`, `inherited: true`).
- **Blocked:** portable pack export (`writePack` / `exportPortableResourcePack`) and raw asset duplication of restricted sources.
- **Permitted:** gateway publication, in-engine runtime delivery, and reference-only `.inkforge` zone export (no restricted bytes embedded).
- **Source-locked projections/duplicates:** gateway `.client` projections and composite duplicates materialize inherited restrictions with `authority: 'source'` so creators cannot strip them on future revisions.

---

## 3. Reusable Behavior Contracts (`behaviors:shared`)

Every script in `content/packs/inkforge-behaviors/library.yaml` declares flat scalar `defaults` (`string | number | boolean`) so Studio's Inspector exposes all configuration fields directly. All authoritative runtime state persists in `PlayerData.World` and reconstructs visuals/poses in `OnReady()` (surviving save/reload, server restart, and multiplayer late join).

### `behaviors:scripts/container`
- **Role:** Openable, lockable, lootable, persistent container (native glTF hold animations or child mesh swap).
- **Props:** `persistKey`, `capacity` (8), `lootTable`, `grantItem`, `grantCount` (1), `requiresItem`, `requiresCount` (1), `consumeItem` (true), `loreKey`, `label` (`"Open"`), `closeLabel` (`"Close"`), `emptyLabel` (`"Empty"`), `lockedLabel` (`"Locked"`), `openAnim`, `closeAnim`, `openedAnim`, `closedAnim`, `fullChild`, `emptyChild`, `toggleOpenClose` (false), `respawnSeconds` (0).
- **State (`PlayerData.World`, `"behaviors:containers"`):** `seed:<key>`, `open:<key>`, `unlocked:<key>`, `empty:<key>`.
- **Signals:** `opened(actor)`, `closed(actor)`.
- **Presentation:** Calls `PlayAnimation(clip, { loop = false, onComplete = "hold" })` when animation props are set; toggles `fullChild`/`emptyChild` via `Set("enabled", ...)` when child names are set. Replays held pose in `OnReady()` for late join & reload.

### `behaviors:scripts/door`
- **Role:** Stateful doors, gates, and window shutters.
- **Props:** `persistKey`, `mode` (`"swing" | "swap"`), `leafChild`, `colliderChild`, `closedChild`, `openChild`, `openAngle` (95), `startsOpen` (false), `autoCloseSeconds` (0), `requiresItem`, `requiresCount` (1), `consumeItem` (false), `unlockPermanent` (true), `openLabel` (`"Open"`), `closeLabel` (`"Close"`), `lockedLabel` (`"Locked"`), `soundFreq` (210).
- **State (`PlayerData.World`, `"behaviors:doors"`):** `open:<key>`, `unlocked:<key>`.
- **Signals:** `opened(actor)`, `closed(actor)`.
- **Presentation:** `swing` rotates `leafChild` (or self) via `SetYaw(baseYaw + openAngle)` and toggles `colliderChild` via `Set("enabled", not open)`. `swap` toggles `closedChild` / `openChild`.

### `behaviors:scripts/pickup`
- **Role:** Collectible, stackable item with optional respawn and lore key.
- **Props:** `persistKey`, `itemId`, `count` (1), `label` (`"Pick up"`), `visualChild`, `respawnSeconds` (0), `loreKey`, `soundFreq` (540), `persist` (true).
- **State (`PlayerData.World`, `"behaviors:pickups"`):** `pickup:<key>` (timestamp).
- **Signals:** `collected(actor)`.
- **Presentation:** Uses `visualChild:Set("enabled", false)` (preferred so parent timers stay alive) or moves entity off-stage to `y = -1000`. Destroys entity when `respawnSeconds == 0`.

### `behaviors:scripts/destructible`
- **Role:** 2-state (`intact`/`broken`) or 3-state (`intact`/`cracked`/`broken`) damageable and salvageable object with optional repair.
- **Props:** `persistKey`, `intactChild`, `crackedChild`, `brokenChild`, `maxHp` (30), `crackedRatio` (0.5), `hostileFaction` (`"destructible"`), `hitDamage` (15), `allowInteractBreak` (true), `breakLabel` (`"Break"`), `salvageLabel` (`"Salvage"`), `repairLabel` (`"Repair"`), `salvageItem`, `salvageCount` (1), `brokenSalvageItem`, `brokenSalvageCount` (1), `requiredToolItem`, `allowRepair` (false), `repairItem`, `repairCount` (1), `respawnSeconds` (0), `soundFreq` (165).
- **State (`PlayerData.World`, `"behaviors:destructibles"`):** `hp:<key>`, `salvaged:<key>`.
- **Signals:** `cracked(actor)`, `broken(actor)`, `salvaged(actor)`, `repaired(actor)`.
- **Damage paths:** Accepts both combat damage via `Vitals.Damage("npc:" .. id, ...)` (`game.vitals.damaged`) and direct `"break"` interaction.

### `behaviors:scripts/workstation`
- **Role:** Configurable crafting station.
- **Props:** `stationTag`, `recipeId`, `craftLabel` (`"Craft"`), `inputItem`, `inputCount` (1), `outputItem`, `outputCount` (1), `requiredToolItem`, `soundFreq` (392), `feedbackText`.
- **Signals:** `crafted(actor)`.
- **Behavior:** Registers with `core.Crafting.RegisterStation` when `stationTag` is set; uses `Crafting.Craft` when `recipeId` is registered, or performs direct scalar `Inventory` `inputItem → outputItem` crafting otherwise.

### `behaviors:scripts/light_fixture`
- **Role:** Toggleable environmental light source.
- **Props:** `persistKey`, `lightColor` (`"#ffaa55"`), `startsLit` (true), `lightChild`, `lightOffsetX` (0), `lightOffsetY` (1.8), `lightOffsetZ` (0), `labelOn` (`"Light"`), `labelOff` (`"Extinguish"`), `requiresItem`, `consumeItem` (false), `soundFreq` (310).
- **State (`PlayerData.World`, `"behaviors:lights"`):** `lit:<key>`.
- **Signals:** `lit(actor)`, `extinguished(actor)`.

### `behaviors:scripts/npc_actor`
- **Role:** Configurable NPC interaction & semantic animation state trigger.
- **Props:** `interactLabel` (`"Greet"`), `animState` (`"wave"`), `animLoop` (false), `animDuration` (1.5), `faceActor` (true), `dialogueId`, `greetingText`, `loreKey`.
- **Signals:** `greeted(actor)`.
- **Presentation:** Calls `PlayAnimationState(animState, { onComplete = "return", ... })` so explicit gestures interrupt and cleanly return to automatic locomotion.

---

## 4. Known Engine Limitations Encountered During Authoring

1. **Lua transform controls:** `Get/SetPitch`, `Get/SetRoll`, and `Get/SetScale` update the authoritative entity transform and replicate through scene changes. Scale must be positive. Hinged lids can use these controls or native glTF clips (`Chest_Wood`) / child swaps.
2. **`entity:Set("enabled", false)` disables the entity's own Lua script/timers:** Toggleable visuals and respawning pickups must disable child entities (or move off-stage to `y = -1000`) rather than disabling the controller entity itself.
3. **`prefabOverrides` treats `entity.scripts` as an atomic array:** Overriding one scalar prop on a placed prefab instance records the entire `scripts` array as an override. Keeping each functional prefab to a single behavior script minimizes override churn.
4. **No Lua mutation of `solid`, `representation`, or `meshRef`:** Multi-state swaps (`Intact`/`Cracked`/`Broken`, `Full`/`Empty`, `Closed`/`Open`) use pre-declared child entities toggled via `Set("enabled", ...)` rather than runtime representation swapping.
5. **PointLight offset:** Defaults to `(0, 1.8, 0)` relative to the entity/child origin. Light fixtures expose `lightOffsetX/Y/Z`; scripts can also read or write these values with `entity:Get/Set("lightOffsetX/Y/Z", value)`.
6. **`Vitals.Set` clamps to global pool max:** `destructible.lua` keeps its own authoritative `self._hp` counter (persisted in `PlayerData.World`) and still subscribes to `game.vitals.damaged` so props can exceed the global health pool max if needed.
7. **Off-origin colliders in `tools/content/prepare.ts`:** `prepare.ts` centers single-box colliders at `(0, max.y, 0)` instead of `(min + max) / 2`, shifting colliders on off-origin props (`workbench_drawers`, `balcony_*_straight`, `prop_wagon`, etc.). Functional prefabs define explicit aligned colliders where needed.
8. **Cross-pack `pack.yaml` dependencies:** `Realm.worlds.migrateLegacy()` topologically sorts packs in `options.assetsDir` and resolves cross-pack resource references to exact committed `{ id, revision, sha256 }` pins during migration (`Server/packages/gateway/worlds.ts`). Cycles or missing external resources fail explicitly with diagnostics.
