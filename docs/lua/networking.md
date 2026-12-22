# Networking & permissions

Attach paired `audience: "server"` and `audience: "client"` behaviours to the same entity to replicate methods, state and properties across a multiplayer realm.

## Exposing methods & replicated properties

```lua
-- signal.server.lua (or shared declaration)
Net.Expose({
  Slot = 0,
  ServerMethods = { Toggle = {} },
  ClientMethods = { Changed = { STRING } },
  ServerProperties = { lit = BOOL },
})

local Signal = {}

function Signal:Toggle(sender)
  if not Access.Can(sender, "vale.signals.toggle") then
    return
  end
  local nextLit = not Net.Get("lit")
  Net.Set("lit", nextLit) -- persisted in data/<world-id>/properties.sqlite & replicated
  Net.CallAll("Changed", nextLit and "lit" or "dark")
end

return Signal
```

Supported RPC types are `BOOL`, `INT`, `FLOAT` and `STRING` (up to 1,024 bytes). Declared `ServerProperties` persist automatically across restarts and reloads under `data/<world-id>/properties.sqlite`.

## Useful networking helpers

- `Net.Side` — `"server"` or `"client"`.
- `Net.Set(name, value)` / `Net.Get(name)` — server-authoritative replicated property access; listen to updates with `OnProperty(name, value)`.
- `Net.Player(sender)` — inspect the authenticated player identity.
- `Net.Teleport(sender, x, z)` — move a player authoritatively within the zone.
- `Net.Travel(sender, key)` — transfer a player to another zone or server node.
- `Net.Channel(name)` — JSON-compatible events and single-response requests (`On`, `Emit`, `Request`, capped at 8 KiB / 12 levels). Incoming client events must be listed in the zone's `channels` allowlist in `realm.json`.

## Enforcing realm permissions in Lua

Always check the engine-supplied authenticated `sender`:

```lua
function Door:Open(sender)
  if not Access.Can(sender, "castle.gates.open") then
    return
  end
  Net.Set("open", true)
end

function Altar:Bless(sender)
  if not Access.HasRole(sender, "cleric") then
    return
  end
  -- grant blessing
end
```

Permission keys are arbitrary strings — you never have to hardcode role names inside the engine.

## Registering RCON admin commands

Separate from player `/chat` commands, authoritative server scripts can register administrative commands executable from the **Realm Administration → Console & Logs** tab (or `POST /admin/console`):

```lua
Admin.RegisterCommand("spawnboss", function(ctx, args, rawArgs)
  local prefab = args[1] or "briar_wolf"
  local id = World.SpawnPrefab(prefab, { x = 32, y = 12, z = 24 })
  ctx.reply(id and ("Spawned " .. prefab) or "Spawn failed")
end, {
  description = "Spawn a boss entity in this zone",
  usage = "<prefab>",
  permission = "gm.spawn",
})
```

Each command checks `permission` against the caller's live RBAC grants and returns structured output lines to the console.
