# What is Inkforge?

Inkforge is a **world-building, RPG authoring and multiplayer engine** built for desktop creators. Open a sunlit highland lake, sculpt terrain, place YamAssetStudio props, write Lua scripts, configure items and NPCs, and press **Playtest** — all in the same window.

![Amberwind Vale, the bundled starter zone](/amberwind.png)

## How the pieces fit together

- **Player app** — runs games offline or connected to a multiplayer realm. No editor tools are included.
- **Studio app** — includes the exact same player runtime plus the full world editor (`F2`), script IDE, RPG catalog workspace, asset browser and dungeon editor.
- **Gateway & game servers** — compiled Windows and Linux x64 binaries that handle accounts, permissions, realm-wide persistence, zone hosting, pocket dimensions and live RCON administration.
- **Resource packs** — self-contained loose folders or `.zip` archives holding models, textures, composite materials, prefabs, Lua scripts and shared RPG/AI libraries.

## Built around a clear split

Inkforge separates **engine capabilities** from **game rules**:

| Layer | What lives here |
| --- | --- |
| **Engine** | Terrain, dungeon geometry, physics/collision, asset loading, networking, accounts, RBAC permissions, persistence, UI shell |
| **Your game** | Items, stats, abilities, damage formulas, factions, dialogue trees, quests, deployables, chat & admin commands |

Nothing forces a fixed combat system, character class list or quest format. You compose the RPG you want using Studio's catalogs and reusable Lua modules.

## Where to go next

- Ready to launch? Go to [Install & run](/guide/install).
- Want to jump straight into controls? Read [Play & controls](/guide/controls).
- Hosting friends or a community realm? See [Multiplayer & hosting](/multiplayer/).
