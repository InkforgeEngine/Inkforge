-- behaviors:scripts/light_fixture
-- Reusable toggleable environmental light fixture behavior.
-- Toggles target entity's "light" color property and persists state in PlayerData.World.

local Session = require("core.Session")
local Inventory = require("core.Inventory")
local Items = require("core.Items")

local LightFixture = {}

local STATE_ACTOR = "behaviors:lights"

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

function LightFixture:applyState()
    local target = self._lightChild ~= "" and self.entity:Child(self._lightChild) or self.entity
    if target then
        target:Set("light", self._lit and self._lightColor or "")
        target:Set("lightOffsetX", self._lightOffsetX)
        target:Set("lightOffsetY", self._lightOffsetY)
        target:Set("lightOffsetZ", self._lightOffsetZ)
    end
    local label = self._lit and self._labelOff or self._labelOn
    self.entity:SetInteractions({ { id = "toggle", label = label } })
end

function LightFixture:OnReady()
    local p = self.props
    local pk = strProp(p, "persistKey", "")
    self._key = pk ~= "" and pk or self.entity:GetId()
    self._lightColor = strProp(p, "lightColor", "#ffaa55")
    self._startsLit = boolProp(p, "startsLit", true)
    self._lightChild = strProp(p, "lightChild", "")
    self._lightOffsetX = numProp(p, "lightOffsetX", 0)
    self._lightOffsetY = numProp(p, "lightOffsetY", 1.8)
    self._lightOffsetZ = numProp(p, "lightOffsetZ", 0)
    self._labelOn = strProp(p, "labelOn", "Light")
    self._labelOff = strProp(p, "labelOff", "Extinguish")
    self._requiresItem = strProp(p, "requiresItem", "")
    self._consumeItem = boolProp(p, "consumeItem", false)
    self._soundFreq = math.max(0, numProp(p, "soundFreq", 310))

    self.entity:DeclareSignal("lit")
    self.entity:DeclareSignal("extinguished")

    local saved = PlayerData.World.Get(STATE_ACTOR, "lit:" .. self._key)
    if type(saved) == "boolean" then
        self._lit = saved
    else
        self._lit = self._startsLit
    end

    self:applyState()
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function LightFixture:OnInteract(actor)
    if not Session.IsAuthoritative() then return end

    if not self._lit and self._requiresItem ~= "" then
        if type(actor) ~= "string" or not Inventory.Has(actor, self._requiresItem, 1) then
            local need = itemName(self._requiresItem)
            if type(actor) == "string" and actor ~= "" then
                Chat.Send(actor, "Requires " .. need .. ".", "system")
                GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
            end
            return
        end
        if self._consumeItem then
            Inventory.Remove(actor, self._requiresItem, 1)
        end
    end

    self._lit = not self._lit
    PlayerData.World.Set(STATE_ACTOR, "lit:" .. self._key, self._lit)
    self:applyState()
    if self._soundFreq > 0 then
        Audio.PlayAt(self.entity, self._soundFreq, 0.1, { gain = 0.06 })
    end
    self.entity:EmitSignal(self._lit and "lit" or "extinguished", actor or "")
end

return LightFixture
