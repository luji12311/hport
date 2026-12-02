# TRAE read-only adapter

This plugin discovers and reads local TRAE / TRAE CN sessions without modifying TRAE data.

Verified read paths:

- `User/**/state.vscdb` → `ItemTable` → `memento/icube-ai-agent-storage*`
- `ItemTable` → `icube-ai-agent-storage-input-history` (workspace-level cache; reported as unattributed metadata)
- Native SQLCipher database `ModularData/ai-agent/database.db`, automatically decrypted to a cached plaintext snapshot under the plugin data root
- Optional plaintext native SQLite snapshot through `TRAE_DECRYPTED_DB`, using `chat_session`, `chat_message`, `chat_message_general`, and `chat_message_task`
- Optional raw key override through `TRAE_SQLCIPHER_KEY`

The default TRAE CN raw key is verified with the page-1 HMAC before decryption. The source database is never modified. Cache entries are keyed by source path, size, mtime, and key fingerprint.

Write methods are deliberately degraded:

- `planWrite` returns a handoff-only plan with `nativeWrite: false`.
- `beginWrite` stages the plan in memory only.
- `commitWrite` returns `CAPABILITY_UNAVAILABLE`.
- `rollbackWrite` clears the in-memory staged operation.
- `verifySession` verifies source readability/fingerprint and explicitly fails a native-write expectation.
