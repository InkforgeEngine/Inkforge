-- Server/example/gameplay/ProgrammableTerminal.lua
-- Example entity hosting an isolated, instruction-budgeted user script sandbox.

local Terminal = {}

local DEFAULT_USER_PROGRAM = [[
local count = (memory.get("count") or 0) + 1
memory.set("count", count)
print("Boot #" .. tostring(count))

function OnPulse(msg)
  local n = (memory.get("pulses") or 0) + 1
  memory.set("pulses", n)
  print("Pulse " .. tostring(n) .. ": " .. tostring(msg))
  signals.emit("terminal_pulse", n)
end
]]

function Terminal:OnReady()
  ServerOnly(function()
    local sb = Sandbox.Create({
      id = "term_" .. self.entity:GetId(),
      ownerEntityId = self.entity:GetId(),
      instructionsPerSlice = 2000,
      maxInstructions = 20000,
      maxMemoryEntries = 32,
      maxLogLines = 50,
    })
    sb:AttachEntitySignals(self.entity)
    sb:Load(self.props.program or DEFAULT_USER_PROGRAM, "terminal")
    self.sandboxId = sb:GetId()

    self.entity:Connect("interacted", function(actorId)
      local vm = Sandbox.Get(self.sandboxId)
      if vm then vm:Call("OnPulse", actorId) end
    end)
  end)
end

function Terminal:OnDestroy()
  if self.sandboxId then Sandbox.Destroy(self.sandboxId) end
end

return Terminal
