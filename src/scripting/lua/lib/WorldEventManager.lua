-- lib/WorldEventManager.lua
-- Declarative, condition-gated event & storylet graph with per-subject execution history,
-- tags, relationships metadata, linked-event cascades, and bounded reactive convergence.

local WorldEventManager = {}

local function isFiniteNumber(v)
    return type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge
end

local function uuidv4()
    local template = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx"
    return (string.gsub(template, "[xy]", function(c)
        local v = (c == "x") and math.random(0, 0xf) or math.random(8, 0xb)
        return string.format("%x", v)
    end))
end

local NUMERIC_OPS = {
    [">="] = function(a, b) return a >= b end,
    ["<="] = function(a, b) return a <= b end,
    [">"]  = function(a, b) return a > b end,
    ["<"]  = function(a, b) return a < b end,
    ["=="] = function(a, b) return a == b end,
    ["~="] = function(a, b) return a ~= b end,
    ["!="] = function(a, b) return a ~= b end,
}

function WorldEventManager.CompareNumber(actual, expected, op)
    assert(isFiniteNumber(actual) and isFiniteNumber(expected), "Invalid numeric condition")
    local operator = op or ">="
    local cmp = NUMERIC_OPS[operator]
    assert(cmp ~= nil, "Invalid numeric operator: " .. tostring(operator))
    return cmp(actual, expected)
end

function WorldEventManager.EvaluateCondition(subject, condition, evaluators)
    if type(condition) == "function" then return not not condition(subject) end
    assert(type(condition) == "table", "Condition must be a table or function")
    local kind = condition.type
    assert(type(kind) == "string" and kind ~= "", "Condition type must be a non-empty string")
    if evaluators and evaluators[kind] then
        return not not evaluators[kind](subject, condition)
    end
    local name, expected = condition.name, condition.value
    if kind == "attribute" or kind == "relationship" then
        local bag = type(subject) == "table" and (kind == "attribute" and subject.attributes or subject.relationships) or nil
        local actual = bag and bag[name]
        if actual == nil then actual = 0 end
        return WorldEventManager.CompareNumber(actual, expected, condition.op)
    elseif kind == "loreKey" then
        local bag = type(subject) == "table" and subject.loreKeys or nil
        local actual = bag and bag[name]
        if actual == nil then actual = false end
        assert(type(expected) == "boolean" and type(actual) == "boolean", "Invalid loreKey condition")
        return actual == expected
    end
    error("Invalid condition type: " .. tostring(kind))
end

function WorldEventManager.MeetsConditions(subject, conditions, evaluators)
    if conditions == nil then return true end
    assert(type(conditions) == "table", "Conditions must be a list")
    for _, condition in ipairs(conditions) do
        if not WorldEventManager.EvaluateCondition(subject, condition, evaluators) then
            return false
        end
    end
    return true
end

function WorldEventManager.MeetsCriteria(subject, criteriaMap, evaluators)
    local results = {}
    for name, conditions in pairs(criteriaMap) do
        results[name] = WorldEventManager.MeetsConditions(subject, conditions, evaluators)
    end
    return results
end

local function copyArray(list)
    local out = {}
    if type(list) == "table" then
        for i = 1, #list do out[i] = list[i] end
    end
    return out
end

local WorldEvent = {}
WorldEvent.__index = WorldEvent

function WorldEvent.New(name, conditions, actions, linkedEvents, id, parent, meta)
    if id ~= nil then
        assert(type(id) == "string" and id ~= "", "Event ID must be a non-empty string")
    end
    local actionList = type(actions) == "function" and { actions } or copyArray(actions)
    meta = meta or {}
    return setmetatable({
        _id = id or uuidv4(),
        _parent = parent,
        name = name,
        conditions = copyArray(conditions),
        actions = actionList,
        linkedEvents = copyArray(linkedEvents),
        tags = copyArray(meta.tags),
        metadata = meta.metadata or {},
        autoTrigger = meta.autoTrigger == true,
        repeatable = meta.repeatable == true,
        maxExecutions = tonumber(meta.maxExecutions),
    }, WorldEvent)
end

function WorldEvent:Id() return self._id end
function WorldEvent:Parent() return self._parent end

function WorldEvent:HasTag(tag)
    local target = tostring(tag or ""):lower()
    for i = 1, #self.tags do
        if tostring(self.tags[i]):lower() == target then return true end
    end
    return false
end

function WorldEvent:AddAction(func)
    assert(type(func) == "function", "AddAction expects a function")
    table.insert(self.actions, func)
    return self
end

function WorldEvent:MeetsConditions(subject)
    local evaluators = self._parent and self._parent._evaluators or nil
    return WorldEventManager.MeetsConditions(subject, self.conditions, evaluators)
end

function WorldEvent:Trigger(subject, withLinkedEvents, visited)
    local manager = self._parent
    local subjectKey = manager and manager._keyOf(subject) or tostring(subject)
    visited = visited or {}
    if visited[self._id] then return false end

    local count = manager and manager:_getCount(subjectKey, self._id) or 0
    if count > 0 and not self.repeatable then return false end
    if self.maxExecutions and count >= self.maxExecutions then return false end

    local runningMap = manager and manager._running[subjectKey]
    if runningMap and runningMap[self._id] then return false end

    if manager and manager._beforeTrigger then
        if manager._beforeTrigger(subject, self) == false then return false end
    end

    visited[self._id] = true
    if manager then
        if not runningMap then
            runningMap = {}
            manager._running[subjectKey] = runningMap
        end
        runningMap[self._id] = true
    end

    local ok, err = pcall(function()
        for _, action in ipairs(self.actions) do action(subject, self) end
        local newCount = (manager and manager:_getCount(subjectKey, self._id) or 0) + 1
        if manager then
            manager:_setCount(subjectKey, self._id, newCount)
            if manager._onTriggered then manager._onTriggered(subject, self, newCount) end
        end
        if withLinkedEvents and manager then
            for _, linkedId in ipairs(self.linkedEvents) do
                local event = manager.events[linkedId]
                if event and not visited[linkedId] and manager:_eligible(event, subject, subjectKey) then
                    event:Trigger(subject, true, visited)
                end
            end
        end
    end)

    if manager and manager._running[subjectKey] then
        manager._running[subjectKey][self._id] = nil
        if next(manager._running[subjectKey]) == nil then manager._running[subjectKey] = nil end
    end
    if not ok then error(err, 0) end
    return true
end

local function defaultKeyOf(subject)
    local t = type(subject)
    if t == "string" then return subject end
    if t == "table" and subject.id ~= nil then return tostring(subject.id) end
    return tostring(subject)
end

function WorldEventManager.New(opts)
    opts = opts or {}
    local evaluators = {}
    if type(opts.conditions) == "table" then
        for kind, fn in pairs(opts.conditions) do
            evaluators[kind] = fn
        end
    end

    local historyStore = opts.historyStore
    local memoryHistory = {}
    local maxReactivePasses = tonumber(opts.maxReactivePasses) or 100

    local manager = {
        events = {},
        activeEvents = {},
        _activeSet = {},
        _running = {},
        _reactive = {},
        _evaluators = evaluators,
        _keyOf = opts.keyOf or defaultKeyOf,
        _beforeTrigger = opts.beforeTrigger,
        _onTriggered = opts.onTriggered,
    }

    function manager:_getCount(subjectKey, eventId)
        if historyStore and historyStore.getCount then
            return tonumber(historyStore.getCount(subjectKey, eventId)) or 0
        end
        local bag = memoryHistory[subjectKey]
        return bag and bag[eventId] or 0
    end

    function manager:_setCount(subjectKey, eventId, count)
        if historyStore and historyStore.setCount then
            historyStore.setCount(subjectKey, eventId, count)
            return
        end
        local bag = memoryHistory[subjectKey]
        if not bag then bag = {}; memoryHistory[subjectKey] = bag end
        bag[eventId] = count
    end

    function manager:_eligible(event, subject, subjectKey)
        if not event then return false end
        local count = manager:_getCount(subjectKey, event._id)
        if not event.repeatable and count > 0 then return false end
        if event.maxExecutions and count >= event.maxExecutions then return false end
        return event:MeetsConditions(subject)
    end

    local function bind(name, fn)
        manager[name] = function(first, ...)
            if first == manager then return fn(...) end
            return fn(first, ...)
        end
    end

    bind("RegisterCondition", function(typeName, fn)
        assert(type(typeName) == "string" and typeName ~= "" and type(fn) == "function")
        manager._evaluators[typeName] = fn
    end)

    bind("GetConditionEvaluator", function(typeName) return manager._evaluators[typeName] end)
    bind("MeetsConditions", function(subject, conditions)
        return WorldEventManager.MeetsConditions(subject, conditions, manager._evaluators)
    end)
    bind("MeetsCriteria", function(subject, criteriaMap)
        return WorldEventManager.MeetsCriteria(subject, criteriaMap, manager._evaluators)
    end)

    bind("AddEvent", function(options)
        assert(type(options) == "table", "AddEvent expects an options table or WorldEvent")
        local event = options
        local replace, activate = false, false
        if getmetatable(event) ~= WorldEvent then
            local actions = options.actions
            if actions == nil and type(options.action) == "function" then actions = { options.action } end
            event = WorldEvent.New(options.name, options.conditions, actions, options.linkedEvents, options.id, manager, {
                tags = options.tags,
                metadata = options.metadata,
                autoTrigger = options.autoTrigger,
                repeatable = options.repeatable,
                maxExecutions = options.maxExecutions,
            })
            replace = options.replace == true
            activate = options.active == true
        end
        local existing = manager.events[event._id]
        if existing and existing ~= event and not replace then
            error("Duplicate event ID: " .. tostring(event._id))
        end
        event._parent = manager
        manager.events[event._id] = event
        if activate then manager.ActivateEvent(event._id) end
        return event
    end)

    bind("RemoveEvent", function(id)
        if not manager.events[id] then return false end
        manager.DeactivateEvent(id)
        manager.events[id] = nil
        return true
    end)

    bind("GetEvent", function(id) return manager.events[id] end)

    bind("ListEvents", function()
        local out = {}
        for _, ev in pairs(manager.events) do out[#out + 1] = ev end
        table.sort(out, function(a, b) return a._id < b._id end)
        return out
    end)

    bind("ListByTag", function(tag)
        local out = {}
        for _, ev in pairs(manager.events) do
            if ev:HasTag(tag) then out[#out + 1] = ev end
        end
        table.sort(out, function(a, b) return a._id < b._id end)
        return out
    end)

    bind("ActivateEvent", function(id)
        if not manager.events[id] or manager._activeSet[id] then return false end
        manager._activeSet[id] = true
        table.insert(manager.activeEvents, id)
        return true
    end)

    bind("DeactivateEvent", function(id)
        if not manager._activeSet[id] then return false end
        manager._activeSet[id] = nil
        for i, activeId in ipairs(manager.activeEvents) do
            if activeId == id then table.remove(manager.activeEvents, i); return true end
        end
        return false
    end)

    bind("IsActive", function(id) return manager._activeSet[id] == true end)
    bind("GetExecutionCount", function(subject, id) return manager:_getCount(manager._keyOf(subject), id) end)
    bind("HasExecuted", function(subject, id) return manager:_getCount(manager._keyOf(subject), id) > 0 end)

    bind("ResetHistory", function(subject, id)
        local subjectKey = manager._keyOf(subject)
        if historyStore and historyStore.clear then
            historyStore.clear(subjectKey, id)
            return
        end
        if id ~= nil then
            if memoryHistory[subjectKey] then memoryHistory[subjectKey][id] = nil end
        else
            memoryHistory[subjectKey] = nil
        end
    end)

    local function scan(subject, linked, force)
        local subjectKey = manager._keyOf(subject)
        local results, snapshot, visited = {}, {}, {}
        for i, id in ipairs(manager.activeEvents) do snapshot[i] = id end
        for _, id in ipairs(snapshot) do
            local event = manager.events[id]
            if not visited[id] and manager:_eligible(event, subject, subjectKey) then
                local triggered = false
                if force or event.autoTrigger then triggered = event:Trigger(subject, linked, visited) end
                if force then
                    if triggered then results[#results + 1] = id end
                else
                    results[#results + 1] = { id = id, name = event.name, triggered = triggered }
                end
            end
        end
        return results
    end

    bind("CheckEvents", function(subject, linked) return scan(subject, linked, false) end)
    bind("TriggerEvents", function(subject, linked) return scan(subject, linked, true) end)

    bind("TriggerEvent", function(subject, id, linked, force)
        local event = manager.events[id]
        if not event then return false end
        local subjectKey = manager._keyOf(subject)
        local count = manager:_getCount(subjectKey, id)
        if not event.repeatable and count > 0 then return false end
        if event.maxExecutions and count >= event.maxExecutions then return false end
        if not force and not event:MeetsConditions(subject) then return false end
        return event:Trigger(subject, linked)
    end)

    bind("GetPotentialEvents", function(subject, tag)
        local subjectKey = manager._keyOf(subject)
        local results = {}
        for id, event in pairs(manager.events) do
            if (not tag or event:HasTag(tag)) and manager:_eligible(event, subject, subjectKey) then
                results[#results + 1] = { id = id, name = event.name, tags = copyArray(event.tags) }
            end
        end
        table.sort(results, function(a, b) return a.id < b.id end)
        return results
    end)

    bind("EvaluateReactive", function(subject, linked)
        local subjectKey = manager._keyOf(subject)
        local state = manager._reactive[subjectKey]
        if not state then
            state = { busy = false, pending = false }
            manager._reactive[subjectKey] = state
        end
        state.pending = true
        if state.busy then return end
        state.busy = true
        local ok, err = pcall(function()
            local passes = 0
            while state.pending do
                state.pending = false
                passes = passes + 1
                assert(passes <= maxReactivePasses, "Reactive event evaluation did not converge")
                manager.CheckEvents(subject, linked)
            end
        end)
        state.busy = false
        manager._reactive[subjectKey] = nil
        if not ok then error(err, 0) end
    end)

    bind("Clear", function()
        manager.events = {}
        manager.activeEvents = {}
        manager._activeSet = {}
        manager._running = {}
        manager._reactive = {}
        memoryHistory = {}
    end)

    manager.CreateEvent = WorldEvent.New
    return manager
end

WorldEventManager.CreateEvent = WorldEvent.New

return setmetatable(WorldEventManager, {
    __call = function(_, opts) return WorldEventManager.New(opts) end,
})
