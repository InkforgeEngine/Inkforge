-- behaviors:scripts/container
-- Reusable openable, lockable, lootable, persistent container behavior.
-- Supports native glTF hold animations (openAnim/closeAnim/openedAnim/closedAnim)
-- and child mesh swapping (fullChild/emptyChild). All state persists in PlayerData.World.

local Session = require("core.Session")
local Containers = require("core.Containers")
local Inventory = require("core.Inventory")
local Items = require("core.Items")
local Loot = require("core.Loot")
local ActorMeta = require("core.ActorMeta")
local Journal = require("core.Journal")

local Container = {}

local STATE_ACTOR = "behaviors:containers"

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

local function aggregate(slots)
    local totals = {}
    for _, slot in pairs(slots or {}) do
        if type(slot) == "table" and type(slot.id) == "string" and (tonumber(slot.count) or 0) > 0 then
            totals[slot.id] = (totals[slot.id] or 0) + math.floor(tonumber(slot.count) or 0)
        end
    end
    local ids = {}
    for id in pairs(totals) do ids[#ids + 1] = id end
    table.sort(ids)
    return totals, ids
end

function Container:applyChildren(hasItems)
    if self._fullChild ~= "" then
        local full = self.entity:Child(self._fullChild)
        if full then full:Set("enabled", hasItems) end
    end
    if self._emptyChild ~= "" then
        local empty = self.entity:Child(self._emptyChild)
        if empty then empty:Set("enabled", not hasItems) end
    end
end

function Container:playPose(clipName)
    if type(clipName) == "string" and clipName ~= "" then
        self.entity:PlayAnimation(clipName, { loop = false, onComplete = "hold" })
    end
end

function Container:hasItems()
    local slots = Containers.GetSlots(self._containerId)
    local _, ids = aggregate(slots)
    return #ids > 0
end

function Container:isUnlocked()
    if self._requiresItem == "" then return true end
    if self._consumeItem and PlayerData.World.Get(STATE_ACTOR, "unlocked:" .. self._key) == true then
        return true
    end
    return false
end

function Container:updatePresentation()
    local filled = self:hasItems()
    self:applyChildren(filled)
    if self._toggleOpenClose and self._isOpen then
        self.entity:SetInteractions({ { id = "close", label = self._closeLabel } })
        return
    end
    if not self:isUnlocked() then
        self.entity:SetInteractions({ { id = "open", label = self._lockedLabel } })
        return
    end
    local label = filled and self._label or self._emptyLabel
    self.entity:SetInteractions({ { id = "open", label = label } })
end

function Container:seed()
    if self._seeded then return true end
    if self._lootTable ~= "" then
        if not Loot.GetTable(self._lootTable) then
            return false, "Loot table unavailable: " .. self._lootTable
        end
        Loot.GrantToContainer(self._containerId, self._lootTable, { actorId = self.entity:GetId() })
    end
    if self._grantItem ~= "" then
        Containers.Add(self._containerId, self._grantItem, self._grantCount)
    end
    PlayerData.World.Set(STATE_ACTOR, "seed:" .. self._key, true)
    self._seeded = true
    return true
end

function Container:OnReady()
    local p = self.props
    local pk = strProp(p, "persistKey", "")
    self._key = pk ~= "" and pk or self.entity:GetId()
    self._containerId = "bcont:" .. self._key
    self._capacity = math.max(1, math.floor(numProp(p, "capacity", 8)))
    self._lootTable = strProp(p, "lootTable", "")
    self._grantItem = strProp(p, "grantItem", "")
    self._grantCount = math.max(1, math.floor(numProp(p, "grantCount", 1)))
    self._requiresItem = strProp(p, "requiresItem", "")
    self._requiresCount = math.max(1, math.floor(numProp(p, "requiresCount", 1)))
    self._consumeItem = boolProp(p, "consumeItem", true)
    self._loreKey = strProp(p, "loreKey", "")
    self._label = strProp(p, "label", "Open")
    self._closeLabel = strProp(p, "closeLabel", "Close")
    self._emptyLabel = strProp(p, "emptyLabel", "Empty")
    self._lockedLabel = strProp(p, "lockedLabel", "Locked")
    self._openAnim = strProp(p, "openAnim", "")
    self._closeAnim = strProp(p, "closeAnim", "")
    self._openedAnim = strProp(p, "openedAnim", "")
    self._closedAnim = strProp(p, "closedAnim", "")
    self._fullChild = strProp(p, "fullChild", "")
    self._emptyChild = strProp(p, "emptyChild", "")
    self._toggleOpenClose = boolProp(p, "toggleOpenClose", false)
    self._respawnSeconds = math.max(0, numProp(p, "respawnSeconds", 0))
    self._busy = false

    self.entity:DeclareSignal("opened")
    self.entity:DeclareSignal("closed")

    Containers.Open(self._containerId, {
        capacity = self._capacity,
        scope = "world",
        actorId = "container:" .. self._containerId,
    })

    self._seeded = PlayerData.World.Get(STATE_ACTOR, "seed:" .. self._key) == true
    self._isOpen = PlayerData.World.Get(STATE_ACTOR, "open:" .. self._key) == true

    if not self._seeded then
        self:seed()
    end

    if self._isOpen then
        self:playPose(self._openedAnim ~= "" and self._openedAnim or self._openAnim)
    elseif self._closedAnim ~= "" then
        self:playPose(self._closedAnim)
    end

    local emptiedAt = PlayerData.World.Get(STATE_ACTOR, "empty:" .. self._key)
    if self._respawnSeconds > 0 and type(emptiedAt) == "number" then
        local elapsed = Clock.now() - emptiedAt
        if emptiedAt > Clock.now() or elapsed >= self._respawnSeconds then
            self:refill()
        else
            self:scheduleRefill(self._respawnSeconds - elapsed)
        end
    end

    self:updatePresentation()

    self.entity:Connect("interacted", function(actor, actionId)
        self:OnInteract(actor, actionId)
    end)
end

function Container:scheduleRefill(delaySec)
    if self._refillTimer then Clock.cancel(self._refillTimer) end
    self._refillTimer = Clock.after(math.max(0.05, delaySec), function()
        self._refillTimer = nil
        self:refill()
    end)
end

function Container:refill()
    PlayerData.World.Set(STATE_ACTOR, "empty:" .. self._key, nil)
    self._seeded = false
    self:seed()
    self:updatePresentation()
end

function Container:checkRequirement(actor)
    if self._requiresItem == "" or self:isUnlocked() then return true end
    if Inventory.Has(actor, self._requiresItem, self._requiresCount) then return true end
    local need = itemName(self._requiresItem)
    Chat.Send(actor, "Requires " .. need .. ".", "system")
    GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
    return false
end

function Container:OnInteract(actor, actionId)
    if self._busy or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    self._busy = true

    if actionId == "close" and self._toggleOpenClose then
        self._isOpen = false
        PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, false)
        self:playPose(self._closeAnim ~= "" and self._closeAnim or self._closedAnim)
        self.entity:EmitSignal("closed", actor)
        self:updatePresentation()
        self._busy = false
        return
    end

    if not self:checkRequirement(actor) then
        self._busy = false
        return
    end

    if self._requiresItem ~= "" and self._consumeItem and not self:isUnlocked() then
        local removed = Inventory.Remove(actor, self._requiresItem, self._requiresCount)
        if removed < self._requiresCount then
            self._busy = false
            return
        end
        PlayerData.World.Set(STATE_ACTOR, "unlocked:" .. self._key, true)
        Chat.Send(actor, "Unlocked with " .. itemName(self._requiresItem) .. ".", "system")
    end

    self._isOpen = true
    PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, true)
    self:playPose(self._openAnim ~= "" and self._openAnim or self._openedAnim)
    self.entity:EmitSignal("opened", actor)

    local slots = Containers.GetSlots(self._containerId)
    local totals, ids = aggregate(slots)
    local tookAny = false
    for _, id in ipairs(ids) do
        local qty = totals[id]
        local added, overflow = Inventory.Add(actor, id, qty)
        if added > 0 then
            Containers.Remove(self._containerId, id, added)
            tookAny = true
            local name = itemName(id)
            Chat.Send(actor, "Found " .. name .. (added > 1 and (" x" .. tostring(added)) or "") .. ".", "system")
            GUI.Feedback("Found " .. name, { kind = "info", actorId = actor })
        end
        if overflow > 0 then
            Chat.Send(actor, "Inventory full; some items remain inside.", "system")
            break
        end
    end

    if tookAny and self._loreKey ~= "" then
        ActorMeta.SetLoreKey(actor, self._loreKey, true)
        Journal.Sync(actor)
    elseif not tookAny and self._loreKey ~= "" and #ids == 0 then
        ActorMeta.SetLoreKey(actor, self._loreKey, true)
        Journal.Sync(actor)
    end

    if not self:hasItems() then
        if self._respawnSeconds > 0 and not self._refillTimer then
            PlayerData.World.Set(STATE_ACTOR, "empty:" .. self._key, Clock.now())
            self:scheduleRefill(self._respawnSeconds)
        end
    end

    self:updatePresentation()
    self._busy = false
end

function Container:OnDestroy()
    if self._refillTimer then
        Clock.cancel(self._refillTimer)
        self._refillTimer = nil
    end
end

return Container
