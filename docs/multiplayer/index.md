# Multiplayer & hosting

Inkforge ships compiled Windows and Linux x64 **gateway** and **game server** binaries. One gateway handles authentication, realm permissions, persistence, routing and child-server supervision across any number of zones and server processes.

```text
Gateway                  :7310   (accounts, sessions, RBAC, routing, /admin/*)
│
├── West Server          :7311
│   ├── Amberwind Vale
│   └── Old Mill
│
└── East Server          :7312
    └── Harbor
```

## Quick start (sample realm)

From the repository root (after `bun run build:all` or extracting `Inkforge-Server-x64.zip`):

```powershell
# Windows
.\Server\build\gateway.exe
```

```bash
# Linux
chmod +x ./Server/build/gateway ./Server/build/server
./Server/build/gateway
```

1. Wait for **`Ready west`** and **`Ready east`**. The gateway discovers `server.yaml` and `realm.json` automatically and starts both game servers for you.
2. Open **`build/Studio x64/InkforgeEngine.exe`** or **`build/Windows x64/InkforgeEngine.exe`**.
3. Choose **Esc → Multiplayer → Local Vale**, enter a username (3–32 chars) and password (10–128 chars), and click **Create account**.
4. Open the other desktop app with a second account. Press <kbd>E</kbd> beside the west signal — both players see it light up immediately.
5. Try **Esc → Online → Travel → mill**, then **harbor**, to test same-server and cross-server travel.
6. Press <kbd>Ctrl</kbd>+<kbd>C</kbd> in the gateway terminal to shut down cleanly.

## Make yourself an administrator

Register your account first, then type into the running gateway console (works directly in hosted panels like Pelican, Pterodactyl, PufferPanel, Docker, or your local terminal):

```text
access add YourName admin
```

(Or simply `op YourName`.) Type `help` in the gateway console to see all live commands (`status`, `nodes`, `worlds`, `players`, `create-account`, `passwd`, `op`, `deop`, `access`, `node`, `stop`, and more).

Permissions push live to connected clients and servers immediately. Open **Esc → Realm Administration** (or **Online → Admin**) to open the 9-tab management console.

If you prefer an offline CLI command from the repository root (or inside `Server/build`):

```powershell
.\Server\build\gateway.exe access add YourName admin
```

## LAN & public hosting checklist

- **LAN:** Set `host` fields in `realm.json` to your LAN IP (or `0.0.0.0`), update each node's `endpoint` (e.g. `http://192.168.1.20:7311`), allow TCP ports `7310–7312`, and update each client's `gateways.json`.
- **Internet:** Terminate TLS (`HTTPS`/`WSS`) in front of both gateway and game servers, restrict `/control` to trusted hosts, set `gateway.corsOrigin` to your specific web origin (or `""` for native-only), and disable open `registration` if running a private realm.

## Next steps

- [Configuration & files](/multiplayer/configuration) — `settings.yaml`, `gateways.json`, `server.yaml`, `realm.json` and CLI flags.
- [Remote authoring & maintenance](/multiplayer/remote-authoring) — take zones offline, edit in Studio, save and bring back online.
- [Administration & RCON](/multiplayer/administration) — accounts, players, roles, servers, pocket dimensions, live logs and console commands.
