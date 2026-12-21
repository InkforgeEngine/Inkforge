-- lib/BaseClass.lua
-- Minimal single-inheritance class helper.

local BaseClass = {}
BaseClass.__index = BaseClass

function BaseClass:New(...)
    local instance = setmetatable({}, self)
    if instance.Init then instance:Init(...) end
    return instance
end

function BaseClass:Extend(defaults)
    local cls = {}
    if type(defaults) == "table" then
        for k, v in pairs(defaults) do cls[k] = v end
    end
    cls.__index = cls
    cls.Super = self
    return setmetatable(cls, {
        __index = self,
        __call = function(c, ...) return c:New(...) end,
    })
end

function BaseClass:IsInstanceOf(cls)
    local mt = getmetatable(self)
    while mt do
        if mt == cls then return true end
        local parent = getmetatable(mt)
        mt = parent and parent.__index or nil
    end
    return false
end

return BaseClass
