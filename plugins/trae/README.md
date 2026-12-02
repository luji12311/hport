# TRAE adapter

Read-only HCP-1 adapter for TRAE CN and TRAE desktop sessions.

## Supported sources

- Local session metadata and message history from supported TRAE versions.
- Workspace and project metadata used to group conversations.
- Reasoning, tool calls and tool results when present in the local session format.

## Behavior

- The source application data is never modified.
- Parsed metadata is cached under the plugin data root for faster repeat reads.
- Unsupported versions or incomplete records are reported as degradations.
- Native write is not enabled; migration uses handoff or another writable target.

## Verification

`scripts/verify.mjs` checks manifest equality, runtime roots, session discovery, message roles, tool-call/result pairing, source preservation and handoff-only write behavior.
