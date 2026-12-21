-- core/Journal.lua
-- Per-actor visible narrative entries evaluated against ActorMeta, PlayerData, Inventory,
-- WorldEvents history, and optional GameKeys. Non-journal world events remain hidden.

local Session = require("core.Session")
local ActorMeta = require("core.ActorMeta")
local Inventory = require("core.Inventory")

local Journal = {}

local function normActor(actor)
    return Session.NormalizeActorId(actor)
end

local function allEntries()
    if not (World and World.GetNarrativeEntries) then return {} end
    local res = World.GetNarrativeEntries()
    return type(res) == "table" and res or {}
end

local function keyState(name)
    if not (GameKeys and GameKeys.Has and GameKeys.Has(name)) then return nil end
    local k = GameKeys.Get(name)
    return k and k.GetState and k:GetState() or "normal"
end

local function eventFired(actor, eventId)
    if not (PlayerData and PlayerData.Get) then return false end
    local history = PlayerData.Get(actor, "world_events", "realm")
    if type(history) == "table" then
        if history.completed and history.completed[eventId] then return true end
        if history.counts and (tonumber(history.counts[eventId]) or 0) > 0 then return true end
        if history[eventId] then return true end
    end
    local ok, WorldEvents = pcall(require, "core.WorldEvents")
    if ok and WorldEvents and WorldEvents.HasExecuted then
        return WorldEvents.HasExecuted(actor, eventId) == true
    end
    return false
end

local function matchesActorState(actor, spec)
    if type(spec) ~= "table" or type(spec.section) ~= "string" or type(spec.key) ~= "string" then
        return false
    end
    if not (PlayerData and PlayerData.Get) then return false end
    local data = PlayerData.Get(actor, spec.section, "realm")
    if type(data) ~= "table" then data = PlayerData.Get(actor, spec.section, "world") end
    if type(data) ~= "table" then return false end
    if spec.value == nil then return data[spec.key] ~= nil and data[spec.key] ~= false end
    return data[spec.key] == spec.value
end

local function checkCondition(actor, cond)
    if type(cond) ~= "table" then return true end
    if type(cond.loreKey) == "string" and cond.loreKey ~= "" then
        if not ActorMeta.HasLoreKey(actor, cond.loreKey) then return false end
    end
    if type(cond.key) == "string" and cond.key ~= "" then
        local st = keyState(cond.key)
        if not st then return false end
        if type(cond.keyState) == "string" and cond.keyState ~= "" and st ~= cond.keyState then
            return false
        end
    end
    if type(cond.event) == "string" and cond.event ~= "" then
        if not eventFired(actor, cond.event) then return false end
    end
    if cond.actorState and not matchesActorState(actor, cond.actorState) then
        return false
    end
    if type(cond.item) == "string" and cond.item ~= "" then
        if not Inventory.Has(actor, cond.item, tonumber(cond.itemCount) or 1) then return false end
    end
    return true
end

local function isObjectiveDone(actor, obj)
    if type(obj) ~= "table" then return false end
    local hasCheck = false
    if type(obj.loreKey) == "string" and obj.loreKey ~= "" then
        hasCheck = true
        if not ActorMeta.HasLoreKey(actor, obj.loreKey) then return false end
    end
    if type(obj.key) == "string" and obj.key ~= "" then
        hasCheck = true
        local st = keyState(obj.key)
        if st ~= "burned" and st ~= "consumed" then return false end
    end
    if type(obj.event) == "string" and obj.event ~= "" then
        hasCheck = true
        if not eventFired(actor, obj.event) then return false end
    end
    if obj.actorState then
        hasCheck = true
        if not matchesActorState(actor, obj.actorState) then return false end
    end
    if type(obj.item) == "string" and obj.item ~= "" then
        hasCheck = true
        if not Inventory.Has(actor, obj.item, tonumber(obj.itemCount) or 1) then return false end
    end
    return hasCheck
end

local function isVisible(actor, entry)
    if type(entry) ~= "table" or entry.journal == false then return false end
    if entry.showWhen then
        return checkCondition(actor, entry.showWhen)
    end
    return true
end

local function buildEntry(actor, entryId, entry)
    local objectives = {}
    local doneCount = 0
    local total = 0
    for _, obj in ipairs(entry.objectives or {}) do
        if type(obj) == "table" and type(obj.id) == "string" then
            total = total + 1
            local done = isObjectiveDone(actor, obj)
            if done then doneCount = doneCount + 1 end
            objectives[#objectives + 1] = {
                id = obj.id,
                text = obj.text or obj.id,
                done = done,
            }
        end
    end
    local state = (total > 0 and doneCount == total) and "complete" or "active"
    return {
        id = entryId,
        title = entry.title or entryId,
        description = entry.description,
        state = state,
        objectives = objectives,
    }
end

function Journal.Evaluate(actor)
    actor = normActor(actor)
    if actor == "" then return {} end
    local view = {}
    for id, entry in pairs(allEntries()) do
        if isVisible(actor, entry) then
            view[#view + 1] = buildEntry(actor, id, entry)
        end
    end
    table.sort(view, function(a, b)
        if a.state ~= b.state then return a.state == "active" end
        return a.id < b.id
    end)
    return view
end

function Journal.Sync(actor)
    if not Session.IsAuthoritative() then return nil, "not authoritative" end
    actor = normActor(actor)
    if actor == "" then return nil, "invalid actor" end
    local view = Journal.Evaluate(actor)
    if World and World._EmitJournal then
        World._EmitJournal(actor, view)
    end
    return view
end

return Journal
