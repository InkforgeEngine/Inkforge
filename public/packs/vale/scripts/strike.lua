-- public/packs/vale/scripts/strike.lua
-- Shared server-side combat callback module for Duskblade and Warden Cleave.
-- Treats client-supplied intent as a hint only and validates range, faction, and LOS.

local Stats = require("core.Stats")
local Vitals = require("core.Vitals")

local M = {}

local function resolveTarget(actor, ctx, maxRange)
    local attackerPos = ctx and ctx.position or World.GetActorPosition(actor)
    if not attackerPos then return nil, nil, "Missing attacker position" end

    local intent = ctx and ctx.intent
    if type(intent) == "table" and type(intent.targetId) == "string" and intent.targetId ~= "" then
        local ent = World.GetEntity(intent.targetId)
        if not ent then return nil, nil, "Target not found" end
        local fac = ent:GetFaction()
        if not fac or not Factions.IsHostile("player", fac) then
            return nil, nil, "Target is not hostile"
        end
        local tpos = ent:Position()
        if not tpos then return nil, nil, "Target position unavailable" end
        local dist = math.sqrt(
            (tpos.x - attackerPos.x) ^ 2 +
            (tpos.y - attackerPos.y) ^ 2 +
            (tpos.z - attackerPos.z) ^ 2
        )
        if dist > maxRange then
            return nil, nil, "Target out of range"
        end
        if not World.Los(attackerPos, tpos, 1.2) then
            return nil, nil, "No line of sight"
        end
        return ent, tpos, nil
    end

    local nearby = World.Query({
        x = attackerPos.x,
        y = attackerPos.y,
        z = attackerPos.z,
        radius = maxRange,
        hostileTo = "player",
        kind = "entity",
        limit = 1,
    })
    if not nearby or #nearby == 0 then
        return nil, nil, "No hostile target in range"
    end
    local hit = nearby[1]
    local tpos = { x = hit.x, y = hit.y, z = hit.z }
    if not World.Los(attackerPos, tpos, 1.2) then
        return nil, nil, "No line of sight"
    end
    return hit.entity, tpos, nil
end

local function performStrike(actor, ctx, baseDamage, range, pitch)
    local target, tpos, err = resolveTarget(actor, ctx, range)
    if not target then
        GUI.Feedback(err or "No target", { kind = "info", actorId = actor })
        return false
    end
    local might = tonumber(Stats.Get(actor, "Might")) or 0
    local damage = math.max(1, math.floor(baseDamage + might * 0.8))
    local targetActor = "npc:" .. target:GetId()
    local ok = Vitals.Damage(targetActor, damage, { source = actor, damageType = "slash" })
    if not ok then return false end
    target:PlayAnimation("hit", { duration = 0.25 })
    Audio.PlayAt(tpos, pitch, 0.14, { type = "sawtooth", volume = 0.12 })
    return true
end

function M.onUse(actor, ctx)
    return performStrike(actor, ctx, 10, 6.0, 210)
end

function M.onAlternate(actor, ctx)
    return performStrike(actor, ctx, 14, 6.5, 165)
end

function M.onActivate(actor, ctx)
    return performStrike(actor, ctx, 18, 7.0, 140)
end

return M
