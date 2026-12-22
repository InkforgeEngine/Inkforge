# CI & rolling releases

The repository runs two GitHub Actions workflows under `.github/workflows/`.

## 1. Builds, tests & rolling releases (`ci-release.yml`)

Runs on `windows-latest` for every push and pull request targeting `main` or `develop` (plus manual `workflow_dispatch`):

1. Checks out source with full history and installs Bun `1.4.4`.
2. Installs root and `Server/` dependencies with `--frozen-lockfile`.
3. Runs `bun run typecheck` and `bun test`.
4. Runs `bun run build:all` (Studio, Player, Windows & Linux servers).
5. Packages `Inkforge-Player-Windows-x64.zip`, `Inkforge-Studio-Windows-x64.zip`, `Inkforge-Server-x64.zip` and `SHA256SUMS.txt`.
6. Uploads workflow artifacts (`retention-days: 14`).
7. On pushes to `main` or `develop`, force-updates the rolling tag and release:
   - **`main`** → tag `rolling-release` (latest release).
   - **`develop`** → tag `rolling-test` (prerelease).

::: tip Test isolation in CI
`Server/tests/gameplay_realm.test.ts` stages its own temporary `runtime/` via `stageRuntime()`, and `Server/tests/` compile disposable binaries via `INK_OUTPUT_DIR` so the full test suite passes on clean checkouts before `build:all` runs.
:::

## 2. Documentation site (`docs.yml`)

Runs on `ubuntu-latest`:

- **Pull requests** targeting `main` or `develop`: installs `docs/` dependencies with Bun and runs `bun run build` as a link/build check (no deploy).
- **Pushes to `main`** (touching `docs/**` or `.github/workflows/docs.yml`) and `workflow_dispatch`: builds `docs/.vitepress/dist`, uploads the Pages artifact and deploys via `actions/deploy-pages@v4`.

The site base path defaults to `/<repo>/` in GitHub Actions and can be overridden with `DOCS_BASE`.

### Previewing docs locally

```powershell
cd docs
bun install
bun run dev      # http://localhost:5173
bun run build    # static output in docs/.vitepress/dist
bun run preview  # serve the built site
```
