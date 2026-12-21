local Signal = {}
Net.Expose({
    ServerMethods = { Toggle = {} },
    ClientMethods = { Changed = { STRING } },
    ServerProperties = { lit = BOOL },
})
local events = Net.Channel("world.events")
function Signal:OnReady()
    if Net.Get("lit") == nil then Net.Set("lit", false) end
    self.entity:Set("active", Net.Get("lit"))
    events:On("inspect", function(sender, data, reply)
        if reply then reply({ player=sender, lit=Net.Get("lit") }) end
    end)
end
function Signal:Toggle(sender)
    Net.Set("lit", not Net.Get("lit"))
    self.entity:Set("active", Net.Get("lit"))
    self.allClients:Changed(sender)
    events:Emit("announcement", { player=sender, lit=Net.Get("lit") })
end
return Signal
