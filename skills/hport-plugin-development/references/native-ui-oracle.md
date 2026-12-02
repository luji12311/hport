# Native UI Oracle

A native write is accepted only when the target application itself demonstrates the result.

## Minimum Oracle

1. Start or restart the target application.
2. Open the correct project/workspace.
3. Confirm the session appears in the native list.
4. Confirm the title and preview are correct.
5. Open the session.
6. Confirm user and assistant messages are present and visually distinct.
7. Confirm tool calls/results or explicit degradations.
8. Continue the session with a harmless prompt when supported.
9. Restart again and confirm persistence.
10. Roll back and confirm the session disappears or returns to its prior state.

## Evidence to Capture

- Target session ID.
- Screenshot of the native list.
- Screenshot of the opened conversation.
- Target application logs.
- Database/query output for title, message count, and project mapping.
- Restart timestamp and post-restart evidence.
- Rollback evidence.

## Platform-Specific Checks

### Claude desktop

- `local_*.json` exists under `Claude-3p/claude-code-sessions`.
- `cliSessionId` matches the JSONL filename/sessionId.
- `cwd` matches the selected workspace.
- `titleSource` is `user` for imported titles.

### Antigravity

- Summary title is non-empty.
- `step_type=14` renders as user.
- `step_type=15` renders as assistant.
- `user_version=1`.
- No loading spinner after click.

### TRAE

- Official Markdown export can be parsed.
- Native write remains disabled until copied-profile UI oracle passes.
