# Development (contributors)

This section holds technical internals, benchmarks, resource-resolver contracts and CI/release automation for contributors working **on** the Inkforge engine itself.

If you are building a game or operating a realm, see **[Guide](/guide/)**, **[Lua](/lua/)** or **[Multiplayer](/multiplayer/)**.

## Pages

- **[Architecture & measurements](/engine/implementation)** — module boundaries, terrain/simulation design, benchmarks and verification commands.
- **[Resource system & caching](/engine/resources)** — `Resources` resolver, ZIP/directory adapters, `RevisionStore`, LRU download cache and `authorEntities` scoped authoring contract.
- **[Independent content sources](/engine/content-sources)** — resource catalogs, independent sources, manifests and exact revision handling.
- **[Content architecture](/engine/content-architecture)** — gateway content repository, representations, model regions, runtime scopes, export restrictions and limits.
- **[Gateway worlds](/engine/gateway-worlds)** — immutable world revisions, environment manifests, node delivery, project migration and storage maintenance.
- **[M5 verification](/engine/m5-verification)** and **[M6 verification](/engine/m6-verification)** — observed verification baselines for character appearances and player spaces.
- **[CI & rolling releases](/engine/ci)** — GitHub Actions workflows for builds, tests, rolling releases and GitHub Pages docs.

## Contributor guidelines

- Keep game-specific rules and sample content in project packs (for example `public/packs/vale/`), not hardcoded inside engine TypeScript.
- Keep `src/engine/`, `src/render/`, `src/editor/`, `src/resources/` and `Server/packages/` focused on their own responsibilities.
- Add targeted tests whenever changing terrain, resource formats, Lua lifecycle, permissions or server routes.
- Before pushing: run `bun run typecheck` and `bun test`.
- Licensing: copied TypeScript SDK retains the [LunarRayEngine MIT license](https://github.com/InkforgeEngine/Inkforge/blob/main/src/vendor/yam/LICENSE). WebLuaBridge is distributed under GPL-3.0.
