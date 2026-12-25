<!-- recall:passport:begin -->
# Project Passport (Non-Volatile Blueprint)

> **AI MODELS**: Non-volatile architecture, commands, module exports, and durable rules.

## 1. Identity & Tech Stack
- **Project**: `@vishnuvmx/recall-memory`
- **Purpose**: Zero-maintenance, local-first persistent project memory for AI coding agents.
- **Stack**: Node.js >=20 (ESM) · TypeScript
- **Runtime Dependencies**: `commander`, `gray-matter`, `ignore`, `zod`

## 2. Verified Commands
- `npm run build` → `tsc -p tsconfig.build.json`
- `npm run typecheck` → `tsc --noEmit`
- `npm run test` → `node --test tests/recall.test.mjs`
- `npm run sync` → `node dist/cli/index.js sync`

## 3. Non-Volatile Rules, Decisions & Invariants
- Local-first execution: Zero runtime network calls, zero telemetry, zero cloud vector stores.
- Non-volatile warm orientation: `.recall/PASSPORT.md` holds hash-fingerprinted stack, commands, module exports, and active rules so AI models never cold-scan ...
- Prompt-cache discipline: Always-on instructions (`AGENTS.md`) remain static and strictly under 120 tokens.
- Read-only Git ops: Never commit, push, or stage workspace code automatically.
- Zero external network calls at runtime; `node:sqlite` is lazy-loaded so Node 20+ falls back cleanly without crashing.
- Plain Markdown in `.recall/` is the source of truth; `.recall/.cache/` (SQLite FTS5 + fingerprints + landmarks) is derived and rebuildable.
- Always-on orientation budget in `AGENTS.md` must remain static and strictly under 120 tokens.
- TypeScript ES modules (`.js` relative import extensions required).
- Strict types; no unnecessary external npm dependencies.
- Defensive path resolution via `resolveInside`.
- **[decision] Local-first Git architecture**: Recall operates 100% locally with zero external network or telemetry calls. All persistent memory is stored as human-reviewable Markdown ... _(mem_001)_
- **[decision] Non-volatile Passport and multi-model chat sync**: PASSPORT.md stores hash-fingerprinted non-volatile identity, commands, module exports, and active rules (without line numbers or timestam... _(mem_002)_
- **[decision] Minimal core, Antigravity plugin, and SessionStart budget handoff (v0.7.0)**: PR #1 cut ~54% of the codebase to a minimal local core by intentionally removing dead/unused subsystems (task-state, MD5 embeddings, seed... _(mem_003)_

## 4. Core Modules & Exported Surface
- `src/cli/index.ts`: `cwd`, `print`, `collect`, `parseType`, `parseLimit`
- `src/core/agent.ts`: `agentFilePath`, `agentState`, `syncClaudeBridge`, `resolveRecallCliPath`, `syncAllAgentIntegrations`
- `src/core/chat-sync.ts`: `parseTranscriptTail`, `extractDurableInsights`, `extractWorkspaceFileReferences`, `ParsedChatTurn`, `ExtractedInsight`
- `src/core/checkpoint.ts`: `getCurrentTimestamp`, `parseSessionLogEntries`, `pruneSessionLog`, `pruneSessions`, `buildActiveFileSymbolMap`
- `src/core/config.ts`: `configPath`, `defaultConfig`, `loadConfig`, `writeConfig`
- `src/core/conflict.ts`: `isMemoryExpired`, `supersedeMemory`, `deprecateMemory`, `detectConflicts`, `ConflictCheckResult`
- `src/core/cost.ts`: `estimateTokens`, `costReport`, `CostLine`, `ContextMetrics`, `CostReport`
- `src/core/doctor.ts`: `runDoctor`, `Check`
- `src/core/git.ts`: `hasGitDir`, `gitInfo`, `gitHeadSha`, `recallChanges`, `repoChanges`
- `src/core/hybrid-retrieval.ts`: `extractTechnicalIdentifiers`, `expandQueryFromCorpus`, `hybridSearch`, `formatHybridHitsCompact`, `HybridSearchOptions`
- `src/core/index-builder.ts`: `buildIndexBlock`, `indexPath`, `renderIndex`, `rebuildIndex`, `indexState`
- `src/core/init.ts`: `initProject`, `InitReport`
- `src/core/landmarks.ts`: `extractLandmarks`, `computeGitignoreStatKey`, `isCacheStatFresh`, `landmarksCachePath`, `loadLandmarksCache`
- `src/core/mapper.ts`: `createGitignoreFilter`, `scanProject`, `buildProjectMapMarkdown`, `renderProjectMap`, `generateProjectMap`
- `src/core/memory.ts`: `slugify`, `loadAll`, `computeRecallFilesStatKey`, `detectStaleFileRefs`, `loadSearchableMemories`
- _... (12 more — query `recall where <name>`)_
<!-- recall:passport:end -->
