# NPCs, dialogue & narrative

Inkforge provides reusable **NPC archetypes**, an authored **AI runtime** (see [AI authoring & runtime](/guide/ai)), interactive **conversations** and a flexible **storylet/narrative event engine** — all without forcing a rigid quest template.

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

## Personality, perception & AI runtime

AI is an independent entity capability: an AI-enabled entity does not need an RPG archetype, and ordinary world entities expose affordances without needing AI. Reusable behaviours, actions, considerations, personalities, situations, custom affordance channels/profiles and pure Lua fact providers are authored in Studio's **AI** workspace and shared through the normal local/shared library scopes.

AI-enabled agents maintain a bounded mind persisted per world:

- **Emotions** (`stress`, `excitement`, `frustration`, `boredom`) shift from stimuli, situations and action outcomes.
- **Bounded perception** scans nearby entities and players, respects line-of-sight and keeps relevant targets ahead of unrelated decorative clutter; candidate generation also applies inexpensive action-specific eligibility prefilters.
- **Situations** are authored with entry/exit conditions, priority, minimum duration, cooldown and enter/tick appraisal; behaviour packages select which situations belong to an agent.
- **Behaviours and actions** compose reusable action references with package weights, operational defaults and ordered execution steps (`navigate`, `face`, `animate`, `interact`, `wait`, `lua`). Scoring combines typed considerations and composite operators without replacement behaviour trees.
- **Lua extension** uses pure read-only fact providers (`ai.factProviders`) and execution callbacks for explicit gameplay-specific steps; see the complete contracts and sample content in [AI authoring & runtime](/guide/ai).

The bundled Amberwind Vale shared library includes a complete sample forager setup: `warmth` and `nourishment` channels, `vale_campfire` / `vale_berry_patch` profiles, composite considerations including `ForageDrive`, Lua-backed `ForageBerries` / `CallOfVale` actions and ordinary AI-enabled **Vale Forager** / **Vale Herbalist** entities.

Use the RPG archetype **AI & Personality** tab to provide default behaviour/personality references and AI settings for placed NPCs, then override them per entity in **Scene → Gameplay & AI**. Prefab instances preserve explicit overrides separately from runtime AI state.

When vitals change, `Vitals.Damage` and `Vitals.Heal` keep AI health ratios in sync and emit `actor_damaged`, `combat_threat` and `actor_killed` stimuli automatically. Local Studio Playtest and hosted multiplayer diagnostics are available from the shared **AI Diagnostics** panel; see [Hosted AI diagnostics](/guide/ai#diagnostics-local-and-hosted).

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
