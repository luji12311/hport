# WorkBuddy adapter

Native read/write HCP-1 adapter for Tencent WorkBuddy desktop sessions, version-pinned to WorkBuddy 5.11.3.

## Verified storage model

- Config root: `WORKBUDDY_CONFIG_DIR` → `CODEBUDDY_CONFIG_DIR` → `~/.workbuddy`.
- Compatibility roots: `~/.workbuddy-ai`, `~/.codebuddy`.
- SQLite index: `<root>/workbuddy.db` (`sessions`, `workspaces`, `spaces`; WAL mode).
- Transcripts: `<root>/projects/<cwd-slug>/<sessionId>.jsonl`.
- Windows slug example: `%USERPROFILE%\WorkBuddy\测试` → `c-Users-<user>-WorkBuddy-测试`.
- JSONL row types: `session-meta`, `custom-title`, `message`, `reasoning`, `function_call`, `function_call_result`.
- Tool calls and results join by `callId`.

## Native write

`planWrite` creates a native plan for a new UUID session. `beginWrite` stages the transcript in the target directory and writes a disk journal under `<root>/.harnessbridge/operations/`. `commitWrite` publishes the JSONL with an atomic hard link, inserts the `sessions` row and upserts the `workspaces` row in one SQLite transaction, then verifies the row, title, cwd, plan hash and transcript hash.

The official WorkBuddy app contains `deviceTransfer:installSession` and `createHistoryImportWriter`. The packaged adapter runs inside the HCP-1 worker sandbox and has no Electron IPC/CDP channel, so it implements the same verified 5.11.3 SQLite + JSONL storage contract directly. The official IPC path was used as an independent native oracle.

Rollback deletes the newly inserted session row, restores the prior workspace row, removes the published transcript and staging files, and removes the journal. Existing sessions are never overwritten.

## Degradations

- Native write is create-only; `conflictPolicy: "overwrite"` returns `CAPABILITY_UNAVAILABLE`.
- Native resume remains handoff-only because no stable public WorkBuddy resume command was verified.
- Cloud-only sessions may require WorkBuddy network APIs and can be degraded to metadata-only reads.
- `file-history-snapshot` is skipped as a non-conversation record and reported as an info degradation.

## Verification

```powershell
corepack pnpm --filter @harnessbridge/plugin-workbuddy typecheck
corepack pnpm --filter @harnessbridge/plugin-workbuddy build
corepack pnpm --filter @harnessbridge/plugin-workbuddy verify
corepack pnpm --filter @harnessbridge/plugin-workbuddy test
```

The native oracle used an isolated `WORKBUDDY_CONFIG_DIR` and verified official list visibility, open, user/assistant role rendering, restart persistence, and exact rollback. Target session ID: `33333333-4444-4555-8666-777777777777`.

## Evidence

- Official product: <https://www.workbuddy.cn/>
- Official installer inspected: `5.11.3.43806934`, SHA-256 `2fd40059eea2f9a2d641c675a66f2476d71b49d9eb32f19db8c318768133b56b`.
- Official writer evidence: `app.asar/main/server.js` → `createHistoryImportWriter`, `deviceTransfer:installSession`.
- OSS cross-checks: <https://github.com/sheenisme/dsh-conversation-sync>, <https://github.com/hwl513782273/WBMemoryMigrator>.
