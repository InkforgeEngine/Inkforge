-- One closure per running zone. Only the functions in env reach project code.
local host = InkforgeHost
local instances, listeners, routes, updates, fixed = {}, {}, {}, {}, {}
local running, depth, count = nil, 0, 0
local function copy(t)
    local r = {}
    for k,v in pairs(t or {}) do r[k]=v end
    return r
end
local function report(i, where, err)
    host("log", i.id, i.name .. " · " .. where .. " · " .. tostring(err))
end
local function invoke(i, fn, label, ...)
    if not fn or i.dead then return end
    local prev = running
    running=i
    local ok,err=pcall(fn, ...)
    running=prev
    if not ok then report(i,label,err) end
end
-- Restrict messages in both directions. Never pass privileged tables or callbacks.
local function permitted(receiver,...)
    if running and running.restricted and not receiver.restricted then return false end
    if receiver.restricted then
        if select("#",...)>16 then return false end
        for n=1,select("#",...) do
            local kind=type(select(n,...))
            if kind~="boolean" and kind~="string" and kind~="number" then return false end
        end
    end
    return true
end
local function each(id, method, ...)
    for _,i in ipairs(instances[id] or {}) do
        if i.enabled and permitted(i,...) then invoke(i,i.obj[method],method,i.obj,...) end
    end
end
local function emit(id, signal, ...)
    if depth>=24 then error("Signal recursion limit") end
    depth=depth+1
    for _,c in ipairs(listeners[id] or {}) do
        if c.alive and c.owner.enabled and c.signal==signal and permitted(c.owner,...) then
            invoke(c.owner,c.fn,signal,...)
        end
    end
    for _,c in ipairs(routes[id] or {}) do
        if c.signal==signal then each(c.target,c.method,...) end
    end
    depth=depth-1
end
local declared={}
local function ref(id,restricted)
    if not id then return end
    local e={id=id}
    function e:DeclareSignal(s)
        declared[id]=declared[id] or {}
        declared[id][s]=true
    end
    function e:HasSignal(s) return declared[id] and declared[id][s] or false end
    function e:Connect(signal,fn)
        assert(running and type(fn)=="function","Connect requires an instance callback")
        if restricted then
            assert(type(signal)=="string" and running.connections<32,"Signal limit")
            running.connections=running.connections+1
        end
        local c={owner=running,signal=signal,fn=fn,alive=true}
        listeners[id]=listeners[id] or {}
        table.insert(listeners[id],c)
        return function() c.alive=false; c.fn=nil end
    end
    function e:EmitSignal(signal,...) emit(id,signal,...) end
    if restricted then
        function e:Get(key)
            assert(key=="active","Only active is readable")
            return host("get",id,"active")
        end
        function e:Set(key,value)
            assert(key=="active" and type(value)=="boolean","Only active is writable")
            host("set",id,"active",value)
        end
        return e
    end
    function e:Parent() return ref(host("parent",id)) end
    function e:Child(name) return ref(host("child",id,name)) end
    function e:Position() return host("position",id) end
    function e:SetPosition(x,y,z) host("move",id,x,y,z) end
    function e:Get(key) return host("get",id,key) end
    function e:Set(key,value) host("set",id,key,value) end
    function e:Destroy() host("destroy",id) end
    return e
end
-- A scope belongs to an attachment. Only the host chooses the side and sender.
local side = host("side","")
local subscriptions,requests={},{}
local function network(i,env)
    local id=i.id
    local net={Side=side}
    env.Net=net
    env.BOOL="bool"; env.INT="int"; env.FLOAT="float"; env.STRING="string"
    local function send(op,...)
        assert(not i.dead,"Detached behaviour")
        return host("net",id,op,i.slot or 0,...)
    end
    function net.Expose(layout)
        assert(not i.slot,"Already exposed")
        i.slot=layout.Slot or 0
        assert(send("expose","",layout))
        i.values={}
        if side=="server" then
            for name in pairs(layout.ServerProperties or {}) do
                i.values[name]=send("saved",name)
            end
        end
    end
    function net.Get(name) return i.values[name] end
    if side=="server" then
        env.Access={
            Can=function(actor,key) return host("can",id,actor,key) end,
            HasRole=function(actor,role) return host("role",id,actor,role) end
        }
        function net.Set(name,value)
            assert(send("set",name,value))
            i.values[name]=value
        end
        function net.Player(account) return host("player",id,account) end
        function net.Teleport(account,x,z) host("teleport",id,account,x,z) end
        function net.Travel(account,key) host("travel",id,account,key) end
    end
    function net.Channel(name)
        local channel={}
        function channel:On(event,fn)
            assert(type(fn)=="function")
            local sub={owner=i,name=name,event=event,fn=fn}
            subscriptions[sub]=true
            return function() subscriptions[sub]=nil end
        end
        function channel:Emit(event,data,target) send("emit",name,event,data,target) end
        if side=="client" then
            function channel:Request(event,data,callback)
                assert(type(callback)=="function")
                local n=send("request",name,event,data)
                requests[n]={owner=i,fn=callback}
            end
        end
        return channel
    end
    i.proxy=setmetatable({}, {__index=function(_,method)
        return function(_,...) return send("call",method,...) end
    end})
end
local function deliver(name,event,sender,data,request)
    local reply
    if request~=0 then
        local answered=false
        reply=function(value)
            assert(not answered and running and not running.dead and not running.restricted)
            answered=true
            host("net",running.id,"reply",0,name,event,value,sender,request)
        end
    end
    for sub in pairs(subscriptions) do
        if sub.owner.enabled and name==sub.name and event==sub.event then
            invoke(sub.owner,sub.fn,event,sender,data,reply)
        end
    end
end
local function response(n,value,err)
    local r=requests[n]; requests[n]=nil
    if r and r.owner.enabled then invoke(r.owner,r.fn,"response",value,err) end
end
local function rpc(id,slot,name,sender,...)
    for _,i in ipairs(instances[id] or {}) do
        if i.slot==slot and i.enabled then invoke(i,i.obj[name],name,i.obj,sender,...) end
    end
end
local function property(id,slot,name,sender,value)
    for _,i in ipairs(instances[id] or {}) do
        if i.slot==slot then
            i.values[name]=value
            if i.enabled then invoke(i,i.obj.OnProperty,"OnProperty",i.obj,name,value) end
        end
    end
end
local function cleanup(i)
    for sub in pairs(subscriptions) do if sub.owner==i then subscriptions[sub]=nil end end
    for n,r in pairs(requests) do if r.owner==i then requests[n]=nil end end
end
local function attach(id,name,source,props,restricted,...)
    local i={id=id,name=name,timers={},enabled=false,restricted=restricted,connections=0}
    if restricted then
        props={}
        for n=1,select("#",...),2 do
            local key,value=select(n,...)
            props[key]=value
        end
    end
    local function log(...)
        local args={}
        for n=1,select("#",...) do args[n]=tostring(select(n,...)) end
        host("log",id,name.." · "..table.concat(args," "))
    end
    local world={
        Find=function(key) return ref(host("find",id,key)) end,
        Create=function(label,x,y,z) return ref(host("create",id,label,x,y,z)) end,
        Nearby=function(x,z,r) return host("near",id,x,z,r) end,
        Terrain=function(x,z) return host("terrain",id,x,z) end,
        Resource=function(key) return host("resource",id,key) end,
        Zone=function() return host("zone",id) end,
        Transition=function(key) host("transition",id,key) end,
        Log=log
    }
    local function timer(repeatable,delay,fn)
        assert(type(fn)=="function" and delay>=.001,"Invalid timer")
        if restricted then
            local pending=0
            for _ in pairs(i.timers) do pending=pending+1 end
            assert(pending<8 and delay>=.05 and delay<math.huge,"Timer limit")
        end
        local token
        token=(repeatable and Clock.every or Clock.after)(delay,function()
            if not repeatable then i.timers[token]=nil end
            if i.enabled then invoke(i,fn,"timer") end
        end)
        i.timers[token]=true
        return token
    end
    local clock={now=function()return Clock.now()end,
        after=function(s,fn)return timer(false,s,fn)end,
        every=function(s,fn)return timer(true,s,fn)end,
        cancel=function(k) if i.timers[k] then i.timers[k]=nil;return Clock.cancel(k) end end}
    local env={assert=assert,error=error,ipairs=ipairs,pairs=pairs,next=next,select=select,
        tostring=tostring,tonumber=tonumber,type=type,pcall=pcall,print=log,math=copy(math),
        table=copy(table),string=copy(string),utf8=copy(utf8),World=world,Clock=clock,GUI=GUI}
    if restricted then
        world={Log=log}
        env.World=world
        env.GUI=nil
        env.string.dump=nil
        env.math.randomseed=nil
    end
    if side and not restricted then network(i,env) end
    local chunk,err=load(source,"@"..name,"t",env)
    if not chunk then report(i,"load",err); return end
    local ok,obj=pcall(chunk)
    if not ok or type(obj)~="table" then
        cleanup(i)
        report(i,"load",ok and "Return a behavior table" or obj)
        for k in pairs(i.timers) do Clock.cancel(k) end
        return
    end
    if i.proxy then obj[side=="client" and "server" or "allClients"]=i.proxy end
    obj.entity=ref(id,restricted); obj.props=props; obj.world=world; i.obj=obj
    instances[id]=instances[id] or {}
    table.insert(instances[id],i)
    if obj.OnUpdate then table.insert(updates,i) end
    if obj.OnFixedUpdate then table.insert(fixed,i) end
    count=count+1
end
local function activate(id,on)
    for _,i in ipairs(instances[id] or {}) do
        if i.enabled~=on then
            i.enabled=on
            local method=on and "OnEnable" or "OnDisable"
            invoke(i,i.obj[method],method,i.obj)
        end
    end
end
local function remove(id)
    activate(id,false)
    for _,i in ipairs(instances[id] or {}) do
        invoke(i,i.obj.OnDestroy,"OnDestroy",i.obj)
        i.dead=true
        cleanup(i)
        for k in pairs(i.timers) do Clock.cancel(k) end
        count=count-1
    end
    instances[id]=nil; listeners[id]=nil; routes[id]=nil; declared[id]=nil
    for _,list in pairs(listeners) do
        for n=#list,1,-1 do if list[n].owner.dead or not list[n].alive then table.remove(list,n) end end
    end
    for _,list in ipairs({updates,fixed}) do
        for n=#list,1,-1 do if list[n].dead then table.remove(list,n) end end
    end
end
local commands={
    rpc=rpc, property=property, channel=deliver, response=response,
    attach=attach, emit=emit, enable=activate, remove=remove,
    count=function()return count end,
    wire=function(id,signal,target,method)
        routes[id]=routes[id] or {}
        table.insert(routes[id],{signal=signal,target=target,method=method})
    end,
    ready=function(id)
        for _,i in ipairs(instances[id] or {}) do invoke(i,i.obj.OnReady,"OnReady",i.obj) end
    end,
    tick=function(isFixed,dt)
        local name=isFixed and "OnFixedUpdate" or "OnUpdate"
        for _,i in ipairs(isFixed and fixed or updates) do
            if i.enabled then invoke(i,i.obj[name],name,i.obj,dt) end
        end
    end
}
return function(op,...) return commands[op](...) end
