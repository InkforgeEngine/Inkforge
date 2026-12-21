-- Server/example/gameplay/init.lua
-- Example pre-world initialization (runs before entities & behaviours attach).
local Init = {}

function Init:OnInit()
  ServerOnly(function()
    local Stats = require("core.Stats")
    local Vitals = require("core.Vitals")
    local Progression = require("core.Progression")
    local Items = require("core.Items")
    local Loot = require("core.Loot")

    Stats.RegisterStat({ name = "max_hp", default = 100, min = 1, max = 1000 })
    Stats.RegisterStat({ name = "agility", default = 5, min = 0 })

    Vitals.RegisterPool({ id = "hp", max = 100, maxStat = "max_hp", initial = 100, isHealth = true })

    Progression.RegisterTrack({
      id = "exploration",
      name = "Exploration",
      thresholds = { 25, 75, 150 },
      statModifiersPerLevel = { agility = 2 },
    })

    Items.Register({
      id = "field_ration",
      name = "Field Ration",
      maxStack = 16,
      tags = { "food", "consumable" },
    })

    Items.Register({
      id = "beacon_token",
      name = "Beacon Token",
      maxStack = 10,
      tags = { "quest" },
    })

    Loot.RegisterTable("scout_cache", {
      rolls = 2,
      entries = {
        { id = "field_ration", weight = 3, min = 1, max = 2 },
        { id = "beacon_token", weight = 1, min = 1, max = 1 },
      },
    })

    AI.RegisterSituation({
      id = "near_water",
      name = "Wading",
      priority = 40,
      minDuration = 0.5,
      cooldown = 10,
      when = { fact = "world.submerged", op = "==", value = true },
      appraisal = { enter = { excitement = 0.1, boredom = -0.2 } },
    })

    AI.RegisterDialoguePool({
      id = "scout_greeting",
      triggers = { "stimulus:player_greet" },
      priority = 50,
      cooldown = 6,
      speakerCooldown = 4,
      lines = {
        { key = "warm", text = "Good to see you again, {target}!", tone = "friendly", condition = { fact = "social.relationship", op = ">=", value = 3 } },
        { key = "neutral", text = "{speaker} reporting in from {zone}.", tone = "neutral" },
      },
    })
  end)
end

return Init
