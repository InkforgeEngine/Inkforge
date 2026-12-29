# Gameplay UI & HUDs

Inkforge lets creators build custom HUDs, timers, meters, controls guides and interactive game panels without editing the engine frontend. UI layouts are authored as declarative YAML resources (`kind: ui`, `audience: client`) and driven by Lua scripts through the `GUI` API.

Raw HTML, CSS and JavaScript are intentionally disallowed. Layouts compile into typed widgets that respect resolution limits, export restrictions and input focus rules across Playtest and hosted multiplayer.

## Create a UI layout in Studio

1. Open **F2 → Project** dock and click **+ UI Layout**.
2. Choose **HUD template** (anchored overlay) or **Modal template** (centered interactive window).
3. Edit using either tab — both operate on the exact same YAML document:
   - **Structured**: edit metadata, browse the element hierarchy, add/reorder/delete elements, toggle property modes (`Value` / `Bind` / `Local`), pick texture resources and manage declared `actions`.
   - **YAML Source**: edit raw YAML directly. Advanced constructs (`imports`, `components`, `use`, `slots`, `param`) are preserved automatically when editing in Structured mode.
4. Test your layout in **Isolated Preview**:
   - Edit **Mock state (JSON)** (or click **Populate binds**) to preview live values.
   - Switch between **1920×1080**, **1280×720** and **960×640** presets.
   - Preview clicks appear in the preview action log and never touch live gameplay or the server.
5. Set **Resource name** and save.
   - **Resource name** identifies the asset in the Project dock and Gateway catalog.
   - **Document title (YAML)** is the `title:` field stored inside the YAML document itself (for example, metadata for the layout). These are intentionally separate so you can rename a catalog entry without changing the document body.

Local layouts are saved under `project:ui/<uuid>` inside the zone. When connected to a gateway, you can save drafts or publish immutable revisions, set visibility, and control portable export permission. Clicking a `ui` resource in either the Project dock or the Gateway catalog reopens it in the UI Layout dialog.

## Three state layers

Inkforge separates UI state into three distinct tiers:

| Layer | Owner | Syntax | Purpose |
| --- | --- | --- | --- |
| Authoritative gameplay state | Simulation / server Lua | Lua variables, `PlayerData`, inventory | Rules, scores, heat, rounds, rewards. Never trusted from clients. |
| Replicated presentation state | `UiManager` per instance | `{ bind: key }` | Read-only values pushed to clients via `GUI.Patch` / `GUI.Set` and replayed on late join. |
| Local presentation state | Client `UiStore` per instance | `{ local: key }` | Selected tabs, expanded sections, toggles, input drafts. Zero server round-trips. |

Initialize local state with `state:` on a node (such as `state: { expanded: true }`) and reference it with `{ local: expanded }`. Conditional `visible` and `disabled` props accept literals, `{ bind: ... }`, or `{ local: ... }`.

## Lua `GUI` API

The `GUI` table is provided to non-restricted scripts (restricted scripts have `GUI = nil`). It works identically in standalone Playtest and hosted multiplayer.

```lua
-- Mount a persistent HUD anchored to a viewport edge
local hud = GUI.Mount("project:ui/beacon_rush_hud", {
  instance = "rush_hud",       -- stable authored name scoped to this script
  anchor = "viewport-top",     -- viewport-top | left | right | bottom
  passive = true,              -- click-through; never blocks world input
  joinSync = true,             -- replay latest state to late-joining players
  state = { phase = "READY", lit = 0, total = 4, endsAtMs = 0 },
})

-- Incremental update (coalesced at 10 Hz per generation)
GUI.Patch(hud, { lit = 2, status = "2/4 beacons lit!" })

-- Atomic full state replacement (discards pending coalesced patches)
GUI.Set(hud, { phase = "ACTIVE", lit = 0, total = 4, endsAtMs = Clock.epochMs() + 45000 })

-- Open a private interactive modal for one player
local panel = GUI.Open(actor, "project:ui/cinderworks_crucible", {
  instance = "crucible_" .. actor,
  entity = self.entity,        -- optional entity association
  proximity = "continuous",    -- none | open-only | continuous
  dismissible = true,
  state = self:Snapshot(actor),
  onAction = function(player, action, payload)
    -- Always validate gameplay rules authoritatively here
    self:Operate(player, action)
  end,
  onClose = function(player)
    self.panels[player] = nil
  end,
})

GUI.Close(panel)
GUI.CloseAll()
```

### Compatibility & timers

Existing helpers remain supported:

- `GUI.SetHud(cfg)` / `GUI.GetHud()` — toggle built-in HUD elements (`vitals`, `target`, `feedback`, `dialogue`, `journal`, `hotbar`, `interactions`).
- `GUI.Feedback(text, optsOrKind)` — transient floating combat/status feedback.
- `Clock.epochMs()` — authoritative wall-clock deadline in milliseconds for `timer` widgets (`endsAtMs`). The client smoothly interpolates countdowns locally using the server clock offset; completion is always decided by simulation time.

### Ownership, generations & cleanup

- Every instance ID is scoped to its owning script instance, so unrelated scripts never collide on the same `instance` name.
- Runtime handles include a monotonic generation (`instanceId#generation`). Reopening a named instance closes the prior generation and discards stale patches, pending async loads, and late action requests.
- Private modals opened for one actor are never sent to late joiners.
- Disabling or destroying an entity, unloading a script, leaving a zone, or disconnecting automatically closes owned UI instances and stops action dispatch.
- Client-side Lua scripts (`ClientOnly(...)`) create non-authoritative local instances prefixed with `local:`. They cannot override or impersonate server-owned UIs.

## Authoritative actions & validation

Declare every allowed button action at the top of your UI YAML document:

```yaml
actions:
  - id: craft
    payload:
      amount:
        type: integer
        required: true
        min: 1
        max: 5
```

- When a document declares `actions`, static `button` actions are checked at compile time and gateway commit time.
- Runtime action requests arrive over the reserved `ink:ui` channel (players only need `server.interact`, not `server.channels`).
- Authored scripts cannot configure or impersonate `ink:ui`.
- Disabled or hidden buttons are presentation conveniences only. Always enforce gameplay rules inside your authoritative Lua handler (for example, Cinderworks rejects `vent` when cold or at 0 heat on both the modal button and the direct entity interaction).
- Entity-associated interfaces support `proximity`:
  - `none`: no range check.
  - `open-only` (default when `entity` is provided): checked when opening.
  - `continuous`: checked on opening and on every action request.

## Shared UI resources, dependencies & export restrictions

UI definitions travel through the resource pipeline as immutable `audience: client` documents — never inside gameplay control frames.

- Reference catalog textures via `image` with `props.resource: "namespace:path"`. External `http:`/`https:`/`javascript:` URLs are rejected.
- Reuse shared component documents via `imports` and `components`/`use`/`args`/`slots`.
- Static and expanded dependency extraction tracks `texture` and imported `ui` resources, including texture IDs passed through component `args`.
- Export restrictions (`restrictions: [export]`) propagate transitively from dependencies to both gateway-published and local `project:ui/*` layouts and to zones embedding them.

## HUD vs modal input behavior

The central `InputArbiter` manages an activation-ordered stack of active contexts:

- **Passive HUD** (`passive: true`): click-through, never blocks movement or hotkeys.
- **Interactive HUD** (`passive: false`, `mode: hud`): buttons, checkboxes and sliders work with the pointer without locking movement or gameplay hotkeys. Text inputs still capture typing keys while focused.
- **Modal** (`mode: modal`): releases movement input on open, blocks gameplay hotkeys/hotbar/chat shortcuts, captures focus, and restores previous focus on close.
- **Escape & anti-trap**: `Escape` dismisses the topmost dismissible context first (without opening the Pause Menu). If the topmost modal is non-dismissible, `Escape` routes directly to the Pause Menu / Playtest exit so a creator can never trap a player.

## Practical examples

- **Beacon Rush** (`public/beacon-rush.inkforge`):
  - `project:ui/beacon_rush_hud`: persistent `viewport-top` passive HUD with phase badge, authoritative `endsAtMs` countdown timer, beacon progress bar and status line. Replayed on late join (`joinSync: true`).
  - `project:ui/beacon_rush_guide`: purely client-local `viewport-left` informational guide mounted via `ClientOnly(...)` in `Guide.lua`, using `{ local: expanded }` toggle with zero server traffic.
- **Cinderworks** (`public/cinderworks.inkforge`):
  - `project:ui/cinderworks_crucible`: private modal opened from the Crucible with Contract Bars and Furnace Heat meters (warning threshold near meltdown), contextual `Vent` button disabled when cold or at 0 heat, persistent `PlayerData` record readout, and `proximity: "continuous"` validated actions.

## Supported widgets & budgets

Supported widget types: `window`, `panel`, `row`, `column`, `grid`, `scroll`, `spacer`, `divider`, `text`, `image`, `icon`, `badge`, `progress`, `timer`, `button`, `input`, `textarea`, `code`, `toggle`, `slider`, `select`, `tabs`, `tab`, `section`, `setting-row`, `list-row`, `footer`.

| Budget | Default limit | Purpose |
| --- | ---: | --- |
| Source YAML size | 512 KiB | Generous for authored layouts and components (served via resource pipeline). |
| Expanded HUD nodes | 256 | Keeps persistent overlays lightweight. |
| Expanded modal nodes | 512 | Bounds expanded trees including component reuse. |
| Nesting depth | 24 | Prevents runaway component recursion. |
| Components per doc | 128 | Caps component table size. |
| Actions / fields per action | 64 / 16 | Bounds action schema validation. |
| Active instances per player | 16 | Combined broadcast + private cap per recipient. |
| State patch / total state | 8 KiB / 16 KiB | Keeps WebSocket framing and late-join snapshots bounded. |
| Action payload | 2 KiB | Typed payload limit per request. |
| Patch coalescing | 10 Hz | Merges rapid updates within one instance generation. |

## Known limitations

- No drag-and-drop visual layout designer yet; use Structured editing + YAML Source with Isolated Preview.
- No custom HTML, CSS, JavaScript, or 2D canvas/shader widgets.
- Advanced constructs (`imports`, `components`, `use`, `slots`, `param`) are edited in YAML Source and preserved by Structured editing.
- Chat history intentionally persists across simulation replacement during repeated Playtest sessions.
