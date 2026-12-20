return {
    OnReady = function(self)
        self.entity:Connect("interacted", function()
            if self.entity:Get("active") then return end
            self.entity:Set("active", true)
            print("Beacon on")
            Clock.after(self.props.seconds, function()
                self.entity:Set("active", false)
                print("Beacon off")
            end)
        end)
    end
}
