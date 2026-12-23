# Lua scripting

Inkforge gives you a **PascalCase** Lua API for entity behaviours, world lifecycle scripts, reusable modules, chat commands, RCON commands, networking and gameplay systems.

One codebase can power both **Studio Playtest** and **dedicated multiplayer servers**.

## What you can write

- **[Lifecycle & modules](/lua/lifecycle)** — `init`, `main`, `behaviour` and `module` scripts, `require()`, `ServerOnly`/`ClientOnly`, world hooks and safe teardown.
- **[Entities, world & signals](/lua/world)** — moving/animating entities, wiring signals, querying terrain/support/LOS, spawning prefabs, navigation, timers, audio and feedback UI.
- **[Gameplay systems & chat](/lua/gameplay)** — dual-scope `PlayerData`, `GameKeys`, `Conditions`, `Sandbox`, `Chat.RegisterCommand`, and bundled `core.*` / `lib.*` modules.
- **[Networking & permissions](/lua/networking)** — paired client/server behaviours, `Net.Expose`, replicated `ServerProperties`, channels, `Access.Can` and `Admin.RegisterCommand`.

## Quick example

Attach a behaviour to any model in **F2 → Lua**, click **+**, name it `Lift.lua`, set **Property defaults** to `{"distance": 1.5, "label": "Lift"}`, and press **Playtest**:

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

The Inspector reads property defaults without executing Lua — numbers, strings and booleans can all be overridden per entity instance.
