---
name: hport-plugin-development
description: Develop, debug, and validate HPort/HCP-1 plugins and adapters for AI conversation tools. Use whenever adding or fixing Codex, Claude Code, Antigravity, TRAE, Alma, DSH, or other harness integrations, especially native writes, session visibility, migration correctness, plugin packaging, runtime permissions, or real UI acceptance. The skill enforces independent black-box acceptance, anti-circular testing, native UI oracles, restart persistence, atomic writes, rollback, desktop metadata, version synchronization, and release gates.
---

# HPort Plugin Development

Build plugins that survive contact with the real target application. A JSONL/SQLite write is not success until the target app lists the session, opens it, preserves its content, and can resume it after restart.

## 0. Failure Lessons - Mandatory Reading

Previous deliveries failed because the tests proved the implementation's own assumptions instead of the user's outcome.

Hard rules:

1. **No circular validation**: a serializer and parser written by the same change are not independent oracles.
2. **Core `COMPLETED` is not final success**: Core only knows what the plugin reported; the target application is the final authority.
3. **File/DB existence is not visibility**: the target app may require a separate index, metadata file, cache, FTS row, or desktop sidecar.
4. **Test the packaged plugin worker**: in-process success does not prove runtime fs roots, child-process behavior, or Windows process behavior.
5. **Restart is a required gate**: a session that disappears after restart is a failed write.
6. **Version synchronization is part of correctness**: source, plugin dist, installed plugin, and App must be identified explicitly.
7. **Two-layer testing is mandatory**:
   - Development self-test: parser, serializer, schema, atomic write, rollback, permissions.
   - Independent acceptance: real target UI list/open/role/resume/restart/rollback.
8. **Evidence over status**: screenshots, target logs, target session IDs, and restart evidence outrank adapter self-reports.
9. **Degrade honestly**: if the native UI oracle is missing, mark the capability read-only, handoff-only, or lossy.
10. **No success by proxy**: never treat `content-sha256`, `planHash`, or `writeFile` as a substitute for native visibility.

Read `references/failure-lessons.md`, `references/acceptance-testing.md`, `references/platform-native-write.md`, and `references/core-integration.md` before changing a plugin.

## 1. Required Interface

Every adapter implements `HarnessAdapter`:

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

Read `references/interface-contract.md` for field-level requirements and state transitions.

## 2. Non-Negotiable Gates

Do not call a migration complete until all applicable gates pass:

1. **Source gate**: source session is discoverable, readable, fingerprinted, and unchanged since planning.
2. **Plan gate**: target capabilities, path, project mapping, conflict policy, and degradations are explicit.
3. **Atomic write gate**: staged bytes are hashed, journaled, and atomically published.
4. **Parser gate**: the target adapter can parse the written artifact back.
5. **Native list gate**: the target application lists the new session.
6. **Native open gate**: the target application opens the session and shows the expected title/messages.
7. **Role gate**: user and assistant messages remain visually distinct.
8. **Resume gate**: the target can continue the session, or the result is explicitly marked handoff-only.
9. **Restart gate**: the session remains visible after restarting the target application.
10. **Rollback gate**: rollback restores the exact pre-write state.

If a gate cannot be automated, record the manual oracle and keep the capability degraded.

## 3. Workflow

### Research first

- Search official docs, installed app artifacts, and maintained OSS before writing a parser or writer.
- Record repository URL, license, commit, schema evidence, and version coverage.
- Prefer official export/import APIs and stable extension APIs over private database writes.
- Treat private schemas and encryption as version-pinned integrations.

### Map the real storage model

Identify all of the following:

- Canonical transcript store.
- Session index or desktop metadata store.
- Project/workspace mapping.
- Title and preview source.
- Tool call/result linkage.
- Archive/delete tombstones.
- Cache/FTS tables.
- Runtime process locks.

A plugin that writes only the canonical transcript but skips the index/metadata layer will produce false success.

### Implement with symmetry

- `planWrite` and the executor's second `planWrite` must resolve the same target.
- `beginWrite` journals every path needed for rollback.
- `commitWrite` verifies before returning `COMMITTED`.
- `verifySession` validates content hash, entry/record count, plan hash, source revision, workspace, project, and platform-specific metadata.
- `rollbackWrite` restores backups and removes newly created sidecar files.

### Respect runtime roots

- Declare every read/write root in `plugin.json` and runtime manifest extensions.
- Do not create the user's workspace directory from a plugin unless that exact path is an approved write root.
- Stage temporary files inside an allowed data root.
- Keep sensitive runtime snapshots out of persistent storage.

### Package as a plugin

- Bundle a self-contained `dist/index.js`.
- Keep `plugin.json` and runtime manifest deeply equal.
- Verify only `node:` imports remain.
- Update plugins by replacing `dist/index.js`; avoid repacking the Electron app for adapter-only changes.

## 4. Platform Oracles

### Claude Code / Claude desktop

Required artifacts:

- `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`
- `<session-id>.jsonl.harnessbridge.manifest.json`
- `%LOCALAPPDATA%\Claude-3p\claude-code-sessions\<account>\<org>\local_<uuid>.json`

The desktop metadata must contain `cliSessionId`, `cwd`, `originCwd`, `title`, `titleSource`, timestamps, model, permission mode, and `cliBinaryPin`.

Verify:

- Claude desktop lists the session.
- The title is user-controlled and not overwritten by auto-title.
- User and assistant roles render correctly.
- The session survives restart.

### Codex

Required artifacts:

- Native rollout JSONL under `~/.codex/sessions`.
- `session_index.jsonl` when supported by the target version.

Preserve empty user and reasoning entries. Do not compare source IR entry count with raw rollout record count.

### Antigravity

Required artifacts:

- Native conversation SQLite/protobuf steps.
- Summary row, FTS, raw_summary, metadata tables, and cache updates.

Verify:

- Sidebar title and preview are correct.
- User and assistant steps render as `You said` and `Agent said`.
- The session opens without spinning.
- Project mapping matches the workspace path.

### TRAE

- Official Markdown export is a valid plaintext source.
- Private native writes require a verified compatibility path and full UI oracle.
- `createSession/sendMessage` can seed user input but cannot inject assistant/tool history.
- Keep native write disabled until a copied-profile test passes list/open/content/resume/rollback.

## 5. Test Matrix

Run all applicable layers:

- **Unit**: parser, serializer, schema, path mapping, count semantics.
- **Integration**: real fixture through plan/begin/commit/verify/rollback.
- **Plugin runtime**: same integration through the child-process worker and declared fs roots.
- **Desktop UI**: target app list, open, role rendering, restart persistence.
- **Negative**: missing source, changed source, path escape, duplicate target, corrupt staged file, canceled operation.
- **Idempotency**: repeated commit returns the original result.
- **Upgrade**: old manifest without new fields remains readable.

## 6. Report Contract

Every plugin change ends with a report containing:

- Goal and scope.
- Root cause.
- Interface methods changed.
- Files changed.
- Commands run.
- Unit/integration/UI evidence.
- Exact target session ID.
- Screenshots or logs.
- Remaining degradations.
- Rollback result.

Use `references/report-template.md`.

## 7. Common False Successes

Reject these patterns:

- File exists, but target UI does not list it.
- Adapter lists it, but target app does not.
- Target app lists it, but messages are empty or roles are merged.
- Content hash matches, but entry-count semantics are wrong.
- Write succeeds, but restart loses the session.
- Rollback removes the transcript but leaves desktop metadata behind.
- Plugin works in-process but fails under runtime fs roots.
- A private database is modified without a backup and UI oracle.
