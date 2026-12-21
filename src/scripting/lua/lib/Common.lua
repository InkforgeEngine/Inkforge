-- lib/Common.lua
-- Small, pure-Lua utility helpers shared across Inkforge modules.

local Common = {}

function Common.ShallowCopy(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k, v in pairs(tbl) do out[k] = v end
    end
    return out
end

function Common.DeepCopy(value, seen)
    if type(value) ~= "table" then return value end
    seen = seen or {}
    if seen[value] then return seen[value] end
    local copy = {}
    seen[value] = copy
    for k, v in pairs(value) do
        copy[Common.DeepCopy(k, seen)] = Common.DeepCopy(v, seen)
    end
    local mt = getmetatable and getmetatable(value)
    if mt and setmetatable then setmetatable(copy, mt) end
    return copy
end

function Common.Bind(fn, ...)
    local bound = table.pack(...)
    return function(...)
        local extra = table.pack(...)
        local args = {}
        for i = 1, bound.n do args[i] = bound[i] end
        for i = 1, extra.n do args[bound.n + i] = extra[i] end
        return fn(table.unpack(args, 1, bound.n + extra.n))
    end
end

function Common.ExpandString(template, vars)
    if type(template) ~= "string" then return tostring(template or "") end
    vars = vars or {}
    return (template:gsub("{(.-)}", function(key)
        local v = vars[key]
        if v == nil then return "{" .. key .. "}" end
        return tostring(v)
    end))
end

function Common.Clamp(v, lo, hi)
    if v < lo then return lo end
    if v > hi then return hi end
    return v
end

function Common.Trim(s)
    if type(s) ~= "string" then return "" end
    return (s:match("^%s*(.-)%s*$"))
end

function Common.IsFiniteNumber(v)
    return type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge
end

function Common.Keys(tbl)
    local out = {}
    if type(tbl) == "table" then
        for k in pairs(tbl) do out[#out + 1] = k end
    end
    return out
end

function Common.SortedKeys(tbl)
    local out = Common.Keys(tbl)
    table.sort(out, function(a, b) return tostring(a) < tostring(b) end)
    return out
end

return Common
