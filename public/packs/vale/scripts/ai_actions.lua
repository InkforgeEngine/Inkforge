-- public/packs/vale/scripts/ai_actions.lua
-- Sample authoritative Lua action callbacks referenced by Amberwind Vale AI
-- action steps. Completion is bounded by the action runner and execution identity.

local Actions = {}

function Actions.forage_berries(ctx)
  if not ctx or not ctx.agentId or not ctx.targetEntityId then
    return false
  end
  ctx:Done()
  return true
end

function Actions.call_of_vale(ctx)
  if not ctx or not ctx.agentId then
    return false
  end
  ctx:Done()
  return true
end

return Actions
