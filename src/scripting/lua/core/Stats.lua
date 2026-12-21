-- core/Stats.lua
-- Actor-scoped base stats + named flat modifiers + named multipliers.
-- Default scope is "realm" so player stats follow the player across zones/servers.
-- Zero hardcoded game stats: register definitions via Stats.RegisterStat(spec).

local Session = require("core.Session")
local WorldEvents = require("core.WorldEvents")
local WorldEventManager = require("lib.WorldEventManager")

local SECTION_STATS = "stats"
local CHANNEL_NAME = "ink:stats"

local function copyTable(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local Stats = {
    _scope = "realm",
    _defs = {},
    _modifiers = {},    -- actorKey -> sourceId -> statName -> delta
    _multipliers = {},  -- actorKey -> sourceId -> statName -> multiplier
    _clientCache = {},
    _channel = nil,
    _syncSub = nil,
    _initialized = false,
}

local function resolveActor(actorId) return Session.NormalizeActorId(actorId) end
local function actorKey(actorId) return resolveActor(actorId):lower() end

local function readBase(actorId)
    local actor = resolveActor(actorId)
    if Session.IsRemoteClient() then
        local c = Stats._clientCache[actorKey(actor)]
        return copyTable(c and c.base)
    end
    local data = PlayerData and PlayerData.Get(actor, SECTION_STATS, Stats._scope)
    return type(data) == "table" and copyTable(data) or {}
end

local function writeBase(actorId, tbl)
    local actor = resolveActor(actorId)
    if PlayerData and PlayerData.Set then
        PlayerData.Set(actor, SECTION_STATS, copyTable(tbl), Stats._scope)
    end
end

local function pushToActor(actorId)
    if not (Stats._channel and Session.IsDedicated()) then return end
    local actor = resolveActor(actorId)
    Stats._channel:EmitTo(actor, "sync", {
        actorId = actor,
        base = readBase(actor),
        effective = Stats.GetAll(actor),
    })
end

function Stats.GetScope() return Stats._scope end

function Stats.RegisterStat(spec)
    assert(type(spec) == "table" and type(spec.name) == "string" and spec.name ~= "")
    Stats._defs[spec.name] = {
        name = spec.name,
        default = tonumber(spec.default) or 0,
        min = tonumber(spec.min),
        max = tonumber(spec.max),
        description = spec.description or "",
    }
end

function Stats.GetDef(name) return Stats._defs[name] end
function Stats.GetDefs() return copyTable(Stats._defs) end

local function clampStat(name, value)
    local def = Stats._defs[name]
    if def then
        if def.min ~= nil and value < def.min then value = def.min end
        if def.max ~= nil and value > def.max then value = def.max end
    end
    return value
end

function Stats.EnsureDefaults(actorId, defaults)
    if not Session.IsAuthoritative() then return end
    local actor = resolveActor(actorId)
    local tbl = readBase(actor)
    local changed = false
    for name, def in pairs(Stats._defs) do
        if tbl[name] == nil then tbl[name] = def.default; changed = true end
    end
    if type(defaults) == "table" then
        for name, val in pairs(defaults) do
            if tbl[name] == nil then tbl[name] = val; changed = true end
        end
    end
    if changed then writeBase(actor, tbl); pushToActor(actor) end
end

function Stats.GetBase(actorId, name)
    local tbl = readBase(actorId)
    if tbl[name] ~= nil then return tonumber(tbl[name]) or 0 end
    local def = Stats._defs[name]
    return def and def.default or 0
end

function Stats.SetBase(actorId, name, value)
    if not Session.IsAuthoritative() then return Stats.GetBase(actorId, name) end
    local actor = resolveActor(actorId)
    local tbl = readBase(actor)
    local oldValue = tbl[name] ~= nil and (tonumber(tbl[name]) or 0) or (Stats._defs[name] and Stats._defs[name].default or 0)
    local newValue = clampStat(name, tonumber(value) or 0)
    if oldValue == newValue and tbl[name] ~= nil then return newValue end
    tbl[name] = newValue
    writeBase(actor, tbl)
    pushToActor(actor)
    Session.Dispatch("game.stats.changed", {
        actorId = actor, stat = name, oldValue = oldValue, newValue = newValue, effective = Stats.Get(actor, name),
    }, false)
    return newValue
end

function Stats.AddBase(actorId, name, delta)
    return Stats.SetBase(actorId, name, Stats.GetBase(actorId, name) + (tonumber(delta) or 0))
end

function Stats.SetModifier(actorId, sourceId, statName, delta)
    if not Session.IsAuthoritative() then return end
    local k = actorKey(actorId)
    Stats._modifiers[k] = Stats._modifiers[k] or {}
    Stats._modifiers[k][sourceId] = Stats._modifiers[k][sourceId] or {}
    if delta == nil or delta == 0 then
        Stats._modifiers[k][sourceId][statName] = nil
    else
        Stats._modifiers[k][sourceId][statName] = tonumber(delta) or 0
    end
    pushToActor(actorId)
    Session.Dispatch("game.stats.changed", { actorId = resolveActor(actorId), stat = statName, source = sourceId }, false)
end

function Stats.SetMultiplier(actorId, sourceId, statName, mult)
    if not Session.IsAuthoritative() then return end
    local k = actorKey(actorId)
    Stats._multipliers[k] = Stats._multipliers[k] or {}
    Stats._multipliers[k][sourceId] = Stats._multipliers[k][sourceId] or {}
    if mult == nil or mult == 1 then
        Stats._multipliers[k][sourceId][statName] = nil
    else
        Stats._multipliers[k][sourceId][statName] = tonumber(mult) or 1
    end
    pushToActor(actorId)
    Session.Dispatch("game.stats.changed", { actorId = resolveActor(actorId), stat = statName, source = sourceId }, false)
end

function Stats.ReplaceModifiers(actorId, sourceId, values)
    if not Session.IsAuthoritative() then return end
    local k = actorKey(actorId)
    Stats._modifiers[k] = Stats._modifiers[k] or {}
    Stats._modifiers[k][sourceId] = copyTable(values)
    pushToActor(actorId)
    Session.Dispatch("game.stats.changed", { actorId = resolveActor(actorId), source = sourceId }, false)
end

function Stats.RemoveSource(actorId, sourceId)
    if not Session.IsAuthoritative() then return end
    local k = actorKey(actorId)
    if Stats._modifiers[k] then Stats._modifiers[k][sourceId] = nil end
    if Stats._multipliers[k] then Stats._multipliers[k][sourceId] = nil end
    pushToActor(actorId)
    Session.Dispatch("game.stats.changed", { actorId = resolveActor(actorId), source = sourceId }, false)
end

function Stats.Get(actorId, name)
    if Session.IsRemoteClient() then
        local c = Stats._clientCache[actorKey(actorId)]
        if c and c.effective and c.effective[name] ~= nil then return tonumber(c.effective[name]) or 0 end
        return Stats.GetBase(actorId, name)
    end
    local val = Stats.GetBase(actorId, name)
    local k = actorKey(actorId)
    if Stats._modifiers[k] then
        for _, map in pairs(Stats._modifiers[k]) do
            if map[name] then val = val + map[name] end
        end
    end
    if Stats._multipliers[k] then
        for _, map in pairs(Stats._multipliers[k]) do
            if map[name] then val = val * map[name] end
        end
    end
    return clampStat(name, val)
end

function Stats.GetAll(actorId)
    if Session.IsRemoteClient() then
        local c = Stats._clientCache[actorKey(actorId)]
        return copyTable(c and c.effective)
    end
    local out = {}
    local base = readBase(actorId)
    for name in pairs(Stats._defs) do out[name] = Stats.Get(actorId, name) end
    for name in pairs(base) do if out[name] == nil then out[name] = Stats.Get(actorId, name) end end
    local k = actorKey(actorId)
    if Stats._modifiers[k] then
        for _, map in pairs(Stats._modifiers[k]) do
            for name in pairs(map) do if out[name] == nil then out[name] = Stats.Get(actorId, name) end end
        end
    end
    return out
end

function Stats.Init(opts)
    if Stats._initialized then return Stats end
    opts = opts or {}
    Stats._scope = (opts.scope == "world") and "world" or "realm"
    Stats._initialized = true

    local function evalStat(actorId, cond)
        local actual = cond.base and Stats.GetBase(actorId, cond.name) or Stats.Get(actorId, cond.name)
        return WorldEventManager.CompareNumber(actual, cond.value, cond.op)
    end
    WorldEvents.RegisterCondition("stat", evalStat)
    WorldEvents.RegisterCondition("attribute", evalStat)

    Stats._channel = Session.OpenChannel(CHANNEL_NAME, "core_stats")
    if Stats._channel then
        if Session.IsRemoteClient() then
            Stats._channel:On("sync", function(_, payload)
                if type(payload) ~= "table" or type(payload.actorId) ~= "string" then return end
                Stats._clientCache[actorKey(payload.actorId)] = {
                    base = copyTable(payload.base),
                    effective = copyTable(payload.effective),
                }
                Session.Dispatch("game.stats.synced", { actorId = payload.actorId }, false)
            end)
        elseif Session.IsDedicated() then
            Stats._channel:Handle("request_sync", function(sender)
                local actor = resolveActor(sender)
                return { ok = true, actorId = actor, base = readBase(actor), effective = Stats.GetAll(actor) }
            end)
        end
    end

    if Session.IsDedicated() and not Stats._syncSub then
        Stats._syncSub = Session.On("game.session.client_sync", function(ctx)
            if ctx and ctx.actorId then pushToActor(ctx.actorId) end
        end, "core_stats")
    end

    return Stats
end

function Stats.Shutdown()
    if Stats._syncSub then Session.Off(Stats._syncSub); Stats._syncSub = nil end
    if Stats._channel then Stats._channel:Close(); Stats._channel = nil end
    Stats._modifiers = {}
    Stats._multipliers = {}
    Stats._clientCache = {}
    Stats._initialized = false
end

return Stats
