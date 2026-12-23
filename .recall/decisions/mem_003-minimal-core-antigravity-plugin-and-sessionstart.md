---
id: mem_003
title: 'Minimal core, Antigravity plugin, and SessionStart budget handoff (v0.7.0)'
type: decision
created: '2026-12-23'
updated: '2026-12-23'
tags:
  - architecture
  - plugin
  - handoff
status: active
verification: unverified
confidence: 1
validFrom: '2026-12-23'
version: 1
---

# Minimal core, Antigravity plugin, and SessionStart budget handoff (v0.7.0)

PR #1 cut ~54% of the codebase to a minimal local core by intentionally removing dead/unused subsystems (task-state, MD5 embeddings, seed miner, MCP auth, multi-tenant isolation, write/background queues, logger, and benchmark dumps). PR #2 packaged Recall as a free, local-only Antigravity plugin (.antigravity-plugin/plugin.json, hooks.json, rules/AGENTS.md, skills/recall/SKILL.md, scripts/hook.mjs, assets/logo.png) and added a per-section SessionStart budget allocator with 3-turn trail, live uncommitted git files, and pending proposal count. PR #3 fixed E2E handoff bugs (hook.mjs caller cwd inheritance, long activeFileMap trimming, PASSPORT export ranking skipping .d.ts, rule deduplication) and ordered syncLandmarksIncremental before recordCheckpoint to avoid double-parsing edited files.
