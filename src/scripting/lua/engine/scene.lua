-- One closure per running zone. Only the functions placed in each _ENV reach project/user code.
local host = InkforgeHost
local debugSetHook = debug and debug.sethook or nil
local nativeJson = json
local function jsonEncode(v)
    if v == nil then return nil end
    if nativeJson and nativeJson.encode then return nativeJson.encode(v) end
    return host("json_encode", "", v)
end
local function pureLuaJsonDecode(s)
    if type(s) ~= "string" then return nil end
    local len = #s
    local pos = 1
    local function skipWs()
        while pos <= len do
            local b = string.byte(s, pos)
            if b == 32 or b == 9 or b == 10 or b == 13 then pos = pos + 1 else break end
        end
    end
    local parseValue
    local function parseString()
        pos = pos + 1 -- skip opening quote
        local chunks = {}
        local start = pos
        while pos <= len do
            local b = string.byte(s, pos)
            if b == 34 then -- "
                if pos > start then chunks[#chunks + 1] = string.sub(s, start, pos - 1) end
                pos = pos + 1
                return table.concat(chunks)
            elseif b == 92 then -- \
                if pos > start then chunks[#chunks + 1] = string.sub(s, start, pos - 1) end
                pos = pos + 1
                local esc = string.sub(s, pos, pos)
                pos = pos + 1
                if esc == '"' or esc == '\\' or esc == '/' then chunks[#chunks + 1] = esc
                elseif esc == 'b' then chunks[#chunks + 1] = '\b'
                elseif esc == 'f' then chunks[#chunks + 1] = '\f'
                elseif esc == 'n' then chunks[#chunks + 1] = '\n'
                elseif esc == 'r' then chunks[#chunks + 1] = '\r'
                elseif esc == 't' then chunks[#chunks + 1] = '\t'
                elseif esc == 'u' then
                    local hex = string.sub(s, pos, pos + 3)
                    pos = pos + 4
                    local cp = tonumber(hex, 16)
                    if cp then
                        if cp >= 0xD800 and cp <= 0xDBFF and string.sub(s, pos, pos + 1) == '\\u' then
                            local lo = tonumber(string.sub(s, pos + 2, pos + 5), 16)
                            if lo and lo >= 0xDC00 and lo <= 0xDFFF then
                                pos = pos + 6
                                cp = 0x10000 + (cp - 0xD800) * 0x400 + (lo - 0xDC00)
                            end
                        end
                        chunks[#chunks + 1] = utf8 and utf8.char and utf8.char(cp) or '?'
                    end
                else
                    chunks[#chunks + 1] = esc
                end
                start = pos
            else
                pos = pos + 1
            end
        end
        return nil
    end
    local function parseNumber()
        local numStr = string.match(s, "^-?%d+%.?%d*[eE]?[+-]?%d*", pos)
        if not numStr or numStr == "" then return nil end
        pos = pos + #numStr
        return tonumber(numStr)
    end
    local function parseArray()
        pos = pos + 1 -- skip [
        local arr = {}
        skipWs()
        if string.byte(s, pos) == 93 then pos = pos + 1; return arr end
        while pos <= len do
            local val = parseValue()
            arr[#arr + 1] = val
            skipWs()
            local b = string.byte(s, pos)
            if b == 44 then pos = pos + 1 -- ,
            elseif b == 93 then pos = pos + 1; return arr -- ]
            else return arr end
        end
        return arr
    end
    local function parseObject()
        pos = pos + 1 -- skip {
        local obj = {}
        skipWs()
        if string.byte(s, pos) == 125 then pos = pos + 1; return obj end
        while pos <= len do
            skipWs()
            if string.byte(s, pos) ~= 34 then return obj end
            local k = parseString()
            skipWs()
            if string.byte(s, pos) == 58 then pos = pos + 1 end -- :
            local v = parseValue()
            if k ~= nil then obj[k] = v end
            skipWs()
            local b = string.byte(s, pos)
            if b == 44 then pos = pos + 1 -- ,
            elseif b == 125 then pos = pos + 1; return obj -- }
            else return obj end
        end
        return obj
    end
    parseValue = function()
        skipWs()
        local b = string.byte(s, pos)
        if not b then return nil end
        if b == 123 then return parseObject()
        elseif b == 91 then return parseArray()
        elseif b == 34 then return parseString()
        elseif b == 116 and string.sub(s, pos, pos + 3) == "true" then pos = pos + 4; return true
        elseif b == 102 and string.sub(s, pos, pos + 4) == "false" then pos = pos + 5; return false
        elseif b == 110 and string.sub(s, pos, pos + 3) == "null" then pos = pos + 4; return nil
        else return parseNumber() end
    end
    local ok, res = pcall(parseValue)
    if not ok then return nil end
    return res
end

local function jsonDecode(s)
    if s == nil or s == "" then return nil end
    if nativeJson and nativeJson.decode then return nativeJson.decode(s) end
    return pureLuaJsonDecode(s)
end

local function copy(t)
    local r = {}
    for k, v in pairs(t or {}) do r[k] = v end
    return r
end

local function sanitizeValue(v, depth, seen)
    depth = depth or 0
    if depth > 12 then return nil end
    local t = type(v)
    if t == "nil" or t == "boolean" or t == "string" then return v end
    if t == "number" then
        if v ~= v or v == math.huge or v == -math.huge then return nil end
        return v
    end
    if t ~= "table" then return nil end
    seen = seen or {}
    if seen[v] then return nil end
    seen[v] = true
    local out = {}
    for k, val in pairs(v) do
        local kt = type(k)
        if kt == "string" or kt == "number" then
            local sv = sanitizeValue(val, depth + 1, seen)
            if sv ~= nil then out[k] = sv end
        end
    end
    seen[v] = nil
    return out
end

local function normalizeModName(name)
    if type(name) ~= "string" then return "" end
    local s = name:match("^%s*(.-)%s*$") or ""
    s = s:gsub("^%./+", "")
    s = s:gsub("\\", "/"):gsub("%.lua$", ""):gsub("/", ".")
    return s
end

-- Runtime mode supplied strictly by the host.
local mode = host("mode", "") or "standalone"
local netSide = host("side", "") -- "server" | "client" | nil (standalone)
local isServer = (mode == "server" or mode == "standalone")
local isClient = (mode == "client" or mode == "standalone")
local isDedicated = (mode == "server")
local isStandalone = (mode == "standalone")
local localActorId = host("localActorId", "") or "player:local"

local instances, listeners, routes, updates, fixed = {}, {}, {}, {}, {}
local worldHooks = { ready = {}, unloading = {}, joined = {}, left = {}, tick = {} }
local worldScripts = {}
local running, depth, count = nil, 0, 0
local subscriptions, requests = {}, {}
local stdlibSources, moduleSources, moduleRestricted = {}, {}, {}
local loadedModules, loadingModules = {}, {}
local SAFE_RESTRICTED_LIBS = {
    ["lib.EventManager"] = true,
    ["lib.Predicates"] = true,
    ["lib.Common"] = true,
    ["lib.BaseClass"] = true,
}

local function report(i, where, err)
    local label = i and i.name or "world"
    local id = i and i.id or "__world__"
    host("log", id, label .. " · " .. where .. " · " .. tostring(err))
end

local function invoke(i, fn, label, ...)
    if not fn or (i and i.dead) then return end
    local prev = running
    running = i
    local ok, err = pcall(fn, ...)
    running = prev
    if not ok then report(i, label, err) end
end

local function invokeRet(i, fn, label, ...)
    if not fn or (i and i.dead) then return false, nil end
    local prev = running
    running = i
    local ok, res = pcall(fn, ...)
    running = prev
    if not ok then
        report(i, label, res)
        return false, nil
    end
    return true, res
end

-- Restrict messages in both directions. Never pass privileged tables or callbacks.
local function permitted(receiver, ...)
    if running and running.restricted and not receiver.restricted then return false end
    if receiver.restricted then
        if select("#", ...) > 16 then return false end
        for n = 1, select("#", ...) do
            local kind = type(select(n, ...))
            if kind ~= "boolean" and kind ~= "string" and kind ~= "number" then return false end
        end
    end
    return true
end

local function each(id, method, ...)
    for _, i in ipairs(instances[id] or {}) do
        if i.enabled and permitted(i, ...) then invoke(i, i.obj[method], method, i.obj, ...) end
    end
end

local function emit(id, signal, ...)
    if depth >= 24 then error("Signal recursion limit") end
    depth = depth + 1
    for _, c in ipairs(listeners[id] or {}) do
        if c.alive and c.owner.enabled and c.signal == signal and permitted(c.owner, ...) then
            invoke(c.owner, c.fn, signal, ...)
        end
    end
    for _, c in ipairs(routes[id] or {}) do
        if c.signal == signal then each(c.target, c.method, ...) end
    end
    depth = depth - 1
end

local declared = {}
local function ref(id, restricted)
    if not id then return end
    local e = { id = id }
    function e:GetId() return id end
    function e:GetName() return host("get", id, "name") or "" end
    function e:DeclareSignal(s)
        declared[id] = declared[id] or {}
        declared[id][s] = true
    end
    function e:HasSignal(s) return declared[id] and declared[id][s] or false end
    function e:Connect(signal, fn)
        assert(running and type(fn) == "function", "Connect requires an instance callback")
        if restricted then
            assert(type(signal) == "string" and running.connections < 32, "Signal limit")
            running.connections = running.connections + 1
        end
        local c = { owner = running, signal = signal, fn = fn, alive = true }
        listeners[id] = listeners[id] or {}
        table.insert(listeners[id], c)
        return function() c.alive = false; c.fn = nil end
    end
    function e:EmitSignal(signal, ...) emit(id, signal, ...) end
    if restricted then
        function e:Get(key)
            assert(key == "active", "Only active is readable")
            return host("get", id, "active")
        end
        function e:Set(key, value)
            assert(key == "active" and type(value) == "boolean", "Only active is writable")
            host("set", id, "active", value)
        end
        return e
    end
    function e:Parent() return ref(host("parent", id)) end
    function e:Child(name) return ref(host("child", id, name)) end
    function e:GetChildren()
        local ids = jsonDecode(host("children", id)) or {}
        local out = {}
        for _, cid in ipairs(ids) do out[#out + 1] = ref(cid) end
        return out
    end
    function e:Position() return host("position", id) end
    function e:SetPosition(x, y, z) host("move", id, x, y, z) end
    function e:GetYaw() return host("get_yaw", id) or 0 end
    function e:SetYaw(yaw) host("set_yaw", id, tonumber(yaw) or 0) end
    function e:GetPitch() return host("get_transform", id, "pitch") or 0 end
    function e:SetPitch(pitch) host("set_transform", id, "pitch", tonumber(pitch)) end
    function e:GetRoll() return host("get_transform", id, "roll") or 0 end
    function e:SetRoll(roll) host("set_transform", id, "roll", tonumber(roll)) end
    function e:GetScale() return host("get_transform", id, "scale") or 1 end
    function e:SetScale(scale) host("set_transform", id, "scale", tonumber(scale)) end
    function e:FacePoint(x, yOrZ, z)
        local px, py, pz
        if type(x) == "table" then
            px, py, pz = tonumber(x.x) or 0, tonumber(x.y) or 0, tonumber(x.z) or 0
        elseif z ~= nil then
            px, py, pz = tonumber(x) or 0, tonumber(yOrZ) or 0, tonumber(z) or 0
        else
            px, py, pz = tonumber(x) or 0, 0, tonumber(yOrZ) or 0
        end
        return host("face_point", id, px, py, pz)
    end
    function e:FaceEntity(other)
        local oid = type(other) == "table" and other.id or tostring(other or "")
        return host("face_entity", id, oid)
    end
    function e:GetFaction() return host("faction_get", id) end
    function e:SetFaction(faction) return host("faction_set", id, faction and tostring(faction) or nil) == true end
    function e:PlayAnimation(clip, opts)
        return host("anim_play", id, clip and tostring(clip) or "", opts and jsonEncode(sanitizeValue(opts)) or nil) == true
    end
    e.PlayClip = e.PlayAnimation
    e.PlayAnimationState = e.PlayAnimation
    function e:StopAnimation()
        return host("anim_stop", id) == true
    end
    function e:GetAnimationState()
        local raw = host("anim_state", id)
        return raw and jsonDecode(raw) or nil
    end
    function e:Get(key) return host("get", id, key) end
    function e:Set(key, value) host("set", id, key, value) end
    function e:Destroy() host("destroy", id) end
    function e:GetTags()
        local raw = host("tags_get", id)
        return jsonDecode(raw) or {}
    end
    function e:HasTag(tag) return host("tags_has", id, tostring(tag or "")) == true end
    function e:AddTag(tag) return host("tags_add", id, tostring(tag or "")) == true end
    function e:RemoveTag(tag) return host("tags_remove", id, tostring(tag or "")) == true end
    function e:GetAffordances()
        return jsonDecode(host("affordances_get", id)) or {}
    end
    function e:SetAffordances(tbl)
        host("affordances_set", id, jsonEncode(sanitizeValue(tbl or {})))
    end
    function e:GetInteractions()
        return jsonDecode(host("get_interactions", id)) or {}
    end
    function e:SetInteractions(list)
        return host("set_interactions", id, jsonEncode(sanitizeValue(list or {}))) == true
    end
    function e:GetNpcArchetype() return host("get_npc_archetype", id) end
    function e:SetNpcArchetype(archetypeId)
        return host("set_npc_archetype", id, archetypeId and tostring(archetypeId) or nil) == true
    end
    function e:EnableAi(spec)
        return host("ai_enable", id, spec and jsonEncode(sanitizeValue(spec)) or nil) == true
    end
    function e:DisableAi() return host("ai_disable", id) == true end
    function e:HasAi() return host("ai_has", id) == true end
    function e:GetTraits() return jsonDecode(host("ai_traits", id)) end
    function e:GetEmotion() return jsonDecode(host("ai_emotion", id)) end
    function e:GetSocialId() return host("ai_social_id", id) or id end
    function e:GetAiState() return jsonDecode(host("ai_state", id)) end
    function e:SetHpRatio(ratio) host("ai_set_hp", id, tonumber(ratio) or 1) end
    function e:EmitStimulus(kind, opts)
        return host("ai_emit_entity_stimulus", id, tostring(kind or ""), opts and jsonEncode(sanitizeValue(opts)) or nil) == true
    end
    function e:NavigateTo(x, y, z)
        return host("nav_move", id, tonumber(x) or 0, tonumber(y) or 0, tonumber(z) or 0) == true
    end
    function e:NavigateToEntity(target)
        local tid = type(target) == "table" and target.id or tostring(target or "")
        return host("nav_move_entity", id, tid) == true
    end
    function e:StopNavigation()
        return host("nav_stop", id) == true
    end
    function e:GetNavigationState()
        local st = jsonDecode(host("nav_state", id))
        if type(st) ~= "table" then return nil end
        local path = type(st.path) == "table" and st.path or {}
        local waypoint = tonumber(st.waypoint) or 0
        local remaining = #path - waypoint
        if remaining < 0 then remaining = 0 end
        return {
            entityId = st.entityId,
            status = st.status,
            intentKind = st.intentKind,
            destination = st.destination,
            targetEntityId = st.targetEntityId,
            profile = st.profileName,
            remainingWaypoints = remaining,
            waypoint = waypoint,
            stopDistance = st.stopDistance,
            failureReason = st.failureReason,
            replans = tonumber(st.replans) or 0,
            requests = tonumber(st.requests) or 0,
        }
    end
    return e
end

-- ==================== Networking ====================

local function buildNet(i, env)
    local id = i.id
    local isWorld = (id == "__world__")
    local net = { Side = netSide or mode }
    env.Net = net
    env.BOOL = "bool"; env.INT = "int"; env.FLOAT = "float"; env.STRING = "string"
    function net.IsServer() return isServer end
    function net.IsClient() return isClient end
    function net.IsDedicated() return isDedicated end
    function net.IsStandalone() return isStandalone end
    function net.GetLocalActorId() return localActorId end

    local function send(op, ...)
        assert(not i.dead, "Detached behaviour")
        if not netSide then return true end
        return host("net", id, op, i.slot or 0, ...)
    end

    if not isWorld and netSide then
        function net.Expose(layout)
            assert(not i.slot, "Already exposed")
            i.slot = layout.Slot or 0
            assert(send("expose", "", layout))
            i.values = {}
            if netSide == "server" then
                for name in pairs(layout.ServerProperties or {}) do
                    i.values[name] = send("saved", name)
                end
            end
        end
        function net.Get(name) return i.values and i.values[name] end
        if netSide == "server" then
            function net.Set(name, value)
                assert(send("set", name, value))
                i.values[name] = value
            end
        end
        i.proxy = setmetatable({}, {
            __index = function(_, method)
                return function(_, ...) return send("call", method, ...) end
            end,
        })
    else
        function net.Expose(layout)
            i.values = i.values or {}
            if i.obj and layout then
                for name in pairs(layout.ServerProperties or {}) do
                    i.values[name] = i.values[name]
                end
            end
        end
        function net.Get(name) return i.values and i.values[name] end
        if isServer then
            function net.Set(name, value)
                i.values = i.values or {}
                i.values[name] = value
                if i.obj and i.obj.OnProperty then
                    invoke(i, i.obj.OnProperty, "OnProperty", i.obj, name, value)
                end
            end
        end
    end

    if isServer then
        env.Access = {
            Can = function(actor, key) return host("can", id, actor, key) end,
            HasRole = function(actor, role) return host("role", id, actor, role) end,
        }
        function net.Player(account) return host("player", id, account) end
        function net.Teleport(account, x, z) host("teleport", id, account, x, z) end
        function net.Travel(account, key) host("travel", id, account, key) end
    end

    function net.Channel(name)
        local channel = {}
        function channel:On(event, fn)
            assert(type(fn) == "function")
            if netSide == "server" then
                host("net", id, "allow", 0, name, event)
            end
            local sub = { owner = i, name = name, event = event, fn = fn }
            subscriptions[sub] = true
            return function() subscriptions[sub] = nil end
        end
        function channel:Emit(event, data, target)
            if not netSide then return true end
            return send("emit", name, event, data, target)
        end
        if netSide == "client" then
            function channel:Request(event, data, callback)
                assert(type(callback) == "function")
                local n = send("request", name, event, data)
                requests[n] = { owner = i, fn = callback }
            end
        end
        return channel
    end
end

local function deliver(name, event, sender, data, request)
    local reply
    if request ~= 0 then
        local answered = false
        reply = function(value)
            assert(not answered and running and not running.dead and not running.restricted)
            answered = true
            host("net", running.id, "reply", 0, name, event, value, sender, request)
        end
    end
    for sub in pairs(subscriptions) do
        if sub.owner.enabled and name == sub.name and event == sub.event then
            invoke(sub.owner, sub.fn, event, sender, data, reply)
        end
    end
end

local function response(n, value, err)
    local r = requests[n]; requests[n] = nil
    if r and r.owner.enabled then invoke(r.owner, r.fn, "response", value, err) end
end

local function rpc(id, slot, name, sender, ...)
    for _, i in ipairs(instances[id] or {}) do
        if i.slot == slot and i.enabled then invoke(i, i.obj[name], name, i.obj, sender, ...) end
    end
end

local function property(id, slot, name, sender, value)
    for _, i in ipairs(instances[id] or {}) do
        if i.slot == slot then
            i.values[name] = value
            if i.enabled then invoke(i, i.obj.OnProperty, "OnProperty", i.obj, name, value) end
        end
    end
end

local guiOwners = {}
local guiOwnerSeq = 0

local function cleanup(i)
    for sub in pairs(subscriptions) do if sub.owner == i then subscriptions[sub] = nil end end
    for n, r in pairs(requests) do if r.owner == i then requests[n] = nil end end
    if i.guiKey then
        host("gui_close_all", i.id, i.guiKey)
        guiOwners[i.guiKey] = nil
    end
end

-- ==================== Engine Primitives (PlayerData, GameKeys, Conditions, AI) ====================

local pdListeners = {}
local nextPdSub = 1
local function makePlayerDataApi(defaultScope)
    local api = {}
    local function resolveScope(s)
        if s == "world" or s == "realm" then return s end
        return defaultScope or "realm"
    end
    function api.NormalizeActorId(actorId)
        return host("pd_normalize", "", tostring(actorId or ""))
    end
    function api.Get(actorId, section, scope)
        local raw = host("pd_get", "", tostring(actorId or ""), section, resolveScope(scope))
        return jsonDecode(raw)
    end
    function api.Set(actorId, section, value, scope)
        return host("pd_set", "", tostring(actorId or ""), tostring(section or ""), jsonEncode(sanitizeValue(value)), resolveScope(scope)) == true
    end
    function api.Patch(actorId, section, patchTbl, scope)
        local raw = host("pd_patch", "", tostring(actorId or ""), tostring(section or ""), jsonEncode(sanitizeValue(patchTbl or {})), resolveScope(scope))
        return jsonDecode(raw) or {}
    end
    function api.Delete(actorId, section, scope)
        return host("pd_delete", "", tostring(actorId or ""), section, resolveScope(scope)) == true
    end
    function api.Has(actorId, section, scope)
        return host("pd_has", "", tostring(actorId or ""), section, resolveScope(scope)) == true
    end
    function api.ListActors(scope)
        return jsonDecode(host("pd_list_actors", "", resolveScope(scope))) or {}
    end
    function api.ListSections(actorId, scope)
        return jsonDecode(host("pd_list_sections", "", tostring(actorId or ""), resolveScope(scope))) or {}
    end
    function api.Transfer(fromActor, toActor, section, resource, amount, scope)
        return host("pd_transfer", "", tostring(fromActor or ""), tostring(toActor or ""), tostring(section or ""), tostring(resource or ""), tonumber(amount) or 0, resolveScope(scope)) == true
    end
    function api.OnChanged(fn, scope)
        assert(type(fn) == "function", "OnChanged expects a function")
        local id = nextPdSub; nextPdSub = nextPdSub + 1
        pdListeners[id] = { fn = fn, scope = scope or defaultScope, owner = running }
        return function() pdListeners[id] = nil end
    end
    return api
end

local PlayerData = makePlayerDataApi("realm")
PlayerData.Realm = makePlayerDataApi("realm")
PlayerData.World = makePlayerDataApi("world")

local keyListeners = { changed = {}, burned = {}, consumed = {} }
local nextKeySub = 1
local GameKeyMT = {}
GameKeyMT.__index = GameKeyMT
local function wrapKey(name)
    if not name or name == "" then return nil end
    return setmetatable({ _name = name }, GameKeyMT)
end
local function keySnap(self)
    return jsonDecode(host("gk_get", "", self._name))
end
function GameKeyMT:GetId() local s = keySnap(self); return s and s.id or "" end
function GameKeyMT:GetName() local s = keySnap(self); return s and s.name or self._name end
function GameKeyMT:GetDescription() local s = keySnap(self); return s and s.description or "" end
function GameKeyMT:GetState() local s = keySnap(self); return s and s.state or "consumed" end
function GameKeyMT:IsNormal() return self:GetState() == "normal" end
function GameKeyMT:IsBurned() return self:GetState() == "burned" end
function GameKeyMT:IsConsumed() return self:GetState() == "consumed" end
function GameKeyMT:IsReserved() local s = keySnap(self); return s and s.reserved == true or false end
function GameKeyMT:GetValue()
    local s = keySnap(self)
    if not s or s.state == "consumed" then return nil end
    return s.value
end
function GameKeyMT:SetValue(v)
    local res = jsonDecode(host("gk_set", "", self._name, jsonEncode(sanitizeValue(v))))
    if res and res.ok then return true end
    return false, res and res.error or "SetValue failed"
end
local function runKeyTransition(self, op, cb)
    local s = keySnap(self)
    if not s then return false, "Unknown GameKey" end
    if s.reserved then return false, "Key is reserved" end
    if s.state ~= "normal" then return false, "Key is " .. tostring(s.state) end
    local res
    if type(cb) == "function" then
        local ok, r = pcall(cb, s.value)
        if not ok then return false, tostring(r) end
        res = jsonDecode(host(op, "", self._name))
        if not res or not res.ok then return false, res and res.error or "Transition failed" end
        return true, r
    end
    res = jsonDecode(host(op, "", self._name))
    if not res or not res.ok then return false, res and res.error or "Transition failed" end
    return true, (op == "gk_consume" and res.payload or res.result)
end
function GameKeyMT:Burn(cb) return runKeyTransition(self, "gk_burn", cb) end
function GameKeyMT:Consume(cb) return runKeyTransition(self, "gk_consume", cb) end
local function addKeySub(bucket, name, fn)
    assert(type(fn) == "function")
    local k = name:lower()
    local id = nextKeySub; nextKeySub = nextKeySub + 1
    keyListeners[bucket][k] = keyListeners[bucket][k] or {}
    keyListeners[bucket][k][id] = { fn = fn, owner = running }
    return function()
        if keyListeners[bucket][k] then keyListeners[bucket][k][id] = nil end
    end
end
function GameKeyMT:OnChanged(fn) return addKeySub("changed", self._name, fn) end
function GameKeyMT:OnBurned(fn) return addKeySub("burned", self._name, fn) end
function GameKeyMT:OnConsumed(fn) return addKeySub("consumed", self._name, fn) end

local GameKeys = {
    Create = function(name, initialValue, opts)
        local desc = type(opts) == "string" and opts or (type(opts) == "table" and opts.description or "")
        local s = jsonDecode(host("gk_create", "", tostring(name or ""), jsonEncode(sanitizeValue(initialValue)), desc))
        return s and wrapKey(s.name) or nil
    end,
    Get = function(name)
        local s = jsonDecode(host("gk_get", "", tostring(name or "")))
        return s and wrapKey(s.name) or nil
    end,
    GetById = function(id)
        local s = jsonDecode(host("gk_get_id", "", tostring(id or "")))
        return s and wrapKey(s.name) or nil
    end,
    Has = function(name) return host("gk_has", "", tostring(name or "")) == true end,
    List = function() return jsonDecode(host("gk_list", "")) or {} end,
}

-- Pure-Lua Conditions observer backed by Simulation ticks so predicates stay inside Lua with zero bridge overhead.
local conditionObservers = {}
local function makeConditionObserver(intervalMs)
    local obs = {
        IntervalMs = math.max(1, tonumber(intervalMs) or 250),
        _entries = {},
        _order = {},
        _handlers = {},
        _nextId = 1,
        _acc = 0,
        _disposed = false,
    }
    local function emitCond(ev)
        local list = obs._handlers[ev]
        if not list then return end
        local snap = {}
        for _, h in ipairs(list) do snap[#snap + 1] = h end
        for _, h in ipairs(snap) do
            if h.once then
                for idx = #list, 1, -1 do if list[idx] == h then table.remove(list, idx); break end end
            end
            invoke(h.owner, h.fn, "condition:" .. ev)
        end
    end
    function obs:Observe(name, predicate)
        assert(type(name) == "string" and name ~= "" and type(predicate) == "function")
        if not self._entries[name] then self._order[#self._order + 1] = name end
        self._entries[name] = { fn = predicate, has = false, last = false, changed = false }
    end
    local function addH(ev, fn, once)
        assert(type(ev) == "string" and type(fn) == "function")
        local h = { id = obs._nextId, fn = fn, once = once, owner = running }
        obs._nextId = obs._nextId + 1
        obs._handlers[ev] = obs._handlers[ev] or {}
        table.insert(obs._handlers[ev], h)
        return function()
            local list = obs._handlers[ev]
            if not list then return end
            for idx = #list, 1, -1 do if list[idx] == h then table.remove(list, idx); break end end
        end
    end
    function obs:On(ev, fn) return addH(ev, fn, false) end
    function obs:Once(ev, fn) return addH(ev, fn, true) end
    function obs:Remove(name)
        self._entries[name] = nil
        for i = #self._order, 1, -1 do if self._order[i] == name then table.remove(self._order, i) end end
    end
    function obs:Is(name) local e = self._entries[name]; return e and e.last or false end
    function obs:Has(name) return self._entries[name] ~= nil end
    function obs:Changed(name) local e = self._entries[name]; return e and e.changed or false end
    function obs:Reset(name)
        local e = self._entries[name]
        if e then e.has = false; e.last = false; e.changed = false end
    end
    function obs:HandlerCount(ev) return self._handlers[ev] and #self._handlers[ev] or 0 end
    function obs:Snapshot()
        local out = {}
        for k, e in pairs(self._entries) do out[k] = e.last end
        return out
    end
    function obs:Clear() self._entries = {}; self._order = {}; self._handlers = {}; self._acc = 0 end
    function obs:Count() return #self._order end
    function obs:EvaluateNow(name)
        local e = self._entries[name]
        if not e then return false end
        local ok, res = pcall(e.fn)
        if not ok then e.changed = false; return e.last end
        local nextVal = not not res
        if not e.has then
            e.has = true; e.last = nextVal; e.changed = false
            if nextVal then emitCond(name .. ":Enter") end
            return nextVal
        end
        local prev = e.last
        e.changed = (prev ~= nextVal)
        e.last = nextVal
        if not prev and nextVal then emitCond(name .. ":Enter")
        elseif prev and not nextVal then emitCond(name .. ":Exit") end
        if nextVal then emitCond(name) end
        return nextVal
    end
    function obs:Advance(dtSec)
        if self._disposed or #self._order == 0 or dtSec <= 0 then return end
        self._acc = self._acc + dtSec * 1000
        if self._acc < self.IntervalMs then return end
        self._acc = self._acc % self.IntervalMs
        local snap = {}
        for i = 1, #self._order do snap[i] = self._order[i] end
        for _, name in ipairs(snap) do
            if self._entries[name] then self:EvaluateNow(name) end
        end
    end
    function obs:Dispose()
        self._disposed = true
        self:Clear()
        conditionObservers[self] = nil
    end
    conditionObservers[obs] = true
    return obs
end

local defaultObs = makeConditionObserver(250)
local Conditions = {
    Observe = function(n, p) defaultObs:Observe(n, p) end,
    On = function(e, f) return defaultObs:On(e, f) end,
    Once = function(e, f) return defaultObs:Once(e, f) end,
    Remove = function(n) defaultObs:Remove(n) end,
    Is = function(n) return defaultObs:Is(n) end,
    Has = function(n) return defaultObs:Has(n) end,
    Changed = function(n) return defaultObs:Changed(n) end,
    Reset = function(n) defaultObs:Reset(n) end,
    EvaluateNow = function(n) return defaultObs:EvaluateNow(n) end,
    HandlerCount = function(e) return defaultObs:HandlerCount(e) end,
    Snapshot = function() return defaultObs:Snapshot() end,
    Clear = function() defaultObs:Clear() end,
    Count = function() return defaultObs:Count() end,
    SetInterval = function(ms) defaultObs.IntervalMs = math.max(1, tonumber(ms) or 250) end,
    GetInterval = function() return defaultObs.IntervalMs end,
    Create = makeConditionObserver,
}

local speakListeners = {}
local nextSpeakSub = 1
local AI = {
    EmitStimulus = function(kind, opts)
        return host("ai_emit_stimulus", "", tostring(kind or ""), opts and jsonEncode(sanitizeValue(opts)) or nil) == true
    end,
    RegisterSituation = function(def)
        assert(type(def) == "table" and type(def.id) == "string")
        host("ai_register_situation", "", jsonEncode(sanitizeValue(def)))
    end,
    RegisterDialoguePool = function(def)
        assert(type(def) == "table" and type(def.id) == "string")
        host("ai_register_dialogue", "", jsonEncode(sanitizeValue(def)))
    end,
    GetSituations = function() return jsonDecode(host("ai_get_situations", "")) or {} end,
    GetDialoguePools = function() return jsonDecode(host("ai_get_dialogues", "")) or {} end,
    ClearDefinitions = function() host("ai_clear_defs", "") end,
    OnDialogueSpoken = function(fn)
        assert(type(fn) == "function")
        local id = nextSpeakSub; nextSpeakSub = nextSpeakSub + 1
        speakListeners[id] = { fn = fn, owner = running }
        return function() speakListeners[id] = nil end
    end,
}

-- ==================== Hard-Isolated Sandbox (Programmable Blocks / User Scripts) ====================

local sandboxes = {}
local nextSandboxId = 1
local BUDGET_TOKEN = {}

local function makeSandboxEnv(sb)
    local safeMath = copy(math); safeMath.randomseed = nil
    local safeString = copy(string); safeString.dump = nil
    local function safePcall(fn, ...)
        if sb.budgetTripped then error(BUDGET_TOKEN, 0) end
        local packed = table.pack(pcall(fn, ...))
        if not packed[1] and (packed[2] == BUDGET_TOKEN or sb.budgetTripped) then
            error(BUDGET_TOKEN, 0)
        end
        return table.unpack(packed, 1, packed.n)
    end
    local function safeXpcall(fn, msgh, ...)
        if sb.budgetTripped then error(BUDGET_TOKEN, 0) end
        local function guardedHandler(err)
            if err == BUDGET_TOKEN or sb.budgetTripped then return BUDGET_TOKEN end
            if type(msgh) == "function" then return msgh(err) end
            return err
        end
        local packed = table.pack(xpcall(fn, guardedHandler, ...))
        if not packed[1] and (packed[2] == BUDGET_TOKEN or sb.budgetTripped) then
            error(BUDGET_TOKEN, 0)
        end
        return table.unpack(packed, 1, packed.n)
    end
    local env = {
        assert = assert, error = error, ipairs = ipairs, pairs = pairs, next = next,
        select = select, tostring = tostring, tonumber = tonumber, type = type,
        pcall = safePcall, xpcall = safeXpcall,
        math = safeMath, table = copy(table), string = safeString, utf8 = copy(utf8),
    }
    env.print = function(...)
        local parts = {}
        for idx = 1, select("#", ...) do parts[idx] = tostring(select(idx, ...)) end
        local line = table.concat(parts, " ")
        if #line > 256 then line = line:sub(1, 256) end
        sb.logs[#sb.logs + 1] = line
        while #sb.logs > sb.maxLogLines do table.remove(sb.logs, 1) end
    end
    env.clock = function() return Clock.now() - sb.createdAt end
    env.memory = {
        get = function(k) return sanitizeValue(sb.memory[tostring(k)]) end,
        set = function(k, v)
            local key = tostring(k)
            if v == nil then sb.memory[key] = nil; return true end
            local countKeys = 0
            for _ in pairs(sb.memory) do countKeys = countKeys + 1 end
            if sb.memory[key] == nil and countKeys >= sb.maxMemoryEntries then
                return false, "Memory entry limit reached"
            end
            local clean = sanitizeValue(v)
            local enc = jsonEncode(clean) or ""
            if #enc > sb.maxMemoryValueBytes then return false, "Memory value exceeds byte cap" end
            sb.memory[key] = clean
            return true
        end,
        delete = function(k)
            local key = tostring(k)
            local had = sb.memory[key] ~= nil
            sb.memory[key] = nil
            return had
        end,
        clear = function() sb.memory = {} end,
        count = function()
            local c = 0; for _ in pairs(sb.memory) do c = c + 1 end; return c
        end,
        keys = function()
            local out = {}; for k in pairs(sb.memory) do out[#out + 1] = k end; table.sort(out); return out
        end,
    }
    for capName, capVal in pairs(sb.capabilities) do
        env[capName] = capVal
    end
    env._G = env
    return env
end

local function wrapCapability(val)
    local t = type(val)
    if t == "function" then
        return function(...)
            local cleanArgs = {}
            local n = select("#", ...)
            for idx = 1, n do cleanArgs[idx] = sanitizeValue(select(idx, ...)) end
            local ok, a, b, c = pcall(val, table.unpack(cleanArgs, 1, n))
            if not ok then error(tostring(a), 0) end
            return sanitizeValue(a), sanitizeValue(b), sanitizeValue(c)
        end
    elseif t == "table" then
        local out = {}
        for k, v in pairs(val) do
            if type(k) == "string" then out[k] = wrapCapability(v) end
        end
        return out
    else
        return sanitizeValue(val)
    end
end

local SandboxMT = {}
SandboxMT.__index = SandboxMT

function SandboxMT:IsValid() return not self.disposed end
function SandboxMT:GetId() return self.id end
function SandboxMT:GetStatus() return self.status end
function SandboxMT:GetLastError() return self.lastError end
function SandboxMT:GetSource() return self.source end
function SandboxMT:GetLogs() local out = {}; for i, v in ipairs(self.logs) do out[i] = v end; return out end
function SandboxMT:ClearLogs() self.logs = {} end
function SandboxMT:GetMemoryKeys()
    local out = {}; for k in pairs(self.memory) do out[#out + 1] = k end; table.sort(out); return out
end
function SandboxMT:GetMemoryValue(k) return sanitizeValue(self.memory[tostring(k)]) end
function SandboxMT:ClearMemory() self.memory = {} end

function SandboxMT:SetCapability(name, value)
    assert(not self.disposed and type(name) == "string" and name ~= "")
    assert(name ~= "memory" and name ~= "print" and name ~= "clock" and name ~= "_G", "Reserved sandbox global")
    local wrapped = wrapCapability(value)
    self.capabilities[name] = wrapped
    if self.env then self.env[name] = wrapped end
end

function SandboxMT:AttachEntitySignals(entityOrId)
    assert(not self.disposed)
    local eid = type(entityOrId) == "table" and entityOrId.id or tostring(entityOrId)
    self:SetCapability("signals", {
        emit = function(sig, ...)
            local clean = {}
            local n = select("#", ...)
            for idx = 1, n do clean[idx] = sanitizeValue(select(idx, ...)) end
            emit(eid, tostring(sig), table.unpack(clean, 1, n))
            return true
        end,
        getActive = function() return host("get", eid, "active") end,
        setActive = function(v)
            if type(v) == "boolean" then host("set", eid, "active", v); return true end
            return false
        end,
    })
    return true
end

local function runBudgeted(sb, fn, ...)
    local args = table.pack(...)
    local total = 0
    local slice = math.max(50, sb.instructionsPerSlice)
    local maxTotal = sb.maxInstructions
    sb.budgetTripped = false
    local co = coroutine.create(function() return fn(table.unpack(args, 1, args.n)) end)
    if debugSetHook then
        debugSetHook(co, function()
            total = total + slice
            if maxTotal > 0 and total >= maxTotal then
                sb.budgetTripped = true
                error(BUDGET_TOKEN, 0)
            end
            if sb.cooperative then
                coroutine.yield("__INK_SANDBOX_YIELD__")
            end
        end, "", slice)
    end
    sb.co = co
    sb.totalInstructions = total
    sb.status = "running"
    local ok, res = coroutine.resume(co)
    if not ok then
        sb.co = nil
        sb.status = "error"
        sb.lastError = (res == BUDGET_TOKEN or sb.budgetTripped) and "Instruction budget exceeded" or tostring(res)
        return false, sb.lastError, sb.status
    end
    if coroutine.status(co) == "suspended" then
        sb.status = "yielded"
        return true, nil, "yielded"
    end
    sb.co = nil
    sb.status = "idle"
    sb.lastError = nil
    return true, nil, "idle"
end

function SandboxMT:Load(source, chunkName)
    assert(not self.disposed and type(source) == "string")
    self.source = source
    self.env = makeSandboxEnv(self)
    local chunk, err = load(source, "@" .. (chunkName or self.id), "t", self.env)
    if not chunk then
        self.status = "error"
        self.lastError = tostring(err)
        return false, self.lastError, "error"
    end
    return runBudgeted(self, chunk)
end

function SandboxMT:Call(fnName, ...)
    assert(not self.disposed and self.env)
    local fn = self.env[fnName]
    if type(fn) ~= "function" then
        return false, "Missing function: " .. tostring(fnName), self.status
    end
    if self.cooperative and self.status == "yielded" then
        if #self.queue < 64 then
            local a = table.pack(...)
            for idx = 1, a.n do a[idx] = sanitizeValue(a[idx]) end
            self.queue[#self.queue + 1] = { fnName = fnName, args = a }
        end
        return true, nil, "yielded"
    end
    local clean = table.pack(...)
    for idx = 1, clean.n do clean[idx] = sanitizeValue(clean[idx]) end
    return runBudgeted(self, fn, table.unpack(clean, 1, clean.n))
end

function SandboxMT:Step()
    if self.disposed then return false, "Disposed", "halted" end
    if self.co and coroutine.status(self.co) == "suspended" then
        local ok, res = coroutine.resume(self.co)
        if not ok then
            self.co = nil; self.status = "error"
            self.lastError = (res == BUDGET_TOKEN or self.budgetTripped) and "Instruction budget exceeded" or tostring(res)
            return false, self.lastError, "error"
        end
        if coroutine.status(self.co) == "suspended" then
            self.status = "yielded"
            return true, nil, "yielded"
        end
        self.co = nil; self.status = "idle"
        return true, nil, "idle"
    end
    if #self.queue > 0 then
        local nextCall = table.remove(self.queue, 1)
        return self:Call(nextCall.fnName, table.unpack(nextCall.args, 1, nextCall.args.n))
    end
    return false, nil, self.status
end

function SandboxMT:Stop()
    self.co = nil
    self.queue = {}
    self.status = "halted"
end

function SandboxMT:Reset()
    self:Stop()
    self.memory = {}
    self.logs = {}
    self.lastError = nil
    self.createdAt = Clock.now()
    self.env = makeSandboxEnv(self)
    self.status = "idle"
end

function SandboxMT:Destroy()
    if self.disposed then return false end
    self.disposed = true
    self.co = nil
    self.queue = {}
    self.env = nil
    sandboxes[self.id] = nil
    return true
end

local Sandbox = {
    Create = function(opts)
        opts = opts or {}
        local id = opts.id or ("sb_" .. nextSandboxId)
        nextSandboxId = nextSandboxId + 1
        if sandboxes[id] then sandboxes[id]:Destroy() end
        local sb = setmetatable({
            id = id,
            ownerEntityId = opts.ownerEntityId,
            instructionsPerSlice = tonumber(opts.instructionsPerSlice) or 5000,
            maxInstructions = tonumber(opts.maxInstructions) or 50000,
            maxMemoryEntries = tonumber(opts.maxMemoryEntries) or 128,
            maxMemoryValueBytes = tonumber(opts.maxMemoryValueBytes) or 4096,
            maxLogLines = tonumber(opts.maxLogLines) or 200,
            cooperative = opts.cooperative == true,
            createdAt = Clock.now(),
            memory = {},
            logs = {},
            capabilities = {},
            queue = {},
            source = "",
            status = "idle",
            lastError = nil,
            budgetTripped = false,
            disposed = false,
            env = nil,
            co = nil,
        }, SandboxMT)
        sb.env = makeSandboxEnv(sb)
        sandboxes[id] = sb
        return sb
    end,
    Get = function(id) return sandboxes[id] end,
    Destroy = function(id) local sb = sandboxes[id]; return sb and sb:Destroy() or false end,
    Count = function()
        local c = 0; for _ in pairs(sandboxes) do c = c + 1 end; return c
    end,
    TickAll = function()
        local stepped = 0
        for _, sb in pairs(sandboxes) do
            if sb.cooperative and (sb.status == "yielded" or #sb.queue > 0) then
                sb:Step()
                stepped = stepped + 1
            end
        end
        return stepped
    end,
}

-- ==================== Tasks facade over Clock ====================

local function makeTasks(ownerTimers)
    local function add(kind, fn, ms)
        if type(fn) ~= "function" then return 0 end
        local sec = math.max(0.001, (tonumber(ms) or 1) / 1000)
        local tok
        if kind == "timeout" then
            tok = Clock.after(sec, function()
                if ownerTimers then ownerTimers[tok] = nil end
                invoke(running, fn, "Tasks.SetTimeout")
            end)
        elseif kind == "interval" then
            tok = Clock.every(sec, function()
                invoke(running, fn, "Tasks.SetInterval")
            end)
        else
            tok = Clock.onTick(function(dt)
                invoke(running, fn, "Tasks.OnTick", dt)
            end)
        end
        if ownerTimers then ownerTimers[tok] = true end
        return tok
    end
    local function cancel(id)
        if not id or id == 0 then return false end
        if ownerTimers and not ownerTimers[id] then return false end
        if ownerTimers then ownerTimers[id] = nil end
        return Clock.cancel(id)
    end
    return {
        SetTimeout = function(fn, ms) return add("timeout", fn, ms) end,
        SetInterval = function(fn, ms) return add("interval", fn, ms) end,
        OnTick = function(fn) return add("tick", fn) end,
        Cancel = cancel,
        set_timeout = function(fn, ms) return add("timeout", fn, ms) end,
        set_interval = function(fn, ms) return add("interval", fn, ms) end,
        on_frame = function(fn) return add("tick", fn) end,
        cancel = cancel,
    }
end

-- ==================== World Environment Builder ====================

local function addWorldHook(bucket, fn)
    assert(type(fn) == "function")
    local entry = { fn = fn, owner = running }
    table.insert(worldHooks[bucket], entry)
    return function()
        for idx = #worldHooks[bucket], 1, -1 do
            if worldHooks[bucket][idx] == entry then table.remove(worldHooks[bucket], idx); break end
        end
    end
end

local function makeWorldApi(id, name, restricted)
    local function log(...)
        local args = {}
        for n = 1, select("#", ...) do args[n] = tostring(select(n, ...)) end
        host("log", id, name .. " · " .. table.concat(args, " "))
    end
    if restricted then return { Log = log }, log end
    local world = {
        Find = function(key) return ref(host("find", id, key)) end,
        Create = function(label, x, y, z) return ref(host("create", id, label, x, y, z)) end,
        Nearby = function(x, z, r) return host("near", id, x, z, r) end,
        FindReachableNear = function(x, z, radius)
            local raw = host("nav_sample", id, tonumber(x) or 0, tonumber(z) or 0, tonumber(radius) or 0)
            if type(raw) ~= "table" then return nil end
            local px, py, pz
            if raw[1] ~= nil then
                px, py, pz = tonumber(raw[1]), tonumber(raw[2]), tonumber(raw[3])
            else
                px, py, pz = tonumber(raw.x), tonumber(raw.y), tonumber(raw.z)
            end
            if px == nil or py == nil or pz == nil then return nil end
            return px, py, pz
        end,
        Support = function(x,y,z) return host("support", id, x,y,z) end,
        Terrain = function(x, z) return host("terrain", id, x, z) end,
        Resource = function(key) return host("resource", id, key) end,
        Zone = function() return host("zone", id) end,
        Transition = function(key) host("transition", id, key) end,
        GetAllEntities = function()
            local ids = jsonDecode(host("entities_all", id)) or {}
            local out = {}
            for _, eid in ipairs(ids) do out[#out + 1] = ref(eid) end
            return out
        end,
        GetEntity = function(eid)
            if not eid then return nil end
            local found = host("find", id, tostring(eid))
            return found and ref(found) or nil
        end,
        GetPlayers = function()
            return jsonDecode(host("players_all", id)) or {}
        end,
        OnReady = function(fn) return addWorldHook("ready", fn) end,
        OnUnloading = function(fn) return addWorldHook("unloading", fn) end,
        OnPlayerJoined = function(fn) return addWorldHook("joined", fn) end,
        OnPlayerLeft = function(fn) return addWorldHook("left", fn) end,
        OnTick = function(fn) return addWorldHook("tick", fn) end,
        Query = function(opts)
            local raw = host("world_query", id, jsonEncode(sanitizeValue(opts or {})))
            local rows = jsonDecode(raw) or {}
            for _, row in ipairs(rows) do
                if row.id and row.kind == "entity" then row.entity = ref(row.id) end
            end
            return rows
        end,
        Los = function(from, to, clearance)
            local fx, fy, fz = from and from.x or 0, from and from.y or 0, from and from.z or 0
            local tx, ty, tz = to and to.x or 0, to and to.y or 0, to and to.z or 0
            return host("world_los", id, fx, fy, fz, tx, ty, tz, clearance) == true
        end,
        GetActorPosition = function(actorId)
            return jsonDecode(host("actor_pos", id, tostring(actorId or "")))
        end,
        GetActorFacing = function(actorId)
            return host("actor_facing", id, tostring(actorId or ""))
        end,
        Project = function(x, y, z)
            if type(x) == "table" then x, y, z = x.x, x.y, x.z end
            return jsonDecode(host("world_project", id, tonumber(x) or 0, tonumber(y) or 0, tonumber(z) or 0))
        end,
        SpawnPrefab = function(prefabId, optsOrX, y, z, yaw)
            local opts
            if type(optsOrX) == "table" then
                opts = sanitizeValue(optsOrX)
            else
                opts = {
                    x = tonumber(optsOrX) or 0,
                    y = tonumber(y) or 0,
                    z = tonumber(z) or 0,
                    yaw = tonumber(yaw) or 0,
                }
            end
            local spawnedId = host("spawn_prefab", id, tostring(prefabId or ""), jsonEncode(opts))
            return spawnedId and ref(spawnedId) or nil
        end,
        TouchEntity = function(entityOrId)
            local eid = type(entityOrId) == "table" and entityOrId.id or tostring(entityOrId or "")
            return host("touch_entity", id, eid) == true
        end,
        GetEntityOwner = function(entityOrId)
            local eid = type(entityOrId) == "table" and entityOrId.id or tostring(entityOrId or "")
            return host("entity_owner", id, eid)
        end,
        CountOwned = function(actorId, prefabId)
            return host("count_owned", id, tostring(actorId or ""), prefabId and tostring(prefabId) or "") or 0
        end,
        GetDialogue = function(convId)
            return jsonDecode(host("dialogue_def", id, tostring(convId or "")))
        end,
        GetNarrativeEntries = function()
            return jsonDecode(host("narrative_defs", id)) or {}
        end,
        GetEncounter = function(encId)
            return jsonDecode(host("encounter_def", id, tostring(encId or "")))
        end,
        GetDefaultSpawn = function()
            return jsonDecode(host("default_spawn", id))
        end,
        GetRespawnPoint = function(actorId)
            return jsonDecode(host("respawn_point", id, tostring(actorId or "")))
        end,
        _NotifyVitals = function(entityId, actorId, poolId, current, max, kind, sourceId, amount, isHealth)
            host("actor_vitals", tostring(entityId or ""), tostring(actorId or ""), tostring(poolId or ""), tonumber(current) or 0, tonumber(max) or 0, tostring(kind or "set"), tostring(sourceId or ""), tonumber(amount) or 0, isHealth and 1 or 0)
        end,
        _EmitDialogue = function(actorId, view)
            host("dialogue_emit", id, tostring(actorId or ""), jsonEncode(sanitizeValue(view)))
        end,
        _EmitJournal = function(actorId, view)
            host("journal_emit", id, tostring(actorId or ""), jsonEncode(sanitizeValue(view)))
        end,
        Log = log,
    }
    world.Spawn = world.SpawnPrefab
    return world, log
end

local chatCommands = {}
local Chat = {
    RegisterCommand = function(name, fn, opts)
        assert(type(name) == "string" and name ~= "" and type(fn) == "function", "Invalid chat command")
        opts = opts or {}
        local key = name:lower():gsub("^/+", "")
        chatCommands[key] = {
            name = key,
            fn = fn,
            description = opts.description,
            usage = opts.usage,
            permission = opts.permission,
        }
        return true
    end,
    UnregisterCommand = function(name)
        local key = tostring(name or ""):lower():gsub("^/+", "")
        chatCommands[key] = nil
    end,
    ListCommands = function(actorId)
        local out = {}
        for _, cmd in pairs(chatCommands) do
            if not cmd.permission or not actorId or host("can", "", tostring(actorId), cmd.permission) then
                out[#out + 1] = { name = cmd.name, description = cmd.description, usage = cmd.usage }
            end
        end
        table.sort(out, function(a, b) return a.name < b.name end)
        return out
    end,
    Send = function(actorId, text, channel, sender)
        return host("chat_send", "", tostring(actorId or ""), tostring(text or ""), tostring(channel or "system"), sender and tostring(sender) or "") == true
    end,
    Broadcast = function(text, channel, sender)
        return host("chat_send", "", "", tostring(text or ""), tostring(channel or "system"), sender and tostring(sender) or "") == true
    end,
}

local adminCommands = {}
local Admin = {
    RegisterCommand = function(name, fn, opts)
        assert(type(name) == "string" and name ~= "" and type(fn) == "function", "Invalid admin command")
        opts = opts or {}
        local key = name:lower():gsub("^/+", "")
        adminCommands[key] = {
            name = key,
            fn = fn,
            description = opts.description,
            usage = opts.usage,
            permission = opts.permission,
        }
        return true
    end,
    UnregisterCommand = function(name)
        local key = tostring(name or ""):lower():gsub("^/+", "")
        adminCommands[key] = nil
    end,
    ListCommands = function(actorId)
        local out = {}
        for _, cmd in pairs(adminCommands) do
            if not cmd.permission or not actorId or host("can", "", tostring(actorId), cmd.permission) then
                out[#out + 1] = { name = cmd.name, description = cmd.description, usage = cmd.usage, permission = cmd.permission }
            end
        end
        table.sort(out, function(a, b) return a.name < b.name end)
        return out
    end,
}

local Factions = {
    Set = function(entityOrId, faction)
        local eid = type(entityOrId) == "table" and entityOrId.id or tostring(entityOrId or "")
        return host("faction_set", eid, faction and tostring(faction) or nil) == true
    end,
    Get = function(entityOrId)
        local eid = type(entityOrId) == "table" and entityOrId.id or tostring(entityOrId or "")
        return host("faction_get", eid)
    end,
    SetHostile = function(a, b, hostile)
        return host("faction_set_hostile", "", tostring(a or ""), tostring(b or ""), hostile ~= false) == true
    end,
    IsHostile = function(a, b)
        return host("faction_is_hostile", "", tostring(a or ""), tostring(b or "")) == true
    end,
}
Factions.SetRelation = Factions.SetHostile
Factions.Hostile = Factions.IsHostile

local Audio = {
    PlayTone = function(frequency, duration, opts)
        return host("audio_tone", "", tonumber(frequency) or 440, tonumber(duration) or 0.15, jsonEncode(sanitizeValue(opts or {}))) == true
    end,
    PlayAt = function(posOrEntity, frequency, duration, opts)
        local x, y, z = 0, 0, 0
        if type(posOrEntity) == "table" then
            if posOrEntity.Position then
                local p = posOrEntity:Position()
                if p then x, y, z = p.x or 0, p.y or 0, p.z or 0 end
            else
                x, y, z = tonumber(posOrEntity.x) or 0, tonumber(posOrEntity.y) or 0, tonumber(posOrEntity.z) or 0
            end
        elseif type(posOrEntity) == "string" then
            local p = host("position", posOrEntity)
            if p then x, y, z = p.x or 0, p.y or 0, p.z or 0 end
        end
        return host("audio_at", "", x, y, z, tonumber(frequency) or 440, tonumber(duration) or 0.15, jsonEncode(sanitizeValue(opts or {}))) == true
    end,
}

local function makeGui(i)
    if not i.guiKey then
        guiOwnerSeq = guiOwnerSeq + 1
        i.guiKey = tostring(i.id or "__world__") .. ":" .. tostring(i.name or "script") .. ":" .. tostring(guiOwnerSeq)
    end
    local ownerKey = i.guiKey
    local bucket = { owner = i, actions = {}, closes = {} }
    guiOwners[ownerKey] = bucket

    local function openWithMode(mode, docRef, opts, target)
        if type(docRef) ~= "string" or docRef == "" then return nil end
        opts = type(opts) == "table" and opts or {}
        local spec = {
            docRef = docRef,
            mode = mode,
            target = target or opts.audience or opts.target or "all",
        }
        if type(opts.instance) == "string" then spec.name = opts.instance end
        if type(opts.name) == "string" then spec.name = opts.name end
        if type(opts.anchor) == "string" then spec.anchor = opts.anchor end
        if type(opts.dismissible) == "boolean" then spec.dismissible = opts.dismissible end
        if type(opts.passive) == "boolean" then spec.passive = opts.passive end
        if type(opts.order) == "number" then spec.order = opts.order end
        if type(opts.joinSync) == "boolean" then spec.joinSync = opts.joinSync end
        if type(opts.entity) == "string" then spec.entityId = opts.entity
        elseif type(opts.entity) == "table" and type(opts.entity.id) == "string" then spec.entityId = opts.entity.id
        end
        if type(opts.proximity) == "string" then spec.proximityPolicy = opts.proximity end
        if type(opts.state) == "table" then spec.state = sanitizeValue(opts.state) end
        local handle = host("gui_open", i.id, ownerKey, jsonEncode(spec))
        if handle and type(opts.onAction) == "function" then
            bucket.actions[handle] = opts.onAction
        end
        if handle and type(opts.onClose) == "function" then
            bucket.closes[handle] = opts.onClose
        end
        return handle
    end

    return {
        SetHud = function(cfg)
            return host("gui_set_hud", "", jsonEncode(sanitizeValue(cfg or {}))) == true
        end,
        GetHud = function()
            return jsonDecode(host("gui_get_hud", "")) or {}
        end,
        Feedback = function(text, optsOrX, y, z, kind)
            local opts
            if type(optsOrX) == "table" then
                opts = sanitizeValue(optsOrX)
            elseif type(optsOrX) == "number" then
                opts = { x = optsOrX, y = tonumber(y) or 0, z = tonumber(z) or 0, kind = kind }
            elseif type(optsOrX) == "string" then
                opts = { kind = optsOrX }
            else
                opts = {}
            end
            return host("gui_feedback", "", tostring(text or ""), jsonEncode(opts)) == true
        end,
        Mount = function(docRef, opts)
            return openWithMode("hud", docRef, opts, nil)
        end,
        Open = function(targetOrDoc, docOrOpts, maybeOpts)
            if type(docOrOpts) == "string" then
                local target = targetOrDoc
                if type(target) == "table" and type(target.id) == "string" then target = target.id end
                return openWithMode("modal", docOrOpts, maybeOpts, target)
            end
            return openWithMode("modal", targetOrDoc, docOrOpts, nil)
        end,
        Patch = function(handle, delta)
            if type(handle) ~= "string" or type(delta) ~= "table" then return false end
            return host("gui_patch", i.id, ownerKey, handle, jsonEncode(sanitizeValue(delta))) == true
        end,
        Set = function(handle, state)
            if type(handle) ~= "string" or type(state) ~= "table" then return false end
            return host("gui_set", i.id, ownerKey, handle, jsonEncode(sanitizeValue(state))) == true
        end,
        OnAction = function(handle, fn)
            if type(handle) ~= "string" or type(fn) ~= "function" then return false end
            bucket.actions[handle] = fn
            return true
        end,
        Close = function(handle)
            if type(handle) ~= "string" then return false end
            bucket.actions[handle] = nil
            bucket.closes[handle] = nil
            return host("gui_close", i.id, ownerKey, handle) == true
        end,
        CloseAll = function()
            bucket.actions = {}
            bucket.closes = {}
            return host("gui_close_all", i.id, ownerKey)
        end,
    }
end

local character, systemOwner, makeEnv
local function getSystemEnv()
    if not systemOwner then
        systemOwner = { id = "__world__", name = "System", timers = {}, enabled = true, connections = 0 }
        worldScripts[#worldScripts + 1] = systemOwner
    end
    return makeEnv(systemOwner)
end

local function makeRequire(ownerEnv, restricted)
    return function(rawName)
        local mod = normalizeModName(rawName)
        assert(mod ~= "", "require expects a non-empty module name")
        if restricted and not SAFE_RESTRICTED_LIBS[mod] then
            error("Restricted script cannot require '" .. mod .. "'", 2)
        end
        if loadedModules[mod] ~= nil then
            if loadedModules[mod] == loadingModules then
                error("Circular require detected: " .. mod, 2)
            end
            return loadedModules[mod]
        end
        local src = moduleSources[mod] or stdlibSources[mod]
        if not src then
            error("Module not found: " .. mod, 2)
        end
        local env = ownerEnv
        if moduleRestricted[mod] and not restricted then
            env = makeEnv({ id = "__mod__:" .. mod, name = mod, timers = {}, enabled = true, restricted = true, connections = 0 })
        elseif stdlibSources[mod] and not moduleSources[mod] and not restricted then
            env = getSystemEnv()
        end
        local chunk, err = load(src, "@" .. mod, "t", env)
        if not chunk then error("Failed to load module '" .. mod .. "': " .. tostring(err), 2) end
        loadedModules[mod] = loadingModules
        local ok, result = pcall(chunk, mod)
        if not ok then
            loadedModules[mod] = nil
            error("Error in module '" .. mod .. "': " .. tostring(result), 0)
        end
        if result == nil then result = true end
        loadedModules[mod] = result
        return result
    end
end

makeEnv = function(i)
    local world, log = makeWorldApi(i.id, i.name, i.restricted)
    local function timer(repeatable, delay, fn)
        assert(type(fn) == "function" and delay >= .001, "Invalid timer")
        if i.restricted then
            local pending = 0
            for _ in pairs(i.timers) do pending = pending + 1 end
            assert(pending < 8 and delay >= .05 and delay < math.huge, "Timer limit")
        end
        local token
        token = (repeatable and Clock.every or Clock.after)(delay, function()
            if not repeatable then i.timers[token] = nil end
            if i.enabled then invoke(i, fn, "timer") end
        end)
        i.timers[token] = true
        return token
    end
    local clock = {
        now = function() return Clock.now() end,
        epochMs = function() return math.floor((host("epoch", "") or 0) * 1000) end,
        after = function(s, fn) return timer(false, s, fn) end,
        every = function(s, fn) return timer(true, s, fn) end,
        onTick = function(fn)
            if i.restricted then error("Restricted scripts cannot register raw tick hooks") end
            local token = Clock.onTick(function(dt) if i.enabled then invoke(i, fn, "tick", dt) end end)
            i.timers[token] = true
            return token
        end,
        cancel = function(k) if i.timers[k] then i.timers[k] = nil; return Clock.cancel(k) end end,
    }
    local env = {
        assert = assert, error = error, ipairs = ipairs, pairs = pairs, next = next, select = select,
        tostring = tostring, tonumber = tonumber, type = type, pcall = pcall, xpcall = xpcall,
        setmetatable = setmetatable, getmetatable = getmetatable, rawequal = rawequal,
        print = log, math = copy(math), table = copy(table), string = copy(string), utf8 = copy(utf8),
        World = world, Clock = clock, GUI = i.restricted and nil or makeGui(i),
        Json = { encode = jsonEncode, decode = jsonDecode },
        json = { encode = jsonEncode, decode = jsonDecode },
        ServerOnly = function(fn)
            if isServer and type(fn) == "function" then return fn() end
        end,
        ClientOnly = function(fn)
            if isClient and type(fn) == "function" then return fn() end
        end,
    }
    if i.restricted then
        env.GUI = nil
        env.setmetatable = nil
        env.getmetatable = nil
        env.string.dump = nil
        env.math.randomseed = nil
    else
        env.PlayerData = PlayerData
        env.GameKeys = GameKeys
        env.Conditions = Conditions
        env.AI = AI
        env.Factions = Factions
        env.Chat = Chat
        env.Admin = Admin
        env.Audio = Audio
        env.Sandbox = Sandbox
        env.Tasks = makeTasks(i.timers)
        env.require = makeRequire(env, false)
        buildNet(i, env)
    end
    env._G = env
    return env, world
end

-- ==================== Attach / Lifecycle / Dispatch ====================

local function attach(id, name, source, props, restricted, ...)
    local i = { id = id, name = name, timers = {}, enabled = false, restricted = restricted, connections = 0 }
    if restricted then
        props = {}
        for n = 1, select("#", ...), 2 do
            local key, value = select(n, ...)
            props[key] = value
        end
    end
    local env, world = makeEnv(i)
    local entityRef = ref(id, restricted)
    env.props = props
    env.entity = entityRef
    local chunk, err = load(source, "@" .. name, "t", env)
    if not chunk then report(i, "load", err); return end
    local ok, obj = pcall(chunk)
    if not ok or type(obj) ~= "table" then
        cleanup(i)
        report(i, "load", ok and "Return a behavior table" or obj)
        for k in pairs(i.timers) do Clock.cancel(k) end
        return
    end
    if i.proxy then obj[netSide == "client" and "server" or "allClients"] = i.proxy end
    obj.entity = entityRef; obj.props = props; obj.world = world; i.obj = obj
    instances[id] = instances[id] or {}
    table.insert(instances[id], i)
    if obj.OnUpdate then table.insert(updates, i) end
    if obj.OnFixedUpdate then table.insert(fixed, i) end
    count = count + 1
end

local luaCallbackContexts = {}

local function makeFactProviderEnv()
    local env = {
        assert = assert, error = error, ipairs = ipairs, pairs = pairs, next = next,
        select = select, tonumber = tonumber, tostring = tostring, type = type,
        pcall = pcall, xpcall = xpcall,
        math = copy(math), table = copy(table), string = copy(string), utf8 = copy(utf8),
    }
    env.print = function() end
    env.math.randomseed = nil
    env.string.dump = nil
    env.Json = { encode = jsonEncode, decode = jsonDecode }
    env.json = { encode = jsonEncode, decode = jsonDecode }
    env._G = env
    return env
end

-- Fact providers run in a dedicated pure environment: no host, World, Clock, Net,
-- require, metatables or timers. They cannot mutate authoritative simulation state.
local function evalFactProvider(module, exportName, ctxJson, timeoutStr)
    local key = normalizeModName(module)
    local src = moduleSources[key]
    if not src then return "error:fact provider module not found" end
    if moduleRestricted[key] then return "error:fact provider module is restricted" end
    local env = makeFactProviderEnv()
    local chunk, err = load(src, "@fact:" .. key, "t", env)
    if not chunk then return "error:" .. tostring(err) end
    local ok, mod = pcall(chunk)
    if not ok then return "error:" .. tostring(mod) end
    if type(mod) ~= "table" then return "error:fact provider module must return a table" end
    local fn = mod[exportName]
    if type(fn) ~= "function" then return "error:fact provider export not found" end
    local ctx = jsonDecode(ctxJson) or {}
    local timeout = tonumber(timeoutStr) or 0.1
    if timeout <= 0 then timeout = 0.1 end
    timeout = math.min(0.2, timeout)
    -- Count hooks fire every 1000 VM instructions. 5..20 hook ticks caps a
    -- provider at 5k..20k instructions, independent of the bridge call timeout.
    local limit = math.max(5, math.floor(100 * timeout))
    local count = 0
    if debugSetHook then
        debugSetHook(function()
            count = count + 1
            if count > limit then error("fact provider instruction budget exceeded", 0) end
        end, "", 1000)
    end
    local okCall, result = pcall(fn, ctx)
    if debugSetHook then debugSetHook() end
    if not okCall then return "error:" .. tostring(result) end
    if result == nil then return "missing" end
    local kind = type(result)
    if kind ~= "boolean" and kind ~= "number" and kind ~= "string" then
        return "error:fact provider must return a primitive value"
    end
    if kind == "number" and (result ~= result or result == math.huge or result == -math.huge) then
        return "error:fact provider returned a non-finite number"
    end
    if kind == "string" and #result > 512 then
        return "error:fact provider string exceeds 512 bytes"
    end
    return "ok:" .. jsonEncode(result)
end

local function cancelLuaCallback(token, reason)
    local rec = luaCallbackContexts[token]
    if not rec then return false end
    luaCallbackContexts[token] = nil
    rec.settled = true
    rec.cancelled = true
    rec.cancelReason = tostring(reason or "cancelled")
    local handlers = rec.cancelHandlers
    rec.cancelHandlers = {}
    for _, fn in ipairs(handlers) do
        pcall(fn, rec.cancelReason)
    end
    return true
end

local function invokeActionLua(token, module, exportName, ctxJson, timeoutStr)
    local key = normalizeModName(module)
    local src = moduleSources[key]
    if not src then return "failed:callback module not found" end
    if moduleRestricted[key] then return "failed:callback module restricted" end
    local env = getSystemEnv()
    local okReq, mod = pcall(function() return env.require(module) end)
    if not okReq then return "failed:" .. tostring(mod) end
    if type(mod) ~= "table" or type(mod[exportName]) ~= "function" then
        return "failed:callback export not found"
    end
    local ctxData = jsonDecode(ctxJson) or {}
    local record = { settled = false, cancelled = false, deferred = false, cancelHandlers = {} }
    luaCallbackContexts[token] = record
    local function finish(ok, payload)
        if record.settled then return false end
        record.settled = true
        luaCallbackContexts[token] = nil
        host("ai_lua_done", token, ok == true, ok and "" or tostring(payload or "lua-failed"))
        return true
    end
    local ctx = {
        agentId = ctxData.agentId,
        targetEntityId = ctxData.targetEntityId,
        targetPoint = ctxData.targetPoint,
        target = { entityId = ctxData.targetEntityId, point = ctxData.targetPoint },
        actionId = ctxData.actionId,
        stepIndex = ctxData.stepIndex,
        executionId = ctxData.executionId,
        args = type(ctxData.args) == "table" and ctxData.args or {},
    }
    function ctx:Done(value)
        if record.settled then return false end
        return finish(true, value)
    end
    function ctx:Fail(reason)
        return finish(false, reason or "lua-failed")
    end
    function ctx:Defer()
        if record.settled then return false end
        record.deferred = true
        return true
    end
    function ctx:IsCancelled()
        return record.cancelled
    end
    function ctx:OnCancel(fn)
        if type(fn) ~= "function" then return function() end end
        if record.cancelled then
            pcall(fn, record.cancelReason or "cancelled")
            return function() end
        end
        table.insert(record.cancelHandlers, fn)
        return function()
            for i = #record.cancelHandlers, 1, -1 do
                if record.cancelHandlers[i] == fn then table.remove(record.cancelHandlers, i); break end
            end
        end
    end
    local timeout = tonumber(timeoutStr) or 1
    if timeout <= 0 then timeout = 1 end
    timeout = math.min(0.5, timeout)
    -- Synchronous callback work is bounded; asynchronous waits are governed by
    -- simulation-time timeoutSec in the AI action runner.
    local limit = math.max(20, math.floor(1000 * timeout))
    local count = 0
    if debugSetHook then
        debugSetHook(function()
            count = count + 1
            if count > limit then error("Lua callback instruction budget exceeded", 0) end
        end, "", 1000)
    end
    local okCall, result = pcall(mod[exportName], ctx)
    if debugSetHook then debugSetHook() end
    if not okCall then
        if not record.settled then finish(false, result) end
        return record.settled and not record.deferred and "done" or "failed:" .. tostring(result)
    end
    if record.settled then return "done" end
    if record.deferred or (type(result) == "table" and result.defer == true) then return "pending" end
    if result == false then
        finish(false, "callback returned false")
        return "failed:callback returned false"
    end
    finish(true, result)
    return "done"
end

local function runWorldScript(name, source, kind, restricted)
    local i = { id = "__world__", name = name, timers = {}, enabled = true, restricted = restricted, connections = 0 }
    local env = makeEnv(i)
    local chunk, err = load(source, "@" .. name, "t", env)
    if not chunk then report(i, "load", err); return end
    local prev = running
    running = i
    local ok, res = pcall(chunk)
    running = prev
    if not ok then
        report(i, kind or "load", res)
        return
    end
    worldScripts[#worldScripts + 1] = i
    if type(res) == "table" then
        i.obj = res
        if res.OnInit then invoke(i, res.OnInit, "OnInit", res) end
        if res.OnWorldReady then addWorldHook("ready", function(zid, zname) res:OnWorldReady(zid, zname) end) end
        if res.OnWorldUnloading then addWorldHook("unloading", function(zid) res:OnWorldUnloading(zid) end) end
        if res.OnPlayerJoined then addWorldHook("joined", function(actor) res:OnPlayerJoined(actor) end) end
        if res.OnPlayerLeft then addWorldHook("left", function(actor) res:OnPlayerLeft(actor) end) end
        if res.OnTick then addWorldHook("tick", function(dt) res:OnTick(dt) end) end
    end
end

local function activate(id, on)
    for _, i in ipairs(instances[id] or {}) do
        if i.enabled ~= on then
            i.enabled = on
            local method = on and "OnEnable" or "OnDisable"
            invoke(i, i.obj[method], method, i.obj)
        end
    end
end

local function remove(id)
    activate(id, false)
    for _, i in ipairs(instances[id] or {}) do
        invoke(i, i.obj.OnDestroy, "OnDestroy", i.obj)
        i.dead = true
        cleanup(i)
        for k in pairs(i.timers) do Clock.cancel(k) end
        count = count - 1
    end
    for sid, sb in pairs(sandboxes) do
        if sb.ownerEntityId == id then sb:Destroy() end
    end
    instances[id] = nil; listeners[id] = nil; routes[id] = nil; declared[id] = nil
    for _, list in pairs(listeners) do
        for n = #list, 1, -1 do if list[n].owner.dead or not list[n].alive then table.remove(list, n) end end
    end
    for _, list in ipairs({ updates, fixed }) do
        for n = #list, 1, -1 do if list[n].dead then table.remove(list, n) end end
    end
end

local function fireWorldHook(bucket, reverse, ...)
    local list = worldHooks[bucket]
    if not list or #list == 0 then return end
    local snap = {}
    for idx = 1, #list do snap[idx] = list[idx] end
    if reverse then
        for idx = #snap, 1, -1 do
            local e = snap[idx]
            invoke(e.owner, e.fn, "World." .. bucket, ...)
        end
    else
        for idx = 1, #snap do
            local e = snap[idx]
            invoke(e.owner, e.fn, "World." .. bucket, ...)
        end
    end
end

local commands = {
    configure_character = function(raw)
        if not isServer or not stdlibSources["core.Character"] then return end
        character = getSystemEnv().require("core.Character")
        character.Configure(jsonDecode(raw), function() return host("epoch", "") end, function() return host("item_uid", "") end)
    end,
    npc_join = function(entityId, archetypeId)
        if character and archetypeId then
            character.Join("npc:" .. tostring(entityId), tostring(archetypeId))
        end
    end,
    npc_leave = function(entityId)
        if character then
            character.Leave("npc:" .. tostring(entityId))
        end
    end,
    character = function(actor, verb, id, uid, intentJson)
        if not character then return nil end
        local ok, result = pcall(character.Request, actor, verb, id, uid, intentJson)
        if not ok then
            host("log", "", tostring(result))
            return jsonEncode({error="Character action failed"})
        end
        return jsonEncode(sanitizeValue(result))
    end,
    animation_marker = function(entityId, clip, name)
        emit(entityId, "animation_marker", tostring(clip or ""), tostring(name or ""))
    end,
    animation_complete = function(entityId, clip)
        emit(entityId, "animation_complete", tostring(clip or ""))
    end,
    animation_interrupted = function(entityId, clip, reason)
        emit(entityId, "animation_interrupted", tostring(clip or ""), tostring(reason or ""))
    end,
    dialogue_start = function(actorId, conversationId, entityId)
        if not stdlibSources["core.Dialogue"] then return false end
        local ok, res = pcall(function()
            return getSystemEnv().require("core.Dialogue").Start(actorId, conversationId, entityId)
        end)
        if not ok then host("log", "__dialogue", tostring(res)); return false end
        return res ~= nil and res ~= false
    end,
    dialogue_choose = function(actorId, choiceId)
        if not stdlibSources["core.Dialogue"] then return false end
        local ok, res = pcall(function()
            return getSystemEnv().require("core.Dialogue").Choose(actorId, choiceId)
        end)
        if not ok then host("log", "__dialogue", tostring(res)); return false end
        return res ~= nil and res ~= false
    end,
    dialogue_close = function(actorId)
        if not stdlibSources["core.Dialogue"] then return false end
        local ok, res = pcall(function()
            return getSystemEnv().require("core.Dialogue").Close(actorId)
        end)
        if not ok then host("log", "__dialogue", tostring(res)); return false end
        return res == true
    end,
    journal_sync = function(actorId)
        if not stdlibSources["core.Journal"] then return false end
        local ok, res = pcall(function()
            return getSystemEnv().require("core.Journal").Sync(actorId)
        end)
        if not ok then host("log", "__journal", tostring(res)); return false end
        return res ~= nil and res ~= false
    end,
    chat_command = function(name, sender, argsJson, rawArgs)
        local key = tostring(name or ""):lower()
        if key == "help" and not chatCommands.help then
            local list = Chat.ListCommands(sender)
            if #list == 0 then
                Chat.Send(sender, "No commands registered.", "system")
            else
                local parts = {}
                for _, c in ipairs(list) do
                    parts[#parts + 1] = "/" .. c.name .. (c.usage and (" " .. c.usage) or "") .. (c.description and (" — " .. c.description) or "")
                end
                Chat.Send(sender, "Commands: " .. table.concat(parts, " | "), "system")
            end
            return true
        end
        local cmd = chatCommands[key]
        if not cmd then return false end
        if cmd.permission and not host("can", "", tostring(sender or ""), cmd.permission) then
            Chat.Send(sender, "You do not have permission to use /" .. key .. ".", "system")
            return true
        end
        local args = jsonDecode(argsJson) or {}
        local ok, err = pcall(cmd.fn, sender, args, rawArgs or "")
        if not ok then
            host("log", "__chat", tostring(err))
            Chat.Send(sender, "Command failed: " .. tostring(err), "system")
        end
        return true
    end,
    admin_command = function(name, actorId, argsJson, rawArgs)
        local key = tostring(name or ""):lower():gsub("^/+", "")
        if key == "help" and not adminCommands.help then
            local list = Admin.ListCommands(actorId)
            return jsonEncode({ ok = true, commands = list })
        end
        local cmd = adminCommands[key]
        if not cmd then
            return jsonEncode({ ok = false, notFound = true, error = "Unknown admin command: " .. key })
        end
        if cmd.permission and not host("can", "", tostring(actorId or ""), cmd.permission) then
            return jsonEncode({ ok = false, denied = true, error = "Missing permission: " .. cmd.permission })
        end
        local args = jsonDecode(argsJson) or {}
        local lines = {}
        local ctx = {
            actor = actorId,
            reply = function(msg)
                lines[#lines + 1] = tostring(msg)
            end,
        }
        local ok, res = pcall(cmd.fn, ctx, args, rawArgs or "")
        if not ok then
            host("log", "__admin", tostring(res))
            return jsonEncode({ ok = false, error = tostring(res), lines = lines })
        end
        if res ~= nil and #lines == 0 then
            lines[#lines + 1] = type(res) == "table" and jsonEncode(sanitizeValue(res)) or tostring(res)
        end
        return jsonEncode({ ok = true, lines = lines })
    end,
    respawn_local = function(actor)
        if mode ~= "standalone" then return false end
        local Vitals = getSystemEnv().require("core.Vitals")
        if not Vitals.IsDead(actor) then return false end
        return Vitals.Respawn(actor)
    end,
    spawner_call = function(op, argsJson)
        local ok, Spawner = pcall(function()
            return getSystemEnv().require("core.Spawner")
        end)
        if not ok or type(Spawner) ~= "table" then return nil end
        local fn = Spawner[tostring(op or "")]
        if type(fn) ~= "function" then return nil end
        local args = jsonDecode(argsJson) or {}
        if type(args) ~= "table" then args = {} end
        local okCall, res = pcall(fn, args)
        if not okCall then host("log", "__spawner", tostring(res)); return nil end
        if res == nil then return nil end
        if type(res) == "table" then return jsonEncode(sanitizeValue(res)) end
        return res
    end,
    kill_actor = function(actorId, source, reason)
        if not stdlibSources["core.Vitals"] then return false end
        local ok, res = pcall(function()
            local Vitals = getSystemEnv().require("core.Vitals")
            local cur = Vitals.Get(actorId, "health")
            local max = Vitals.GetMax(actorId, "health")
            if max <= 0 then
                Vitals.RegisterPool({ id = "health", max = 100, initial = 100, isHealth = true })
                cur = Vitals.Get(actorId, "health")
                max = Vitals.GetMax(actorId, "health")
            end
            if cur <= 0 then return true end
            return Vitals.Damage(actorId, cur, { source = source or "admin", damageType = "admin", reason = reason or "Administrative kill" })
        end)
        if not ok then host("log", "__admin", tostring(res)); return false end
        return res ~= false and res ~= nil
    end,
    rpc = rpc,
    property = property,
    channel = deliver,
    response = response,
    attach = attach,
    emit = emit,
    enable = activate,
    remove = remove,
    count = function() return count end,
    wire = function(id, signal, target, method)
        routes[id] = routes[id] or {}
        table.insert(routes[id], { signal = signal, target = target, method = method })
    end,
    ready = function(id)
        for _, i in ipairs(instances[id] or {}) do invoke(i, i.obj.OnReady, "OnReady", i.obj) end
    end,
    register_stdlib = function(name, source)
        stdlibSources[normalizeModName(name)] = source
    end,
    register_module = function(name, source, restricted)
        local key = normalizeModName(name)
        moduleSources[key] = source
        moduleRestricted[key] = restricted == true
    end,
    ai_lua_invoke = function(token, module, exportName, ctxJson, timeoutStr)
        return invokeActionLua(tostring(token or ""), tostring(module or ""), tostring(exportName or ""), ctxJson, timeoutStr)
    end,
    ai_lua_cancel = function(token, reason)
        return cancelLuaCallback(tostring(token or ""), reason or "cancelled")
    end,
    ai_fact_provider = function(module, exportName, ctxJson, timeoutStr)
        return evalFactProvider(tostring(module or ""), tostring(exportName or ""), ctxJson, timeoutStr)
    end,
    ai_interaction_try = function(actorId, targetId, ctxJson)
        local okReq, Interaction = pcall(function()
            return getSystemEnv().require("core.Interaction")
        end)
        if not okReq or type(Interaction) ~= "table" then return "missing" end
        if Interaction.GetPrompt and not Interaction.GetPrompt(targetId) then return "missing" end
        local ctx = jsonDecode(ctxJson) or {}
        if type(ctx) ~= "table" then ctx = {} end
        if ctx.actionId == "" then ctx.actionId = nil end
        local ok, err = Interaction.TryInteract(tostring(actorId or ""), tostring(targetId or ""), ctx)
        if ok then return "ok" end
        return "rejected:" .. tostring(err or "interaction-rejected")
    end,
    run_world_script = runWorldScript,
    world_ready = function(zoneId, zoneName) fireWorldHook("ready", false, zoneId, zoneName) end,
    world_unloading = function(zoneId)
        for token in pairs(luaCallbackContexts) do cancelLuaCallback(token, "world_unloading") end
        fireWorldHook("unloading", true, zoneId)
        for _, sb in pairs(copy(sandboxes)) do sb:Destroy() end
        for _, ws in ipairs(worldScripts) do
            ws.dead = true
            cleanup(ws)
            for k in pairs(ws.timers) do Clock.cancel(k) end
        end
        for obs in pairs(copy(conditionObservers)) do obs:Dispose() end
        loadedModules = {}
    end,
    player_joined = function(actorId)
        if character then character.Join(actorId) end
        fireWorldHook("joined", false, actorId)
    end,
    player_left = function(actorId)
        fireWorldHook("left", false, actorId)
        if character then character.Leave(actorId) end
    end,
    pd_changed = function(actorId, section, newJson, oldJson, scope)
        local newVal = jsonDecode(newJson)
        local oldVal = jsonDecode(oldJson)
        local snap = {}
        for _, sub in pairs(pdListeners) do snap[#snap + 1] = sub end
        for _, sub in ipairs(snap) do
            if not sub.scope or sub.scope == scope then
                invoke(sub.owner, sub.fn, "PlayerData.OnChanged", actorId, section, newVal, oldVal, scope)
            end
        end
    end,
    gk_changed = function(bucket, name, newJson, oldJson)
        local map = keyListeners[bucket] and keyListeners[bucket][tostring(name):lower()]
        if not map then return end
        local newVal = jsonDecode(newJson)
        local oldVal = jsonDecode(oldJson)
        for _, sub in pairs(copy(map)) do
            if bucket == "changed" then invoke(sub.owner, sub.fn, "GameKey.OnChanged", newVal, oldVal)
            elseif bucket == "burned" then invoke(sub.owner, sub.fn, "GameKey.OnBurned", newVal)
            else invoke(sub.owner, sub.fn, "GameKey.OnConsumed") end
        end
    end,
    ai_candidates = function(id, stateJson)
        local extra = {}
        local state = jsonDecode(stateJson) or {}
        for _, i in ipairs(instances[id] or {}) do
            if i.enabled and not i.restricted and i.obj.OnAiCandidates then
                local ctx = {
                    entity = i.obj.entity,
                    state = state,
                    AddCandidate = function(_, actionId, label, score, opts)
                        if type(actionId) == "table" then
                            opts = actionId
                            actionId = opts.actionId
                            label = opts.label
                            score = opts.score
                        end
                        opts = opts or {}
                        local point = nil
                        if type(opts.targetPoint) == "table" then
                            point = opts.targetPoint
                        elseif type(opts.targetCoord) == "table" then
                            point = opts.targetCoord
                        elseif opts.x ~= nil then
                            point = { x = opts.x, y = opts.y or 0, z = opts.z or 0 }
                        end
                        extra[#extra + 1] = {
                            actionId = actionId,
                            label = label or actionId,
                            score = tonumber(score),
                            targetEntityId = opts.targetEntityId,
                            targetPoint = point,
                            reasonTags = opts.tags,
                        }
                    end,
                }
                invoke(i, i.obj.OnAiCandidates, "OnAiCandidates", i.obj, ctx)
            end
        end
        return jsonEncode(extra)
    end,
    ai_decision = function(id, actionJson, stateJson)
        local action = jsonDecode(actionJson) or {}
        local state = jsonDecode(stateJson) or {}
        local cancelled = false
        for _, i in ipairs(instances[id] or {}) do
            if i.enabled and not i.restricted and i.obj.OnAiDecision then
                local ctx = {
                    entity = i.obj.entity,
                    action = action,
                    state = state,
                    OverrideAction = function(_, actionId, label, opts)
                        opts = opts or {}
                        action = {
                            actionId = actionId,
                            label = label or actionId,
                            score = action.score or 100,
                            targetKey = opts.targetKey or action.targetKey,
                            targetEntityId = opts.targetEntityId or action.targetEntityId,
                            targetPoint = opts.targetPoint or action.targetPoint,
                        }
                    end,
                    CancelAction = function() cancelled = true end,
                }
                invoke(i, i.obj.OnAiDecision, "OnAiDecision", i.obj, ctx)
            end
        end
        if cancelled then return "__CANCEL__" end
        return jsonEncode(action)
    end,
    ai_situation = function(id, sitJson)
        local sit = jsonDecode(sitJson) or {}
        for _, i in ipairs(instances[id] or {}) do
            if i.enabled and not i.restricted and i.obj.OnSituationEntered then
                invoke(i, i.obj.OnSituationEntered, "OnSituationEntered", i.obj, {
                    entity = i.obj.entity,
                    situationId = sit.id,
                    name = sit.name,
                })
            end
        end
    end,
    ai_speak = function(id, evtJson)
        local evt = jsonDecode(evtJson) or {}
        for _, i in ipairs(instances[id] or {}) do
            if i.enabled and not i.restricted and i.obj.OnNpcSpeak then
                invoke(i, i.obj.OnNpcSpeak, "OnNpcSpeak", i.obj, {
                    entity = i.obj.entity,
                    speakerName = evt.speakerName,
                    poolId = evt.poolId,
                    lineKey = evt.lineKey,
                    tone = evt.tone,
                    text = evt.text,
                })
            end
        end
        for _, sub in pairs(copy(speakListeners)) do
            invoke(sub.owner, sub.fn, "AI.OnDialogueSpoken", evt)
        end
    end,
    gui_action = function(ownerKey, handle, actorId, action, payloadJson)
        local bucket = guiOwners[ownerKey]
        if not bucket or not bucket.owner or bucket.owner.dead or not bucket.owner.enabled then return end
        local fn = bucket.actions[handle]
        if type(fn) ~= "function" then return end
        local payload = jsonDecode(payloadJson) or {}
        invoke(bucket.owner, fn, "GUI.OnAction", tostring(actorId or ""), tostring(action or ""), payload, handle)
    end,
    gui_closed = function(ownerKey, handle, actorId)
        local bucket = guiOwners[ownerKey]
        if not bucket or not bucket.owner or bucket.owner.dead then return end
        local fn = bucket.closes[handle]
        if type(fn) == "function" then
            invoke(bucket.owner, fn, "GUI.OnClose", tostring(actorId or ""), handle)
        end
    end,
    tick = function(isFixed, dt)
        if isFixed then
            for obs in pairs(copy(conditionObservers)) do obs:Advance(dt) end
            Sandbox.TickAll()
            fireWorldHook("tick", false, dt)
        end
        local name = isFixed and "OnFixedUpdate" or "OnUpdate"
        for _, i in ipairs(isFixed and fixed or updates) do
            if i.enabled then invoke(i, i.obj[name], name, i.obj, dt) end
        end
    end,
}

return function(op, ...) return commands[op](...) end
