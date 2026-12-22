-- public/packs/vale/scripts/camp.lua
-- Entity behaviour for deployed campfires and tents (rest & owner pack-up).

local Inventory = require("core.Inventory")
local Vitals = require("core.Vitals")

local Camp = {}

function Camp:OnReady()
    self.entity:Connect("interacted", function(actor, action)
        if type(actor) ~= "string" then return end
        if action == "pack" then
            local owner = World.GetEntityOwner(self.entity)
            if owner and owner ~= "" and owner ~= actor then
                Chat.Send(actor, "Only the owner can pack this up.", "system")
                GUI.Feedback("Only the owner can pack this up", { kind = "info", actorId = actor })
                return
            end
            local kit = (self.props and self.props.kit) or "campfire_kit"
            Inventory.Add(actor, kit, 1)
            Chat.Send(actor, "Packed up camp gear.", "system")
            self.entity:Destroy()
            return
        end

        -- Default / 'rest' interaction: refresh inactivity timer and restore health.
        local maxHp = Vitals.GetMax(actor, "health")
        if maxHp and maxHp > 0 then
            Vitals.Set(actor, "health", maxHp)
        end
        World.TouchEntity(self.entity)
        Chat.Send(actor, "You rest by the camp and feel restored.", "system")
        GUI.Feedback("Restored by camp", { kind = "info", actorId = actor })
    end)
end

return Camp
