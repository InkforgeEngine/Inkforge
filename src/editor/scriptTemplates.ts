import type { Properties, Script } from '../engine/scene';

export type ScriptTemplateId =
  | 'behaviour-interact'
  | 'behaviour-trigger'
  | 'behaviour-tick'
  | 'behaviour-blank'
  | 'init'
  | 'main'
  | 'server-main'
  | 'module';

export interface ScriptTemplate {
  id: ScriptTemplateId;
  label: string;
  description: string;
  defaultName: string;
  kind: 'behaviour' | 'init' | 'main' | 'module';
  audience: 'client' | 'server' | 'shared';
  source: string;
  defaults: Properties;
}

export const DEFAULT_LUA_TEMPLATE = `local Behaviour = {}

function Behaviour:OnReady()
  self.entity:Connect("interacted", function()
    print(self.props.message)
  end)
end

return Behaviour`;

export const TRIGGER_LUA_TEMPLATE = `local Trigger = {}

function Trigger:OnReady()
  self.entity:Connect("entered", function(actorId)
    World.Log("Entered trigger: " .. tostring(actorId))
  end)
  self.entity:Connect("exited", function(actorId)
    World.Log("Exited trigger: " .. tostring(actorId))
  end)
end

return Trigger`;

export const TICK_LUA_TEMPLATE = `local TickBehaviour = {}

function TickBehaviour:OnReady()
  self.elapsed = 0
end

function TickBehaviour:OnUpdate(dt)
  self.elapsed = self.elapsed + dt
end

return TickBehaviour`;

export const BLANK_BEHAVIOUR_TEMPLATE = `local Behaviour = {}

function Behaviour:OnReady()
end

return Behaviour`;

export const INIT_TEMPLATE = `-- init.lua: Runs before entities and behaviours initialize.
local Init = {}

function Init:OnInit()
  -- Register definitions, AI situations, dialogue pools, items, or stats here.
end

return Init`;

export const MAIN_TEMPLATE = `-- main.lua: World-level entry point (shared across server & client).
local Main = {}

function Main:OnWorldReady(zoneId, zoneName)
  ServerOnly(function()
    local Session = require("core.Session")
    Session.Init()
  end)
  ClientOnly(function()
    World.Log("Client ready in " .. tostring(zoneName))
  end)
end

function Main:OnPlayerJoined(actorId)
  ServerOnly(function()
    World.Log("Joined: " .. tostring(actorId))
  end)
end

function Main:OnWorldUnloading(zoneId)
  local Session = require("core.Session")
  Session.Shutdown()
end

return Main`;

export const MODULE_TEMPLATE = `local Module = {}

function Module.Hello(name)
  return "Hello, " .. tostring(name or "world")
end

return Module`;

export const SCRIPT_TEMPLATES: readonly ScriptTemplate[] = [
  {
    id: 'behaviour-interact',
    label: 'Interact Behaviour',
    description: 'Responds when a player interacts with the entity.',
    defaultName: 'new_behaviour',
    kind: 'behaviour',
    audience: 'client',
    source: DEFAULT_LUA_TEMPLATE,
    defaults: { message: 'Hello' },
  },
  {
    id: 'behaviour-trigger',
    label: 'Trigger Zone',
    description: 'Handles entered / exited proximity trigger signals.',
    defaultName: 'trigger_zone',
    kind: 'behaviour',
    audience: 'server',
    source: TRIGGER_LUA_TEMPLATE,
    defaults: {},
  },
  {
    id: 'behaviour-tick',
    label: 'Tick Behaviour',
    description: 'Runs every simulation step with OnUpdate(dt).',
    defaultName: 'tick_behaviour',
    kind: 'behaviour',
    audience: 'server',
    source: TICK_LUA_TEMPLATE,
    defaults: {},
  },
  {
    id: 'behaviour-blank',
    label: 'Blank Behaviour',
    description: 'Minimal behaviour table with an empty OnReady hook.',
    defaultName: 'behaviour',
    kind: 'behaviour',
    audience: 'client',
    source: BLANK_BEHAVIOUR_TEMPLATE,
    defaults: {},
  },
  {
    id: 'init',
    label: 'Init Script',
    description: 'Runs before entities and behaviours initialize.',
    defaultName: 'init.lua',
    kind: 'init',
    audience: 'shared',
    source: INIT_TEMPLATE,
    defaults: {},
  },
  {
    id: 'main',
    label: 'Main Entry',
    description: 'World-level entry point shared across server and client.',
    defaultName: 'main.lua',
    kind: 'main',
    audience: 'shared',
    source: MAIN_TEMPLATE,
    defaults: {},
  },
  {
    id: 'server-main',
    label: 'Server Main',
    description: 'Server-only world entry point under server/.',
    defaultName: 'server/main.lua',
    kind: 'main',
    audience: 'server',
    source: MAIN_TEMPLATE,
    defaults: {},
  },
  {
    id: 'module',
    label: 'Module',
    description: 'Reusable Lua module loaded with require().',
    defaultName: 'lib/Module.lua',
    kind: 'module',
    audience: 'shared',
    source: MODULE_TEMPLATE,
    defaults: {},
  },
];

export function getScriptTemplate(id: ScriptTemplateId): ScriptTemplate {
  return SCRIPT_TEMPLATES.find((t) => t.id === id) ?? SCRIPT_TEMPLATES[0];
}

export function buildScriptFromTemplate(
  template: ScriptTemplate,
  audience?: 'client' | 'server' | 'shared',
): Script {
  return {
    source: template.source,
    defaults: structuredClone(template.defaults),
    kind: template.kind,
    audience: audience ?? template.audience,
  };
}
