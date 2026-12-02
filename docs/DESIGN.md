# HPort design

## 1. Purpose and scope

HPort is a local-first migration workbench for AI conversations. It provides one orchestration engine for discovering, reading, planning, writing, verifying, and rolling back conversations across tools with different native storage formats.

HPort is responsible for:

- Normalizing source sessions into HCP-1 IR.
- Negotiating adapter capabilities and permissions.
- Planning target writes and reporting losses.
- Preserving source data and creating recoverable backups.
- Executing native writes through adapters.
- Verifying target state and reconciling uncertain commits.
- Providing desktop, CLI, and MCP entry points.
- Loading built-in and external HCP-1 adapters.

HPort does not provide model inference, provider authentication, cloud synchronization, or a hosted conversation service.

## 2. Architecture overview

```mermaid
flowchart LR
    User[User] --> Desktop[Electron + React desktop app]
    User --> Cli[hcp CLI]
    User --> Mcp[MCP stdio client]

    Desktop --> Main[Electron main process]
    Main --> CoreClient[Desktop CoreClient]
    Main --> PluginManager[Plugin Manager]

    Cli --> Core[HarnessBridge Core]
    Mcp --> Core
    CoreClient --> Core

    Core --> Registry[Plugin Registry]
    Core --> Planner[Transfer Planner]
    Core --> Executor[Transfer Executor]
    Core --> Sessions[Session Service]
    Core --> Jobs[Job Queue]
    Core --> Backups[Backup Manager]
    Core --> Audit[Audit Log]
    Core --> Assets[Asset Gateway]
    Core --> Store[(SQLite or memory store)]

    PluginManager --> Worker[External plugin worker]
    Worker --> Registry
    Registry --> Bundled[Bundled adapters]
    Registry --> External[External adapters]

    Bundled --> NativeTools[Local AI tool storage]
    External --> NativeTools
```

### Core boundaries

- The renderer communicates only through the preload bridge and Electron IPC.
- The Electron main process owns windows, IPC, settings, plugin installation, updater behavior, and process lifecycle.
- `CoreClient` adapts desktop UI operations to the Electron-independent Core API.
- Core owns the migration state machine, planner, executor, job queue, backups, audit log, and persistence.
- Adapters own tool-specific detection and native format conversion.
- External plugins run in child-process workers; the renderer never loads plugin code directly.

## 3. Component responsibilities

| Component | Location | Responsibility |
|---|---|---|
| Desktop main | `apps/desktop/src/main` | Electron lifecycle, IPC, updater, crash logging, `CoreClient`, plugin management |
| Preload bridge | `apps/desktop/src/preload` | Narrow `window.harnessbridge` API exposed to the renderer |
| Renderer | `apps/renderer/src` | Conversation library, migration wizard, history, settings, plugin store and management UI |
| CLI | `apps/cli/src` | `hcp` commands, JSON/NDJSON output, confirmations, exit codes |
| MCP server | `apps/cli/src/mcp.ts` | Stdio JSON-RPC transport and `hcp_*` tools |
| Core | `packages/core/src` | Domain orchestration and migration lifecycle |
| Protocol | `packages/protocol/src` | HCP-1 schemas and TypeScript domain types |
| Plugin SDK | `packages/plugin-sdk/src` | Adapter contract, plugin server/worker, runtime guards, asset clients |
| Bundled adapters | `packages/adapters/*` | Claude Code, Codex, DSH, Antigravity, Alma, and Mock integrations |
| Store plugins | `plugins/*` | Curated adapters distributed through the built-in store |

## 4. Domain model

### 4.1 Adapter manifest

The manifest is the self-description boundary for an adapter. It includes:

- Identity: `id`, `version`, localized `name`, and `description`.
- Protocol compatibility: `schemaVersion`, `apiVersion`, and `irVersions`.
- Process entrypoints for Windows, Linux, and macOS.
- Transport: `stdio-jsonrpc`.
- Capabilities such as `discover`, `read`, `write`, `verify`, `resume.native`, `atomic_write`, and `source_fingerprint`.
- Permissions such as session, asset, filesystem, network, process, environment, and secret access.
- Resource limits for RPC frames, sessions, assets, entries, timeouts, and concurrency.
- Core and harness version compatibility.
- Handoff capabilities and inline-size limits.
- Optional SHA-256 integrity metadata and extension fields.

Effective capabilities are derived from the manifest and granted permissions. A plugin that declares `write` without the required session/filesystem permissions does not become writable merely by declaring the capability.

### 4.2 Intermediate representation

HCP-1 IR is the canonical conversation format used between source and target adapters.

```ts
interface IR {
  irVersion: string;
  session: IRSession;
  entries: IREntry[];
  assets: Asset[];
  checkpoints?: Checkpoint[];
  degradations: Degradation[];
  handoff?: Handoff;
  extensions?: Record<string, unknown>;
}
```

The session records source identity, native locator, source fingerprint, project identity, working directory, model, timestamps, lifecycle, and lineage. Entries contain ordered user, assistant, or system messages. Blocks represent text, reasoning, tool calls, tool results, images, artifacts, and unknown native data.

Important invariants include:

- Entry sequence numbers are continuous from zero.
- Tool call IDs are unique.
- Tool results reference existing tool calls.
- Asset references resolve to declared assets.
- Unknown native blocks are preserved as `unknown` and reported as degradations.
- Error-level degradations block native writes.

### 4.3 Transfer plan

A `TransferPlan` is the immutable description of a proposed migration. It contains:

- Source and target session references.
- Transfer mode.
- Ordered steps and dependencies.
- Required capabilities.
- Conflict and backup policies.
- Stable transfer key.
- Canonical plan hash.
- Source fingerprint and optional target baseline hash.
- Transformer version and policy hash.
- Estimated size, losses, and extension data.

The stable transfer key identifies the logical migration across retries. The plan hash binds the concrete source revision, target baseline, policy, and transformation version. A source update changes the plan hash while preserving the stable transfer key.

### 4.4 Operation record

An `OperationRecord` tracks execution state, progress, attempts, idempotency key, job ID, backup ID, adapter journal token, target reference, commit result, verification report, and error details.

Core persists operations in SQLite in desktop and real CLI modes. The in-memory store is used for tests and embedded use.

## 5. HCP-1 adapter interface

All adapters implement the same TypeScript contract:

```ts
export interface HarnessAdapter {
  readonly manifest: AdapterManifest;

  detect(ctx: PluginContext): Promise<HarnessDetection>;
  listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage>;
  readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult>;
  planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan>;
  beginWrite(
    ctx: PluginContext,
    plan: WritePlan,
    options: BeginWriteOptions,
  ): Promise<WriteOperation>;
  commitWrite(
    ctx: PluginContext,
    operation: WriteOperation,
    options?: CommitWriteOptions,
  ): Promise<WriteResult>;
  verifySession(
    ctx: PluginContext,
    ref: SessionRef,
    expected?: { planHash?: string; sourceRevisionHash?: string },
  ): Promise<VerificationReport>;
  resumePlan(
    ctx: PluginContext,
    ref: SessionRef,
    options?: {
      mode?: "native" | "handoff" | "resume" | "archive";
      dryRun?: boolean;
    },
  ): Promise<ResumePlan>;

  rollbackWrite?(
    ctx: PluginContext,
    operation: WriteOperation,
  ): Promise<{ ok: boolean; operationId: string }>;
  operationStatus?(
    ctx: PluginContext,
    operationId: string,
  ): Promise<OperationStatus>;
  cancelOperation?(
    ctx: PluginContext,
    operationId: string,
  ): Promise<{ ok: boolean; operationId: string }>;
  dispose?(): Promise<void> | void;
}
```

`PluginContext` supplies the manifest, asset client, abort signal, granted permissions, effective capabilities, progress reporting, and structured logging.

The SDK also provides `defineAdapter()` for type-safe adapter declarations and `createPluginServer()` for adapters that expose an HCP-1 stdio JSON-RPC process.

### 5.1 Required behavior

| Method | Contract |
|---|---|
| `detect` | Report installation, health, version, executable, storage roots, accounts, and limitations |
| `listSessions` | Return paginated session summaries without requiring full session reads |
| `readSession` | Convert one native session into HCP-1 IR |
| `planWrite` | Produce a target-specific write plan without mutating the target |
| `beginWrite` | Validate the plan, stage data, and return an operation with a journal token |
| `commitWrite` | Publish staged data according to the adapter's native format |
| `verifySession` | Read back the target and return structured checks |
| `resumePlan` | Return a native command/reference or handoff payload |

Optional methods add rollback, operation-status reconciliation, cancellation, and resource cleanup.

### 5.2 HCP-1 stdio JSON-RPC

The protocol transport is newline-delimited JSON over stdio. Each line is one UTF-8 JSON object. Batch requests are not used.

Core-to-plugin methods include:

- `initialize`
- `shutdown`
- `harness.discover`
- `harness.read`
- `harness.planWrite`
- `harness.beginWrite`
- `harness.commitWrite`
- `harness.rollbackWrite`
- `harness.verify`
- `harness.resume.plan`
- `operation.cancel`
- `operation.status`

Plugins send `progress` and `log` notifications. The desktop worker runtime also supports direct adapter method names used by its bundled worker bridge.

## 6. Runtime models

### 6.1 Desktop runtime

The desktop app uses the real Core by default and connects bundled adapters in-process. External plugins are managed by `PluginManager` and executed in child-process workers.

Desktop-specific responsibilities include:

- Converting UI requests into validated Core calls.
- Maintaining adapter bindings and tool metadata.
- Caching discovery results.
- Running batch migration workers.
- Mapping Core operations to GUI history records.
- Managing plugin installation, enablement, and status.
- Applying sensitive-information policy before migration.
- Producing verification levels for GUI display.

### 6.2 CLI and MCP runtime

The CLI and MCP server use the same Core API and bundled adapters. They do not depend on Electron.

The CLI defaults to Mock mode for deterministic automation. Real mode is selected with:

```bash
node apps/cli/dist/index.js plugins list --adapter core --json
```

or:

```bash
HCP_ADAPTER=core node apps/cli/dist/index.js plugins list --json
```

Real CLI mode stores its SQLite database, assets, backups, and write plans under the configured state directory. The MCP server exposes the same operations through `hcp_*` tools and requires explicit confirmation for native writes.

### 6.3 CLI vs. IDE tool model

Tool kind is metadata, not a separate adapter protocol.

| Kind | Target-location model |
|---|---|
| `cli` | Project-oriented; reuse source project, choose an existing project, or use a custom path |
| `ide` | Workspace-oriented; reuse source workspace, choose an existing workspace, or use a custom path |
| `desktop` | Project/workspace behavior defined by the adapter and native tool |

The same HCP-1 methods are used for every kind. Native target eligibility is determined by capabilities and permissions, not by the kind label.

## 7. Migration lifecycle

```mermaid
sequenceDiagram
    participant UI as Desktop UI
    participant Client as CoreClient
    participant Core as HarnessBridge Core
    participant Source as Source adapter
    participant Target as Target adapter
    participant Store as SQLite / backups

    UI->>Client: inspectMigration(request)
    Client->>Core: discover / listSessions
    Core->>Source: detect + listSessions
    Source-->>Core: summaries + capabilities
    Client->>Core: readSession + planTransfer(dryRun)
    Core->>Target: planWrite
    Target-->>Core: write plan + losses
    Core-->>Client: preflight result

    UI->>Client: startMigration(request)
    loop Each selected conversation
        Client->>Core: readSession(source)
        Core->>Source: readSession
        Source-->>Core: IR
        Client->>Core: planTransfer(ir)
        Core->>Target: planWrite
        Target-->>Core: WritePlan
        Core-->>Client: TransferPlan
        Client->>Core: applyTransfer(plan)
        Core->>Store: persist PLANNED operation
        Core->>Source: re-read + fingerprint check
        Core->>Store: source snapshot / target baseline backup
        Core->>Target: beginWrite
        Target-->>Core: STAGED + journal token
        Core->>Store: persist STAGED operation
        Core->>Target: commitWrite
        Target-->>Core: WriteResult
        Core->>Store: persist COMMITTED operation
        Core->>Target: verifySession
        Target-->>Core: VerificationReport
        Core->>Store: persist COMPLETED or FAILED
        Core-->>Client: operation status
    end
    Client-->>UI: batch result + per-item status
```

### 7.1 Planning

Planning performs the following steps:

1. Normalize source and target references.
2. Read the source IR or accept a supplied snapshot.
3. Validate required capabilities for the selected transfer mode.
4. Resolve conflict, backup, and transformer policies.
5. Resolve the source fingerprint.
6. Ask the target adapter for a write plan.
7. Compute the stable transfer key and canonical plan hash.
8. Return losses, required capabilities, estimated size, and steps.

`planWrite` is side-effect free. A dry run stops before native target mutation.

### 7.2 Execution states

The main execution path is:

```text
PLANNED → RESERVED → STAGED → COMMITTED → VERIFYING → COMPLETED
```

Other important states include:

- `DRY_RUN`: plan validated without native writes.
- `ALREADY_CURRENT`: idempotent retry found the target already current.
- `FAILED`: definitive execution or verification failure.
- `CANCELLED`: operation cancelled before commit.
- `ROLLED_BACK`: adapter rollback completed.
- `COMMIT_UNKNOWN`: commit outcome could not be determined and requires reconciliation.

### 7.3 Idempotency and concurrency

Core serializes operations with the same stable transfer key. It also persists idempotency keys and rejects reuse of a key with a different plan hash.

Retries use attempt-specific idempotency keys while preserving the logical stable transfer key. Completed operations with the same plan hash return the existing result instead of writing again.

The job queue provides persisted job records, progress, cancellation signals, a configurable concurrency limit, and orphan recovery after restart.

## 8. Atomic writes and rollback

### 8.1 Core safety layer

Core applies the same safety envelope to every native write:

- Source fingerprint validation before staging and before commit.
- Source snapshot backup when backup policy allows it.
- Target baseline backup when overwriting an existing target.
- Plan hash validation at adapter boundaries.
- Adapter journal token persisted in the operation record.
- Read-back verification after commit.
- Automatic rollback after definitive staged-write failures.
- Explicit `COMMIT_UNKNOWN` state for ambiguous failures.
- Reconciliation through `operationStatus` followed by verification.

### 8.2 File-based adapters

File-based adapters such as Claude Code, Codex, and DSH use a staged-file journal:

1. Serialize the target-native file.
2. Write it to a temporary staging path.
3. Stage the target manifest.
4. Persist a journal containing paths, hashes, plan hash, and idempotency key.
5. Back up any existing target and manifest.
6. Mark the journal `COMMIT_UNKNOWN` immediately before mutation.
7. Rename staged files into place.
8. Verify the native target.
9. Mark the journal `COMMITTED` and clean up backups when safe.

Rollback restores verified backups or removes files created by the operation. If a required backup is missing or a verified overwrite backup has already been cleaned, the adapter returns `ROLLBACK_NOT_SAFE`.

### 8.3 Database-backed adapters

Database-backed adapters such as Alma use SQLite transactions:

1. Open the target database.
2. Start `BEGIN IMMEDIATE`.
3. Create or reuse the workspace.
4. Insert the thread and ordered messages.
5. Validate row counts and content hashes inside the transaction.
6. Commit.
7. Perform read-back verification.
8. If post-commit verification fails, run a compensating rollback.

Compensating rollback deletes the thread and messages created by the operation. A workspace created by the operation is removed only when it is empty; reused workspaces are preserved.

### 8.4 Native API adapters

Adapters that create native objects through a tool-specific API, such as Antigravity, stage the required native artifacts and persist enough journal metadata to reconcile or remove the created conversation. The exact rollback mechanism depends on the native tool's storage contract.

### 8.5 Commit reconciliation

An ambiguous commit error is not treated as a definitive failure. Core records `COMMIT_UNKNOWN`, then uses adapter status and target verification to determine whether the commit landed.

Resolution can produce:

- `COMPLETED` after successful verification.
- `FAILED`, `CANCELLED`, or `ROLLED_BACK` when the adapter reports a definitive state.
- `ROLLBACK_NOT_SAFE` when evidence remains insufficient.

## 9. Plugin architecture

### 9.1 Plugin package

An external plugin is a directory containing:

```text
my-adapter/
├── plugin.json
├── package.json          # optional
├── dist/
│   └── index.js          # desktop adapter entrypoint
└── README.md
```

`plugin.json` is the HCP-1 manifest. The desktop entrypoint is resolved in this order:

1. `plugin.json.entrypoint`
2. `package.json.main`

The entrypoint must stay inside the plugin directory and export a complete `HarnessAdapter`. Supported export shapes include a default export, a named `adapter` export, CommonJS `module.exports`, and nested CommonJS defaults.

The manifest's `entrypoints` field is separate: it describes optional stdio JSON-RPC process commands for HCP-1 tooling.

### 9.2 Built-in plugin store

The curated store is generated from `plugins/registry.json` during desktop build. The build copies the catalog and plugin artifacts into the desktop distribution and renderer public assets.

The store is therefore bundled and deterministic. Installing a store plugin copies the bundled adapter into the user's plugin directory and loads it through the same external-plugin runtime as a manually installed plugin.

### 9.3 Installation sources

| Source | Behavior |
|---|---|
| Local folder | Validate and copy a plugin directory or multi-plugin repository |
| GitHub | Shallow-clone a repository, validate discovered plugins, copy them, clean up the temporary clone |
| GitCode | Same workflow using `gitcode.com` |
| Built-in store | Copy a curated plugin already bundled with the app |

Repository inputs accept full URLs or `owner/repo`. Git must be available on the host.

Multi-plugin discovery walks up to five directory levels and skips `.git`, `node_modules`, `dist`, `bin`, and `obj`. All discovered plugins are validated before installation. Multi-plugin installs use a repository prefix plus the plugin subdirectory name to avoid collisions.

### 9.4 Plugin runtime

External adapters run in a child process using the bundled plugin worker. Runtime controls include:

- Sanitized environment variables.
- Declared filesystem read/write roots.
- Node permission flags for filesystem and child-process access.
- Manifest-derived network host allowances.
- RPC frame and stderr limits.
- Startup and operation timeouts.
- Abort-signal propagation.
- Structured progress and log notifications.
- Crash detection and automatic unregistration.

Plugin enablement state is persisted in `plugin-state.json`. Disabling a plugin unloads its worker and removes its adapter from Core while preserving its files.

## 10. Privacy and security boundaries

### 10.1 Local data

Conversation content, native writes, backups, operation records, audit events, settings, discovery caches, and plugin state remain local. The migration engine has no cloud conversation store or account dependency.

External network activity is limited to optional update checks, repository-based plugin installation, and external plugin capabilities explicitly declared by the plugin.

### 10.2 Sensitive-information handling

Desktop preflight scans IR content for common:

- API keys.
- Access tokens.
- Private keys.
- Password assignments.
- Localhost and internal URLs.

The selected policy can:

- Prompt before migration.
- Redact matched values in the migration copy.
- Stop the migration when matches are found.

The source session is not modified by redaction.

### 10.3 Electron boundaries

The desktop renderer uses:

- `contextIsolation: true`.
- `sandbox: true`.
- `nodeIntegration: false`.
- `webSecurity: true`.
- Disabled webview tags.
- Disabled permission requests.
- A restrictive CSP.
- External-link handling through the operating system.
- Navigation restrictions that allow only the app renderer and crash page.

### 10.4 Plugin boundaries

Plugins receive only the permissions declared in their manifest and granted by the host. Filesystem access is constrained to declared roots, environment inheritance is controlled, and plugin crashes are isolated from the Electron main process.

Rollback and native-write behavior remain adapter-specific; the host reports the verification level actually achieved rather than assuming every target supports the same native semantics.

## 11. Performance and cache design

### 11.1 Discovery cache

Desktop discovery is optimized for fast startup and repeated library views:

- One cached promise per plugin prevents duplicate concurrent scans.
- Adapters are discovered in parallel.
- Fresh results live for ten minutes.
- Results are persisted to `discovery-cache.json`.
- Stale results are returned immediately.
- A background refresh is scheduled after ten seconds when stale data is used.
- Each discovery has an eight-second timeout.
- Built-in plugins request up to 2,000 sessions; external plugins request up to 1,000.

Search and project-filtered library queries bypass the snapshot and call adapter listing APIs directly.

Discovery cache invalidation occurs after migration completion, rollback, conversation rename/lifecycle changes, and target open/close actions.

### 11.2 IR cache

Core's `SessionService` caches parsed IR by plugin, instance, account, and native session ID. Cache entries are cloned on read to prevent accidental mutation.

Invalidation occurs:

- Before a live source re-read during execution.
- After a target write is verified.
- After rollback.
- After each desktop batch item, when the entire IR cache is cleared to bound memory use.

### 11.3 Batch migration

Desktop batch migration uses configurable worker concurrency. Each item:

- Reads and prepares one source session.
- Plans and applies one transfer.
- Polls operation status.
- Performs desktop-level verification.
- Clears the IR cache.
- Yields to the event loop.
- Requests garbage collection when exposed by the runtime.

This keeps peak memory tied to the configured concurrency rather than the total number of selected conversations.

### 11.4 Persistence and assets

SQLite indexes support operation lookup by stable key and idempotency key, job status, audit operation ID, backup operation ID, and session lifecycle.

The asset gateway provides content-addressed storage, SHA-256 verification, chunked uploads, range reads, and resumable transfer primitives. Transfer packages use the same asset integrity model and validate every packaged file before import.

## 12. Repository layout

```text
.
├── apps/
│   ├── cli/                 # hcp CLI and MCP stdio server
│   ├── desktop/             # Electron main/preload, CoreClient, plugin manager, packaging
│   └── renderer/            # React UI and migration workflow
├── packages/
│   ├── core/                # Planner, executor, registry, jobs, backups, audit, storage
│   ├── protocol/            # HCP-1 schemas and domain types
│   ├── plugin-sdk/          # Adapter SDK, worker/server, runtime guards, asset clients
│   └── adapters/            # Bundled tool adapters and Mock
├── plugins/                 # Curated store plugins and registry.json
├── scripts/                 # Build, package, version, SBOM, and release scripts
├── docs/                    # Protocol, plugin, design, and engineering docs
└── .github/                 # CI workflows
```

## 13. Build and test

### 13.1 Prerequisites

- Node.js 22.13 or newer.
- Corepack and pnpm 11.15.1.
- Git for plugin repository installation.
- PowerShell and .NET 8 SDK for Windows launcher packaging.

### 13.2 Common commands

```bash
corepack enable
corepack prepare pnpm@11.15.1 --activate
corepack pnpm install --frozen-lockfile

# Desktop development
corepack pnpm dev

# Type checking
corepack pnpm typecheck

# Tests
corepack pnpm test

# Engineering lint
corepack pnpm lint

# Full serial workspace build
corepack pnpm build

# CLI-only build
corepack pnpm --filter @harnessbridge/cli build

# Windows distribution
corepack pnpm dist

# Package smoke test
corepack pnpm package:smoke

# Version consistency
corepack pnpm version:check
```

### 13.3 Test areas

The test suite covers:

- HCP-1 manifest, IR, RPC, and transfer schemas.
- Plugin SDK server and asset clients.
- Core planning, execution, verification, rollback, and recovery.
- Source fingerprint strategies and source-change detection.
- Transfer package integrity and import behavior.
- Bundled adapter integration.
- CLI argument parsing, commands, and MCP tools.
- Renderer theme, color, and project-summary utilities.
- Desktop validation and settings.
- Plugin process isolation, runtime guards, crashes, timeouts, cancellation, and multi-plugin installation.

## 14. Extension guide

To add a new AI tool:

1. Create an adapter package under `packages/adapters` or an external plugin under `plugins`.
2. Define a valid HCP-1 manifest with accurate capabilities and permissions.
3. Implement the eight required `HarnessAdapter` methods.
4. Return explicit degradations for unsupported native data.
5. Implement staging, journaling, verification, and rollback for native writes.
6. Add fixtures for discovery, read, write, verification, cancellation, and failure paths.
7. Add the adapter to the appropriate bundled binding or `plugins/registry.json`.
8. Verify the target through the tool's native UI or native read-back contract.

The key design rule is that Core owns orchestration and safety policy, while adapters own native format truth. This keeps GUI, CLI, MCP, and plugins consistent without duplicating migration logic in each front end.
