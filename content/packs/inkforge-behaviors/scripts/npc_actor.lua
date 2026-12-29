-- behaviors:scripts/npc_actor
-- Reusable configurable NPC interaction & animation behavior.
-- Plays a semantic animation state via PlayAnimationState (returns to locomotion on complete),
-- optionally faces the interacting actor, starts Dialogue, sends greeting text, and syncs Journal.

local Session = require("core.Session")
local Dialogue = require("core.Dialogue")
local ActorMeta = require("core.ActorMeta")
local Journal = require("core.Journal")

local NpcActor = {}

local function strProp(props, key, fallback)
    local v = props and props[key]
    if type(v) == "string" then return v end
    return fallback
end

local function numProp(props, key, fallback)
    local v = tonumber(props and props[key])
    if v ~= nil then return v end
    return fallback
end

local function boolProp(props, key, fallback)
    if props and props[key] ~= nil then return props[key] == true end
    return fallback
end

function NpcActor:OnReady()
    local p = self.props
    self._interactLabel = strProp(p, "interactLabel", "Greet")
    self._animState = strProp(p, "animState", "wave")
    self._animLoop = boolProp(p, "animLoop", false)
    self._animDuration = math.max(0, numProp(p, "animDuration", 1.5))
    self._faceActor = boolProp(p, "faceActor", true)
    self._dialogueId = strProp(p, "dialogueId", "")
    self._greetingText = strProp(p, "greetingText", "")
    self._loreKey = strProp(p, "loreKey", "")

    self.entity:DeclareSignal("greeted")
    self.entity:SetInteractions({ { id = "interact", label = self._interactLabel } })
    self.entity:Connect("interacted", function(actor)
        self:OnInteract(actor)
    end)
end

function NpcActor:OnInteract(actor)
    if not Session.IsAuthoritative() then return end

    if self._faceActor and type(actor) == "string" and actor ~= "" and World.GetActorPosition then
        local pos = World.GetActorPosition(actor)
        if pos then
            self.entity:FacePoint(pos.x, pos.z)
        end
    end

    if self._animState ~= "" then
        local opts = {
            loop = self._animLoop,
            onComplete = "return",
            restart = true,
        }
        if self._animDuration > 0 then
            opts.durationSec = self._animDuration
        end
        self.entity:PlayAnimationState(self._animState, opts)
    end

    if self._greetingText ~= "" and type(actor) == "string" and actor ~= "" then
        Chat.Send(actor, self._greetingText, "say", self.entity:GetName())
    end

    if self._loreKey ~= "" and type(actor) == "string" and actor ~= "" then
        ActorMeta.SetLoreKey(actor, self._loreKey, true)
        Journal.Sync(actor)
    end

    if self._dialogueId ~= "" and type(actor) == "string" and actor ~= "" and Dialogue and Dialogue.Start then
        Dialogue.Start(actor, self._dialogueId)
    end

    self.entity:EmitSignal("greeted", actor or "")
end

return NpcActor
