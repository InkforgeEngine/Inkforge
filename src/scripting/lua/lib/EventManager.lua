-- lib/EventManager.lua
-- Snapshot-safe, pcall-isolated event bus with owner tagging and silencing.

local EventManager = {}
EventManager.__index = EventManager

function EventManager.New()
    return setmetatable({
        _listeners = {},
        _silenced = {},
        _nextId = 1,
    }, EventManager)
end

function EventManager:On(eventName, handler, owner, once)
    assert(type(eventName) == "string" and eventName ~= "", "Event name must be non-empty string")
    assert(type(handler) == "function", "Event handler must be a function")
    local id = self._nextId
    self._nextId = id + 1
    local entry = { id = id, fn = handler, owner = owner, once = once == true, alive = true }
    self._listeners[eventName] = self._listeners[eventName] or {}
    table.insert(self._listeners[eventName], entry)
    return id
end

function EventManager:Once(eventName, handler, owner)
    return self:On(eventName, handler, owner, true)
end

function EventManager:Off(idOrEvent, handler)
    if type(idOrEvent) == "number" then
        for _, list in pairs(self._listeners) do
            for i = #list, 1, -1 do
                if list[i].id == idOrEvent then
                    list[i].alive = false
                    table.remove(list, i)
                    return true
                end
            end
        end
        return false
    end
    local list = self._listeners[idOrEvent]
    if not list then return false end
    for i = #list, 1, -1 do
        if handler == nil or list[i].fn == handler then
            list[i].alive = false
            table.remove(list, i)
        end
    end
    return true
end

function EventManager:ClearOwner(owner)
    if owner == nil then return 0 end
    local removed = 0
    for _, list in pairs(self._listeners) do
        for i = #list, 1, -1 do
            if list[i].owner == owner then
                list[i].alive = false
                table.remove(list, i)
                removed = removed + 1
            end
        end
    end
    return removed
end

function EventManager:Silence(eventName, silenced)
    self._silenced[eventName] = silenced ~= false and true or nil
end

function EventManager:Emit(eventName, ...)
    if self._silenced[eventName] then return 0 end
    local list = self._listeners[eventName]
    if not list or #list == 0 then return 0 end
    local snap = {}
    for i = 1, #list do snap[i] = list[i] end
    local fired = 0
    for i = 1, #snap do
        local entry = snap[i]
        if entry.alive then
            if entry.once then
                entry.alive = false
                self:Off(entry.id)
            end
            fired = fired + 1
            local ok, err = pcall(entry.fn, ...)
            if not ok and print then
                print("[EventManager] Error in '" .. eventName .. "': " .. tostring(err))
            end
        end
    end
    return fired
end

function EventManager:DispatchDecision(eventName, ctx, ...)
    if self._silenced[eventName] then return true end
    local list = self._listeners[eventName]
    if not list or #list == 0 then return true end
    local snap = {}
    for i = 1, #list do snap[i] = list[i] end
    for i = 1, #snap do
        local entry = snap[i]
        if entry.alive then
            if entry.once then
                entry.alive = false
                self:Off(entry.id)
            end
            local ok, err = pcall(entry.fn, ctx, ...)
            if not ok then
                if print then print("[EventManager] Decision error in '" .. eventName .. "': " .. tostring(err)) end
                return false
            end
            if type(ctx) == "table" and ctx.cancel == true then
                return false
            end
        end
    end
    return true
end

function EventManager:Count(eventName)
    if eventName then
        return self._listeners[eventName] and #self._listeners[eventName] or 0
    end
    local total = 0
    for _, list in pairs(self._listeners) do total = total + #list end
    return total
end

function EventManager:Clear()
    self._listeners = {}
    self._silenced = {}
end

return EventManager
