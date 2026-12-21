-- core/Loot.lua
-- Generic weighted loot tables. Zero hardcoded tables: register via Loot.RegisterTable(id, spec).

local Session = require("core.Session")
local Containers = require("core.Containers")

local Loot = {
    _tables = {},
}

function Loot.RegisterTable(id, spec)
    assert(type(id) == "string" and id ~= "" and type(spec) == "table")
    Loot._tables[id] = {
        id = id,
        entries = spec.entries or spec,
        rolls = math.max(1, math.floor(tonumber(spec.rolls) or 1)),
    }
end

function Loot.GetTable(id) return Loot._tables[id] end

function Loot.Roll(tableId, ctx, rng)
    local tbl = Loot._tables[tableId]
    if not tbl then return {} end
    rng = rng or math.random
    local totals = {}
    local entries = tbl.entries or {}
    for _ = 1, tbl.rolls do
        local weightSum = 0
        for i = 1, #entries do
            local e = entries[i]
            if not e.condition or e.condition(ctx) then
                weightSum = weightSum + math.max(0, tonumber(e.weight) or 1)
            end
        end
        if weightSum > 0 then
            local pick = rng() * weightSum
            for i = 1, #entries do
                local e = entries[i]
                if not e.condition or e.condition(ctx) then
                    pick = pick - math.max(0, tonumber(e.weight) or 1)
                    if pick <= 0 then
                        if e.id then
                            local lo = math.floor(tonumber(e.min or e.count or 1) or 1)
                            local hi = math.floor(tonumber(e.max or e.count or lo) or lo)
                            local qty = hi > lo and math.floor(lo + rng() * (hi - lo + 1)) or lo
                            if qty > 0 then totals[e.id] = (totals[e.id] or 0) + qty end
                        end
                        break
                    end
                end
            end
        end
    end
    local drops = {}
    for id, count in pairs(totals) do drops[#drops + 1] = { id = id, count = count } end
    table.sort(drops, function(a, b) return a.id < b.id end)
    return drops
end

function Loot.GrantToContainer(containerId, tableId, ctx, rng)
    if not Session.IsAuthoritative() then return {}, "not authoritative" end
    local drops = Loot.Roll(tableId, ctx, rng)
    local granted = {}
    for i = 1, #drops do
        local d = drops[i]
        local added, overflow = Containers.Add(containerId, d.id, d.count)
        granted[#granted + 1] = { id = d.id, count = added, overflow = overflow }
    end
    if #granted > 0 then
        Session.Dispatch("game.loot.granted", {
            containerId = containerId,
            tableId = tableId,
            actorId = type(ctx) == "table" and ctx.actorId or nil,
            drops = granted,
        }, false)
    end
    return granted
end

return Loot
