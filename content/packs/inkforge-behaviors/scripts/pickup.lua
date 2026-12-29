-- behaviors:scripts/pickup
-- Reusable collectible & stackable pickup behavior with world-scoped persistence and optional respawn.

local Session = require("core.Session")
local Inventory = require("core.Inventory")
local Items = require("core.Items")
local ActorMeta = require("core.ActorMeta")
local Journal = require("core.Journal")

local Pickup = {}

local STATE_ACTOR = "behaviors:pickups"
local HIDDEN_Y = -1000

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

function Pickup:setVisible(visible)
    self._hidden = not visible
    if self._visualChild ~= "" then
        local child = self.entity:Child(self._visualChild)
        if child then child:Set("enabled", visible) end
    else
        local p = self._origin or { x = 0, y = 0, z = 0 }
        self.entity:SetPosition(p.x, visible and p.y or HIDDEN_Y, p.z)
    end
    if visible then
        self.entity:SetInteractions({ { id = "pickup", label = self._label } })
    else
        self.entity:SetInteractions({})
    end
end

function Pickup:OnReady()
    local p = self.props
    local pk = strProp(p, "persistKey", "")
    self._key = "pickup:" .. (pk ~= "" and pk or self.entity:GetId())
    self._itemId = strProp(p, "itemId", "")
    self._count = math.max(1, math.floor(numProp(p, "count", 1)))
    self._label = strProp(p, "label", "Pick up")
    self._visualChild = strProp(p, "visualChild", "")
    self._respawnSeconds = math.max(0, numProp(p, "respawnSeconds", 0))
    self._loreKey = strProp(p, "loreKey", "")
    self._soundFreq = math.max(0, numProp(p, "soundFreq", 540))
    self._persist = boolProp(p, "persist", true)
    self._busy = false
    self._hidden = false
    self._timer = nil
    self._origin = self.entity:Position() or { x = 0, y = 0, z = 0 }

    self.entity:DeclareSignal("collected")

    if self._persist then
        local takenAt = PlayerData.World.Get(STATE_ACTOR, self._key)
        if type(takenAt) == "number" then
            if self._respawnSeconds > 0 then
                local elapsed = Clock.now() - takenAt
                if takenAt > Clock.now() or elapsed >= self._respawnSeconds then
                    PlayerData.World.Set(STATE_ACTOR, self._key, nil)
                else
                    self:setVisible(false)
                    self:scheduleRespawn(self._respawnSeconds - elapsed)
                    self.entity:Connect("interacted", function(actor) self:OnInteract(actor) end)
                    return
                end
            else
                self:setVisible(false)
                self.entity:Destroy()
                return
            end
        end
    end

    self:setVisible(true)
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function Pickup:scheduleRespawn(delaySec)
    if self._timer then Clock.cancel(self._timer) end
    self._timer = Clock.after(math.max(0.05, delaySec), function()
        self._timer = nil
        if self._persist then PlayerData.World.Set(STATE_ACTOR, self._key, nil) end
        self:setVisible(true)
    end)
end

function Pickup:OnInteract(actor)
    if self._busy or self._hidden or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    if self._itemId == "" then
        Chat.Send(actor, "This pickup has no item configured.", "system")
        return
    end
    self._busy = true
    local added, overflow = Inventory.Add(actor, self._itemId, self._count)
    if overflow > 0 or added <= 0 then
        if added > 0 then Inventory.Remove(actor, self._itemId, added) end
        Chat.Send(actor, "Inventory full.", "system")
        GUI.Feedback("Inventory full", { kind = "info", actorId = actor })
        self._busy = false
        return
    end

    local name = itemName(self._itemId)
    if self._soundFreq > 0 then
        Audio.PlayAt(self.entity, self._soundFreq, 0.12, { gain = 0.08 })
    end
    Chat.Send(actor, "Picked up " .. name .. (added > 1 and (" x" .. tostring(added)) or "") .. ".", "system")
    GUI.Feedback("Picked up " .. name, { kind = "info", actorId = actor })

    if self._loreKey ~= "" then
        ActorMeta.SetLoreKey(actor, self._loreKey, true)
        Journal.Sync(actor)
    end
    if self._persist then
        PlayerData.World.Set(STATE_ACTOR, self._key, Clock.now())
    end
    self.entity:EmitSignal("collected", actor)
    self._busy = false

    if self._respawnSeconds > 0 then
        self:setVisible(false)
        self:scheduleRespawn(self._respawnSeconds)
    else
        self:setVisible(false)
        self.entity:Destroy()
    end
end

function Pickup:OnDestroy()
    if self._timer then
        Clock.cancel(self._timer)
        self._timer = nil
    end
end

return Pickup
