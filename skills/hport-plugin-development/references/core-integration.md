# HPort Core Integration Contract

## Source refs in WritePlan

- `plan.source.pluginId` must remain the real source plugin id.
- `plan.source.path` must prefer `ir.session.source.locator.filePath`, then `locator.path`, then `sourceRoot`.
- Never replace the source plugin id with the target plugin id.
- Never pass a source directory as a SQLite database file path.

## Plan hashes

Core may wrap an adapter plan with:

- `extensions.planHash`: Core transfer plan hash
- `extensions.adapterPlanHash`: adapter plan hash

Adapters must accept both modes:

```ts
if (typeof plan.extensions?.adapterPlanHash === "string" && expected === plan.extensions?.planHash) return;
```

Then validate the adapter hash only for direct adapter use.

## Cross-plugin source fingerprints

- Core owns source fingerprint validation for cross-plugin transfers.
- Target plugins must not read source files outside their runtime roots.
- Same-plugin transfers may validate the source file directly.
- Cross-plugin writes still require `extensions.sourceRevisionHash` from Core.

## Target verification

- `expected.sourceRevisionHash` during target verification is the source fingerprint, not the target artifact hash.
- When `expected.planHash` is present, validate target manifest/artifact hashes and skip direct source-file hash comparison.
- Source-only verification keeps the source revision check.

## Runtime roots

- Do not `stat` or create the user-selected workspace unless that path is an approved runtime root.
- Workspace paths are metadata for target storage; Core already validates custom target paths.
- SQLite writes must stay inside declared data roots.

## Error domain codes across bundles

Plugin errors cross a bundle/JSON-RPC boundary where `instanceof PluginError` fails. Normalization must inspect `error.domainCode` before falling back to `INTERNAL_ERROR`.

## HPort acceptance

A plugin is not integrated until HPort itself performs:

1. planTransfer
2. applyTransfer
3. target list
4. open/resume check
5. rollback

Direct plugin tests are necessary but insufficient.
