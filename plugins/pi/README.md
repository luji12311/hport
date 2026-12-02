# HarnessBridge Pi adapter

Official Pi coding agent adapter for HCP-1.

## Official target

- Website: <https://pi.dev/>
- Repository: <https://github.com/earendil-works/pi>
- Package: `@earendil-works/pi-coding-agent`
- Tested binary: `1.7.0` (`pi-windows-x64.zip`, SHA-256 `e98bb945fb7f6917a4bea1956759ce9faf07cf6bdd8c42bfef521eccf2276a17`)
- Session format: <https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md>

Pi was previously published from `badlogic/pi-mono` as `@mariozechner/pi-coding-agent`. The adapter accepts both the legacy package layout and the current `@earendil-works` layout when detecting the installed version.

## Storage model

Default session root:

```text
~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl
```

Overrides:

- `PI_CODING_AGENT_SESSION_DIR`
- `PI_CODING_AGENT_DIR` (default sessions under `<agent-dir>/sessions`)

Each file is an append-only JSONL tree. The first record is a `session` header; later records use `id`/`parentId`. The last appended entry is the active leaf. Session versions 1 and 2 are normalized in memory to the v3 tree shape without rewriting the source file.

The reader follows the active branch and preserves:

- `session_info` display names
- user, assistant, system, tool-result, bash, custom, and branch-summary messages
- tool calls/results and their linkage
- plaintext/opaque/redacted reasoning
- inline images within the HCP-1 256 KiB inline limit
- message/event timestamps, model, stop reason, and token usage
- compaction summaries and checkpoints
- fork lineage through `parentSession`

Abandoned branches remain untouched on disk and are excluded from the active-branch IR. Handoff plans explicitly report that loss.

## Native write

The adapter writes the official Pi v3 JSONL schema directly. It uses a new session file rather than mutating an existing transcript:

```text
<session-root>/[--<encoded-cwd>--/]<timestamp>_<native-id>.jsonl
<session-root>/[--<encoded-cwd>--/]<timestamp>_<native-id>.jsonl.harnessbridge.manifest.json
<session-root>/.harnessbridge/operations/<operation-id>.json
```

When `PI_CODING_AGENT_SESSION_DIR` or an explicit target root is used, Pi treats it as a custom session directory and writes directly under that root. The default `~/.pi/agent/sessions` root keeps Pi's official encoded-cwd subdirectory.

Write flow:

1. `planWrite` resolves the official ID/path, serializes v3 records, parses them back, and records source/target counts.
2. `beginWrite` verifies the source hash, stages the session and manifest in the target directory, fsyncs both, and atomically writes the journal.
3. `commitWrite` rechecks source/staged hashes, marks the journal `COMMIT_UNKNOWN`, publishes session and manifest with same-directory `rename`, then verifies the manifest and parsed session.
4. `rollbackWrite` removes the newly created session and manifest, cleans staged files, and marks the journal `ROLLED_BACK`.

Titles are persisted through an official `session_info` entry. User, assistant, system, tool-call, tool-result, reasoning, and inline-image blocks are mapped to Pi message types. Handoff remains available as an explicit resume mode.

Native resume uses the official CLI:

```text
pi --session <absolute-session-path>
```

Using the absolute path avoids cwd-dependent partial-ID lookup.

## Runtime roots

```json
{
  "runtime": {
    "env": ["PI_CODING_AGENT_SESSION_DIR", "PI_CODING_AGENT_DIR"],
    "fs": {
      "read": ["~/.pi/agent"],
      "write": ["~/.pi/agent"]
    }
  }
}
```

The manifest declares `write`/`atomic_write` capabilities and `session.write`/`fs.write` permissions. A custom `PI_CODING_AGENT_SESSION_DIR` outside `~/.pi/agent` is reported as a limitation; the packaged runtime must explicitly grant that additional read/write root.

## Build and verify

```powershell
corepack pnpm --filter @harnessbridge/plugin-pi typecheck
corepack pnpm --filter @harnessbridge/plugin-pi build
corepack pnpm --filter @harnessbridge/plugin-pi verify
corepack pnpm --filter @harnessbridge/plugin-pi worker-smoke
node ./scripts/native-oracle.mjs --pi "$env:PI_BINARY" --scratch "$env:TEMP\hport-pi-native-write"
```

`dist/index.js` is a self-contained ESM bundle with only `node:` imports. `scripts/verify.mjs` checks manifest equality, runtime roots, v1/v3 parsing, native write/verify/rollback, idempotency, roles, title, path escape rejection, corrupt-file rejection, worker execution, and byte-for-byte source preservation. `scripts/worker-smoke.mjs` exercises the packaged worker under Node's permission model. `scripts/native-oracle.mjs` uses official Pi 1.7.0 RPC `switch_session`, `get_state`, `get_messages`, `get_tree`, and `get_entries`, then restarts Pi and verifies rollback through the official binary.
