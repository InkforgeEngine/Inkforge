# Play & controls

Both the Player build and Studio Playtest share the same desktop controls.

## Movement & camera

| Input | Action |
| --- | --- |
| <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> | Move relative to the camera |
| Left-click on ground | Walk toward the clicked point |
| Right-drag | Orbit the camera |
| Mouse wheel | Zoom in and out |
| Quick right-click (no drag) | Trigger equipped weapon's secondary action |

Adjust orbit speed, zoom speed and vertical invert under **Esc → Settings → Controls**.

## Combat, targeting & interaction

| Input | Action |
| --- | --- |
| <kbd>E</kbd> | Interact with the highlighted nearby entity |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Pick an action when multiple nearby interactions appear |
| <kbd>Tab</kbd> | Cycle nearby targets |
| Left-click on an NPC/entity | Target or attack with the selected weapon |
| <kbd>1</kbd> – <kbd>0</kbd> | Trigger hotbar slots 1–10 |
| <kbd>-</kbd> / <kbd>=</kbd> | Use consumable slots |
| <kbd>Ctrl</kbd> + Scroll | Cycle hotbar layers `1 → 2 → 3 → 1` |

When you stand near an interactive prop or NPC, a compact screen-space prompt shows `[E] <Action> · <Entity>`. If multiple actions are available, a scrollable menu pops up so you can pick one with <kbd>↑</kbd>/<kbd>↓</kbd>, click, or press <kbd>E</kbd>.

## Menus & windows

| Input | Action |
| --- | --- |
| <kbd>C</kbd> or <kbd>I</kbd> | Toggle the **Character** panel (inventory, gear, stats) |
| <kbd>J</kbd> | Toggle the **Journal** (quests & narrative log) |
| <kbd>Enter</kbd> | Open / send chat messages (supports `/slash` commands) |
| <kbd>1</kbd> – <kbd>9</kbd> | Pick dialogue choices during a conversation |
| <kbd>`</kbd> (Backquote) | Toggle the developer console |
| <kbd>F2</kbd> | Toggle **Studio** editor (Studio build only) |
| <kbd>Esc</kbd> | Close open modal, stop Playtest, or open the Pause menu |

## Settings screen

Open **Esc → Settings** to configure your client in four tabs:

| Tab | What you can change |
| --- | --- |
| **Gameplay** | Audio mute/enable, HUD control hints, plus Studio defaults (undo depth, initial grid snap) |
| **Controls** | Orbit sensitivity, zoom sensitivity, invert vertical orbit |
| **Graphics** | Pixel ratio cap, sun shadows, shadow map resolution (`512`–`4096`), max chunk radius (`2`–`16`) |
| **Online** | Download cache limit (MiB) and clear button, default gateway, connect/request/download timeouts |

All changes validate and save immediately to `settings.yaml` (or `localStorage` in the browser preview).
