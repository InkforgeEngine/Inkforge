-- core/Items.lua
-- Generic item catalog. Zero hardcoded items: games register specs via Items.Register(spec).

local Items = {
    _catalog = {},
}

local function copyList(list)
    local out = {}
    if type(list) == "table" then
        for i = 1, #list do out[i] = list[i] end
    end
    return out
end

function Items.Register(spec)
    assert(type(spec) == "table" and type(spec.id) == "string" and spec.id ~= "")
    Items._catalog[spec.id] = {
        id = spec.id,
        name = spec.name or spec.id,
        shortLabel = spec.shortLabel or spec.name or spec.id,
        description = spec.description or "",
        maxStack = math.max(1, math.floor(tonumber(spec.maxStack) or 64)),
        weight = tonumber(spec.weight) or 0,
        tags = copyList(spec.tags),
        toolTags = copyList(spec.toolTags),
        toolTier = tonumber(spec.toolTier) or 0,
        equipSlot = spec.equipSlot,
        statModifiers = type(spec.statModifiers) == "table" and spec.statModifiers or nil,
        icon = spec.icon,
        onUse = type(spec.onUse) == "function" and spec.onUse or nil,
    }
    return Items._catalog[spec.id]
end

function Items.Unregister(id)
    local existed = Items._catalog[id] ~= nil
    Items._catalog[id] = nil
    return existed
end

function Items.Get(id) return Items._catalog[id] end

function Items.GetAll()
    local out = {}
    for _, spec in pairs(Items._catalog) do out[#out + 1] = spec end
    table.sort(out, function(a, b) return a.id < b.id end)
    return out
end

function Items.HasTag(id, tag)
    local spec = Items._catalog[id]
    if not (spec and spec.tags) then return false end
    local low = tostring(tag or ""):lower()
    for i = 1, #spec.tags do
        if tostring(spec.tags[i]):lower() == low then return true end
    end
    return false
end

function Items.FindByTag(tag)
    local out = {}
    for _, spec in pairs(Items._catalog) do
        if Items.HasTag(spec.id, tag) then out[#out + 1] = spec end
    end
    table.sort(out, function(a, b) return a.id < b.id end)
    return out
end

function Items.Clear() Items._catalog = {} end

return Items
