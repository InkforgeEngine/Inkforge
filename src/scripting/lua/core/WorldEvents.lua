-- core/WorldEvents.lua
-- Authority-first, PlayerData-persisted event & storylet engine.
-- Default scope is "realm" so player narrative history travels across zones/servers.
-- Optional modules (Stats, Progression, Inventory, NpcBridge) register their own evaluators on Init.

local Session = require("core.Session")
local ActorMeta = require("core.ActorMeta")
local WorldEventManager = require("lib.WorldEventManager")

local SECTION_WORLD_EVENTS = "world_events"
local CHANNEL_NAME = "ink:world_events"

local function copyTable(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local function isFiniteNumber(v)
    return type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge
end

local function resolveActor(actorId) return Session.NormalizeActorId(actorId) end
local function actorKey(actorId) return resolveActor(actorId):lower() end

local WorldEvents = {
    _scope = "realm",
    _clientCache = {},
    _channel = nil,
    _sessionSubs = {},
    _syncSub = nil,
    _pdUnsub = nil,
    _initialized = false,
    _reactive = true,
    _triggerLinked = true,
}

local function readHistory(actorId)
    local actor = resolveActor(actorId)
    if Session.IsRemoteClient() then
        return copyTable(WorldEvents._clientCache[actorKey(actor)])
    end
    if PlayerData and PlayerData.Get then
        local data = PlayerData.Get(actor, SECTION_WORLD_EVENTS, WorldEvents._scope)
        return type(data) == "table" and copyTable(data) or {}
    end
    return {}
end

local function writeHistory(actorId, tbl)
    local actor = resolveActor(actorId)
    if PlayerData and PlayerData.Set then
        PlayerData.Set(actor, SECTION_WORLD_EVENTS, copyTable(tbl), WorldEvents._scope)
    end
end

local function pushToActor(actorId)
    if not (WorldEvents._channel and Session.IsDedicated()) then return end
    local actor = resolveActor(actorId)
    WorldEvents._channel:EmitTo(actor, "sync", { actorId = actor, history = readHistory(actor) })
end

local BUILTIN_CONDITIONS = {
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
    gameKey = function(_, cond)
        assert(type(cond.name) == "string" and cond.name ~= "", "gameKey condition requires a name")
        local key = GameKeys and GameKeys.Get and GameKeys.Get(cond.name) or nil
        if cond.state ~= nil then return key ~= nil and key:GetState() == cond.state end
        local actual = key and key:GetValue() or nil
        if type(cond.value) == "boolean" then
            if actual == nil then actual = false end
            return actual == cond.value
        elseif isFiniteNumber(cond.value) then
            if actual == nil then actual = 0 end
            return WorldEventManager.CompareNumber(actual, cond.value, cond.op)
        end
        return actual == cond.value
    end,
    event = function(actorId, cond)
        local count = WorldEvents.GetExecutionCount(actorId, cond.name)
        if type(cond.value) == "boolean" then return (count > 0) == cond.value end
        return WorldEventManager.CompareNumber(count, cond.value ~= nil and cond.value or 1, cond.op)
    end,
    executed = function(actorId, cond)
        local count = WorldEvents.GetExecutionCount(actorId, cond.name)
        if type(cond.value) == "boolean" then return (count > 0) == cond.value end
        return WorldEventManager.CompareNumber(count, cond.value ~= nil and cond.value or 1, cond.op)
    end,
    predicate = function(actorId, cond)
        local fn = cond.fn or cond.value
        assert(type(fn) == "function", "predicate condition requires a function")
        return not not fn(actorId)
    end,
}

WorldEvents._manager = WorldEventManager.New({
    keyOf = actorKey,
    conditions = BUILTIN_CONDITIONS,
    historyStore = {
        getCount = function(subjectKey, eventId)
            local tbl = readHistory(subjectKey)
            return tonumber(tbl[eventId]) or 0
        end,
        setCount = function(subjectKey, eventId, count)
            local tbl = readHistory(subjectKey)
            tbl[eventId] = count
            writeHistory(subjectKey, tbl)
        end,
        clear = function(subjectKey, eventId)
            if eventId ~= nil then
                local tbl = readHistory(subjectKey)
                if tbl[eventId] ~= nil then tbl[eventId] = nil; writeHistory(subjectKey, tbl) end
            else
                writeHistory(subjectKey, {})
            end
        end,
    },
    beforeTrigger = function(actorId, event)
        local ctx = { actorId = resolveActor(actorId), eventId = event:Id(), name = event.name }
        local allowed = Session.Dispatch("game.world_events.before_trigger", ctx, true)
        return allowed ~= false and ctx.cancel ~= true
    end,
    onTriggered = function(actorId, event, count)
        local actor = resolveActor(actorId)
        pushToActor(actor)
        Session.Dispatch("game.world_events.triggered", {
            actorId = actor, eventId = event:Id(), name = event.name, executionCount = count,
        }, false)
    end,
})

local function onActorEvent(ctx)
    if not WorldEvents._reactive then return end
    if type(ctx) ~= "table" or type(ctx.actorId) ~= "string" or not ctx.actorId:find("%S") then return end
    WorldEvents._manager.EvaluateReactive(resolveActor(ctx.actorId), WorldEvents._triggerLinked)
end

local REACTIVE_SECTIONS = { relationships = true, lore_keys = true, stats = true }

function WorldEvents.GetScope() return WorldEvents._scope end

function WorldEvents.Init(opts)
    if WorldEvents._initialized then return WorldEvents end
    opts = opts or {}
    WorldEvents._scope = (opts.scope == "world") and "world" or "realm"
    if opts.reactive ~= nil then WorldEvents._reactive = opts.reactive == true end
    if opts.triggerLinked ~= nil then WorldEvents._triggerLinked = opts.triggerLinked == true end
    WorldEvents._initialized = true

    WorldEvents._channel = Session.OpenChannel(CHANNEL_NAME, "core_world_events")
    if WorldEvents._channel then
        if Session.IsRemoteClient() then
            WorldEvents._channel:On("sync", function(_, payload)
                if type(payload) ~= "table" or type(payload.actorId) ~= "string" then return end
                local actor = resolveActor(payload.actorId)
                WorldEvents._clientCache[actorKey(actor)] = copyTable(payload.history)
                Session.Dispatch("game.world_events.synced", { actorId = actor }, false)
            end)
        elseif Session.IsDedicated() then
            WorldEvents._channel:Handle("request_sync", function(sender)
                local actor = resolveActor(sender)
                return { ok = true, actorId = actor, history = readHistory(actor) }
            end)
        end
    end

    if Session.IsDedicated() and not WorldEvents._syncSub then
        WorldEvents._syncSub = Session.On("game.session.client_sync", function(ctx)
            if ctx and ctx.actorId then pushToActor(ctx.actorId) end
        end, "core_world_events")
    end

    if Session.IsAuthoritative() then
        local watched = {
            "game.actor_meta.changed",
            "game.stats.changed",
            "game.progression.level_up",
            "game.craft.completed",
            "game.harvest.completed",
            "game.loot.granted",
            "game.inventory.equipment_changed",
            "game.inventory.item_used",
            "game.vitals.died",
            "game.dialogue.choice",
        }
        for i = 1, #watched do
            WorldEvents._sessionSubs[#WorldEvents._sessionSubs + 1] =
                Session.On(watched[i], onActorEvent, "core_world_events")
        end
        if PlayerData and PlayerData.OnChanged then
            WorldEvents._pdUnsub = PlayerData.OnChanged(function(actorId, section, _, _, scope)
                if not WorldEvents._reactive or scope ~= WorldEvents._scope then return end
                if type(actorId) ~= "string" or not actorId:find("%S") then return end
                if not REACTIVE_SECTIONS[section] then return end
                WorldEvents._manager.EvaluateReactive(resolveActor(actorId), WorldEvents._triggerLinked)
            end, WorldEvents._scope)
        end
    end

    return WorldEvents
end

function WorldEvents.Shutdown()
    if WorldEvents._syncSub then Session.Off(WorldEvents._syncSub); WorldEvents._syncSub = nil end
    for i = 1, #WorldEvents._sessionSubs do Session.Off(WorldEvents._sessionSubs[i]) end
    WorldEvents._sessionSubs = {}
    if type(WorldEvents._pdUnsub) == "function" then pcall(WorldEvents._pdUnsub) end
    WorldEvents._pdUnsub = nil
    if WorldEvents._channel then WorldEvents._channel:Close(); WorldEvents._channel = nil end
    WorldEvents._clientCache = {}
    WorldEvents._manager._running = {}
    WorldEvents._manager._reactive = {}
    WorldEvents._initialized = false
end

function WorldEvents.Register(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    local id = spec.id
    local wasActive = WorldEvents._manager.IsActive(id)
    if WorldEvents._manager.GetEvent(id) then WorldEvents._manager.RemoveEvent(id) end
    local copy = copyTable(spec)
    copy.replace = true
    copy.active = (spec.active ~= nil) and (spec.active == true) or wasActive
    return WorldEvents._manager.AddEvent(copy)
end

WorldEvents.AddEvent = WorldEvents.Register
function WorldEvents.Unregister(id) return WorldEvents._manager.RemoveEvent(id) end
function WorldEvents.Get(id) return WorldEvents._manager.GetEvent(id) end
function WorldEvents.List() return WorldEvents._manager.ListEvents() end
function WorldEvents.ListByTag(tag) return WorldEvents._manager.ListByTag(tag) end
function WorldEvents.Activate(id) return WorldEvents._manager.ActivateEvent(id) end
function WorldEvents.Deactivate(id) return WorldEvents._manager.DeactivateEvent(id) end
function WorldEvents.IsActive(id) return WorldEvents._manager.IsActive(id) end
function WorldEvents.RegisterCondition(typeName, fn) WorldEvents._manager.RegisterCondition(typeName, fn) end
function WorldEvents.MeetsConditions(actorId, conditions)
    if type(actorId) ~= "string" or not actorId:find("%S") then return false end
    return WorldEvents._manager.MeetsConditions(resolveActor(actorId), conditions)
end
function WorldEvents.MeetsCriteria(actorId, criteriaMap)
    if type(actorId) ~= "string" or not actorId:find("%S") then
        local out = {}
        for name in pairs(criteriaMap) do out[name] = false end
        return out
    end
    return WorldEvents._manager.MeetsCriteria(resolveActor(actorId), criteriaMap)
end
function WorldEvents.Requires(conditions, failureReason)
    local normalized = type(conditions) == "function" and { conditions } or conditions
    return function(actorId)
        if type(actorId) ~= "string" or not actorId:find("%S") then return false, "requires an actor" end
        if WorldEvents.MeetsConditions(actorId, normalized) then return true end
        return false, failureReason or "Requirements not met"
    end
end
function WorldEvents.Check(actorId, linked)
    if not Session.IsAuthoritative() or type(actorId) ~= "string" then return {} end
    return WorldEvents._manager.CheckEvents(resolveActor(actorId), linked)
end
function WorldEvents.Trigger(actorId, linked)
    if not Session.IsAuthoritative() or type(actorId) ~= "string" then return {} end
    return WorldEvents._manager.TriggerEvents(resolveActor(actorId), linked)
end
function WorldEvents.TriggerEvent(actorId, eventId, linked, force)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    if type(actorId) ~= "string" or not actorId:find("%S") then return false, "requires an actor" end
    return WorldEvents._manager.TriggerEvent(resolveActor(actorId), eventId, linked, force)
end
function WorldEvents.GetPotential(actorId, tag)
    if type(actorId) ~= "string" or not actorId:find("%S") then return {} end
    return WorldEvents._manager.GetPotentialEvents(resolveActor(actorId), tag)
end
function WorldEvents.GetExecutionCount(actorId, eventId)
    if type(actorId) ~= "string" or not actorId:find("%S") then return 0 end
    return WorldEvents._manager.GetExecutionCount(resolveActor(actorId), eventId)
end
function WorldEvents.HasExecuted(actorId, eventId) return WorldEvents.GetExecutionCount(actorId, eventId) > 0 end
function WorldEvents.ResetHistory(actorId, eventId)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local actor = resolveActor(actorId)
    WorldEvents._manager.ResetHistory(actor, eventId)
    pushToActor(actor)
    return true
end
function WorldEvents.SetReactive(enabled) WorldEvents._reactive = enabled == true end
function WorldEvents.IsReactive() return WorldEvents._reactive end
function WorldEvents.Clear() WorldEvents._manager.Clear(); WorldEvents._clientCache = {} end
function WorldEvents.GetManager() return WorldEvents._manager end

return WorldEvents
