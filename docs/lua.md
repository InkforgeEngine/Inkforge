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
| `World.Terrain(x,z)` | Height y, normal, slope in degrees, material ID, waterDepth, cell i and j, and chunk. Missing outside the grid or without a heightfield |
| `World.Support(x,y,z)` | Supporting floor height or `nil`. Pass the actor’s feet Y to distinguish stacked floors. |
| `World.Zone()`, `World.Resource(key)`, `World.Transition(key)` | Read zone identity (including optional `dimension` preset), resolve a resource ID and request travel |
| `Clock.now()`, `Clock.after(seconds,fn)`, `Clock.every(seconds,fn)`, `Clock.cancel(id)` | Simulation time and instance-owned timers |
| `World.Log(...)`, `print(...)` | Development console |
| `GUI.define`, `GUI.open`, `GUI.close` | Existing declarative UI bindings with viewport anchors and modal support |

Built-in signals include `interacted`, `entered` and `exited`. The latter two track the runtime player against an entity's trigger radius. Project code has no direct engine bindings for host files, editor commands or raw Three objects. Run trusted Lua only. The in-process interpreter is shared and is unsuitable for hostile code.

## Realm permissions

In approved server behaviours, check `Access.Can(sender, "vale.housing.place")` before changing a protected object. Use the engine-supplied sender of a method or channel event. `Access.HasRole(sender, "builder")` reports group membership. An account may have a role and still be denied a particular action. See [realm access](../Server/README.md#roles-and-permissions) for assignment, overrides and Lua examples.

## Restricted behaviours

The Lua panel's **Execution side** controls where project code runs. Client simulation skips server scripts. The [game server](../Server/README.md#lua-networking) runs reviewed server attachments in a separate VM for each zone. The guide shows paired behaviours, typed calls, replicated properties and channel requests. Only client projections belong in the public build.

A [pack script](../examples/beacons/pulse.lua) starts disabled. Review the source, apply any changes and tick **Allow in playtest** to try it. This requires both script editing and developer execution rights. Approval is local to the open document and exact source text. Changing the text invalidates the approval for that version. Author saves and published revisions never carry approvals.

Restricted behaviours can use scalar properties, lifecycle callbacks, print, World.Log, Clock and signals on their own entity. They can read and set their own boolean active flag. They have no entity traversal, world creation, movement, GUI, editor, filesystem, process or network binding. Signal arguments entering restricted callbacks must be scalar. Restricted code cannot signal a privileged callback directly. Each instance allows 32 connection registrations and eight pending timers, with a 50 ms minimum delay.

The host supplies an independent allowRestricted callback in the simulation execution context. Default policy denies restricted scripts. Build rights, a valid hash and a downloaded file do not authorize execution. The shared Lua VM has no hard CPU or memory isolation. Run only reviewed code until a separate execution boundary and resource budgets are available.
