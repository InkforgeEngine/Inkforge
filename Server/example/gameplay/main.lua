-- Server/example/gameplay/main.lua
-- Example world-level entry point (audience = "shared").
-- Uses the same code in Studio local Playtest and on dedicated game servers.

local Session = require("core.Session")
local ActorMeta = require("core.ActorMeta")
local WorldEvents = require("core.WorldEvents")
local NpcBridge = require("core.NpcBridge")
local Stats = require("core.Stats")
local Vitals = require("core.Vitals")
local StatusEffects = require("core.StatusEffects")
local Progression = require("core.Progression")
local Inventory = require("core.Inventory")
local Containers = require("core.Containers")

local Main = {}

function Main:OnWorldReady(zoneId, zoneName)
  Session.Init()
  ActorMeta.Init({ scope = "realm" })
  WorldEvents.Init({ scope = "realm" })
  NpcBridge.Init()
  Stats.Init({ scope = "realm" })
  Vitals.Init({ scope = "realm" })
  StatusEffects.Init({ scope = "realm" })
  Progression.Init()
  Inventory.Init({ scope = "realm" })

  ServerOnly(function()
    -- Example world-local chest container (persists only in this world).
    Containers.Open("supply_crate_01", { capacity = 8, scope = "world" })

    -- Example storylet triggered reactively when relationship with scout reaches 3.
    WorldEvents.Register({
      id = "scout_trust",
      name = "Trusted by the Scout",
      tags = { "story", "social" },
      active = true,
      autoTrigger = true,
      conditions = {
        { type = "relationship", name = "npc:scout", op = ">=", value = 3 },
      },
      action = function(actorId)
        ActorMeta.SetLoreKey(actorId, "knows_ridge_path", true)
        Inventory.Add(actorId, "beacon_token", 1)
        Progression.Award(actorId, "exploration", 30, "scout_trust")
      end,
    })

    World.Log("Gameplay ready in " .. tostring(zoneName) .. " (" .. tostring(zoneId) .. ")")
  end)

  ClientOnly(function()
    Session.RequestInitialSync()
  end)
end

function Main:OnPlayerJoined(actorId)
  ServerOnly(function()
    Stats.EnsureDefaults(actorId)
    Inventory.EnsureActor(actorId)
  end)
end

function Main:OnWorldUnloading()
  Inventory.Shutdown()
  StatusEffects.Shutdown()
  Vitals.Shutdown()
  Stats.Shutdown()
  Progression.Shutdown()
  NpcBridge.Shutdown()
  WorldEvents.Shutdown()
  ActorMeta.Shutdown()
  Session.Shutdown()
end

return Main
