# Recall Memory vs Supermemory.ai — Architecture Comparison & v1.0 Strategy

> Grounded in `D:\recall` (`0.7.0`) source inspection and public Supermemory.ai documentation / GitHub architecture notes. Focused on concrete engineering tradeoffs, **zero-network local-first constraints**, and practical upgrades for **Recall v1.0.0**.

---

## 1. Side-by-Side Architecture

| Dimension | Recall Memory (`@vishnuvmx/recall-memory`) | Supermemory.ai |
| --- | --- | --- |
| **Source of truth** | Plain Markdown in `.recall/` tracked in Git | Cloud documents + extracted atomic facts |
| **Derived index** | Local SQLite FTS5 (`node:sqlite`, lazy-loaded) + `landmarks-cache.json` + `fingerprint.json` | Cloud hybrid Vector + FTS + Graph database |
| **Runtime network / telemetry** | **Zero** (100% local, offline, air-gap safe) | Cloud API + background LLM extraction + OAuth MCP |
| **Cost** | **$0** (MIT, no accounts or API keys) | Tiered / credit-based (free tier, Pro ~\$19/mo, Max ~\$100/mo, Scale ~\$399/mo) |
| **Write consistency** | Synchronous disk writes (immediately queryable) | Asynchronous background ingestion / "dreaming" queues |
| **Static vs Dynamic context** | `PASSPORT.md` (non-volatile blueprint) vs `CURRENT_STATE.md` (recent turns + live dirty files + symbol map) | `profile.static` (stable facts) vs `profile.dynamic` (recent activity) |
| **Lifecycle / temporal model** | Schema has `validFrom`, `expiresAt`, `version`, `supersededBy`, `deprecated` (partially wired) | Explicit typed edges: `updates` (`isLatest`), `extends`, `derives`, plus `forgetAfter` |
| **Code-structure awareness** | Built-in `mtime`/`ctime`-cached multi-language symbol index (`recall where`) | None (text/chat memory, not a code landmark indexer) |
| **Cross-tool sharing** | Repo-local `.recall/` travels automatically with `git clone` and PRs | Cloud container keyed by normalized Git remote origin |
| **Agent distribution** | Antigravity plugin + CLI + core scaffolds for Claude Code / Cursor / Windsurf / Copilot | Native plugins for Claude Code, Cursor, Codex, OpenCode + hosted MCP server |

---

## 2. What Supermemory.ai Does Really Well (Worth Adapting Locally)

1. **Typed Graph Edges (`updates`, `extends`, `derives`)**
   - `updates`: new fact replaces old fact (`isLatest: true` on new node, old node kept for history).
   - `extends`: compatible detail enriches an existing fact without overwriting or creating a conflict.
   - `derives`: inferred conclusion carries provenance and lower trust weight than explicit user facts.
2. **Clean Static vs Dynamic Context Split**
   - Their `profile.static` / `profile.dynamic` API (~50ms single call) is conceptually identical to Recall's `PASSPORT.md` + `CURRENT_STATE.md` — and guarantees dynamic noise never crowds out static invariants.
3. **Advisory vs Direct Recall Mode**
   - Their Claude Code plugin lets users choose between **direct** injection (automatic recall before prompts) and **advisory** mode (tell the agent to search only when needed).
4. **First-Class Multi-Provider Plugins**
   - Native plugin UX across Claude Code, Cursor, Codex, and OpenCode sharing a single backend contract.
5. **Pre-Prompt (`UserPromptSubmit`) Recall**
   - Because `SessionStart` often fires before the user's real question exists, triggering lightweight retrieval on prompt submission gives far sharper hits than matching an empty or greeting query.
6. **Time-Aware Forgetting (`forgetAfter`)**
   - Transient facts expire automatically without bloating active retrieval.

---

## 3. Supermemory.ai's Flaws & Tradeoffs

1. **Privacy & Compliance Friction:** Context, transcripts, and repository facts leave the developer's machine and pass through cloud storage and third-party LLMs for extraction.
2. **Black-Box Extraction & Hallucination Risk:** Users do not author atomic memories directly; background LLM extraction can misstate invariants, lose nuance, or over-summarize critical constraints.
3. **Write Latency / Eventual Consistency:** Background ingestion and "dreaming" mean a fact saved in turn `N` is not always guaranteed to be queryable at microsecond speed in turn `N+1`.
4. **Heavy Inference Cost (e.g., ASMR):** Multi-agent parallel search paradigms ("Agentic Search and Memory Retrieval") trade high LLM inference cost and latency for benchmark gains — impractical as an always-on coding loop tax.
5. **Vendor Lock-in & Credit Billing:** Migrating namespaces, embeddings, and profiles off a hosted memory API requires custom export scripts, and active usage consumes credits.
6. **API Key / OAuth Onboarding:** Every developer and machine must configure keys (`SUPERMEMORY_CC_API_KEY`) or authenticate via browser OAuth MCP.
7. **Zero Local Code Indexing:** It cannot give an agent instant `file:line` jump targets across uncommitted local edits.

---

## 4. Recall's Current Flaws & Inconsistencies (vs Our Own Goals)

From direct inspection of `D:\recall`:

1. **Unused Temporal/Graph Schema:** [schemas/index.ts](file:///d:/recall/src/schemas/index.ts) already defines `validFrom`, `expiresAt`, `version`, `supersededBy`, `deprecated`, and `deprecatedReason`, and [conflict.ts](file:///d:/recall/src/core/conflict.ts) implements `supersedeMemory()` and `deprecateMemory()`, **yet neither is exposed in [cli/index.ts](file:///d:/recall/src/cli/index.ts)** — and there are no `extends` or `derives` edges.
2. **Silent SQL Sync Crash on Delete:** [sqlite-store.ts](file:///d:/recall/src/core/sqlite-store.ts#L292) still executes `DELETE FROM embeddings WHERE id = ?;` against a table removed in PR #1.
3. **Static vs Dynamic Budget Collision:** In `D:\recall\.recall\.cache\injection-cache.json`, `SessionStart` truncates `PASSPORT.md` in section 3 before `## 4. Core Modules & Exported Surface` — defeating our own static blueprint advantage.
4. **Inconsistent Agent Docs:** `rules/AGENTS.md`, `skills/recall/SKILL.md`, [.agents/skills/recall/SKILL.md](file:///d:/recall/.agents/skills/recall/SKILL.md), and `src/templates/index.ts` drifted apart (stale "vector search" and removed commands).
5. **Regex-Only Symbol & FTS5 Limits:** `memories_fts` uses `porter unicode61` without `prefix = '2,3'` or a `trigram` symbol index, and `where` walks the repo on misses (`15` `readdirSync` calls measured on `D:\recall`).
6. **No `UserPromptSubmit` Hook Wiring:** `hooks.json` only wires `SessionStart` and `Stop`, even though [chat-sync.ts](file:///d:/recall/src/core/chat-sync.ts#L646) already handles `UserPromptSubmit`.
7. **Security Regex State Bug:** `ZERO_WIDTH_CHARS` in [poisoning.ts](file:///d:/recall/src/security/poisoning.ts#L53) uses `/g` with `.test()`, mutating `lastIndex` across calls.
8. **Single-Provider Plugin Packaging:** Only `.antigravity-plugin/plugin.json` ships today.

---

## 5. Where Recall Can Dominate

Supermemory optimizes for **cross-app personal/enterprise cloud memory with LLM extraction**. Recall can **own** the **repo-native, deterministic engineering memory** category:

1. **Zero-Network, Air-Gap & Proprietary-Code Safe:** Enterprises and security-conscious developers can adopt Recall with zero legal review, zero DPA, and zero API keys.
2. **Git-Native Code Review of Memory:** Architectural decisions live inside `.recall/` right next to the code they govern. Teams review memory updates inside the exact same Pull Request as the code change.
3. **Instant Synchronous Truth:** Saves are immediately readable in the next millisecond — zero background queue lag.
4. **Live Code-Structure Index (`recall where`):** Pairing architectural memory with a live `mtime`/`ctime`-cached symbol map beats pure text memory on real coding tasks (and reads **0 project source files** on warm paths).
5. **Strict Zero-MCP-Overhead Context Budget:** Direct CLI + static `AGENTS.md` + budgeted `SessionStart` avoids bloating every turn with MCP tool schemas.
6. **Deterministic Verification:** Memory rules, stale file-ref checks, and `recall doctor` catch broken references to deleted/renamed files — something cloud chat memory cannot do locally without cloning your repo.

---

## 6. What We Can Build for Recall v1.0.0 (Inspired by Supermemory, 100% Local)

Zero new npm dependencies. Zero runtime network calls. Zero LLM extraction costs.

1. **Typed Memory Graph Edges in Frontmatter (`updates`, `extends`, `derives`)**
   - Keep `supersededBy` (maps to `updates` + implicit `isLatest = !supersededBy && status === 'active'`).
   - Add optional `extends?: string[]` and `derivesFrom?: string[]` in [schemas/index.ts](file:///d:/recall/src/schemas/index.ts).
   - Weight `derives` lower than explicit user-authored facts during ranking so inferred memories never outrank verified decisions.
   - Expose CLI commands:
     - `recall supersede <oldId> <newId> [--reason "..."]`
     - `recall deprecate <id> --reason "..."`
     - `recall history <id>` (walk the `supersededBy` / `extends` / `derivesFrom` chain locally).
2. **File-to-Memory Local Graph (Code-Aware Recall)**
   - Automatically link every memory's referenced repo paths (`sources` + extracted paths) in SQLite.
   - Add `recall context --file <path>` and auto-surface active memories governing currently dirty git files during `SessionStart`.
3. **Clean Static vs Dynamic Injection Split**
   - Guarantee a dedicated compact slot in `SessionStart` for `## 4. Core Modules` (filenames + top exported symbol) so static orientation is never truncated out.
   - Add `injectionMode: "direct" | "advisory"` to `config.json` (inspired by Supermemory's Claude Code plugin).
4. **Light `UserPromptSubmit` Retrieval Hook**
   - Wire optional `UserPromptSubmit` using the existing handler in [chat-sync.ts](file:///d:/recall/src/core/chat-sync.ts#L646) with a tight character cap and fast cache hit check.
5. **Upgraded Local SQLite FTS5 (`prefix = '2,3'` + optional `trigram` `symbols_fts`)**
   - Fix `DELETE FROM embeddings` bug first.
   - Keep Node 20 pure-JS fallback untouched.
6. **Multi-Provider Plugin Suite Sharing `scripts/hook.mjs`**
   - Ship native manifests for Antigravity, Claude Code, Cursor, Codex, and Gemini CLI — generated or verified against one canonical `SKILL.md` and `AGENTS.md`.
7. **Live-Code-Wins Verification Rule**
   - Add one concise line in canonical `rules/AGENTS.md`: when a memory conflicts with live source code, trust live code and flag/supersede the stale memory.
