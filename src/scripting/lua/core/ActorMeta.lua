-- core/ActorMeta.lua
-- Authority-first, PlayerData-persisted per-actor narrative metadata:
--   - Relationships (actor -> target affinity scores + configurable tier labels)
--   - Lore keys (per-actor boolean discovery / story flags)
-- Default scope is "realm" so relationships and discoveries travel across zones/servers.

local Session = require("core.Session")
local WorldEventManager = require("lib.WorldEventManager")

local SECTION_RELATIONSHIPS = "relationships"
local SECTION_LORE_KEYS = "lore_keys"
local CHANNEL_NAME = "ink:actor_meta"

local DEFAULT_RELATIONSHIP_TIERS = {
    { id = "hatred",          label = "Hatred",          min = -10, max = -7 },
    { id = "strong_dislike",  label = "Strong Dislike",  min = -6,  max = -4 },
    { id = "distrust",        label = "Distrust",        min = -3,  max = -1 },
    { id = "neutral",         label = "Neutral",         min = 0,   max = 0  },
    { id = "acquaintance",    label = "Acquaintance",    min = 1,   max = 3  },
    { id = "friendly",        label = "Friendly",        min = 4,   max = 6  },
    { id = "trusted_ally",    label = "Trusted Ally",    min = 7,   max = 8  },
    { id = "close_companion", label = "Close Companion", min = 9,   max = 9  },
    { id = "deep_bond",       label = "Deep Bond",       min = 10,  max = 10 },
}

local function copyTable(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local function copyTiers(tiers)
    local out = {}
    for i = 1, #tiers do
        local t = tiers[i]
        out[i] = { id = t.id, label = t.label, min = t.min, max = t.max }
    end
    table.sort(out, function(a, b)
        local amin, bmin = a.min or -math.huge, b.min or -math.huge
        if amin ~= bmin then return amin < bmin end
        return (a.max or math.huge) < (b.max or math.huge)
    end)
    return out
end

local function isFiniteNumber(v)
    return type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge
end

local function normalizeKey(key, label)
    assert(type(key) == "string", (label or "key") .. " must be a string")
    local trimmed = key:match("^%s*(.-)%s*$")
    assert(trimmed ~= "", (label or "key") .. " must be non-empty")
    return trimmed
end

local ActorMeta = {
    _scope = "realm",
    _clientCache = {},
    _channel = nil,
    _syncSub = nil,
    _initialized = false,
    _tiers = copyTiers(DEFAULT_RELATIONSHIP_TIERS),
    _bounds = { min = nil, max = nil },
}

local function resolveActor(actorId) return Session.NormalizeActorId(actorId) end
local function actorKey(actorId) return resolveActor(actorId):lower() end

local function readSection(actorId, section)
    local actor = resolveActor(actorId)
    if Session.IsRemoteClient() then
        local cached = ActorMeta._clientCache[actorKey(actor)]
        return copyTable(cached and cached[section])
    end
    if PlayerData and PlayerData.Get then
        local data = PlayerData.Get(actor, section, ActorMeta._scope)
        return type(data) == "table" and copyTable(data) or {}
    end
    return {}
end

local function writeSection(actorId, section, tbl)
    local actor = resolveActor(actorId)
    if PlayerData and PlayerData.Set then
        PlayerData.Set(actor, section, copyTable(tbl), ActorMeta._scope)
    end
end

local function pushToActor(actorId)
    if not (ActorMeta._channel and Session.IsDedicated()) then return end
    local actor = resolveActor(actorId)
    ActorMeta._channel:EmitTo(actor, "sync", {
        actorId = actor,
        relationships = readSection(actor, SECTION_RELATIONSHIPS),
        loreKeys = readSection(actor, SECTION_LORE_KEYS),
    })
end

function ActorMeta.GetScope() return ActorMeta._scope end

function ActorMeta.Init(opts)
    if ActorMeta._initialized then return ActorMeta end
    opts = opts or {}
    ActorMeta._scope = (opts.scope == "world") and "world" or "realm"
    ActorMeta._initialized = true

    ActorMeta._channel = Session.OpenChannel(CHANNEL_NAME, "core_actor_meta")
    if ActorMeta._channel then
        if Session.IsRemoteClient() then
            ActorMeta._channel:On("sync", function(_, payload)
                if type(payload) ~= "table" or type(payload.actorId) ~= "string" then return end
                local actor = resolveActor(payload.actorId)
                ActorMeta._clientCache[actorKey(actor)] = {
                    [SECTION_RELATIONSHIPS] = copyTable(payload.relationships),
                    [SECTION_LORE_KEYS] = copyTable(payload.loreKeys),
                }
                Session.Dispatch("game.actor_meta.synced", { actorId = actor }, false)
            end)
        elseif Session.IsDedicated() then
            ActorMeta._channel:Handle("request_sync", function(sender)
                local actor = resolveActor(sender)
                return {
                    ok = true,
                    actorId = actor,
                    relationships = readSection(actor, SECTION_RELATIONSHIPS),
                    loreKeys = readSection(actor, SECTION_LORE_KEYS),
                }
            end)
        end
    end

    if Session.IsDedicated() and not ActorMeta._syncSub then
        ActorMeta._syncSub = Session.On("game.session.client_sync", function(ctx)
            if ctx and ctx.actorId then pushToActor(ctx.actorId) end
        end, "core_actor_meta")
    end

    return ActorMeta
end

function ActorMeta.Shutdown()
    if ActorMeta._syncSub then Session.Off(ActorMeta._syncSub); ActorMeta._syncSub = nil end
    if ActorMeta._channel then ActorMeta._channel:Close(); ActorMeta._channel = nil end
    ActorMeta._clientCache = {}
    ActorMeta._initialized = false
end

function ActorMeta.SetRelationshipTiers(tiers)
    assert(type(tiers) == "table" and #tiers > 0)
    ActorMeta._tiers = copyTiers(tiers)
end

function ActorMeta.GetRelationshipTiers() return copyTiers(ActorMeta._tiers) end

function ActorMeta.SetRelationshipBounds(minVal, maxVal)
    ActorMeta._bounds = { min = minVal, max = maxVal }
end

function ActorMeta.GetRelationshipBounds() return ActorMeta._bounds.min, ActorMeta._bounds.max end

local function clampRel(value)
    local lo, hi = ActorMeta._bounds.min, ActorMeta._bounds.max
    if lo ~= nil and value < lo then value = lo end
    if hi ~= nil and value > hi then value = hi end
    return value
end

function ActorMeta.DescribeRelationship(value)
    assert(isFiniteNumber(value), "DescribeRelationship expects a finite number")
    local tiers = ActorMeta._tiers
    local chosen = tiers[#tiers]
    for i = 1, #tiers do
        local t = tiers[i]
        local lo, hi = t.min or -math.huge, t.max or math.huge
        if value >= lo and value <= hi then chosen = t; break end
        if value < lo then chosen = tiers[i > 1 and (i - 1) or 1]; break end
    end
    return { id = chosen.id, label = chosen.label or chosen.id, min = chosen.min, max = chosen.max }
end

function ActorMeta.GetRelationship(actorId, targetId)
    local target = normalizeKey(targetId, "relationship target")
    local tbl = readSection(actorId, SECTION_RELATIONSHIPS)
    return tonumber(tbl[target]) or 0
end

function ActorMeta.GetAllRelationships(actorId) return readSection(actorId, SECTION_RELATIONSHIPS) end

function ActorMeta.GetRelationshipTier(actorId, targetId)
    return ActorMeta.DescribeRelationship(ActorMeta.GetRelationship(actorId, targetId))
end

function ActorMeta.SetRelationship(actorId, targetId, value)
    local target = normalizeKey(targetId, "relationship target")
    if not Session.IsAuthoritative() then return ActorMeta.GetRelationship(actorId, target) end
    assert(isFiniteNumber(value), "Relationship value must be a finite number")
    local actor = resolveActor(actorId)
    local newValue = clampRel(value)
    local tbl = readSection(actor, SECTION_RELATIONSHIPS)
    local oldValue = tonumber(tbl[target]) or 0
    if oldValue == newValue and tbl[target] ~= nil then return newValue end
    tbl[target] = newValue
    writeSection(actor, SECTION_RELATIONSHIPS, tbl)
    pushToActor(actor)
    if oldValue ~= newValue then
        local tier = ActorMeta.DescribeRelationship(newValue)
        Session.Dispatch("game.actor_meta.relationship_changed", {
            actorId = actor, target = target, oldValue = oldValue, newValue = newValue, tier = tier,
        }, false)
        Session.Dispatch("game.actor_meta.changed", {
            actorId = actor, dataType = "relationship", key = target, oldValue = oldValue, newValue = newValue,
        }, false)
    end
    return newValue
end

function ActorMeta.AddRelationship(actorId, targetId, delta)
    assert(isFiniteNumber(delta), "Relationship delta must be a finite number")
    return ActorMeta.SetRelationship(actorId, targetId, ActorMeta.GetRelationship(actorId, targetId) + delta)
end

function ActorMeta.ClearRelationship(actorId, targetId)
    local target = normalizeKey(targetId, "relationship target")
    if not Session.IsAuthoritative() then return false end
    local actor = resolveActor(actorId)
    local tbl = readSection(actor, SECTION_RELATIONSHIPS)
    if tbl[target] == nil then return false end
    local oldValue = tonumber(tbl[target]) or 0
    tbl[target] = nil
    writeSection(actor, SECTION_RELATIONSHIPS, tbl)
    pushToActor(actor)
    Session.Dispatch("game.actor_meta.relationship_changed", {
        actorId = actor, target = target, oldValue = oldValue, newValue = 0, tier = ActorMeta.DescribeRelationship(0),
    }, false)
    Session.Dispatch("game.actor_meta.changed", {
        actorId = actor, dataType = "relationship", key = target, oldValue = oldValue, newValue = 0,
    }, false)
    return true
end

function ActorMeta.HasLoreKey(actorId, key)
    local k = normalizeKey(key, "lore key")
    return readSection(actorId, SECTION_LORE_KEYS)[k] == true
end

ActorMeta.GetLoreKey = ActorMeta.HasLoreKey

function ActorMeta.GetAllLoreKeys(actorId) return readSection(actorId, SECTION_LORE_KEYS) end

function ActorMeta.SetLoreKey(actorId, key, value)
    local k = normalizeKey(key, "lore key")
    assert(type(value) == "boolean", "Lore key value must be boolean")
    if not Session.IsAuthoritative() then return ActorMeta.HasLoreKey(actorId, k) end
    local actor = resolveActor(actorId)
    local tbl = readSection(actor, SECTION_LORE_KEYS)
    local oldValue = tbl[k] == true
    if oldValue == value and tbl[k] ~= nil then return value end
    tbl[k] = value
    writeSection(actor, SECTION_LORE_KEYS, tbl)
    pushToActor(actor)
    if oldValue ~= value then
        Session.Dispatch("game.actor_meta.lore_changed", {
            actorId = actor, key = k, oldValue = oldValue, newValue = value,
        }, false)
        Session.Dispatch("game.actor_meta.changed", {
            actorId = actor, dataType = "loreKey", key = k, oldValue = oldValue, newValue = value,
        }, false)
    end
    return value
end

function ActorMeta.ClearLoreKey(actorId, key)
    local k = normalizeKey(key, "lore key")
    if not Session.IsAuthoritative() then return false end
    local actor = resolveActor(actorId)
    local tbl = readSection(actor, SECTION_LORE_KEYS)
    if tbl[k] == nil then return false end
    local oldValue = tbl[k] == true
    tbl[k] = nil
    writeSection(actor, SECTION_LORE_KEYS, tbl)
    pushToActor(actor)
    Session.Dispatch("game.actor_meta.lore_changed", {
        actorId = actor, key = k, oldValue = oldValue, newValue = false,
    }, false)
    Session.Dispatch("game.actor_meta.changed", {
        actorId = actor, dataType = "loreKey", key = k, oldValue = oldValue, newValue = false,
    }, false)
    return true
end

local EVALUATORS = {
    relationship = function(actorId, cond)
        return WorldEventManager.CompareNumber(ActorMeta.GetRelationship(actorId, cond.name), cond.value, cond.op)
    end,
    loreKey = function(actorId, cond)
        assert(type(cond.value) == "boolean", "loreKey condition requires boolean value")
        return ActorMeta.HasLoreKey(actorId, cond.name) == cond.value
    end,
    lore = function(actorId, cond)
        assert(type(cond.value) == "boolean", "lore condition requires boolean value")
        return ActorMeta.HasLoreKey(actorId, cond.name) == cond.value
    end,
}

function ActorMeta.MeetsConditions(actorId, conditions)
    if type(actorId) ~= "string" or not actorId:find("%S") then return false end
    return WorldEventManager.MeetsConditions(resolveActor(actorId), conditions, EVALUATORS)
end

function ActorMeta.MeetsCriteria(actorId, criteriaMap)
    if type(actorId) ~= "string" or not actorId:find("%S") then
        local out = {}
        for name in pairs(criteriaMap) do out[name] = false end
        return out
    end
    return WorldEventManager.MeetsCriteria(resolveActor(actorId), criteriaMap, EVALUATORS)
end

function ActorMeta.Requires(conditions, failureReason)
    local normalized = type(conditions) == "function" and { conditions } or conditions
    return function(actorId)
        if type(actorId) ~= "string" or not actorId:find("%S") then return false, "requires an actor" end
        if ActorMeta.MeetsConditions(actorId, normalized) then return true end
        return false, failureReason or "Requirements not met"
    end
end

return ActorMeta
