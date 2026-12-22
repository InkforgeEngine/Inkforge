# Gameplay systems & chat

Inkforge ships opt-in, game-agnostic Lua modules under `lib.*` and `core.*` with **zero hardcoded items, classes or quests**. Import only the systems your game needs.

## Dual-scope `PlayerData`

Persistence is explicitly split so character progress travels between zones and game servers while world-local state stays attached to the world:

| Scope | Travels across zones/servers? | Shorthand | Typical use |
| --- | --- | --- | --- |
| `"realm"` *(default)* | **Yes** | `PlayerData.Realm.*` | Inventory, gear, stats, vitals, progression, relationships, lore keys, narrative history |
| `"world"` | **No** | `PlayerData.World.*` | Chests, stations, zone flags, NPC state |

```lua
-- Realm-wide character data (follows the player across servers)
PlayerData.Set(actorId, "reputation", { wardens = 25 })
local rep = PlayerData.Get(actorId, "reputation")

-- World-local data (stays with this zone)
PlayerData.World.Set("chest:01", "opened", true)
```

`PlayerData.Transfer(fromActor, toActor, section, resource, amount, scope)` performs atomic transfers and rejects negative, NaN or insufficient balances.

## Chat & server-side slash commands

Register custom `/commands` from authoritative Lua (for example in `init.lua`). The built-in chat panel automatically dispatches them and sends output back to the player or broadcasts to the zone:

```lua
Chat.RegisterCommand("me", function(sender, _args, rawArgs)
  if rawArgs == "" then
    Chat.Send(sender, "Usage: /me <action>", "system")
    return
  end
  Chat.Broadcast(rawArgs, "emote", sender)
end, { description = "Perform an emote", usage = "<action>" })

Chat.RegisterCommand("camp", function(sender)
  local fires = World.CountOwned(sender, "campfire")
  local tents = World.CountOwned(sender, "tent")
  Chat.Send(sender, "Active camp gear — Campfires: " .. fires .. ", Tents: " .. tents, "system")
end, { description = "Check your active camp deployables" })
```

## Core gameplay modules (`core.*`)

| Module | Purpose |
| --- | --- |
| `core.Session` | Authority-first event bus over `Net`/`World` with cancellable `game.*` events |
| `core.Vitals` | Health/mana/stamina pools with damage, heal, death & respawn lifecycle |
| `core.Stats` | Base stats, flat modifiers and multipliers |
| `core.StatusEffects` | Stackable timed buffs and debuffs |
| `core.Progression` | XP and level tracks reconciled with `Stats` |
| `core.Items`, `core.Containers`, `core.Inventory`, `core.Loot` | Items, slot storage, actor inventories, equipment and weighted loot tables |
| `core.Crafting`, `core.Harvesting` | Generic recipes, stations, queues and extraction targets |
| `core.ActorMeta` | Relationships with tiers/bounds and lore keys |
| `core.WorldEvents` | Condition-gated storylet and narrative event engine |
| `core.Dialogue`, `core.Journal` | Interactive conversations and player journal sync |
| `core.NpcBridge` | Connects AI traits/emotions/tags to narrative conditions and stimuli |
| `core.Interaction` | Reach, prompt and `Access.Can()` interaction guard |

## Utility libraries (`lib.*`)

| Module | Purpose |
| --- | --- |
| `lib.Common` | `ShallowCopy`, `DeepCopy`, `Bind`, `ExpandString`, `Clamp`, `Trim`, `SortedKeys` |
| `lib.BaseClass` | Minimal single-inheritance helper |
| `lib.EventManager` | Snapshot-safe, `pcall`-isolated event bus with owner cleanup |
| `lib.Predicates` | `All`, `Any`, `Never`, `State`, `Stable`, `Once`, `Latch`, `Delay`, `Cooldown` |
| `lib.WorldEventManager` | Storylet graph with tags, cascades, repeatability and reactive evaluation |

## Persistent keys, conditions & sandboxes

- **`GameKeys`** — world-scoped persistent flags with `"normal"`, `"burned"` (immutable, readable) and `"consumed"` (immutable, value cleared) states.
- **`Conditions`** — deterministic interval-sampled observers (`Conditions.Observe(name, predicate)` + `name:Enter` / `name:Exit`).
- **`Sandbox`** — hard-isolated coroutine Lua environment with a capability-only `_ENV`, bounded memory store and instruction watchdog (safe even if user code wraps an infinite loop in `pcall`).
