-- core/Crafting.lua
-- Generic recipes, stations, and timed crafting queues. Zero hardcoded recipes.

local Session = require("core.Session")
local Containers = require("core.Containers")

local Crafting = {
    _recipes = {},
    _stations = {},
    _queues = {},
}

function Crafting.RegisterStation(entityOrTag, stationTag, opts)
    opts = opts or {}
    Crafting._stations[entityOrTag] = {
        tag = stationTag,
        range = tonumber(opts.range) or 6.0,
        accessAction = opts.accessAction,
    }
end

function Crafting.ResolveStationTag(actorId, stationEntityId)
    local spec = Crafting._stations[stationEntityId]
    if not spec then return nil, "unknown station" end
    if actorId then
        local ok, err = Session.IsWithinReach(actorId, stationEntityId, spec.range)
        if not ok then return nil, err end
        if spec.accessAction and Access and Access.Can and not Access.Can(actorId, spec.accessAction) then
            return nil, "permission denied"
        end
    end
    return spec.tag
end

function Crafting.RegisterRecipe(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    assert(type(spec.inputs) == "table" and #spec.inputs > 0, "Recipe requires inputs")
    assert(type(spec.outputs) == "table" and #spec.outputs > 0, "Recipe requires outputs")
    Crafting._recipes[spec.id] = spec
end

function Crafting.GetRecipe(id) return Crafting._recipes[id] end

function Crafting.GetAllRecipes(stationTag)
    local out = {}
    for _, r in pairs(Crafting._recipes) do
        if not stationTag or r.stationTag == stationTag then out[#out + 1] = r end
    end
    table.sort(out, function(a, b) return a.id < b.id end)
    return out
end

function Crafting.CanCraft(recipeId, inputContainerId, opts)
    opts = opts or {}
    local recipe = Crafting._recipes[recipeId]
    if not recipe then return false, "unknown recipe" end
    if recipe.stationTag and opts.stationTag ~= recipe.stationTag then
        return false, "requires station: " .. tostring(recipe.stationTag)
    end
    if type(recipe.condition) == "function" then
        local ok, reason = recipe.condition(opts.actorId)
        if not ok then return false, reason or "requirements not met" end
    end
    for _, inp in ipairs(recipe.inputs) do
        if not Containers.Has(inputContainerId, inp.id, inp.count) then
            return false, "missing " .. tostring(inp.id)
        end
    end
    return true
end

local function finishCraft(recipe, outputContainerId, actorId)
    for _, out in ipairs(recipe.outputs) do
        Containers.Add(outputContainerId, out.id, out.count)
    end
    Session.Dispatch("game.craft.completed", {
        recipeId = recipe.id, actorId = actorId, outputContainerId = outputContainerId,
    }, false)
end

function Crafting.Craft(recipeId, inputContainerId, outputContainerId, opts)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    opts = opts or {}
    local ok, err = Crafting.CanCraft(recipeId, inputContainerId, opts)
    if not ok then return false, err end
    local recipe = Crafting._recipes[recipeId]
    local ctx = { recipeId = recipeId, actorId = opts.actorId, inputContainerId = inputContainerId, outputContainerId = outputContainerId }
    if not Session.Dispatch("game.craft.before", ctx, true) then
        return false, ctx.reason or "cancelled"
    end
    local plan, perr = Containers.PlanRemoval(inputContainerId, recipe.inputs)
    if not plan then return false, perr end
    if not Containers.CommitPlan(inputContainerId, plan) then return false, "consume failed" end

    local craftTime = tonumber(recipe.craftTime) or 0
    if craftTime > 0 and opts.queueId then
        local q = Crafting._queues[opts.queueId] or {}
        Crafting._queues[opts.queueId] = q
        q[#q + 1] = {
            recipeId = recipeId,
            outputContainerId = outputContainerId,
            actorId = opts.actorId,
            remaining = craftTime,
            total = craftTime,
        }
        Session.Dispatch("game.craft.queued", { queueId = opts.queueId, recipeId = recipeId, actorId = opts.actorId }, false)
        return true, "queued"
    end

    finishCraft(recipe, outputContainerId, opts.actorId)
    return true, "completed"
end

function Crafting.GetQueue(queueId) return Crafting._queues[queueId] or {} end

function Crafting.CancelJob(queueId, jobIndex)
    local q = Crafting._queues[queueId]
    if not (q and q[jobIndex]) then return false end
    local job = table.remove(q, jobIndex)
    Session.Dispatch("game.craft.cancelled", { queueId = queueId, recipeId = job.recipeId, actorId = job.actorId }, false)
    return true
end

function Crafting.Tick(dt)
    if not Session.IsAuthoritative() then return end
    for _, q in pairs(Crafting._queues) do
        local job = q[1]
        if job then
            job.remaining = job.remaining - dt
            if job.remaining <= 0 then
                table.remove(q, 1)
                local recipe = Crafting._recipes[job.recipeId]
                if recipe then finishCraft(recipe, job.outputContainerId, job.actorId) end
            end
        end
    end
end

return Crafting
