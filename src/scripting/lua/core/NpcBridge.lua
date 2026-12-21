-- core/NpcBridge.lua
-- Bridges Inkforge's engine AI subsystem with core.ActorMeta and core.WorldEvents.

local Session = require("core.Session")
local ActorMeta = require("core.ActorMeta")
local WorldEvents = require("core.WorldEvents")
local WorldEventManager = require("lib.WorldEventManager")

local NpcBridge = {
    _initialized = false,
    _emitStimuli = true,
    _subs = {},
}

local function resolveEntity(entityOrId)
    if type(entityOrId) == "table" and entityOrId.GetId then return entityOrId end
    if type(entityOrId) == "string" and entityOrId ~= "" and World and World.GetEntity then
        return World.GetEntity(entityOrId)
    end
    return nil
end

function NpcBridge.GetSocialId(entityOrId)
    local ent = resolveEntity(entityOrId)
    if ent then
        if ent.GetSocialId then
            local sid = ent:GetSocialId()
            if type(sid) == "string" and sid ~= "" then return sid end
        end
        if ent.GetId then return ent:GetId() end
    end
    return type(entityOrId) == "string" and (entityOrId:match("^%s*(.-)%s*$")) or ""
end

function NpcBridge.GetRelationship(actorId, entityOrId)
    return ActorMeta.GetRelationship(actorId, NpcBridge.GetSocialId(entityOrId))
end

function NpcBridge.AddRelationship(actorId, entityOrId, delta)
    return ActorMeta.AddRelationship(actorId, NpcBridge.GetSocialId(entityOrId), delta)
end

function NpcBridge.GetRelationshipTier(actorId, entityOrId)
    return ActorMeta.GetRelationshipTier(actorId, NpcBridge.GetSocialId(entityOrId))
end

function NpcBridge.SetEmitStimuli(enabled) NpcBridge._emitStimuli = enabled == true end

function NpcBridge.NotifyInteraction(actorId, entityOrId, opts)
    opts = opts or {}
    local ent = resolveEntity(entityOrId)
    if not (ent and ent.EmitStimulus) then return false end
    return ent:EmitStimulus(opts.kind or "player_greet", {
        actorId = Session.NormalizeActorId(actorId),
        targetId = ent:GetId(),
        tags = opts.tags or { "social", "interaction" },
        radius = opts.radius or 16,
        intensity = opts.intensity or 0.5,
        loud = opts.loud == true,
    })
end

function NpcBridge.SuggestNarrativeCandidates(ctx, actorId, opts)
    opts = opts or {}
    if not (ctx and ctx.entity and ctx.AddCandidate) then return nil end
    local npos = ctx.entity:Position()
    local ppos = opts.playerPos or Session.GetPlayerPosition(actorId)
    if not (npos and ppos) then return nil end

    local rel = NpcBridge.GetRelationship(actorId, ctx.entity)
    if rel <= (opts.fleeThreshold or -7) then
        local dx, dz = npos.x - ppos.x, npos.z - ppos.z
        local len = math.sqrt(dx * dx + dz * dz)
        if len < 1e-4 then dx, dz = 1, 0 else dx, dz = dx / len, dz / len end
        local dist = opts.fleeDistance or 10
        ctx:AddCandidate("FleeDanger", opts.fleeLabel or ("Avoid " .. tostring(actorId)), opts.fleeScore or 72, {
            x = npos.x + dx * dist, y = npos.y, z = npos.z + dz * dist, duration = opts.duration or 3.0,
        })
        return "flee"
    end

    local potential = WorldEvents.GetPotential(actorId, opts.eventTag)
    if #potential > 0 then
        ctx:AddCandidate("Socialize", opts.questLabel or ("Approach " .. tostring(actorId)), opts.questScore or 68, {
            x = ppos.x, y = ppos.y, z = ppos.z, duration = opts.duration or 3.5,
        })
        return "quest"
    end
    return nil
end

local function findBySocialId(target)
    local direct = resolveEntity(target)
    if direct then return direct end
    if not (World and World.GetAllEntities and type(target) == "string") then return nil end
    local low = target:lower()
    for _, ent in ipairs(World.GetAllEntities()) do
        if NpcBridge.GetSocialId(ent):lower() == low then return ent end
    end
    return nil
end

function NpcBridge.Init(opts)
    if NpcBridge._initialized then return NpcBridge end
    opts = opts or {}
    if opts.emitStimuli ~= nil then NpcBridge._emitStimuli = opts.emitStimuli == true end
    NpcBridge._initialized = true

    WorldEvents.RegisterCondition("npcEmotion", function(_, cond)
        local ent = resolveEntity(cond.entity)
        local emo = ent and ent.GetEmotion and ent:GetEmotion() or nil
        if not emo or emo[cond.name] == nil then return false end
        return WorldEventManager.CompareNumber(emo[cond.name], cond.value, cond.op)
    end)
    WorldEvents.RegisterCondition("npcTrait", function(_, cond)
        local ent = resolveEntity(cond.entity)
        local traits = ent and ent.GetTraits and ent:GetTraits() or nil
        if not traits or traits[cond.name] == nil then return false end
        return WorldEventManager.CompareNumber(traits[cond.name], cond.value, cond.op)
    end)
    WorldEvents.RegisterCondition("npcTag", function(_, cond)
        local ent = resolveEntity(cond.entity)
        if not (ent and ent.HasTag) then return false end
        local expected = cond.value == nil and true or (cond.value == true)
        return ent:HasTag(cond.name) == expected
    end)

    if Session.IsAuthoritative() then
        NpcBridge._subs[#NpcBridge._subs + 1] = Session.On("game.world_events.triggered", function(ctx)
            if not (NpcBridge._emitStimuli and AI and AI.EmitStimulus) then return end
            local ppos = Session.GetPlayerPosition(ctx.actorId) or { x = 0, y = 0, z = 0 }
            AI.EmitStimulus("world_event", {
                worldPos = ppos, actorId = ctx.actorId, radius = 24, intensity = 0.6,
                tags = { "story", "world_event", tostring(ctx.eventId) },
            })
        end, "core_npc_bridge")

        NpcBridge._subs[#NpcBridge._subs + 1] = Session.On("game.actor_meta.relationship_changed", function(ctx)
            if not (NpcBridge._emitStimuli and AI and AI.EmitStimulus) then return end
            local ent = findBySocialId(ctx.target)
            if not ent then return end
            local delta = (tonumber(ctx.newValue) or 0) - (tonumber(ctx.oldValue) or 0)
            local tierId = ctx.tier and ctx.tier.id or "neutral"
            ent:EmitStimulus("relationship_changed", {
                actorId = ctx.actorId, targetId = ent:GetId(), radius = 16,
                intensity = math.min(1.0, math.max(0.2, math.abs(delta) / 5.0)),
                tags = { "social", delta >= 0 and "friendly" or "hostile", tierId },
            })
        end, "core_npc_bridge")
    end

    return NpcBridge
end

function NpcBridge.Shutdown()
    for i = 1, #NpcBridge._subs do Session.Off(NpcBridge._subs[i]) end
    NpcBridge._subs = {}
    NpcBridge._initialized = false
end

return NpcBridge
