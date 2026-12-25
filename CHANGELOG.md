# Changelog

All notable changes to `@vishnuvmx/recall-memory` are documented in this file.

## [1.0.0] - 2026-12-25

### Added
- **Lifecycle CLI & lineage graph:** Added `recall supersede <oldId> <newId>`, `recall deprecate <id> --reason`, `recall history <id>`, and `recall context --file <path>`, plus optional `extends` and `derivesFrom` frontmatter edges.
- **Injection modes & focused prompt recall:** Added `injectionMode: "direct" | "advisory"` in `.recall/config.json` and focused `UserPromptSubmit` retrieval returning only matching memories without repeating `PASSPORT.md`.
- **SessionStart upgrades:** Reserved a compact `## Core Modules` slot so section 4 is not truncated out, and surfaced active memories linked to uncommitted Git files.
- **Multi-provider plugin manifest:** Added `.claude-plugin/plugin.json` sharing `scripts/hook.mjs` and included `.claude-plugin` in `package.json` `files`.

### Fixed
- **SQLite delete sync crash:** Removed dead `DELETE FROM embeddings` statement from `syncFromMarkdown()`.
- **Security & hygiene:** Fixed stateful `/g` regex bug on `ZERO_WIDTH_CHARS` in `poisoning.ts`, escaped double quotes in FTS5 queries, added `prefix = '2,3'` to `memories_fts`, called `closeSharedSqliteStore()` on CLI exit, fixed `metrics.memoryRetrieved` counting, skipped `MEMORY.md` boilerplate in `excerptFor()`, improved `PASSPORT.md` rule deduplication, aligned `isCacheStatFresh` in `checkpoint.ts`, made `Stop` event matching case-insensitive for Cursor, and fixed Node 20 Windows test glob in `package.json`.
- **Agent docs alignment:** Updated `rules/AGENTS.md`, `skills/recall/SKILL.md`, `.agents/skills/recall/SKILL.md`, and `src/templates/index.ts` to match the live v1.0.0 CLI and include the live-code-wins rule.

### Removed
- Removed unused `upsertMemorySync` and `deleteMemorySync` methods from `sqlite-store.ts`, unused `match` variable in `secrets.ts`, and tightened internal-only exports in `agent.ts` and `chat-sync.ts`.

## [0.7.0] - 2026-12-23

### Added
- **Local-only Antigravity plugin packaging (PR #2):** Added `.antigravity-plugin/plugin.json`, `hooks.json`, `rules/AGENTS.md`, `skills/recall/SKILL.md`, `scripts/hook.mjs`, and `assets/logo.png` so Recall can be installed directly as a free, local-only Antigravity plugin.
- **Unified cross-model SessionStart handoff (PR #2):** Added a 3-turn trail, live uncommitted Git file list, pending proposal count, and per-section budget reservation so a large `PASSPORT.md` never starves handoff context.

### Changed
- **Minimal core refactor (PR #1):** Cut ~54% of the codebase by removing unused/dead subsystems (`src/core/task-state.ts`, `src/core/embeddings.ts`, `src/core/seed.ts`, `src/core/background-queue.ts`, `src/core/write-queue.ts`, `src/security/auth.ts`, `src/security/isolation.ts`, `src/utils/logger.ts`), stale benchmark dumps, and rrf/raw fusion modes; streamlined `landmarks`, `mapper`, `chat-sync`, `checkpoint`, `passport`, and `cli`.

### Fixed
- **E2E handoff & performance fixes (PR #3):** Fixed `scripts/hook.mjs` caller CWD inheritance, long `activeFileMap` line trimming, `PASSPORT.md` export ranking (skipping `.d.ts`), rule deduplication, and ran `syncLandmarksIncremental` before `recordCheckpoint` to avoid double-parsing edited files.

## [0.6.0] - 2026-12-12

### Added
- **Semantic task state & evidence preservation (`src/core/task-state.ts`):** Versioned local task state under `.recall/sessions/tasks/<id>/state.json` tracking objectives, completed/pending actions, decisions with rationales and linked evidence IDs, constraints, blockers, relevant file ranges, and idempotent operation retries.
- **On-demand evidence retrieval & staleness detection:** Stores redacted tool/test outputs and optional source file line-range snapshots separately from compact handoffs, detects stale file snapshots via SHA-256 fingerprints, and supports stem-aware weighted retrieval (`retrieveTaskEvidence`) plus handoff validation (`validateTaskHandoff`).
- **Automatic lifecycle extraction & multi-conversation isolation:** `Stop` hooks automatically extract decisions, constraints, blockers, pending steps, and test outputs into isolated per-conversation task states using batched single-write updates (`recordTaskTurn`), while keeping idle Q&A turns at zero disk writes.
- **CLI commands & context metrics:** Added `recall task` (`update`, `show`, `list`, `activate`, `decision`, `evidence`), `recall evidence <taskId> [query]`, configurable `injectionBudgetTokens` in `.recall/config.json`, and last-assembly context metrics in `recall cost`.
- **Comparative handoff benchmark (dev-only):** Added `scripts/benchmark-handoff.js` (`bun run bench:handoff`) comparing Configurations A–E on input tokens, task continuation, decision recovery, evidence retrieval, and latency.

### Changed
- **Prompt-cache prefix ordering & deduplication:** `buildSanitizedInjectionContext()` now orders static project blueprint and active rules before volatile task state, deduplicates repeated lines, and enforces configured token budgets while keeping always-on overhead under 120 tokens (`115 / 120`).

### Fixed
- Guarded the `recall.db` cache reconstruction test on `node:sqlite` availability for Node 20.x CI compatibility.

## [0.5.0] - 2026-11-20

### Added
- **Native Antigravity lifecycle integration:** Registers both `SessionStart` and `Stop` hooks in `.agents/hooks.json`, supports Antigravity camelCase `hookEventName` payloads alongside Claude Code snake_case payloads, returns Antigravity `injectSteps`/`systemMessage` responses while preserving Claude Code output formatting, and resolves the Recall CLI reliably when hooks execute from `.agents/`.
- **Incremental v5 landmark cache:** Tracks file `mtimeMs`, `ctimeMs`, size, `.gitignore` state, and `.git/HEAD` to avoid redundant full-repository walks across turns.
- **Zero-dependency benchmark & evaluation harnesses (dev-only):** Added reproducible performance benchmarks (`scripts/benchmark.js`) and two-dataset retrieval + symbol lookup evaluation (`scripts/eval.js`).

### Changed
- **Incremental `Stop` hook & warm `where()` lookup:** Eliminated repeated repository walks and per-turn `PROJECT_MAP.md` regeneration; warm symbol lookups read directly from the cached landmark index without walking disk (`14/14` symbol recall across methods, typed arrows, constants, and multi-word queries).
- **Non-destructive ephemeral state:** `.recall/CURRENT_STATE.md` and `.recall/sessions/` are now gitignored by default and updated non-destructively; passively extracted chat insights are staged as `proposed` rather than silently promoted into active rules.
- **Default retrieval pipeline:** Disabled 64-dim MD5 dense vectors by default in favor of SQLite FTS5 BM25 + keyword search with a 25% relative score cutoff (`Precision@3`: `70.3%` Dataset A, `71.3%` Dataset B; `0%` distractor leaks), while keeping opt-in vector ablation available.
- **npm package cleanup:** Removed unused wrapper scripts (`scripts/recall-chat-hook.js`, `scripts/recall-context-pack.js`, `scripts/recall-sync.js`), repointed `npm run sync` to `node dist/cli/index.js sync`, removed dead internal code (`src/utils/secrets.ts`, `parseGitignore()`, private `updateEmbeddingInTx()`), and excluded dev-only `scripts/` from the published npm tarball.

### Fixed
- Filtered expired memories (`expiresAt`) out of keyword `search()` results consistently with hybrid retrieval.
- Synchronized `package-lock.json` and CLI `--version` metadata with the published package version.

## [0.4.0]

- Added sanitized `SessionStart` context injection, corpus tag co-occurrence expansion, non-blocking deduplication and conflict warnings, and embedded SQLite FTS5 store.
