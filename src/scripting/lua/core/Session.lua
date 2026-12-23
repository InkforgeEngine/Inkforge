-- core/Session.lua
-- Authority-first session adapter bridging Inkforge's Net, World, ServerOnly/ClientOnly,
-- and lib.EventManager. One gameplay codebase works identically in Studio Playtest
-- (standalone) and on dedicated game servers.

local EventManager = require("lib.EventManager")

local Session = {
    _events = EventManager.New(),
    _channels = {},
    _initialized = false,
    _localActorId = nil,
    _worldJoinUnsub = nil,
    _worldLeaveUnsub = nil,
    _syncChannel = nil,
}

function Session.IsServer()
    return Net ~= nil and Net.IsServer and Net.IsServer() == true or false
end

function Session.IsClient()
    return Net ~= nil and Net.IsClient and Net.IsClient() == true or false
end

function Session.IsDedicated()
    return Net ~= nil and Net.IsDedicated and Net.IsDedicated() == true or false
end

function Session.IsStandalone()
    return Net ~= nil and Net.IsStandalone and Net.IsStandalone() == true or false
end

-- True on both dedicated server and Studio local Playtest.
function Session.IsAuthoritative()
    return Session.IsServer()
end

-- True only on remote multiplayer clients connected to a dedicated server.
function Session.IsRemoteClient()
    return Session.IsClient() and not Session.IsServer()
end

function Session.GetLocalActorId()
    if Session._localActorId then return Session._localActorId end
    if Net and Net.GetLocalActorId then return Net.GetLocalActorId() end
    return "player:local"
end

function Session.SetLocalActorId(actorId)
    if type(actorId) == "string" and actorId:find("%S") then
        Session._localActorId = Session.NormalizeActorId(actorId)
    end
end

function Session.NormalizeActorId(actorId)
    if PlayerData and PlayerData.NormalizeActorId then
        return PlayerData.NormalizeActorId(actorId)
    end
    if type(actorId) ~= "string" then return "" end
    return (actorId:match("^%s*(.-)%s*$"))
end

function Session.SameActor(a, b)
    local na = Session.NormalizeActorId(a):lower()
    local nb = Session.NormalizeActorId(b):lower()
    return na ~= "" and na == nb
end

function Session.GetPlayerPosition(actorId)
    if not (Net and Net.Player) then return nil end
    local id = Session.NormalizeActorId(actorId)
    if id == "" then return nil end
    return Net.Player(id)
end

function Session.GetActorPosition(actorId)
    local id = Session.NormalizeActorId(actorId)
    if id == "" then return nil end
    if Session.IsRemoteClient and Session.IsRemoteClient() then
        return Net and Net.Player and Net.Player(id) or nil
    end
    -- Authoritative gameplay may act as a player or as an ordinary entity.
    if Net and Net.Player then
        local p = Net.Player(id)
        if p then return p end
    end
    if World and World.GetEntity then
        local ent = World.GetEntity(id)
        if ent and ent.Position then return ent:Position() end
    end
    return nil
end

function Session.IsWithinReach(actorId, entityOrId, maxRange)
    maxRange = tonumber(maxRange) or 6.0
    local apos = Session.GetActorPosition(actorId)
    if not apos then return false, "Actor position unavailable" end
    local ent = entityOrId
    if type(ent) == "string" and World and World.GetEntity then
        ent = World.GetEntity(ent)
    end
    if not (ent and ent.Position) then return false, "Entity unavailable" end
    local epos = ent:Position()
    if not epos then return false, "Entity position unavailable" end
    local dx = (apos.x or 0) - (epos.x or 0)
    local dy = (apos.y or 0) - (epos.y or 0)
    local dz = (apos.z or 0) - (epos.z or 0)
    if math.sqrt(dx * dx + dy * dy + dz * dz) <= maxRange then
        return true
    end
    return false, "Out of reach"
end

function Session.OpenChannel(name, owner)
    if not (Net and Net.Channel) then return nil end
    local ch = Net.Channel(name)
    local unsubs = {}
    local wrapped = {
        Name = name,
        Owner = owner,
        On = function(_, event, fn)
            local u = ch:On(event, fn)
            unsubs[#unsubs + 1] = u
            return u
        end,
        Handle = function(_, event, fn)
            local u = ch:On(event, function(sender, payload, reply)
                local ok, res = pcall(fn, sender, payload)
                if reply then
                    if ok then reply(res) else reply({ ok = false, error = tostring(res) }) end
                end
            end)
            unsubs[#unsubs + 1] = u
            return u
        end,
        Emit = function(_, targetOrEvent, eventOrPayload, payloadOrNil)
            -- Accept both (event, payload, target?) and LunarRay-style (peerId, event, payload)
            if payloadOrNil ~= nil then
                return ch:Emit(eventOrPayload, payloadOrNil, targetOrEvent)
            end
            return ch:Emit(targetOrEvent, eventOrPayload)
        end,
        EmitTo = function(_, target, event, payload)
            return ch:Emit(event, payload, target)
        end,
        Broadcast = function(_, event, payload)
            return ch:Emit(event, payload)
        end,
        Request = function(_, event, payload, cb)
            if ch.Request then return ch:Request(event, payload, cb) end
        end,
        Close = function()
            for i = 1, #unsubs do pcall(unsubs[i]) end
            unsubs = {}
            Session._channels[name] = nil
        end,
    }
    Session._channels[name] = wrapped
    return wrapped
end

function Session.On(eventName, handler, owner)
    return Session._events:On(eventName, handler, owner)
end

function Session.Once(eventName, handler, owner)
    return Session._events:Once(eventName, handler, owner)
end

function Session.Off(id)
    return Session._events:Off(id)
end

function Session.ClearOwner(owner)
    return Session._events:ClearOwner(owner)
end

function Session.Dispatch(eventName, ctx, decision)
    if decision then
        return Session._events:DispatchDecision(eventName, ctx)
    end
    Session._events:Emit(eventName, ctx)
    return true
end

function Session.RequestInitialSync()
    if Session.IsRemoteClient() and Session._syncChannel then
        Session._syncChannel:Emit("request_sync", {})
    else
        Session.Dispatch("game.session.ready", { actorId = Session.GetLocalActorId() }, false)
    end
end

function Session.Init()
    if Session._initialized then return Session end
    Session._initialized = true

    Session._syncChannel = Session.OpenChannel("ink:session", "core_session")
    if Session._syncChannel then
        if Session.IsDedicated() then
            Session._syncChannel:On("request_sync", function(sender)
                Session.Dispatch("game.session.client_sync", { actorId = sender, target = sender }, false)
            end)
        end
    end

    if World and World.OnPlayerJoined then
        Session._worldJoinUnsub = World.OnPlayerJoined(function(actorId)
            Session.Dispatch("game.session.client_sync", { actorId = actorId, target = actorId }, false)
            Session.Dispatch("game.session.player_joined", { actorId = actorId }, false)
        end)
    end
    if World and World.OnPlayerLeft then
        Session._worldLeaveUnsub = World.OnPlayerLeft(function(actorId)
            Session.Dispatch("game.session.player_left", { actorId = actorId }, false)
        end)
    end

    return Session
end

function Session.Shutdown()
    if Session._worldJoinUnsub then pcall(Session._worldJoinUnsub); Session._worldJoinUnsub = nil end
    if Session._worldLeaveUnsub then pcall(Session._worldLeaveUnsub); Session._worldLeaveUnsub = nil end
    for _, ch in pairs(Session._channels) do pcall(ch.Close) end
    Session._channels = {}
    Session._events:Clear()
    Session._syncChannel = nil
    Session._initialized = false
end

return Session
