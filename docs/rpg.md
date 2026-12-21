# RPG authoring

In Studio, open **F2 → RPG**. Select Duskblade under **Items**, tick a power in **Granted powers**, and press **Playtest → C**. Unequip the sword and compare the **Skills & feats** list. A skill shared with your class stays available. **Esc** closes the panel, then **Esc** again returns to Studio.

The relationship tables show a checkbox, title and short description. Search by name, internal ID, description or power type. Click the Title heading to sort. The header checkbox applies to the current page and **Selected only** reviews existing links. Selection survives searches and page changes. Click **Save** in the editor toolbar to keep the changes.

## What owns a bonus?

| Source | How it applies | When it stops |
| --- | --- | --- |
| Class | Base bonuses and shared powers | The actor changes class |
| NPC | The NPC's own stats and powers combine with its class | Its definition changes |
| Equipment | Fixed item stats, rolled bonuses, power and affix grants | The exact item leaves its slot |
| Earned reward | A tome or server script grants a power | A script revokes that source |
| Timed effect | Stats and powers last for the specified seconds | The deadline passes. Reapplying refreshes the deadline |

A power can be a **skill**, **feat** or **ability**. Passive stats apply once per power, even with multiple sources. A timed effect or Lua module makes the power activatable. The cooldown belongs to the actor and power, so changing gear does not reset it. Each actor has independent inventory, grants and timers. A new stat name becomes available through `core.Stats`. Game rules decide how stats influence actions such as combat or movement.

## Create an item

1. Add a power under **Skills & feats**. For a passive, add a stat and value. For an active power, create an effect under **Effects & affixes** first, then set the power's timed effect, duration and cooldown in seconds.
2. In **Items**, enter a stable ID and click **New**. Set the title, short description, icon and optional model. Icons use a zone library image key or a packaged path such as `/items/sword.svg`. Models use the scene asset ID and its existing provider, including YAM. **View model** shows a rotating preview.
3. Pick an equipment slot, powers, rarity pool and possible affixes. The server draws a rarity by relative weight, then draws distinct affixes up to the rarity’s roll count. Each range is inclusive. The rolled numbers and instance ID travel with the item. Use **Starting loadout** to give new characters the item and optionally equip it.
4. For a consumable, leave the slot empty. Choose **Teaches** to give a permanent power or choose a timed effect. Enable **Consume on use** to remove one on success.
5. In **NPCs**, pick a scene entity and create its definition. Set a class and any extra bonuses or powers. NPC scripts use the actor ID `"npc:" .. entityId` with the same character API as players. AI scripts decide when to activate a power.

**YAML** edits the catalog embedded in this zone. Apply it, then save the zone. Reuse IDs and definitions in other zones where the same powers and items should work. For example, this complete catalog gives a new character a sword and a book.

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
    icon: /items/sword.svg
    equipSlot: mainHand
    rarities: [fine]
    affixes: [keen]
    grants: [brace, watch]
  primer: { name: Primer, icon: /items/tome.svg, teaches: watch, consume: true }
```

## Lua hooks

Create a project **module** with server or shared audience in **Lua**. Attach it in the item's **Lua module** field. Review and approve server scripts under **Zone** before publishing on a realm. This module lets the first right-click earn Watchful, even after the sword is removed.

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

An item receives `onUse(actor, context)` on **Use** and `onAlternate(actor, context)` on right-click or **Alternate**. The context includes `id`, `index`, `action`, `model` and any `roll`. Power modules receive `onActivate(actor, {id=…})`. Effect modules receive `onApply(actor, {id=…, duration=…})`. Return false to decline an action. Hooks should check prerequisites before mutating state. The runtime also emits `game.item.alternate`, `game.inventory.item_used`, `game.power.granted`, `game.power.revoked` and `game.power.activated` through `core.Session`.

Use `Character.Has(actor, id)`, `Character.Grant(actor, id, source)`, `Character.Revoke(actor, id, source)`, `Character.SetClass(actor, classId)`, `Character.ApplyEffect(actor, id, seconds)` and `Character.Activate(actor, id)` in authoritative scripts. Omitting the source uses `earned`. The server obtains the actor from the connection and checks `server.interact` for actions. Only the requesting player receives the sheet.

## Persistence

The server stores account character state in realm PlayerData. NPC character profiles use world PlayerData. Definitions live in each authored zone. Saving definitions does not regenerate existing gear, reset earned powers or give starting items twice. **Playtest** creates a fresh character. Offline runtime keeps progress in memory for the current session. See [remote maintenance](../Server/README.md#editing-a-connected-zone) to publish changes.
