# HCP-1 Interface Contract

## Manifest

Required fields:

- `schemaVersion`, `id`, `version`, `apiVersion`, `irVersions`
- localized `name` and `description`
- `publisher`
- `entrypoints`
- `transport: stdio-jsonrpc`
- `capabilities`
- `permissions`
- `limits`
- `compatibility`
- `handoff`
- `extensions`

`plugin.json` must deeply equal the runtime manifest.

## Core Types

### SessionRef

- `pluginId`
- `instanceId?`
- `nativeId?`
- `path?: PathRef`
- `projectId?`
- `metadata?`

### IR

- `irVersion`
- `session`
- `entries`
- `assets`
- `degradations`
- `handoff?`
- `extensions?`

### WritePlan

- `id`, `mode`, `source`, `target`
- `losses`
- `requiredCapabilities`
- `assetRequirements`
- `estimatedBytes`
- `dryRun`
- `extensions`

### WriteOperation

- `operationId`
- `journalToken`
- `state`
- `target`
- `createdAt`

### WriteResult

- `operationId`
- `state`
- `target`
- `manifestId?`
- `committedAt?`
- `verification?`

### VerificationReport

- `ok`
- `checks`
- `degradations`
- `verifiedAt`
- `target`
- `extensions?`

## Write State Flow

```text
STAGED → COMMIT_UNKNOWN → COMMITTED
   └─────────→ FAILED / ROLLED_BACK
```

Rules:

- `beginWrite` is idempotent by `idempotencyKey + planHash`.
- `commitWrite` is idempotent by `operationId`.
- `COMMIT_UNKNOWN` must be resolvable, never silently treated as failure or success.
- `rollbackWrite` must restore all primary and sidecar artifacts.

## Count Semantics

Always distinguish:

- `sourceEntryCount`: IR entries before serialization.
- `targetRecordCount`: records written to the target format.
- `parsedEntryCount`: entries produced by parsing the target artifact.

Store all three when they differ. Never compare source IR entries directly with raw target records.
