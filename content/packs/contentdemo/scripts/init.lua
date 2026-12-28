-- content/packs/contentdemo/scripts/init.lua
-- Demonstration bootstrap: initializes core modules and registers sample loot tables.
-- Loot tables and item definitions are demo project content, not part of the asset packs.

local Vitals = require("core.Vitals")
local ActorMeta = require("core.ActorMeta")
local WorldEvents = require("core.WorldEvents")
local Inventory = require("core.Inventory")
local Loot = require("core.Loot")

local M = {}

function M:OnInit()
    Vitals.Init({ scope = "realm" })
    Vitals.RegisterPool({ id = "health", max = 100, initial = 100, isHealth = true })
    ActorMeta.Init({ scope = "realm" })
    WorldEvents.Init({ scope = "realm", reactive = true })
    Inventory.Init({ scope = "realm" })

    Loot.RegisterTable("contentdemo:loot/chest", {
        rolls = 2,
        entries = {
            { id = "fp_coin", weight = 4, min = 5, max = 15 },
            { id = "fp_fortifying_tonic", weight = 3, min = 1, max = 2 },
            { id = "fp_scroll", weight = 1, min = 1, max = 1 },
        },
    })
    Loot.RegisterTable("contentdemo:loot/strongbox", {
        rolls = 1,
        entries = {
            { id = "fp_coin", weight = 1, min = 20, max = 40 },
        },
    })
    Loot.RegisterTable("contentdemo:loot/bookshelf", {
        rolls = 1,
        entries = {
            { id = "fp_scroll", weight = 1, min = 1, max = 1 },
        },
    })
    Loot.RegisterTable("contentdemo:loot/supply_crate", {
        rolls = 2,
        entries = {
            { id = "mv_timber", weight = 4, min = 2, max = 6 },
            { id = "mv_roof_tile", weight = 2, min = 1, max = 3 },
        },
    })
end

return M
