# Administration & RCON

Accounts with permission for at least one administration section (for example `admin.gateway.read`, `admin.accounts.read`, `gm.inspect`, `world.list`, `admin.console.read` or `admin.audit.read`) can open the maximised **Realm Administration** modal from **Esc → Realm Administration** or **Online → Admin** — both while playing and from the menu. Only tabs permitted for the account are shown.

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

## Live gateway stdio console

When running the gateway interactively or inside a hosted panel (Pelican, Pterodactyl, PufferPanel, Docker, or a local terminal), type administrative commands directly into the gateway's standard input — no separate shell command needed:

```text
help
status
nodes
worlds
players
accounts [search]
create-account <account> <password> [role]
passwd <account> <newPassword>
op <account>
deop <account>
access roles
access inspect <account>
access add <account> <role>
access remove <account> <role>
access create-role <role>
access delete-role <role>
broadcast <message>
kick <account> [reason]
ban <account> [seconds] [reason]
unban <account>
 tp <account> <zone> [x] [y] [z]
 summon <account>
 registration <on|off>
 maintenance <zone> <enter|online|cancel> [reason]
 loglevel <debug|info|warn|error>
 node <nodeId> <command...>
 audit [limit]
 stop
```

Commands executed via stdio run with full `@console` operator authority, push permission changes live to connected servers and clients immediately, and are recorded in the audit log (passwords for `create-account` and `passwd` are automatically redacted as `***`). EOF on stdin does **not** stop the gateway unless `INK_PARENT_PIPE=1` is set, so daemonized/systemd deployments are unaffected.

The **Console & Logs** tab and `POST /admin/console` require `admin.console.exec` and each command's own permission. Gateway console examples: `status` (`admin.gateway.read`), `worlds` (`world.list`, `admin.pockets.read` or `admin.servers.read`), `players` (`gm.inspect`), `maintenance` (world maintenance for `enter`/`cancel`, publish for `online`). Node built-in commands require `admin.servers.read` (`status`), `gm.inspect` (`players`), `world.list` (`worlds`), `admin.servers.announce` (`say`), `gm.kick` (`kick`), `gm.kill` (`kill`), `gm.teleport` (`tp`) and `admin.servers.manage` (`loglevel`). Lua `Admin.RegisterCommand` permissions are evaluated against the caller's live gateway permissions, including for operators who are not connected to the target zone.

## Offline CLI access commands

If you have shell access beside your realm, you can also run `gateway` with `access` (pass `--settings` or `--realm` to target a different installation):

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
| `admin` | `account.*`, `server.*`, `gm.*`, `admin.*`, `world.*`, `developer.*` |

Fine-grained keys include:
- `developer.ai.inspect` (hosted AI diagnostics; also requires `server.channels`; explicit `false` overrides `developer.debug` and `developer.*`) and `developer.debug`
- `admin.accounts.*` (`read`, `create`, `edit`, `ban`, `password`, `sessions`, `delete`)
- `gm.*` (`inspect`, `kick`, `ban`, `kill`, `teleport`, `summon`, `message`)
- `admin.gateway.*` (`read`, `manage`, `broadcast`, `lifecycle`)
- `admin.servers.*` (`read`, `manage`, `lifecycle`, `announce`)
- `admin.pockets.*` (`read`, `manage`)
 - `admin.console.*` (`read`, `exec`)
 - `admin.audit.read`

Hosted AI diagnostics are opt-in and server-authoritative. Default subscription limits are 1 observer subscription, 16 per zone, 32 per server, 8 observers per monitored agent, a 48 KiB snapshot cap at 5 Hz per subscription, and a 49,664-byte serialized message cap including UTF-8 and envelope overhead. The theoretical full-subscription aggregate ceiling is about 7.58 MiB/s (63.6 Mbit/s); ordinary clients and disconnected/unpermitted sessions receive no snapshots. The `ink:ai_diag` channel is reserved and cannot be handled by authored Lua.
