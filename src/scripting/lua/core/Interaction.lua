-- core/Interaction.lua
-- Authority-first interaction registry with reach checks, Access.Can() gates,
-- and cancellable game.interaction.before decision events.

local Session = require("core.Session")

local Interaction = {
    _targets = {},
    _prefabs = {},
}

function Interaction.Register(targetId, spec)
    assert(type(targetId) == "string" and targetId ~= "" and type(spec) == "table")
    Interaction._targets[targetId] = spec
end

function Interaction.RegisterPrefab(prefabId, spec)
    assert(type(prefabId) == "string" and prefabId ~= "" and type(spec) == "table")
    Interaction._prefabs[prefabId] = spec
end

function Interaction.Unregister(targetId)
    Interaction._targets[targetId] = nil
end

local function findSpec(targetId)
    local direct = Interaction._targets[targetId]
    if direct then return direct end
    if World and World.GetEntity then
        local ent = World.GetEntity(targetId)
        if ent and ent.GetTags then
            for _, tag in ipairs(ent:GetTags()) do
                if Interaction._prefabs[tag] then return Interaction._prefabs[tag] end
            end
        end
    end
    return nil
end

function Interaction.GetPrompt(targetId)
    local spec = findSpec(targetId)
    if not spec then return nil end
    return { label = spec.label or "Interact", range = spec.range or 6.0, accessAction = spec.accessAction }
end

function Interaction.TryInteract(actorId, targetId, ctx)
    if not Session.IsAuthoritative() then return false, "not authoritative" end
    local spec = findSpec(targetId)
    if not spec then return false, "not interactable" end
    local actor = Session.NormalizeActorId(actorId)
    if spec.range then
        local ok, err = Session.IsWithinReach(actor, targetId, spec.range)
        if not ok then return false, err end
    end
    if spec.accessAction and Access and Access.Can then
        if not Access.Can(actor, spec.accessAction) then
            return false, "permission denied: " .. tostring(spec.accessAction)
        end
    end
    local eventCtx = { actorId = actor, targetId = targetId, data = ctx }
    if not Session.Dispatch("game.interaction.before", eventCtx, true) then
        return false, eventCtx.reason or "cancelled"
    end
    if type(spec.onInteract) == "function" then
        local ok, res = pcall(spec.onInteract, actor, targetId, ctx)
        if not ok then return false, tostring(res) end
    end
    Session.Dispatch("game.interaction.completed", eventCtx, false)
    return true
end

return Interaction
