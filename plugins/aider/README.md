# Aider Adapter

HPort/HCP-1 adapter for Aider chat history.

## Native format

- Default project history: `.aider.chat.history.md`
- Official flags: `--chat-history-file`, `--restore-chat-history`
- Official parser: `aider.utils.split_chat_history_markdown`
- Session header: `# aider chat started at YYYY-MM-DD HH:MM:SS`
- User message: `#### ...`
- Assistant message: plain Markdown
- Tool output: `> ...`

The adapter reads existing project history files and writes each migrated session to an independent file under `~/.aider/harnessbridge/`. This avoids restoring multiple unrelated sessions when Aider loads a history file.

## Interface

Implements all required HCP-1 methods:

- `detect`
- `listSessions`
- `readSession`
- `planWrite`
- `beginWrite`
- `commitWrite`
- `verifySession`
- `resumePlan`

Optional methods:

- `rollbackWrite`
- `operationStatus`
- `cancelOperation`
- `dispose`

Native write is create-only and uses same-directory temp files, `fsync`, atomic rename, a HPort manifest, and an operation journal. Rollback removes the newly created history file and manifest.

## Resume

Native resume command:

```text
aider --chat-history-file <history.md> --restore-chat-history
```

Handoff Markdown is also available.

## Verification

```bash
corepack pnpm --filter @harnessbridge/plugin-aider typecheck
corepack pnpm --filter @harnessbridge/plugin-aider build
corepack pnpm --filter @harnessbridge/plugin-aider verify
corepack pnpm --filter @harnessbridge/plugin-aider native-oracle
```

`verify` covers manifest equality, self-contained bundling, discovery, pagination, search, IR role mapping, source fingerprints, plan/begin/commit/verify/resume/rollback, idempotency, path escape, corrupt files, source immutability, and the packaged plugin worker.

`native-oracle` executes Aider's official `split_chat_history_markdown` function from the researched source tree and checks the written file independently. Set `AIDER_SOURCE_ROOT` to a directory containing `utils.py` if the default research path is unavailable.

## Current boundary

- The Aider CLI binary was not installed in the research environment, so a full interactive CLI resume was not executed.
- The official parser oracle passed.
- Aider Markdown has no stable tool-call IDs. Tool output is preserved with the official `> ` marker, but tool-call/result linkage is degraded.
- System messages are preserved as internal tool-output blocks and are excluded from Aider's default restore parser.