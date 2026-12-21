-- core/Dialogue.lua
-- Authoritative conversation engine backed by World.GetDialogue and per-actor state.
-- Integrates cleanly with ActorMeta, PlayerData, Inventory, WorldEvents, and optional GameKeys.

local Session = require("core.Session")
local ActorMeta = require("core.ActorMeta")
local Inventory = require("core.Inventory")
local WorldEvents = require("core.WorldEvents")

local Dialogue = {
    _active = {},
    _predicates = {},
    _actions = {},
}

local function normActor(actor)
    return Session.NormalizeActorId(actor)
end

local function actorKey(actor)
    return normActor(actor):lower()
end

local function copy(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

local function readActorState(actor, section, key)
    if not (PlayerData and PlayerData.Get) then return nil end
    local data = PlayerData.Get(actor, section, "realm")
    if type(data) ~= "table" then
        data = PlayerData.Get(actor, section, "world")
    end
    if type(data) ~= "table" then return nil end
    return data[key]
end

local function compareValues(actual, expected, op)
    op = op or "=="
    if op == "==" then return actual == expected end
    if op == "~=" or op == "!=" then return actual ~= expected end
    local a, b = tonumber(actual), tonumber(expected)
    if not a or not b then return false end
    if op == ">=" then return a >= b end
    if op == "<=" then return a <= b end
    if op == ">" then return a > b end
    if op == "<" then return a < b end
    return false
end

local function checkRequirement(actor, req, ctx)
    if type(req) ~= "table" then return true end
    if type(req.key) == "string" and req.key ~= "" then
        if not (GameKeys and GameKeys.Has and GameKeys.Has(req.key)) then return false end
        if type(req.keyState) == "string" and req.keyState ~= "" then
            local k = GameKeys.Get(req.key)
            if not k or k:GetState() ~= req.keyState then return false end
        end
    end
    if type(req.loreKey) == "string" and req.loreKey ~= "" then
        if not ActorMeta.HasLoreKey(actor, req.loreKey) then return false end
    end
    if type(req.item) == "string" and req.item ~= "" then
        local needed = tonumber(req.itemCount) or 1
        if not Inventory.Has(actor, req.item, needed) then return false end
    end
    if type(req.actorState) == "table" and type(req.actorState.section) == "string" and type(req.actorState.key) == "string" then
        local actual = readActorState(actor, req.actorState.section, req.actorState.key)
        if not compareValues(actual, req.actorState.value, req.actorState.op) then return false end
    end
    if type(req.relationship) == "table" and type(req.relationship.npc) == "string" then
        local val = ActorMeta.GetRelationship(actor, req.relationship.npc)
        if val < (tonumber(req.relationship.min) or 0) then return false end
    end
    if type(req.predicate) == "string" and req.predicate ~= "" then
        local fn = Dialogue._predicates[req.predicate]
        if type(fn) ~= "function" then return false end
        local ok, res = pcall(fn, actor, ctx)
        if not ok or not res then return false end
    end
    return true
end

local function applyAction(actor, action, ctx)
    if type(action) ~= "table" or type(action.type) ~= "string" or type(action.id) ~= "string" then return end
    local t = action.type
    if t == "key" and GameKeys then
        local key = GameKeys.Get(action.id) or GameKeys.Create(action.id, action.value ~= nil and action.value or true)
        if key then
            if action.state == "burned" and key.Burn then key:Burn()
            elseif action.state == "consumed" and key.Consume then key:Consume()
            elseif action.value ~= nil and key.SetValue then key:SetValue(action.value) end
        end
    elseif t == "lore" then
        if action.value == false then
            ActorMeta.ClearLoreKey(actor, action.id)
        else
            ActorMeta.SetLoreKey(actor, action.id, true)
        end
    elseif t == "actor_state" and PlayerData and PlayerData.Patch then
        local section, field = action.id:match("^([^.]+)%.(.+)$")
        if section and field then
            PlayerData.Patch(actor, section, { [field] = action.value ~= nil and action.value or true }, "realm")
        end
    elseif t == "event" then
        if WorldEvents and WorldEvents.TriggerEvent then
            WorldEvents.TriggerEvent(actor, action.id, true, true)
        end
    elseif t == "give_item" then
        local count = math.max(1, tonumber(action.count) or 1)
        Inventory.Add(actor, action.id, count)
    elseif t == "take_item" then
        local count = math.max(1, tonumber(action.count) or 1)
        Inventory.Remove(actor, action.id, count)
    elseif t == "relationship" then
        local delta = tonumber(action.value) or tonumber(action.count) or 0
        if delta ~= 0 then
            ActorMeta.AddRelationship(actor, action.id, delta)
        end
    elseif t == "signal" and World and World.Find then
        local targetId, signalName = action.id:match("^([^:]+):(.+)$")
        if targetId and signalName then
            local ent = World.Find(targetId)
            if ent and ent.EmitSignal then ent:EmitSignal(signalName, actor, action.value) end
        elseif ctx and ctx.entityId and ctx.entityId ~= "" then
            local ent = World.GetEntity and World.GetEntity(ctx.entityId)
            if ent and ent.EmitSignal then ent:EmitSignal(action.id, actor, action.value) end
        end
    elseif t == "callback" then
        local fn = Dialogue._actions[action.id]
        if type(fn) == "function" then
            pcall(fn, actor, action, ctx)
        end
    end
end

local function getDef(conversationId)
    if not (World and World.GetDialogue) then return nil end
    return World.GetDialogue(conversationId)
end

local function buildView(actor, conversationId, nodeId, def, entityId)
    local node = def and def.nodes and def.nodes[nodeId]
    if not node then return nil end
    local ctx = { conversationId = conversationId, nodeId = nodeId, entityId = entityId }
    local choices = {}
    for _, choice in ipairs(node.choices or {}) do
        if type(choice) == "table" and type(choice.id) == "string" then
            choices[#choices + 1] = {
                id = choice.id,
                text = choice.text or choice.id,
                enabled = checkRequirement(actor, choice.require, ctx),
            }
        end
    end
    return {
        conversationId = conversationId,
        nodeId = nodeId,
        speaker = node.speaker or def.speaker or "",
        line = node.line or "",
        choices = choices,
    }
end

local function emitView(actor, view)
    if World and World._EmitDialogue then
        World._EmitDialogue(actor, view)
    end
    return view
end

local function syncJournal(actor)
    local ok, Journal = pcall(require, "core.Journal")
    if ok and Journal and Journal.Sync then
        Journal.Sync(actor)
    end
end

function Dialogue.RegisterPredicate(name, fn)
    assert(type(name) == "string" and name ~= "" and type(fn) == "function")
    Dialogue._predicates[name] = fn
end

function Dialogue.RegisterAction(name, fn)
    assert(type(name) == "string" and name ~= "" and type(fn) == "function")
    Dialogue._actions[name] = fn
end

function Dialogue.Start(actor, conversationId, entityId)
    if not Session.IsAuthoritative() then return nil, "not authoritative" end
    actor = normActor(actor)
    if actor == "" or type(conversationId) ~= "string" or conversationId == "" then
        return nil, "invalid conversation"
    end
    local def = getDef(conversationId)
    if not def or type(def.start) ~= "string" then return nil, "unknown conversation" end
    local view = buildView(actor, conversationId, def.start, def, entityId or "")
    if not view then return nil, "missing start node" end
    Dialogue._active[actorKey(actor)] = {
        conversationId = conversationId,
        nodeId = def.start,
        entityId = entityId or "",
    }
    Session.Dispatch("game.dialogue.started", {
        actorId = actor,
        conversationId = conversationId,
        entityId = entityId or "",
    }, false)
    return emitView(actor, view)
end

function Dialogue.Choose(actor, choiceId)
    if not Session.IsAuthoritative() then return nil, "not authoritative" end
    actor = normActor(actor)
    local active = Dialogue._active[actorKey(actor)]
    if not active then return nil, "no conversation" end
    local def = getDef(active.conversationId)
    local node = def and def.nodes and def.nodes[active.nodeId]
    if not node then
        Dialogue.Close(actor)
        return nil, "missing node"
    end
    local chosen
    for _, choice in ipairs(node.choices or {}) do
        if choice.id == choiceId then chosen = choice break end
    end
    if not chosen then return nil, "unknown choice" end
    local ctx = {
        conversationId = active.conversationId,
        nodeId = active.nodeId,
        choiceId = choiceId,
        entityId = active.entityId,
    }
    if not checkRequirement(actor, chosen.require, ctx) then
        return nil, "unavailable"
    end
    for _, action in ipairs(chosen.actions or {}) do
        applyAction(actor, action, ctx)
    end
    Session.Dispatch("game.dialogue.choice", {
        actorId = actor,
        conversationId = active.conversationId,
        nodeId = active.nodeId,
        choiceId = choiceId,
        entityId = active.entityId,
    }, false)
    syncJournal(actor)
    if chosen["end"] == true or not chosen.next or chosen.next == "" then
        Dialogue.Close(actor)
        return nil
    end
    local nextView = buildView(actor, active.conversationId, chosen.next, def, active.entityId)
    if not nextView then
        Dialogue.Close(actor)
        return nil
    end
    active.nodeId = chosen.next
    return emitView(actor, nextView)
end

function Dialogue.Close(actor)
    if not Session.IsAuthoritative() then return false end
    actor = normActor(actor)
    local key = actorKey(actor)
    local had = Dialogue._active[key] ~= nil
    Dialogue._active[key] = nil
    emitView(actor, nil)
    if had then
        Session.Dispatch("game.dialogue.closed", { actorId = actor }, false)
    end
    return had
end

function Dialogue.Active(actor)
    return copy(Dialogue._active[actorKey(actor)])
end

return Dialogue
