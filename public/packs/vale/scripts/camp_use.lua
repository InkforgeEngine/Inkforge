-- public/packs/vale/scripts/camp_use.lua
-- Shared server-side item callback module for deployable camps (campfire & tent).

local M = {}

local DEPLOY_PREFABS = {
    campfire_kit = "campfire",
    tent_kit = "tent",
}

local MAX_RANGE = 8.5
local CAMP_TTL_SECONDS = 1800

function M.onUse(actor, ctx)
    local itemId = ctx and ctx.id or ""
    local prefab = DEPLOY_PREFABS[itemId]
    if not prefab then
        Chat.Send(actor, "This item cannot be deployed.", "system")
        return false
    end

    local apos = World.GetActorPosition(actor)
    local intent = ctx and ctx.intent
    local aim = type(intent) == "table" and intent.aim or nil
    local yaw = (type(intent) == "table" and tonumber(intent.yaw)) or 0

    local tx, ty, tz
    if type(aim) == "table" and tonumber(aim.x) and tonumber(aim.z) then
        tx = tonumber(aim.x)
        tz = tonumber(aim.z)
        ty = tonumber(aim.y)
    elseif apos then
        tx = apos.x
        tz = apos.z + 2.5
        ty = nil
    else
        Chat.Send(actor, "Cannot determine placement location.", "system")
        return false
    end

    if apos then
        local dx = tx - apos.x
        local dz = tz - apos.z
        if math.sqrt(dx * dx + dz * dz) > MAX_RANGE then
            Chat.Send(actor, "Too far away to place that.", "system")
            GUI.Feedback("Too far away to place", { kind = "info", actorId = actor })
            return false
        end
    end

    if not ty then
        local g = World.Terrain(tx, tz)
        ty = g and g.y or (apos and apos.y or 0)
    end

    local id = World.SpawnPrefab(prefab, {
        x = tx,
        y = ty,
        z = tz,
        yaw = yaw,
        owner = actor,
        ttlSeconds = CAMP_TTL_SECONDS,
        maxPerOwner = 1,
        validatePlacement = true,
        persist = true,
    })

    if not id then
        Chat.Send(actor, "Cannot place here. Find flatter, clear ground.", "system")
        GUI.Feedback("Invalid placement spot", { kind = "info", actorId = actor })
        return false
    end

    Chat.Send(actor, "Placed " .. prefab .. ". It will linger for 30 minutes of inactivity.", "system")
    return true
end

return M
