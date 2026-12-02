# Independent Acceptance Testing

## Layer A — Development self-test

Allowed evidence:

- Unit tests for parser/serializer/schema.
- Integration tests for plan/begin/commit/verify/rollback.
- Runtime guard tests.
- Manifest and bundle verification.

This layer can reject a change. It cannot prove user-visible success alone.

## Layer B — Independent black-box acceptance

Required evidence:

1. Install the exact plugin bundle the user will run.
2. Start the exact packaged App.
3. Perform the migration through the real UI or IPC.
4. Open the target application.
5. Confirm the session appears in the native list.
6. Open the session and verify title, preview, message count, and roles.
7. Continue the session with a harmless prompt when supported.
8. Restart the target application and confirm persistence.
9. Roll back and confirm the prior state.
10. Record target session ID, screenshots, logs, and artifact hashes.

## Rejection rules

Reject the delivery if any applicable statement is true:

- Only the adapter can see the session.
- Only the file/database proves the write.
- The target app was not restarted.
- The plugin worker was not exercised.
- The tested bundle differs from the installed bundle.
- The success claim relies only on `COMPLETED`, SHA-256, or planHash.
- The report lacks native UI/log evidence.
