# Failure Lessons

## What went wrong

### Circular self-validation

The adapter's serializer wrote a file, then the same adapter's parser read it back. That proved internal symmetry, not target application compatibility.

### False success from Core

Core returned `COMPLETED` because the plugin verification passed. Core had no knowledge of Claude desktop metadata, native sidebar state, or restart persistence.

### Missing sidecar layers

Claude desktop requires `local_*.json`; Antigravity requires summary/FTS/metadata; other tools may require their own index. Writing only the canonical transcript is incomplete.

### Runtime-only failures

A plugin could pass in-process tests and fail under the child-process worker because of fs roots, temp paths, or Windows process flags.

### Wrong count semantics

Source IR entries and target records are different units. Comparing them directly creates false failures or false confidence.

### Stale artifacts

Source code, plugin dist, installed plugin, and packaged App can differ. Testing one while the user runs another produces misleading results.

## Mandatory corrections

- Define the user-visible outcome before coding.
- Write an independent acceptance oracle.
- Test the installed plugin bundle, not only source imports.
- Restart the target application.
- Capture native UI/log evidence.
- Record exact artifact versions and hashes.
- Keep capabilities degraded until the full oracle passes.
