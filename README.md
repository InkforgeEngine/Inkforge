# InkforgeEngine

Build a landscape, attach Lua to objects and test the result without closing the world editor. Inkforge is a Buntralino desktop app for Windows with a Three.js renderer, editable heightfields and YamAssetStudio models.

![Amberwind Vale, the bundled starter zone](docs/amberwind.png)

[Build a dungeon, link doors and host player-owned Dimensions](docs/dimensions.md)

## Take a first walk

Open **`build/Studio x64/InkforgeEngine.exe`** to play and edit. Use **`build/Windows x64/InkforgeEngine.exe`** for the player build. Both support multiplayer. Each starts in local play and needs no server for offline use.

To build from source on Windows x64, install Bun and run these commands in the repository root.

```powershell
bun install --frozen-lockfile
bun install --cwd Server --frozen-lockfile
bun run build:all
```

For a desktop development window run `bun run desktop`. The first desktop build or launch downloads the Neutralino binaries. `bun run dev` offers a browser preview of the same client for development.

Click the path or use WASD. Drag with the right button to orbit and scroll to zoom. Press **E** at the starting point. The west signal lifts and calls the east signal through an authored connection. Their heights differ because each instance overrides its own properties.

In Studio, press **F2** to open the editor. Select **West signal** and open **Lua** to inspect the behaviour. Change `lift` in the inspector. Choose **Playtest**, press **E**, then press **Esc**. The authored stone stays at its original position. Click **Save** to keep your edits. **Exit** returns to runtime.

![Inkforge Studio with a selected signal and move gizmo](docs/studio.png)

## Make and host your first minigame

[Create your own game in Studio](docs/guide/creator-workflow.md). Start with Beacon Rush or Cinderworks, use **Zone → Edit a copy** to keep the original, then change rules in the Inspector and Lua. Cinderworks is a turn-based foundry game with personal records and RPG rewards.

In **Studio → F2 → Zone → New Beacon Rush**, choose **Playtest** and press **E** at the center stone. Follow the four paths and press **E** at each outer stone before the 45 seconds run out. Play alone or split the route with friends. A win or timeout resets the stones for another round.

Press **Esc**, select **Start** and change **seconds** in the Inspector to tune the time limit. Open **Lua → Rush.lua** to change the rules. The script finds every stone under Objectives automatically, so you can move, rename, add, or remove stones freely.

After the two Bun install commands above, host the included version from the repository root.

```powershell
bun run host public/beacon-rush.inkforge
```

In a second terminal run `bun run dev` or launch Player. Open **Esc → Multiplayer → Local Vale** and create an account. To host your own version, choose **Zone → Back up author file** and pass that file to the same command. The host keeps a separate copy and preserves it on restart. See [hosting with friends and reusing saves](Server/README.md#host-a-world-from-source).

## Character and RPG authoring

Press **C**, **I**, or **Esc → Character**. Press **J** for the **Journal**, and **Tab** (or click an NPC/enemy) to target. In Amberwind Vale, talk to **Warden Mira** (`E`) to accept **Clear the Briar Road**, fight the dynamically spawned **Briar Wolf** with **Duskblade** (`LMB` / `RMB`) or **Warden Cleave**, collect its pelt, turn it in for the **Warden Seal**, and travel to **Old Mill** to complete the dispatch with the **Old Miller**.

In Studio use **F2 → RPG**. Switch between **This Zone (Local)** and shared libraries (such as `vale:shared/library` from `public/packs/vale/`), and author **Items**, **Skills & feats**, **Effects**, **Rarities**, **Classes**, **NPC archetypes**, **Starting loadout**, **Dialogue**, **Narrative**, and **Encounters**. See the [RPG guide](docs/rpg.md) for shared libraries, targeting/combat primitives, runtime prefabs, dialogue, journal, HUD customization, and persistence.

## Host a multiplayer realm

1. Start **`Server/build/gateway.exe`** and leave it open. It launches both game servers from `realm.json` automatically. Look for **Ready west** and **Ready east**.
2. Launch either desktop app. Choose **Esc → Multiplayer → Local Vale**, enter an account name and password, then click **Create account**. Use **Sign in** on later visits.
3. For a second player, open the other app and create a different account. Press **E** beside the west signal. Both clients see the change.
4. Choose **Esc → Online → Travel → mill**, then repeat for **harbor** to travel across servers. **Online → Disconnect** returns to local play. Rejoin to resume in Harbor.
5. Stop the gateway with **Ctrl+C**. See the [server guide](Server/README.md) for custom worlds, `server.yaml`, assets, persistence and roles. To edit a server zone in Studio, open **Esc → Online → Zones**, select **Take offline**, confirm and choose **Open in Studio**. After saving, use **Worlds → Bring online**.

Each Windows build reads `settings.yaml` and `gateways.json` beside its executable (see [client and Studio configuration](docs/configuration.md)). Open **Esc → Settings** for tabbed `Gameplay | Controls | Graphics | Online` options. Reopen **Multiplayer** after changing `gateways.json`. The sample uses ports 7310–7312 on this machine.

## Build a project

- [Configure client and Studio (`settings.yaml`, `gateways.json`, portable paths)](docs/configuration.md)
- [Configure and operate a multiplayer realm (`server.yaml`, `realm.json`, assets, persistence)](Server/README.md)
- [Create a zone, save it and publish a world](docs/README.md)
- [Import models, texture atlases and relief maps](docs/assets.md)
- [Build a ZIP pack, configure download caching and scope player edits](docs/resources.md)
- [Prepare optional content packs and run the content demonstration](content/README.md)
- [Write Lua behaviours and connect signals](docs/lua.md)
- [Architecture, validation and performance](docs/implementation.md)

| Command | Result |
| --- | --- |
| `bun run pack:assets examples/beacons build/beacons.zip` | Build the sample pack for **Library → Mount ZIP pack** |
| `bun run build:all` | Both Windows desktop builds and Windows and Linux x64 server packages |
| `bun run smoke:vale` | Verify packaged Studio and Player animations offline and after joining a disposable Vale gateway on Windows |
| `bun run smoke:multiplayer` | Launch both packaged desktop clients in a temporary realm with ports 7310–7312 free |
| `bun run smoke:content` | Launch packaged Studio and Player against a disposable gateway hosting the optional content packs with ports 7310–7311 free |
| `bun run content:demo` | Regenerate `public/content-demo.inkforge` from `tools/content/demo.ts` |
| `bun run build:studio` | Trusted local authoring host in `build/Studio x64` |
| `bun run build:desktop` | Runtime distribution in `build/Windows x64` |
| `bun run build` | Web output in `app/` |
| `bun run preview` | Serve the last web output |
| `bun run typecheck` and `bun test` | Verify TypeScript and headless contracts |
| `bun run profile` | Local generation, storage, meshing and simulation measurements |
| `bun run starter` | Rebuild the bundled example from `src/project/starter.ts`. This overwrites `public/starter.inkforge` |

Launch **InkforgeEngine.exe** from the desired folder. Keep the matching `neutralino.exe` beside it. It contains the web client and bundled assets. Build the variants sequentially because both use the same packaging directory. The Studio build is for trusted developers. Distribute the runtime variant to players.

Local development grants editor access. Set `VITE_INKFORGE_EDITOR=0` before starting Vite to verify the denied state. The default production build denies the editor. An explicit `VITE_INKFORGE_EDITOR=1` opts a web build into local authoring. Capabilities control application operations. They provide no account authentication or protection from someone who controls the machine. Open only trusted projects and Lua.

## Contributing

Keep gameplay in project resources. The example's art and model provider live in `src/project`. Engine state, simulation, rendering and authoring have separate modules. Add a focused test when changing terrain, resource formats, lifecycle or permissions. Run the checks above and exercise the affected workflow.

The copied TypeScript SDK retains its [LunarRayEngine MIT license](src/vendor/yam/LICENSE). WebLuaBridge is distributed under GPL-3.0. Bundled engine character/animation reference assets are recorded in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Review dependency notices and the rights to your own assets when preparing a release. The starter contains original project art and no external LunarRay atlas images.
