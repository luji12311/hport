# HarnessBridge Continue adapter

HPort/HCP-1 adapter for Continue CLI local sessions.

## Official target and evidence

- Repository: <https://github.com/continuedev/continue>
- Package: `@continuedev/cli`
- Official binary: `cn` (`extensions/cli/package.json` declares `bin.cn = dist/cn.js`)
- Verified source commit: `5522c6f44ca0ac3528b37244818fbfa39b5af470`
- Source license: Apache-2.0
- Session persistence: `extensions/cli/src/session.ts`, `core/util/history.ts`
- CLI resume flags: `extensions/cli/src/index.ts`, `extensions/cli/src/commands/chat.ts`

The adapter is version-pinned to the verified commit. The source checkout reports package version `0.0.0-dev`.

## Storage model

Default global directory:

```text
CONTINUE_GLOBAL_DIR or ~/.continue
```

Official files:

```text
<global>/sessions/<sessionId>.json
<global>/sessions/sessions.json
```

`<sessionId>.json` uses this ordered top-level shape:

```text
sessionId, title, workspaceDirectory, history, [mode], [chatModelTitle], [usage]
```

Each history item contains `message` and `contextItems`, with optional `editorState`, `toolCallStates`, and other Continue fields. Official persistence filters `system` messages before save and sets each user item's `editorState` to its message content.

`sessions.json` is an append-ordered array. Continue lists it in reverse order. New entries have:

```text
sessionId, title, dateCreated, workspaceDirectory, messageCount
```

`messageCount` is the number of assistant history items, not the number of user messages or raw JSON records.

## Read behavior

The reader preserves:

- user and assistant roles as distinct HCP-1 entries
- assistant tool calls and `toolCallStates`
- tool results and their linkage to the preceding call
- context items through native extensions
- thinking messages as reasoning blocks
- inline data-URL images within the HCP-1 256 KiB limit
- token usage, mode, model title, and session usage
- source file byte hash and index metadata

External image URLs are represented as missing assets with an explicit degradation. Continue does not store per-message timestamps in this schema, so the adapter does not declare `timestamps.message`.

## Native write

The writer is create-only. It publishes three artifacts:

```text
<global>/sessions/<sessionId>.json
<global>/sessions/sessions.json
<global>/.harnessbridge/manifests/<sessionId>.json
```

Transaction journal:

```text
<global>/.harnessbridge/operations/<operationId>.json
```

Write flow:

1. `planWrite` serializes the official session shape, appends the index entry, preserves every existing index entry, and records source/target baselines.
2. `beginWrite` verifies the source fingerprint and index baseline, stages same-directory temporary files, fsyncs them, and writes a journal containing an exact base64 backup of the previous `sessions.json` bytes.
3. `commitWrite` marks the journal `COMMIT_UNKNOWN`, atomically renames the session, index, and manifest, then verifies content hashes, index synchronization, roles, and manifest state.
4. A retry after `COMMIT_UNKNOWN` reconciles already-published artifacts and completes the remaining steps.
5. `rollbackWrite` restores the previous index bytes, removes the newly created session and manifest, cleans staged files, and marks the journal `ROLLED_BACK`.

The two JSON files are published with per-file atomic rename and coordinated by the journal. This is a recoverable transaction across the pair, not a filesystem-level multi-file atomic operation.

## Resume behavior

Official Continue CLI semantics verified from source:

```text
cn --resume
```

loads the most recent session file by mtime.

```text
cn --fork <sessionId>
```

loads a specific session's history and creates a new session id.

Therefore `resumePlan` returns:

- `["--resume"]` when the requested session is the latest file
- `["--fork", nativeId]` for a specific older session, with `exactNativeResume: false` and `createsNewSession: true`

The command environment includes the resolved `CONTINUE_GLOBAL_DIR`.

Native oracle status: **not executed**. No `cn` binary was available in the verification environment. The packaged worker and resume plan were tested; real CLI/UI list, open, role rendering, resume, restart persistence, and native rollback remain separate acceptance gates.

## Runtime roots

Default manifest roots:

```json
{
  "runtime": {
    "env": ["CONTINUE_GLOBAL_DIR"],
    "fs": {
      "read": ["~/.continue"],
      "write": ["~/.continue"]
    },
    "dynamicFsRoots": [
      {
        "env": "CONTINUE_GLOBAL_DIR",
        "appliesTo": "global-dir",
        "read": true,
        "write": true,
        "relativeResolution": "process-cwd",
        "fallback": "~/.continue"
      }
    ]
  }
}
```

The packaged default path is `~/.continue`. If `CONTINUE_GLOBAL_DIR` points anywhere else, the host must explicitly grant that resolved directory as a read/write runtime root. The current desktop runtime-policy builder does not expand `dynamicFsRoots` automatically. `detect` reports this limitation and sets `customOutsideDefault` when applicable.

## Build and verify

```powershell
corepack pnpm --filter @harnessbridge/plugin-continue typecheck
corepack pnpm --filter @harnessbridge/plugin-continue build
corepack pnpm --filter @harnessbridge/plugin-continue verify
```

`dist/index.js` is a self-contained ESM bundle with only `node:` imports.

`scripts/verify.mjs` uses hand-authored fixtures independent of the adapter serializer. It checks manifest equality, methods, bundle imports, runtime roots, list/read/plan/begin/commit/verify/resume/rollback, index synchronization, role preservation, source immutability, path escape, corrupt session/index JSON, idempotency, source changes, `COMMIT_UNKNOWN` recovery, cancellation, and the packaged worker from `packages/plugin-sdk/src/worker.ts`. The fixture temporary directory is removed in `finally`.

See [REPORT.md](REPORT.md) for the executed results and remaining degradations.
