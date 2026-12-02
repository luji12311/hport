# Platform Native Write Notes

## Pi 1.7.0

- Official storage: `~/.pi/agent/sessions/**/*.jsonl`, session schema v3.
- Official `SessionManager` is typed and public, but its rewrite path is not an HCP-1 atomic publisher.
- Accepted HPort approach: official v3 schema + same-directory `fsync + rename` + manifest/journal/rollback.
- Oracle: official Pi RPC `get_state/get_messages/get_tree`, fresh-process reopen, rollback.
- Current boundary: create-only; overwrite remains disabled until separately verified.

## WorkBuddy 5.11.3

- Official app exposes `deviceTransfer:installSession` and `createHistoryImportWriter` through preload IPC.
- Preload signature: `window.__wbInvoke(channel, undefined, payload)`.
- Exchange root: `<config>/device-transfer`.
- Native write combines atomic JSONL publication with a SQLite transaction for `sessions` and `workspaces`.
- Oracle: isolated `WORKBUDDY_CONFIG_DIR`, official list/open, user `_editable`, assistant `cr-agent/cr-markdown`, restart, rollback.
- Official app has no skip-login/offline entry. HPort reads local data without login; isolated native-write acceptance reused minimal local auth files.
- Current boundary: create-only; native resume remains handoff-only.

## TRAE CN

- Official API is one-way Markdown export; no session import or extension history injection API.
- SQLCipher key is not on disk and has no official API; it was recoverable only from an isolated native process during research.
- A pure Node SQLCipher page codec + `node:sqlite` writer passed DB-level write/restart/rollback.
- Native UI oracle was blocked by `logged out` / `boot_config_not_ready`; AI Tasks showed zero sessions and RPC returned 503.
- Keep read-only until an official key channel and logged-in UI oracle exist.
- Never retain plaintext DBs, memory dumps, or hard-coded keys from research.
