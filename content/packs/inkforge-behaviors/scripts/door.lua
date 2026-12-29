-- behaviors:scripts/door
-- Reusable stateful door, gate, and shutter behavior.
-- mode = "swing": rotates leafChild (or self) around Y using SetYaw(baseYaw + openAngle)
--                 and toggles optional colliderChild via Set("enabled", not open).
-- mode = "swap":  toggles closedChild / openChild via Set("enabled", ...).

local Session = require("core.Session")
local Inventory = require("core.Inventory")
local Items = require("core.Items")

local Door = {}

local STATE_ACTOR = "behaviors:doors"

local function strProp(props, key, fallback)
    local v = props and props[key]
    if type(v) == "string" then return v end
    return fallback
end

local function numProp(props, key, fallback)
    local v = tonumber(props and props[key])
    if v ~= nil then return v end
    return fallback
end

local function boolProp(props, key, fallback)
    if props and props[key] ~= nil then return props[key] == true end
    return fallback
end

local function itemName(itemId)
    local spec = Items.Get(itemId)
    return spec and spec.name or itemId
end

function Door:isUnlocked()
    if self._requiresItem == "" then return true end
    if self._unlockPermanent and PlayerData.World.Get(STATE_ACTOR, "unlocked:" .. self._key) == true then
        return true
    end
    return false
end

function Door:applyState()
    if self._mode == "swap" then
        if self._closedChild ~= "" then
            local closed = self.entity:Child(self._closedChild)
            if closed then closed:Set("enabled", not self._isOpen) end
        end
        if self._openChild ~= "" then
            local opened = self.entity:Child(self._openChild)
            if opened then opened:Set("enabled", self._isOpen) end
        end
    else
        local target = self._leafChild ~= "" and self.entity:Child(self._leafChild) or self.entity
        if target then
            local yaw = self._baseYaw + (self._isOpen and self._openAngle or 0)
            target:SetYaw(yaw)
        end
    end

    if self._colliderChild ~= "" then
        local col = self.entity:Child(self._colliderChild)
        if col then col:Set("enabled", not self._isOpen) end
    end

    if self._isOpen then
        self.entity:SetInteractions({ { id = "toggle", label = self._closeLabel } })
    elseif not self:isUnlocked() then
        self.entity:SetInteractions({ { id = "toggle", label = self._lockedLabel } })
    else
        self.entity:SetInteractions({ { id = "toggle", label = self._openLabel } })
    end
end

function Door:scheduleAutoClose()
    if self._timer then
        Clock.cancel(self._timer)
        self._timer = nil
    end
    if not self._isOpen or self._autoCloseSeconds <= 0 then return end
    self._timer = Clock.after(self._autoCloseSeconds, function()
        self._timer = nil
        if self._isOpen then
            self._isOpen = false
            PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, false)
            self:applyState()
            self.entity:EmitSignal("closed", "")
        end
    end)
end

function Door:OnReady()
    local p = self.props
    local pk = strProp(p, "persistKey", "")
    self._key = pk ~= "" and pk or self.entity:GetId()
    self._mode = strProp(p, "mode", "swing")
    self._leafChild = strProp(p, "leafChild", "")
    self._colliderChild = strProp(p, "colliderChild", "")
    self._closedChild = strProp(p, "closedChild", "")
    self._openChild = strProp(p, "openChild", "")
    self._openAngle = numProp(p, "openAngle", 95)
    self._startsOpen = boolProp(p, "startsOpen", false)
    self._autoCloseSeconds = math.max(0, numProp(p, "autoCloseSeconds", 0))
    self._requiresItem = strProp(p, "requiresItem", "")
    self._requiresCount = math.max(1, math.floor(numProp(p, "requiresCount", 1)))
    self._consumeItem = boolProp(p, "consumeItem", false)
    self._unlockPermanent = boolProp(p, "unlockPermanent", true)
    self._openLabel = strProp(p, "openLabel", "Open")
    self._closeLabel = strProp(p, "closeLabel", "Close")
    self._lockedLabel = strProp(p, "lockedLabel", "Locked")
    self._soundFreq = math.max(0, numProp(p, "soundFreq", 210))
    self._busy = false

    self.entity:DeclareSignal("opened")
    self.entity:DeclareSignal("closed")

    local target = (self._mode ~= "swap" and self._leafChild ~= "" and self.entity:Child(self._leafChild))
        or self.entity
    self._baseYaw = target:GetYaw() or 0

    local saved = PlayerData.World.Get(STATE_ACTOR, "open:" .. self._key)
    if type(saved) == "boolean" then
        self._isOpen = saved
    else
        self._isOpen = self._startsOpen
    end

    self:applyState()
    if self._isOpen and self._autoCloseSeconds > 0 then
        self:scheduleAutoClose()
    end

    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function Door:OnInteract(actor)
    if self._busy or not Session.IsAuthoritative() then return end
    self._busy = true

    if not self._isOpen and not self:isUnlocked() then
        if type(actor) ~= "string" or not Inventory.Has(actor, self._requiresItem, self._requiresCount) then
            local need = itemName(self._requiresItem)
            if type(actor) == "string" and actor ~= "" then
                Chat.Send(actor, "Requires " .. need .. ".", "system")
                GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
            end
            self._busy = false
            return
        end
        if self._consumeItem then
            local removed = Inventory.Remove(actor, self._requiresItem, self._requiresCount)
            if removed < self._requiresCount then
                self._busy = false
                return
            end
        end
        if self._unlockPermanent then
            PlayerData.World.Set(STATE_ACTOR, "unlocked:" .. self._key, true)
        end
        if type(actor) == "string" and actor ~= "" then
            Chat.Send(actor, "Unlocked with " .. itemName(self._requiresItem) .. ".", "system")
        end
    end

    self._isOpen = not self._isOpen
    PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, self._isOpen)
    self:applyState()
    if self._soundFreq > 0 then
        Audio.PlayAt(self.entity, self._soundFreq, 0.14, { gain = 0.08 })
    end
    if self._isOpen then
        self.entity:EmitSignal("opened", actor or "")
        self:scheduleAutoClose()
    else
        if self._timer then
            Clock.cancel(self._timer)
            self._timer = nil
        end
        self.entity:EmitSignal("closed", actor or "")
    end
    self._busy = false
end

function Door:OnDestroy()
    if self._timer then
        Clock.cancel(self._timer)
        self._timer = nil
    end
end

return Door
