# HarnessBridge OpenCode adapter

HCP-1 adapter for [OpenCode](https://opencode.ai) with read-only SQLite parsing and native create-only transfer through the official CLI.

## Supported profiles

| Profile | CLI package | SQLite tables | Transfer command |
|---|---|---|---|
| OpenCode 1.19.x | `opencode-ai@1.19.6` | `session / message / part` | `opencode --pure import/export` |
| OpenCode 2.4.x | `@opencode/cli@2.4.3` | `session_v2 / session_message / session_part` | `opencode --standalone session import/export` |

The adapter detects the CLI major version and the target SQLite schema independently. A CLI/schema major mismatch is rejected with `VERSION_INCOMPATIBLE`.

## Storage model

Current OpenCode uses SQLite as the canonical session store. No canonical session JSONL format was found in the official 2.4.3 source or in the representative 1.19.6 snapshot.

Default database path on Windows, Linux, and macOS:

```text
~/.local/share/opencode/opencode.db
```

Overrides:

- `XDG_DATA_HOME` → `$XDG_DATA_HOME/opencode/opencode.db`
- `OPENCODE_DB` → absolute path, path relative to the OpenCode data root, or `:memory:`
- `OPENCODE_CHANNEL` / `OPENCODE_DISABLE_CHANNEL_DB` → channel-specific database filename

The reader supports:

- v1 `session/message/part`
- v2 `session_v2/session_message/session_part`
- v2 inline assistant `content` plus `session_part` rows merged by `ordinal`
- user text and file attachments
- assistant text, reasoning, and tool calls/results
- system, synthetic, skill, shell, compaction, and control-message degradations
- project/worktree mapping and session lineage
- per-session SQLite content fingerprints

JSONL remains available only as a handoff representation.

## Native write

Native writes use the official CLI importer rather than direct SQLite mutation:

```text
opencode --pure import <staged-transfer.json>
opencode --standalone session import <staged-transfer.json> --directory <workspace>
```

Write flow:

1. `planWrite` serializes the official transfer shape for the target profile and records source/target counts.
2. `beginWrite` verifies the source fingerprint, stages the JSON inside the declared data root, and writes an idempotent journal.
3. `commitWrite` marks `COMMIT_UNKNOWN`, invokes the official importer, then uses a fresh CLI process to `session list` and `export` the target.
4. `verifySession` compares the exported semantic hash, session ID, project ID, workspace, manifest hash, and source revision.
5. `rollbackWrite` invokes official `session delete`, removes the manifest/staged files, and marks the journal `ROLLED_BACK`.

The importer preserves session/message IDs and reassigns official sequence/project metadata. Ordered IDs keep message and part order stable across official export normalization.

## Runtime roots

```json
{
  "runtime": {
    "env": [
      "OPENCODE_BINARY",
      "OPENCODE_DB",
      "OPENCODE_CHANNEL",
      "OPENCODE_DISABLE_CHANNEL_DB",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
      "OPENCODE_CONFIG"
    ],
    "fs": {
      "read": [
        "~/.local/share/opencode",
        "~/.config/opencode",
        "~/.cache/opencode",
        "~/.local/state/opencode"
      ],
      "write": [
        "~/.local/share/opencode",
        "~/.cache/opencode",
        "~/.local/state/opencode"
      ]
    }
  }
}
```

`OPENCODE_BINARY` may point directly to `opencode.exe`. Custom `XDG_DATA_HOME` or `OPENCODE_DB` roots outside the packaged defaults are reported as limitations and must be granted explicitly by the host runtime.

## Build and verify

```powershell
corepack pnpm --filter @harnessbridge/plugin-opencode typecheck
corepack pnpm --filter @harnessbridge/plugin-opencode build
corepack pnpm --filter @harnessbridge/plugin-opencode verify
corepack pnpm --filter @harnessbridge/plugin-opencode worker-smoke
corepack pnpm --filter @harnessbridge/plugin-opencode native-oracle
```

`dist/index.js` is a self-contained ESM bundle with only `node:` imports. `verify.mjs` runs synthetic v1/v2 SQLite fixtures through both official CLIs, including list/export/restart/rollback oracles. `worker-smoke.mjs` exercises the packaged worker under Node's permission model with declared read/write roots and child-process execution.

## Boundaries

- Native write is create-only. Overwrite requires a separately verified backup/restore oracle.
- Native project identity is resolved by OpenCode during import; the adapter reads back the authoritative project ID.
- Assistant image/artifact blocks are written as references in v2 because assistant content only accepts text/reasoning/tool.
- v2 compaction records are preserved as completed compaction messages; provider-native replay windows remain OpenCode metadata.
- Unknown message/part types are preserved as explicit degradations instead of being silently dropped.
