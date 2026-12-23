# AI authoring & runtime

Inkforge's AI system is an independent entity capability. An AI-enabled entity does not need an RPG class or NPC archetype, and an ordinary prop can expose affordances without carrying AI. Behaviour packages, personalities, actions, considerations, situations and affordance definitions are authored as reusable AI resources in either the local zone or an attached shared library.

## AI workspace

Press <kbd>F2</kbd> in Studio and choose **AI** on the editor rail. The workspace uses the same Studio catalog conventions as the RPG workspace:

- **Affordances** contains **Channels** and **Profiles** views. Built-in channels are read-only; custom channels and profiles are authored in local or shared scope.
- **Behaviours** composes reusable action bindings with package weights, operational defaults, a default personality and optional situation membership.
- **Actions** contains the action editor with **Target**, **Eligibility**, **Scoring**, **Steps** and **Interruption** sections. Use **Considerations** inside the Actions area to manage reusable consideration definitions; they share the same editor and preview used for inline considerations.
- **Personalities** authors reusable trait bias profiles and variation. The preview rolls a representative sample using the runtime resolver without rerolling any persisted NPC.
- **Situations** authors reusable entry/exit conditions, priority, minimum duration, cooldown and enter/tick emotional appraisal.
- **Fact providers** authors pure read-only Lua fact definitions referencing a server/shared callback module and export.

Every area supports the **Local / Shared scope bar**, search, sorting, pagination, selection, bulk operations, create, duplicate, rename and delete with reference diagnostics. Engine-owned definitions in the `engine:` namespace are read-only; duplicate them into an authored scope to customise them.

The **Gameplay & AI** inspector section in **Scene** remains the primary place to apply AI to a specific entity. Buttons such as **Open behaviour**, **Open personality** and the profile-name link jump to the owning definition in the AI workspace; **Return to Scene** restores the previous selection.

## Affordances: channels and profiles

An affordance channel is a semantic property with a stable identifier and a normalised value in `[0, 1]`. Built-in channels are `curiosity`, `novelty`, `reward`, `gathering`, `comfort`, `danger`, `interaction` and `social`. Custom channels such as `warmth` or `nourishment` are authored alongside them.

An affordance profile is a sparse set of channel values. Entities can use:

- Direct values (`affordances`).
- A reusable profile (`affordanceProfile`).
- A profile plus local channel overrides.

Resolution is `profile values → direct entity values → explicit prefab overrides`. Explicit `0` is a real value and suppresses an inherited channel; removing a direct value restores inheritance; clearing a profile assignment has its own explicit semantics. No zero value is treated as absent.

### Scene workflow: configuring a campfire

1. Select an ordinary campfire entity in **Scene**.
2. In the Inspector's **Gameplay & AI** section, use **Affordances** and **+ Affordances** when the component is absent.
3. Add direct channel values, or assign an existing profile with **Affordance profile**.
4. If direct values already exist, assigning a profile asks whether to **Retain as overrides** or **Replace with profile values**; cancel leaves them untouched.
5. Adjust individual inherited values to create explicit overrides, or use the reset button beside a channel (title **Reset &lt;channel&gt; to inherited** for prefab overrides) to restore inheritance.
6. Use **+ Save as profile** to capture the current resolved configuration into a named profile in **This Zone** or an eligible attached shared library. The new profile is assigned to the entity and immediately available to other entities.

**Add channel** opens a searchable picker of available built-in and custom channels from the effective scope; **+ Create channel** creates a custom channel inline without leaving Scene. Click the assigned profile name to open its owning definition in the AI workspace. **Remove profile (keep direct)** clears the profile reference while preserving direct values; **Clear affordances** removes both profile assignment and direct values.

Prefabs use the same component. Assigning an affordance profile or direct value on a prefab source propagates to instances while preserving explicit instance overrides.

## Behaviours and personalities

A behaviour package names an ordered set of action bindings and weights:

```yaml
ai:
  behaviours:
    vale_forager:
      name: Vale Forager
      defaultPersonality: curious_forager
      defaults: { decisionCooldown: 2.2, softmaxTemperature: 9, sightRadius: 20, hearingRadius: 24, moveSpeed: 2.7 }
      actions:
        - { action: Idle }
        - { action: Wander, weight: 1.1 }
        - { action: ForageBerries, weight: 1.4 }
        - { action: SeekWarmth, weight: 1.0 }
        - { action: RestAtCampfire, weight: 0.9 }
        - { action: CallOfVale, weight: 0.6 }
        - { action: FleeDanger, weight: 1.2 }
      situations: [vale_comfortable]
```

Package weight of `0` excludes the action from candidate generation. Weights are multiplier semantics: a smaller positive package weight never makes a negative score more attractive; it scales the final action score consistently. Negative weights are rejected.

A personality profile controls trait biases (`greed`, `curiosity`, `industrious`, `courage`, `patience`, `teamwork`, each `-50..50`) and procedural **variation** (`0` deterministic, `1` standard spread). Trait rolls are stable per entity ID, and generated traits are persisted in the world's `npc_state` rather than rerolled on load or when previewing a profile.

Two agents can share one behaviour package and differ because of their personalities, emotional state, perceived opportunities or entity overrides. Conversely, one personality can be reused across different behaviours. Personality is not a behaviour package.

### Resolution order

Effective agent configuration is resolved in this order:

1. Engine defaults.
2. Behaviour package defaults and `defaultPersonality`.
3. RPG NPC archetype AI defaults (when an archetype is assigned).
4. Entity-level `ai` configuration.
5. Explicit ephemeral runtime overrides.

References distinguish absent (inherit) from explicit `null` (clear). An entity with `ai.enabled: true` and no RPG archetype is a complete AI agent. An entity with an archetype whose resolved config has AI disabled is not automatically activated just because it has an archetype.

### RPG archetype integration

In **F2 → RPG → NPC archetypes**, open an archetype's **AI & Personality** tab to enable AI, pick a **Default behaviour package** and **Default personality profile**, set perception/movement values and bias sliders. The archetype only references the independent AI definitions; it does not own them. Placed entities inherit these defaults and can override any field, including explicitly clearing the behaviour or personality reference.

## Actions

Select **AI → Actions** and create or edit an action. The action editor has five sections:

### Target

Choose a target form supported by the runtime: `self`, `entity` (`perceived` or `remembered`, with range and stop distance), `pointAroundSelf` (min/max radius), `memory` or `stimulus` (toward/away, tag filter, salience/intensity and offset). The editor shows only fields relevant to the selected form.

### Eligibility

Eligibility is a hard gate evaluated before utility scoring. Build conditions with **fact**, **operator**, **value**, `all`, `any`, `not` and `tag` clauses. Fact selection exposes categories such as agent, target, target alternatives, memory, world, situations, keys and Lua providers.

Missing facts never satisfy numeric comparisons or `!=`; explicit `false`, `0` and empty strings are real values where authored. An ineligible candidate cannot win merely because its base score is high.

### Scoring

Set a **Base score** and add considerations with **Add reusable consideration** or **Add inline consideration**. Each consideration can be a simple single-input term or an expandable composite term with normalized inputs, a response curve, weight and combination operator.

A reusable consideration can be saved from an inline definition with **Save as reusable consideration**; referenced instances can be opened directly. Consideration weight scales that consideration's contribution. Package action weight scales the action's final score and `0` excludes it; the two weights are distinct.

### Steps

**Ordered execution steps** run sequentially. Add up to 32 steps and reorder them with the up/down controls; duplicate, remove or change each step's kind. Supported kinds:

- `navigate` — destination `target` or `targetPoint`, optional `stopDistance`, `sampleNear`, timeout.
- `face` — toward `target` or `targetPoint`, optional yaw offset.
- `animate` — animation clip/state ID, optional duration, loop and await-completion flags. Awaited animations require a positive duration.
- `interact` — optional specific interaction ID. When an entity exposes multiple interactions, choose the intended ID; the runtime never picks an arbitrary one.
- `wait` — positive simulation-time duration.
- `lua` — callback module, export function, scalar arguments and timeout. Open the module in the existing Lua IDE from the field; no second embedded editor is required.

A typical composed action is `Navigate → Face → Animate → Interact → Wait`, or `Navigate → Face → Lua → Wait`. Completion, failure, timeout and cancellation are reported separately.

### Interruption

Configure whether another action may replace the current one, the **Switch score threshold** (hysteresis), **Reevaluation cadence**, optional **Action cooldown**, **Maximum duration** and **Cancellation condition**. Cancellation conditions are checked at a bounded cadence while the action is active, not every simulation tick.

`Allow interruption` permits replacement only when a newly selected action exceeds the current action score plus the threshold. A cancel condition interrupts immediately on the next bounded check. Normal action completion does not trigger reactive cancel conditions. This is how a crafting agent can abandon work to flee immediate danger without oscillating on small score changes.

## Considerations and response curves

A consideration combines normalized inputs:

1. Resolve each input fact or property.
2. Normalize it against its declared `[min, max]` range.
3. Apply the response curve.
4. Combine transformed responses with `sum`, `product`, `min` or `max`.
5. Apply the consideration weight.

Available inputs include traits, emotions, affordance channels, distance, health ratio, memory salience/age, authored facts and constants. Curves are `linear`, `inverse`, `threshold`, `power` and `smoothstep`.

Composite considerations make ordinary relationships declarative. Amberwind Vale's `ForageDrive` multiplies nourishment, industriousness and a Lua-derived foraging urge:

```yaml
ForageDrive:
  name: Forage Drive
  terms:
    - input: { source: affordance, channel: nourishment }
      range: [0, 1]
      curve: { type: linear }
    - input: { source: trait, trait: industrious }
      range: [0, 100]
      curve: { type: linear }
    - input: { source: fact, key: lua.vale_foraging_urge }
      range: [0, 1]
      curve: { type: smoothstep }
  operator: product
  weight: 55
```

The editor preview uses the canonical runtime evaluator. For a composite, sample all input values and inspect individual responses, the combined value and the weighted contribution. The preview runs without a live simulation and is distinct from captured runtime diagnostics.

## Situations

A behaviour package may list situation memberships; only listed situations are active for that agent when the list is present. Each situation supports entry and exit conditions (using the same condition builder), priority, minimum duration, cooldown, and emotional appraisal on enter and while active.

```yaml
vale_comfortable:
  name: Comfortable at Camp
  priority: 25
  minDuration: 1.2
  cooldown: 6
  when:
    any:
      - { fact: self.stress, op: '<=', value: 0.3 }
      - { fact: self.boredom, op: '>=', value: 0.45 }
  exit:
    all:
      - { fact: self.stress, op: '>=', value: 0.55 }
      - { fact: self.boredom, op: '<', value: 0.45 }
  appraisal:
    enter: { boredom: -0.08, excitement: 0.05 }
    tick: { stress: -0.01 }
```

## Lua extension contracts

### Execution callbacks

Lua action steps invoke a module/export on the authoritative simulation. The callback context exposes `agentId`, `targetEntityId`, `targetPoint`, `target` (`entityId` and `point`), `actionId`, `stepIndex`, `executionId` and scalar `args`.

```lua
-- public/packs/vale/scripts/ai_actions.lua
local Actions = {}

function Actions.forage_berries(ctx)
  if not ctx or not ctx.agentId or not ctx.targetEntityId then
    return false
  end
  ctx:Done()
  return true
end

return Actions
```

A callback may complete synchronously by returning, or asynchronously with [`ctx:Done(...)` / `ctx:Fail(reason)` / `ctx:Defer()`]. Deferred callbacks stay bounded by the step timeout and are tied to the unique execution/step token. A late `ctx:Done()` from a cancelled, timed-out or superseded execution cannot complete a newer step. Cancellation handlers registered with `ctx:OnCancel(fn)` run during cleanup.

Lua is the escape hatch for gameplay-specific steps; simple movement, facing, animation, interaction and waiting should use the built-in ordered steps.

### Fact providers

A fact provider definition names a server/shared **module**, an **export** function and a bounded **timeout (max 0.2 s)**. `AI → Fact providers` and consideration/condition pickers expose `lua.<provider-id>` as a fact key.

```lua
-- public/packs/vale/scripts/ai_facts.lua
local Facts = {}

function Facts.foraging_urge(ctx)
  local traits = (ctx and ctx.agent and ctx.agent.traits) or {}
  local industrious = tonumber(traits.industrious) or 50
  local hp = tonumber(ctx.agent.hpRatio) or 1
  return math.max(0, math.min(1, (industrious / 100) * (0.65 + hp * 0.35)))
end

return Facts
```

Fact providers run in a dedicated pure Lua environment containing only standard safe libraries (`math`, `table`, `string`, `utf8`), `Json`, and the bounded immutable `ctx` snapshot. There is no `World`, `Net`, `Clock`, `require`, host bridge, GUI or mutation API. Return a finite number, boolean, string (≤512 bytes) or `nil` for missing; tables/functions/non-finite numbers are rejected as invalid. Instruction budgets, bridge timeouts and per-decision call limits apply, and results are cached per agent/action/target within the decision context. They are not re-evaluated merely by polling diagnostics.

## Navigation ownership

AI navigation steps use the existing `NavDirector` and navigation intent ownership rules. Every AI request is owned as `ai`; Lua-owned requests are never overwritten by AI. If built-in locomotion is disabled (`useBuiltInLocomotion: false`), an agent does not submit AI movement intents and never takes over a Lua-controlled entity. Navigation failures are reported honestly (`unreachable`, `no-data`, `budget`, etc.) and temporary workload budget exhaustion is distinct from an actually unreachable target.

## Scene Inspector workflow

Select any entity in **Scene**:

1. **Gameplay & AI → Affordances** configures passive affordances as described above. This does not require Lua scripting permission for passive values when permitted by the remote authoring role.
2. **Gameplay & AI → NPC AI** (or **Override NPC AI** on an archetype entity) enables AI on an ordinary entity or overrides archetype AI. Pick a **Behaviour package** and **Personality profile** (optional), then set role, dialogue role, social ID, sight/hearing, movement profile/speed, decision cooldown, softmax temperature, variation, conspicuous flag and built-in locomotion.
3. Use **Open behaviour** / **Open personality** to edit the referenced resource in its owning local/shared scope. **Return to Scene** selects the original entity again.
4. In prefab instances, authored overrides are marked and can be reset per property; runtime movement or AI state never becomes an authored prefab override. **Edit source prefab** enters the prefab source editing context and propagates changes while preserving explicit instance overrides.

## Shared resources, prefabs and permissions

AI definitions live in the same local/shared resource model as the rest of the zone:

- Local definitions live in the zone's `ai` document and override same-ID shared definitions.
- Shared libraries are attached through the normal **Shared Libraries** workflow and owned by their library resource. Editing a shared definition updates that library, not a local shadow.
- Rename and delete operations are reference-aware across behaviours, actions, considerations, entities, prefabs, RPG archetypes and fact references. A destructive change that would invalidate another dependent shared scope is rejected with references reported instead of being silently published.
- Engine-owned `engine:*` definitions and reserved built-in channel IDs cannot be shadowed.
- Existing server-side authoring permissions apply. Passive affordance editing is distinct from executable AI configuration, which requires the normal script/world authoring grants. Private server AI definitions, callback modules and fact-provider scripts are excluded from published gameplay content.

## Diagnostics: local and hosted

AI diagnostics answer what an agent is doing, why it selected an action, which alternatives were rejected, what it perceives/remembers, and whether it is waiting on navigation or the scheduler.

### Local Studio playtest

Enter **Playtest** in Studio and open **AI Diagnostics**. Detailed capture is off by default and is enabled only for the selected agent when the panel is open. Use the viewport selection or the **Inspector agent** picker (ordinary AI-enabled entities are included). The panel refreshes at about 5 Hz from captured runtime snapshots; polling never triggers new decisions or fact calls.

Sections: **Overview**, **Decisions**, **Execution**, **Mind**, **Scheduler**. In **Decisions**, expand a candidate to inspect actual fact values, normalization, curves, composite operator, combined response and weighted contribution. **Execution** shows ordered steps and navigation status; **Mind** separates current perception from remembered entities; **Scheduler** shows admission, deferral, waiting and lateness. A bounded **32-entry history** can be pinned and followed live again with **Follow live**. Capture and history are released on selection change, entity removal, playtest exit or simulation disposal.

### Hosted multiplayer diagnostics

The same shared diagnostics provider and panel are available in hosted multiplayer in both **Studio** and the **Player** app when the signed-in account has `developer.ai.inspect` (or `developer.debug`) **and** `server.channels`. An explicit `developer.ai.inspect: false` denies access even if `developer.debug` or `developer.*` is granted. Grant access with `gateway access override` / role rules or the Admin UI; live revocation clears the panel and stops server capture immediately.

Hosted diagnostics travel over the reserved `ink:ai_diag` channel. Authored Lua cannot configure, register, emit or request that channel. Ordinary accounts receive a server-side `denied` status even if they hand-craft the packet, and no diagnostic data is included in ordinary entity replication or client publication. The authoritative server captures the selected agent only and sends bounded snapshots.

Configured default limits: one subscription per observer, 16 per zone, 32 per game-server process, 8 observers per inspected agent, 48 KiB snapshot cap at 5 Hz per subscription, rate limit 10 burst / 5 per second, and a 49,664-byte hard cap per serialized diagnostic control message (UTF-8 bytes including the JSON envelope). The theoretical full-subscription aggregate ceiling is about 7.58 MiB/s (≈63.6 Mbit/s); actual load is normally far lower because capture is opt-in per selected agent. If a control socket is backpressured, snapshots are skipped without pausing the simulation.

### Interpreting metrics

- **Decision** counts completed decisions; **deferred** workload deferrals are not failed decisions and preserve an active action.
- **Scheduler wait / lateness** shows time an agent was due but waiting for admission; per-agent, per-zone and process-wide counters are shown separately.
- **Considerations** show actual captured scores; an unevaluated/truncated candidate has `not-evaluated` status rather than a fabricated zero score.
- **Navigation** failure reasons distinguish `unreachable`, `no-data`, `budget`, ownership conflicts and target loss.
- **Fact calls** are cached within a decision; diagnostic polling does not increase them.

## Sample content

Amberwind Vale (`public/packs/vale/library.yaml` and `public/starter.inkforge`) includes a complete sample setup:

- Custom channels **warmth** and **nourishment**, profiles **vale_campfire** and **vale_berry_patch**.
- Composite considerations **WarmthSeeking**, **ForageDrive** (including `lua.vale_foraging_urge`) and **ForagingUrgePull**.
- Actions **SeekWarmth**, **RestAtCampfire** (specific `rest` interaction), **ForageBerries** (navigate, face, Lua callback, wait) and **CallOfVale** (Lua-fact-gated self action).
- Situation **vale_comfortable** and behaviour **vale_forager** with default personality **curious_forager**.
- Ordinary AI-enabled entities **Vale Forager** and **Vale Herbalist** using the same behaviour with different personalities, plus **Trailside Campfire** and **Wild Berry Bush** affordance profiles.
- Pure Lua fact provider `vale_foraging_urge` and callback module `vale_ai_actions` in the shared library.

Open the AI workspace, switch to the `vale:shared/library` scope, and inspect these definitions, or enter Playtest near the camp clearing north of Amberwind's start and inspect the foragers with **AI Diagnostics**.

## Known limitations

- Animation steps use the entity's existing animation clip/state identifiers; there is no separate animation asset catalog or timeline editor.
- Fact providers intentionally expose bounded read-only snapshots and cannot query arbitrary world state; use existing authored facts or return derived primitives from the supplied context.
- Hosted inspection is available for local authoritative server play and packaged clients, not as a remote server debugging endpoint.
- Scheduler budgets bound worst-case work: a deferred decision is not proof that no action exists. At very large active populations, tune cadence and workload limits rather than assuming unlimited simultaneous evaluation.
- Studio Character/NPC dialogue-tree authoring remains in RPG/Dialogue; AI situation/dialogue pools are authored in AI definitions and Lua, not in a new visual dialogue system.
