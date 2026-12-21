-- lib/Predicates.lua
-- Composable boolean helpers for Conditions.Observe or any polling logic.

local P = {}

function P.All(...)
    local n = select("#", ...)
    local fns = { ... }
    return function()
        for i = 1, n do
            local fn = fns[i]
            if not fn or not fn() then return false end
        end
        return true
    end
end

function P.Any(...)
    local n = select("#", ...)
    local fns = { ... }
    return function()
        for i = 1, n do
            local fn = fns[i]
            if fn and fn() then return true end
        end
        return false
    end
end

function P.Never(fn)
    return function() return not fn() end
end

function P.State(name, observer)
    if observer then
        return function() return observer:Is(name) end
    end
    return function() return Conditions.Is(name) end
end

function P.Stable(fn, rise, fall)
    rise = rise or 1
    fall = fall or rise
    local counter, state = 0, false
    return function()
        local cur = fn() and true or false
        if cur ~= state then
            counter = counter + 1
            if (cur and counter >= rise) or (not cur and counter >= fall) then
                state = cur
                counter = 0
            end
        else
            counter = 0
        end
        return state
    end
end

function P.Once(fn)
    local fired = false
    return function()
        if not fired and fn() then
            fired = true
            return true
        end
        return false
    end
end

function P.Latch(fn)
    local latched = false
    return function()
        if not latched and fn() then latched = true end
        return latched
    end
end

function P.Delay(fn, samples)
    local timer = 0
    return function()
        if fn() then
            if timer < samples then
                timer = timer + 1
                return false
            end
            return true
        else
            timer = 0
            return false
        end
    end
end

function P.Cooldown(fn, samples)
    local counter = 0
    return function()
        if fn() then
            if counter <= 0 then
                counter = samples
                return true
            end
            counter = counter - 1
            return false
        else
            counter = 0
            return false
        end
    end
end

-- Convenience lowercase aliases.
P.all, P.any, P.never, P.state = P.All, P.Any, P.Never, P.State
P.stable, P.once, P.latch, P.delay, P.cooldown = P.Stable, P.Once, P.Latch, P.Delay, P.Cooldown

return setmetatable(P, {
    __call = function(_, ...) return P.All(...) end,
})
