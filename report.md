# Recall Memory v0.7.0 — Real-Project Audit & Multi-Provider Report

> Based on direct execution against `D:\recall` (Node `v26.15.0`, Windows) and an isolated temp copy of the repository. No estimated token counts are used anywhere in this report — only measured file counts, byte counts, cache hits, character lengths, and millisecond timings.

## 1. Does Recall Work on Real Projects?

**Yes, with specific caveats.**

On `D:\recall` itself:
- Repository inventory (excluding `.git`, `node_modules`, `dist`, `.recall`): **59 files**, **454,226 bytes**.
- `.recall/` source Markdown (excluding `.cache/`): **19 files**, **26,185 bytes**.
- `.recall/.cache/`: **5 files**, **96,478 bytes**.
- Indexed in `.recall/.cache/landmarks-cache.json`: **29 code files**, **23 other files**, **308 symbols**.
- `node dist/cli/index.js doctor` exits `0` with all 8 checks passing (`config`, `3 valid memories`, `memory file references`, `index: up_to_date`, `AGENTS.md: installed`, `git`, `0 uncommitted recall changes`).
- `npm test` (with `package.json` fixed to `node --test tests/recall.test.mjs` for Node 20 on Windows) passes **10 / 10** tests.

## 2. Actual File-Read & Directory-Walk Measurements

Instrumented `fs.readFileSync`, `fs.statSync`, and `fs.readdirSync` calls on `D:\recall` (and on an isolated copy without `.git` for mutating paths):

| Operation | Elapsed (ms) | `readFileSync` calls | Unique `.recall/` files read | Unique project files read | `statSync` calls | `readdirSync` calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `where("buildSanitizedInjectionContext")` (warm cache) | 3.05 | 0 | 0 | 0 | 3 | 0 |
| `where("nonExistentSymbolXYZ123")` (warm miss) | 18.00 | 1 | 0 | 1 (`.gitignore`) | 56 | 15 |
| `contextHybrid("prompt cache discipline AGENTS.md")` | 47.17 | 0 | 0 | 0 | 8 | 4 |
| `buildSanitizedInjectionContext` (cold query) | 68.57 | 18 | 13 | 0 | 15 | 8 |
| `buildSanitizedInjectionContext` (warm same query) | 4.91 | 3 | 3 | 0 | 10 | 4 |
| `syncWorkspace` (warm, no `.git`) | 33.44 | 4 | 3 | 1 (`.gitignore`) | 71 | 19 |

### Takeaway: Fewer files from `.recall/` or more from the project?
- **On warm paths (`SessionStart` injection, `recall where` hit, `recall context`):** Recall reads **0 project source files**. It reads only `.recall/` files (**3 files** on cache hit, **13 files** on a new query) or hits in-memory/SQLite cache.
- **On a `where` miss or a non-git `syncWorkspace`:** Recall falls back to walking the repository directories (**15–19 `readdirSync` calls**, **56–71 `statSync` calls**, **1 project file read: `.gitignore`**). It still avoids re-parsing unchanged source files because of `mtimeMs`/`ctimeMs`/`size` checks in `landmarks-cache.json`.
- **In git repositories:** `syncWorkspace` uses `gitHead` + dirty files so it does not walk the whole repo when `HEAD` and `.gitignore` are unchanged.

## 3. Does Memory Handover Work?

**Yes — tested end-to-end across three provider payload shapes via `processLifecycleHookInput`:**

1. **Antigravity `Stop` → `SessionStart`**
   - `Stop` with `hookEventName: "Stop"`, `workspacePaths`, `modelName: "claude-sonnet-4"`, `lastUserInput`, and `response` returned `{"decision":"stop"}`.
   - Extracted and wrote `mem_004-always-invalidate-landmark-cache-on-gitignore-ch.md` into `.recall/decisions/` (`status: proposed`).
   - Subsequent `SessionStart` with a new `conversationId` returned **2,136 characters** containing `src/core/landmarks.ts`.
2. **Claude Code `SessionStart`**
   - `hook_event_name: "SessionStart"`, `session_id: "claude-1"`, `cwd`, `prompt` returned `hookSpecificOutput.additionalContext` (**2,136 characters**), containing `src/core/landmarks.ts`.
3. **Cursor `stop` (lowercase event name)**
   - `hook_event_name: "stop"`, `conversation_id: "cursor-1"`, `workspace_roots`, `model: "cursor-fast"`, `prompt`, `response` returned `{}` and updated `CURRENT_STATE.md` with `cursor-fast` and `src/core/where.ts`.

## 4. Defects Found & Fixed in This Pass

1. **CI failure on Node 20.x + `windows-latest` (`package.json`) — FIXED**
   - `node --test tests/*.test.mjs` fails on Node 20 on Windows because `cmd.exe` does not expand globs and Node 20 does not expand them internally.
   - Changed to `node --test tests/recall.test.mjs`.
2. **Stale skill template hallucinating removed v0.6 commands (`src/templates/index.ts`) — FIXED**
   - `recall init` wrote `ANTIGRAVITY_SKILL_BODY` into every project's `.agents/skills/recall/SKILL.md`, telling AI agents to run deleted commands (`recall task show`, `recall task update`, `recall task decision`, `recall task evidence`, `recall evidence`, `recall task list`, `recall task activate`) and claiming "dense vector search" (removed in PR #1).
   - Replaced with accurate v0.7.0 instructions matching the root plugin's `skills/recall/SKILL.md` (`recall context`, `recall where`, `recall remember`, `recall review`, `recall doctor`, `recall cost`).
3. **Inconsistent cache freshness check in `src/core/checkpoint.ts` — FIXED**
   - `buildActiveFileSymbolMap` checked `cached.mtimeMs === stat.mtimeMs && cached.size === stat.size`, ignoring `ctimeMs` and cache version `v` (unlike `landmarks.ts`'s `isCacheStatFresh`).
   - Reused `isCacheStatFresh(cached, stat, true)`.
4. **Case-sensitive `Stop` event check in `src/core/chat-sync.ts` — FIXED**
   - `eventName === 'Stop'` missed Cursor's lowercase `stop` event name (it only worked incidentally when `transcript_path`/`prompt`/`response` was present).
   - Changed to `eventName.toLowerCase() === 'stop'`.

## 5. Remaining Defects (Not Yet Fixed)

1. **`SessionStart` truncates `PASSPORT.md` before `## 4. Core Modules & Exported Surface`**
   - Observed directly in `D:\recall\.recall\.cache\injection-cache.json`: injected output is **2,186 characters** (budget `550`), and `PASSPORT.md` cuts off in section 3 (`...[truncated]`). Agents never receive the module list unless they read `.recall/PASSPORT.md` directly.
2. **Duplicate rules survive `pushInv` dedup in `src/core/passport.ts`**
   - `pushInv` only compares the first 64 lowercased characters, so both of these rules appear in `PASSPORT.md` and in the `SessionStart` injection:
     - `Prompt-cache discipline: Always-on instructions (AGENTS.md) remain static and strictly under 120 tokens.`
     - `Always-on orientation budget in AGENTS.md must remain static and strictly under 120 tokens.`
3. **Irrelevant `MEMORY.md` boilerplate matched on `SessionStart` queries**
   - In the cached `SessionStart` output for `"what is done in PR #3?"`, `## Relevant Active Memory` returned:
     `Short overview of this project. Edit this file by hand; Recall never overwrites it.`
   - Additionally, `metrics.memoryRetrieved` in `injection-cache.json` reported `4` while only 1 entry was rendered in the trimmed block.
4. **Windows `EPERM` when deleting temp dirs after `getSharedSqliteStore` opens `recall.db`**
   - Observed in the audit script's `finally { fs.rmSync(tmp, { recursive: true, force: true }); }`: the singleton SQLite handle keeps `recall.db` locked on Windows until process exit. Providing an explicit `closeSharedSqliteStore()` helper fixes clean teardown in tests and tools.
5. **Always-on instruction overlap with `SessionStart`**
   - `rules/AGENTS.md` (plugin) and `AGENT_BLOCK` (`src/templates/index.ts`) both tell agents: `New chat: read .recall/PASSPORT.md & CURRENT_STATE.md`. When `SessionStart` has already injected a slice of both, agents can redundantly re-read those files.

## 6. Expanding Beyond Antigravity to Other Providers

Recall's core **already supports multiple providers** in `src/core/agent.ts` (`syncAllAgentIntegrations`) and `src/core/chat-sync.ts` (`processLifecycleHookInput`):

- **Already wired in core:**
  - Antigravity: `AGENTS.md`, `.agents/hooks.json`, `.agents/skills/recall/SKILL.md`, `injectSteps` output
  - Claude Code: `CLAUDE.md` (`@AGENTS.md`), `.claude/settings.json` / `.claude/settings.local.json`, `hookSpecificOutput` output
  - Cursor: `.cursor/hooks.json` (`stop` hook), `workspace_roots` + `conversation_id` parsing
  - Windsurf & GitHub Copilot: `.windsurfrules`, `.github/copilot-instructions.md`
- **What is missing for true multi-provider plugin distribution:**
  1. **Provider plugin manifests:** Only `.antigravity-plugin/plugin.json` exists today. Add matching manifests (e.g. Claude Code plugin manifest / hooks config) that all invoke the shared `scripts/hook.mjs` entrypoint instead of duplicating the minified inline `HOOK_COMMAND` string in `src/core/agent.ts`.
  2. **Shared single source of truth for `SKILL.md` and `AGENTS.md`:** Currently `skills/recall/SKILL.md`, `rules/AGENTS.md`, and `src/templates/index.ts` are maintained separately and drifted (causing the stale v0.6 template bug above). Generate or load them from one source.
  3. **Make `rules/AGENTS.md` agent-native:** Clearly state that `SessionStart` already injects a compact snapshot of `PASSPORT.md` and `CURRENT_STATE.md`, and that agents should only read the full `.recall/PASSPORT.md` when they need `## 4. Core Modules & Exported Surface` or run `recall where <symbol>` directly.
  4. **Explicit `recall.db` close on shutdown** so Windows hooks/tests never leave locked SQLite handles.
