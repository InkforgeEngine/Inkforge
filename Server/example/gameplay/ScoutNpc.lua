-- Server/example/gameplay/ScoutNpc.lua
-- Example autonomous NPC behaviour hooked into Inkforge's Utility AI & Narrative bridge.

local NpcBridge = require("core.NpcBridge")

local ScoutNpc = {}

function ScoutNpc:OnReady()
  ServerOnly(function()
    if not self.entity:HasTag("npc:scout") then
      self.entity:AddTag("npc:scout")
    end
    if not self.entity:HasAi() then
      self.entity:EnableAi({
        role = "scout",
        dialogueRole = "any",
        socialId = "npc:scout",
        sightRadius = 20,
        hearingRadius = 30,
        moveSpeed = 3.5,
      })
    end
    self.entity:Connect("interacted", function(actorId)
      NpcBridge.AddRelationship(actorId, self.entity, 1)
      NpcBridge.NotifyInteraction(actorId, self.entity, { kind = "player_greet" })
    end)
  end)
end

function ScoutNpc:OnAiCandidates(ctx)
  for _, actorId in ipairs(World.GetPlayers()) do
    NpcBridge.SuggestNarrativeCandidates(ctx, actorId, { eventTag = "social" })
  end
end

function ScoutNpc:OnAiDecision(ctx)
  if ctx.action.actionId == "FleeDanger" and self.entity:HasTag("fearless") then
    ctx:OverrideAction("Idle", "Hold Ground", { duration = 2.0 })
  end
end

function ScoutNpc:OnNpcSpeak(ctx)
  World.Log("[" .. tostring(ctx.tone) .. "] " .. tostring(ctx.speakerName) .. ": " .. tostring(ctx.text))
end

return ScoutNpc
