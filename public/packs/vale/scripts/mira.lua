-- public/packs/vale/scripts/mira.lua
-- Warden Mira: questgiver conversation and repeatable encounter trigger in Amberwind Vale.

local ActorMeta = require("core.ActorMeta")
local Dialogue = require("core.Dialogue")

local Mira = {}

local function liveWolves()
    return World.Query({
        npc = "briar_wolf",
        radius = 120,
        kind = "entity",
    }) or {}
end

function Mira:SpawnWolf()
    if #liveWolves() > 0 then return end
    local pos = self.entity:Position()
    local spawnX = (pos and pos.x or 82) + 4
    local spawnZ = (pos and pos.z or 90) - 4
    local ground = World.Terrain(spawnX, spawnZ)
    World.SpawnPrefab("briar_wolf", {
        x = spawnX,
        y = ground and ground.y or (pos and pos.y or 2),
        z = spawnZ,
        yaw = 180,
        faction = "briar",
    })
end

function Mira:OnReady()
    self.entity:Connect("spawn_wolf", function()
        self:SpawnWolf()
    end)
    self.entity:Connect("interacted", function(actor)
        if type(actor) ~= "string" then return end
        local apos = World.GetActorPosition(actor)
        if apos then self.entity:FacePoint(apos) end
        if ActorMeta.HasLoreKey(actor, "quest.briar.completed") then
            Dialogue.Start(actor, "mira_after", self.entity:GetId())
        elseif ActorMeta.HasLoreKey(actor, "quest.briar.accepted") then
            Dialogue.Start(actor, "mira_return", self.entity:GetId())
        else
            Dialogue.Start(actor, "mira_watch", self.entity:GetId())
        end
    end)
end

return Mira
