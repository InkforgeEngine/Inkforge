# Install & run

You can download prebuilt rolling releases from GitHub or build everything locally from source.

## Option 1 — Run a prebuilt release

Grab the latest builds from the repository's **Releases** page (`rolling-release` tracks `main`; `rolling-test` tracks `develop`):

- `Inkforge-Player-Windows-x64.zip` — desktop player distribution.
- `Inkforge-Studio-Windows-x64.zip` — desktop Studio with the world editor enabled.
- `Inkforge-Server-x64.zip` — Windows and Linux x64 gateway/server executables with `runtime/` and starter assets.

Extract the archive into its own folder. Keep `InkforgeEngine.exe` and `neutralino.exe` from the same release together. The latter includes the web client and assets.

Double-click **`InkforgeEngine.exe`** to launch directly into **Amberwind Vale** (no server required for offline play).

## Option 2 — Build from source

Install [Bun](https://bun.sh), clone the repository, and run:

```powershell
bun install --frozen-lockfile
bun install --cwd Server --frozen-lockfile
bun run build:all
```

This produces all four deliverables:

| Output | Path |
| --- | --- |
| Studio desktop app | `build/Studio x64/InkforgeEngine.exe` |
| Player desktop app | `build/Windows x64/InkforgeEngine.exe` |
| Windows gateway & server | `Server/build/gateway.exe`, `Server/build/server.exe` |
| Linux gateway & server | `Server/build/gateway`, `Server/build/server` |

::: tip Rebuilds are safe
Running `bun run build:all` updates binaries and `runtime/` without overwriting your existing `settings.yaml`, `gateways.json`, `server.yaml`, `realm.json`, authored worlds, custom assets or saved data.
:::

## Development commands

If you are iterating on a project or testing changes quickly:

```powershell
# Launch the desktop app directly in development mode
bun run desktop

# Run the browser preview on http://127.0.0.1:3000
bun run dev

# Build only Studio or only Player
bun run build:studio
bun run build:desktop
```

The first desktop build or launch downloads the Neutralino binaries automatically.

## Client configuration (`settings.yaml`)

Each packaged desktop build reads `settings.yaml` beside `InkforgeEngine.exe` and `gateways.json` next to it. You can edit most preferences inside the app via **Esc → Settings** (`Gameplay | Controls | Graphics | Online`), or preconfigure a portable installation before distributing it. See [Configuration & files](/multiplayer/configuration) for the full schema.

## Take a first walk

Once Amberwind Vale loads:

1. Walk down the path with <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or click the ground.
2. Press <kbd>E</kbd> beside the **West signal** — its crystal lights up and triggers the **East signal** across an authored connection.
3. Talk to **Warden Mira** (<kbd>E</kbd>) to pick up *Clear the Briar Road*.
4. In **Studio**, press <kbd>F2</kbd> to open the editor. Select any object, inspect its Lua behaviour, click **Playtest**, and press <kbd>Esc</kbd> to return to editing without losing your authored scene.
