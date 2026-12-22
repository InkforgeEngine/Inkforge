-- public/packs/vale/scripts/init.lua
-- Authoritative world bootstrap for Amberwind Vale and connected regions.

local Session = require("core.Session")
local Vitals = require("core.Vitals")
local ActorMeta = require("core.ActorMeta")
local WorldEvents = require("core.WorldEvents")
local Inventory = require("core.Inventory")
local Dialogue = require("core.Dialogue")
local Journal = require("core.Journal")

local M = {}

local function ensurePlayerHealth(actorId)
    if type(actorId) ~= "string" or actorId:sub(1, 4):lower() == "npc:" then return end
    if Vitals.Get(actorId, "health") <= 0 then
        Vitals.Set(actorId, "health", Vitals.GetMax(actorId, "health"))
    end
end

function M:OnInit()
    Vitals.Init({ scope = "realm" })
    Vitals.RegisterPool({ id = "health", max = 100, initial = 100, isHealth = true })
    ActorMeta.Init({ scope = "realm" })
    WorldEvents.Init({ scope = "realm", reactive = true })

    WorldEvents.Register({
        id = "vale_briar_start",
        name = "Briar Road Hunt Accepted",
        tags = { "quest", "vale" },
        repeatable = true,
    })

    WorldEvents.Register({
        id = "vale_briar_complete",
        name = "Briar Road Cleared",
        tags = { "quest", "vale" },
        repeatable = true,
    })

    Dialogue.RegisterAction("reset_briar_hunt", function(actor)
        ActorMeta.ClearLoreKey(actor, "quest.briar.completed")
        ActorMeta.ClearLoreKey(actor, "quest.briar.slain")
        ActorMeta.SetLoreKey(actor, "quest.briar.accepted", true)
        WorldEvents.TriggerEvent(actor, "vale_briar_start", true, true)
    end)

    -- Register server-side Lua chat commands.
    Chat.RegisterCommand("me", function(sender, _args, rawArgs)
        if rawArgs == "" then
            Chat.Send(sender, "Usage: /me <action>", "system")
            return
        end
        Chat.Broadcast(rawArgs, "emote", sender)
    end, { description = "Perform an emote", usage = "<action>" })

    Chat.RegisterCommand("roll", function(sender, args)
        local sides = tonumber(args[1]) or 100
        sides = math.max(2, math.min(10000, math.floor(sides)))
        local n = math.random(1, sides)
        Chat.Broadcast(sender .. " rolled " .. n .. " (1-" .. sides .. ")", "system")
    end, { description = "Roll a die", usage = "[sides]" })

    Chat.RegisterCommand("who", function(sender)
        local nearby = World.Query({ radius = 1000, kind = "player" }) or {}
        Chat.Send(sender, "Adventurers nearby: " .. tostring(math.max(1, #nearby)), "system")
    end, { description = "Show players in this zone" })

    Chat.RegisterCommand("camp", function(sender)
        local fires = World.CountOwned(sender, "campfire")
        local tents = World.CountOwned(sender, "tent")
        Chat.Send(sender, "Active camp gear — Campfires: " .. fires .. ", Tents: " .. tents, "system")
    end, { description = "Check your active camp deployables" })

    -- Authoritative death handler: reward the killer and advance narrative state.
    Session.On("game.vitals.died", function(ctx)
        if not ctx or type(ctx.actorId) ~= "string" then return end
        local entityId = ctx.actorId:match("^npc:(.+)$")
        if not entityId then return end
        local ent = World.GetEntity(entityId)
        if not ent or not ent:HasTag("briar") then return end

        local killer = ctx.source
        if type(killer) == "string" and killer ~= "" and killer:sub(1, 4):lower() ~= "npc:" then
            Inventory.Add(killer, "wolf_pelt", 1)
            Inventory.Add(killer, "shard", 2)
            ActorMeta.SetLoreKey(killer, "quest.briar.slain", true)
            GUI.Feedback("Obtained Briar Wolf Pelt", { kind = "info", actorId = killer })
            Audio.PlayTone(520, 0.22, { type = "triangle", volume = 0.08 })
            Journal.Sync(killer)
        end

        Clock.after(0.2, function()
            local live = World.GetEntity(entityId)
            if live then live:Destroy() end
        end)
    end, "vale_init")
end

function M:OnPlayerJoined(actorId)
    ensurePlayerHealth(actorId)
    Journal.Sync(actorId)
end

return M
