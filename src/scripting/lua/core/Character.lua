-- Actor grants have independent sources. Derived class, archetype and gear grants are never
-- written back as earned feats. Inventory and Stats remain the gameplay authority.
local Inventory = require("core.Inventory")
local Items = require("core.Items")
local Stats = require("core.Stats")
local Session = require("core.Session")
local Containers = require("core.Containers")
local Vitals = require("core.Vitals")
local Character = {}
local catalog, now, uid
local actors, archetypes, activeTimers, watches = {}, {}, {}, {}

local function add(out, stats)
    for k, v in pairs(stats or {}) do out[k] = (out[k] or 0) + v end
end

local function roll(def)
    local result = { uid = uid(), bonus = {}, effects = {} }
    local total = 0
    for _, key in ipairs(def.rarities or {}) do
        total = total + (catalog.rarities[key].weight or 1)
    end
    if total == 0 then return result end
    local ticket = math.random(total)
    for _, key in ipairs(def.rarities) do
        local rarity = catalog.rarities[key]
        ticket = ticket - (rarity.weight or 1)
        if ticket <= 0 then
            result.rarity = key
            add(result.bonus, rarity.stats)
            local pool = {}
            for _, effId in ipairs(def.effects or {}) do pool[#pool + 1] = effId end
            for i = 1, math.min(rarity.rolls or 0, #pool) do
                local id = table.remove(pool, math.random(#pool))
                result.effects[i] = id
                local effect = catalog.effects[id]
                add(result.bonus, effect.stats)
                for stat, range in pairs(effect.ranges or {}) do
                    result.bonus[stat] = (result.bonus[stat] or 0) + math.random(range[1], range[2])
                end
            end
            break
        end
    end
    return result
end

local function isNpc(actor)
    return actors[actor] == "npc" or actor:sub(1, 4):lower() == "npc:"
end

local function scopeFor(actor)
    return isNpc(actor) and "world" or "realm"
end

local function profile(actor)
    local p = PlayerData.Get(actor, "character", scopeFor(actor)) or {}
    p.grants, p.effects, p.cooldowns, p.toggles = p.grants or {}, p.effects or {}, p.cooldowns or {}, p.toggles or {}
    return p
end

local function save(actor, p)
    PlayerData.Set(actor, "character", p, scopeFor(actor))
end

local function equipment(actor, slots)
    local chosen = PlayerData.Get(actor, "equipmentInstances", scopeFor(actor)) or {}
    local eq = Inventory.GetEquipment(actor)
    local equipped = {}
    for index, row in pairs(slots or Inventory.GetSlots(actor)) do
        for slot, id in pairs(eq) do
            if id == row.id and (not chosen[slot] or (row.roll and row.roll.uid == chosen[slot])) then
                equipped[index] = slot
                eq[slot] = nil
                break
            end
        end
    end
    return equipped, eq
end

local function resolve(actor, p, slots, equipped)
    local powers, bonuses = {}, {}
    local function grant(id, source)
        if not catalog.powers[id] then return end
        powers[id] = powers[id] or {}
        table.insert(powers[id], source)
    end
    local function include(d, source)
        if not d then return end
        add(bonuses, d.stats)
        for _, id in ipairs(d.grants or {}) do grant(id, source) end
    end
    include(catalog.classes[p.class], "class:" .. (p.class or ""))
    for source, list in pairs(p.grants) do
        for id in pairs(list) do grant(id, source) end
    end
    if isNpc(actor) then
        local archId = archetypes[actor] or p.archetype
        if archId then
            include(catalog.npcs[archId], "npc:" .. archId)
        end
    end
    slots = slots or Inventory.GetSlots(actor)
    equipped = equipped or equipment(actor, slots)
    for index, slot in pairs(equipped) do
        local row = slots[index]
        local d = catalog.items[row.id]
        -- Flat item stats are already applied by Inventory.ReconcileEquipment.
        if row.roll then
            add(bonuses, row.roll.bonus)
            for _, key in ipairs(row.roll.effects or {}) do
                for _, id in ipairs((catalog.effects[key] or {}).grants or {}) do
                    grant(id, "effect:" .. key)
                end
            end
        end
        for _, id in ipairs((d or {}).grants or {}) do grant(id, "gear:" .. slot) end
    end
    for key, deadline in pairs(p.effects) do
        if deadline > now() then include(catalog.effects[key], "effect:" .. key) end
    end
    for powerId, on in pairs(p.toggles or {}) do
        if on then
            local d = catalog.powers[powerId]
            if d and powers[powerId] then
                if d.effect then include(catalog.effects[d.effect], "toggle:" .. powerId) end
            else
                p.toggles[powerId] = nil
            end
        end
    end
    for key, sources in pairs(powers) do
        table.sort(sources)
        add(bonuses, catalog.powers[key].stats)
    end
    return powers, bonuses
end

function Character.Refresh(actor)
    local p = profile(actor)
    local _, values = resolve(actor, p)
    Stats.ReplaceModifiers(actor, "character", values)
    if activeTimers[actor] then Clock.cancel(activeTimers[actor]); activeTimers[actor] = nil end
    local nextExpiry
    for _, deadline in pairs(p.effects) do
        if deadline > now() and (not nextExpiry or deadline < nextExpiry) then nextExpiry = deadline end
    end
    if nextExpiry then
        activeTimers[actor] = Clock.after(math.max(0.05, nextExpiry - now()), function()
            activeTimers[actor] = nil
            Character.Refresh(actor)
        end)
    end
end

function Character.GetArchetype(actor)
    return archetypes[actor] or profile(actor).archetype
end

function Character.Has(actor, id)
    local powers = resolve(actor, profile(actor))
    return powers[id] ~= nil
end

function Character.Grant(actor, id, source)
    if not catalog.powers[id] then return false end
    source = source or "earned"
    local p = profile(actor)
    p.grants[source] = p.grants[source] or {}
    if p.grants[source][id] then return false end
    p.grants[source][id] = true
    save(actor, p)
    Character.Refresh(actor)
    Session.Dispatch("game.power.granted", { actorId = actor, id = id, source = source })
    return true
end

function Character.Revoke(actor, id, source)
    local p = profile(actor)
    source = source or "earned"
    if not (p.grants[source] and p.grants[source][id]) then return false end
    p.grants[source][id] = nil
    save(actor, p)
    Character.Refresh(actor)
    Session.Dispatch("game.power.revoked", { actorId = actor, id = id, source = source })
    return true
end

function Character.SetClass(actor, id)
    if id and not catalog.classes[id] then return false end
    local p = profile(actor)
    p.class = id
    save(actor, p)
    Character.Refresh(actor)
    return true
end

local function invoke(d, method, actor, ctx)
    if not d or not d.script then return true end
    local mod = require(d.script)
    if not mod[method] then return true end
    return mod[method](actor, ctx) ~= false
end

function Character.ApplyEffect(actor, id, duration)
    local effect = catalog.effects[id]
    if not effect or not duration or duration <= 0 then return false end
    if not invoke(effect, "onApply", actor, { id = id, duration = duration }) then return false end
    local p = profile(actor)
    p.effects[id] = now() + duration
    save(actor, p)
    Character.Refresh(actor)
    return true
end

local function actorContext(base, intent)
    base.intent = intent
    if World and World.GetActorPosition then
        base.position = World.GetActorPosition(base.actorId)
    end
    if World and World.GetActorFacing then
        base.yaw = World.GetActorFacing(base.actorId)
    end
    return base
end

function Character.Activate(actor, id, intent)
    local d = catalog.powers[id]
    if not (d and Character.Has(actor, id) and (d.effect or d.script or d.toggle)) then return false, "Unavailable power" end
    local p = profile(actor)
    if d.toggle then
        if p.toggles[id] then
            p.toggles[id] = nil
            if d.effect then p.effects[d.effect] = nil end
            save(actor, p)
            Character.Refresh(actor)
            Session.Dispatch("game.power.toggled", { actorId = actor, id = id, active = false })
            return true
        end
        if (p.cooldowns[id] or 0) > now() then return false, "On cooldown" end
        local actCtx = actorContext({ actorId = actor, id = id, active = true }, intent)
        if not invoke(d, "onActivate", actor, actCtx) then return false, "Cannot activate" end
        p = profile(actor)
        p.toggles[id] = true
        if d.cooldown and d.cooldown > 0 then p.cooldowns[id] = now() + d.cooldown end
        save(actor, p)
        Character.Refresh(actor)
        Session.Dispatch("game.power.toggled", { actorId = actor, id = id, active = true })
        Session.Dispatch("game.power.activated", { actorId = actor, id = id, intent = intent })
        return true
    end
    if (p.cooldowns[id] or 0) > now() then return false, "On cooldown" end
    local actCtx = actorContext({ actorId = actor, id = id }, intent)
    if not invoke(d, "onActivate", actor, actCtx) then return false, "Cannot activate" end
    if d.effect and not Character.ApplyEffect(actor, d.effect, d.duration) then return false, "Cannot apply effect" end
    p = profile(actor)
    p.cooldowns[id] = now() + (d.cooldown or 0)
    save(actor, p)
    Session.Dispatch("game.power.activated", { actorId = actor, id = id, intent = intent })
    return true
end

function Character.Join(actor, archetypeId)
    if archetypeId then
        local spec = catalog.npcs[archetypeId]
        if not spec then return false end
        actors[actor] = "npc"
        archetypes[actor] = archetypeId
        local p = profile(actor)
        if not p.initialized then
            p.class = p.class or spec.class
            p.archetype = archetypeId
            if spec.items and next(spec.items) then
                Inventory.StartingLoadout(actor, spec.items, spec.equip)
            end
            p.initialized = true
            save(actor, p)
        elseif p.archetype ~= archetypeId then
            p.archetype = archetypeId
            save(actor, p)
        end
        Inventory.ReconcileEquipment(actor)
    else
        actors[actor] = "player"
        archetypes[actor] = nil
        local p = profile(actor)
        local spec = catalog.player
        if not p.initialized and next(spec) then
            p.class = p.class or spec.class
            p.initialized = Inventory.StartingLoadout(actor, spec.items, spec.equip)
            save(actor, p)
        end
        Inventory.ReconcileEquipment(actor)
    end
    local cid = Inventory.GetContainerId(actor)
    if not watches[actor] then
        watches[actor] = function()
            local _, missing = equipment(actor)
            for slot in pairs(missing) do Inventory.Unequip(actor, slot) end
            Character.Refresh(actor)
        end
        Containers.Watch(cid, watches[actor])
    end
    Character.Refresh(actor)
    return true
end

function Character.Leave(actor)
    if activeTimers[actor] then Clock.cancel(activeTimers[actor]); activeTimers[actor] = nil end
    if watches[actor] then
        Containers.Unwatch(Inventory.GetContainerId(actor), watches[actor])
        watches[actor] = nil
    end
    actors[actor] = nil
    archetypes[actor] = nil
    Stats.RemoveSource(actor, "character")
    Stats.RemoveSource(actor, "equipment")
end

function Character.Configure(definitions, clock, idFactory)
    catalog, now, uid = definitions, clock, idFactory
    for id, d in pairs(catalog.items) do
        local spec = Items.Register({
            id = id,
            name = d.name,
            description = d.description,
            icon = d.icon,
            maxStack = d.equipSlot and 1 or d.maxStack,
            equipSlot = d.equipSlot,
            statModifiers = d.stats,
        })
        spec.model = d.model
        if d.equipSlot then spec.roll = function() return roll(d) end end
    end
    Session.On("game.inventory.equipment_changed", function(ctx) Character.Refresh(ctx.actorId) end, "character")
end

local function itemAction(actor, verb, index, token, intent)
    local row = Inventory.GetSlots(actor)[index]
    if not row or token ~= (row.roll and row.roll.uid or row.id) then return false, "Item moved" end
    local spec = Items.Get(row.id)
    if not spec then return false, "Unknown item" end
    local d = catalog.items[row.id] or {}
    local isEquippedWeapon = (equipment(actor)[index] == "mainHand")
    local ctx = actorContext({ actorId = actor, id = row.id, index = index, roll = row.roll, action = verb, model = d.model }, intent)
    if verb == "equip" and spec.equipSlot then
        return Inventory.Equip(actor, spec.equipSlot, row.id, row.roll and row.roll.uid)
    elseif verb == "unequip" and equipment(actor)[index] then
        return Inventory.Unequip(actor, spec.equipSlot)
    elseif verb == "alternate" and (d.script or isEquippedWeapon) then
        if d.script and not invoke(d, "onAlternate", actor, ctx) then return false, "Action declined" end
        if isEquippedWeapon then Session.Dispatch("game.weapon.secondary", ctx) end
        Session.Dispatch("game.item.alternate", ctx)
        return true
    elseif verb == "use" then
        if isEquippedWeapon then
            if spec.onUse then return Inventory.UseItem(actor, row.id, ctx) end
            if d.script and not invoke(d, "onUse", actor, ctx) then return false, "Action declined" end
            if d.effect and not Character.ApplyEffect(actor, d.effect, d.duration) then return false, "Cannot apply effect" end
            Session.Dispatch("game.weapon.primary", ctx)
            Session.Dispatch("game.inventory.item_used", ctx)
            return true
        end
        if spec.onUse then return Inventory.UseItem(actor, row.id, ctx) end
        if not (d.script or d.teaches or d.effect) then return false, "Item has no use" end
        if not invoke(d, "onUse", actor, ctx) then return false, "Action declined" end
        if d.teaches and not Character.Grant(actor, d.teaches) then return false, "Already learned" end
        if d.effect and not Character.ApplyEffect(actor, d.effect, d.duration) then return false, "Cannot apply effect" end
        if d.consume then Inventory.Remove(actor, row.id, 1, index) end
        Session.Dispatch("game.inventory.item_used", ctx)
        return true
    end
    return false, "Unavailable action"
end

function Character.Request(actor, verb, id, token, intentJson)
    local intent = nil
    if type(intentJson) == "string" and intentJson ~= "" and Json and Json.decode then
        local ok, parsed = pcall(Json.decode, intentJson)
        if ok and type(parsed) == "table" then intent = parsed end
    elseif type(intentJson) == "table" then
        intent = intentJson
    end
    local ok, reason = true, nil
    if verb == "activate" then
        ok, reason = Character.Activate(actor, id, intent)
    elseif verb ~= "view" then
        ok, reason = itemAction(actor, verb, tonumber(id), token, intent)
    end
    local p = profile(actor)
    local bag = Inventory.EnsureActor(actor)
    local equipped = equipment(actor, bag.slots)
    local powers = resolve(actor, p, bag.slots, equipped)
    local rows = {}
    local missingIds = {}
    local seenMissing = {}
    for index, row in pairs(bag.slots) do
        local r = row.roll or {}
        local d = catalog.items[row.id]
        local spec = Items.Get(row.id) or {}
        if not d and not seenMissing[row.id] then
            seenMissing[row.id] = true
            missingIds[#missingIds + 1] = row.id
        end
        d = d or {}
        rows[#rows + 1] = {
            id = row.id,
            index = index,
            count = row.count,
            uid = r.uid,
            bonus = r.bonus,
            rarity = r.rarity,
            effects = r.effects,
            equipped = equipped[index],
            equipSlot = spec.equipSlot,
            name = spec.name or row.id,
            icon = spec.icon,
            description = spec.description,
            usable = (spec.onUse or d.effect or d.teaches or d.script) and true or false,
            alternate = d.script ~= nil,
        }
    end
    table.sort(rows, function(a, b) return a.index < b.index end)
    local function remaining(map)
        local result = {}
        for k, t in pairs(map) do if t > now() then result[k] = math.ceil(t - now()) end end
        return result
    end
    local toggles = {}
    for k, on in pairs(p.toggles or {}) do if on then toggles[k] = true end end
    local vitalsSnap = Vitals.GetSnapshot(actor)
    local hasVitals = next(vitalsSnap) ~= nil
    local diagnostic = nil
    if #missingIds > 0 then
        table.sort(missingIds)
        diagnostic = "Saved inventory references missing item definition(s): " .. table.concat(missingIds, ", ")
    end
    return {
        actor = actor,
        class = p.class,
        archetype = isNpc(actor) and (archetypes[actor] or p.archetype) or nil,
        capacity = bag.capacity,
        items = rows,
        stats = Stats.GetAll(actor),
        powers = powers,
        active = remaining(p.effects),
        cooldowns = remaining(p.cooldowns),
        toggles = toggles,
        vitals = hasVitals and vitalsSnap or nil,
        diagnostic = diagnostic,
        error = not ok and reason or nil,
        message = ok and verb ~= "view" and "Action complete" or nil,
    }
end

return Character
