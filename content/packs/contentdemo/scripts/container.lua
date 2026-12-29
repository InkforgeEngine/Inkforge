-- content/packs/contentdemo/scripts/container.lua
-- Generic configurable container behaviour. Props are scalar values only:
--   capacity (number, default 8), lootTable (string, optional),
--   requiresItem (string, optional), requiresCount (number, default 1),
--   consumeItem (boolean, default true), loreKey (string, optional),
--   key (string, optional), label (string, default "Open"),
--   emptyLabel (string, default "Empty"), bonusItem / bonusCount (optional),
--   respawnSeconds (number, default 0 = no refill),
--   openAnim / closeAnim / openedAnim / closedAnim (string, optional clip/state names),
--   toggleOpenClose (boolean, default false), closeLabel (string, default "Close").

local Session = require("core.Session")
local Containers = require("core.Containers")
local Inventory = require("core.Inventory")
local Items = require("core.Items")
local Loot = require("core.Loot")
local ActorMeta = require("core.ActorMeta")
local Journal = require("core.Journal")

local Container = {}

local STATE_ACTOR = "content:containers"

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

function Container:updateLabel()
    if self._toggleOpenClose and self._isOpen then
        self.entity:SetInteractions({ { id = "close", label = self._closeLabel } })
        return
    end
    local slots = Containers.GetSlots(self._containerId)
    local _, ids = aggregate(slots)
    local label = #ids == 0 and self._emptyLabel or self._label
    self.entity:SetInteractions({ { id = "open", label = label } })
end

function Container:playPose(clipName)
    if type(clipName) == "string" and clipName ~= "" then
        self.entity:PlayAnimation(clipName, { loop = false, onComplete = "hold" })
    end
end

function Container:seed()
    if self._seeded then return true end
    local tableId = self.props and self.props.lootTable
    if type(tableId) ~= "string" or tableId == "" then
        self._seeded = true
        return true
    end
    if not Loot.GetTable(tableId) then
        return false, "Loot table unavailable: " .. tableId
    end
    Loot.GrantToContainer(self._containerId, tableId, { actorId = self.entity:GetId() })
    local bonus = self.props and self.props.bonusItem
    if type(bonus) == "string" and bonus ~= "" then
        Containers.Add(
            self._containerId,
            bonus,
            math.max(1, math.floor(tonumber(self.props.bonusCount) or 1))
        )
    end
    PlayerData.World.Set(STATE_ACTOR, "seed:" .. self._key, true)
    self._seeded = true
    return true
end

function Container:keyUnlocked()
    return self._consume and PlayerData.World.Get(STATE_ACTOR, "unlocked:" .. self._key) == true
end

function Container:checkRequirement(actor)
    if type(self._requiresItem) ~= "string" or self._requiresItem == "" then return true end
    if self:keyUnlocked() then return true end
    if Inventory.Has(actor, self._requiresItem, self._requiresCount) then return true end
    local need = itemName(self._requiresItem)
    Chat.Send(actor, "Requires " .. need .. ".", "system")
    GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
    return false
end

function Container:OnReady()
    self._key = tostring((self.props and self.props.key) or self.entity:GetId())
    self._containerId = self._key
    self._capacity = math.max(1, math.floor(tonumber(self.props and self.props.capacity) or 8))
    self._requiresItem = self.props and self.props.requiresItem
    self._requiresCount = math.max(1, math.floor(tonumber(self.props and self.props.requiresCount) or 1))
    self._consume = not (self.props and self.props.consumeItem == false)
    self._loreKey = self.props and self.props.loreKey
    self._label = tostring((self.props and self.props.label) or "Open")
    self._closeLabel = tostring((self.props and self.props.closeLabel) or "Close")
    self._emptyLabel = tostring((self.props and self.props.emptyLabel) or "Empty")
    self._openAnim = self.props and self.props.openAnim
    self._closeAnim = self.props and self.props.closeAnim
    self._openedAnim = self.props and self.props.openedAnim
    self._closedAnim = self.props and self.props.closedAnim
    self._toggleOpenClose = self.props and self.props.toggleOpenClose == true
    self._respawn = math.max(0, tonumber(self.props and self.props.respawnSeconds) or 0)
    self._busy = false

    Containers.Open(self._containerId, {
        capacity = self._capacity,
        scope = "world",
        actorId = "container:" .. self._containerId,
    })
    self._seeded = PlayerData.World.Get(STATE_ACTOR, "seed:" .. self._key) == true
    self._isOpen = PlayerData.World.Get(STATE_ACTOR, "open:" .. self._key) == true

    -- Reconstruct persistent open/closed presentation pose independently of transient playback.
    if self._isOpen then
        self:playPose((type(self._openedAnim) == "string" and self._openedAnim ~= "") and self._openedAnim or self._openAnim)
    elseif type(self._closedAnim) == "string" and self._closedAnim ~= "" then
        self:playPose(self._closedAnim)
    end

    self.entity:SetInteractions({ { id = "open", label = self._label } })
    self:updateLabel()
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function Container:OnInteract(actor)
    if self._busy or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    self._busy = true

    if self._toggleOpenClose and self._isOpen then
        self._isOpen = false
        PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, false)
        self:playPose(self._closeAnim or self._closedAnim)
        self:updateLabel()
        self._busy = false
        return
    end

    local openingFromClosed = false
    if not self._isOpen and (self._toggleOpenClose or (type(self._openAnim) == "string" and self._openAnim ~= "")) then
        openingFromClosed = true
    end

    local slots = Containers.GetSlots(self._containerId)
    local totals, ids = aggregate(slots)
    if #ids == 0 and self._seeded then
        if self._respawn > 0 then
            local emptiedAt = PlayerData.World.Get(STATE_ACTOR, "empty:" .. self._key)
            local now = Clock.now()
            if type(emptiedAt) == "number" and (emptiedAt > now or now - emptiedAt >= self._respawn) then
                PlayerData.World.Set(STATE_ACTOR, "seed:" .. self._key, nil)
                PlayerData.World.Set(STATE_ACTOR, "empty:" .. self._key, nil)
                self._seeded = false
            end
        end
        if self._seeded then
            if openingFromClosed and self._toggleOpenClose then
                self._isOpen = true
                PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, true)
                self:playPose(self._openAnim)
            else
                Chat.Send(actor, "Empty.", "system")
                GUI.Feedback("Empty", { kind = "info", actorId = actor })
            end
            self:updateLabel()
            self._busy = false
            return
        end
    end

    if #ids == 0 then
        if not self:checkRequirement(actor) then
            self._busy = false
            return
        end
        local seeded, seedError = self:seed()
        if not seeded then
            Chat.Send(actor, seedError or "This container is unavailable.", "system")
            self._busy = false
            return
        end
        slots = Containers.GetSlots(self._containerId)
        totals, ids = aggregate(slots)
        if #ids == 0 then
            if openingFromClosed and self._toggleOpenClose then
                self._isOpen = true
                PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, true)
                self:playPose(self._openAnim)
            else
                Chat.Send(actor, "Empty.", "system")
                GUI.Feedback("Empty", { kind = "info", actorId = actor })
            end
            self:updateLabel()
            self._busy = false
            return
        end
    elseif not self:checkRequirement(actor) then
        self._busy = false
        return
    end

    if openingFromClosed then
        self._isOpen = true
        PlayerData.World.Set(STATE_ACTOR, "open:" .. self._key, true)
        self:playPose(self._openAnim)
        self:updateLabel()
    end

    Inventory.EnsureActor(actor)
    local invId = Inventory.GetContainerId(actor)
    local taken = 0
    local takenItem = nil
    local full = false
    for _, itemId in ipairs(ids) do
        local wanted = totals[itemId]
        local ok, added, overflow = Containers.Transfer(self._containerId, invId, itemId, wanted, actor)
        if ok and (tonumber(added) or 0) > 0 then
            taken = taken + added
            takenItem = takenItem or itemId
            Chat.Send(actor, "Took " .. itemName(itemId) .. " x" .. tostring(added) .. ".", "system")
        end
        if tonumber(overflow) and tonumber(overflow) > 0 then full = true end
    end

    if taken > 0 then
        -- Generic Containers.Transfer does not emit the inventory channel sync.
        Inventory.Add(actor, takenItem, 0)
        if type(self._requiresItem) == "string" and self._requiresItem ~= "" and self._consume and not self:keyUnlocked() then
            Inventory.Remove(actor, self._requiresItem, self._requiresCount)
            PlayerData.World.Set(STATE_ACTOR, "unlocked:" .. self._key, true)
        end
        if type(self._loreKey) == "string" and self._loreKey ~= "" then
            ActorMeta.SetLoreKey(actor, self._loreKey, true)
        end
        Journal.Sync(actor)
        GUI.Feedback(full and "Inventory full (some loot remains)" or "Loot collected", { kind = "info", actorId = actor })
        local remaining = Containers.GetSlots(self._containerId)
        local _, left = aggregate(remaining)
        if #left == 0 then
            if self._respawn > 0 then
                PlayerData.World.Set(STATE_ACTOR, "empty:" .. self._key, Clock.now())
            end
        end
        self:updateLabel()
    else
        Chat.Send(actor, "Inventory full.", "system")
        GUI.Feedback("Inventory full", { kind = "info", actorId = actor })
    end
    self._busy = false
end

return Container
