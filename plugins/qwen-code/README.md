# Qwen Code plugin

Read-only HCP-1 adapter for Alibaba Qwen Code.

## Verified target

- Repository: <https://github.com/QwenLM/qwen-code>
- Current stable commit: `fa32a726f0e94d01f68460358e2805f3bedb14fc`
- Current stable CLI version: `0.29.1`
- Qwen Code 1.0 Preview commit: `493e010e447c623ccc7e82a161ad44dc876effea`
- Official package: `@qwen-code/qwen-code`
- CLI command: `qwen`

## Storage

Current stable CLI layout:

```text
<runtimeBase>/projects/<sanitizeCwd(cwd)>/chats/<sessionId>.jsonl
<runtimeBase>/projects/<sanitizeCwd(cwd)>/chats/archive/<sessionId>.jsonl
<runtimeBase>/projects/<sanitizeCwd(cwd)>/chats/<sessionId>.title.json
```

Runtime base priority for 0.29.1: `QWEN_RUNTIME_DIR` → `QWEN_HOME` → `~/.qwen`.

Qwen Code 1.0 Preview uses the same project bucket but stores `TranscriptEntry` JSONL directly:

```text
<configHome>/projects/<sanitizePath(cwd)>/<sessionId>.jsonl
```

Preview config root priority: `--config-dir` → `QWEN_CONFIG_DIR` → `(QWEN_CLI_HOME or home) / (QWEN_CONFIG_DIR_NAME or .qwen)`.

The adapter selects `qwen-code-chat-v1` for the stable `chats` layout and `qwen-code-transcript-v1` for Preview / experimental harness entry types.

## Capability boundary

The plugin implements the complete HCP-1 adapter method surface, including write lifecycle methods, but remains read-only:

- `planWrite` emits a handoff-only plan.
- `beginWrite` stages only in memory.
- `commitWrite` returns `CAPABILITY_UNAVAILABLE`.
- `verifySession` validates source transcripts and source revisions; a target `planHash` fails because no native target was written.
- `resumePlan` always returns handoff mode.

Native write/native resume stays disabled until a real Qwen Code UI or RPC oracle proves list/open/role/restart/rollback behavior.

## Commands

```powershell
corepack pnpm --filter @harnessbridge/plugin-qwen-code typecheck
corepack pnpm --filter @harnessbridge/plugin-qwen-code build
corepack pnpm --filter @harnessbridge/plugin-qwen-code verify
corepack pnpm --filter @harnessbridge/plugin-qwen-code test
```
