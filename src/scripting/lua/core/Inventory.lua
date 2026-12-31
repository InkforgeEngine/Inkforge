-- core/Inventory.lua
-- Actor-scoped inventory & equipment wrapper over core.Containers + core.Items + core.Stats.
-- Opens each player's container in "realm" scope by default so inventory & equipment follow
-- players across zones and game servers.

local Session = require("core.Session")
local Items = require("core.Items")
local Containers = require("core.Containers")
local Stats = require("core.Stats")
local WorldEvents = require("core.WorldEvents")
local WorldEventManager = require("lib.WorldEventManager")

local SECTION_EQUIPMENT = "equipment"
local CHANNEL_NAME = "ink:inventory"

local function copyTable(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local Inventory = {
    _scope = "realm",
    _defaultCapacity = 32,
    _clientCache = {},
    _channel = nil,
    _syncSub = nil,
    _initialized = false,
}

local function resolveActor(actorId) return Session.NormalizeActorId(actorId) end
local function actorKey(actorId) return resolveActor(actorId):lower() end
local function scopeFor(actorId)
    local actor = resolveActor(actorId)
    if actor:sub(1, 4):lower() == "npc:" then return "world" end
    return Inventory._scope
end

function Inventory.GetScope() return Inventory._scope end

function Inventory.GetContainerId(actorId)
    return "inv:" .. actorKey(actorId)
end

function Inventory.EnsureActor(actorId, capacity)
    local actor = resolveActor(actorId)
    local cid = Inventory.GetContainerId(actor)
    return Containers.Open(cid, {
        capacity = capacity or Inventory._defaultCapacity,
        scope = scopeFor(actor),
        actorId = actor,
    })
end

local function readEquipment(actorId)
    local actor = resolveActor(actorId)
    if Session.IsRemoteClient() then
        local c = Inventory._clientCache[actorKey(actor)]
        return copyTable(c and c.equipment)
    end
    local data = PlayerData and PlayerData.Get(actor, SECTION_EQUIPMENT, scopeFor(actor))
    return type(data) == "table" and copyTable(data) or {}
end

local function writeEquipment(actorId, tbl)
    local actor = resolveActor(actorId)
    if PlayerData and PlayerData.Set then
        PlayerData.Set(actor, SECTION_EQUIPMENT, copyTable(tbl), scopeFor(actor))
    end
end

local function pushToActor(actorId)
    if not (Inventory._channel and Session.IsDedicated()) then return end
    local actor = resolveActor(actorId)
    Inventory._channel:EmitTo(actor, "sync", {
        actorId = actor,
        slots = Containers.GetSlots(Inventory.GetContainerId(actor)),
        equipment = readEquipment(actor),
    })
end

-- Used before player-joined listeners run. Reconcile all equipment once after hydration.
function Inventory.StartingLoadout(actor, items, wear)
    actor = resolveActor(actor)
    local scope = scopeFor(actor)
    local bag = Inventory.EnsureActor(actor)
    local rows = Containers.AddMany(bag.id, items or {})
    if not rows then return false end
    if wear and #wear > 0 then
        local eq = readEquipment(actor)
        local instances = PlayerData.Get(actor, "equipmentInstances", scope) or {}
        for _,id in ipairs(wear) do
            local slot = Items.Get(id).equipSlot
            for i = 1,bag.capacity do
                local row = rows[i]
                if row and row.id == id then
                    eq[slot] = id
                    instances[slot] = row.roll and row.roll.uid
                    break
                end
            end
        end
        PlayerData.Set(actor, "equipmentInstances", instances, scope)
        writeEquipment(actor, eq)
    end
    pushToActor(actor)
    return true
end

function Inventory.SyncActor(actorId)
    pushToActor(actorId)
end

function Inventory.Add(actorId, itemId, amount)
    Inventory.EnsureActor(actorId)
    local added, overflow = Containers.Add(Inventory.GetContainerId(actorId), itemId, amount)
    pushToActor(actorId)
    return added, overflow
end

function Inventory.Remove(actorId, itemId, amount, index)
    Inventory.EnsureActor(actorId)
    local removed = Containers.Remove(Inventory.GetContainerId(actorId), itemId, amount, index)
    pushToActor(actorId)
    return removed
end

function Inventory.Count(actorId, itemId)
    if Session.IsRemoteClient() then
        local c = Inventory._clientCache[actorKey(actorId)]
        local total = 0
        for _, s in pairs((c and c.slots) or {}) do
            if s.id == itemId then total = total + (tonumber(s.count) or 0) end
        end
        return total
    end
    Inventory.EnsureActor(actorId)
    return Containers.Count(Inventory.GetContainerId(actorId), itemId)
end

function Inventory.Has(actorId, itemId, amount)
    return Inventory.Count(actorId, itemId) >= (tonumber(amount) or 1)
end

function Inventory.HasAll(actorId, costMap)
    for itemId, qty in pairs(costMap or {}) do
        if not Inventory.Has(actorId, itemId, qty) then return false end
    end
    return true
end

function Inventory.ConsumeAll(actorId, costMap)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    if not Inventory.HasAll(actorId, costMap) then return false, "insufficient items" end
    for itemId, qty in pairs(costMap or {}) do
        Inventory.Remove(actorId, itemId, qty)
    end
    return true
end

function Inventory.GetSlots(actorId)
    if Session.IsRemoteClient() then
        local c = Inventory._clientCache[actorKey(actorId)]
        return copyTable(c and c.slots)
    end
    return Inventory.EnsureActor(actorId).slots
end

function Inventory.GetAll(actorId)
    local totals = {}
    for _, s in pairs(Inventory.GetSlots(actorId)) do
        if s.id then totals[s.id] = (totals[s.id] or 0) + (tonumber(s.count) or 0) end
    end
    return totals
end

function Inventory.GetWeight(actorId)
    local total = 0
    for itemId, qty in pairs(Inventory.GetAll(actorId)) do
        local spec = Items.Get(itemId)
        if spec then total = total + (spec.weight or 0) * qty end
    end
    return total
end

function Inventory.Transfer(fromActor, toActor, itemId, amount)
    Inventory.EnsureActor(fromActor)
    Inventory.EnsureActor(toActor)
    local ok, moved, overflow = Containers.Transfer(
        Inventory.GetContainerId(fromActor),
        Inventory.GetContainerId(toActor),
        itemId,
        amount,
        fromActor
    )
    if ok then pushToActor(fromActor); pushToActor(toActor) end
    return ok, moved, overflow
end

function Inventory.ReconcileEquipment(actorId)
    if not Session.IsAuthoritative() then return end
    local eq = readEquipment(actorId)
    local combined = {}
    for _, itemId in pairs(eq) do
        local spec = Items.Get(itemId)
        if spec and spec.statModifiers then
            for stat, delta in pairs(spec.statModifiers) do
                combined[stat] = (combined[stat] or 0) + (tonumber(delta) or 0)
            end
        end
    end
    Stats.ReplaceModifiers(actorId, "equipment", combined)
end

function Inventory.GetEquipment(actorId) return readEquipment(actorId) end
function Inventory.GetEquipped(actorId, slot) return readEquipment(actorId)[slot] end

function Inventory.Equip(actorId, slot, itemId, uid)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    assert(type(slot) == "string" and slot ~= "")
    if not Inventory.Has(actorId, itemId, 1) then return false, "item not in inventory" end
    local spec = Items.Get(itemId)
    if not spec then return false, "unknown item" end
    if spec.equipSlot and spec.equipSlot ~= slot then return false, "wrong equipment slot" end
    local actor = resolveActor(actorId)
    local scope = scopeFor(actor)
    local eq = readEquipment(actor)
    local prev = eq[slot]
    local instances = PlayerData.Get(actor, "equipmentInstances", scope) or {}
    local chosen
    for _, row in pairs(Inventory.GetSlots(actor)) do
        if row.id == itemId and (not uid or (row.roll and row.roll.uid == uid)) then chosen = row; break end
    end
    if not chosen then return false, "missing gear" end
    instances[slot] = chosen.roll and chosen.roll.uid
    PlayerData.Set(actor, "equipmentInstances", instances, scope)
    eq[slot] = itemId
    writeEquipment(actor, eq)
    Inventory.ReconcileEquipment(actor)
    pushToActor(actor)
    Session.Dispatch("game.inventory.equipment_changed", {
        actorId = actor, slot = slot, oldItem = prev, newItem = itemId,
    }, false)
    return true
end

function Inventory.Unequip(actorId, slot)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local actor = resolveActor(actorId)
    local scope = scopeFor(actor)
    local eq = readEquipment(actor)
    local prev = eq[slot]
    if not prev then return false end
    eq[slot] = nil
    local instances = PlayerData.Get(actor, "equipmentInstances", scope) or {}
    instances[slot] = nil
    PlayerData.Set(actor, "equipmentInstances", instances, scope)
    writeEquipment(actor, eq)
    Inventory.ReconcileEquipment(actor)
    pushToActor(actor)
    Session.Dispatch("game.inventory.equipment_changed", {
        actorId = actor, slot = slot, oldItem = prev, newItem = nil,
    }, false)
    return true
end

function Inventory.UseItem(actorId, itemId, ctx)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local actor = resolveActor(actorId)
    local spec = Items.Get(itemId)
    if not spec or not Inventory.Has(actor, itemId, 1) then
        Session.Dispatch("game.inventory.use_failed", { actorId = actor, itemId = itemId, reason = "missing" }, false)
        return false, "missing item"
    end
    if not spec.onUse then
        Session.Dispatch("game.inventory.use_failed", { actorId = actor, itemId = itemId, reason = "not usable" }, false)
        return false, "item not usable"
    end
    local ok, res = pcall(spec.onUse, actor, ctx or {})
    if not ok then
        Session.Dispatch("game.inventory.use_failed", { actorId = actor, itemId = itemId, reason = tostring(res) }, false)
        return false, tostring(res)
    end
    Session.Dispatch("game.inventory.item_used", { actorId = actor, itemId = itemId, result = res }, false)
    return true, res
end

function Inventory.Init(opts)
    if Inventory._initialized then return Inventory end
    opts = opts or {}
    Inventory._scope = (opts.scope == "world") and "world" or "realm"
    if tonumber(opts.defaultCapacity) then Inventory._defaultCapacity = math.max(1, math.floor(opts.defaultCapacity)) end
    Inventory._initialized = true

    WorldEvents.RegisterCondition("item", function(actorId, cond)
        return WorldEventManager.CompareNumber(Inventory.Count(actorId, cond.name), cond.value, cond.op)
    end)

    Inventory._channel = Session.OpenChannel(CHANNEL_NAME, "core_inventory")
    if Inventory._channel then
        if Session.IsRemoteClient() then
            Inventory._channel:On("sync", function(_, payload)
                if type(payload) ~= "table" or type(payload.actorId) ~= "string" then return end
                Inventory._clientCache[actorKey(payload.actorId)] = {
                    slots = copyTable(payload.slots),
                    equipment = copyTable(payload.equipment),
                }
                Session.Dispatch("game.inventory.synced", { actorId = payload.actorId }, false)
            end)
        end
    end
    if Session.IsDedicated() and not Inventory._syncSub then
        Inventory._syncSub = Session.On("game.session.client_sync", function(ctx)
            if ctx and ctx.actorId then
                Inventory.EnsureActor(ctx.actorId)
                pushToActor(ctx.actorId)
            end
        end, "core_inventory")
    end
    return Inventory
end

function Inventory.Shutdown()
    if Inventory._syncSub then Session.Off(Inventory._syncSub); Inventory._syncSub = nil end
    if Inventory._channel then Inventory._channel:Close(); Inventory._channel = nil end
    Inventory._clientCache = {}
    Inventory._initialized = false
end

return Inventory
