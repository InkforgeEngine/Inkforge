# NPCs, dialogue & narrative

Inkforge provides reusable **NPC archetypes**, a **utility-based AI mind**, interactive **conversations** and a flexible **storylet/narrative event engine** — all without forcing a rigid quest template.

## Reusable NPC archetypes

Define NPC profiles once under **F2 → RPG → NPC archetypes** so placed entities, prefabs and dynamically spawned enemies share the same stats, gear, tags and AI settings:

- **Profile** — display name, description, class, default tags, base stats and granted powers.
- **Loadout** — single unified inventory and equipment table.
- **AI & Personality** — AI toggle, role, sight/hearing radius, move speed, decision cooldown and `-50` to `+50` trait bias sliders (`greed`, `curiosity`, `industrious`, `courage`, `patience`, `teamwork`).
- **Scripting** — attached Lua module plus a count of scene entities currently using the archetype.

Assign an archetype to any entity in **Scene → Inspector → Gameplay & AI**, or from Lua at runtime:

```lua
entity:SetNpcArchetype("vale_guard")
-- or initialize directly with Character:
Character.Join("npc:" .. entity.id, "vale_guard")
```

NPC profiles and inventories live in **world** `PlayerData`, so they stay with the zone and never mix with player realm saves.

## Personality, perception & hooks

AI-enabled NPCs maintain a bounded mind persisted per world:

- **Emotions** (`stress`, `excitement`, `frustration`, `boredom`) that shift from stimuli and outcomes.
- **Perception** scanning nearby entities and players with line-of-sight checks every 0.5 s.
- **Situations & barks** driven by `AI.RegisterSituation` and `AI.RegisterDialoguePool` with cooldowns, anti-repeat and `{speaker}`/`{target}`/`{zone}` tokens.
- **Utility scoring** picking between entity affordances, tasks, episodic memories and custom Lua candidate actions.

Extend an NPC's decision-making directly inside its attached behaviour:

```lua
function Guard:OnAiCandidates(ctx)
  return {
    { id = "warn", score = 0.8, label = "Challenge stranger" }
  }
end

function Guard:OnAiDecision(ctx)
  if ctx.choice and ctx.choice.id == "warn" then
    self.entity:FacePoint(ctx.target.x, ctx.target.z)
  end
end
```

When vitals change, `Vitals.Damage` and `Vitals.Heal` keep AI health ratios in sync and emit `actor_damaged`, `combat_threat` and `actor_killed` stimuli automatically.

## Conversations & dialogue

Author reusable conversations under **F2 → RPG → Dialogue**. Each conversation holds participants, lines, player choices, requirements (`loreKey`, `item`, `key`, `actorState`, `relationship` or custom `predicate`) and actions (`lore`, `event`, `give_item`, `take_item`, `relationship`, `key`, `signal` or custom `callback`).

Players interact with <kbd>E</kbd> and pick choices with <kbd>1</kbd>–<kbd>9</kbd> (or mouse click). Ambient barks broadcast on channel `ink:npc` separately from interactive conversations.

Register a custom dialogue action in Lua:

```lua
local ActorMeta = require("core.ActorMeta")
local Dialogue = require("core.Dialogue")
local WorldEvents = require("core.WorldEvents")

Dialogue.RegisterAction("reset_briar_hunt", function(actor)
  ActorMeta.ClearLoreKey(actor, "quest.briar.completed")
  ActorMeta.ClearLoreKey(actor, "quest.briar.slain")
  ActorMeta.SetLoreKey(actor, "quest.briar.accepted", true)
  WorldEvents.TriggerEvent(actor, "vale_briar_start", true, true)
end)
```

## Narrative events & the Journal

Quests are one way to use `core.WorldEvents` + `core.ActorMeta`. You can equally build dynamic encounters, faction arcs, lore discoveries or repeating world events:

```lua
local WorldEvents = require("core.WorldEvents")

WorldEvents.Init({ scope = "realm", reactive = true })

WorldEvents.Register({
  id = "vale_briar_complete",
  name = "Briar Road Cleared",
  tags = { "quest", "vale" },
  repeatable = true,
})
```

Press <kbd>J</kbd> during play to inspect active and completed narrative entries in the **Journal**. Mark background/internal storylets with `journal = false` to keep them hidden from players.

## Customizing or hiding stock HUD panels

If your game draws its own interface, toggle any built-in panel from Lua:

```lua
GUI.SetHud({
  vitals = true,
  target = true,
  feedback = true,
  dialogue = true,
  journal = true,
})
```
