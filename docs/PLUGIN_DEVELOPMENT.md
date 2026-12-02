# HPort plugin development

This guide describes how to build, verify, package, and publish an HCP-1 plugin for HPort. The normative references are the [plugin SDK](../packages/plugin-sdk/src/types.ts), [protocol schemas](../packages/protocol/src/manifest.ts), and [HPort plugin-development contract](../skills/hport-plugin-development/SKILL.md).

An HCP-1 plugin discovers a target harness, reads its native sessions into HPort IR, plans and executes writes, verifies the result, and produces a resume or handoff plan. A native write is complete only when the target application itself lists the session, opens it, and preserves it after restart. Native resume is required when `resume.native` is declared; otherwise the result is explicitly handoff-only.

## 1. Choose the integration mode

| Mode | Use when | Required behavior |
|---|---|---|
| Read-only | The native format is understood, while write or resume evidence is incomplete | Implement the full adapter surface; return handoff plans; keep native commit and native resume disabled |
| Native write | The official storage model and a native acceptance oracle are available | Publish native artifacts atomically, maintain indexes and sidecars, verify by readback, and support exact rollback |
| Handoff-only | The target has no stable native import path | Preserve the conversation as Markdown or prompt content and report every loss explicitly |

Declare only capabilities and permissions that the implementation actually uses. A read-only plugin remains a valid HCP-1 plugin when its degradations are explicit.

## 2. Plugin repository layout

A single plugin uses this layout:

```text
my-harness-plugin/
├── plugin.json
├── package.json
├── tsconfig.json
├── build.mjs
├── src/
│   └── index.ts
├── scripts/
│   ├── verify.mjs
│   └── worker-smoke.mjs
├── fixtures/
└── README.md
```

The built artifact is `dist/index.js`. Keep source, fixtures, and verification scripts in the repository; ship the self-contained bundle with the plugin.

A multi-plugin repository uses one independent directory per adapter:

```text
harness-plugins/
├── plugins/
│   ├── alpha/
│   │   ├── plugin.json
│   │   ├── package.json
│   │   ├── build.mjs
│   │   └── dist/index.js
│   └── beta/
│       ├── plugin.json
│       ├── package.json
│       ├── build.mjs
│       └── dist/index.js
└── README.md
```

Each plugin directory owns a unique `manifest.id`, version, capabilities, permissions, runtime roots, fixtures, and verification commands.

## 3. Implement `HarnessAdapter`

The SDK exports `defineAdapter`, `HarnessAdapter`, `PluginContext`, and the protocol types. The required interface is:

```ts
import { defineAdapter } from "@harnessbridge/plugin-sdk";
import type {
  AdapterManifest,
  BeginWriteOptions,
  CommitWriteOptions,
  HarnessDetection,
  OperationStatus,
  PlanWriteInput,
  PluginContext,
  ReadSessionResult,
  ResumePlan,
  SessionPage,
  SessionQuery,
  SessionRef,
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/plugin-sdk";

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

| Method | Contract |
|---|---|
| `detect` | Report installation, health, harness version, executable, storage roots, accounts, and limitations |
| `listSessions` | Return stable summaries with pagination, search, project filters, lifecycle, and source presence |
| `readSession` | Parse native data into schema-valid IR with source fingerprint and degradations |
| `planWrite` | Resolve the same target that execution will use; report losses, capabilities, assets, size, and dry-run behavior |
| `beginWrite` | Validate plan and source, stage bytes, write the journal, and return a recoverable operation |
| `commitWrite` | Revalidate staged bytes, publish atomically, reconcile partial publication, and return verification |
| `verifySession` | Check source revision or target plan hash, artifact hash, counts, roles, project mapping, and sidecars |
| `resumePlan` | Return a native command or explicit handoff content; report semantics such as fork-creates-new-session |
| `rollbackWrite` | Restore every primary and sidecar artifact to its exact pre-write state |
| `operationStatus` | Expose durable operation state, including `COMMIT_UNKNOWN` |
| `cancelOperation` | Cancel safely and clean staged artifacts |
| `dispose` | Release handles, timers, child processes, and in-memory operation state |

The worker accepts `module.adapter`, `module.default`, the module itself, and a nested CommonJS default. The preferred ESM export is:

```ts
export const adapter = defineAdapter({
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
  rollbackWrite,
  operationStatus,
  cancelOperation,
  dispose,
});

export const { manifest } = adapter;
export default adapter;
```

## 4. Define `plugin.json` and runtime roots

`plugin.json` is the HCP-1 manifest plus one desktop-install field: top-level `entrypoint`. The worker imports that module; the `entrypoints` arrays describe the standalone stdio JSON-RPC command.

```json
{
  "schemaVersion": 1,
  "id": "com.example.plugin.demo",
  "version": "0.1.0",
  "apiVersion": "1.0",
  "irVersions": ["1.0"],
  "name": {
    "zh-CN": "示例 Harness",
    "en": "Example Harness"
  },
  "description": {
    "zh-CN": "示例 Harness 的 HCP-1 适配器",
    "en": "HCP-1 adapter for Example Harness"
  },
  "publisher": {
    "id": "example",
    "name": "Example"
  },
  "entrypoints": {
    "windows": ["node", "dist/index.js"],
    "linux": ["node", "dist/index.js"],
    "macos": ["node", "dist/index.js"]
  },
  "transport": "stdio-jsonrpc",
  "capabilities": [
    "discover",
    "read",
    "write",
    "verify",
    "resume.native",
    "resume.handoff",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "images.reference",
    "artifacts",
    "timestamps.message",
    "usage.tokens",
    "lineage",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
    "native_version_pinning"
  ],
  "permissions": [
    "session.discover",
    "session.read",
    "session.write",
    "asset.read",
    "asset.write",
    "fs.read",
    "fs.write",
    "env.read"
  ],
  "limits": {
    "maxRpcFrameBytes": 16777216,
    "maxSessionBytes": 536870912,
    "maxAssetBytes": 104857600,
    "maxAssetsPerSession": 10000,
    "maxEntriesPerRead": 100000,
    "operationTimeoutMs": 300000,
    "maxConcurrentOperations": 2
  },
  "compatibility": {
    "core": ">=0.1.0",
    "harnessVersions": [">=1.0.0"],
    "testedHarnessVersions": ["1.0.0"]
  },
  "handoff": {
    "markdown": true,
    "prompt": true,
    "referenceFile": false,
    "maxInlineBytes": 32768
  },
  "extensions": {
    "storageRoots": ["~/.example-harness"],
    "format": ["example-session-jsonl-v1"],
    "nativeWrite": "official-jsonl-atomic",
    "readOnly": false,
    "official": {
      "repository": "https://github.com/example/example-harness",
      "package": "@example/harness",
      "documentation": "https://example.invalid/docs"
    },
    "parserProfiles": [
      {
        "id": "example-session-jsonl-v1",
        "version": 1,
        "verification": "official-source-verified"
      }
    ],
    "runtime": {
      "env": ["EXAMPLE_HARNESS_HOME"],
      "fs": {
        "read": ["~/.example-harness"],
        "write": ["~/.example-harness"]
      },
      "network": {
        "allowHosts": []
      }
    }
  },
  "entrypoint": "./dist/index.js"
}
```

Keep the protocol fields in `plugin.json` deeply equal to `adapter.manifest`. The top-level `entrypoint` is install metadata and is excluded from that comparison.

### Runtime root rules

| Root | Behavior |
|---|---|
| `pluginRoot` | Always readable; contains the installed plugin and its bundle |
| `dataRoot` | `<plugin-directory>/.harnessbridge`; always writable when `fs.write` is granted |
| `extensions.runtime.fs.read` | Additional readable roots |
| `extensions.runtime.fs.write` | Additional writable roots |
| `runtime.fs.readRoots` / `runtime.fs.writeRoots` | Accepted aliases |
| `extensions.fsReadRoots` / `extensions.fsWriteRoots` | Accepted aliases |
| `extensions.storageRoots` | Discovery metadata; enforcement uses the runtime roots above |

Root values beginning with `~` resolve from the process home directory. Other relative values resolve from the plugin directory. The runtime checks both lexical paths and canonical paths, including symlinks.

Additional rules:

- Grant `fs.read` before declaring readable roots and `fs.write` before declaring writable roots.
- Treat a user-selected workspace as metadata unless that exact path is an approved runtime root.
- Stage temporary files inside an allowed data root or beside the final target for same-filesystem rename.
- `runtime.env` records expected environment variables. With `process.exec` and `fs.read`, keys ending in `_BINARY` can add the executable directory to readable roots.
- `env.read` controls environment inheritance. The runtime always supplies a small safe baseline and blocks loader-sensitive variables.
- `network.http` controls network access; `runtime.network.allowHosts` narrows the allowed hostnames.
- `process.exec` controls child processes. Native addons, worker threads, inspector sessions, and host-process signals stay restricted.
- `dynamicFsRoots` is descriptive in the current desktop runtime. A custom root outside the defaults requires an explicit packaged runtime grant.

## 5. Build a self-contained `dist/index.js`

The installed worker loads one ESM file. Bundle the SDK, protocol, and plugin dependencies into that file. The final import graph may contain only `node:` specifiers.

`package.json`:

```json
{
  "name": "@example/harnessbridge-plugin-demo",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "exports": {
    ".": {
      "import": "./dist/index.js"
    }
  },
  "files": ["dist", "plugin.json", "README.md"],
  "engines": {
    "node": ">=22.13.0"
  },
  "scripts": {
    "build": "node ./build.mjs",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "verify": "node ./scripts/verify.mjs",
    "worker-smoke": "node ./scripts/worker-smoke.mjs"
  },
  "dependencies": {
    "@harnessbridge/plugin-sdk": "workspace:*",
    "@harnessbridge/protocol": "workspace:*"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "esbuild": "^0.28.2",
    "typescript": "^5.9.3"
  }
}
```

`build.mjs`:

```js
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(pluginRoot, "dist", "index.js");

const result = await build({
  entryPoints: [path.join(pluginRoot, "src", "index.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  minify: false,
  metafile: true,
  logLevel: "info",
});

const imports = Object.values(result.metafile.outputs).flatMap((output) =>
  output.imports.map((entry) => entry.path),
);
const externalImports = imports.filter((entry) => !entry.startsWith("node:"));
if (externalImports.length > 0) {
  throw new Error(`Self-contained bundle contains external imports: ${externalImports.join(", ")}`);
}

const info = await stat(outfile);
console.log(`Built self-contained dist/index.js (${info.size} bytes)`);
```

The verifier should also import the built file and check:

1. `adapter` and `manifest` are exported.
2. The default export equals `adapter`.
3. `plugin.json` protocol fields deeply equal `adapter.manifest`.
4. `entrypoint` equals `./dist/index.js`.
5. Every required adapter method is a function.
6. The bundle contains only `node:` imports.
7. Capabilities, permissions, runtime roots, and compatibility metadata match the implementation.

## 6. Parser and writer requirements

### Parser

- Start from the official export format, public API, or version-pinned source schema.
- Record repository, package, documentation, commit or release, license, and tested harness versions in `extensions.official` and the plugin README.
- Parse defensively. Preserve malformed or unknown records as explicit degradations when the surrounding session remains readable.
- Preserve user and assistant roles as distinct IR entries. Keep empty user messages and empty reasoning entries when the native format carries semantic meaning.
- Preserve tool call/result linkage, timestamps, model, usage, reasoning visibility, images, artifacts, compaction, lineage, and archive state when supported.
- Keep unknown blocks as `unknown` with `originalType` and source data.
- Compute a stable source fingerprint. For file formats, hash exact bytes; for SQLite, define a content or WAL-aware strategy.
- Keep source bytes unchanged during read, plan, write, verify, and rollback.
- Enforce HCP-1 IR invariants: contiguous `seq`, unique entry IDs, unique tool-call IDs, valid tool-result references, valid asset references, and the 256 KiB inline-asset ceiling.

Use hand-authored fixtures or official exports as independent parser oracles. A serializer and parser written by the same change provide symmetry evidence only.

### Writer

A native writer follows this state flow:

```text
STAGED → COMMIT_UNKNOWN → COMMITTED
   └────────→ FAILED / ROLLED_BACK
```

`planWrite` must:

- Preserve the real source plugin ID and source locator.
- Prefer `ir.session.source.locator.filePath`, then `locator.path`, then `sourceRoot`.
- Resolve the target path, project mapping, conflict policy, and all sidecars.
- Serialize the native artifact and parse it back before staging.
- Report losses and degradations for every transformed or omitted field.
- Record `sourceEntryCount`, `targetRecordCount`, `targetEntryCount`, and `parsedEntryCount` when their units differ.
- Accept both Core plan-hash modes: `extensions.planHash` and `extensions.adapterPlanHash`.

`beginWrite` must:

- Be idempotent by `idempotencyKey + planHash`.
- Reject operation-ID reuse with a different key or plan.
- Revalidate the source fingerprint and target baseline.
- Stage bytes in the target directory, flush them, and record SHA-256 and size.
- Journal every primary file, index, metadata sidecar, staged file, backup, and final path.
- Return `STAGED` with a durable `journalToken`.

`commitWrite` must:

- Be idempotent by `operationId`.
- Recheck staged hashes and the source revision.
- Mark the journal `COMMIT_UNKNOWN` before publication.
- Publish with same-directory atomic rename or a verified native transaction.
- Reconcile partial publication on retry.
- Verify the target before returning `COMMITTED`.

`verifySession` must check the applicable items:

- Source readability and source revision for source-only verification.
- Target manifest and artifact hashes for plan-hash verification.
- Entry and record counts with explicit units.
- Title, preview, project/workspace mapping, and native ID.
- User and assistant role preservation.
- Tool calls/results and explicit degradations.
- Index, FTS, metadata, cache, and desktop sidecars.
- Source immutability.

For a read-only adapter, implement the same lifecycle honestly:

- `planWrite` returns `mode: "handoff"` with Markdown or prompt content.
- `beginWrite` stages only in memory.
- `commitWrite` returns `CAPABILITY_UNAVAILABLE`.
- `verifySession` validates the source; a target `planHash` fails because no native target exists.
- `resumePlan` returns handoff mode with the reason recorded.

## 7. Native acceptance gates

A native write is ready only after every applicable gate passes.

1. **Source gate** — The source is discoverable, readable, fingerprinted, and unchanged since planning.
2. **Plan gate** — Target capabilities, path, project mapping, conflict policy, losses, and degradations are explicit.
3. **Atomic write gate** — Staged bytes are hashed, journaled, backed up, and atomically published.
4. **Parser gate** — The target artifact parses back with correct content and count semantics.
5. **Native list gate** — The target application lists the new session.
6. **Native open gate** — The target application opens the session with the expected title, preview, and messages.
7. **Role gate** — User and assistant messages remain visually distinct; tool calls/results render or degrade explicitly.
8. **Resume gate** — The target continues the session, or the result is explicitly handoff-only.
9. **Restart gate** — The session remains visible after a full target-application restart.
10. **Rollback gate** — Rollback restores the exact pre-write state, including indexes and sidecars.

Independent acceptance uses the exact installed bundle and the exact packaged HPort App:

```text
HPort planTransfer
  → HPort applyTransfer
  → target native list
  → target native open
  → target resume or explicit handoff
  → target restart
  → HPort rollback
  → target prior-state check
```

Capture the target session ID, native-list screenshot, opened-conversation screenshot, target logs, artifact hashes, restart evidence, and rollback evidence. Keep personal data and real user paths out of shared evidence.

Core `COMPLETED`, a matching SHA-256, a database row, or adapter self-report alone is insufficient evidence of native visibility.

## 8. Rollback and recovery

Rollback is part of the write contract, including side effects that users see.

- Journal exact pre-write bytes for every replaced file.
- Record whether each target existed before the operation.
- Remove newly created session files, manifests, indexes, metadata, cache entries, and staged files.
- Restore replaced files byte-for-byte.
- Make repeated rollback return success.
- Resolve `COMMIT_UNKNOWN` by inspecting published artifacts and completing or reversing the remaining steps.
- Keep cancellation safe before publication and explicit after publication.
- Report `ROLLBACK_NOT_SAFE` when a pre-existing target lacks a restorable backup.
- Recheck rollback limits after native resume; a resumed session may contain new user data.
- Keep SQLCipher plaintext snapshots, memory dumps, and recovered keys out of persistent storage.

For multi-file formats, a journal coordinates per-file atomic publication. Describe the transaction boundary accurately; per-file rename is recoverable coordination, while a single filesystem-level multi-file atomic operation is a different guarantee.

## 9. Testing strategy

| Layer | Required coverage |
|---|---|
| Unit | Parser, serializer, schema, path mapping, count semantics, role mapping, asset limits |
| Integration | Real fixture through plan, begin, commit, verify, resume, rollback |
| Runtime | Exact `dist/index.js` through the packaged child-process worker and declared roots |
| Desktop UI | Native list, open, title, preview, roles, restart persistence, rollback |
| Negative | Missing source, changed source, path escape, duplicate target, corrupt staged file, canceled operation |
| Idempotency | Repeated begin, repeated commit, repeated rollback, conflicting key or plan |
| Recovery | `COMMIT_UNKNOWN`, partial publication, worker crash, timeout, cancellation |
| Upgrade | Older manifests, older native schemas, missing optional fields, version skew |
| Packaging | Installed bundle identity, only `node:` imports, manifest equality, store copy output |

Recommended commands:

```powershell
corepack pnpm --filter @harnessbridge/plugin-demo typecheck
corepack pnpm --filter @harnessbridge/plugin-demo build
corepack pnpm --filter @harnessbridge/plugin-demo verify
corepack pnpm --filter @harnessbridge/plugin-demo worker-smoke
```

Run the optional scripts only when they are declared by the plugin package. For the complete repository:

```powershell
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
```

A verifier should use independent fixtures, assert domain error codes, compare exact bytes where rollback requires them, and clean temporary data in `finally`.

## 10. Package the plugin

A distributable plugin contains:

```text
demo-plugin/
├── plugin.json
├── package.json
├── README.md
└── dist/
    └── index.js
```

The bundle includes all JavaScript dependencies, so `node_modules` is unnecessary at runtime. Include additional runtime assets only when the loader copies them and the runtime roots permit reading them.

The built-in store copier currently copies these files for each registry entry:

```text
plugin.json
package.json
README.md
dist/index.js
```

A built-in store plugin therefore keeps all required runtime code inside `dist/index.js`. Local and Git installation copy the whole plugin directory except `.git`, so additional assets are available there.

Before packaging:

- Build from a clean checkout.
- Run typecheck, verification, worker smoke, and applicable native acceptance.
- Confirm source, `dist`, installed plugin, and App versions.
- Scan for credentials, personal identifiers, real user paths, session content, logs, databases, dumps, and internal reports.
- Record SHA-256 for the exact bundle.

## 11. Multi-plugin repository installation

The desktop installer recursively searches for `plugin.json` with these rules:

- Search depth is limited to five levels.
- Directories named `.git`, `node_modules`, `dist`, `bin`, and `obj` are skipped.
- A directory containing `plugin.json` is treated as one plugin; recursion stops there.
- Every discovered plugin is validated before installation.
- A multi-plugin install uses `<repository-name>-<plugin-folder>` as the installed folder name.
- A single-plugin install uses the repository or source folder name.
- Existing destination folder names cause an install conflict.

Keep each plugin independently buildable and independently verifiable. A repository-level CI job should loop over plugin directories and run each package's declared checks.

## 12. Built-in plugin store registry

The curated store registry is [registry.json](../plugins/registry.json). It uses schema version `1` and a `plugins` array:

```json
{
  "version": 1,
  "plugins": [
    {
      "id": "com.example.plugin.demo",
      "name": "Demo Harness",
      "description": "Read and migrate Demo Harness local sessions.",
      "icon": "./tools/demo.svg",
      "directory": "demo",
      "version": "0.1.0"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Must match the plugin manifest ID |
| `name` | Store display name |
| `description` | Short store description |
| `icon` | Store icon path |
| `directory` | Plugin directory relative to `plugins/` |
| `version` | Must match the plugin manifest version |

Build all store plugins and refresh the copied registry and bundles:

```powershell
corepack pnpm -r --filter './plugins/*' build
node scripts/build-plugin-store.mjs
```

Outputs:

```text
apps/renderer/public/plugins/registry.json
apps/desktop/dist/plugins/registry.json
apps/desktop/dist/plugins/<plugin-directory>/
```

The desktop build invokes the store builder automatically. Run it manually after registry edits or bundle replacement, then inspect the copied files because the copier skips missing optional files.

## 13. Publish to GitHub and GitCode

Publish the same sanitized source tree, commit, tag, and verified assets to both platforms.

### Prepare the repository

- Keep one canonical Git history.
- Exclude credentials, certificates, private keys, local caches, logs, databases, session exports, dumps, build output, and diagnostic directories.
- Use placeholders such as `<OWNER>`, `<REPOSITORY>`, `<VERSION>`, `<SESSION_ID>`, and `<WORKSPACE>` in examples and fixtures.
- Run the repository privacy and secret scans before pushing.
- Ensure CI runs typecheck, tests, build, plugin verification, worker smoke, and packaging checks.

### Configure remotes and push the same commit

```powershell
git remote add github <GITHUB_REPOSITORY_URL>
git remote add gitcode <GITCODE_REPOSITORY_URL>

# When the remotes already exist
git remote set-url github <GITHUB_REPOSITORY_URL>
git remote set-url gitcode <GITCODE_REPOSITORY_URL>

git push github HEAD:main
git push gitcode HEAD:main

git tag -a v<VERSION> -m "Plugin release v<VERSION>"
git push github v<VERSION>
git push gitcode v<VERSION>
```

Keep both remotes on the same commit before tagging. Differing mirror commits make checksum and provenance reviews ambiguous.

### Publish release assets

Create a release named `v<version>` on both platforms and upload the same verified files. For a plugin release, the useful assets are:

```text
<plugin>-v<version>.zip
SHA256SUMS.txt
sbom.cdx.json
release-manifest.json
```

The ZIP should contain complete plugin directories for a multi-plugin repository. GitHub Actions can build and publish the GitHub release; a GitCode pipeline can perform the equivalent steps. Verify both release pages and compare checksums.

### Verify installation from both platforms

The HPort plugin page accepts either a full URL or `owner/repo`:

```text
https://github.com/<OWNER>/<REPOSITORY>
<OWNER>/<REPOSITORY>

https://gitcode.com/<OWNER>/<REPOSITORY>
<OWNER>/<REPOSITORY>
```

The installer uses `git clone --depth 1`, so a repository URL installs the current default-branch head. Keep that head release-ready, and use a versioned ZIP or local package when exact tag reproduction is required.

After publishing:

1. Install from the GitHub URL.
2. Install from the GitCode URL into a clean plugin directory.
3. Confirm both installs expose the same manifest IDs and versions.
4. Run discovery and a harmless migration through HPort.
5. Complete the applicable native acceptance gates.
6. Compare bundle hashes and release checksums.

## 14. Definition of done

- [ ] Official format evidence and tested versions are recorded.
- [ ] `HarnessAdapter` implements the full required surface.
- [ ] `plugin.json` and `adapter.manifest` are deeply equal.
- [ ] Capabilities, permissions, limits, and runtime roots match the implementation.
- [ ] `dist/index.js` is self-contained ESM with only `node:` imports.
- [ ] Parser and writer use independent fixtures and explicit degradations.
- [ ] Source fingerprints, plan hashes, idempotency, and count semantics are correct.
- [ ] Atomic staging, journaling, `COMMIT_UNKNOWN` recovery, cancellation, and rollback pass.
- [ ] The exact packaged worker passes under declared runtime roots.
- [ ] Native list, open, role, resume, restart, and rollback gates pass where applicable.
- [ ] Multi-plugin discovery and store packaging are verified.
- [ ] GitHub and GitCode contain the same sanitized commit, tag, and assets.
- [ ] Shared evidence contains no personal data, real user paths, session IDs, or internal reports.
