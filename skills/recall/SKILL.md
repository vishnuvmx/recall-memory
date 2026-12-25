---
name: recall
description: >-
  Local-first project memory lookups (context, where) and recording durable
  architectural decisions, conventions, bugfixes, and lessons in .recall/. Use
  when starting work in a Recall-initialized repo, looking up past decisions or
  symbol locations, or saving durable learnings.
license: MIT
---

# Recall

Project memory lives in `.recall/` as plain Markdown plus a local SQLite FTS5
cache. Zero network calls, zero MCP schema overhead.

## Look things up
- **New chat / unfamiliar repo**: `SessionStart` injects a compact snapshot; read `.recall/PASSPORT.md` only when you need the full blueprint and module exports.
- **Past decisions / bug history**: run `recall context "<topic>"` (identifier + FTS5 BM25 + corpus co-occurrence search, hard-capped at 400 tokens) or `recall context --file <path>` for memories tied to a specific file.
- **Exact symbol or file location**: run `recall where <symbol-or-path>` (live mtime/ctime-cached `file:line` jump targets).
- **Continuing unfinished work**: read `.recall/CURRENT_STATE.md` (historical context from the previous session, not an automatic to-do list).

## Record and maintain durable knowledge
- `recall remember "<text>" -t "<title>" --type <decision|convention|lesson|bugfix|failed_approach>`
- `recall supersede <oldId> <newId> [--reason "..."]` — replace an outdated decision while preserving lineage.
- `recall deprecate <id> --reason "..."` — archive a retired memory with a reason.
- `recall history <id>` — inspect supersession, `extends`, and `derivesFrom` links.
- If a memory conflicts with live source code, trust live code and supersede or deprecate the stale memory.
- Never store secrets or credentials (automatically rejected).

## Utilities
- `recall init` — initialize `.recall/` in the current repository.
- `recall review` — inspect, approve, or archive proposed memories.
- `recall doctor` — check config, index, stale file refs, and hooks.
- `recall cost` — inspect always-on and on-demand footprint.

## Don't
- Don't crawl directories or cold-read 15+ files when `PASSPORT.md` and
  `recall where` already map the codebase.
- Don't manually checkpoint at turn end; lifecycle hooks (`SessionStart` /
  `Stop`) handle local sync automatically.
