# Lua Lifecycle, Engine Primitives, NPC AI & Reusable Gameplay Systems

This document covers Inkforge's Lua lifecycle, sandbox isolation, dual-scope persistence, NPC AI framework, narrative event engine, and bundled reusable gameplay modules.

All global engine APIs and lifecycle callbacks use **PascalCase**.

---

## 1. Lua Lifecycle & Module System

Every script in `Zone.scripts` carries optional `kind` and `audience` metadata:

| `kind` | Execution | Purpose |
|---|---|---|
| `init` | Runs **before** entity behaviours attach (`init.lua` first, then alphabetical) | Register definitions: stats, vitals, items, loot tables, AI situations & dialogue pools |
| `behaviour` *(default)* | Attached per-entity (`OnReady`, `OnEnable`, `OnDisable`, `OnDestroy`, `OnUpdate`, `OnFixedUpdate`) | Entity logic, signals/wires, `Net.Expose`, NPC AI hooks |
| `main` | Runs **after** entity behaviours attach (`main.lua` first, then alphabetical) | World-level wiring: `Session.Init()`, `WorldEvents`, timers, player join/leave hooks |
| `module` | Loaded on demand via `require("path.Module")` | Reusable zone-local Lua libraries (cached per simulation instance) |

### Execution modes (`ServerOnly` / `ClientOnly`)

| Mode | Where | `audience = "server"` | `audience = "client"` | `audience = "shared"` | `ServerOnly(fn)` | `ClientOnly(fn)` |
|---|---|---|---|---|---|---|
| `server` | Dedicated game server | Runs | Skipped | Runs | Runs | Skipped |
| `client` | Remote multiplayer client | Stripped from download | Runs | Runs | Skipped | Runs |
| `standalone` | Studio local Playtest | Runs | Runs | Runs | Runs | Runs |

This lets one gameplay codebase run identically in Studio Playtest and on dedicated servers:

```lua
ServerOnly(function()
  -- Runs on dedicated server AND Studio Playtest.
end)

ClientOnly(function()
  -- Runs on remote multiplayer client AND Studio Playtest.
end)
```

### Boot & teardown order

1. Register bundled stdlib modules (`lib.*`, `core.*`, `engine.*`).
2. Register eligible zone `module` scripts.
3. Run eligible `init` scripts (`OnInit()` if returned).
4. Attach entity `behaviour` scripts and wires; fire `OnReady()` and `OnEnable()`.
5. Run eligible `main` scripts (`OnInit()` if returned).
6. Fire `World.OnReady(zoneId, zoneName)`.
7. In `standalone` mode, fire `OnPlayerJoined("player:local")`.
8. On stop / reload / zone transition: fire `World.OnUnloading(zoneId)` in reverse registration order (each `pcall`-isolated), destroy all sandboxes, destroy entity behaviours (`OnDisable` → `OnDestroy`), dispose `Conditions`, cancel all `Clock`/`Tasks` timers, and clear module caches.

### `require(moduleName)`

Normalizes dot/slash paths and optional `.lua` extensions (`require("core.Session")`, `require("game/Helper.lua")`). Resolution order:
1. Per-simulation `loaded` cache (with cycle detection)
2. Eligible zone `module` scripts
3. Bundled engine stdlib (`Server/build/runtime/lua/` on server, `VFS_FILES` in Studio/browser)

Restricted scripts (`profile = "restricted"` or imported/player-owned space scripts) do not receive `require()` at all — they run with pure capability-based isolation (only explicit host capabilities and safe Lua built-ins).

### World hooks

World scripts may return a table with `OnInit`, `OnWorldReady`, `OnWorldUnloading`, `OnPlayerJoined`, `OnPlayerLeft`, `OnTick` **or** register callbacks with:
- `World.OnReady(fn)`
- `World.OnUnloading(fn)`
- `World.OnPlayerJoined(fn)`
- `World.OnPlayerLeft(fn)`
- `World.OnTick(fn)`

---

## 2. Dual-Scope `PlayerData` (`"realm"` vs `"world"`)

Inkforge explicitly separates persistence scopes so character progression follows players across zones and game servers while world-local data stays attached to its world:

| Scope | Storage | Travels across zones/servers? | Shorthand | Typical use |
|---|---|---|---|---|
| `"realm"` *(default)* | Gateway SQLite `player_data` table, carried atomically in the character lease (`claim` → `save` / `transfer` / `release`) | **Yes** | `PlayerData.Realm.*` | Inventory, equipment, stats, vitals, status effects, progression, relationships, lore keys, narrative history |
| `"world"` | World SQLite `data/<world-id>/properties.sqlite` (`world_player_data`) | **No** (stays with the world) | `PlayerData.World.*` | World chests/stations, zone-local flags, NPC/faction state |

API (all methods accept an optional trailing `scope` parameter defaulting to `"realm"`):
- `PlayerData.Get(actorId, section?, scope?)`
- `PlayerData.Set(actorId, section, value, scope?)`
- `PlayerData.Patch(actorId, section, patchTbl, scope?)`
- `PlayerData.Delete(actorId, section?, scope?)`
- `PlayerData.Has(actorId, section?, scope?)`
- `PlayerData.ListActors(scope?)`
- `PlayerData.ListSections(actorId, scope?)`
- `PlayerData.Transfer(fromActor, toActor, section, resource, amount, scope?)` — atomic, rejects insufficient funds / NaN / same-actor / non-exact floats
- `PlayerData.OnChanged(fn(actorId, section, newValue, oldValue, scope), scope?)`
- `PlayerData.NormalizeActorId(actorId)`

---

## 3. Other Engine Primitives

### `GameKeys` (persistent world keys)
Stored in `data/<world-id>/properties.sqlite` (`game_keys`). States: `"normal"`, `"burned"` (immutable, readable), `"consumed"` (immutable, value scrubbed). `Create` is idempotent.
- `GameKeys.Create(name, initialValue?, opts?)`, `Get(name)`, `GetById(id)`, `Has(name)`, `List()`
- Handle methods: `:GetId()`, `:GetName()`, `:GetDescription()`, `:GetState()`, `:IsNormal()`, `:IsBurned()`, `:IsConsumed()`, `:IsReserved()`, `:GetValue()`, `:SetValue(v)`, `:Burn(cb?)`, `:Consume(cb?)`, `:OnChanged(fn)`, `:OnBurned(fn)`, `:OnConsumed(fn)`.

### `Conditions` (interval-sampled observers)
Ticked inside `Simulation.step(dt)` (default 250 ms) so pause/teardown are deterministic:
- `Conditions.Observe(name, predicate)`, `On(event, fn)`, `Once(event, fn)`, `Remove(name)`, `Is(name)`, `Has(name)`, `Changed(name)`, `Reset(name)`, `EvaluateNow(name)`, `Snapshot()`, `Clear()`, `Count()`, `SetInterval(ms)`, `GetInterval()`, `Create(intervalMs?)`.
- Events: `name:Enter`, `name:Exit`, `name`. Compose predicates with `require("lib.Predicates")`.

### `Tasks` (simulation-bound timers)
Thin facade over `Clock`:
- `Tasks.SetTimeout(fn, ms)`, `Tasks.SetInterval(fn, ms)`, `Tasks.OnTick(fn)`, `Tasks.Cancel(id)` (plus lowercase aliases `set_timeout`, `set_interval`, `on_frame`, `cancel`).

### `Sandbox` (hard-isolated user scripts / programmable entities)
Runs untrusted or player-authored Lua in a coroutine with a clean capability-only `_ENV` (no `World`, `PlayerData`, `GameKeys`, `os`, `io`, `debug`, `require`, `load`), plain-value deep cloning across the boundary, bounded `memory` store, ring-buffered `print()` log, and a private `debug.sethook` instruction watchdog with wrapped `pcall`/`xpcall` so **infinite loops trapped inside `pcall`/`xpcall` still halt cleanly**:
- `Sandbox.Create(opts?)`, `Get(id)`, `Destroy(id)`, `Count()`, `TickAll()`.
- Handle methods: `:IsValid()`, `:GetId()`, `:GetStatus()`, `:GetLastError()`, `:GetSource()`, `:Load(source, chunkName?)`, `:Call(fnName, ...)`, `:Step()`, `:Stop()`, `:Reset()`, `:GetLogs()`, `:ClearLogs()`, `:GetMemoryKeys()`, `:GetMemoryValue(key)`, `:ClearMemory()`, `:SetCapability(name, value)`, `:AttachEntitySignals(entityOrId)`, `:Destroy()`.

---

## 4. NPC & AI Subsystem (`src/engine/ai/`)

AI is an independent entity capability. Any entity can enable `ai` without an RPG archetype, and any entity can expose affordances without AI. See [AI authoring & runtime](guide/ai.md) for the complete creator guide.

- **Authored definition domain (`Zone.ai` / `GameLibrary.ai`):** reusable channels, affordance profiles, personalities, behaviours, actions, considerations, situations, dialogue pools and fact providers are authored in Studio's **AI** workspace and shared through local/shared resource scopes. Engine-owned `engine:*` definitions are read-only. See `src/engine/ai/definitions.ts`, `src/engine/ai/content.ts` and `src/engine/ai/affordances.ts`.
- **Agent resolution:** engine defaults → behaviour defaults → RPG archetype AI → entity `ai` → explicit runtime overrides. Absent properties inherit; explicit `null` clears inherited references. Trait rolls are stable per entity and persisted in `npc_state`; viewing a personality preview never rerolls persisted traits.
- **Bounded `NpcMind`:** capped entity memories (40), episodic memories (24, salience-evicted), acquaintances (12), recent dialogue lines (24), emotion state (`stress`, `excitement`, `frustration`, `boredom`), persisted per-world in `npc_state`.
- **6-axis `NpcTraits`:** `greed`, `curiosity`, `industrious`, `courage`, `patience`, `teamwork` (0–100, with authored `traitBiases` and variation).
- **Perception and facts:** bounded perception scans `SceneData.spatial.near` plus connected players with heightfield line-of-sight (unless `conspicuous = true`), prioritises relevant affordance/AI targets, consumes `StimulusBus`, and builds `FactBag` (`self.*`, `target.*`, `world.*`, `social.*`, `world.key.*`, and focused-player realm `relationships`/`lore_keys`/`world_events`). Entity targets apply inexpensive action-specific eligibility prefilters before the per-action target cap.
- **Authored considerations and candidate selection:** actions declare targets, eligibility gates, normalized typed considerations (linear/inverse/threshold/power/smoothstep curves; sum/product/min/max composite operators), base score and ordered execution steps. Package weights scale final scores, and a package weight of `0` excludes an action. Selection uses top candidates and softmax temperature with deterministic tie handling.
- **Execution runner:** action steps execute sequentially through existing engine capabilities (`navigate`, `face`, `animate`, `interact`, `wait`, `lua`). Navigation uses `NavDirector` and preserves AI/Lua ownership and `useBuiltInLocomotion`. Interruption policies support cancellation conditions, replacement thresholds and bounded reevaluation. Every execution and step has identity-checked completion/cancellation cleanup.
- **Lua extension contracts:** pure read-only fact providers (`ai.factProviders`, no World/Net/Clock/require/host bridge, bounded instructions/time and return primitives) and authorized Lua action callbacks (`ctx:Done/Fail/Defer/OnCancel`) extend authored actions without engine changes. Legacy entity hooks remain available for compatibility but are not the primary behaviour model.
- **Situations and dialogue:** definitions live in `ai.situations` / `ai.dialoguePools`; situations support `minDuration` hysteresis and cooldowns; dialogue pools support `stimulus:*`, `stimulus:tag:*`, `situation:*`, `idle`, cooldowns, anti-repeat and `{speaker}`/`{target}`/`{biome}`/`{surface}`/`{zone}` tokens. NPC speech broadcasts on built-in channel `ink:npc`.
- **Diagnostics:** local Studio Playtest and hosted observer diagnostics share the same bounded snapshot contract and panel. Hosted capture is opt-in per selected agent, requires `developer.ai.inspect` (explicit deny wins) plus `server.channels`, and is blocked for ordinary accounts. The reserved `ink:ai_diag` channel cannot be configured or registered by authored Lua.

---

## 5. Bundled Reusable Lua Modules

All modules are **opt-in** and contain **zero hardcoded game rules** (no default items, recipes, stats, tracks, or starter gear):

### `src/scripting/lua/lib/`
- `lib.Common` — `ShallowCopy`, `DeepCopy`, `Bind`, `ExpandString`, `Clamp`, `Trim`, `IsFiniteNumber`, `Keys`, `SortedKeys`.
- `lib.BaseClass` — minimal single-inheritance helper.
- `lib.EventManager` — snapshot-safe, `pcall`-isolated event bus with owner cleanup and decision dispatch.
- `lib.Predicates` — `All`, `Any`, `Never`, `State`, `Stable`, `Once`, `Latch`, `Delay`, `Cooldown`.
- `lib.WorldEventManager` — condition-gated storylet/event graph with tags, metadata, linked cascades, repeatability/maxExecutions, custom evaluators, and bounded reactive convergence.

### `src/scripting/lua/core/`
- `core.Session` — authority-first adapter over `Net`/`World`/`ServerOnly`/`ClientOnly`, channels, cancellable `game.*` events.
- `core.ActorMeta` *(default `realm`)* — relationships with configurable tiers/bounds + lore keys; synced via `ink:actor_meta`.
- `core.WorldEvents` *(default `realm`)* — persistent storylet engine with reactive evaluation and tag discovery; synced via `ink:world_events`.
- `core.NpcBridge` — connects `AI` + `Entity` to `ActorMeta` and `WorldEvents` (`npcEmotion`/`npcTrait`/`npcTag` conditions, story/relationship stimuli, `SuggestNarrativeCandidates`).
- `core.Stats` *(default `realm`)* — base stats, named flat modifiers, multipliers; synced via `ink:stats`.
- `core.Vitals` *(default `realm`)* — resource pools with cancellable damage/heal/respawn; synced via `ink:vitals`.
- `core.StatusEffects` *(default `realm`)* — stackable timed buffs/debuffs applying `Stats` modifiers; synced via `ink:status`.
- `core.Progression` *(default `realm`)* — XP/level tracks backed by `Stats` with stat-modifier reconciliation.
- `core.Items` — generic item catalog.
- `core.Containers` *(default `world`)* — generic slot storage with two-phase `PlanRemoval`/`CommitPlan`, `Transfer`, and watchers. Pass `scope = "realm"` for player-owned containers.
- `core.Inventory` *(default `realm`)* — actor inventory & equipment wrapper over `Containers` + `Items` + `Stats`; synced via `ink:inventory`.
- `core.Loot` — weighted loot tables (`Roll`, `GrantToContainer`).
- `core.Interaction` — prompt, reach, `Access.Can()`, and cancellable `game.interaction.before`.
- `core.Crafting` — generic recipes, stations, and timed crafting queues.
- `core.Harvesting` — generic instant and timed extraction targets.

See practical runnable examples in [Server/example/gameplay/](../Server/example/gameplay/).

---

## 6. Relationship to LunarRay

**Adapted patterns & abstractions:**
- Two-stage `init` → `main` lifecycle with explicit world-ready / unloading teardown.
- Authority-first single-codebase design (`ServerOnly`/`ClientOnly` + `core.Session`).
- Hard-isolated capability sandbox (`Sandbox`) inspired by LunarRay's `ProgrammableBlock`.
- Bounded authored AI runtime (`NpcTraits`, `NpcMind`, `StimulusBus`, `FactBag`, `SituationEvaluator`, authored consideration evaluator, ordered action runner and `DialogueDirector`) adapted to Inkforge's heightfield and `Sectors` spatial grid.
- General-purpose narrative/storylet primitives (`lib.WorldEventManager`, `core.ActorMeta`, `core.WorldEvents`, `core.NpcBridge`, `lib.Predicates`, `lib.EventManager`).
- Generic `PlayerData` (extended to **explicit dual-scope `'realm'` vs `'world'`**), `GameKeys`, `Conditions`, and opt-in `core.*` gameplay modules.

**Skipped (LunarRay-specific or superseded by Inkforge):**
- Voxel/octree locomotion, `OctreeCollider`, cave/fluid-block probes.
- Dear ImGui / `LunarUI`, `Screen.OnDraw`, `Tokens` cursor gates, `World.Preview`.
- Sample-game modules (`Engineering`, `Fieldwork`, `Stamina`, `Hotbar`, `Build.*`, hardcoded items/recipes).
- `lib/Json.lua` (Inkforge uses `webluabridge`'s native `jsonBindings`).

**Genuine remaining limitations:**
- Client-side NPC speech bubbles / HUD rendering for `ink:npc` channel are left for game UI scripts (the server broadcasts `{ speakerEntityId, speakerName, poolId, lineKey, tone, text }` on `ink:npc`).
- Studio's AI workspace authors behaviours, actions, considerations, affordance channels/profiles, personalities, situations and fact providers; the RPG Dialogue workspace remains the visual conversation/storylet editor. Entity tags, affordances and AI configuration are edited in the Scene Inspector with generic prefab override state.
- Cross-actor `PlayerData.Transfer` operates within a single scope on the server hosting both actors; cross-server player-to-player escrow/mail requires an explicit Gateway transaction.
- `WorldEvents`/`Stats`/`Vitals`/`Inventory` client sync channels send full section snapshots per update (sufficient for RPG-scale player state, not yet delta-compressed).
