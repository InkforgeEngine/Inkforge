# Entities, world & signals

Each behaviour script returns a table with optional lifecycle callbacks: `OnReady`, `OnEnable`, `OnDisable`, `OnDestroy`, `OnFixedUpdate(dt)` (60 Hz) and `OnUpdate(dt)`. Only declared update callbacks are scheduled.

## Connecting two objects with signals

Emit a signal from one object:

```lua
local Button = {}

function Button:OnReady()
  self.entity:DeclareSignal("pressed")
  self.entity:Connect("interacted", function(actor)
    self.entity:EmitSignal("pressed", true, actor)
  end)
end

return Button
```

Receive it on another:

```lua
local Lamp = {}

function Lamp:Toggle(isOn, actor)
  self.entity:Set("active", isOn)
  print("Lamp toggled by", actor, isOn)
end

return Lamp
```

Wire `pressed` → **Lamp** → `Toggle` under **Scene → Signals → Connect signal**. Built-in entity signals include `interacted` (passed `(actor, actionId)`), `entered` and `exited` (for entities with a trigger radius).

## Common entity & world APIs

| API | Description |
| --- | --- |
| `self.entity.id`, `self.props` | Entity ID and overridden property defaults |
| `entity:Parent()`, `entity:Child(name)`, `entity:GetChildren()` | Navigate the scene hierarchy |
| `entity:Position()`, `entity:SetPosition(x, y, z)` | World-space position |
| `entity:GetYaw()`, `entity:SetYaw(deg)`, `entity:FacePoint(x, z)`, `entity:FaceEntity(id)` | Facing control |
| `entity:Get(key)`, `entity:Set(key, value)` | Read/write lowercase properties (`name`, `mesh`, `clip`, `active`, `enabled`, etc.) |
| `entity:SetInteractions(list)`, `entity:GetInteractions()` | Dynamically change the `[E]` interaction prompt options |
| `entity:PlayAnimation(clip, opts)`, `entity:StopAnimation()` | Play or stop a Yam model clip |
| `entity:GetFaction()`, `entity:SetFaction(id)` | Read or assign faction membership |
| `entity:SetNpcArchetype(id)` | Apply an RPG NPC archetype at runtime |
| `entity:Destroy()` | Remove the entity at the next fixed boundary |
| `World.Find(idOrName)`, `World.GetEntity(id)` | Look up entities |
| `World.Nearby(x, z, radius)` | Quick horizontal radius scan |
| `World.Query(opts)` | Filtered spatial query (`x`, `y`, `z`, `radius`, `faction`, `hostileTo`, `tag`, `npc`, `kind`, `limit`) |
| `World.Los(from, to, clearance)` | Line-of-sight check against terrain and structural geometry |
| `World.Terrain(x, z)` | Ground `y`, `normal`, `slope`, `material`, `waterDepth`, cell and chunk |
| `World.Support(x, y, z)` | Supporting floor height under feet `y` (handles stacked floors) |
| `World.GetActorPosition(actorId)`, `World.GetActorFacing(actorId)` | Authoritative actor transform |
| `World.CountOwned(actorId, prefab)` | Count live runtime prefabs owned by an actor |
| `World.Zone()`, `World.Transition(key)` | Zone metadata and local travel trigger |

## Spawning prefabs at runtime

Instantiate full authored prefabs (hierarchies, colliders, animations, NPC archetypes, interactions, scripts and remapped internal wires) straight from Lua:

```lua
local id = World.SpawnPrefab("briar_wolf", {
  x = 42,
  y = 12,
  z = 18,
  yaw = 90,
  owner = actor,            -- optional ownership tracking
  ttlSeconds = 1800,        -- optional auto-despawn on inactivity
  maxPerOwner = 1,          -- optional per-owner cap
  validatePlacement = true, -- checks slope & clear ground
  persist = false,          -- transient by default; true opts into saving
})
```

`World.Spawn` is an alias for `World.SpawnPrefab`.

## Timers, audio & feedback

```lua
-- Simulation-bound timers (auto-cancelled when the entity is destroyed)
local id = Clock.after(2.5, function()
  print("Delayed hello at", Clock.now())
end)

local loop = Clock.every(5.0, function()
  print("Heartbeat")
end)
Clock.cancel(loop)

-- Floating combat/info text and Web Audio feedback
GUI.Feedback("Obtained Briar Wolf Pelt", { kind = "info", actorId = killer })
Audio.PlayTone(520, 0.22, { type = "triangle", volume = 0.08 })
```

For `Tasks`-style millisecond timers, `Tasks.SetTimeout(fn, ms)`, `Tasks.SetInterval(fn, ms)`, `Tasks.OnTick(fn)` and `Tasks.Cancel(id)` wrap `Clock`.
