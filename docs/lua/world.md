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

| API                                                                                        | Description                                                                                             |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `self.entity.id`, `self.props`                                                             | Entity ID and overridden property defaults                                                              |
| `entity:Parent()`, `entity:Child(name)`, `entity:GetChildren()`                            | Navigate the scene hierarchy                                                                            |
| `entity:Position()`, `entity:SetPosition(x, y, z)`                                         | World-space position                                                                                    |
| `entity:GetYaw()`, `entity:SetYaw(deg)`, `entity:FacePoint(x, z)`, `entity:FaceEntity(id)` | Facing control                                                                                          |
| `entity:GetPitch()`, `SetPitch(deg)`, `GetRoll()`, `SetRoll(deg)`, `GetScale()`, `SetScale(value)` | Authoritative local rotation and positive uniform scale controls |
| `entity:Get(key)`, `entity:Set(key, value)`                                                | Read/write lowercase properties (`name`, `mesh`, `clip`, `active`, `enabled`, etc.)                     |
| `entity:SetInteractions(list)`, `entity:GetInteractions()`                                 | Dynamically change the `[E]` interaction prompt options                                                 |
| `entity:PlayAnimation(clip, opts)`, `entity:StopAnimation()`                               | Play or stop a Yam model clip                                                                           |
| `entity:GetFaction()`, `entity:SetFaction(id)`                                             | Read or assign faction membership                                                                       |
| `entity:SetNpcArchetype(id)`                                                               | Apply an RPG NPC archetype at runtime                                                                   |
| `entity:Destroy()`                                                                         | Remove the entity at the next fixed boundary                                                            |
| `World.Find(idOrName)`, `World.GetEntity(id)`                                              | Look up entities                                                                                        |
| `World.Nearby(x, z, radius)`                                                               | Quick horizontal radius scan                                                                            |
| `World.Query(opts)`                                                                        | Filtered spatial query (`x`, `y`, `z`, `radius`, `faction`, `hostileTo`, `tag`, `npc`, `kind`, `limit`) |
| `World.Los(from, to, clearance)`                                                           | Line-of-sight check against terrain and structural geometry                                             |
| `World.Terrain(x, z)`                                                                      | Ground `y`, `normal`, `slope`, `material`, `waterDepth`, cell and chunk                                 |
| `World.Support(x, y, z)`                                                                   | Supporting floor height under feet `y` (handles stacked floors)                                         |
| `World.GetActorPosition(actorId)`, `World.GetActorFacing(actorId)`                         | Authoritative actor transform                                                                           |
| `World.CountOwned(actorId, prefab)`                                                        | Count live runtime prefabs owned by an actor                                                            |
| `World.Zone()`, `World.Transition(key)`                                                    | Zone metadata and local travel trigger                                                                  |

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

## Navigation

NPCs and other entities can walk to a point or chase a live entity through the zone's navigation service. Requests are authoritative-only (a client-side script gets `false` / `nil`), respect the navigation scheduler, and never generate nav tiles synchronously from Lua — the path is built asynchronously over subsequent ticks.

| API                                     | Description                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| `entity:NavigateTo(x, y, z)`            | Walk to a world point. Returns `true` when the intent was accepted                   |
| `entity:NavigateToEntity(target)`       | Approach a live entity (id string or entity reference). Returns `true` when accepted |
| `entity:StopNavigation()`               | Cancel the active intent. Returns `true` when a moving/pending intent was cancelled  |
| `entity:GetNavigationState()`           | Snapshot of the entity's navigation state, or `nil` when it has none                 |
| `World.FindReachableNear(x, z, radius)` | Sample a point proven reachable near `(x, z)`; returns `x, y, z` or `nil`            |

Movement follows the entity's movement profile (default `human`) and is resolved by the engine's authoritative simulation. Replanning, stuck recovery, separation and partial-path continuation are handled by the engine; scripts only submit and observe intents.

Navigation intents are owned by either `'lua'` (requests from scripts) or `'ai'` (NPC AI movement). Lua navigation requests take precedence over AI movement for that entity: an active Lua-owned intent is never overwritten by AI decisions, while a Lua request replaces an AI-owned intent. AI locomotion also respects `useBuiltInLocomotion: false` — with built-in locomotion disabled the AI submits no nav intents and never touches a Lua-issued intent.

`GetNavigationState()` returns a table with:

| Field                | Description                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `entityId`          | Entity id the navigation state belongs to                                                  |
| `status`             | `'idle'`, `'pending'`, `'moving'`, `'arrived'`, `'failed'` or `'cancelled'`               |
| `intentKind`        | Intent kind (`'point'` or `'entity'`)                                                     |
| `destination`        | Current resolved destination `{ x, y, z }`                                                |
| `targetEntityId`     | Live target entity id for entity intents (`nil` for point intents)                        |
| `profile`            | Movement profile name used for the intent (e.g. `'human'`)                                |
| `remainingWaypoints` | Number of waypoints left in the current path                                              |
| `waypoint`           | Active waypoint index                                                                     |
| `stopDistance`       | Stop distance configured for the intent                                                    |
| `failureReason`      | `'unreachable'`, `'obstructed'`, `'displaced'`, `'no-data'` or `'budget'` after a failure |
| `replans`            | Replans performed for this intent                                                         |
| `requests`           | Path requests issued for this intent                                                      |

`World.FindReachableNear(x, z, radius)` returns a point within `radius` of `(x, z)` that is **proven reachable** from `(x, z)` by the navigation query's path verification. It returns `nil` while the navigation data is still pending generation or the sample is inconclusive — never a merely standable guess. To verify a specific target can actually be reached by an entity, call `NavigateTo` and watch for `navigation.arrived` / `navigation.failed`: navigation requests prove reachability when a path is requested.

### Navigation signals

Connect to the built-in signals emitted by the navigation service:

```lua
self.entity:Connect("navigation.arrived", function(x, y, z)
  print("Arrived at", x, y, z)
end)
self.entity:Connect("navigation.failed", function(reason)
  print("No route:", reason)
end)
self.entity:Connect("navigation.interrupted", function()
  print("Navigation cancelled")
end)
```

- `navigation.arrived` — arrives with the world position `(x, y, z)` where the entity actually arrived (its position at arrival), not the requested destination
- `navigation.failed` — arrives with a `reason` string: `'unreachable'`, `'obstructed'`, `'displaced'`, `'no-data'` or `'budget'` (`'budget'` means the constrained search could not resolve within the navigation scheduler's limits)
- `navigation.interrupted` — fired when an active intent is cancelled via `StopNavigation()`

### Example: patrol between two posts

```lua
-- Patrol between two posts; replan handled by the engine.
local Guard = {}
function Guard:OnReady()
  self.posts = { { x = 20, y = 0, z = 20 }, { x = 40, y = 0, z = 20 } }
  self.next = 1
  self.entity:Connect("navigation.arrived", function()
    self.next = self.next == 1 and 2 or 1
    local p = self.posts[self.next]
    self.entity:NavigateTo(p.x, p.y, p.z)
  end)
  self.entity:Connect("navigation.failed", function(reason)
    print("Giving up on this post:", reason)
  end)
  local p = self.posts[self.next]
  self.entity:NavigateTo(p.x, p.y, p.z)
end
return Guard
```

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
