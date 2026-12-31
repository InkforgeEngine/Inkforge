-- core/Vitals.lua
-- Actor-scoped health/mana/energy-style resource pools with cancellable damage/heal/respawn.
-- Default scope is "realm". Zero hardcoded pools: register via Vitals.RegisterPool(spec).

local Session = require("core.Session")
local Stats = require("core.Stats")

local SECTION_VITALS = "vitals"
local CHANNEL_NAME = "ink:vitals"

local function copyTable(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local Vitals = {
    _scope = "realm",
    _pools = {},
    _damageTypes = {},
    _spawnPoints = {},
    _clientCache = {},
    _channel = nil,
    _syncSub = nil,
    _initialized = false,
}

local function resolveActor(actorId) return Session.NormalizeActorId(actorId) end
local function actorKey(actorId) return resolveActor(actorId):lower() end

local function readData(actorId)
    local actor = resolveActor(actorId)
    if Session.IsRemoteClient() then
        return copyTable(Vitals._clientCache[actorKey(actor)])
    end
    local data = PlayerData and PlayerData.Get(actor, SECTION_VITALS, Vitals._scope)
    return type(data) == "table" and copyTable(data) or {}
end

local function writeData(actorId, tbl)
    local actor = resolveActor(actorId)
    if PlayerData and PlayerData.Set then
        PlayerData.Set(actor, SECTION_VITALS, copyTable(tbl), Vitals._scope)
    end
end

local function pushToActor(actorId)
    if not (Vitals._channel and Session.IsDedicated()) then return end
    local actor = resolveActor(actorId)
    Vitals._channel:EmitTo(actor, "sync", { actorId = actor, values = readData(actor) })
end

local function entityFor(actor)
    return resolveActor(actor):match("^npc:(.+)$") or ""
end

local function notifyHost(actor, poolId, kind, sourceId, amount)
    if not (World and World._NotifyVitals and poolId) then return end
    local id = resolveActor(actor)
    local src = sourceId and tostring(sourceId) or ""
    local pool = Vitals._pools[poolId]
    World._NotifyVitals(entityFor(id), id, poolId, Vitals.Get(id, poolId), Vitals.GetMax(id, poolId), kind or "set", src, tonumber(amount) or 0, pool ~= nil and pool.isHealth == true)
end

function Vitals.GetScope() return Vitals._scope end

function Vitals.RegisterPool(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    Vitals._pools[spec.id] = {
        id = spec.id,
        max = tonumber(spec.max) or 100,
        maxStat = spec.maxStat,
        initial = spec.initial ~= nil and tonumber(spec.initial) or (tonumber(spec.max) or 100),
        isHealth = spec.isHealth == true,
    }
end

function Vitals.RegisterDamageType(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    Vitals._damageTypes[spec.id] = copyTable(spec)
end

function Vitals.GetMax(actorId, poolId)
    local pool = Vitals._pools[poolId]
    if not pool then return 0 end
    if pool.maxStat then
        local fromStat = Stats.Get(actorId, pool.maxStat)
        if fromStat > 0 then return fromStat end
    end
    return pool.max
end

function Vitals.Get(actorId, poolId)
    local pool = Vitals._pools[poolId]
    local maxVal = Vitals.GetMax(actorId, poolId)
    local tbl = readData(actorId)
    local val = tbl[poolId]
    if val == nil then return pool and math.min(pool.initial, maxVal) or 0 end
    return math.min(tonumber(val) or 0, maxVal)
end

function Vitals.GetSnapshot(actorId)
    local out = {}
    for id, pool in pairs(Vitals._pools) do
        local entry = { current = Vitals.Get(actorId, id), max = Vitals.GetMax(actorId, id) }
        if pool.isHealth then entry.isHealth = true end
        out[id] = entry
    end
    return out
end

Vitals.GetAll = Vitals.GetSnapshot

function Vitals.IsDead(actorId)
    for id, pool in pairs(Vitals._pools) do
        if pool.isHealth and Vitals.Get(actorId, id) <= 0 then return true end
    end
    return false
end

function Vitals.Set(actorId, poolId, value, quiet)
    if not Session.IsAuthoritative() then return Vitals.Get(actorId, poolId) end
    local actor = resolveActor(actorId)
    local maxVal = Vitals.GetMax(actor, poolId)
    local tbl = readData(actor)
    local oldVal = Vitals.Get(actor, poolId)
    local nextVal = math.max(0, math.min(maxVal, tonumber(value) or 0))
    tbl[poolId] = nextVal
    writeData(actor, tbl)
    pushToActor(actor)
    if oldVal ~= nextVal then
        Session.Dispatch("game.vitals.changed", {
            actorId = actor, poolId = poolId, oldValue = oldVal, newValue = nextVal, max = maxVal,
        }, false)
        if not quiet then
            notifyHost(actor, poolId, "set", nil, nextVal - oldVal)
        end
    end
    return nextVal
end

function Vitals.Modify(actorId, poolId, delta)
    return Vitals.Set(actorId, poolId, Vitals.Get(actorId, poolId) + (tonumber(delta) or 0))
end

local function findHealthPool(poolId)
    if poolId and Vitals._pools[poolId] then return poolId end
    for id, pool in pairs(Vitals._pools) do if pool.isHealth then return id end end
    for id in pairs(Vitals._pools) do return id end
    return nil
end

function Vitals.Damage(actorId, amount, opts)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    opts = opts or {}
    local poolId = findHealthPool(opts.poolId)
    if not poolId then return false, "no pool registered" end
    local actor = resolveActor(actorId)
    if Vitals.IsDead(actor) then
        return false, "dead"
    end
    local ctx = {
        actorId = actor,
        poolId = poolId,
        amount = math.max(0, tonumber(amount) or 0),
        damageType = opts.damageType or "generic",
        source = opts.source,
    }
    if not Session.Dispatch("game.vitals.before_damage", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    local prev = Vitals.Get(actor, poolId)
    local nextVal = Vitals.Set(actor, poolId, prev - ctx.amount, true)
    local applied = prev - nextVal
    Session.Dispatch("game.vitals.damaged", {
        actorId = actor, poolId = poolId, amount = applied, source = ctx.source, damageType = ctx.damageType,
    }, false)
    local killed = prev > 0 and nextVal <= 0 and Vitals._pools[poolId].isHealth
    if killed then
        local okSe, StatusEffects = pcall(require, "core.StatusEffects")
        if okSe and StatusEffects and StatusEffects.ClearOnDeath then
            pcall(StatusEffects.ClearOnDeath, actor)
        end
        Session.Dispatch("game.vitals.died", { actorId = actor, source = ctx.source, damageType = ctx.damageType }, false)
        notifyHost(actor, poolId, "death", ctx.source, applied)
    else
        notifyHost(actor, poolId, "damage", ctx.source, applied)
    end
    return true, applied
end

function Vitals.Heal(actorId, amount, opts)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    opts = opts or {}
    local poolId = findHealthPool(opts.poolId)
    if not poolId then return false, "no pool registered" end
    local actor = resolveActor(actorId)
    local ctx = {
        actorId = actor, poolId = poolId, amount = math.max(0, tonumber(amount) or 0), source = opts.source,
    }
    if not Session.Dispatch("game.vitals.before_heal", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    local prev = Vitals.Get(actor, poolId)
    local nextVal = Vitals.Set(actor, poolId, prev + ctx.amount, true)
    local applied = nextVal - prev
    Session.Dispatch("game.vitals.healed", { actorId = actor, poolId = poolId, amount = applied, source = ctx.source }, false)
    notifyHost(actor, poolId, "heal", ctx.source, applied)
    return true, applied
end

function Vitals.SetSpawnPoint(actorId, pos)
    if type(pos) == "table" and tonumber(pos.x) and tonumber(pos.z) then
        Vitals._spawnPoints[actorKey(actorId)] = { x = pos.x, y = pos.y or 0, z = pos.z }
    end
end

function Vitals.GetSpawnPoint(actorId) return Vitals._spawnPoints[actorKey(actorId)] end

function Vitals.Respawn(actorId, opts, callback)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    opts = opts or {}
    local actor = resolveActor(actorId)
    local customSpawn = Vitals.GetSpawnPoint(actor)
    local poolSpawn
    if not opts.spawn and not customSpawn and World and World.GetRespawnPoint then
        poolSpawn = World.GetRespawnPoint(actor)
    end
    local defaultSpawn = (World and World.GetDefaultSpawn and World.GetDefaultSpawn()) or nil
    local ctx = { actorId = actor, spawn = opts.spawn or customSpawn or poolSpawn or defaultSpawn }
    if not Session.Dispatch("game.vitals.before_respawn", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    for id in pairs(Vitals._pools) do
        Vitals.Set(actor, id, Vitals.GetMax(actor, id), true)
        notifyHost(actor, id, "revive", actor, Vitals.GetMax(actor, id))
    end
    if ctx.spawn and Net and Net.Teleport then Net.Teleport(actor, ctx.spawn.x, ctx.spawn.z) end
    Session.Dispatch("game.vitals.respawned", { actorId = actor, spawn = ctx.spawn }, false)
    if type(callback) == "function" then callback(actor) end
    return true
end

function Vitals.Init(opts)
    if Vitals._initialized then return Vitals end
    opts = opts or {}
    Vitals._scope = (opts.scope == "world") and "world" or "realm"
    Vitals._initialized = true

    Vitals._channel = Session.OpenChannel(CHANNEL_NAME, "core_vitals")
    if Vitals._channel then
        if Session.IsRemoteClient() then
            Vitals._channel:On("sync", function(_, payload)
                if type(payload) ~= "table" or type(payload.actorId) ~= "string" then return end
                Vitals._clientCache[actorKey(payload.actorId)] = copyTable(payload.values)
                Session.Dispatch("game.vitals.synced", { actorId = payload.actorId }, false)
            end)
        elseif Session.IsDedicated() then
            Vitals._channel:Handle("request_sync", function(sender)
                local actor = resolveActor(sender)
                return { ok = true, actorId = actor, values = readData(actor) }
            end)
            Vitals._channel:On("request_respawn", function(sender)
                local actor = resolveActor(sender)
                if Vitals.IsDead(actor) then
                    Vitals.Respawn(actor)
                end
            end)
        end
    end
    if Session.IsAuthoritative() and not Vitals._syncSub then
        Vitals._syncSub = Session.On("game.session.client_sync", function(ctx)
            if ctx and ctx.actorId then
                pushToActor(ctx.actorId)
                for id in pairs(Vitals._pools) do
                    notifyHost(ctx.actorId, id, "set", nil, 0)
                end
            end
        end, "core_vitals")
    end
    return Vitals
end

function Vitals.Shutdown()
    if Vitals._syncSub then Session.Off(Vitals._syncSub); Vitals._syncSub = nil end
    if Vitals._channel then Vitals._channel:Close(); Vitals._channel = nil end
    Vitals._clientCache = {}
    Vitals._initialized = false
end

return Vitals
