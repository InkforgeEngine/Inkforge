-- core/Containers.lua
-- Generic slot-based storage backed by PlayerData.
-- Default scope for world chests/stations is "world"; player inventories explicitly pass scope = "realm".

local Session = require("core.Session")
local Items = require("core.Items")

local SECTION_CONTAINER = "container"

local function copySlots(slots)
    local out = {}
    if type(slots) == "table" then
        for i, s in pairs(slots) do
            if type(s) == "table" and s.id and (tonumber(s.count) or 0) > 0 then
                out[tonumber(i) or i] = { id = s.id, count = math.floor(tonumber(s.count) or 0), roll = s.roll }
            end
        end
    end
    return out
end

local Containers = {
    _meta = {},     -- containerId -> { capacity, scope, actorId }
    _watchers = {}, -- containerId -> { fn, ... }
}

local function resolveMeta(containerId)
    return Containers._meta[containerId] or { capacity = 24, scope = "world", actorId = "container:" .. tostring(containerId) }
end

local function readSlots(containerId)
    local meta = resolveMeta(containerId)
    if meta.transient then return copySlots(meta.slots), meta.capacity end
    if not PlayerData then return {} end
    local data = PlayerData.Get(meta.actorId, SECTION_CONTAINER .. ":" .. containerId, meta.scope)
    if type(data) == "table" and type(data.slots) == "table" then
        return copySlots(data.slots), tonumber(data.capacity) or meta.capacity
    end
    return {}, meta.capacity
end

local function writeSlots(containerId, slots, capacity)
    local meta = resolveMeta(containerId)
    if meta.transient then
        meta.slots = copySlots(slots)
    elseif PlayerData then
        PlayerData.Set(meta.actorId, SECTION_CONTAINER .. ":" .. containerId, {
            capacity = capacity or meta.capacity,
            slots = copySlots(slots),
        }, meta.scope)
    end
    local watchers = Containers._watchers[containerId]
    if watchers then
        for i = 1, #watchers do pcall(watchers[i], containerId, copySlots(slots)) end
    end
    Session.Dispatch("game.container.changed", { containerId = containerId, scope = meta.scope }, false)
end

function Containers.Open(containerId, opts)
    assert(type(containerId) == "string" and containerId ~= "")
    opts = opts or {}
    local scope = (opts.scope == "realm") and "realm" or "world"
    local actorId = opts.actorId and Session.NormalizeActorId(opts.actorId) or ("container:" .. containerId)
    Containers._meta[containerId] = {
        capacity = math.max(1, math.floor(tonumber(opts.capacity) or 24)),
        scope = scope,
        actorId = actorId,
        transient = opts.transient == true,
    }
    return Containers.Get(containerId)
end

function Containers.ReleaseTransient(containerId)
    if not resolveMeta(containerId).transient then return end
    Containers._meta[containerId] = nil
    Containers._watchers[containerId] = nil
end

function Containers.Get(containerId)
    local slots, capacity = readSlots(containerId)
    local meta = resolveMeta(containerId)
    return { id = containerId, capacity = capacity, scope = meta.scope, slots = slots }
end

function Containers.LoadedIds()
    local out = {}
    for id in pairs(Containers._meta) do out[#out + 1] = id end
    table.sort(out)
    return out
end

function Containers.GetCapacity(containerId) local _, cap = readSlots(containerId); return cap end
function Containers.GetSlots(containerId) local slots = readSlots(containerId); return slots end
function Containers.GetSlot(containerId, index) local slots = readSlots(containerId); return slots[index] end

function Containers.Count(containerId, itemId)
    local slots = readSlots(containerId)
    local total = 0
    for _, s in pairs(slots) do
        if s.id == itemId then total = total + s.count end
    end
    return total
end

function Containers.CountByTag(containerId, tag)
    local slots = readSlots(containerId)
    local total = 0
    for _, s in pairs(slots) do
        if Items.HasTag(s.id, tag) then total = total + s.count end
    end
    return total
end

function Containers.Has(containerId, itemId, amount)
    return Containers.Count(containerId, itemId) >= (tonumber(amount) or 1)
end

local function maxStackFor(itemId)
    local spec = Items.Get(itemId)
    return spec and spec.maxStack or 64
end

local function insertSlots(slots, capacity, itemId, amount)
    local remaining = math.floor(tonumber(amount) or 0)
    if remaining <= 0 then return 0, 0 end
    local maxStack = maxStackFor(itemId)
    local added = 0

    for i = 1, capacity do
        local s = slots[i]
        if s and s.id == itemId and s.count < maxStack then
            local space = maxStack - s.count
            local take = math.min(space, remaining)
            s.count = s.count + take
            remaining = remaining - take
            added = added + take
            if remaining == 0 then break end
        end
    end
    if remaining > 0 then
        for i = 1, capacity do
            if not slots[i] then
                local take = math.min(maxStack, remaining)
                local spec = Items.Get(itemId)
                slots[i] = { id = itemId, count = take, roll = spec and spec.roll and spec.roll() }
                remaining = remaining - take
                added = added + take
                if remaining == 0 then break end
            end
        end
    end
    return added, remaining
end

-- Stage a complete loadout locally. A full container must not receive half a grant.
function Containers.AddMany(containerId, amounts)
    if not Session.IsAuthoritative() then return nil end
    local slots, capacity = readSlots(containerId)
    local order = {}
    for id in pairs(amounts) do order[#order+1] = id end
    table.sort(order)
    for _,id in ipairs(order) do
        local _, overflow = insertSlots(slots, capacity, id, amounts[id])
        if overflow > 0 then return nil end
    end
    if #order > 0 then writeSlots(containerId, slots, capacity) end
    return slots
end

function Containers.Add(containerId, itemId, amount)
    if not Session.IsAuthoritative() then return 0, tonumber(amount) or 0 end
    local slots, capacity = readSlots(containerId)
    local added, remaining = insertSlots(slots, capacity, itemId, amount)
    if added > 0 then writeSlots(containerId, slots, capacity) end
    return added, remaining
end

function Containers.Remove(containerId, itemId, amount, index)
    if not Session.IsAuthoritative() then return 0 end
    local remaining = math.floor(tonumber(amount) or 0)
    if remaining <= 0 then return 0 end
    local slots, capacity = readSlots(containerId)
    local removed = 0
    for i = index or capacity, index or 1, -1 do
        local s = slots[i]
        if s and s.id == itemId then
            local take = math.min(s.count, remaining)
            s.count = s.count - take
            remaining = remaining - take
            removed = removed + take
            if s.count <= 0 then slots[i] = nil end
            if remaining == 0 then break end
        end
    end
    if removed > 0 then writeSlots(containerId, slots, capacity) end
    return removed
end

function Containers.RemoveByTag(containerId, tag, amount)
    if not Session.IsAuthoritative() then return 0 end
    local remaining = math.floor(tonumber(amount) or 0)
    local removed = 0
    local slots, capacity = readSlots(containerId)
    for i = capacity, 1, -1 do
        local s = slots[i]
        if s and Items.HasTag(s.id, tag) then
            local take = math.min(s.count, remaining)
            s.count = s.count - take
            remaining = remaining - take
            removed = removed + take
            if s.count <= 0 then slots[i] = nil end
            if remaining == 0 then break end
        end
    end
    if removed > 0 then writeSlots(containerId, slots, capacity) end
    return removed
end

function Containers.PlanRemoval(containerId, requirements)
    local slots = readSlots(containerId)
    local needed = {}
    for _, req in ipairs(requirements or {}) do
        local id = req.id
        local cnt = math.floor(tonumber(req.count) or 0)
        if cnt > 0 then needed[id] = (needed[id] or 0) + cnt end
    end
    for id, cnt in pairs(needed) do
        if Containers.Count(containerId, id) < cnt then
            return nil, "Insufficient " .. tostring(id)
        end
    end
    return { containerId = containerId, needed = needed, snapshot = copySlots(slots) }
end

function Containers.CommitPlan(containerId, plan)
    if not (Session.IsAuthoritative() and plan and plan.containerId == containerId) then return false end
    for id, cnt in pairs(plan.needed) do
        if Containers.Count(containerId, id) < cnt then return false, "Plan stale" end
    end
    for id, cnt in pairs(plan.needed) do Containers.Remove(containerId, id, cnt) end
    return true
end

function Containers.Transfer(fromId, toId, itemId, amount, actorId)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local qty = math.floor(tonumber(amount) or 0)
    if qty <= 0 or fromId == toId then return false, "invalid transfer" end
    if not Containers.Has(fromId, itemId, qty) then return false, "insufficient items" end
    local ctx = { fromId = fromId, toId = toId, itemId = itemId, amount = qty, actorId = actorId }
    if not Session.Dispatch("game.container.before_transfer", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    -- Preserve the actual instances when transferring rolled gear.
    local spec = Items.Get(itemId)
    if spec and spec.roll then
        local source, sourceCap = readSlots(fromId)
        local dest, destCap = readSlots(toId)
        local moved = 0
        for i = sourceCap, 1, -1 do
            if source[i] and source[i].id == itemId then
                for j = 1, destCap do
                    if not dest[j] then
                        dest[j], source[i] = source[i], nil
                        moved = moved + 1
                        break
                    end
                end
            end
            if moved == qty then break end
        end
        if moved == 0 then return false, "destination full" end
        writeSlots(fromId, source, sourceCap)
        writeSlots(toId, dest, destCap)
        Session.Dispatch("game.container.transferred", { fromId=fromId, toId=toId, itemId=itemId, amount=moved, overflow=qty-moved, actorId=actorId }, false)
        return true, moved, qty-moved
    end
    local added, overflow = Containers.Add(toId, itemId, qty)
    if added <= 0 then return false, "destination full" end
    Containers.Remove(fromId, itemId, added)
    Session.Dispatch("game.container.transferred", {
        fromId = fromId, toId = toId, itemId = itemId, amount = added, overflow = overflow, actorId = actorId,
    }, false)
    return true, added, overflow
end

function Containers.MoveSlot(fromId, fromIndex, toId, toIndex, amount, actorId)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local srcSlots, srcCap = readSlots(fromId)
    local src = srcSlots[fromIndex]
    if not src then return false, "empty slot" end
    local qty = amount and math.min(src.count, math.floor(tonumber(amount) or 0)) or src.count
    if qty <= 0 then return false, "invalid amount" end
    if fromId == toId and fromIndex == toIndex then return false, "same slot" end
    local dstSlots, dstCap = srcSlots, srcCap
    if fromId ~= toId then dstSlots, dstCap = readSlots(toId) end
    if not toIndex or toIndex < 1 or toIndex > dstCap or toIndex % 1 ~= 0 then return false, "invalid slot" end
    local dst = dstSlots[toIndex]
    if dst and dst.id ~= src.id then return false, "slot occupied" end
    local maxStack = maxStackFor(src.id)
    local space = dst and (maxStack - dst.count) or maxStack
    local move = math.min(qty, space)
    if move <= 0 then return false, "slot full" end
    local ctx = { fromId = fromId, toId = toId, itemId = src.id, amount = move, actorId = actorId }
    if not Session.Dispatch("game.container.before_transfer", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    src.count = src.count - move
    if src.count <= 0 then srcSlots[fromIndex] = nil end
    if dst then dst.count = dst.count + move else dstSlots[toIndex] = { id = src.id, count = move, roll = src.roll } end
    writeSlots(fromId, srcSlots, srcCap)
    if fromId ~= toId then writeSlots(toId, dstSlots, dstCap) end
    return true, move
end

function Containers.RestoreSlots(containerId, snapshot)
    local _, cap = readSlots(containerId)
    writeSlots(containerId, copySlots(snapshot), cap)
end

function Containers.Watch(containerId, fn)
    Containers._watchers[containerId] = Containers._watchers[containerId] or {}
    table.insert(Containers._watchers[containerId], fn)
end

function Containers.Unwatch(containerId, fn)
    local list = Containers._watchers[containerId]
    if not list then return end
    for i = #list, 1, -1 do
        if fn == nil or list[i] == fn then table.remove(list, i) end
    end
end

return Containers
