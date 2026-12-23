# RPG catalogs & hotbar

Open **F2 → RPG** in Studio to author items, skills, effects, rarities, classes, NPC archetypes, starting loadouts, dialogue, narrative and encounters in a **database-first workspace**.

## Authoring catalogs

Every section opens as a searchable, sortable, paginated table where you can filter, multi-select, duplicate, bulk edit and delete with automatic reference cleanup. Double-click any row (or click **Edit**) to open the two-zone record editor:

- **Left:** flat property sheet with searchable pickers (`ResourcePicker`) for models, icons, effects, rarities and granted powers.
- **Right:** sticky live preview matching the in-game presentation (item tooltip, power card, rarity drop distribution, effective character sheet, and clickable **Used by** cross-references).

Use **Prev / Next** to step through records, rename IDs atomically, or press <kbd>Esc</kbd> to return to the table.

### Scope switcher (shared vs local)

At the top of **F2 → RPG**, switch between **This Zone (Local)** and any attached shared library (such as `vale:shared/library` from `public/packs/vale/`), or click **+ New shared library** to create one. Local entries override shared entries with the same ID.

## How bonuses work

| Source | When it applies | When it stops |
| --- | --- | --- |
| **Class** | Base bonuses & shared powers | Actor changes class |
| **NPC archetype** | Stats, powers, loadout, tags & AI defaults (references independent AI behaviours/personalities; see [AI authoring](/guide/ai)) | Entity's archetype changes |
| **Equipment** | Fixed stats, rolled effects & granted powers | That exact item leaves its slot |
| **Earned reward** | Granted by a tome or server script | A script revokes that source |
| **Timed effect** | Active for its duration in seconds | Duration expires (reapplying refreshes) |

Stat names are open-ended — adding a new stat name makes it available through `core.Stats` and autocomplete across the workspace.

## Minimal YAML catalog example

Click **YAML** inside the RPG workspace to inspect or edit the raw catalog directly:

```yaml
player:
  class: scout
  items: { blade: 1, primer: 1, campfire_kit: 1 }
  equip: [blade]
classes:
  scout: { name: Scout, stats: { Agility: 5 } }
powers:
  watch: { name: Watchful, kind: feat, stats: { Insight: 3 } }
  brace: { name: Brace, kind: skill, effect: ward, duration: 10, cooldown: 20 }
effects:
  ward: { name: Ward, stats: { Guard: 3 } }
  keen: { name: Keen, ranges: { Might: [1, 5] } }
rarities:
  fine: { name: Fine, weight: 1, rolls: 1, color: "#7bbfee" }
items:
  blade:
    name: Lookout's blade
    icon: engine:icons/sword
    equipSlot: mainHand
    rarities: [fine]
    effects: [keen]
    grants: [brace, watch]
  primer:
    name: Primer
    icon: engine:icons/tome
    teaches: watch
    consume: true
  campfire_kit:
    name: Campfire Kit
    icon: engine:icons/flame
    spawnable: true
    consume: true
    script: camp_use
```

## Deployable items (`spawnable: true`)

Mark a consumable or kit with `spawnable: true` (like **Campfire Kit** and **Tent Kit** in Amberwind Vale) to let players aim and place prefabs directly into the world — ideal for camps, torches or social props.

The item's Lua module (`onUse(actor, ctx)`) receives the player's aim position as a hint and validates placement server-side with `World.SpawnPrefab(..., { owner, ttlSeconds, maxPerOwner, validatePlacement, persist })`. Expired camp props clean themselves up automatically.

## Item & power Lua hooks

Items, powers, effects and NPC archetypes share an inline **Lua module** control:

- Pick an existing `server` or `shared` module, or click **+ New module** to scaffold `rpg/<kind>/<id>.lua` with callback stubs.
- Live pills (`onUse ✓`, `onAlternate —`, `onActivate ✓`, `onApply ✓`) show which hooks the bound module implements.

```lua
local Character = require("core.Character")

return {
  onAlternate = function(actor, context)
    return Character.Grant(actor, "watch", "quest:lookout")
  end,
  onUse = function(actor, context)
    return Character.Activate(actor, "brace")
  end,
}
```

Returning `false` from any hook cancels the action cleanly.

## Multi-layer hotbar

The bottom hotbar provides **3 persistent layers** of **12 slots** (`1`–`0` for anything, plus `-` and `=` reserved exclusively for consumables):

- Press <kbd>Ctrl</kbd> + Scroll (or click the `▲`/`▼` arrows) to cycle layers `1 → 2 → 3 → 1`.
- Open **Character** (<kbd>C</kbd>/<kbd>I</kbd>) and drag items, weapons or active skills directly onto slots. Drag between slots to reorder, right-click or drag off to clear, and use the **Lock** toggle to prevent accidental edits.
- The hotbar **dispatches actions** rather than hardcoding combat rules:

| Binding | Action | Visual state |
| --- | --- | --- |
| **Consumable** | `use` | Remaining stack count (dimmed at `0`) |
| **Active power** | `activate` | Cooldown sweep & countdown timer |
| **Toggleable power** | `activate` on/off | Active highlight |
| **Equipment** | `equip` / `unequip` | Equipped highlight |
| **Weapon (`mainHand`)** | Select / equip | Selected highlight; <kbd>LMB</kbd> primary / <kbd>RMB</kbd> secondary |
| **Custom action** | `hotbar_action` | Custom icon & state |

Layouts save automatically to `hotbars.json` alongside `settings.yaml` (or `localStorage` in browser mode), keyed per realm account or local project.
