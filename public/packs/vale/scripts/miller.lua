-- public/packs/vale/scripts/miller.lua
-- Old Miller in the Old Mill region: recognizes cross-region progression via realm lore/items.

local Dialogue = require("core.Dialogue")

local Miller = {}

function Miller:OnReady()
    self.entity:Connect("interacted", function(actor)
        if type(actor) ~= "string" then return end
        local apos = World.GetActorPosition(actor)
        if apos then self.entity:FacePoint(apos) end
        Dialogue.Start(actor, "miller_welcome", self.entity:GetId())
    end)
end

return Miller
