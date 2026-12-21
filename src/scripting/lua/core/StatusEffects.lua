-- core/StatusEffects.lua
-- Stackable timed buffs/debuffs with stat modifiers and tags.
-- Default scope is "realm". Ticked deterministically via Tasks.OnTick.

local Session = require("core.Session")
local Stats = require("core.Stats")

local SECTION_STATUS = "status_effects"
local CHANNEL_NAME = "ink:status"

local function copyTable(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local StatusEffects = {
    _scope = "realm",
    _defs = {},
    _clientCache = {},
    _channel = nil,
    _syncSub = nil,
    _tickId = nil,
    _initialized = false,
}

local function resolveActor(actorId) return Session.NormalizeActorId(actorId) end
local function actorKey(actorId) return resolveActor(actorId):lower() end

local function readActive(actorId)
    local actor = resolveActor(actorId)
    if Session.IsRemoteClient() then
        return copyTable(StatusEffects._clientCache[actorKey(actor)])
    end
    local data = PlayerData and PlayerData.Get(actor, SECTION_STATUS, StatusEffects._scope)
    return type(data) == "table" and copyTable(data) or {}
end

local function writeActive(actorId, tbl)
    local actor = resolveActor(actorId)
    if PlayerData and PlayerData.Set then
        PlayerData.Set(actor, SECTION_STATUS, copyTable(tbl), StatusEffects._scope)
    end
end

local function pushToActor(actorId)
    if not (StatusEffects._channel and Session.IsDedicated()) then return end
    local actor = resolveActor(actorId)
    StatusEffects._channel:EmitTo(actor, "sync", { actorId = actor, active = readActive(actor) })
end

local function reconcileModifiers(actorId, effectId, entry)
    local sourceId = "status:" .. effectId
    local def = StatusEffects._defs[effectId]
    if not (def and entry and entry.stacks > 0 and type(def.statModifiers) == "table") then
        Stats.RemoveSource(actorId, sourceId)
        return
    end
    local scaled = {}
    for stat, delta in pairs(def.statModifiers) do
        scaled[stat] = (tonumber(delta) or 0) * entry.stacks
    end
    Stats.ReplaceModifiers(actorId, sourceId, scaled)
end

function StatusEffects.Register(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    StatusEffects._defs[spec.id] = {
        id = spec.id,
        name = spec.name or spec.id,
        duration = tonumber(spec.duration), -- nil = permanent until removed
        maxStacks = math.max(1, tonumber(spec.maxStacks) or 1),
        tags = copyTable(spec.tags),
        statModifiers = copyTable(spec.statModifiers),
        clearOnDeath = spec.clearOnDeath ~= false,
    }
end

function StatusEffects.GetDefinition(effectId) return StatusEffects._defs[effectId] end
function StatusEffects.GetActive(actorId) return readActive(actorId) end
function StatusEffects.Has(actorId, effectId) return readActive(actorId)[effectId] ~= nil end
function StatusEffects.GetStacks(actorId, effectId)
    local e = readActive(actorId)[effectId]
    return e and (tonumber(e.stacks) or 0) or 0
end

function StatusEffects.Apply(actorId, effectId, opts)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local def = StatusEffects._defs[effectId]
    if not def then return false, "unknown effect: " .. tostring(effectId) end
    opts = opts or {}
    local actor = resolveActor(actorId)
    local ctx = {
        actorId = actor,
        effectId = effectId,
        stacks = math.max(1, tonumber(opts.stacks) or 1),
        duration = opts.duration ~= nil and tonumber(opts.duration) or def.duration,
        source = opts.source,
    }
    if not Session.Dispatch("game.status.before_apply", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    local tbl = readActive(actor)
    local cur = tbl[effectId]
    local nextStacks = math.min(def.maxStacks, (cur and cur.stacks or 0) + ctx.stacks)
    local entry = { stacks = nextStacks, remaining = ctx.duration, source = ctx.source }
    tbl[effectId] = entry
    writeActive(actor, tbl)
    reconcileModifiers(actor, effectId, entry)
    pushToActor(actor)
    Session.Dispatch("game.status.applied", { actorId = actor, effectId = effectId, stacks = nextStacks }, false)
    Session.Dispatch("game.status.changed", { actorId = actor, effectId = effectId, stacks = nextStacks }, false)
    return true, nextStacks
end

function StatusEffects.Remove(actorId, effectId, reason)
    if not Session.IsAuthoritative() then return false end
    local actor = resolveActor(actorId)
    local tbl = readActive(actor)
    if not tbl[effectId] then return false end
    tbl[effectId] = nil
    writeActive(actor, tbl)
    Stats.RemoveSource(actor, "status:" .. effectId)
    pushToActor(actor)
    Session.Dispatch("game.status.removed", { actorId = actor, effectId = effectId, reason = reason }, false)
    Session.Dispatch("game.status.changed", { actorId = actor, effectId = effectId, stacks = 0 }, false)
    return true
end

function StatusEffects.ClearByTag(actorId, tag, reason)
    if not Session.IsAuthoritative() then return 0 end
    local removed = 0
    local target = tostring(tag or ""):lower()
    for effectId in pairs(readActive(actorId)) do
        local def = StatusEffects._defs[effectId]
        if def and def.tags then
            for i = 1, #def.tags do
                if tostring(def.tags[i]):lower() == target then
                    if StatusEffects.Remove(actorId, effectId, reason) then removed = removed + 1 end
                    break
                end
            end
        end
    end
    return removed
end

function StatusEffects.ClearOnDeath(actorId)
    if not Session.IsAuthoritative() then return 0 end
    local removed = 0
    for effectId in pairs(readActive(actorId)) do
        local def = StatusEffects._defs[effectId]
        if not def or def.clearOnDeath then
            if StatusEffects.Remove(actorId, effectId, "death") then removed = removed + 1 end
        end
    end
    return removed
end

function StatusEffects.Tick(dt)
    if not Session.IsAuthoritative() or not PlayerData then return end
    for _, actor in ipairs(PlayerData.ListActors(StatusEffects._scope)) do
        local tbl = readActive(actor)
        local expired = {}
        local dirty = false
        for effectId, entry in pairs(tbl) do
            if type(entry.remaining) == "number" then
                entry.remaining = entry.remaining - dt
                dirty = true
                if entry.remaining <= 0 then expired[#expired + 1] = effectId end
            end
        end
        if dirty then writeActive(actor, tbl) end
        for i = 1, #expired do StatusEffects.Remove(actor, expired[i], "expired") end
    end
end

function StatusEffects.Init(opts)
    if StatusEffects._initialized then return StatusEffects end
    opts = opts or {}
    StatusEffects._scope = (opts.scope == "world") and "world" or "realm"
    StatusEffects._initialized = true

    StatusEffects._channel = Session.OpenChannel(CHANNEL_NAME, "core_status")
    if StatusEffects._channel then
        if Session.IsRemoteClient() then
            StatusEffects._channel:On("sync", function(_, payload)
                if type(payload) ~= "table" or type(payload.actorId) ~= "string" then return end
                StatusEffects._clientCache[actorKey(payload.actorId)] = copyTable(payload.active)
                Session.Dispatch("game.status.synced", { actorId = payload.actorId }, false)
            end)
        end
    end
    if Session.IsDedicated() and not StatusEffects._syncSub then
        StatusEffects._syncSub = Session.On("game.session.client_sync", function(ctx)
            if ctx and ctx.actorId then pushToActor(ctx.actorId) end
        end, "core_status")
    end
    if Session.IsAuthoritative() and Tasks and Tasks.OnTick then
        StatusEffects._tickId = Tasks.OnTick(StatusEffects.Tick)
    end
    return StatusEffects
end

function StatusEffects.Shutdown()
    if StatusEffects._tickId and Tasks then Tasks.Cancel(StatusEffects._tickId); StatusEffects._tickId = nil end
    if StatusEffects._syncSub then Session.Off(StatusEffects._syncSub); StatusEffects._syncSub = nil end
    if StatusEffects._channel then StatusEffects._channel:Close(); StatusEffects._channel = nil end
    StatusEffects._clientCache = {}
    StatusEffects._initialized = false
end

return StatusEffects
