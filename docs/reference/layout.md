# File & folder layout

## Desktop installation

```text
build/Windows x64/          # Player distribution
  InkforgeEngine.exe        # Buntralino host executable
  neutralino.exe            # Neutralino runtime binary
  resources.neu             # Packaged web client bundle
  settings.yaml             # Client settings (preserved on rebuild)
  gateways.json             # Gateway endpoints (preserved on rebuild)
  hotbars.json              # Saved hotbar layouts (created at runtime)

build/Studio x64/           # Trusted authoring host (same layout)
```

Default user directories (when `paths.cache` / `paths.zones` are empty in `settings.yaml`):

- Saved zones: `~/InkforgeEngine/Zones/`
- Download cache: `~/InkforgeEngine/Cache/downloads.sqlite`

## Repository content

```text
public/
  content/                  # Engine-bundled content source (recursive, read-only mount)
    models/                 # Example reference assets
    animations/
  content.index.json        # Generated engine content catalog + metadata
```

`bun run content:index` regenerates `public/content.index.json`; Vite dev/build also regenerates it automatically.

## Server installation

Windows and Linux x64 binaries share one set of config, runtime, worlds, assets and persistent data:

```text
Server/build/
  gateway                   Linux x64 gateway binary
  gateway.exe               Windows x64 gateway binary
  server                    Linux x64 game server binary
  server.exe                Windows x64 game server binary
  server.yaml               Server application settings
  realm.json                Realm topology, nodes, zones and spaces

  runtime/
    glue.wasm               Wasmoon WebAssembly runtime
    scene.lua               Engine Lua bootstrap
    lua/                    Bundled stdlib (engine/*, lib/*, core/*)

  content/
    index.json              Engine content metadata and descriptors (no asset binaries)

  worlds/
    *.inkforge              Authoritative world files (keep private)

  assets/
    *.zip                   Packaged client asset collections
    <pack-dir>/             Loose packs (pack.yaml or manifest.json)

  data/
    accounts.sqlite         Accounts, sessions, bans, roles, audit, world_lifecycle, realm PlayerData
    <world-id>/
      properties.sqlite     World PlayerData, GameKeys, NPC minds & ServerProperties
      blobs/                Content-addressed authoring blobs
    pocket-dimensions/<id>/ Legacy import source (world and properties)
```

## Common npm / bun scripts

| Command | Result |
| --- | --- |
| `bun run dev` | Browser preview on `http://127.0.0.1:3000` |
| `bun run desktop` | Launch desktop dev window |
| `bun run build:all` | Build Studio, Player, Windows & Linux servers |
| `bun run build:studio` | Build `build/Studio x64` |
| `bun run build:desktop` | Build `build/Windows x64` |
| `bun run typecheck` | Run TypeScript typecheck |
| `bun test` | Run headless test suite |
| `bun run smoke:multiplayer` | Launch both desktop apps against a disposable temp realm |
| `bun run smoke:content` | Launch packaged Studio and Player against a disposable gateway with the prepared content packs |
| `bun run content:demo` | Regenerate `public/content-demo.inkforge` |
| `bun run pack:assets <dir> <out.zip>` | Package a resource pack into a `.zip` |
| `bun run zone unpack <file> <dir>` | Unpack `.inkforge` for source control |
| `bun run zone pack <dir> <file>` | Pack folder into private author `.inkforge` |
| `bun run zone publish <dir> <file>` | Pack folder into stripped client `.inkforge` |
| `bun run profile` | Run generation, storage, meshing & simulation benchmarks |
| `bun run starter` | Rebuild `public/starter.inkforge` from `src/project/starter.ts` |
