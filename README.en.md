<p align="center">
  <img src="apps/renderer/public/brand/hport-mark.svg" width="112" height="112" alt="HPort logo">
</p>

<h1 align="center">HPort</h1>
<p align="center"><strong>Local-first AI conversation migration workbench</strong></p>
<p align="center">Move conversations safely between Claude Code, Codex, DSH, TRAE, Cursor and other tools while preserving projects, tool calls, reasoning and full context.</p>
<p align="center">
  <a href="https://github.com/luji12311/hport/releases/latest">Download</a> ·
  <a href="https://github.com/luji12311/hport/actions/workflows/ci.yml">CI</a> ·
  <a href="README.md">中文</a>
</p>
<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT License">
  <img src="https://img.shields.io/github/v/release/luji12311/hport" alt="Release">
  <img src="https://github.com/luji12311/hport/actions/workflows/ci.yml/badge.svg" alt="CI">
  <img src="https://img.shields.io/badge/Windows-10%2F11-blue" alt="Windows 10/11">
</p>

HPort is a local-first AI conversation migration workbench. It reads sessions from supported AI tools into a unified intermediate representation, writes them into each target tool's native format, and provides preflight checks, backups, verification, audit history and rollback.

The desktop app uses Electron, React and TypeScript. The migration engine is independent from Electron, so the desktop GUI, CLI and MCP server share the same HCP-1 Core.

## Interface preview

<p align="center"><img src="docs/assets/hport-overview.png" width="920" alt="HPort migration wizard"></p>

## Project focus

### 1. Easy migration between AI applications

HPort is not just a text exporter. Its core goal is to move complete conversations from one AI application to another:

- Automatically discover local sessions in Claude Code, Codex, DSH, TRAE, Cursor, OpenCode, Aider and other tools.
- Preserve user/assistant roles, reasoning, tool calls, tool results, images and artifact references.
- Handle CLI projects, IDE workspaces, subagents and conversation branches.
- Choose native write or handoff based on target capabilities and show every degradation explicitly.

### 2. Migration between computers

HPort also supports cross-device migration:

- Export portable `.hcp` packages containing sessions, assets and integrity metadata.
- Carry a package to another computer through a USB drive, cloud drive or local network.
- Inspect sessions, assets and compatibility on the target computer, then import into the target AI application.
- Everything is processed locally; conversations are not uploaded to an HPort server.

### 3. Hard problems HPort solves

| Challenge | HPort approach |
|---|---|
| Fragmented storage formats | Unified HCP-1 IR for JSONL, Zstd, SQLite, SQLCipher, JSON, protobuf and more |
| Different project/workspace semantics | CLI project and IDE workspace models with automatic reuse or creation |
| Lost tool calls and reasoning | Preserve reasoning, tool calls, tool results, images and artifacts with explicit degradation reports |
| Written data invisible in the target app | Update transcript, indexes, metadata and sidecars, then require native UI acceptance |
| Corrupt data after interruption | Source fingerprints, plan hashes, atomic publication, journals, read-back verification and exact rollback |
| Slow loading with large histories | Parallel discovery, persistent cache, SQLite indexes and on-demand reads |
| Private encrypted databases | SQLCipher decryption, HMAC verification and cache cleanup for tools such as TRAE |
| Plugin permission and safety | Isolated workers, declared filesystem/network permissions, store validation and crash isolation |
| Personal privacy | Local-first with no account, cloud database or conversation upload |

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

## Detailed features

### Conversation library and workspaces

- Aggregate CLI, IDE and desktop AI tools in one interface.
- Group by application, project/workspace and session mode; IDE tools such as TRAE and Cursor use real project directories.
- Search by title and filter by time, project, chat/project mode and lifecycle.
- Preview messages, tool calls, tool results and reasoning.
- Rename, archive, restore and delete local sessions.

### Migration wizard and preflight

- Detect source and target tools automatically and show capability and write-level matrices.
- The third-step preflight only detects the target instead of loading every target session.
- Reuse the source project, choose an existing project/workspace, or use a custom path.
- Skip, copy, fork and overwrite policies with optional automatic backups.
- Scan for common keys, tokens, passwords, private keys and internal URLs; prompt, redact or block.
- Batch migration supports concurrency, per-item results, pause-on-failure and progress updates.

### Plugin store and extensions

- Ten bundled official plugins for Claude Code, Antigravity, TRAE, Cursor, Pi, WorkBuddy, Qwen Code, OpenCode, Aider and Continue.
- Install from a local folder, GitHub or GitCode.
- A repository containing multiple `plugin.json` files is installed as a batch.
- External plugins run in isolated child processes with declared filesystem and network permissions.

### Cross-device transfer packages

- Export portable `.hcp` packages with sessions, assets and integrity metadata.
- Inspect a package on another device and import it into a target tool.
- Package validation, source identification and import reports are included.

### CLI and MCP

- The `hcp` CLI covers discover, read, plan, write, verify, rollback and resume operations.
- `hcp mcp --stdio` exposes the same Core through the Model Context Protocol.
- CLI and desktop share protocol, planner, executor and storage safety logic.

### Safety and recovery

- HCP-1 IR preserves roles, reasoning, tool calls, tool results, images and artifact references.
- Source fingerprints, plan hashes, idempotency keys and stable transfer keys prevent duplicate or unsafe writes.
- File adapters use atomic publication; database adapters use transactions and compensating rollback.
- Pre-write journals, read-back verification, crash recovery and exact rollback.
- Ambiguous commits are marked `COMMIT_UNKNOWN` instead of being reported as success.

### Performance and offline experience

- Parallel discovery, per-plugin timeouts, persistent discovery cache and delayed background refresh.
- Codex uses a SQLite thread index instead of decompressing every ZST rollout.
- Batch migration clears the IR cache per item and yields to the event loop to control memory.
- The core migration flow needs no account, cloud database or conversation upload.

## References and acknowledgements

HPort researched or drew design inspiration from the following projects for storage formats, runtime reads, SQLCipher handling, transcript export and migration safety.

### Cursor, IDE and transcripts

| Project | Reference area |
|---|---|
| [S2thend/cursor-history](https://github.com/S2thend/cursor-history) | Composer, Agent transcript and Store/ACP discovery, search, export, backup and restore |
| [S2thend/cursor-history-mcp](https://github.com/S2thend/cursor-history-mcp) | Cursor history exposed as an MCP service |
| [ay-bh/chat-history](https://github.com/ay-bh/chat-history) | Cursor IDE/CLI/Hooks read-only indexing, BM25 search and incremental fingerprints |
| [skillsynchq/txcript](https://github.com/skillsynchq/txcript) | Unified IDE Composer and CLI Store model, native writes and UI oracle documentation |
| [xhluca/session-migrate](https://github.com/xhluca/session-migrate) | Multi-harness migration and Cursor CLI Store compatibility |
| [Nwflower/dsh-chat-import](https://github.com/Nwflower/dsh-chat-import) | Cursor JSONL, composerHeaders, idempotency, degradation and WAL fingerprints |
| [thomas-pedersen/cursor-chat-browser](https://github.com/thomas-pedersen/cursor-chat-browser) | Workspace/global reads, search and Markdown/HTML/PDF export |
| [saharmor/cursor-view](https://github.com/saharmor/cursor-view) | Cursor history browsing, search and JSON/HTML export |
| [mikhailsal/cursor-chronicle](https://github.com/mikhailsal/cursor-chronicle) | FTS, extraction, statistics, Markdown and backup/restore |
| [Cedriccmh/cursor-trace-exporter](https://github.com/Cedriccmh/cursor-trace-exporter) | Detailed JSON, tool-call and thinking export |

### TRAE, SQLCipher and export

| Project | Reference area |
|---|---|
| [yororoA/Trae2OpenCode](https://github.com/yororoA/Trae2OpenCode) | TRAE runtime CDP reads, pagination, tool results and isolated round trips |
| [0xnolanyu/trae-chat-exporter](https://github.com/0xnolanyu/trae-chat-exporter) | TRAE SQLCipher key recovery and export research |
| [ZedeX/trae-chat-decrypt](https://github.com/ZedeX/trae-chat-decrypt) | TRAE schema evidence, memory key recovery and SQLCipher decryption |
| [yiyiqd/trae-session-export](https://github.com/yiyiqd/trae-session-export) | `server_history_info`, `history_v2` and task-summary fallback |
| [xitula/trae-session-export](https://github.com/xitula/trae-session-export) | TRAE fixed-key compatibility and page decryption |
| [yuanjing001/trae-chats-exporter](https://github.com/yuanjing001/trae-chats-exporter) | Memento/legacy ChatStore thought, tool and finish-summary rendering |
| [ameca42/trae-chat-export-to-markdown](https://github.com/ameca42/trae-chat-export-to-markdown) | Memento `state.vscdb` path discovery |
| [talesov/aitools-extraction](https://github.com/talesov/aitools-extraction) | Schema fingerprints, consistent snapshots and provenance |
| [hexxyan/trae-db-recovery](https://github.com/hexxyan/trae-db-recovery) | Corrupt database recovery and draft fallback |
| [RyanRuiLiu/trae-cn-chat-share](https://github.com/RyanRuiLiu/trae-cn-chat-share) | SQLCipher HMAC, WAL, re-encryption and atomic replacement |
| [fanchen000/ChatExporter](https://github.com/fanchen000/ChatExporter) | Unified tool-call and tool-result message model |
| [Oh-My-Trae/trae-db-decrypt](https://github.com/Oh-My-Trae/trae-db-decrypt) | Memory key recovery and pure-Python page decryption |
| [taxueseek/session-digger](https://github.com/taxueseek/session-digger) | Cross-tool read-only indexing and FTS patterns |
| [shennian-studio/db-archive-skill](https://github.com/shennian-studio/db-archive-skill) | Key recovery, decryption and clean JSONL pipeline |
| [Tools-sammeng5232/chat-export-hub](https://github.com/Tools-sammeng5232/chat-export-hub) | Multi-agent live export hub and scheduling patterns |

### Migration frameworks, protocols and UI

| Project | Reference area |
|---|---|
| [Delight0628/SessionHarbor](https://github.com/Delight0628/SessionHarbor) | Backup, dry-run, transaction and rollback patterns |
| [Model Context Protocol](https://github.com/modelcontextprotocol/modelcontextprotocol) | MCP stdio and tool protocol design |
| [Cursor documentation](https://cursor.com/docs/) | IDE session storage, Share/Fork, Hooks and import/export boundaries |
| [Magpie](https://usemagpie.ai) | Desktop information density and local agent management UI |

These are research and design references. HPort does not bundle their code, and each project remains under its own license. Detailed local research notes live under `docs/implementation/` and are not part of the public repository.

## License

HPort is released under the [MIT License](LICENSE).

Bundled fonts retain their upstream licenses: Noto Sans SC uses the SIL Open Font License, and DejaVu Sans Mono uses the DejaVu Fonts License.

## Documentation

- [Architecture and design](<docs/DESIGN.md>)
- [HCP-1 protocol](<docs/protocol/HCP-1.md>)
- [Plugin development and installation](<docs/plugins/README.md>)
- [Documentation index](<docs/README.md>)
- [Contributing](<CONTRIBUTING.md>)
