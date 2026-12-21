# RPG authoring

In Studio, open **F2 → RPG**. The workspace is a **database-first catalog editor**: every section (`Items`, `Skills & feats`, `Effects`, `Rarities`, `Classes`, `NPC archetypes`) opens as a full-width searchable, sortable, paginated table where you can filter, multi-select, duplicate, bulk edit, and delete with automatic reference cleanup. Double-click any row (or click **Edit**) to open its **two-zone record editor**, step through records with **Prev / Next**, rename IDs atomically, or press **Esc** to return to the table.

Each record view pairs a **flat property sheet** on the left with a **sticky live WYSIWYG preview pane** on the right (no form inputs in the preview):

- **Items:** Live in-game **Item Tooltip** showing the icon, rarity-tinted name, slot/type, fixed stats, possible rolled effect ranges, granted powers, and flavor description.
- **Skills & feats:** Live in-game **Power card** showing kind, cooldown, passive stats, and timed effect.
- **Effects:** Live **Effect preview** plus clickable **Used by** cross-references that jump directly to referencing items or powers.
- **Rarities:** Sample item frame plus proportional **Drop-rate distribution** bars across all rarities in the catalog (click any bar to edit that rarity).
- **Classes / NPC archetypes:** Live **Effective character sheet** with computed total stats, granted powers, equipped gear, and scene placement count.

Assigned relationships (`Granted powers`, `Possible rarities`, `Possible effects`) display **only currently assigned chips** with a **+ Add** button backed by the searchable `ResourcePicker` (paginated, filterable, handles hundreds of entries). Click any assigned chip to jump directly to that record.

**NPC archetypes** organize their detail sheet into internal sub-tabs: **Profile** (name, description, class, default tags, stats, granted powers), **Loadout** (single unified inventory/equipped table), **AI & Personality** (AI toggle, perception, movement, and `-50` to `+50` trait bias sliders), and **Scripting** (`Lua module` plus placed scene entities using the archetype).

**Starting loadout** uses one unified table where selection, quantity, and equipment state live on the same row, alongside a compact inline preview of derived stats and powers.

## What owns a bonus?

| Source | How it applies | When it stops |
| --- | --- | --- |
| Class | Base bonuses and shared powers | The actor changes class |
| NPC archetype | Archetype stats, powers, loadout, tags, and AI defaults | The entity's archetype changes |
| Equipment | Fixed item stats, rolled bonuses, power and effect grants | The exact item leaves its slot |
| Earned reward | A tome or server script grants a power | A script revokes that source |
| Timed effect | Stats and powers last for the specified seconds | The deadline passes. Reapplying refreshes the deadline |

A power can be a **skill**, **feat**, or **ability**. Passive stats apply once per power, even with multiple sources. A timed effect or Lua module makes the power activatable. The cooldown belongs to the actor and power, so changing gear does not reset it. Each actor has independent inventory, grants, and timers. Any new stat name becomes available through `core.Stats` and appears in autocomplete across the workspace.

## Create an item

1. Under **Skills & feats**, click **+ New power**. For a passive, add a stat and value. For an active power, create an entry under **Effects** first, then assign the power's timed effect, duration, and cooldown in seconds.
2. Under **Items**, click **+ New item**. Pick **Equipment**, **Consumable**, or **Material** — switching types cleans up incompatible fields automatically. Set the name, multi-line description, visual icon (using the searchable grid picker over `engine:icons/*` and zone library images), and optional 3D model (searchable asset picker).
3. For equipment, pick a slot, granted powers, rarity pool, and possible rolled **effects**. The server draws a rarity by relative weight, then draws distinct effects up to the rarity's roll count. Each range is inclusive. The rolled numbers, effect IDs, and instance UID travel with the item.
4. For a consumable, choose **Teaches power** to grant a permanent power or pick a **Timed effect**, and enable **Consume on use** to remove one on success.
5. Under **Starting loadout**, configure the default class and toggle items, quantities, and equipped slots in a single table.

## Reusable NPC archetypes

**NPC archetypes** are defined independently of the scene so multiple entities, prefabs, and dynamically spawned NPCs can share one profile:

- An archetype owns its `class`, `stats`, `grants`, default `tags`, optional `items` / `equip` loadout, optional Lua `script`, and optional `ai` defaults (`role`, `dialogueRole`, `sightRadius`, `hearingRadius`, `moveSpeed`, `decisionCooldown`, `traitBiases`).
- In **Scene → Inspector → Gameplay & AI**, pick an **NPC Archetype** on any entity (or prefab). Click **Edit archetype** to jump directly to its RPG definition.
- Placed entities inherit the archetype's AI defaults and can add per-entity **NPC AI overrides** (for example a unique `socialId`).
- Dynamic scripts can assign an archetype without pre-placing the entity in the scene using `entity:SetNpcArchetype("vale_guard")` or `Character.Join("npc:" .. id, "vale_guard")`.
- NPC profiles, inventories, and equipment are stored in **world** `PlayerData` (never leaking into realm player data).

## Complete YAML example

**YAML** edits the catalog embedded in this zone. Apply it, then save the zone.

```yaml
player:
  class: scout
  items: { blade: 1, primer: 1 }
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
  primer: { name: Primer, icon: engine:icons/tome, teaches: watch, consume: true }
npcs:
  scout_guard:
    name: Scout Guard
    class: scout
    stats: { Guard: 2 }
    items: { blade: 1 }
    equip: [blade]
    ai: { enabled: true, role: guard, sightRadius: 22, moveSpeed: 3.4 }
```

## Lua modules & callbacks

Items, powers, effects, and NPC archetypes share an inline **Lua module** control:

- Pick an existing server or shared project module.
- Click **Open** to jump straight to it in the Lua editor.
- Click **+ New module** to scaffold a new `rpg/<kind>/<id>.lua` server module with the exact callback stubs pre-populated, bind it automatically, and open it in the Lua editor.
- Live status pills (`onUse ✓`, `onAlternate —`, `onActivate ✓`, `onApply ✓`) show which hooks are implemented in the bound module.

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

Review and approve server scripts under **Zone** before publishing on a realm. Hooks receive `(actor, context)` and returning `false` declines the action. Authoritative scripts can call `Character.Has`, `Character.Grant`, `Character.Revoke`, `Character.SetClass`, `Character.ApplyEffect`, `Character.Activate`, `Character.Join(actor, archetypeId)`, and `Character.GetArchetype(actor)`. The runtime also emits `game.item.alternate`, `game.inventory.item_used`, `game.power.granted`, `game.power.revoked`, and `game.power.activated` through `core.Session`.

## Multi-layer hotbar & interaction prompts

During runtime and playtest, the bottom action hotbar provides **3 persistent layers** of **12 slots** (`1`–`0`, plus `-` and `=` reserved exclusively for consumables):

- **Layer cycling:** Press `Ctrl + Scroll` (scroll up increases `1 → 2 → 3 → 1`) or click the `▲` / `▼` arrows on the right side of the bar.
- **Drag & drop:** Press `C` or `I` to open the non-modal **Character** panel above the hotbar. Drag items, gear, or activatable skills/feats directly onto hotbar slots, drag between slots (or layers) to reorder/swap, or right-click / drag off the bar to clear. Click the **Lock** toggle to prevent accidental changes during play.
- **Binding semantics:** The hotbar dispatches actions to the underlying gameplay/Lua systems rather than hardcoding combat behaviour:
  - **Consumable** → `use` (shows remaining quantity; `-` and `=` accept consumables only)
  - **Active power** → `activate` (oneshot; shows cooldown sweep & bottom-right timer)
  - **Toggleable power** (`toggle: true`) → `activate` on/off (shows active highlight & dispatches `game.power.toggled`)
  - **Equipment** → `equip` / `unequip` (shows equipped highlight)
  - **Weapon (`mainHand`)** → select/equip (highlights when selected; **LMB** dispatches `use` / `game.weapon.primary`, quick **RMB** click dispatches `alternate` / `game.weapon.secondary`, while **RMB drag** continues to orbit the camera)
  - **Custom action** (`{ kind: 'action', id, label, icon }`) → dispatches `hotbar_action` / `hotbarAction`
- **Contextual corners:** Bottom-left displays the bound key (`1`–`=`); bottom-right contextually shows a countdown timer (`12s`) when on cooldown/active or the remaining stack count (`5`, dimmed `0`).
- **Persistence:** Hotbar layouts save automatically to `hotbars.json` alongside `settings.yaml` on desktop (or `localStorage` in browser mode), keyed per realm account or local project.

**World interaction prompts** appear automatically in screen space when standing near interactive entities:

- A single action renders as `[E] <Action> · <Entity>`.
- Multiple actions (or multiple nearby entities) open a compact menu navigated with `↑`/`↓`, mouse hover, click, or `E`.
- Configure static actions under **Scene → Inspector → Interactions**, or update them dynamically from Lua via `entity:SetInteractions({{ id = "toggle", label = "Extinguish" }})` and `entity:GetInteractions()`. The selected action ID is passed as the second argument to the entity's `"interacted"` signal both locally and over multiplayer.

## Shared game libraries

A realm containing multiple regions can share RPG definitions, Lua modules/behaviours, prefabs, factions, dialogue, narrative entries, and encounters via a **`GameLibrary`** (`version: 1`) mounted through Inkforge's existing namespaced `Resources` / `pack.yaml` / SHA-256 download cache infrastructure:

- **Pack layout:** Place a `pack.yaml` (`format: 1`, namespaced `id`, string `revision`) declaring a `kind: library` resource pointing to `library.yaml` (or JSON). `library.yaml` supports `scriptFiles`, `prefabFiles`, `rpg`, `factions`, `dialogue`, `narrative`, and `encounters`.
- **Sample pack:** `public/packs/vale/` (`vale:shared/library`) supplies the shared content for both **Amberwind Vale** (`public/starter.inkforge`) and **Old Mill** (`public/mill.inkforge`). Both zones store only `libraryRefs: ['vale:shared/library']` — no duplicated catalog bodies.
- **Studio scope switcher:** Inside **F2 → RPG**, switch between **This Zone (Local)** and any attached shared library (or click **+ New shared library**). Remote authoring uses `GET /libraries`, `GET /libraries/:id`, and `PUT /libraries/:id`, reporting `affectedZones` and warning if online zones keep their active snapshot until reloaded.
- **Zone attachment:** Manage attached `libraryRefs` in **F2 → Zone → Shared libraries**.
- **Overrides & privacy:** Local zone definitions override shared definitions by ID. Server-only scripts (`audience: server`) and their prefab attachments are stripped automatically before libraries reach clients.
- **Catalog integrity:** Limits support real catalogs (up to 8 MiB RPG YAML, 8,192 entries per group). Saved items whose definition IDs are removed remain intact in player inventories with a `diagnostic` message rather than being silently dropped.

## Targeting, combat, factions, spawning, and presentation

Engine primitives stay game-agnostic; creators implement combat rules, damage formulas, and encounters in Lua:

- **Spatial & targeting:** `World.Query({ x, y, z, radius, faction, hostileTo, tag, npc, kind, limit })`, `World.Los(from, to, clearance)`, `World.GetActorPosition(actorId)`, `World.GetActorFacing(actorId)` (degrees), `World.Project(x, y, z)`. Action callbacks (`onUse`, `onAlternate`, `onActivate`) receive client `intent` (`targetId`, `aim`, `yaw`) as hints only alongside authoritative `position` and `yaw`.
- **Factions & entity control:** `Factions.Set`, `Factions.Get`, `Factions.SetHostile`, `Factions.IsHostile` (seeded from `zone.factions`; empty by default). Entities expose `GetYaw`, `SetYaw`, `FacePoint`, `FaceEntity`, `GetFaction`, `SetFaction`, `GetChildren`, `PlayAnimation(clip, { loop, duration, markers })`, and `StopAnimation()`.
- **Unified vitals & AI:** `Vitals.Damage` / `Heal` / `Set` / `Respawn` notify the host via `World._NotifyVitals`, keeping NPC AI `hpRatio` synchronized and emitting `actor_damaged`, `combat_threat`, and `actor_killed` stimuli. `Vitals.GetSnapshot` / `Vitals.GetAll` expose pools on `Character.Request`.
- **Runtime prefabs:** `World.SpawnPrefab(prefabId, opts)` (alias `World.Spawn`) instantiates full hierarchies, transforms, meshes, colliders, triggers, lights, tags, affordances, `npc`, `ai`, `faction`, `interactions`, approved scripts with defaults/overrides, and remapped internal `wires`. Instances are transient by default (`persistent: true` opts in) and replicate via `Op.Node` / `Op.Destroy`.
- **Dialogue & narrative journal:** `core.Dialogue` and `core.Journal` evaluate per-actor conversations, requirements (`loreKey`, `item`, `key`, `actorState`, `relationship`, custom `predicate`), actions (`lore`, `event`, `give_item`, `take_item`, `relationship`, `key`, `signal`, `callback`), and journal visibility (`journal: false` keeps background world events hidden). Author them in Studio under **F2 → RPG → Dialogue / Narrative / Encounters**.
- **HUD, feedback, and audio:** `PlayHud` displays player vitals, target frame (`Tab` or click-to-target), world-projected floating damage/heal feedback, `1`–`9` conversation dialog, and the `J` journal drawer. Toggle stock panels from Lua with `GUI.SetHud({ vitals, target, feedback, dialogue, journal })`, show floating text with `GUI.Feedback(text, opts)`, and play sounds with `Audio.PlayTone` / `Audio.PlayAt(pos, freq, dur, opts)`.

## Persistence

The server stores account character state and inventory in **realm** `PlayerData`. NPC character profiles and inventories use **world** `PlayerData`. Local runtime saves `realm` and per-zone `world` `PlayerData` atomically to `playerdata.json` (or `localStorage`), swapping world scope on zone travel while keeping **Playtest** completely disposable. Shared definitions live in `GameLibrary` packs referenced via `libraryRefs`. Saving definitions does not regenerate existing gear, reset earned powers, or give starting items twice. See [remote maintenance](../Server/README.md#editing-a-connected-zone) to publish changes.
