-- core/Spawner.lua
-- Authoritative helpers used by the engine spawner runtime. Reuses core.Loot and core.Containers.

local Session = require("core.Session")
local Items = require("core.Items")
local Loot = require("core.Loot")
local Containers = require("core.Containers")
local Inventory = require("core.Inventory")

local Spawner = {}

local function totalCount(slots)
    local total = 0
    for _, slot in pairs(slots or {}) do
        if type(slot) == "table" and type(slot.id) == "string" then
            total = total + math.max(0, math.floor(tonumber(slot.count) or 0))
        end
    end
    return total
end

function Spawner.LootTableExists(args)
    local id = tostring(args and args.tableId or "")
    local item = id:match("^@item/(.+)$")
    if item then return Items.Get(item) ~= nil end
    return id ~= "" and Loot.GetTable(id) ~= nil
end

function Spawner.SeedLoot(args)
    if not Session.IsAuthoritative() then return { ok = false, error = "not authoritative" } end
    local containerId = tostring(args and args.containerId or "")
    local tableId = tostring(args and args.tableId or "")
    if containerId == "" then return { ok = false, error = "missing container" } end
    if not Spawner.LootTableExists(args) then return { ok = false, error = "unknown loot table" } end
    Containers.Open(containerId, {
        capacity = math.max(8, math.floor(tonumber(args.capacity) or 24)),
        scope = "world", transient = true,
        actorId = "container:" .. containerId,
    })
    local item = tableId:match("^@item/(.+)$")
    if item then
        Containers.Add(containerId, item, 1)
    else
        Loot.GrantToContainer(containerId, tableId, { actorId = tostring(args.spawnerId or containerId) })
    end
    local total = totalCount(Containers.GetSlots(containerId))
    if total == 0 then Containers.ReleaseTransient(containerId) end
    return { ok = true, total = total }
end

function Spawner.ReleaseLoot(args)
    Containers.ReleaseTransient(args.containerId)
end

function Spawner.LootCount(args)
    local containerId = tostring(args and args.containerId or "")
    if containerId == "" then return 0 end
    return totalCount(Containers.GetSlots(containerId))
end

function Spawner.CollectLoot(args)
    if not Session.IsAuthoritative() then return { ok = false, error = "not authoritative" } end
    local containerId = tostring(args and args.containerId or "")
    local actor = Session.NormalizeActorId(tostring(args and args.actorId or ""))
    if containerId == "" or actor == "" then return { ok = false, error = "invalid request" } end
    Inventory.EnsureActor(actor)
    local invId = Inventory.GetContainerId(actor)
    local totals, ids = {}, {}
    for _, slot in pairs(Containers.GetSlots(containerId) or {}) do
        if type(slot) == "table" and type(slot.id) == "string" then
            local count = math.max(0, math.floor(tonumber(slot.count) or 0))
            if count > 0 then
                if not totals[slot.id] then ids[#ids + 1] = slot.id end
                totals[slot.id] = (totals[slot.id] or 0) + count
            end
        end
    end
    table.sort(ids)
    local taken = 0
    for _, itemId in ipairs(ids) do
        local ok, added = Containers.Transfer(containerId, invId, itemId, totals[itemId], actor)
        if ok and (tonumber(added) or 0) > 0 then
            taken = taken + added
        end
    end
    if taken > 0 then
        Inventory.SyncActor(actor)
    end
    local remaining = totalCount(Containers.GetSlots(containerId))
    if taken > 0 then
        Session.Dispatch("game.spawner.loot_collected", {
            actorId = actor, containerId = containerId, taken = taken, remaining = remaining,
        }, false)
    end
    if taken <= 0 then return { ok = false, error = "inventory full", taken = 0, remaining = remaining } end
    return { ok = true, taken = taken, remaining = remaining }
end

return Spawner
