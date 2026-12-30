local Greet = {}

function Greet:OnReady()
    self.entity:Connect("interacted", function(actor, action)
        if type(actor) ~= "string" or action ~= "greet" then return end
        local position = World.GetActorPosition(actor)
        if position then self.entity:FacePoint(position) end
        self.entity:PlayAnimationState("interact", { loop = false })
        Chat.Send(actor, self.props.message, "system")
    end)
end

return Greet
