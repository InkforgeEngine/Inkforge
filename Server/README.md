# Inkforge Multiplayer Server Guide

This document is the complete operator and configuration reference for running, configuring, maintaining, and extending an Inkforge multiplayer realm.

See [Dimensions](../docs/dimensions.md) for authored spaces, templates, access, dynamic host allocation and recovery.

## Installation structure

`Server/build/` holds both Windows and Linux x64 executables together, sharing a single set of runtime dependencies, configuration files, worlds, assets, and persistent data.

```text
Server/build/
  gateway             Linux x64 gateway binary
  gateway.exe         Windows x64 gateway binary
  server              Linux x64 game server binary
  server.exe          Windows x64 game server binary
  server.yaml         Server application settings (paths, limits, timeouts, logging)
  realm.json          Realm topology, listeners, node assignments and zone config

  runtime/
    glue.wasm         Wasmoon WebAssembly runtime
    scene.lua         Engine Lua bootstrap script
    nav-worker.js     Bundled navigation tile-generation worker (loaded via INK_RUNTIME_DIR)
    lua/              Bundled Lua stdlib (engine/*, lib/*, core/*)

  content/
    index.json        Engine content metadata/descriptors (no model, texture or buffer bytes)

  worlds/
    *.inkforge        Authoritative world files (private server scripts kept here)

  assets/
    *.zip             Packaged client asset collections (with manifest.json)
    <pack-dir>/       Loose asset pack folders (pack.yaml or manifest.json)

  data/
    accounts.sqlite   Accounts, sessions, characters, roles, overrides, audit log and world_lifecycle
    <world-id>/
      properties.sqlite   World-scoped persistent ServerProperties
      blobs/              Content-addressed authoring asset & terrain blobs
```

- **Shared cross-platform layout:** Do not duplicate `runtime/`, `worlds/`, `assets/`, or `data/` per platform. On Linux x64, ensure `./gateway` and `./server` are executable (`chmod +x gateway server`).
- **Engine content metadata:** `content/index.json` is generated from `public/content/` during `Server/build.ts` rebuilds. Dedicated servers validate bundled `engine:` references from metadata and never serve engine asset binaries; clients carry the bundled bytes. Rebuilds update unmodified Vale samples and preserve operator edits, configuration and data. Client/server engine content revisions must match at gameplay admission.
- **World-owned, digest-independent persistence:** Persistent declared Lua properties (`properties`), world-scoped `PlayerData.World` (`world_player_data`), `GameKeys` (`game_keys`), and NPC AI minds (`npc_state`) live in `data/<world-id>/properties.sqlite`. Ordinary edits preserve surviving entity properties across reloads; deleted entities and detached scripts are pruned on activation. Reassigning a world from one server process to another preserves its persisted data automatically.
- **Realm-owned persistence:** Accounts, character locations, realm-scoped `PlayerData` (`player_data` — inventory, stats, vitals, progression, relationships, lore keys, narrative history carried in the character lease across zones/servers), roles, permission overrides, access audit logs, and `world_lifecycle` maintenance states live in `data/accounts.sqlite` (or the path configured by `realm.json`'s `database` field).

For the full Lua lifecycle, dual-scope `PlayerData`, `Sandbox` isolation, NPC AI, narrative events, and reusable gameplay modules reference, see [docs/lua-gameplay-systems.md](../docs/lua-gameplay-systems.md).

## Host a world from source

Run from the repository root. This starts a gateway and a managed game server on this computer.

```powershell
bun install --frozen-lockfile
bun install --cwd Server --frozen-lockfile
bun run host public/beacon-rush.inkforge
```

Open **Esc → Multiplayer → Local Vale** in Player or Studio. Create an account, then sign in on later visits. The default ports are 7310 and 7311. Use `--port 7400` to choose 7400 and 7401 instead. Stop with **Ctrl+C**.

To edit the hosted world in Studio, create your account first. In the running host console, enter `access add alice admin` with your own trusted account name in place of `alice`. Sign in again and follow [the maintenance workflow](#editing-a-connected-zone). This grants full realm administration.

For friends on a trusted LAN, substitute your computer's private IPv4 address and use a separate directory. Each player adds the printed gateway URL under Multiplayer. Both ports must be reachable. This mode uses HTTP and open registration. Use disposable passwords and keep these ports off the public internet.

The source host command binds only to `127.0.0.1` unless `--lan` is explicitly given a private IPv4 address. It is a local development workflow: it has no public bind mode, TLS termination, or closed-registration setup flag. Do not forward its ports from a router or expose them to the internet. Public deployments need a custom realm with HTTPS/WSS termination in front of both gateway and game-server endpoints, a restricted `/control` path, an explicit CORS origin, and registration disabled when account creation should be restricted; see [LAN and public deployment notes](#lan-and-public-deployment-notes).

```powershell
bun run host public/beacon-rush.inkforge --lan 192.168.1.20 --dir .inkforge-host/friends
```

The first launch copies the author file into `.inkforge-host/<zone-id>/worlds/` by default. Later launches reuse the hosted world, accounts and player data; edits saved to that staged world take precedence over the source file on restart. Back up the whole host directory while stopped. To try a newer export without overwriting existing progress, pass a fresh `--dir` and treat it as a separate realm with separate accounts and player data. The command seeds the bundled public packs. Place additional or updated packs in the host's `assets/` directory before restarting the host, since packs are discovered when the gateway starts. Worlds with multiple zones or transfers need a [custom realm](#configure-a-realm-from-scratch).

## Quick start (sample realm)

With the binaries built (`bun run build:all` from the repository root):

```powershell
.\Server\build\gateway.exe
```

On Linux:

```bash
./Server/build/gateway
```

1. Wait for **Ready west** and **Ready east**. The gateway automatically discovers `server.yaml` and `realm.json` beside the executable and spawns one local `server` process per node without `remoteKeyEnv`.
2. Launch `build/Windows x64/InkforgeEngine.exe` or `build/Studio x64/InkforgeEngine.exe`.
3. Open **Esc → Multiplayer → Local Vale**, enter an account name (3–32 characters) and password (10–128 characters), and click **Create account**.
4. Open the other desktop client with a different account. Press **E** beside the west signal to verify replicated state. Use **Esc → Online → Travel** to visit **mill** and **harbor** to travel between zones and server processes.
5. Press **Ctrl+C** in the gateway terminal to shut down cleanly.

| Listener         | Role                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `127.0.0.1:7310` | Gateway HTTP API (`/register`, `/login`, `/me`, `/enter`, `/access`, `/worlds`, `/libraries`, `/health`) and `/control` WebSocket |
| `127.0.0.1:7311` | West game server (`amberwind`, `mill`)                                                                                            |
| `127.0.0.1:7312` | East game server (`harbor`)                                                                                                       |

`GET /health` returns `{ realm, zones, version }`. HTTP `200` means all configured zones are online; HTTP `503` means at least one zone is unavailable (ready zones keep serving players).

## Configuration file discovery & CLI flags

Both `gateway` and `server` resolve configuration consistently without needing repeated path arguments.

### Gateway CLI

```text
gateway [--settings <server.yaml>] [--realm <realm.json>]
gateway [realm.json]
gateway [--settings <server.yaml>] [--realm <realm.json>] access <command>
gateway [realm.json] access <command>
gateway --help | -h
```

### Game server CLI

```text
server [--settings <server.yaml>] [--node <node.json>]
server [node.json]
server --help | -h
```

### Resolution order

1. **Settings file (`server.yaml`):**
   1. Explicit `--settings <path>` flag (fails if missing).
   2. `INK_SETTINGS` environment variable (fails if missing).
   3. If an explicit `realm.json` / `node.json` path is given: `server.yaml` beside that file (if absent, defaults are used with that file's directory as `baseDir`).
   4. Otherwise, if the current working directory contains `server.yaml` or `realm.json` / `node.json`, use `server.yaml` from the current directory (if present).
   5. Otherwise, use `server.yaml` beside the executable (`installDir`).
2. **Base directory (`baseDir`):** `INK_BASE_DIR` (passed to child servers by the gateway) → directory containing `server.yaml` → directory containing explicit config file → current working directory (if it holds `realm.json` / `node.json`) → executable directory.
3. **Relative paths:** All relative paths inside `server.yaml` resolve against `baseDir`:
   - `paths.realm` → `realmFile` (unless overridden by `--realm` or positional arg).
   - `node.json` → `nodeFile` (unless overridden by `--node` or positional arg).
   - `paths.worlds` → `worldsDir` (`zone.file` values resolve here unless absolute).
   - `paths.assets` → `assetsDir` (`zone.packs` values resolve here unless absolute).
   - `paths.data` → `dataDir` (`realm.json`'s `database` and `<world-id>/properties.sqlite` resolve here unless absolute or `:memory:`).
   - `paths.runtime` → `runtimeDir` (`INK_RUNTIME_DIR` overrides; otherwise `baseDir/<paths.runtime>` if absolute or present, else `installDir/runtime`).

This means you can run `.\Server\build\gateway.exe` or `.\Server\build\gateway.exe access roles` from **any directory** and it discovers `Server/build/server.yaml` and `Server/build/realm.json` automatically. You can also run multiple independent realms sharing one set of binaries by placing separate `server.yaml`, `realm.json`, `worlds/`, `assets/`, and `data/` folders and pointing `--settings` at each.

## `server.yaml` reference

`server.yaml` holds application-level operational settings. It does **not** duplicate realm topology (which lives in `realm.json`). Partial YAML files are merged onto defaults; unknown keys, wrong types, and out-of-range values fail startup immediately.

```yaml
# Inkforge server application settings (realm topology lives in realm.json)
version: 1
paths:
  realm: realm.json
  runtime: runtime
  worlds: worlds
  assets: assets
  data: data
gateway:
  sessionTTLSeconds: 3600
  ticketTTLSeconds: 15
  authRateLimitPerMinute: 30
  maxConcurrentHashes: 4
  nodeStartTimeoutMs: 45000
  nodeHeartbeatTimeoutMs: 10000
  shutdownTimeoutMs: 5000
  corsOrigin: '*'
server:
  maxClients: 1024
  saveIntervalMs: 5000
  joinTimeoutMs: 120000
  visibilityRadius: 120
  luaTimeoutMs: 100
  backpressureLimitBytes: 2097152
logging:
  level: info
```

### `paths`

| Key             | Type    | Default        | Description                                                             |
| --------------- | ------- | -------------- | ----------------------------------------------------------------------- |
| `version`       | integer | `1`            | Schema version (must be `1`)                                            |
| `paths.realm`   | string  | `"realm.json"` | Path to the gateway's realm configuration file                          |
| `paths.runtime` | string  | `"runtime"`    | Directory holding `glue.wasm` and `scene.lua`                           |
| `paths.worlds`  | string  | `"worlds"`     | Base directory for relative `zone.file` paths                           |
| `paths.assets`  | string  | `"assets"`     | Base directory for legacy pack migration, shared library files and relative `zone.packs` |
| `paths.data`    | string  | `"data"`       | Base directory for `accounts.sqlite` and `<world-id>/properties.sqlite` |

### `gateway`

| Key                      | Range / Values                     | Default | Description                                                            |
| ------------------------ | ---------------------------------- | ------- | ---------------------------------------------------------------------- |
| `sessionTTLSeconds`      | `60..2592000`                      | `3600`  | Bearer session lifetime after login or registration                    |
| `ticketTTLSeconds`       | `5..120`                           | `15`    | Single-use server admission ticket lifetime                            |
| `authRateLimitPerMinute` | `1..10000`                         | `30`    | Max `/register` and `/login` requests per IP per minute                |
| `maxConcurrentHashes`    | `1..64`                            | `4`     | Max concurrent Argon2id password hashes                                |
| `nodeStartTimeoutMs`     | `5000..300000`                     | `45000` | Time allowed for a managed child server to report ready before restart |
| `nodeHeartbeatTimeoutMs` | `3000..120000`                     | `10000` | Elapsed time without a node heartbeat before dropping the node         |
| `shutdownTimeoutMs`      | `1000..60000`                      | `5000`  | Grace period waiting for child servers to exit on shutdown             |
| `corsOrigin`             | `"*"`, `""`, or `http(s)://origin` | `"*"`   | Value for `Access-Control-Allow-Origin` (`""` omits header)            |

### `server`

| Key                      | Range / Values    | Default   | Description                                                                  |
| ------------------------ | ----------------- | --------- | ---------------------------------------------------------------------------- |
| `maxClients`             | `1..16384`        | `1024`    | Max simultaneous WebSocket connections per game server process               |
| `saveIntervalMs`         | `1000..300000`    | `5000`    | Interval between periodic character state saves to the gateway               |
| `joinTimeoutMs`          | `5000..600000`    | `120000`  | Max time allowed for a claimed player to finish downloading and send `Ready` |
| `visibilityRadius`       | `16..1024`        | `120`     | Spatial radius (world units) for remote player replication                   |
| `luaTimeoutMs`           | `10..5000`        | `100`     | Per-call Wasmoon execution timeout for server Lua scripts                    |
| `backpressureLimitBytes` | `65536..67108864` | `2097152` | Per-socket WebSocket send backpressure cap before disconnecting              |

Legacy `server.autoloadAssets` values are still accepted for configuration compatibility but are ignored: gateway startup imports packs from `paths.assets` into the content repository.

### `logging`

| Key     | Values                           | Default | Description                                               |
| ------- | -------------------------------- | ------- | --------------------------------------------------------- |
| `level` | `debug`, `info`, `warn`, `error` | `info`  | Minimum log verbosity emitted by gateway and game servers |

## `realm.json` and `node.json` reference

`realm.json` defines the realm topology, gateway listener, database filename, and node/zone assignments:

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

### Realm fields

| Field          | Description                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------- |
| `realm`        | Persistent realm identifier used to scope roles, permissions, audit entries, and characters |
| `host`         | Gateway bind address (e.g., `127.0.0.1`, LAN IP, or `0.0.0.0`)                              |
| `port`         | Gateway listening TCP port                                                                  |
| `database`     | SQLite database filename relative to `paths.data` (or absolute path, or `:memory:`)         |
| `start`        | Zone ID where newly registered accounts spawn (must exist in `nodes[].zones`)               |
| `registration` | Allow `POST /register` to create new accounts (`true` / `false`)                            |
| `nodes`        | Array of game server node objects                                                           |

### Node fields

| Field          | Description                                                                                                           |
| -------------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`           | Unique node identifier (`[A-Za-z0-9_-]{1,64}`)                                                                        |
| `host`         | Listening bind address for this game server                                                                           |
| `port`         | Listening TCP port for this game server                                                                               |
| `endpoint`     | Client-reachable HTTP(S) origin (WS/WSS URL is derived automatically from it)                                         |
| `remoteKeyEnv` | Optional env var name holding a shared secret (32–256 URL-safe chars). Omit for gateway-managed local child processes |
| `zones`        | Non-empty array of zone configs hosted by this node. Duplicate zone IDs fail startup                                  |

### Zone fields

| Field          | Description                                                                                                                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | Must match the internal zone ID stored inside `file` and `[a-zA-Z0-9_-]{1,64}`                                                                                                                           |
| `file`         | Authoritative `.inkforge` file path relative to `paths.worlds` (or absolute)                                                                                                                             |
| `publicExits`  | Transition keys players may trigger directly from the client **Online** menu                                                                                                                             |
| `packs`        | Optional explicit asset packs (`.zip` or folder paths relative to `paths.assets`) always exposed for this zone                                                                                           |
| `dependencies` | Optional namespaced root resource IDs (`namespace:path`) resolved and imported into the zone. Engine content references remain global references rather than being copied into the zone                                                                                                             |
| `channels`     | Map of channel name → allowed event names clients may send to the server                                                                                                                                 |
| `space`        | Optional player-owned space config (`owner`, `collaborators`, `bounds`, `limits`, `prefabs`, `allowTerrain`, `allowScripts`) using the same remote authoring & maintenance lifecycle with restricted Lua |

## Engine-bundled assets

Authored zones, prefabs and shared libraries can reference engine content IDs such as `engine:models/characters/SuperheroBase/Superhero_Male_FullBody.gltf` or their canonical virtual path `engine://models/characters/SuperheroBase/Superhero_Male_FullBody.gltf`. The repository source directory is `public/content/`; its generated client index is `public/content.index.json`, and server builds emit metadata-only `content/index.json`. External packs in `assets/` cannot use the reserved `engine:` namespace and must declare `engine:content` in `requires` when depending on bundled resources. See [Assets & packs](../docs/guide/assets.md) and `THIRD-PARTY-NOTICES.md`.

## Remote world authoring & maintenance lifecycle

Authorized Studio users can browse, maintain, edit, save, and reactivate live server-hosted worlds directly through the existing editor, authentication, permission, and resource systems.

### Editing a connected zone

1. Give a Studio account access, for example with `.\Server\build\gateway.exe access add alice admin` for a trusted local test administrator. Use the narrower world grants below for collaborators.
2. In Studio press **F2** while playing online or open **Esc → Online → Zones**. You can also use **Manage zones without joining** at sign-in.
3. Select the zone. Choose **Take offline** and confirm, or use **Schedule** for a countdown. **Restart zone** requires both maintenance and publish rights. It disconnects players and reloads the saved zone. Failed validation leaves it offline.
4. Once offline, choose **Open in Studio**. **F2** can reopen your last offline zone. The player-only client cannot enter Studio. In Studio, **Save** persists changes to the server. Review new server modules under **Zone** before approving them.
5. Use **Worlds → Bring online**, then exit the editor and join the game again. Editing [RPG definitions](../docs/rpg.md) requires edit, scripts and scripts.server on the world and is unavailable in player spaces.

### Operational states

Each world has its own independent lifecycle state persisted in the gateway's `world_lifecycle` table (surviving both gateway and game server restarts):

- **`online`** — Open for normal gameplay. Studio blocks editing until maintenance starts.
- **`closing`** — Maintenance scheduled with a countdown managed by the gateway (continues even if Studio disconnects). Countdown announcements are broadcast at `300, 180, 120, 60, 30, 15, 10, 5, 4, 3, 2, 1` seconds.
- **`maintenance`** — Gameplay admissions and travel targeting this world are blocked for all accounts (including admins). Connected players have their position/state saved and are disconnected with a maintenance notice. Other worlds hosted on the same server remain online. Authorized editors can modify, save, and validate/reactivate the world.

### Gateway & game server endpoints

| Endpoint                      | Method             | Purpose                                                                                                                                                                                             |
| ----------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/worlds`                     | `GET`              | List worlds visible to the authenticated account with state, revision, counts, permissions, and space info                                                                                          |
| `/worlds/:id/author`          | `POST`             | Issue a single-use authoring ticket for the hosting game server                                                                                                                                     |
| `/worlds/:id/maintenance`     | `POST`             | `{ op: "schedule", delaySeconds, reason }` / `{ op: "cancel" }` / `{ op: "enter", reason }` / `{ op: "online" }` / `{ op: "restart" }` (returns HTTP `422` with `diagnostics` on failed activation) |
| `/author`                     | `WS`               | Delta-based collaborative authoring (`apply`, `save`, `revert`)                                                                                                                                     |
| `/author/zone`                | `GET`              | Download authoritative `.inkforge` bytes (verified with `X-Inkforge-Hash`, cached in Studio's `DownloadCache`)                                                                                      |
| `/author/resource?sha256=...` | `HEAD`/`GET`/`PUT` | Content-addressed binary asset and terrain blob storage (`data/<world-id>/blobs/`)                                                                                                                  |

### World-scoped permissions

The `admin` role includes `world.*`. Grant narrower access per world (`world.<zoneId>.<action>`) or globally (`world.<action>`):

| Permission                  | Grants                                                                 |
| --------------------------- | ---------------------------------------------------------------------- |
| `world.list`                | See worlds in the Remote Worlds browser                                |
| `world.<id>.read`           | Open world content in Studio                                           |
| `world.<id>.maintenance`    | Schedule, cancel, or immediately enter maintenance                     |
| `world.<id>.edit`           | Edit entities, hierarchy, terrain, prefabs, and zone fields            |
| `world.<id>.resources`      | Upload models, materials, textures, and blobs                          |
| `world.<id>.scripts`        | Edit client/restricted Lua scripts                                     |
| `world.<id>.scripts.server` | Author trusted `audience: "server"` Lua scripts                        |
| `world.<id>.save`           | Persist authored changes to `worlds/<file>` without ending maintenance |
| `world.<id>.publish`        | Validate and bring a saved world back online                           |

### Player-owned spaces

Add an optional `space` object to a zone in `realm.json` to share the exact same authoring, maintenance, save, and activation workflow with a player owner and collaborators:

```json
{
  "id": "parcel_alice",
  "file": "parcel_alice.inkforge",
  "space": {
    "owner": "alice",
    "collaborators": ["bob"],
    "bounds": { "min": { "x": 0, "y": -20, "z": 0 }, "max": { "x": 64, "y": 64, "z": 64 } },
    "limits": { "entities": 500, "scripts": 20, "scale": 4, "maxAssetBytes": 2097152 },
    "allowTerrain": false,
    "allowScripts": true
  }
}
```

Space membership never grants `world.<id>.scripts.server`. Any script authored by a space owner or collaborator is forced to `audience: "client"` and `profile: "restricted"`.

## Configure a realm from scratch

To set up a completely independent realm without relying on the sample deployment:

1. Create a realm directory, for example `C:\Realms\MyWorld` (or `/srv/myworld`):
   ```text
   MyWorld/
     server.yaml
     realm.json
     worlds/
     assets/
     data/
   ```
2. Export your authoritative world file from Studio (**Zone → Back up author file**), name it `garden.inkforge`, and place it in `MyWorld/worlds/garden.inkforge`. Note the zone's ID shown in Studio.
3. Place any required client asset `.zip` packs or loose `pack.yaml` folders in `MyWorld/assets/`.
4. Write `MyWorld/server.yaml`:
   ```yaml
   version: 1
   paths:
     realm: realm.json
     runtime: C:\Inkforge\Server\build\runtime # or copy runtime/ into MyWorld/runtime/
     worlds: worlds
     assets: assets
     data: data
   ```
5. Write `MyWorld/realm.json`:
   ```json
   {
     "realm": "myworld",
     "host": "127.0.0.1",
     "port": 7310,
     "database": "accounts.sqlite",
     "start": "<zone-id>",
     "registration": true,
     "nodes": [
       {
         "id": "main",
         "host": "127.0.0.1",
         "port": 7311,
         "endpoint": "http://127.0.0.1:7311",
         "zones": [
           {
             "id": "<zone-id>",
             "file": "garden.inkforge",
             "publicExits": [],
             "dependencies": [],
             "channels": {}
           }
         ]
       }
     ]
   }
   ```
   All scripts in `worlds/` and `assets/` are hashed into memory at boot/load (`scriptDigests` on `World` / `getScriptDigests(zone)` on client) for future integrity verification, while server scripts run directly without manual hash allowlists.
6. Start the gateway pointing at your realm:
   ```powershell
   .\Server\build\gateway.exe --settings C:\Realms\MyWorld\server.yaml
   ```
   Or copy the binaries and `runtime/` into `MyWorld/` and run `gateway.exe` with no arguments.
7. Add `http://127.0.0.1:7310` (plus any approved client script hashes) to each desktop client's `gateways.json`. See [client configuration](../docs/configuration.md).

## Adding, configuring, and hosting worlds

1. Author the zone locally in Studio (or pack from source control with `bun run zone pack`).
2. Keep the authoritative `.inkforge` file (including `audience: "server"` scripts) in `worlds/`. Never serve `worlds/` as a static website.
3. Add a zone entry under the desired node in `realm.json` with its matching `id`, `file`, optional `publicExits`, `dependencies`, and `channels`.
4. For zone-to-zone travel, define matching transitions inside the authored zone file. List only player-selectable exits in `publicExits`; gated exits should call `Net.Travel(sender, key)` from a server behaviour after checking permissions or game state.
5. Restart the gateway (or the affected remote game server) to load the new or updated world. At startup the server automatically derives the stripped client projection using `clientZone` and `publish`.

## Assets: loose folders and ZIP packages

Inkforge reuses the same unified resource system (`src/resources/catalog.ts`, `resolver.ts`, `zip.ts`, `directory.ts`) on both client and server. There is no separate server asset format.

Inside `assets/`, you may place any mix of:

- **Packaged `.zip` archives** built with `bun run pack:assets <folder> <output.zip>` (containing `manifest.json`).
- **Loose source directories** containing `pack.yaml` (same format as `examples/beacons/pack.yaml`).
- **Loose published directories** containing `manifest.json` (extracted ZIP layout).
- **Grouping subfolders** (directories without `pack.yaml` or `manifest.json` are walked recursively; hidden entries starting with `.` are ignored).

### Example loose asset pack (`assets/beacons/pack.yaml`)

```yaml
id: workshop:beacons
revision: '1'
requires:
  - { id: engine:foundation, revision: '1' }
resources:
  - id: workshop:scripts/pulse
    revision: '1'
    kind: script
    file: pulse.lua
    dependencies: []
  - id: workshop:prefabs/beacon
    revision: '1'
    kind: prefab
    file: beacon.yaml
    dependencies:
      - { id: engine:models/marker, revision: '1' }
      - { id: workshop:scripts/pulse, revision: '1' }
```

### Discovery and selective exposure

- The gateway scans `paths.assets` once at startup (`.zip` archives, loose `pack.yaml` source folders and extracted `manifest.json` folders), validates manifests/hashes, topologically orders collections by `requires`, and imports definitions and resolved libraries into the content repository. Source files are never modified or deleted.
- Each zone exposes **only** the exact resources in its environment manifest, including dependencies referenced by that zone's `dependencies` graph. Unused packs in `assets/` are not served to clients joining a zone that does not depend on them.
- Local/offline game-server preparation without a gateway manifest still supports explicit `zone.packs` (relative to `paths.assets` or absolute) and `zone.dependencies`.
- Bytes are read lazily on demand and protected by each connection's zone-specific bearer token.

## Local and remote game server processes

### Local (gateway-managed)

Leave `remoteKeyEnv` unset on a node in `realm.json`. The gateway generates a unique per-child secret, spawns `server` (`server.exe` on Windows) passing `INK_NODE`, `INK_GATEWAY`, `INK_KEY`, `INK_BASE_DIR`, `INK_RUNTIME_DIR`, and `INK_SETTINGS`, monitors heartbeats, kills a hung startup after `nodeStartTimeoutMs`, and restarts exited children with exponential backoff (500 ms to 30 s).

### Remote (independently hosted)

1. On the gateway's `realm.json`, set `remoteKeyEnv` on the remote node to an env var name (e.g. `"EAST_NODE_KEY"`).
2. Generate a random secret (32–256 URL-safe characters matching `^[\w.-]{32,256}$`) and export it in that variable before starting the gateway.
3. On the game server machine, create a directory containing `node.json` (that single node object), `server.yaml` (optional), `worlds/`, `assets/`, `data/`, and access to `runtime/`.
4. Set `INK_GATEWAY` to the gateway origin and `INK_KEY` to the matching secret, then start:
   ```powershell
   $env:INK_GATEWAY = "https://gateway.example.com:7310"
   $env:INK_KEY = "<shared-secret>"
   .\server.exe
   ```
   The server auto-discovers `server.yaml` and `node.json` (or accepts `--settings` / `--node`). Use an OS service manager (systemd, NSSM, Windows Service) to restart remote processes after gateway restarts.

### LAN and public deployment notes

- For LAN testing, bind `host` fields in `realm.json` to your server's LAN IP (or `0.0.0.0`), set each node's `endpoint` to the client-reachable IP/port (e.g., `http://192.168.1.20:7311`), allow the TCP ports through your firewall, and update each client's `gateways.json`.
- Before exposing to the internet, terminate TLS for HTTPS/WSS in front of both gateway and game servers, restrict `/control` to trusted hosts, set `gateway.corsOrigin` to your specific web origin (or `""` for native-only), disable open `registration` if not needed, and keep secrets, session tokens, and backups out of logs.

## Administrative commands and permissions

When running inside or beside a realm installation, omit `realm.json` — the gateway auto-discovers `server.yaml` and `realm.json`:

```powershell
# From the repository root or Server\build:
.\Server\build\gateway.exe access roles
.\Server\build\gateway.exe access inspect alice
.\Server\build\gateway.exe access add alice admin
.\Server\build\gateway.exe access remove alice gm
.\Server\build\gateway.exe access create-role builder
.\Server\build\gateway.exe access delete-role builder
.\Server\build\gateway.exe access apply builder.json
```

Target a different realm with `--settings` or `--realm` (or positional `gateway <realm.json> access ...`):

```powershell
.\Server\build\gateway.exe --settings C:\Realms\MyWorld\server.yaml access add alice admin
```

A running gateway polls `access_versions` every second and pushes permission changes made via CLI to connected game servers and clients automatically.

### Default roles and resolution

- Existing accounts automatically belong to `player`.
- Resolution applies `player` → assigned roles (in assignment order) → per-account overrides. **Last matching layer wins**, including explicit `false`. Within one layer: exact key → longest wildcard prefix (`vale.housing.*`) → `*`. Missing permissions default to deny.

| Default role | Permissions                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `player`     | `account.login`, `account.read`, `server.connect`, `server.move`, `server.interact`, `server.channels`, `server.travel`       |
| `gm`         | `gm.inspect`, `gm.kick`, `gm.message`, `gm.teleport`, `gm.summon`                                                              |
| `admin`      | `account.*`, `server.*`, `gm.*`, `admin.*`, `world.*`, `content.*`, `developer.*` (includes `admin.roles.read`, `admin.access.manage`, `admin.protected`) |

### Custom permissions via `access apply`

Save `builder.json` and run `gateway.exe access apply builder.json`:

```json
{
  "op": "role",
  "role": "builder",
  "permissions": {
    "vale.housing.place": true,
    "vale.housing.remove": false
  }
}
```

Supported `access apply` and `POST /access` operations: `createRole`, `deleteRole`, `add`, `remove`, `rule`, `role`, `override` (plus HTTP-only `roles`, `inspect`, `kick`).

In-game management: open **Esc → Online → Account** for your effective permissions, or **Esc → Online → Admin** (for `gm` / `admin`) to inspect accounts, manage roles, assign memberships, edit rules, and set overrides.

## Persistence, backup, restoration, and relocation

| Data                                                                                                             | Location                                                            | Scope        |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------ |
| Accounts, password hashes (Argon2id), characters (zone, position, yaw), roles, memberships, overrides, audit log | `data/accounts.sqlite` (configurable via `realm.json`'s `database`) | Realm-wide   |
| Declared Lua `ServerProperties` (keyed by stable world ID, entity, script slot and property name)                | `data/<world-id>/properties.sqlite`                                 | World-scoped |

### Backup

- **Cold backup (recommended):** Stop the gateway cleanly (`Ctrl+C`), wait for all server processes to exit, then copy the entire `data/` directory (plus `server.yaml`, `realm.json`, `worlds/`, and `assets/`).
- **Online backup:** Use SQLite-aware backup tools (e.g. `sqlite3 accounts.sqlite ".backup backup.sqlite"`). Do not copy live `.sqlite` files without their `-wal`/`-shm` sidecars.

### Restore

Stop the gateway and servers, replace the target database file(s) inside `data/` (removing stale `-wal`/`-shm` files from an earlier database), and restart the gateway.

### Reassign a world to another game server

1. Stop the gateway (and any affected remote servers).
2. Move the zone entry from one node's `zones` array to another node's `zones` array in `realm.json` (and update `node.json` on remote hosts).
3. If the new server is on a different machine, copy `data/<world-id>/` and `worlds/<world-file>` to that machine. On the same machine sharing `data/`, nothing needs to be moved!
4. Restart the gateway/servers. Because persistence lives under `data/<world-id>/properties.sqlite`, all declared properties remain intact.

### Relocate persistence

Change `paths.data` in `server.yaml` (relative to `baseDir` or absolute), move the existing `data/` contents to the new path while stopped, and restart. Avoid placing SQLite WAL files on network shares.

## Build, initialization, updates, and test isolation

- **Build command:** `bun run build:all` (from repo root) or `bun run build windows` / `bun run build linux` (inside `Server/`).
- **Sample updates** — The build records the hashes of bundled Vale files in `worlds/.vale-sample.json`. Rebuilds refresh files that still match their recorded hashes. Edited or unrecognized files stay in place with a warning. On restart the gateway advances a managed world only when its active and published revisions still match its previous import. Configuration, other packs, authored worlds and player data remain in place.
- **Desktop verification** — After `bun run build:all`, run `bun run smoke:vale` on Windows to check player and Mira animation in both packaged clients before and after joining a disposable local realm.
- **Re-seeding the sample:** Pass `--reset-sample` (`bun run --cwd Server build windows --reset-sample`) only when you explicitly want to overwrite `server.yaml`, `realm.json`, the sample worlds in `worlds/` and bundled files in `assets/vale/`.
- **Custom output dir:** Set `INK_OUTPUT_DIR` to compile into a separate directory without touching `Server/build/`.
- **Test isolation:** Automated tests (`bun test`) compile disposable binaries into an OS temp directory via `INK_OUTPUT_DIR` and clean them up automatically. `bun run smoke:multiplayer` creates a disposable temp `server.yaml`, `realm.json`, and `data/` directory and cleans everything up on exit.

## Lua networking summary

Attach paired `audience: "client"` and `audience: "server"` behaviours to the same entity (see `Server/example/signal.server.lua` and `signal.client.lua`):

```lua
Net.Expose({
    Slot = 0,
    ServerMethods = { Toggle = {} },
    ClientMethods = { Changed = { STRING } },
    ServerProperties = { lit = BOOL },
})
```

- `Net.Side` is `"server"` or `"client"`.
- `Net.Set(name, value)` (server only) persists and replicates declared `ServerProperties`; `Net.Get(name)` and `OnProperty(name, value)` read them on both sides.
- `Access.Can(sender, permission)` and `Access.HasRole(sender, role)` enforce authorization inside server methods and channel handlers using the engine-supplied authenticated `sender`.
- `Net.Player(sender)`, `Net.Teleport(sender, x, z)`, and `Net.Travel(sender, key)` control players server-side.
- `Net.Channel(name)` supports JSON-compatible events and single-response requests (`On`, `Emit`, `Request`), restricted on incoming client messages to the zone's `channels` allowlist.
- Payloads: `BOOL`, `INT`, `FLOAT`, `STRING` (≤1,024 bytes) for RPCs; ≤8 KiB and 12 nesting levels for channel JSON; 16 KiB binary frame limit.
- The `ink:ai_diag` channel is reserved for authoritative hosted AI diagnostics. It cannot be configured in `channels` or registered/emitted by authored Lua.

### Hosted AI diagnostics

Authorised accounts with `developer.ai.inspect` (or `developer.debug`) and the normal `server.channels` permission can inspect live authoritative AI agents from Studio or the Player client through the shared diagnostics panel/provider. An explicit `developer.ai.inspect: false` or denied `server.channels` overrides broader grants. Ordinary gameplay clients receive no AI diagnostic controls or payloads; private AI definitions remain server-only.

Default protective limits are 1 subscription per observer, 16 per zone, 32 per server process, 8 observers per inspected agent, one 48 KiB snapshot per selected agent every 200 ms (5 Hz), and request rate 10 burst + 5/sec. The serialized control message is hard-capped at 49,664 bytes including UTF-8 and JSON envelope; snapshots are truncated or compacted to fit. At full subscription occupancy, the theoretical aggregate ceiling is 32 × 5 × 49,664 B/s ≈ 7.58 MiB/s (≈ 63.6 Mbit/s), with a 48 KiB payload ceiling of 7.5 MiB/s; typical usage is far lower because capture is opt-in per selected agent and only agents actually observed are published. Backpressured control sockets skip frames without dropping the authoritative simulation state.

## Realm Administration Console & Remote Server Management

Authenticated accounts with permission for at least one administration section (for example `admin.gateway.read`, `admin.accounts.read`, `gm.inspect`, `world.list`, `admin.console.read` or `admin.audit.read`) can open the maximised **Realm Administration** modal from the pause menu (`Esc → Realm Administration`) or **Online → Admin** — both while in-game and outside gameplay. Only tabs permitted for the account are shown.

| Tab                     | Capabilities                                                                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**            | Live KPI summary, node health, recent audit log, quick realm-wide announcement                                                                                                                                                   |
| **Accounts**            | Searchable, sortable, paginated table; create/edit accounts, notes, disable/enable, role assignments, permission overrides, password resets, temporary/permanent bans, session revocation, offline character moves, deletion     |
| **Players**             | Realm-wide live players across all nodes with vitals, position, and session duration; kick, ban, authoritative kill (fires `game.vitals.died` via Vitals), private message (chat whisper), goto, summon, and cross-node teleport |
| **Roles & Permissions** | Create/edit/delete roles, wildcard and exact Allow/Deny rules, live updates, effective-permission account inspector                                                                                                              |
| **Gateway**             | Runtime metrics, live settings (registration, log level, TTLs, rate limits, timeouts), realm broadcasts, graceful shutdown                                                                                                       |
| **Servers**             | RCON node table (managed vs remote), runtime metrics, start/stop/restart for gateway-managed nodes, remote shutdown request, live node settings, node announcements, add/edit/remove configured nodes                            |
| **Worlds & Dimensions** | Unified table of zones, dimensions, and pocket dimensions (including unloaded instances); maintenance lifecycle, open in Studio, unload idle pockets, manage pocket templates                                                    |
| **Console & Logs**      | Selectable Gateway or node target, live `WS /admin/stream` log feed, severity/search filter, pause/resume, copy & export `.log`, command input with history and built-in + Lua `Admin.RegisterCommand` execution                 |
| **Audit**               | Searchable, filterable, paginated history of administrative actions (no passwords, hashes, or session tokens stored)                                                                                                             |

### Granular Admin & GM Permissions

All `/admin/*` endpoints and `WS /admin/stream` are individually authorised server-side. Default `admin` grants `admin.*`, `gm.*`, `server.*`, `account.*`, and `world.*`. Default `gm` grants `gm.inspect`, `gm.kick`, `gm.message`, `gm.teleport`, and `gm.summon`.

Fine-grained keys:

- `admin.accounts.read`, `admin.accounts.create`, `admin.accounts.edit`, `admin.accounts.ban`, `admin.accounts.password`, `admin.accounts.sessions`, `admin.accounts.delete`
- `gm.inspect`, `gm.kick`, `gm.ban`, `gm.kill`, `gm.teleport`, `gm.summon`, `gm.message`
- `admin.gateway.read`, `admin.gateway.manage`, `admin.gateway.broadcast`, `admin.gateway.lifecycle`
- `admin.servers.read`, `admin.servers.manage`, `admin.servers.lifecycle`, `admin.servers.announce`
- `admin.pockets.read`, `admin.pockets.manage`
- `admin.console.read`, `admin.console.exec`
- `admin.audit.read`

Console commands enforce the same granular permissions as the corresponding `/admin/*` routes. Gateway console examples: `status` (`admin.gateway.read`), `worlds` (`world.list`, `admin.pockets.read` or `admin.servers.read`), `players` (`gm.inspect`), `maintenance` (world maintenance for `enter`/`cancel`, publish for `online`). Node built-ins require `admin.servers.read` (`status`), `gm.inspect` (`players`), `world.list` (`worlds`), `admin.servers.announce` (`say`), `gm.kick` (`kick`), `gm.kill` (`kill`), `gm.teleport` (`tp`) and `admin.servers.manage` (`loglevel`). Lua `Admin.RegisterCommand` permissions are checked against the caller's live gateway permissions even when the caller is not connected to the target zone.

### Lua Administrative Commands

Non-restricted server scripts can register game-specific RCON console commands separately from ordinary player `Chat` commands:

```lua
Admin.RegisterCommand("spawnboss", function(ctx, args, rawArgs)
    local name = args[1] or "briar_wolf"
    ctx.reply("Spawned " .. name)
end, {
    description = "Spawn a boss entity in this zone",
    usage = "<prefab>",
    permission = "gm.spawn",
})
```

Commands run in the target world's authoritative simulation via `POST /admin/console` (or the **Console & Logs** tab), enforce `permission` against the caller's live permissions, and return structured output lines.

## Multiplayer movement and diagnostics

Deploy the gateway, game nodes, Player and Studio together. Gameplay protocol **v7** changes the binary layout of Move, Player and Node. Older clients must reconnect with a matching build. Animation messages retain opcode 15.

At 20 Hz the client sends a normalized direction for each predicted WASD step. The server uses the latest direction in a batch and applies at most one movement step per tick. If renewals stall, the direction expires after six steps (300 ms including the initial step). Key release, UI capture and switching modes send an explicit stop that cancels queued movement. Click destinations stay client-side and generate finite steps, including the shorter final step. Teleports invalidate commands already in flight.

The server acknowledges consumed or superseded sequences. It can keep moving with the same acknowledgement while holding a direction. The client replays outstanding steps against the authoritative position and tracks identical renewals already covered by held ticks. Local corrections decay only in the renderer. Relocations and corrections over four metres snap immediately.

Remote players and NPCs share a server-tick playback clock. Each history holds up to 12 samples. Playback starts two ticks behind received time and adapts to arrival jitter up to 400 ms. If snapshots run out, the actor holds the last pose. Collision, interactions and scripts use the latest simulation transforms.

Press **F8** in Studio while connected to a world to open **Network Diagnostics**. The traffic graph shows 12 seconds of incoming and outgoing gameplay WebSocket payload rates, excluding transport headers and asset downloads. The panel refreshes four times per second. Press **Esc** to close it. Offline playtests show a disconnected state.

Compare RTT, jitter, target buffer, pending inputs, acknowledgement and last correction distance while holding a direction, turning, stopping against an obstacle and switching to a click destination. A steady 100 ms RTT can have low jitter. If packets arrive in bursts, the jitter estimate rises even if average RTT stays constant. The developer console also reports these values with `developer.debug`.

Run the deterministic movement and animation checks from the repository root.

```sh
bun test Server/tests/movement_pipeline.test.ts Server/tests/npc_replication.test.ts tests/multiplayer_presentation.test.ts tests/npc_presentation.test.ts tests/animation_render.test.ts
```

## Known limitations and unsupported functionality

- **Editing requires maintenance.** Studio collaborators can edit and save the server copy while players are out. Bring the zone online to validate and activate changes.
- **Persistence has limits.** Character location, realm and world PlayerData, GameKeys, NPC minds and declared server properties have storage. Spawned objects, arbitrary transforms and Lua timers are transient. Surviving entity properties persist across edits.
- **Single gateway per realm:** Gateways do not discover or federate with each other. Sharing account storage across multiple machines requires replacing the local SQLite adapter.
- Geographical zones and authored Dimensions have static placement in `realm.json`. The gateway allocates player pockets on managed or independent nodes with `pocketHost` capacity on demand. The node downloads the assigned revision and checks gameplay state out separately. See [migration and backup](../docs/dimensions.md#hosting-and-recovery). Running worlds cannot migrate between nodes.
- **Script sandboxing:** Server zones run in separate Wasmoon VMs with `luaTimeoutMs` per-call timeouts and no GUI bindings, but there is no hard per-script memory quota or isolation against hostile Lua. Deploy only reviewed server scripts.
- **Network transport & scale:** Reliable ordered WebSocket delivery at 20 Hz ticks (can stall under packet loss). MMO-scale concurrency and public TLS deployments have not been load-tested.
- **Lua bootstrap timeout separation:** Server world construction now runs the shared Lua stdlib + scene bootstrap under a bounded 2-second initialization timeout and restores the configured per-gameplay-call `luaTimeoutMs` immediately after `Simulation` construction. This prevents concurrent/cold starts from failing on the default 100 ms gameplay budget; gameplay dispatch timeouts are unchanged. Native Linux hardware should still be exercised in deployment verification. WebLuaBridge does not yet expose a public dynamic execution-timeout API, so this uses its current internal Lua runtime timeout handle; proposed upstream API: `LuaBridge.setFunctionTimeout(ms)` or a scoped `withExecutionBudget(ms, fn)`.
