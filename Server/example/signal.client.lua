local Signal = {}
Net.Expose({
    ServerMethods = { Toggle = {} },
    ClientMethods = { Changed = { STRING } },
    ServerProperties = { lit = BOOL },
})
local events = Net.Channel("world.events")
function Signal:OnReady()
    self.entity:Connect("interacted", function()
        self.server:Toggle()
        events:Request("inspect", {}, function(result, err)
            if result then print("Confirmed", result.player, result.lit) end
        end)
    end)
    events:On("announcement", function(sender, data)
        print("Signal changed", data.player, data.lit)
    end)
end
function Signal:Changed(sender, player)
    print("Activated by", player)
end
function Signal:OnProperty(name, value)
    if name=="lit" then self.entity:Set("active",value) end
end
return Signal
