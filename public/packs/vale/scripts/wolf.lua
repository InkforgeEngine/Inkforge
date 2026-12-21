-- public/packs/vale/scripts/wolf.lua
-- Server-side behaviour for the Briar Wolf enemy prefab.

local Session = require("core.Session")
local Vitals = require("core.Vitals")

local Wolf = {}

function Wolf:OnReady()
    self.actorId = "npc:" .. self.entity:GetId()
    if not self.entity:GetFaction() then
        self.entity:SetFaction("briar")
    end
    Vitals.Set(self.actorId, "health", 35)
    self._damageSub = Session.On("game.vitals.damaged", function(ctx)
        if not ctx or ctx.actorId ~= self.actorId then return end
        local attacker = ctx.source
        if type(attacker) ~= "string" or attacker == "" then return end
        local pos = self.entity:Position()
        local apos = World.GetActorPosition(attacker)
        if pos and apos then
            self.entity:FacePoint(apos)
            local dist = math.sqrt((apos.x - pos.x) ^ 2 + (apos.z - pos.z) ^ 2)
            if dist <= 6.5 then
                Vitals.Damage(attacker, 6, { source = self.actorId, damageType = "bite" })
                Audio.PlayAt(pos, 115, 0.18, { type = "square", volume = 0.1 })
            end
        end
    end, "wolf:" .. self.entity:GetId())
end

function Wolf:OnDestroy()
    if self._damageSub then
        Session.Off(self._damageSub)
        self._damageSub = nil
    end
end

return Wolf
