-- core/Progression.lua
-- Generic XP & level tracks backed by core.Stats (default scope = "realm").
-- Zero hardcoded tracks: register via Progression.RegisterTrack(spec).

local Session = require("core.Session")
local Stats = require("core.Stats")
local WorldEvents = require("core.WorldEvents")
local WorldEventManager = require("lib.WorldEventManager")

local Progression = {
    _tracks = {},
    _initialized = false,
}

function Progression.RegisterTrack(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    local thresholds = {}
    if type(spec.thresholds) == "table" then
        for i = 1, #spec.thresholds do thresholds[i] = tonumber(spec.thresholds[i]) or 0 end
    end
    table.sort(thresholds)
    Progression._tracks[spec.id] = {
        id = spec.id,
        name = spec.name or spec.id,
        thresholds = thresholds,
        statModifiersPerLevel = type(spec.statModifiersPerLevel) == "table" and spec.statModifiersPerLevel or nil,
        onLevelUp = type(spec.onLevelUp) == "function" and spec.onLevelUp or nil,
    }
end

function Progression.GetTrack(trackId) return Progression._tracks[trackId] end

local function computeLevel(track, xp)
    local level = 1
    for i = 1, #track.thresholds do
        if xp >= track.thresholds[i] then level = i + 1 else break end
    end
    return level
end

function Progression.Get(actorId, trackId)
    local track = Progression._tracks[trackId]
    if not track then return 0, 0 end
    local xp = Stats.GetBase(actorId, "xp:" .. trackId)
    return computeLevel(track, xp), xp
end

function Progression.Reconcile(actorId, trackId)
    if not Session.IsAuthoritative() then return end
    local track = Progression._tracks[trackId]
    if not (track and track.statModifiersPerLevel) then return end
    local level = Progression.Get(actorId, trackId)
    local bonusLevels = math.max(0, level - 1)
    local mods = {}
    for stat, perLevel in pairs(track.statModifiersPerLevel) do
        mods[stat] = (tonumber(perLevel) or 0) * bonusLevels
    end
    Stats.ReplaceModifiers(actorId, "progression:" .. trackId, mods)
end

function Progression.Award(actorId, trackId, amount, reason)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    if type(actorId) ~= "string" or not actorId:find("%S") then return false, "requires an actor" end
    local track = Progression._tracks[trackId]
    if not track then return false, "unknown track: " .. tostring(trackId) end
    local delta = tonumber(amount) or 0
    if delta <= 0 then return false, "amount must be positive" end

    local actor = Session.NormalizeActorId(actorId)
    local prevLevel = Progression.Get(actor, trackId)
    local nextXp = Stats.AddBase(actor, "xp:" .. trackId, delta)
    local nextLevel = computeLevel(track, nextXp)

    if nextLevel > prevLevel then
        Progression.Reconcile(actor, trackId)
        if track.onLevelUp then pcall(track.onLevelUp, actor, nextLevel, prevLevel) end
        Session.Dispatch("game.progression.level_up", {
            actorId = actor, trackId = trackId, oldLevel = prevLevel, newLevel = nextLevel, xp = nextXp, reason = reason,
        }, false)
    end
    return true, nextLevel, nextXp
end

function Progression.Requires(trackId, minLevel, reason)
    return function(actorId)
        if type(actorId) ~= "string" or not actorId:find("%S") then return false, "requires an actor" end
        local level = Progression.Get(actorId, trackId)
        if level >= minLevel then return true end
        return false, reason or ("Requires " .. tostring(trackId) .. " level " .. tostring(minLevel))
    end
end

function Progression.Init()
    if Progression._initialized then return Progression end
    Progression._initialized = true
    local function evalProg(actorId, cond)
        local level, xp = Progression.Get(actorId, cond.name)
        return WorldEventManager.CompareNumber(cond.xp == true and xp or level, cond.value, cond.op)
    end
    WorldEvents.RegisterCondition("progression", evalProg)
    WorldEvents.RegisterCondition("level", evalProg)
    return Progression
end

function Progression.Shutdown()
    Progression._initialized = false
end

return Progression
