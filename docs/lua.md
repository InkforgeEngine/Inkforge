# Lua behaviours

Select a model, open **Lua**, click **+** and name the script `Lift.lua`. Paste the following text and set **Property defaults** to `{"distance": 1.5, "label": "Lift"}`. Choose **Apply script**, then **Attach to selection**. In playtest, click the object.

```lua
local Lift = {}

function Lift:OnReady()
  self.start = self.entity:Position()
  self.up = false
  self.entity:DeclareSignal("moved")
  self.entity:Connect("interacted", function(actor)
    self.up = not self.up
    local p = self.start
    self.entity:SetPosition(p.x, p.y + (self.up and self.props.distance or 0), p.z)
    self.entity:EmitSignal("moved", self.up, actor)
    print(self.props.label, self.up)
  end)
end

return Lift
```

The inspector reads the declarative defaults without executing Lua. Numbers, strings and booleans are supported. The value shown on an attachment overrides its resource default. Save and Playtest compile pending edits before applying them. Inspect **Console** for runtime errors with the entity, resource and callback name.

## Connect two objects

Create another behaviour and attach it to a second entity.

```lua
local Receiver = {}

function Receiver:Follow(isUp, actor)
  self.entity:Set("active", isUp)
  print("Received", actor, isUp)
end

return Receiver
```

On the first entity expand **Signals → Connect signal**, enter `moved`, choose the receiver and enter `Follow`. Playtest the first object and open the console. Each enabled attachment implementing that method on the target receives the event. At runtime `entity:Connect(name, fn)` returns a disconnect function. The engine removes subscriptions when their owner is destroyed.

## Lifecycle and API

Each attachment evaluates its source with a fresh environment and must return a table. The engine prepares the hierarchy and wires, runs `OnReady` parent first, then calls `OnEnable` on active instances. Only declared `OnFixedUpdate(dt)` and `OnUpdate(dt)` methods are scheduled. The fixed step is 1/60 second. Disabled instances skip ticks and signals. Removal calls `OnDisable` if active and then `OnDestroy`, children first. Timers are cancelled on destruction.

| API | Behaviour |
| --- | --- |
| `self.entity.id`, `self.props`, `self.world` | Owner ID, local properties and world API |
| `entity:Parent()`, `entity:Child(name)` | Resolve hierarchy references |
| `entity:Position()`, `entity:SetPosition(x,y,z)` | World-space position, including parent transforms |
| `entity:Get(key)`, `entity:Set(key,value)` | Name, mesh, clip, active, enabled, collider radius, trigger radius or light colour. Use lowercase keys |
| `entity:DeclareSignal(name)`, `entity:HasSignal(name)` | Declare and inspect local signals |
| `entity:Connect(name,fn)`, `entity:EmitSignal(name,...)` | Listen or send on a specific entity |
| `World.Find(idOrName)`, `World.Nearby(x,z,radius)` | Find an entity or list nearby enabled IDs |
| `World.Create(name,x,y,z)`, `entity:Destroy()` | Create or remove at the next fixed boundary |
| `World.Terrain(x,z)` | Height y, normal, slope in degrees, material ID, waterDepth, cell i and j, and chunk. Missing outside the grid |
| `World.Zone()`, `World.Resource(key)`, `World.Transition(key)` | Read zone identity, resolve a resource ID and request travel |
| `Clock.now()`, `Clock.after(seconds,fn)`, `Clock.every(seconds,fn)`, `Clock.cancel(id)` | Simulation time and instance-owned timers |
| `World.Log(...)`, `print(...)` | Development console |
| `GUI.define`, `GUI.open`, `GUI.close` | Existing declarative UI bindings with viewport anchors and modal support |

Built-in signals include `interacted`, `entered` and `exited`. The latter two track the runtime player against an entity's trigger radius. Project code has no direct engine bindings for host files, editor commands or raw Three objects. Run trusted Lua only. The in-process interpreter is shared and is unsuitable for hostile code.
