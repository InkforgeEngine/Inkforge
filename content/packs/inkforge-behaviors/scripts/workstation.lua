-- behaviors:scripts/workstation
-- Reusable configurable crafting workstation behavior.
-- Registers with core.Crafting.RegisterStation when stationTag is set.
-- Supports either a registered Crafting recipeId or direct scalar input->output crafting.

local Session = require("core.Session")
local Crafting = require("core.Crafting")
local Inventory = require("core.Inventory")
local Items = require("core.Items")

local Workstation = {}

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

local function itemName(itemId)
    local spec = Items.Get(itemId)
    return spec and spec.name or itemId
end

function Workstation:OnReady()
    local p = self.props
    self._stationTag = strProp(p, "stationTag", "")
    self._recipeId = strProp(p, "recipeId", "")
    self._craftLabel = strProp(p, "craftLabel", "Craft")
    self._inputItem = strProp(p, "inputItem", "")
    self._inputCount = math.max(1, math.floor(numProp(p, "inputCount", 1)))
    self._outputItem = strProp(p, "outputItem", "")
    self._outputCount = math.max(1, math.floor(numProp(p, "outputCount", 1)))
    self._requiredToolItem = strProp(p, "requiredToolItem", "")
    self._soundFreq = math.max(0, numProp(p, "soundFreq", 392))
    self._feedbackText = strProp(p, "feedbackText", "")
    self._busy = false

    self.entity:DeclareSignal("crafted")

    if self._stationTag ~= "" and Crafting and Crafting.RegisterStation then
        Crafting.RegisterStation(self.entity:GetId(), self._stationTag, { entity = self.entity })
    end

    self.entity:SetInteractions({ { id = "craft", label = self._craftLabel } })
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function Workstation:OnInteract(actor)
    if self._busy or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    self._busy = true

    if self._requiredToolItem ~= "" and not Inventory.Has(actor, self._requiredToolItem, 1) then
        local need = itemName(self._requiredToolItem)
        Chat.Send(actor, "Requires " .. need .. ".", "system")
        GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
        self._busy = false
        return
    end

    if self._recipeId ~= "" and Crafting and Crafting.GetRecipe and Crafting.GetRecipe(self._recipeId) then
        local ok, result = Crafting.Craft(actor, self._recipeId, {
            station = self._stationTag ~= "" and self._stationTag or nil,
        })
        if not ok then
            local msg = tostring(result or "Cannot craft right now.")
            Chat.Send(actor, msg, "system")
            GUI.Feedback(msg, { kind = "info", actorId = actor })
            self._busy = false
            return
        end
        if self._soundFreq > 0 then
            Audio.PlayAt(self.entity, self._soundFreq, 0.18, { gain = 0.08 })
        end
        local msg = self._feedbackText ~= "" and self._feedbackText or "Crafted item."
        Chat.Send(actor, msg, "system")
        GUI.Feedback(msg, { kind = "info", actorId = actor })
        self.entity:EmitSignal("crafted", actor)
        self._busy = false
        return
    end

    if self._outputItem == "" then
        Chat.Send(actor, "No recipe configured on this workstation.", "system")
        self._busy = false
        return
    end

    if self._inputItem ~= "" and not Inventory.Has(actor, self._inputItem, self._inputCount) then
        local need = itemName(self._inputItem)
        Chat.Send(actor, "Requires " .. tostring(self._inputCount) .. "x " .. need .. ".", "system")
        GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
        self._busy = false
        return
    end

    if self._inputItem ~= "" then
        local removed = Inventory.Remove(actor, self._inputItem, self._inputCount)
        if removed < self._inputCount then
            self._busy = false
            return
        end
    end

    local added, overflow = Inventory.Add(actor, self._outputItem, self._outputCount)
    if overflow > 0 or added <= 0 then
        if added > 0 then Inventory.Remove(actor, self._outputItem, added) end
        if self._inputItem ~= "" then Inventory.Add(actor, self._inputItem, self._inputCount) end
        Chat.Send(actor, "Inventory full.", "system")
        GUI.Feedback("Inventory full", { kind = "info", actorId = actor })
        self._busy = false
        return
    end

    if self._soundFreq > 0 then
        Audio.PlayAt(self.entity, self._soundFreq, 0.18, { gain = 0.08 })
    end
    local outName = itemName(self._outputItem)
    local msg = self._feedbackText ~= "" and self._feedbackText
        or ("Crafted " .. outName .. (added > 1 and (" x" .. tostring(added)) or "") .. ".")
    Chat.Send(actor, msg, "system")
    GUI.Feedback(msg, { kind = "info", actorId = actor })
    self.entity:EmitSignal("crafted", actor)
    self._busy = false
end

return Workstation
