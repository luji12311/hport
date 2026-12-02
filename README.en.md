# HPort


<p align="center"><a href="README.md">中文</a> | <strong>English</strong></p>
HPort is a local-first AI conversation migration app built with Electron, React, and TypeScript. It reads conversations from supported AI tools, converts them to the HCP-1 intermediate representation, and writes them into a target tool's native storage when that tool supports native writes.

The desktop app, CLI, and MCP server share the same Core migration engine. HPort does not require an account or a cloud service to migrate conversations.

## What HPort does

- Discovers local conversations across CLI, IDE, and desktop AI tools.
- Reads source sessions into a normalized HCP-1 IR.
- Plans migrations with capability checks, conflict policies, backups, and loss reporting.
- Writes native target sessions through adapters.
- Verifies target sessions by reading them back.
- Rolls back failed or unwanted writes through adapter journals or compensating operations.
- Exports and imports portable `.hcp` transfer packages.
- Extends tool support through built-in and external HCP-1 plugins.

Core supports four transfer modes:

| Mode | Purpose |
|---|---|
| `native` | Write the conversation into the target tool's native session store. |
| `handoff` | Create a new target conversation from a portable task/context handoff. |
| `resume` | Build a plan to continue the source conversation in its original tool. |
| `archive` | Create a portable backup without writing a target session. |

## Supported tools

HPort ships with bundled adapters and a curated plugin store. Store plugins are installed from the app's **Plugins** page.

| Tool | Kind | Delivery | Native write |
|---|---|---|---|
| Claude Code | CLI | Bundled; store variant available | Yes |
| Codex | CLI | Bundled | Yes |
| DeepSeek Harness | Desktop | Bundled | Yes |
| Antigravity | IDE | Bundled; Antigravity Native store variant available | Yes |
| Alma | Desktop | Bundled | Yes |
| TRAE | IDE | Store | Read-only |
| Cursor | IDE | Store | Read-only |
| Pi | CLI | Store | Yes |
| WorkBuddy | IDE | Store | Yes |
| Qwen Code | CLI | Store | Read-only |
| OpenCode | CLI | Store | Yes |
| Aider | CLI | Store | Yes |
| Continue | CLI | Store | Yes |

A development-only Mock adapter is also available for CLI tests and deterministic examples.

Native write availability depends on the adapter's declared capabilities, the installed tool version, runtime permissions, and the verification level achieved for the target format. Read-only adapters can still be used as sources and for handoff workflows.

## Local-first privacy

Conversation migration runs on the local machine:

- Source conversations are read from local tool storage.
- Target writes go directly to local tool storage.
- Operation state, audit records, backups, settings, plugin state, and discovery caches are stored locally.
- The migration flow has no account system, cloud database, or conversation upload path.
- Optional network use is limited to app update checks, GitHub/GitCode plugin installation, and capabilities explicitly granted to an external plugin.
- Migration preflight can scan for common secrets, tokens, passwords, private keys, and internal URLs, then prompt, redact, or stop according to the selected policy.
- The Electron renderer uses context isolation, a sandboxed preload boundary, disabled Node integration, a restrictive Content Security Policy, and denied permission requests.

## CLI, MCP, and IDE-style tools

HPort has two related but distinct CLI concepts.

### HPort's CLI and MCP server

The `hcp` CLI and `hcp mcp --stdio` expose the same Core services used by the desktop app. The CLI defaults to a deterministic Mock adapter for development and automation. Use `--adapter core` or set `HCP_ADAPTER=core` to load the bundled real adapters.

```bash
corepack pnpm --filter @harnessbridge/cli build

# Mock workflow
node apps/cli/dist/index.js plugins list --json
node apps/cli/dist/index.js discover --plugin mock --json
node apps/cli/dist/index.js read --plugin mock --session <native-id> --out session.ir.json --json
node apps/cli/dist/index.js plan --source mock --target mock.target --input session.ir.json --dry-run --json

# Real adapters
node apps/cli/dist/index.js plugins list --adapter core --json

# MCP over stdio
node apps/cli/dist/index.js mcp --adapter core --stdio
```

The MCP server exposes `hcp_discover`, `hcp_read`, `hcp_plan`, `hcp_apply`, `hcp_status`, `hcp_verify`, `hcp_rollback`, `hcp_resume`, and `hcp_cancel`.

### CLI vs. IDE tool model

Supported tools declare a kind of `cli`, `ide`, or `desktop`. This metadata does not create a second migration protocol: every tool uses the same HCP-1 adapter contract.

The kind affects target-location behavior:

- IDE tools are organized around workspaces and prefer an existing workspace or a custom workspace path.
- CLI and desktop tools are organized around projects and prefer source-project reuse, an existing project, or a custom project path.
- Read-only tools remain unavailable as native write targets.

## HCP-1 adapter contract

An HCP-1 adapter exports a `HarnessAdapter` object with a manifest and eight required methods:

```ts
interface HarnessAdapter {
  readonly manifest: AdapterManifest;

  detect(ctx: PluginContext): Promise<HarnessDetection>;
  listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage>;
  readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult>;
  planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan>;
  beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation>;
  commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult>;
  verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport>;
  resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan>;

  rollbackWrite?(ctx: PluginContext, operation: WriteOperation): Promise<{ ok: boolean; operationId: string }>;
  operationStatus?(ctx: PluginContext, operationId: string): Promise<OperationStatus>;
  cancelOperation?(ctx: PluginContext, operationId: string): Promise<{ ok: boolean; operationId: string }>;
  dispose?(): Promise<void> | void;
}
```

The manifest declares identity, API/IR versions, capabilities, permissions, limits, compatibility, entrypoints, handoff support, and optional integrity hashes. The full protocol is documented in [HCP-1](<docs/protocol/HCP-1.md>), and plugin packaging is covered in [Plugin development](<docs/plugins/README.md>).

## Migration safety

HPort uses a plan-based write lifecycle:

1. Read the source session and resolve its fingerprint.
2. Generate a target write plan and a canonical plan hash.
3. Create a source snapshot and, when applicable, a target baseline backup.
4. Re-check the source fingerprint before writing.
5. Stage target data and persist an adapter journal.
6. Commit the target write.
7. Read back and verify the target.
8. Mark the operation complete, failed, rolled back, or `COMMIT_UNKNOWN`.

Safety mechanisms include:

- Stable transfer keys and idempotency keys for retries.
- Canonical plan hashes bound to source revision, target baseline, policy, and transformer version.
- Source-change detection between planning and commit.
- Atomic file replacement for file-based adapters.
- SQLite transactions and compensating deletes for database-backed adapters.
- Adapter journals for rollback and crash reconciliation.
- Explicit `COMMIT_UNKNOWN` handling instead of assuming a failed commit.
- Per-item batch results so successful conversations remain usable when another item fails.

Rollback depth is adapter-dependent. File adapters generally restore backups or remove newly created files; database adapters generally delete records created by the operation while preserving reused workspaces or projects.

## Plugins and the built-in store

The **Plugins** page provides:

- A bundled curated store generated from `plugins/registry.json`.
- One-click installation of store adapters.
- Local folder installation.
- GitHub repository installation.
- GitCode repository installation.
- Multi-plugin repository installation.
- Enable, disable, status, version, capability, and error views.
- A shortcut to the local plugin directory.

Store artifacts are bundled with the application at build time; the store catalog is not a remote account service.

External plugins install under `<userData>/harnessbridge/plugins`. Each plugin lives in its own directory and uses `plugin.json` as its HCP-1 manifest. The desktop entrypoint is resolved from `plugin.json.entrypoint` first, then `package.json.main`.

Repository installs accept either a full URL or `owner/repo`, perform a shallow clone, and require Git. The installer recursively discovers `plugin.json` files up to five directory levels, skips repository/build directories, validates every discovered plugin, and installs all valid plugins from a multi-plugin repository.

External adapters run in a child-process worker rather than in the Electron main process. The worker receives a sanitized environment, declared filesystem roots, capability/permission metadata, and structured progress/log messages. A crashed plugin is unregistered and disabled for the current session.

## Performance and caching

HPort separates fast discovery from full session reads:

- Desktop discovery runs adapters in parallel and caches one in-flight promise per plugin.
- Discovery results are cached for ten minutes and persisted locally for faster restarts.
- Stale cached results are returned immediately while a refresh is scheduled.
- Discovery calls have an eight-second desktop timeout.
- Built-in discovery is capped at 2,000 sessions per plugin; external discovery is capped at 1,000.
- Search and project-filtered queries call adapter listing APIs directly instead of relying solely on the discovery snapshot.
- Core caches parsed IR documents in memory and invalidates entries before live source re-reads and after target writes or rollbacks.
- Batch migration uses configurable concurrency, clears the IR cache after each item, yields to the event loop, and requests garbage collection when available.
- SQLite indexes cover jobs, audits, operations, stable transfer keys, idempotency keys, backups, and session overrides.
- The asset gateway supports content-addressed assets, chunked transfer, range reads, and SHA-256 verification.

Cached discovery data is an index, not the source of truth. Migration planning and execution still resolve source fingerprints before native writes.

## Quick start

### Prerequisites

- Node.js 22.13 or newer.
- Corepack with pnpm 11.15.1.
- Git for repository-based plugin installation.
- Windows packaging additionally requires PowerShell and the .NET 8 SDK.

### Install and run the desktop app

```bash
corepack enable
corepack prepare pnpm@11.15.1 --activate
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

### Build and test

```bash
# Type-check every workspace package
corepack pnpm typecheck

# Run the test suites
corepack pnpm test

# Lint engineering scripts and configuration
corepack pnpm lint

# Build all workspace packages serially
corepack pnpm build

# Build only the CLI
corepack pnpm --filter @harnessbridge/cli build

# Build Windows installers and portable artifacts
corepack pnpm dist

# Build packages and run the package smoke test
corepack pnpm package:smoke

# Verify product version consistency
corepack pnpm version:check
```

The root test command runs package tests with Vitest. Coverage includes protocol schemas, plugin SDK behavior, Core planning/execution, source fingerprints, write safety, commit recovery, transfer packages, real-adapter integration, CLI/MCP, renderer utilities, desktop validation, plugin isolation, and multi-plugin installation.

## Repository layout

```text
.
├── apps/
│   ├── cli/                 # hcp command line and MCP stdio server
│   ├── desktop/             # Electron main process, preload, plugin manager, packaging
│   └── renderer/            # React UI, migration wizard, library, settings, plugins
├── packages/
│   ├── core/                # Migration planner/executor, registry, jobs, backups, storage
│   ├── protocol/            # HCP-1 manifests, IR, RPC, transfer plans, package schemas
│   ├── plugin-sdk/          # HarnessAdapter types, stdio server/worker, runtime guards
│   └── adapters/            # Bundled Claude Code, Codex, DSH, Antigravity, Alma, Mock
├── plugins/                 # Curated store adapters and registry.json
├── scripts/                 # Build, packaging, version, SBOM, and release utilities
├── docs/                    # Protocol, plugin, design, and engineering documentation
└── .github/                 # CI workflows
```

## Documentation

- [Architecture and design](<docs/DESIGN.md>)
- [HCP-1 protocol](<docs/protocol/HCP-1.md>)
- [Plugin development and installation](<docs/plugins/README.md>)
- [Documentation index](<docs/README.md>)
- [Contributing](<CONTRIBUTING.md>)
