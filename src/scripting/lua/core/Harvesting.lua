-- core/Harvesting.lua
-- Generic timed extraction/harvesting framework. Zero hardcoded targets.

local Session = require("core.Session")
local Items = require("core.Items")
local Loot = require("core.Loot")
local Inventory = require("core.Inventory")

local Harvesting = {
    _targets = {},
    _active = {}, -- actorKey -> { targetId, elapsed, duration, opts }
}

local function actorKey(actorId) return Session.NormalizeActorId(actorId):lower() end

function Harvesting.RegisterTarget(targetId, spec)
    assert(type(targetId) == "string" and targetId ~= "" and type(spec) == "table")
    Harvesting._targets[targetId] = spec
end

function Harvesting.GetTarget(targetId) return Harvesting._targets[targetId] end

function Harvesting.CanHarvest(actorId, targetId, toolItemId)
    local spec = Harvesting._targets[targetId]
    if not spec then return false, "unknown target" end
    if type(spec.condition) == "function" then
        local ok, err = spec.condition(actorId)
        if not ok then return false, err or "requirements not met" end
    end
    if spec.requiredToolTag then
        local tool = toolItemId and Items.Get(toolItemId) or nil
        if not tool then return false, "requires tool: " .. tostring(spec.requiredToolTag) end
        local matched = false
        for _, tag in ipairs(tool.toolTags or {}) do
            if tag == spec.requiredToolTag then matched = true; break end
        end
        if not matched then return false, "wrong tool" end
        if (spec.minToolTier or 0) > (tool.toolTier or 0) then
            return false, "tool tier too low"
        end
    end
    return true
end

function Harvesting.Harvest(actorId, targetId, opts)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    opts = opts or {}
    local ok, err = Harvesting.CanHarvest(actorId, targetId, opts.toolItemId)
    if not ok then return false, err end
    local spec = Harvesting._targets[targetId]
    local actor = Session.NormalizeActorId(actorId)
    local ctx = { actorId = actor, targetId = targetId, toolItemId = opts.toolItemId }
    if not Session.Dispatch("game.harvest.before", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    local drops = {}
    local containerId = opts.containerId or Inventory.GetContainerId(actor)
    Inventory.EnsureActor(actor)
    if spec.lootTable then
        drops = Loot.GrantToContainer(containerId, spec.lootTable, { actorId = actor })
    elseif type(spec.drops) == "table" then
        for _, d in ipairs(spec.drops) do
            local added = Inventory.Add(actor, d.id, d.count or 1)
            drops[#drops + 1] = { id = d.id, count = added }
        end
    end
    Session.Dispatch("game.harvest.completed", {
        actorId = actor, targetId = targetId, drops = drops,
    }, false)
    return true, drops
end

function Harvesting.StartProgress(actorId, targetId, opts)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    opts = opts or {}
    local ok, err = Harvesting.CanHarvest(actorId, targetId, opts.toolItemId)
    if not ok then return false, err end
    local spec = Harvesting._targets[targetId]
    Harvesting._active[actorKey(actorId)] = {
        actorId = Session.NormalizeActorId(actorId),
        targetId = targetId,
        elapsed = 0,
        duration = math.max(0.1, tonumber(spec.duration) or 1.0),
        opts = opts,
    }
    return true
end

function Harvesting.AdvanceProgress(actorId, dt)
    local k = actorKey(actorId)
    local job = Harvesting._active[k]
    if not job then return false, "idle" end
    job.elapsed = job.elapsed + (tonumber(dt) or 0)
    if job.elapsed >= job.duration then
        Harvesting._active[k] = nil
        return Harvesting.Harvest(job.actorId, job.targetId, job.opts)
    end
    return false, "in_progress", math.min(1, job.elapsed / job.duration)
end

function Harvesting.CancelProgress(actorId)
    Harvesting._active[actorKey(actorId)] = nil
end

return Harvesting
