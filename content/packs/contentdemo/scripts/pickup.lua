-- content/packs/contentdemo/scripts/pickup.lua
-- Generic collectible behaviour. Configured entirely by scalar prefab props:
--   item (string, required), count (number, default 1), loreKey (string, optional),
--   key (string, optional persistence key), persist (boolean, default true),
--   respawnSeconds (number, default 0 = no respawn).

local Session = require("core.Session")
local Inventory = require("core.Inventory")
local Items = require("core.Items")
local ActorMeta = require("core.ActorMeta")
local Journal = require("core.Journal")

local Pickup = {}

local STATE_ACTOR = "content:pickups"
local HIDDEN_Y = -1000

local function stateKey(self)
    return "pickup:" .. tostring((self.props and self.props.key) or self.entity:GetId())
end

local function itemName(itemId)
    local spec = Items.Get(itemId)
    return spec and spec.name or itemId
end

function Pickup:hide()
    self.entity:SetInteractions({})
    local p = self._origin or { x = 0, y = 0, z = 0 }
    self.entity:SetPosition(p.x, HIDDEN_Y, p.z)
    self._hidden = true
end

function Pickup:show()
    local p = self._origin or { x = 0, y = 0, z = 0 }
    self.entity:SetPosition(p.x, p.y, p.z)
    self.entity:SetInteractions(self._interactions or {})
    self._hidden = false
end

function Pickup:OnReady()
    self._key = stateKey(self)
    self._item = self.props and self.props.item
    self._count = math.max(1, math.floor(tonumber(self.props and self.props.count) or 1))
    self._persist = not (self.props and self.props.persist == false)
    self._respawn = math.max(0, tonumber(self.props and self.props.respawnSeconds) or 0)
    self._busy = false
    self._hidden = false
    self._timer = nil
    self._origin = self.entity:Position() or { x = 0, y = 0, z = 0 }
    self._interactions = self.entity:GetInteractions() or {}

    if self._persist then
        local takenAt = PlayerData.World.Get(STATE_ACTOR, self._key)
        if type(takenAt) == "number" then
            if self._respawn > 0 then
                local elapsed = Clock.now() - takenAt
                if takenAt > Clock.now() or elapsed >= self._respawn then
                    PlayerData.World.Set(STATE_ACTOR, self._key, nil)
                else
                    self:hide()
                    self._timer = Clock.after(self._respawn - elapsed, function()
                        self._timer = nil
                        if self._persist then PlayerData.World.Set(STATE_ACTOR, self._key, nil) end
                        self:show()
                    end)
                    return
                end
            else
                self.entity:Destroy()
                return
            end
        end
    end

    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function Pickup:OnInteract(actor)
    if self._busy or self._hidden or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    if type(self._item) ~= "string" or self._item == "" then
        Chat.Send(actor, "This pickup has no item configured.", "system")
        return
    end
    self._busy = true
    local added, overflow = Inventory.Add(actor, self._item, self._count)
    if overflow > 0 or added <= 0 then
        if added > 0 then Inventory.Remove(actor, self._item, added) end
        Chat.Send(actor, "Inventory full.", "system")
        GUI.Feedback("Inventory full", { kind = "info", actorId = actor })
        self._busy = false
        return
    end

    local name = itemName(self._item)
    Chat.Send(actor, "Picked up " .. name .. (added > 1 and (" x" .. tostring(added)) or "") .. ".", "system")
    GUI.Feedback("Picked up " .. name, { kind = "info", actorId = actor })

    local loreKey = self.props and self.props.loreKey
    if type(loreKey) == "string" and loreKey ~= "" then
        ActorMeta.SetLoreKey(actor, loreKey, true)
        Journal.Sync(actor)
    end

    if self._persist then
        PlayerData.World.Set(STATE_ACTOR, self._key, Clock.now())
    end
    self._busy = false

    if self._respawn > 0 then
        self:hide()
        if self._timer then Clock.cancel(self._timer) end
        self._timer = Clock.after(self._respawn, function()
            self._timer = nil
            if self._persist then PlayerData.World.Set(STATE_ACTOR, self._key, nil) end
            self:show()
        end)
    else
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
