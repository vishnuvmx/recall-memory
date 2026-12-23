# Recall Source Architecture

```text
src/
├── cli/         # Commander CLI entry (cli/index.ts)
├── core/        # Core memory engine, SQLite FTS5 store, hybrid retrieval, landmarks, mapper, task state
│   ├── agent.ts            # Agent instruction & hook installation
│   ├── chat-sync.ts        # Incremental workspace/chat sync & lifecycle hooks
│   ├── checkpoint.ts       # CURRENT_STATE.md and rolling session log
│   ├── config.ts           # .recall/config.json loader/defaults
│   ├── conflict.ts         # Expiration, superseding, and conflict warnings
│   ├── cost.ts             # Token footprint estimator
│   ├── doctor.ts           # Read-only health diagnostics
│   ├── git.ts              # Git status/history helpers
│   ├── hybrid-retrieval.ts # Identifier + FTS5 BM25 + corpus co-occurrence retrieval
│   ├── index-builder.ts    # INDEX.md generator
│   ├── init.ts             # Workspace scaffolding
│   ├── landmarks.ts        # Multi-language symbol extraction & mtime/ctime cache
│   ├── mapper.ts           # PROJECT_MAP.md topology generator
│   ├── memory.ts           # Markdown memory CRUD & auto-tagging
│   ├── passport.ts         # Non-volatile PASSPORT.md blueprint
│   ├── project.ts          # Project root discovery
│   ├── retrieval.ts        # Keyword fallback search & stemming
│   ├── seed.ts             # Optional git/docs memory seeding
│   ├── service.ts          # High-level orchestration API
│   ├── sqlite-store.ts     # Embedded node:sqlite WAL + FTS5 cache
│   ├── task-state.ts       # Resumable task state & evidence snapshots
│   └── where.ts            # Fast cached symbol/file locator
├── security/    # Prompt poisoning defense & secret scanning
├── schemas/     # Zod schemas for frontmatter and config
├── templates/   # Initial markdown templates for `recall init`
├── utils/       # Filesystem and managed-block helpers
└── index.ts     # Public library export entry point
```

## Build & Verification

```bash
npm run build
npm run typecheck
npm test
```

## Architectural Invariants

1. **Zero Runtime Network Calls**: Everything runs locally with plain Markdown + local SQLite FTS5 cache.
2. **Minimal Dependencies**: `commander`, `gray-matter`, `ignore`, `zod`.
3. **Cache Stability**: Managed `AGENTS.md` instructions remain static and under ~120 tokens.
