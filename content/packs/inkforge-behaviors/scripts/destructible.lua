-- behaviors:scripts/destructible
-- Reusable damageable & salvageable multi-state object behavior.
-- Supports 2-state (intact/broken) or 3-state (intact/cracked/broken) child mesh swaps,
-- combat damage via Vitals + Factions, direct interaction break/salvage, optional repair,
-- and world-scoped persistence in PlayerData.World.

local Session = require("core.Session")
local Vitals = require("core.Vitals")
local Inventory = require("core.Inventory")
local Items = require("core.Items")

local Destructible = {}

local STATE_ACTOR = "behaviors:destructibles"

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

function Destructible:visualState()
    if self._salvaged then return "none" end
    if self._hp <= 0 then return "broken" end
    if self._crackedChild ~= "" and self._hp <= self._maxHp * self._crackedRatio then
        return "cracked"
    end
    return "intact"
end

function Destructible:persistState()
    PlayerData.World.Set(STATE_ACTOR, "hp:" .. self._key, self._hp)
    PlayerData.World.Set(STATE_ACTOR, "salvaged:" .. self._key, self._salvaged)
end

function Destructible:applyVisualAndInteractions()
    local state = self:visualState()
    if self._intactChild ~= "" then
        local c = self.entity:Child(self._intactChild)
        if c then c:Set("enabled", state == "intact") end
    end
    if self._crackedChild ~= "" then
        local c = self.entity:Child(self._crackedChild)
        if c then c:Set("enabled", state == "cracked") end
    end
    if self._brokenChild ~= "" then
        local c = self.entity:Child(self._brokenChild)
        if c then c:Set("enabled", state == "broken") end
    end

    local interactions = {}
    if state == "intact" or state == "cracked" then
        if self._allowInteractBreak then
            interactions[#interactions + 1] = { id = "break", label = self._breakLabel }
        end
        if self._allowRepair and state == "cracked" and self._repairItem ~= "" then
            interactions[#interactions + 1] = { id = "repair", label = self._repairLabel }
        end
    elseif state == "broken" then
        if self._brokenSalvageItem ~= "" or self._salvageItem ~= "" then
            interactions[#interactions + 1] = { id = "salvage", label = self._salvageLabel }
        end
        if self._allowRepair and self._repairItem ~= "" then
            interactions[#interactions + 1] = { id = "repair", label = self._repairLabel }
        end
    end
    self.entity:SetInteractions(interactions)
end

function Destructible:scheduleRespawn(delaySec)
    if self._timer then Clock.cancel(self._timer) end
    self._timer = Clock.after(math.max(0.05, delaySec), function()
        self._timer = nil
        self._hp = self._maxHp
        self._salvaged = false
        self:persistState()
        if self._vitalsId then
            Vitals.Set(self._vitalsId, "health", math.min(self._maxHp, Vitals.GetMax(self._vitalsId, "health") or self._maxHp))
        end
        self:applyVisualAndInteractions()
    end)
end

function Destructible:applyDamage(amount, actor)
    if self._salvaged or self._hp <= 0 then return end
    local prev = self:visualState()
    self._hp = math.max(0, self._hp - math.max(1, amount))
    local nextState = self:visualState()
    self:persistState()

    if self._soundFreq > 0 then
        Audio.PlayAt(self.entity, self._soundFreq, 0.14, { gain = 0.09 })
    end

    if nextState == "broken" and prev ~= "broken" then
        self.entity:EmitSignal("broken", actor or "")
        if self._salvageItem ~= "" and type(actor) == "string" and actor ~= "" then
            local added = Inventory.Add(actor, self._salvageItem, self._salvageCount)
            if added > 0 then
                Chat.Send(actor, "Recovered " .. itemName(self._salvageItem) .. (added > 1 and (" x" .. tostring(added)) or "") .. ".", "system")
            end
        end
        if self._brokenChild == "" and self._brokenSalvageItem == "" then
            self._salvaged = true
            self:persistState()
            if self._respawnSeconds > 0 then self:scheduleRespawn(self._respawnSeconds) end
        end
    elseif nextState == "cracked" and prev == "intact" then
        self.entity:EmitSignal("cracked", actor or "")
    end

    self:applyVisualAndInteractions()
end

function Destructible:OnReady()
    local p = self.props
    local pk = strProp(p, "persistKey", "")
    self._key = pk ~= "" and pk or self.entity:GetId()
    self._intactChild = strProp(p, "intactChild", "")
    self._crackedChild = strProp(p, "crackedChild", "")
    self._brokenChild = strProp(p, "brokenChild", "")
    self._maxHp = math.max(1, math.floor(numProp(p, "maxHp", 30)))
    self._crackedRatio = math.max(0.05, math.min(0.95, numProp(p, "crackedRatio", 0.5)))
    self._hostileFaction = strProp(p, "hostileFaction", "destructible")
    self._hitDamage = math.max(1, numProp(p, "hitDamage", 15))
    self._allowInteractBreak = boolProp(p, "allowInteractBreak", true)
    self._breakLabel = strProp(p, "breakLabel", "Break")
    self._salvageLabel = strProp(p, "salvageLabel", "Salvage")
    self._repairLabel = strProp(p, "repairLabel", "Repair")
    self._salvageItem = strProp(p, "salvageItem", "")
    self._salvageCount = math.max(1, math.floor(numProp(p, "salvageCount", 1)))
    self._brokenSalvageItem = strProp(p, "brokenSalvageItem", "")
    self._brokenSalvageCount = math.max(1, math.floor(numProp(p, "brokenSalvageCount", 1)))
    self._requiredToolItem = strProp(p, "requiredToolItem", "")
    self._allowRepair = boolProp(p, "allowRepair", false)
    self._repairItem = strProp(p, "repairItem", "")
    self._repairCount = math.max(1, math.floor(numProp(p, "repairCount", 1)))
    self._respawnSeconds = math.max(0, numProp(p, "respawnSeconds", 0))
    self._soundFreq = math.max(0, numProp(p, "soundFreq", 165))
    self._vitalsId = "npc:" .. self.entity:GetId()
    self._busy = false

    self.entity:DeclareSignal("cracked")
    self.entity:DeclareSignal("broken")
    self.entity:DeclareSignal("salvaged")
    self.entity:DeclareSignal("repaired")

    if self._hostileFaction ~= "" then
        self.entity:SetFaction(self._hostileFaction)
        if Factions and Factions.SetHostile then
            Factions.SetHostile("player", self._hostileFaction, true)
        end
    end

    local savedHp = PlayerData.World.Get(STATE_ACTOR, "hp:" .. self._key)
    self._hp = type(savedHp) == "number" and math.max(0, math.min(self._maxHp, savedHp)) or self._maxHp
    self._salvaged = PlayerData.World.Get(STATE_ACTOR, "salvaged:" .. self._key) == true

    local poolMax = Vitals.GetMax(self._vitalsId, "health")
    if type(poolMax) == "number" and poolMax > 0 then
        Vitals.Set(self._vitalsId, "health", math.min(self._hp > 0 and self._hp or 0, poolMax))
    end

    self._onDamaged = function(ctx)
        if not ctx or ctx.actorId ~= self._vitalsId then return end
        local dmg = tonumber(ctx.amount) or tonumber(ctx.damage) or 0
        if dmg > 0 and not self._busy then
            self:applyDamage(dmg, ctx.source)
        end
    end
    Session.On("game.vitals.damaged", self._onDamaged)

    self:applyVisualAndInteractions()
    if self._salvaged and self._respawnSeconds > 0 then
        self:scheduleRespawn(self._respawnSeconds)
    end

    self.entity:Connect("interacted", function(actor, actionId)
        self:OnInteract(actor, actionId)
    end)
end

function Destructible:OnInteract(actor, actionId)
    if self._busy or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    self._busy = true

    if actionId == "repair" and self._allowRepair and self._repairItem ~= "" then
        if not Inventory.Has(actor, self._repairItem, self._repairCount) then
            local need = itemName(self._repairItem)
            Chat.Send(actor, "Requires " .. need .. " to repair.", "system")
            GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
            self._busy = false
            return
        end
        Inventory.Remove(actor, self._repairItem, self._repairCount)
        self._hp = self._maxHp
        self._salvaged = false
        self:persistState()
        local poolMax = Vitals.GetMax(self._vitalsId, "health")
        if type(poolMax) == "number" and poolMax > 0 then
            Vitals.Set(self._vitalsId, "health", math.min(self._maxHp, poolMax))
        end
        Chat.Send(actor, "Repaired.", "system")
        GUI.Feedback("Repaired", { kind = "info", actorId = actor })
        self.entity:EmitSignal("repaired", actor)
        self:applyVisualAndInteractions()
        self._busy = false
        return
    end

    if actionId == "salvage" and self:visualState() == "broken" then
        local item = self._brokenSalvageItem ~= "" and self._brokenSalvageItem or self._salvageItem
        local qty = self._brokenSalvageItem ~= "" and self._brokenSalvageCount or self._salvageCount
        if item ~= "" then
            local added, overflow = Inventory.Add(actor, item, qty)
            if overflow > 0 or added <= 0 then
                if added > 0 then Inventory.Remove(actor, item, added) end
                Chat.Send(actor, "Inventory full.", "system")
                self._busy = false
                return
            end
            local name = itemName(item)
            Chat.Send(actor, "Salvaged " .. name .. (added > 1 and (" x" .. tostring(added)) or "") .. ".", "system")
            GUI.Feedback("Salvaged " .. name, { kind = "info", actorId = actor })
        end
        self._salvaged = true
        self:persistState()
        self.entity:EmitSignal("salvaged", actor)
        self:applyVisualAndInteractions()
        if self._respawnSeconds > 0 then self:scheduleRespawn(self._respawnSeconds) end
        self._busy = false
        return
    end

    if actionId == "break" and self._allowInteractBreak and self._hp > 0 then
        if self._requiredToolItem ~= "" and not Inventory.Has(actor, self._requiredToolItem, 1) then
            local need = itemName(self._requiredToolItem)
            Chat.Send(actor, "Requires " .. need .. ".", "system")
            GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
            self._busy = false
            return
        end
        self:applyDamage(self._hitDamage, actor)
    end

    self._busy = false
end

function Destructible:OnDestroy()
    if self._onDamaged then
        Session.Off("game.vitals.damaged", self._onDamaged)
        self._onDamaged = nil
    end
    if self._timer then
        Clock.cancel(self._timer)
        self._timer = nil
    end
end

return Destructible
