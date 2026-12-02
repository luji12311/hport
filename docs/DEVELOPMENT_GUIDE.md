# Development guide

This guide covers day-to-day development, packaging, adapter work, Electron debugging, and dual publishing for HarnessBridge/HPort. Product code is versioned from the root [package.json](../package.json); release behavior is defined by the root scripts and [release runbook](engineering/release.md).

## 1. Prerequisites

| Tool | Required version | Purpose |
|---|---|---|
| Windows | Windows 10/11 x64 | Full Electron packaging, launcher build, Authenticode |
| Node.js | 24 recommended; `>=22.13.0` required | Build and script runtime |
| Corepack | Bundled with supported Node.js | Activates the pinned pnpm release |
| pnpm | `11.15.1` | Workspace install and recursive scripts |
| Git | Current stable | Source control, tag checks, plugin installation |
| PowerShell | 7 recommended | Launcher, Safe ZIP, signing, release verification |
| .NET SDK | 8.0 | Builds the Windows launcher |
| Gitleaks or TruffleHog | Optional local tool | Pre-push secret scanning |

The pnpm store is pinned to `.pnpm-store` inside the repository by [pnpm-workspace.yaml](../pnpm-workspace.yaml). Keep it there so installs stay self-contained.

```powershell
node --version
corepack --version
git --version
pwsh --version
dotnet --version
```

## 2. Install

Run commands from the repository root.

```powershell
corepack enable
corepack prepare pnpm@11.15.1 --activate
corepack pnpm install --frozen-lockfile
```

Use `corepack pnpm install` without `--frozen-lockfile` only after an intentional dependency or workspace change, then commit the updated [pnpm-lock.yaml](../pnpm-lock.yaml).

## 3. Repository map

| Area | Path | Responsibility |
|---|---|---|
| Desktop shell | [apps/desktop](../apps/desktop/) | Electron main process, IPC, CoreClient, plugin manager, packaging |
| Renderer | [apps/renderer](../apps/renderer/) | React UI, Vite dev server, renderer tests |
| CLI/MCP | [apps/cli](../apps/cli/) | `hcp` command and MCP stdio entry |
| Protocol | [packages/protocol](../packages/protocol/) | HCP-1 schemas, IR, manifests, RPC types |
| Plugin SDK | [packages/plugin-sdk](../packages/plugin-sdk/) | Adapter interface, worker, runtime helpers |
| Core | [packages/core](../packages/core/) | Discovery, planning, execution, verification, rollback, audit |
| Built-in adapters | [packages/adapters](../packages/adapters/) | First-party native format adapters |
| Store plugins | [plugins](../plugins/) | Self-contained plugin bundles and store registry |
| Engineering scripts | [scripts](../scripts/) | Versioning, SBOM, packaging, release manifests, plugin store |

See the [project map](PROJECT_MAP.md) for the full architecture and data flow.

## 4. Run in development

### Desktop shell

```powershell
corepack pnpm dev
```

The root script delegates to `@harnessbridge/desktop`. It builds the Core bundle, prepares the plugin store, watches main-process TypeScript, starts the renderer, and launches Electron.

The renderer dev server and Electron dev shell both use `127.0.0.1:5173`. Vite preview remains available on `127.0.0.1:4173`.

### Renderer only

```powershell
corepack pnpm --filter @harnessbridge/renderer dev
```

This serves the UI at `http://127.0.0.1:5173`. Electron IPC APIs require the desktop shell, so use the desktop flow for migration and plugin work.

### CLI

```powershell
corepack pnpm --filter @harnessbridge/cli build
node apps/cli/dist/index.js --help

# Real Core and real adapters
$env:HCP_ADAPTER = "core"
node apps/cli/dist/index.js plugins list --json
node apps/cli/dist/index.js discover --plugin mock --json
```

The CLI uses mock mode by default. Set `HCP_ADAPTER=core` for real Core services and first-party adapters.

## 5. Build

```powershell
corepack pnpm build
```

The root build runs workspace packages serially with `--workspace-concurrency=1`. The desktop build typechecks main-process code, compiles TypeScript, bundles CoreClient and the plugin worker, builds the renderer, copies renderer/assets, and rebuilds the plugin store.

Useful targeted builds:

```powershell
corepack pnpm --filter @harnessbridge/protocol build
corepack pnpm --filter @harnessbridge/plugin-sdk build
corepack pnpm --filter @harnessbridge/core build
corepack pnpm --filter @harnessbridge/renderer build
corepack pnpm --filter @harnessbridge/desktop build
```

## 6. Test

```powershell
corepack pnpm test
```

The root test script runs every workspace test script with a 20-second Vitest timeout. Coverage includes protocol, SDK, Core, adapters, CLI/MCP, renderer utilities, and desktop main-process logic.

```powershell
# Targeted suites
corepack pnpm --filter @harnessbridge/core test
corepack pnpm --filter @harnessbridge/adapter-claude-code test
corepack pnpm --filter @harnessbridge/renderer test
corepack pnpm --filter @harnessbridge/desktop test

# One test file
corepack pnpm --filter @harnessbridge/core exec vitest run test/core.test.ts
```

Adapter changes also require the native acceptance gates in [Adding an adapter](#10-adding-an-adapter).

## 7. Lint and typecheck

```powershell
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm lint:fix
```

The current lint gate covers engineering scripts, desktop launcher scripts, Vite configuration, and the ESLint configuration. TypeScript source is primarily gated by `typecheck`, `test`, and `build`.

## 8. Package and release artifacts

### Build the launcher and Windows packages

```powershell
# Directory-only package
corepack pnpm --filter @harnessbridge/desktop pack

# NSIS installer, portable executable, Safe ZIPs, update metadata
corepack pnpm dist

# Full package plus artifact, checksum, SBOM, structure, and signature checks
corepack pnpm package:smoke
```

Default output is `release/`. Override it when needed:

```powershell
$env:HARNESSBRIDGE_RELEASE_DIR = "<RELEASE_OUTPUT_DIRECTORY>"
corepack pnpm package:smoke
```

`package:smoke` expects the current `HPort-*` artifact names:

- `HPort-Setup-<version>-x64.exe`
- `HPort-Portable-<version>-x64.exe`
- `HPort-App-Safe-<version>-x64.zip`
- `HPort-Portable-Safe-<version>-x64.zip`
- `latest.yml`, `*.blockmap`, `sbom.cdx.json`
- `SHA256SUMS.txt`, `release-manifest.json`
- `win-unpacked/HPort.exe`, launcher, `app.asar`, and `app-update.yml`

### Versioning

```powershell
corepack pnpm version:set <VERSION>
corepack pnpm version:check
```

The root version is synchronized to desktop, renderer, and CLI packages. Adapter and plugin packages keep independent versions.

### SBOM and release manifest

```powershell
corepack pnpm sbom:generate
corepack pnpm release:manifest
```

The SBOM is CycloneDX generated from the pnpm lockfile. The release manifest records version, commit, channel, file sizes, and SHA-256 hashes.

### Signing

CI uses `CSC_LINK` and `CSC_KEY_PASSWORD`. The certificate is decoded only into the runner temporary directory. Local signing can use the Windows certificate store; keep PFX files outside the repository.

```powershell
$env:HARNESSBRIDGE_REQUIRE_SIGNATURE = "1"
corepack pnpm package:smoke
```

## 9. Build the plugin store

The store registry is [plugins/registry.json](../plugins/registry.json). Each entry points at a directory under `plugins/`.

```powershell
# Build every store plugin first
corepack pnpm -r --filter './plugins/*' build

# Refresh registry and copy plugin bundles
node scripts/build-plugin-store.mjs
```

Outputs:

- `apps/renderer/public/plugins/registry.json`
- `apps/desktop/dist/plugins/registry.json`
- `apps/desktop/dist/plugins/<plugin-directory>/`

The desktop build invokes this script automatically. Run it manually after editing the registry or replacing a plugin bundle.

## 10. Adding an adapter

Choose the integration path that matches the distribution model.

### A. First-party built-in adapter

1. Create `packages/adapters/<adapter>/` with `package.json`, `tsconfig.json`, `src/index.ts`, fixtures, and tests.
2. Name the package `@harnessbridge/adapter-<adapter>` and depend on `@harnessbridge/plugin-sdk` plus `@harnessbridge/protocol`.
3. Export an adapter created with `defineAdapter`. Implement `detect`, `listSessions`, `readSession`, `planWrite`, `beginWrite`, `commitWrite`, `verifySession`, and `resumePlan`; implement rollback, cancellation, status, and disposal where supported.
4. Keep `manifest.id`, capabilities, permissions, limits, storage roots, and tested harness versions accurate.
5. Add the package to `apps/desktop/package.json` and `apps/cli/package.json`.
6. Import it in [CoreClient.ts](../apps/desktop/src/main/CoreClient.ts) and add a `builtinBindings` entry with harness ID, display name, short name, color, icon, kind, and adapter.
7. Add the package name to `CORE_ADAPTER_PACKAGES` in [cli/core.ts](../apps/cli/src/core.ts).
8. Add an icon under `apps/desktop/assets/tools/` when the UI needs one.
9. Run `corepack pnpm install`, then build, test, and package.

### B. Store or third-party plugin

1. Create `plugins/<plugin>/` with `package.json`, `plugin.json`, `build.mjs`, `src/index.ts`, `scripts/verify.mjs`, fixtures, and `README.md`.
2. Use `plugin.json` as the HCP-1 manifest. Set top-level `entrypoint` to `./dist/index.js`, or provide `package.json.main`.
3. Keep `plugin.json` and the exported `adapter.manifest` deeply equal.
4. Bundle a self-contained ESM `dist/index.js`. The build should fail on imports other than `node:` modules.
5. Declare only permissions and filesystem roots the adapter uses.
6. Add a store entry to [plugins/registry.json](../plugins/registry.json).
7. Add a `pluginToolIdentities` entry in [CoreClient.ts](../apps/desktop/src/main/CoreClient.ts) when custom UI identity is required.
8. Build and verify the plugin, then refresh the store:

```powershell
corepack pnpm --filter @harnessbridge/plugin-<plugin> build
corepack pnpm --filter @harnessbridge/plugin-<plugin> typecheck
corepack pnpm --filter @harnessbridge/plugin-<plugin> verify
node scripts/build-plugin-store.mjs
```

The full plugin contract is in [third-party plugin development](plugins/README.md).

### Acceptance gates

An adapter is ready only after all applicable gates pass:

1. Source discovery, stable fingerprint, and unchanged-source detection.
2. Plan symmetry between planning and execution.
3. Atomic staging, journaling, backup, and commit.
4. Parser round-trip and content/count verification.
5. Native target UI lists the session.
6. Native target UI opens the session with correct title and roles.
7. Resume works, or the result is explicitly handoff-only.
8. Session remains visible after target-app restart.
9. Rollback restores the exact pre-write state.
10. Packaged plugin worker succeeds under declared runtime roots.

Record degradations honestly. A file or database row alone is insufficient evidence of native visibility.

## 11. Debug Electron

### DevTools and process inspection

Unpackaged builds enable DevTools. Use `Ctrl+Shift+I` in the renderer. For main-process inspection:

```powershell
corepack pnpm --filter @harnessbridge/desktop exec electron --inspect=9229 dist-electron/main/main.js
```

Open `chrome://inspect` in Chromium and attach to the Electron main process.

### Log locations

Default Windows log directory:

```text
%APPDATA%\@harnessbridge\desktop\harnessbridge\logs\
```

Key files:

| File | Contents |
|---|---|
| `debug.log` | Structured JSONL for renderer, migration, plugins, updater, and process events |
| `electron-debug.log` | Chromium/Electron native logging |
| `crash.log` | Startup, renderer/child process loss, uncaught errors, exits, recovery |
| `launcher.log` | Launcher exit codes, runtime, restart attempts |
| `startup-error.log` | Startup exception details |
| `startup-trace.log` | Renderer candidate and startup timeline |

Override the data root for an isolated diagnostic run:

```powershell
$env:HARNESSBRIDGE_DATA_DIR = "<DIAGNOSTIC_DATA_DIR>"
corepack pnpm dev
```

Useful environment switches:

| Variable | Effect |
|---|---|
| `HARNESSBRIDGE_DATA_DIR` | Moves application data and logs |
| `HARNESSBRIDGE_RENDERER_URL` | Loads an explicit renderer URL |
| `HARNESSBRIDGE_RENDERER_MODE=file` | Forces file-based renderer loading |
| `HARNESSBRIDGE_DEBUG_LOG` | Overrides the structured debug log path |
| `HARNESSBRIDGE_ELECTRON_LOG` | Overrides the Electron native log path |

### Crash triage

1. Reproduce once with a fresh diagnostic data directory.
2. Capture the four primary logs: `debug.log`, `electron-debug.log`, `crash.log`, and `launcher.log`.
3. Record the last migration, plugin, or renderer event before exit.
4. For native crashes, collect Windows Crash Dumps or WER data from `%LOCALAPPDATA%\CrashDumps`.
5. Redact session content, tokens, absolute user paths, and account identifiers before sharing.

The app disables hardware acceleration, reloads a crashed renderer up to two times, and shows a recovery page after repeated renderer failures.

## 12. Release checklist

1. Update the root version with `version:set`.
2. Update [CHANGELOG.md](../CHANGELOG.md) and relevant compatibility notes.
3. Run a clean frozen install.
4. Run `typecheck`, `test`, `lint`, and `build`.
5. Build and verify every changed plugin; refresh the plugin store.
6. Run `version:check`.
7. Run `package:smoke` with signing enabled for the release pipeline.
8. Inspect installer, portable, Safe ZIPs, update metadata, SBOM, checksums, and manifest.
9. Complete the privacy and secret scan below.
10. Commit release changes and create a tag matching `v<version>`.
11. Push the branch and tag to both GitHub and GitCode.
12. Verify GitHub Actions and the GitCode mirror.
13. Install the signed package on a clean Windows profile and run a portable smoke test.
14. Publish identical verified assets and release notes to both release pages.

## 13. GitHub + GitCode dual publishing

The current GitHub Actions workflow builds, verifies, and creates a GitHub Release. GitCode source mirroring and GitCode release assets require repository configuration or a manual mirror step.

### Configure remotes

```powershell
git remote add github <GITHUB_REPOSITORY_URL>
git remote add gitcode <GITCODE_REPOSITORY_URL>

# When remotes already exist
git remote set-url github <GITHUB_REPOSITORY_URL>
git remote set-url gitcode <GITCODE_REPOSITORY_URL>
```

### Push the same commit and tag

```powershell
git push github HEAD:main
git push gitcode HEAD:main

git tag -a v<VERSION> -m "Release v<VERSION>"
git push github v<VERSION>
git push gitcode v<VERSION>
```

Keep both remotes on the same commit before tagging. A differing mirror commit makes checksum and provenance reviews ambiguous.

### Publish release assets

Upload the same verified files to both release pages:

```text
HPort-Setup-<version>-x64.exe
HPort-Portable-<version>-x64.exe
HPort-App-Safe-<version>-x64.zip
HPort-Portable-Safe-<version>-x64.zip
latest.yml
*.blockmap
sbom.cdx.json
release-manifest.json
SHA256SUMS.txt
```

For GitHub, the tag workflow creates the release automatically. For GitCode, create a release named `v<version>` and upload the same artifacts, or automate the equivalent step in the GitCode pipeline.

### Update feeds

The default build embeds the GitHub latest-release URL. A GitCode-hosted copy can mirror the same files for downloads while the embedded updater still points at GitHub. For GitCode-native auto-update, build a separate distribution with:

```powershell
$env:HARNESSBRIDGE_UPDATE_URL = "<GITCODE_RELEASE_DOWNLOAD_URL>"
$env:HARNESSBRIDGE_UPDATE_CHANNEL = "latest"
corepack pnpm package:smoke
```

Keep that distribution distinguishable from the GitHub feed build, and verify `win-unpacked/resources/app-update.yml` after packaging.

## 14. Privacy and secret scan before push

Run these checks after staging and before every push.

### Staged-change hygiene

```powershell
git status --short
git diff --check
git diff --cached --check
git diff --cached --stat
git diff --cached --name-only
```

Confirm that `.env`, certificates, private keys, PFX/P12 files, logs, databases, session exports, dumps, build output, and local diagnostic directories stay untracked. The baseline exclusions are in [.gitignore](../.gitignore).

### Secret patterns

```powershell
git grep --cached -n -I -E "(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----|CSC_KEY_PASSWORD[[:space:]]*=[[:space:]]*[^$<])" -- . ":(exclude)pnpm-lock.yaml"
```

Review staged additions for credentials in JSON, YAML, PowerShell, TypeScript, test fixtures, screenshots, and release notes.

### Privacy patterns

```powershell
git grep --cached -n -I -E "([A-Za-z]:\\Users\\[^\\]+|/Users/[^/]+|/home/[^/]+|session-[0-9a-f-]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})" -- .
```

Replace real values with `<USER>`, `<HOME>`, `<SESSION_ID>`, `<ABSOLUTE_PATH>`, or another explicit placeholder. Inspect images and logs manually because text scanners miss pixels and binary payloads.

### Full-history scans

When Gitleaks is available:

```powershell
gitleaks git --redact --log-opts="--all"
gitleaks detect --source . --redact --no-banner
```

When TruffleHog is available:

```powershell
trufflehog git file://<REPOSITORY_ROOT> --only-verified
```

A clean working-tree scan doesn't prove a clean history. If a real credential appears in history, rotate it first, then rewrite history according to the repository maintenance policy.

### Final pre-push gate

```powershell
corepack pnpm version:check
git diff --cached --check
git status --short
```

Push only after the staged file list contains intended source, tests, and documentation, with all privacy findings resolved.
