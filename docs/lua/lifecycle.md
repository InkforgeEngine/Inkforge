# Lifecycle & modules

Every script in a zone or shared library carries optional `kind` and `audience` metadata so Inkforge knows **when** and **where** to run it.

## Script kinds

| `kind` | When it runs | Typical job |
| --- | --- | --- |
| `init` | **Before** entity behaviours attach (`init.lua` first, then alphabetical) | Register vitals, world events, dialogue actions, chat & admin commands |
| `behaviour` *(default)* | Attached to entities (`OnReady`, `OnEnable`, `OnDisable`, `OnDestroy`, `OnUpdate`, `OnFixedUpdate`) | Props, doors, signals, NPC AI hooks, `Net.Expose` |
| `main` | **After** entity behaviours attach (`main.lua` first, then alphabetical) | World-level wiring, timers, player join/leave hooks |
| `module` | Loaded on demand with `require("path.Module")` | Reusable libraries and RPG item/power callback modules |

## Running one codebase everywhere (`ServerOnly` / `ClientOnly`)

| Mode | Where | `audience: server` | `audience: client` | `audience: shared` | `ServerOnly(fn)` | `ClientOnly(fn)` |
| --- | --- | --- | --- | --- | --- | --- |
| `server` | Dedicated game server | Runs | Skipped | Runs | Runs | Skipped |
| `client` | Multiplayer client | Stripped before download | Runs | Runs | Skipped | Runs |
| `standalone` | Studio Playtest | Runs | Runs | Runs | Runs | Runs |

```lua
ServerOnly(function()
  -- Runs on dedicated game servers AND Studio Playtest.
  Chat.RegisterCommand("who", function(sender)
    local players = World.Query({ radius = 1000, kind = "player" }) or {}
    Chat.Send(sender, "Adventurers nearby: " .. tostring(math.max(1, #players)), "system")
  end)
end)

ClientOnly(function()
  -- Runs on remote multiplayer clients AND Studio Playtest.
  GUI.SetHud({ vitals = true, target = true })
end)
```

## Boot & teardown order

1. Bundled standard library (`lib.*`, `core.*`, `engine.*`) is registered.
2. Eligible zone `module` scripts are registered.
3. `init` scripts run (`OnInit()` if returned).
4. Entity `behaviour` scripts attach and wires connect; `OnReady()` and `OnEnable()` fire.
5. `main` scripts run (`OnInit()` if returned).
6. `World.OnReady(zoneId, zoneName)` fires.
7. In Studio Playtest, `OnPlayerJoined("player:local")` fires automatically.
8. On stop, reload or travel: `World.OnUnloading(zoneId)` fires in reverse order, sandboxes destroy, behaviours run `OnDisable()` → `OnDestroy()`, timers cancel and module caches clear.

## World hooks

World scripts (`init` / `main`) may return a table implementing `OnInit`, `OnWorldReady`, `OnWorldUnloading`, `OnPlayerJoined`, `OnPlayerLeft` or `OnTick` — or register listeners directly:

```lua
World.OnReady(function(zoneId, zoneName)
  print("Ready:", zoneId, zoneName)
end)

World.OnPlayerJoined(function(actorId)
  print("Joined:", actorId)
end)

World.OnUnloading(function(zoneId)
  print("Unloading:", zoneId)
end)
```

## Loading modules with `require`

`require` accepts dot or slash paths with or without `.lua`:

```lua
local Session = require("core.Session")
local CampUse = require("scripts/camp_use.lua")
```

Modules resolve from the per-simulation cache first, then eligible zone `module` scripts, then the bundled engine stdlib.

## Restricted scripts & integrity hashing

Scripts marked restricted (such as imported pack scripts or player-owned space scripts) do **not** receive `require()`, filesystem access, entity traversal or network bindings — they run inside a capability-limited environment with scalar properties, `Clock` timers, `print` and local entity signals.

At boot and load time, both client and server compute SHA-256 digests of loaded scripts in memory (`scriptDigests`) for inspection and future integrity checks. You do not need to manually copy script hashes into `gateways.json` or `realm.json`.
