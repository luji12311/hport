# Privacy and publication audit

Date: 2026-12-02

## Scope

This audit covers the HPort source tree prepared for public GitHub and GitCode publication. It reviews personal identifiers, local paths, credentials, conversation data, caches, logs, build artifacts, and internal notes.

## Data inventory

| Data store | Purpose | Data category | Retention |
|---|---|---|---|
| Target tool session stores | Read source conversations | User content, possibly sensitive | Controlled by the target tool |
| HPort settings | UI preferences | Local configuration | Until reset |
| Migration history | Operation audit | Titles, IDs, paths, status | Local only |
| Backup root | Rollback safety | Copies of target artifacts | Local only |
| Discovery cache | Fast startup | Session titles, IDs, paths | 10-minute freshness window |
| Plugin runtime directories | Worker execution | Plugin code and temporary state | Session lifetime |
| TRAE decrypted cache | Native SQLite parsing | Decrypted conversation metadata/content | Local cache; excluded from Git |
| Debug logs | Diagnostics | Paths, IDs, errors | Local only; excluded from Git |

## Findings and disposition

| Finding | Severity | Disposition |
|---|---|---|
| Parent directory was a Git repository containing unrelated personal files | High | Created an independent HPort repository |
| TRAE `.harnessbridge` cache contained decrypted local data and a real username | High | Added global ignore rules for `.harnessbridge/` |
| OpenCode oracle script contained a real user path and session ID | High | Replaced with home-directory, temp-directory, environment, and first-session defaults |
| Internal implementation specs contained machine paths and session IDs | Medium | Excluded `docs/implementation/` and `docs/superpowers/` |
| Build output contained machine paths | Medium | Excluded `dist/`, `bin/`, `obj/`, `release/`, logs, databases, and archives |
| Documentation contained local path examples | Low | Replaced with `%USERPROFILE%`, `$env:TEMP`, and environment variables |
| Test UUIDs and `ses_*` values | Informational | Synthetic fixtures; retained for reproducible tests |
| Example email addresses and private-key redaction marker | Informational | Documentation/redaction examples; no live credential |

## Publication controls

- `.gitignore` excludes dependencies, build output, local caches, databases, logs, installers, archives, environment files, editor state, and internal reports.
- GitHub and GitCode publishing must use the same sanitized tree.
- Secret scanning should run before every push.
- Local conversation content is never required in the repository.

## Result

The publishable tree contains source code, tests, public documentation, icons, and synthetic fixtures. Personal conversation data, decrypted caches, machine-specific paths, credentials, and internal implementation notes are excluded.
