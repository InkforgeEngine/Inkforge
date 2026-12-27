# Configuration & files

Inkforge keeps **application settings** (`settings.yaml` / `server.yaml`) cleanly separated from **realm topology** (`realm.json`) and **client gateway lists** (`gateways.json`).

## Client & Studio (`settings.yaml`)

Each desktop build reads `settings.yaml` beside `InkforgeEngine.exe` (override with `--settings <path>` or `INKFORGE_SETTINGS`). Edit settings inside the app via **Esc → Settings** (`Gameplay | Controls | Graphics | Online`), or preconfigure them directly:

```yaml
version: 1
paths:
  gateways: gateways.json
  cache: ""          # empty = ~/InkforgeEngine/Cache
  zones: ""          # empty = ~/InkforgeEngine/Zones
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

Set relative paths under `paths:` (such as `cache: data/cache`, `zones: data/zones`) to create a fully portable installation.

## Client gateway list (`gateways.json`)

Edit `gateways.json` beside `InkforgeEngine.exe` — reopen **Multiplayer** to reload it with no rebuild required:

```json
[
  {
    "name": "Local Vale",
    "url": "http://127.0.0.1:7310"
  }
]
```

Each entry needs a unique `name` and an `http://` or `https://` origin `url` with no path, query or fragment.

## Server application settings (`server.yaml`)

Both `gateway` and `server` auto-discover `server.yaml` beside the executable (or via `--settings <path>` / `INK_SETTINGS`). Partial files merge onto defaults; invalid keys or out-of-range values fail startup immediately.

```yaml
version: 1
paths:
  realm: realm.json
  runtime: runtime
  worlds: worlds
  assets: assets
  data: data
  content: data/content
gateway:
  sessionTTLSeconds: 3600
  ticketTTLSeconds: 15
  authRateLimitPerMinute: 30
  maxConcurrentHashes: 4
  nodeStartTimeoutMs: 45000
  nodeHeartbeatTimeoutMs: 10000
  shutdownTimeoutMs: 5000
  corsOrigin: "*"
server:
  maxClients: 1024
  saveIntervalMs: 5000
  joinTimeoutMs: 120000
  visibilityRadius: 120
  luaTimeoutMs: 100
  backpressureLimitBytes: 2097152
content:
  maxUploadBytes: 33554432
  accountQuotaBytes: 268435456
logging:
  level: info
```

Legacy `server.autoloadAssets` values are accepted but ignored; the gateway imports packs under `paths.assets` at startup.

`content.maxUploadBytes` also determines the gateway's startup HTTP request limit (`max(16 MiB, maxUploadBytes + 1 MiB)`). Lowering it at runtime takes effect immediately; raising it above the active listener limit requires restarting the gateway (the admin API rejects the change with restart-required feedback, and admin info reports both the HTTP and effective upload limits). Content blobs and gateway-authored world documents share `paths.content`; include that directory in backups.

## Realm topology (`realm.json`)

```json
{
  "realm": "vale",
  "host": "127.0.0.1",
  "port": 7310,
  "database": "accounts.sqlite",
  "start": "amberwind",
  "registration": true,
  "nodes": [
    {
      "id": "west",
      "host": "127.0.0.1",
      "port": 7311,
      "endpoint": "http://127.0.0.1:7311",
      "zones": [
        {
          "id": "amberwind",
          "file": "amberwind.inkforge",
          "publicExits": ["mill", "harbor"],
          "packs": [],
          "dependencies": [],
          "channels": { "world.events": ["inspect"] }
        }
      ]
    }
  ]
}
```

- **Managed local node:** omit `remoteKeyEnv`. The gateway launches and supervises `server` automatically.
- **Independent remote node:** set `remoteKeyEnv` to an env var holding a 32–256 char secret, then run `server` on the remote machine with `INK_GATEWAY`, `INK_KEY` and a `node.json` containing that node's object. The node authenticates with the gateway to obtain its assigned authored environments, exact manifests and resource bytes over HTTP; its own `worlds/` and `assets/` directories are not required for gateway-managed worlds (only its local data/cache and runtime). Managed child nodes use the same contract.

## CLI flags

```text
gateway [--settings <server.yaml>] [--realm <realm.json>]
gateway [--settings <server.yaml>] [--realm <realm.json>] access <command>
server  [--settings <server.yaml>] [--node <node.json>]
```

## Backup, restore & relocating worlds

- **Cold backup (recommended):** stop the gateway with <kbd>Ctrl</kbd>+<kbd>C</kbd>, then copy the content storage directory (`paths.content`, default `data/content`), `data/`, `server.yaml`, `realm.json`, `worlds/` and `assets/`.
- **Online backup:** use SQLite-aware backup tools (never copy a live `.sqlite` file without its `-wal`/`-shm` sidecars).
- **Move a world between servers:** stop the gateway, move the zone entry to the target node in `realm.json`, and copy `data/<world-id>/` + `worlds/<file>` if the destination runs on a different machine. World-scoped persistence stays tied to the world ID, not the node.
