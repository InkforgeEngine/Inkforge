---
layout: home
title: Build worlds and RPGs with Lua

hero:
  name: Inkforge
  text: Shape worlds. Author RPGs. Host multiplayer realms.
  tagline: A desktop world editor, Lua gameplay runtime and multiplayer realm engine. Sculpt sunlit terrain and dungeons, compose RPG catalogs, attach Lua behaviours and playtest immediately without closing Studio.
  image:
    src: /hero.svg
    alt: Inkforge amber diamond rising over faceted highland peaks and a lake
  actions:
    - theme: brand
      text: Get started
      link: /guide/
    - theme: alt
      text: Lua scripting
      link: /lua/
    - theme: alt
      text: Host a realm
      link: /multiplayer/

features:
  - icon: 🏔️
    title: Editable terrain & dungeons
    details: Sculpt faceted heightfields with layered composite materials, build interiors from structural prefabs and shape dungeons with connected sections and tunnels.
    link: /guide/terrain
  - icon: ⚔️
    title: Database-first RPG authoring
    details: Author items, skills, effects, rarities, classes, NPC archetypes, dialogue, narrative entries and encounters in shared libraries reused across zones.
    link: /guide/rpg
  - icon: 📜
    title: Lua-first gameplay runtime
    details: Attach entity behaviours, share lifecycle modules, register chat and admin commands, and run one gameplay codebase in local playtest and dedicated servers.
    link: /lua/
  - icon: 🌐
    title: Multiplayer realms & live admin
    details: Run a gateway with multiple game servers, edit worlds safely during maintenance, host player-owned pocket dimensions and manage everything from the RCON console.
    link: /multiplayer/
---

## What is Inkforge?

Inkforge is a **game-making platform and multiplayer RPG engine** — not a locked-down demo. **The engine gives you worlds, editing tools, networking and persistence. You define the game.** Author landscapes, YamAssetStudio props, composite materials, NPCs, conversations, deployable items and combat rules in data and Lua — then test locally or publish straight to a hosted realm.

::: tip Two builds, one engine
Open **Studio** (`build/Studio x64/InkforgeEngine.exe`) to play and author worlds. Distribute the **Player** build (`build/Windows x64/InkforgeEngine.exe`) to players. Both support offline play and multiplayer realms.
:::

<div class="ink-grid">
  <div class="ink-card">
    <strong>World builders &amp; creators</strong><br>
    Start with <a href="./guide/">the guide</a> to install Inkforge, sculpt terrain, build dungeons and design RPG catalogs.
  </div>
  <div class="ink-card">
    <strong>Lua scripters</strong><br>
    Head straight to <a href="./lua/">Lua scripting</a> for lifecycle hooks, signals, dialogue, chat commands and networking.
  </div>
  <div class="ink-card">
    <strong>Realm operators</strong><br>
    Visit <a href="./multiplayer/">Multiplayer &amp; hosting</a> for configuration, remote authoring and the 9-tab Admin console.
  </div>
</div>

## Pick a path

| I want to… | Start here |
| --- | --- |
| Launch the app and walk around Amberwind Vale | [Install & run](/guide/install) → [Play & controls](/guide/controls) |
| Sculpt terrain, place props and save my first zone | [Inkforge Studio](/guide/studio) |
| Paint ore veins, grass covers and surface effects | [Terrain & materials](/guide/terrain) |
| Build a dungeon or enable player-owned islands | [Dimensions & pocket spaces](/guide/dimensions) |
| Create items, skills, NPCs, quests and hotbars | [RPG catalogs & hotbar](/guide/rpg) → [NPCs, dialogue & narrative](/guide/npcs) |
| Author reusable AI behaviours, actions, scoring and affordances | [AI authoring & runtime](/guide/ai) |
| Package models, textures and shared libraries | [Assets & packs](/guide/assets) |
| Write Lua scripts, timers and chat commands | [Lua scripting](/lua/) |
| Run a gateway and connect two desktop clients | [Multiplayer & hosting](/multiplayer/) |
| Take a live zone offline and edit it remotely | [Remote authoring & maintenance](/multiplayer/remote-authoring) |
| Ban accounts, inspect logs or run RCON commands | [Administration & RCON](/multiplayer/administration) |
| Look up engine internals or CI workflows | [Development](/engine/) |

## The 30-second tour

World scripts live inside your project's resource pack and split cleanly into setup (`init.lua`) and reusable modules. Here is a real slice of Amberwind Vale's `init.lua`, registering a chat command and rewarding a player when an enemy dies:

```lua
-- public/packs/vale/scripts/init.lua
local ActorMeta = require("core.ActorMeta")
local Inventory = require("core.Inventory")
local Journal = require("core.Journal")
local Session = require("core.Session")

local M = {}

function M:OnInit()
  -- Add a server-side /roll slash command available in chat
  Chat.RegisterCommand("roll", function(sender, args)
    local sides = math.max(2, math.min(10000, math.floor(tonumber(args[1]) or 100)))
    local result = math.random(1, sides)
    Chat.Broadcast(sender .. " rolled " .. result .. " (1-" .. sides .. ")", "system")
  end, { description = "Roll a die", usage = "[sides]" })

  -- React authoritatively whenever a Briar Wolf falls
  Session.On("game.vitals.died", function(ctx)
    local entityId = ctx and ctx.actorId and ctx.actorId:match("^npc:(.+)$")
    local ent = entityId and World.GetEntity(entityId)
    if not ent or not ent:HasTag("briar") then return end

    Inventory.Add(ctx.source, "wolf_pelt", 1)
    ActorMeta.SetLoreKey(ctx.source, "quest.briar.slain", true)
    Journal.Sync(ctx.source)
  end, "vale_init")
end

return M
```

And a deployable item callback spawns a prefab in front of the player — validated by the server, owned by that player, and cleaned up automatically after inactivity:

```lua
-- public/packs/vale/scripts/camp_use.lua
local M = {}

function M.onUse(actor, ctx)
  local pos = ctx and ctx.intent and ctx.intent.aim
  if not pos then return false end

  local id = World.SpawnPrefab("campfire", {
    x = pos.x, y = pos.y, z = pos.z,
    owner = actor,
    ttlSeconds = 1800,
    maxPerOwner = 1,
    validatePlacement = true,
    persist = true,
  })
  return id ~= nil
end

return M
```

The same Lua runs identically inside Studio Playtest and on dedicated game servers.
