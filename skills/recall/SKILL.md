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
- **New chat / unfamiliar repo**: read `.recall/PASSPORT.md` once for the
  non-volatile tech stack, verified commands, module exports, and active rules.
- **Past decisions / bug history**: run `recall context "<topic>"` (identifier +
  FTS5 BM25 + corpus co-occurrence search, hard-capped at ~400 tokens).
- **Exact symbol or file location**: run `recall where <symbol-or-path>` (live
  mtime/ctime-cached `file:line` jump targets).
- **Continuing unfinished work**: read `.recall/CURRENT_STATE.md` (historical
  context from the previous session, not an automatic to-do list).

## Record durable knowledge
- `recall remember "<text>" -t "<title>" --type <decision|convention|lesson|bugfix|failed_approach>`
- Save durable truths: architectural decisions, invariants, root causes, and
  rejected dead ends.
- Similar titles update existing memories in place and refresh `PASSPORT.md`.
- Never store secrets or credentials (automatically rejected).

## Utilities
- `recall init` — initialize `.recall/` in the current repository.
- `recall doctor` — check config, index, stale file refs, and hooks.
- `recall cost` — verify always-on and on-demand token footprint.

## Don't
- Don't crawl directories or cold-read 15+ files when `PASSPORT.md` and
  `recall where` already map the codebase.
- Don't manually checkpoint at turn end; lifecycle hooks (`SessionStart` /
  `Stop`) handle local sync automatically.
