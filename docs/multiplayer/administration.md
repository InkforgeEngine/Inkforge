# Administration & RCON

Accounts with any `admin.*` or `gm.*` permission can open the maximised **Realm Administration** modal from **Esc → Realm Administration** or **Online → Admin** — both while playing and from the menu.

## Console tabs

| Tab | What you can manage |
| --- | --- |
| **Overview** | Live KPI summary, node health, recent audit events and quick realm broadcasts |
| **Accounts** | Searchable, sortable, paginated accounts; create/edit, notes, disable/enable, role assignments, overrides, password resets, temp/permanent bans, session revocation, offline character moves and deletion |
| **Players** | Live players across **all** nodes with vitals, position and duration; kick, ban, authoritative kill (triggers `game.vitals.died`), whisper, goto, summon and cross-node teleport |
| **Roles & Permissions** | Create/edit/delete roles, exact and wildcard Allow/Deny rules, live propagation and effective-permission inspector |
| **Gateway** | Runtime metrics, live settings (registration, log level, TTLs, rate limits, timeouts), announcements and graceful shutdown |
| **Servers** | RCON node table (gateway-managed vs remote), metrics, start/stop/restart for managed nodes, remote shutdown, live node settings, announcements and node CRUD |
| **Worlds & Dimensions** | Unified table of zones, authored dimensions and pocket dimensions; maintenance controls, open in Studio, unload idle pockets and manage templates |
| **Console & Logs** | Gateway or node target selector, live log stream, severity/search filter, pause/resume, copy/export `.log`, command history and built-in + Lua `Admin.RegisterCommand` execution |
| **Audit** | Searchable, filterable history of administrative actions (no passwords, hashes or session secrets stored) |

## CLI access commands

Run `gateway` with `access` from anywhere beside your realm (pass `--settings` or `--realm` to target a different installation):

```powershell
.\Server\build\gateway.exe access roles
.\Server\build\gateway.exe access inspect alice
.\Server\build\gateway.exe access add alice admin
.\Server\build\gateway.exe access remove alice gm
.\Server\build\gateway.exe access create-role builder
.\Server\build\gateway.exe access delete-role builder
.\Server\build\gateway.exe access apply builder.json
```

A running gateway detects CLI permission changes within a second and pushes them to connected servers and clients automatically.

### Applying custom roles via JSON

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

## Permission resolution & default roles

Evaluation order: `player` → assigned roles (in assignment order) → per-account overrides. **Last matching layer wins**, including explicit `false`. Within one layer: exact key → longest wildcard prefix (`vale.housing.*`) → `*`. Missing keys default to deny.

| Role | Default grants |
| --- | --- |
| `player` | `account.login`, `account.read`, `server.connect`, `server.move`, `server.interact`, `server.channels`, `server.travel` |
| `gm` | `gm.inspect`, `gm.kick`, `gm.message`, `gm.teleport`, `gm.summon` |
| `admin` | `account.*`, `server.*`, `gm.*`, `admin.*`, `world.*` |

Fine-grained keys include:
- `admin.accounts.*` (`read`, `create`, `edit`, `ban`, `password`, `sessions`, `delete`)
- `gm.*` (`inspect`, `kick`, `ban`, `kill`, `teleport`, `summon`, `message`)
- `admin.gateway.*` (`read`, `manage`, `broadcast`, `lifecycle`)
- `admin.servers.*` (`read`, `manage`, `lifecycle`, `announce`)
- `admin.pockets.*` (`read`, `manage`)
- `admin.console.*` (`read`, `exec`)
- `admin.audit.read`
