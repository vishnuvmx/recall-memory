/**
 * Always-on instruction installed into the agent file (AGENTS.md by default).
 *
 * TOKEN BUDGET: this text is injected into EVERY agent turn, so it is capped at
 * ~120 tokens. It must also be STATIC
 * (never embed dynamic state): changing always-on text invalidates provider
 * prompt caches and silently multiplies cost. Detail belongs in the on-demand
 * skill (ANTIGRAVITY_SKILL_BODY), not here.
 */
export const AGENT_BLOCK = `## Project memory (Recall)
Memory is in \`.recall/\`. Skip for trivial edits.
- New chat: read \`.recall/PASSPORT.md\` & \`CURRENT_STATE.md\` (blueprint + active file line map).
- Past decisions/bugs: \`recall context "<topic>"\`
- Locate symbol/file: \`recall where <name>\`
- Save rule/fix: \`recall remember "<text>" -t "<title>" --type <decision|convention|lesson|bugfix>\`
Chats sync locally via hooks.`;

/** Kept so `recall init` can recognize and migrate files written by older versions. */
export const LEGACY_SKILL_MARKER = '# Recall Agent Protocol';

export const MEMORY_MD = `# Project Memory

Short overview of this project. Edit this file by hand; Recall never overwrites it.

## Critical constraints

- (Add the few rules that must never be broken.)

## Where to look

Detailed knowledge is indexed in [INDEX.md](INDEX.md). Search it with \`recall context "<task>"\`.
`;

export const RULE_TEMPLATES: Record<string, string> = {
  'architecture.md': '# Architecture rules\n\nDescribe the architecture constraints agents must preserve.\n',
  'coding-style.md': '# Coding style\n\nDescribe naming, formatting, and structure conventions.\n',
  'design-system.md': '# Design system\n\nList design tokens/components and the checks that enforce them.\n',
  'workflows.md': '# Workflows\n\nDescribe build, test, and release commands agents should use.\n',
};

export const CHANGELOG_MD = '# Recall changelog\n\nLocal log of memory operations. Git history is authoritative when available.\n\n';

/**
 * On-demand skill: only its name + description are always visible to the agent;
 * the body is loaded when the agent decides it is relevant. Detail lives here.
 */
export const SKILL_FRONTMATTER = `---
name: recall
description: >-
  Local-first project memory lookups (context, where) and recording durable
  architectural decisions, conventions, bugfixes, and lessons in .recall/.
---`;

export const ANTIGRAVITY_SKILL_BODY = `# Recall

Project memory lives in \`.recall/\` as plain Markdown plus a local SQLite FTS5
cache. Zero network calls, zero MCP schema overhead.

## Look things up
- **New chat / unfamiliar repo**: \`SessionStart\` injects a compact snapshot; read \`.recall/PASSPORT.md\` only when you need the full blueprint and module exports.
- **Past decisions / bug history**: run \`recall context "<topic>"\` (identifier + FTS5 BM25 + corpus co-occurrence search, hard-capped at 400 tokens) or \`recall context --file <path>\` for memories tied to a specific file.
- **Exact symbol or file location**: run \`recall where <symbol-or-path>\` (live mtime/ctime-cached \`file:line\` jump targets).
- **Continuing unfinished work**: read \`.recall/CURRENT_STATE.md\` (historical context from the previous session, not an automatic to-do list).

## Record and maintain durable knowledge
- \`recall remember "<text>" -t "<title>" --type <decision|convention|lesson|bugfix|failed_approach>\`
- \`recall supersede <oldId> <newId> [--reason "..."]\` — replace an outdated decision while preserving lineage.
- \`recall deprecate <id> --reason "..."\` — archive a retired memory with a reason.
- \`recall history <id>\` — inspect supersession, \`extends\`, and \`derivesFrom\` links.
- If a memory conflicts with live source code, trust live code and supersede or deprecate the stale memory.
- Never store secrets or credentials (automatically rejected).

## Utilities
- \`recall init\` — initialize \`.recall/\` in the current repository.
- \`recall review\` — inspect, approve, or archive proposed memories.
- \`recall doctor\` — check config, index, stale file refs, and hooks.
- \`recall cost\` — inspect always-on and on-demand footprint.

## Don't
- Don't crawl directories or cold-read 15+ files when \`PASSPORT.md\` and \`recall where\` already map the codebase.
- Don't manually checkpoint at turn end; lifecycle hooks (\`SessionStart\` / \`Stop\`) handle local sync automatically.`;
