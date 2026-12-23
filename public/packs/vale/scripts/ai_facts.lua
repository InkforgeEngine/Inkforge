-- public/packs/vale/scripts/ai_facts.lua
-- Pure read-only Lua fact provider for Amberwind Vale's sample forager.
-- Runs in the dedicated fact-provider environment (no World, Net, Clock,
-- require or mutable engine references). Returns a normalized number.

local Facts = {}

function Facts.foraging_urge(ctx)
  local agent = ctx and ctx.agent or {}
  local traits = agent.traits or {}
  local emotion = agent.emotion or {}
  local industrious = tonumber(traits.industrious) or 50
  local curiosity = tonumber(traits.curiosity) or 50
  local hp = tonumber(agent.hpRatio) or 1
  local stress = tonumber(emotion.stress) or 0
  local calm = 0
  for _, id in ipairs(agent.situations or {}) do
    if id == "vale_comfortable" then calm = calm + 1 end
  end
  local urge = (industrious * 0.55 + curiosity * 0.25) / 100
  urge = urge * (0.65 + math.max(0, math.min(1, hp)) * 0.35)
  urge = urge - math.max(0, math.min(1, stress)) * 0.2 - calm * 0.05
  if urge < 0 then urge = 0 end
  if urge > 1 then urge = 1 end
  return urge
end

return Facts
