-- content/packs/contentdemo/scripts/anim_trigger.lua
-- Reusable data-driven behaviour that triggers an explicit semantic animation
-- state on interaction, interrupting and later restoring automatic locomotion.
-- Props (scalar only):
--   actionState (string, default "wave")
--   label (string, default "Greet")
--   loop (boolean, default false)
--   durationSec (number, optional)

local Session = require("core.Session")

local AnimTrigger = {}

function AnimTrigger:OnReady()
    self._actionState = tostring((self.props and self.props.actionState) or "wave")
    self._label = tostring((self.props and self.props.label) or "Greet")
    self._loop = self.props and self.props.loop == true
    local dur = self.props and tonumber(self.props.durationSec)
    self._durationSec = (dur and dur > 0) and dur or nil
    self._playing = false

    self.entity:SetInteractions({ { id = "animate", label = self._label } })
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
    self.entity:Connect("animation_complete", function()
        if self._playing and not self._loop then
            self._playing = false
            self.entity:SetInteractions({ { id = "animate", label = self._label } })
        end
    end)
end

function AnimTrigger:OnInteract(_actor)
    if not Session.IsAuthoritative() then return end
    if self._loop and self._playing then
        self._playing = false
        self.entity:StopAnimation()
        self.entity:SetInteractions({ { id = "animate", label = self._label } })
        return
    end
    self._playing = true
    local opts = { loop = self._loop }
    if self._durationSec then opts.durationSec = self._durationSec end
    self.entity:PlayAnimationState(self._actionState, opts)
    if self._loop then
        self.entity:SetInteractions({ { id = "animate", label = "Stop" } })
    end
end

return AnimTrigger
