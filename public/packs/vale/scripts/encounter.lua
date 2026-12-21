-- public/packs/vale/scripts/encounter.lua
-- Authored encounter trigger volume along the Briar Road.

local ActorMeta = require("core.ActorMeta")

local Encounter = {}

function Encounter:OnReady()
    self.lastSpawn = -999
    self.entity:Connect("entered", function(actor)
        if type(actor) ~= "string" then return end
        if not ActorMeta.HasLoreKey(actor, "quest.briar.accepted") then return end
        if ActorMeta.HasLoreKey(actor, "quest.briar.slain") then return end
        local def = World.GetEncounter("briar_ambush")
        local cooldown = def and tonumber(def.cooldown) or 5
        local now = Clock.now()
        if now - self.lastSpawn < cooldown then return end
        local pos = self.entity:Position()
        local existing = World.Query({
            x = pos.x,
            y = pos.y,
            z = pos.z,
            radius = 24,
            npc = "briar_wolf",
            kind = "entity",
        })
        if existing and #existing > 0 then return end
        self.lastSpawn = now
        local prefabId = (def and def.prefab) or "briar_wolf"
        local faction = (def and def.faction) or "briar"
        local ground = World.Terrain(pos.x, pos.z)
        World.SpawnPrefab(prefabId, {
            x = pos.x,
            y = ground and ground.y or pos.y,
            z = pos.z,
            faction = faction,
        })
    end)
end

return Encounter
