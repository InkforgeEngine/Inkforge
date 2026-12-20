# InkforgeEngine

Build a landscape, attach Lua to objects and test the result without closing the world editor. Inkforge is a runtime-first 3D engine for Windows and the browser with a Three.js renderer, editable heightfields and YamAssetStudio models.

![Amberwind Vale, the bundled starter zone](docs/amberwind.png)

## Take a first walk

Install Bun, then run these commands from the repository.

```powershell
bun install --frozen-lockfile
bun run dev
```

Open the loopback URL printed by Vite in a WebGL 2 browser. For the native development window run `bun run desktop` instead. The first desktop build or launch downloads the Neutralino binaries.

Click the path or use WASD. Drag with the right button to orbit and scroll to zoom. Press **E** at the starting point. The west signal lifts and calls the east signal through an authored connection. Their heights differ because each instance overrides its own properties.

Press **F2** to open the editor. Select **West signal** and open **Lua** to inspect the behaviour. Change `lift` in the inspector. Choose **Playtest**, press **E**, then press **Esc**. The authored stone stays at its original position. Click **Save** to keep your edits. **Exit** returns to runtime.

![Inkforge Studio with a selected signal and move gizmo](docs/studio.png)

## Build a project

- [Create a zone, save it and publish a world](docs/README.md)
- [Import models, texture atlases and relief maps](docs/assets.md)
- [Build a ZIP pack, configure download caching and scope player edits](docs/resources.md)
- [Write Lua behaviours and connect signals](docs/lua.md)
- [Architecture, validation and performance](docs/implementation.md)

| Command | Result |
| --- | --- |
| `bun run pack:assets examples/beacons build/beacons.zip` | Build the sample pack for **Library → Mount ZIP pack** |
| `bun run build:studio` | Trusted local authoring host in `build/Studio x64` |
| `bun run build:desktop` | Runtime distribution in `build/Windows x64` |
| `bun run build` | Web output in `app/` |
| `bun run preview` | Serve the last web output |
| `bun run typecheck` and `bun test` | Verify TypeScript and headless contracts |
| `bun run profile` | Local generation, storage, meshing and simulation measurements |
| `bun run starter` | Rebuild the bundled example from `src/project/starter.ts`. This overwrites `public/starter.inkforge` |

Launch **InkforgeEngine.exe** from the desired folder. Keep `neutralino.exe` and `resources.neu` beside it. Build the variants sequentially because both use the same packaging directory. The Studio build is for trusted developers. Distribute the runtime variant to players.

Local development grants editor access. Set `VITE_INKFORGE_EDITOR=0` before starting Vite to verify the denied state. The default production build denies the editor. An explicit `VITE_INKFORGE_EDITOR=1` opts a web build into local authoring. Capabilities control application operations. They provide no account authentication or protection from someone who controls the machine. Open only trusted projects and Lua.

## Contributing

Keep gameplay in project resources. The example's art and model provider live in `src/project`. Engine state, simulation, rendering and authoring have separate modules. Add a focused test when changing terrain, resource formats, lifecycle or permissions. Run the checks above and exercise the affected workflow.

The copied TypeScript SDK retains its [LunarRayEngine MIT license](src/vendor/yam/LICENSE). WebLuaBridge is distributed under GPL-3.0. Review dependency notices and the rights to your own assets when preparing a release. The starter contains original project art and no external LunarRay atlas images.
