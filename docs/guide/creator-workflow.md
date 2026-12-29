# Create a game in Studio

Open **F2 → Zone → New Beacon Rush**. Choose **Save**, then **Zone → Edit a copy**. Give the copy a name, choose **Create copy**, and save it. Reopen either version under **Saved locations**. Each has a separate zone ID, local save and world data. Shared libraries remain linked, so editing a shared library can affect both games. Under **Bundled locations**, open **amberwind** to get back to the starter if you have no saved version.

To start from a file, use **Zone → Open file** and choose an author `.inkforge` file. Use **Edit a copy** before saving if the original ID is already on this device. A copy includes current edits and applied Lua drafts. References to other zones still point to their original destinations. Check any hardcoded IDs inside scripts yourself.

## Change Beacon Rush without touching engine code

1. In **Scene**, select **Start**. Under **Inspector → Behaviours → Rush.lua**, set **seconds** to 72 and **warningSeconds** to 15.
2. In **Objectives**, move one stone closer, rename another **Lantern**, or duplicate an existing stone and move the duplicate. Keep at least one direct child. Every direct child counts, so place scenery elsewhere. The script sets action labels from the current stone names at runtime. Renaming the zone leaves authored text such as **Start Beacon Rush** in place. Edit the Start interaction and the reset label in Lua to change both.
3. Choose **Playtest** and press **E** at the center. Check the count and time in chat. Light each stone once, then let a second round time out. Press **Esc** and **Save**.
4. To change the rules themselves, open **Lua → Rush.lua**. The variables for remaining time, lit stones and the count live in the behavior. Change the message in `Finish`, try it in Playtest and check the Console.

### What Studio and the game each control

| Area | Reusable Inkforge capability | Beacon Rush content and limits |
| --- | --- | --- |
| Rules | Edit scalar attachment properties in the Inspector. Edit defaults and source in Lua. An attachment override takes precedence. | `seconds` defaults to 45, `warningSeconds` to 10 and `group` to Objectives. The script sets the win condition. |
| Round lifecycle | Lua lifecycle callbacks, fixed-step updates, interactions and entity properties. Playtest runs a separate simulation. | The center starts a shared round or reports time. A win or timeout clears lights and restores labels. No manual pause or round history. |
| Multiplayer | Server behaviors receive the interacting actor. Chat can address one actor or broadcast. | Anyone nearby can participate. Each stone counts once for the entire group. No roster, individual scores or leaderboard. |
| Spawn and respawn | Move the start spawn marker independently of scenery. [Vitals](../lua/gameplay.md) provides health and respawn operations for games that use them. | No death or respawn rule. Restarting a round leaves players where they are. |
| Objectives | Edit the hierarchy and transforms. Lua can query children and set actions. | The script finds the configured group by name and tracks its children by ID. Renaming a stone is safe. Renaming the group requires updating `group`. |
| Feedback | Interactions, lights, system chat, [custom gameplay UIs](gameplay-ui.md) and the built-in HUD are reusable. | `Rush.lua` mounts a persistent HUD with countdown timer and progress bar, plus a client-local Controls Guide panel. |
| Rewards and state | [RPG authoring](rpg.md), inventory and [PlayerData](../lua/gameplay.md) support rewards and storage. | Round state is transient. The game awards no items or persistent results. |
| Lua workflow | Create a script with **+** in Lua, set its audience and defaults, then attach it in the Inspector or drag it from Project. Playtest applies drafts. Use `print` and Console to inspect errors and values. | `Rush.lua` is a server behavior on Start. Keep authoritative logic there. See [Lua behaviors](../lua/index.md) and [networking](../lua/networking.md). |

## Try a different game with Cinderworks

Choose **Zone → New Cinderworks → Playtest**. At the Crucible, use **↑/↓** and **E**, or click an action. Choose **Contract & current shift** to read your target. Each player runs a separate six-turn shift. Deliver 13 bars while keeping heat at or below 7.

| Action | Bars | Heat |
| --- | ---: | ---: |
| Cast | +2 | +1 |
| Stoke | +5 | +2 to +4 |
| Vent | 0 | −5, down to zero |

Try **Stoke → Vent → Cast ×4**. Check **Character → Bag** for a Forge Seal. Six casts alone fall one bar short. Repeated stoking risks a meltdown. Choose **Contract & current shift** to open the interactive **Crucible Workbench** modal, or use the nearby entity actions directly; both invoke the same authoritative rules. The next production action starts a fresh shift.

- Select **Crucible** to tune `quota`, `maxHeat` and `turns`. This is a local prefab with a server behavior. Edit **Foundry.lua** to change production, heat, delivery or reward rules. Keep the interaction labels in sync with any rule changes.
- Open **RPG → Items** to edit the Forge Seal. The script adds it to the player's inventory when a contract succeeds and reports a full bag.
- Current heat, bars and turns belong to the running behavior. Completed contracts and personal bests use `PlayerData.World` per actor. The inventory follows the normal player inventory scope. Playtest uses temporary data. Use a hosted session to check persistence after restart.

## Host and update the game

Use **Zone → Back up author file**. Keep this file private because it contains server Lua. A client export omits server code. From an installed source checkout, run one of these commands at a time.

```powershell
bun run host public/cinderworks.inkforge
bun run host "C:\Games\Relay.author.inkforge" --dir .inkforge-host/relay
```

The first launch seeds an ordinary realm. Repeating the command reuses its hosted copy. To update that copy, sign in with author permissions, put the zone into maintenance, open it in Studio, save, reopen to check the revision, then **Bring online** and join. Use a fresh directory to try a separate export. See [host setup and public deployment](../multiplayer/configuration.md) and [remote editing](../multiplayer/remote-authoring.md).

Both templates are ordinary author files listed under `templates` in `public/project.yaml`. Studio creates a new zone ID each time. Any trusted local author file can follow the same workflow through **Open file → Edit a copy** without changing that manifest.
