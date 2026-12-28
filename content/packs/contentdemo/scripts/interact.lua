-- content/packs/contentdemo/scripts/interact.lua
-- Generic configurable interaction behaviour. Props are scalar values only:
--   requiresItem (string), requiresCount (number, default 1), consumeItem (boolean, default true),
--   grantItem (string), grantCount (number, default 1), loreKey (string), message (string).

local Session = require("core.Session")
local Inventory = require("core.Inventory")
local Items = require("core.Items")
local ActorMeta = require("core.ActorMeta")
local Journal = require("core.Journal")

local Interact = {}

local function itemName(itemId)
    local spec = Items.Get(itemId)
    return spec and spec.name or itemId
end

function Interact:OnReady()
    self._busy = false
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function Interact:OnInteract(actor)
    if self._busy or not Session.IsAuthoritative() then return end
    if type(actor) ~= "string" or actor == "" then return end
    self._busy = true
    local props = self.props or {}
    local loreKey = props.loreKey
    local req = props.requiresItem
    local reqCount = math.max(1, math.floor(tonumber(props.requiresCount) or 1))
    local grant = props.grantItem
    local grantCount = math.max(1, math.floor(tonumber(props.grantCount) or 1))

    if type(loreKey) == "string" and loreKey ~= "" and ActorMeta.HasLoreKey(actor, loreKey) then
        Chat.Send(actor, props.doneMessage or "Already completed.", "system")
        GUI.Feedback(props.doneMessage or "Already completed", { kind = "info", actorId = actor })
        self._busy = false
        return
    end
    if type(req) == "string" and req ~= "" and not Inventory.Has(actor, req, reqCount) then
        local need = itemName(req)
        Chat.Send(actor, "Requires " .. need .. ".", "system")
        GUI.Feedback("Requires " .. need, { kind = "info", actorId = actor })
        self._busy = false
        return
    end
    if type(grant) == "string" and grant ~= "" then
        local added, overflow = Inventory.Add(actor, grant, grantCount)
        if overflow > 0 or added <= 0 then
            if added > 0 then Inventory.Remove(actor, grant, added) end
            Chat.Send(actor, "Inventory full.", "system")
            GUI.Feedback("Inventory full", { kind = "info", actorId = actor })
            self._busy = false
            return
        end
    end
    if type(req) == "string" and req ~= "" and props.consumeItem ~= false then
        Inventory.Remove(actor, req, reqCount)
    end
    if type(loreKey) == "string" and loreKey ~= "" then
        ActorMeta.SetLoreKey(actor, loreKey, true)
        Journal.Sync(actor)
    end
    local message = tostring(props.message or "Done.")
    Chat.Send(actor, message, "system")
    GUI.Feedback(message, { kind = "info", actorId = actor })
    self._busy = false
end

return Interact
