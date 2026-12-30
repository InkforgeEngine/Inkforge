# Client and Studio Configuration

This guide covers application settings (`settings.yaml`), the `SettingManager`, the multi-tab Settings screen, gateway configuration (`gateways.json`), portable paths, and build/update behaviour for both the Inkforge desktop player and Studio builds.

Configure [authored locations, pocket templates and hosting capacity](dimensions.md) in the gateway's `realm.json`. Studio and Player discover permitted templates from the realm.

## Desktop installation structure

```text
build/Windows x64/          # Runtime player distribution
  InkforgeEngine.exe        # Buntralino host executable
  neutralino.exe            # Neutralino runtime with embedded client and assets
  settings.yaml             # Client application settings (seeded once, preserved on rebuild)
  gateways.json             # Multiplayer gateway list and script pins (seeded once, preserved)

build/Studio x64/           # Trusted local authoring host (same layout)
  InkforgeEngine.exe
  neutralino.exe
  settings.yaml
  gateways.json
```

Release archives contain only `InkforgeEngine.exe` and `neutralino.exe`. Replace both together when updating. Without local configuration files, the client uses built-in settings and the bundled gateway list.

## Settings screen (`Gameplay | Controls | Graphics | Online`)

Use **Esc → Settings** in runtime or click the settings icon in the Studio toolbar to open the multi-tab settings dialog backed by `SettingManager`:

| Tab | Controls |
| --- | --- |
| **Gameplay** | Enable audio, Show HUD hints, plus Studio-only: Undo history limit, Default grid snap |
| **Controls** | Orbit sensitivity, Zoom sensitivity, Invert vertical orbit |
| **Graphics** | Pixel ratio cap, Shadows, Shadow map size (`512`, `1024`, `2048`, `4096`), Max chunk radius (`2–16`) |
| **Online** | Download cache usage/limit/clear controls (`Limit in MiB`, `Apply limit`, `Clear cache`), Default gateway, Connect timeout (ms), Request timeout (ms), Download timeout (ms) |

Click **Save settings** to validate and persist all changes atomically to `settings.yaml` (or `localStorage` in the browser preview). Changes to audio, HUD hints, camera sensitivity/invert, pixel ratio, shadows, shadow map size, and chunk radius take effect immediately. **Reset defaults** restores every setting to its built-in default and saves.

Applying a cache **Limit in MiB** on the **Online** tab immediately updates both the SQLite/IndexedDB download cache and `online.cacheLimitMiB` in `settings.yaml`.

## `settings.yaml` reference

Partial YAML files are merged onto defaults. Unknown keys, invalid types, or out-of-range values report an error without overwriting the file on disk.

```yaml
# Inkforge client and Studio application settings
version: 1
paths:
  gateways: gateways.json
  cache: ""
  zones: ""
gameplay:
  audioEnabled: true
  showHudHints: true
  editorUndoLimit: 100
  editorDefaultSnap: false
controls:
  orbitSensitivity: 1
  zoomSensitivity: 1
  invertY: false
graphics:
  pixelRatioCap: 1.65
  shadows: true
  shadowMapSize: 2048
  maxChunkRadius: 16
online:
  cacheLimitMiB: 256
  defaultGateway: ""
  connectTimeoutMs: 120000
  requestTimeoutMs: 15000
  downloadTimeoutMs: 60000
```

### `paths` (desktop only)

Relative paths resolve against the directory containing the active `settings.yaml`. Empty strings fall back to the default OS user directory.

| Key | Type | Default | Applies | Description |
| --- | --- | --- | --- | --- |
| `version` | integer | `1` | Always | Schema version (must be `1`) |
| `paths.gateways` | non-empty string | `"gateways.json"` | Restart / open menu | Location of `gateways.json` |
| `paths.cache` | string | `""` (`~/InkforgeEngine/Cache`) | Restart | Directory storing `downloads.sqlite` |
| `paths.zones` | string | `""` (`~/InkforgeEngine/Zones`) | Restart | Studio local saved zones directory |

### `gameplay`

| Key | Range / Values | Default | Applies | Description |
| --- | --- | --- | --- | --- |
| `audioEnabled` | boolean | `true` | Live | Enables or mutes `soundEngine` Web Audio playback |
| `showHudHints` | boolean | `true` | Live | Shows or hides the bottom runtime control hints bar |
| `editorUndoLimit` | integer `10..1000` | `100` | Live (next commit) | Maximum undo history depth in Studio |
| `editorDefaultSnap` | boolean | `false` | Startup | Initial grid snapping state when opening Studio |

### `controls`

| Key | Range / Values | Default | Applies | Description |
| --- | --- | --- | --- | --- |
| `orbitSensitivity` | number `0.2..3` | `1` | Live | Multiplier for right-drag camera orbit speed |
| `zoomSensitivity` | number `0.2..3` | `1` | Live | Multiplier for scroll-wheel zoom speed |
| `invertY` | boolean | `false` | Live | Inverts vertical pitch while orbiting |

### `graphics`

| Key | Range / Values | Default | Applies | Description |
| --- | --- | --- | --- | --- |
| `pixelRatioCap` | number `0.5..3` | `1.65` | Live | Upper bound on WebGL `devicePixelRatio` |
| `shadows` | boolean | `true` | Live | Enables or disables directional sun shadows |
| `shadowMapSize` | `512`, `1024`, `2048`, `4096` | `2048` | Live | Shadow map resolution in pixels |
| `maxChunkRadius` | integer `2..16` | `16` | Live | Maximum resident terrain chunk radius around the camera |

### `online`

| Key | Range / Values | Default | Applies | Description |
| --- | --- | --- | --- | --- |
| `cacheLimitMiB` | integer `0..16384` | `256` | Live | Download cache size cap (`0` disables caching) |
| `defaultGateway` | string | `""` | Next menu open | Name or exact URL of the gateway to preselect in **Multiplayer** |
| `connectTimeoutMs` | integer `5000..600000` | `120000` | Next connect | Timeout waiting for initial zone welcome/sync |
| `requestTimeoutMs` | integer `2000..120000` | `15000` | Next request | Timeout for `/register`, `/login`, `/enter`, `/me`, and `/access` |
| `downloadTimeoutMs` | integer `5000..600000` | `60000` | Next download | Timeout for fetching zone catalogs and asset bytes |

## `settings.yaml` discovery order

Desktop resolves `settings.yaml` in this order:

1. `--settings=<path>` or `--settings <path>` CLI argument.
2. `INKFORGE_SETTINGS` environment variable.
3. Packaged builds (`InkforgeEngine.exe`): `settings.yaml` beside the executable.
4. Development host (`bun run desktop`): `~/InkforgeEngine/settings.yaml`.

To create a **portable installation**, set relative paths in `settings.yaml`:

```yaml
paths:
  gateways: gateways.json
  cache: data/cache
  zones: data/zones
```

Copy `settings.yaml` and `gateways.json` between machines or installations to transfer preferences and gateway lists.

In the **browser preview** (`bun run dev` / `bun run preview`), `SettingManager` persists YAML in `localStorage` under `inkforge.settings.yaml`, the download cache uses IndexedDB (`InkforgeDownloads`), and Studio saves live in IndexedDB (`InkforgeEngine`). `paths.*` settings are desktop-only.

## `gateways.json`

`gateways.json` lists selectable multiplayer gateways and approved client script SHA-256 hashes:

```json
[
  {
    "name": "Local Vale",
    "url": "http://127.0.0.1:7310",
    "approvedScripts": ["d7b500a24f9331d36a6bd1fe925a671a7c216f1b20716febd47b41c91b47886e"]
  }
]
```

- Each entry requires a non-empty `name` and a unique `http://` or `https://` origin `url` with no path, query string, or fragment.
- `approvedScripts` lists reviewed lowercase 64-character SHA-256 hex digests of client project scripts allowed to run with project privileges. Unlisted scripts fall back to restricted mode.
- The desktop app reloads `gateways.json` every time you open **Multiplayer** — no rebuild is required after editing.

## Build, initialization, and test isolation

- `bun run build:desktop` updates `InkforgeEngine.exe` and `neutralino.exe` in `build/Windows x64/`.
- `bun run build:studio` does the same for `build/Studio x64/` with local authoring enabled.
- Both build scripts seed `gateways.json` and `settings.yaml` **only if missing**, preserving local edits across rebuilds.
- Desktop smoke tests (`bun desktop/smoke.ts`, `bun desktop/smoke.ts --studio`, `bun run smoke:multiplayer` and `bun run smoke:content`) set `INKFORGE_VERIFY_DIR` to an isolated temporary directory and remove it on exit — they never create `verification/` folders or touch user settings, caches, or saved zones.

## Programmatic API (`SettingManager`)

Client code accesses settings through `settingsManager` in `src/host.ts` (an instance of `SettingManager` from `src/settingManager.ts`):

- `settingsManager.current` — validated `ClientSettings` snapshot.
- `settingsManager.subscribe(listener)` — subscribe to setting updates.
- `await settingsManager.load()` — reload from the active backend (`settings.yaml` on desktop, `localStorage` in browser).
- `await settingsManager.save(next)` — validate, serialize to YAML, persist, and notify subscribers.
- `await settingsManager.update((draft) => { ... })` — mutate a cloned draft and save.
- `await settingsManager.reset()` — restore and save defaults.

## Known limitations

- Changing `paths.cache` or `paths.zones` requires restarting the desktop app.
- Changing `gameplay.editorDefaultSnap` sets the initial toggle on startup; toggle snapping inside Studio during a session.
- Desktop settings do not yet include custom key rebinding, window size/fullscreen persistence, or per-channel volume sliders (audio is currently a global enable/mute toggle).
- Multiplayer realm roles and permissions never grant local Studio editor access.
