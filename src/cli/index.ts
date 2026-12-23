#!/usr/bin/env node
import fs from 'node:fs';
import { Command, InvalidArgumentError } from 'commander';
import { buildSanitizedInjectionContext, runLifecycleHook, syncWorkspace } from '../core/chat-sync.js';
import { costReport } from '../core/cost.js';
import { runDoctor } from '../core/doctor.js';
import { formatHybridHitsCompact } from '../core/hybrid-retrieval.js';
import { initProject } from '../core/init.js';
import { rebuildIndex } from '../core/index-builder.js';
import { loadSearchableMemories } from '../core/memory.js';
import { formatHitsCompact } from '../core/retrieval.js';
import { agentRemember, approve, approveAll, archive, archiveAll, checkpoint, context, contextHybrid, getProposals, log, map, passport, propose, prune, status, undo, whereIs } from '../core/service.js';
import { seed } from '../core/seed.js';
import { getSharedSqliteStore } from '../core/sqlite-store.js';
import { requireInitialized } from '../core/project.js';
import {
  activateTaskState, getActiveTaskState, getTaskState, listTaskEvidence, listTaskStates,
  recordTaskEvidence, renderTaskState, retrieveTaskEvidence, updateTaskState, type TaskEvidenceInput,
} from '../core/task-state.js';
import { formatWhere } from '../core/where.js';
import { MEMORY_TYPES, PROFILE_TIERS, type MemoryType, type ProfileTier } from '../schemas/index.js';
import { RecallError } from '../utils/fs.js';

const cwd = (): string => process.cwd();
const print = (s = ''): void => console.log(s);
const collect = (v: string, prev: string[]): string[] => [...prev, v];
const parseType = (v: string): MemoryType => {
  if (!MEMORY_TYPES.includes(v as MemoryType)) throw new InvalidArgumentError(`Must be one of: ${MEMORY_TYPES.join(', ')}`);
  return v as MemoryType;
};
const parseLimit = (v: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('Must be a positive integer.');
  return n;
};
const parseProfile = (v?: string): ProfileTier | undefined => {
  if (v && !PROFILE_TIERS.includes(v as ProfileTier)) throw new InvalidArgumentError(`--profile must be one of: ${PROFILE_TIERS.join(', ')}`);
  return v as ProfileTier | undefined;
};

const program = new Command('recall')
  .description('Zero-maintenance, local-first project memory for AI coding agents. Plain Markdown, no network.')
  .version('0.6.0');

program.command('init')
  .description('Create .recall/, non-volatile PASSPORT.md, and install managed agent instructions')
  .option('--no-agent', 'do not touch the agent instruction file')
  .option('--all-agents', 'install bridges and lifecycle hooks across agents')
  .option('--profile <tier>', `model context tier (${PROFILE_TIERS.join('|')})`, 'standard')
  .action((o: { agent: boolean; allAgents?: boolean; profile: string }) => {
    const r = initProject(cwd(), { agent: o.agent, allAgents: o.allAgents, profile: parseProfile(o.profile) });
    print(`Project root: ${r.project.root} (${r.project.source})`);
    for (const f of r.created) print(`  created  ${f}`);
    for (const f of r.skipped) print(`  kept     ${f}`);
    print(`Agent instructions: ${r.agent}`);
    if (r.agentsSynced?.length) print(`Multi-model integrations synced: ${r.agentsSynced.join(', ')}`);
  });

program.command('status')
  .description('Show memory counts, index health, agent integration, and Recall Git changes')
  .option('--json', 'output status as JSON')
  .action((o: { json?: boolean }) => {
    const s = status(cwd());
    if (o.json) return print(JSON.stringify(s, null, 2));
    const fmt = (obj: Record<string, number>): string => Object.entries(obj).map(([k, v]) => `${k}=${v}`).join(' ') || 'none';
    print(`Project root: ${s.project.root}\nBy type:   ${fmt(s.byType)}\nBy status: ${fmt(s.byStatus)}\nIndex: ${s.index}\nAgent file ${s.agentFile}: ${s.agent}`);
    if (s.problems) print(`Malformed memory files: ${s.problems} (run \`recall doctor\`)`);
    if (s.tokens) for (const [f, tok] of Object.entries(s.tokens.files)) if (tok > 0) print(`  - ${f.padEnd(18)} ~${tok.toLocaleString()} tokens`);
    if (!s.git.available) print('Git: not installed');
    else if (!s.git.isRepo) print('Git: not a repository');
    else if (!s.git.changes?.length) print('Recall changes (uncommitted): none');
    else for (const c of s.git.changes) print(`  ${c}`);
  });

program.command('remember')
  .description('Save a memory (active immediately in default auto mode; similar titles update in place)')
  .argument('<text>', 'the memory text')
  .option('-t, --title <title>', 'title (defaults to first line)')
  .option('--type <type>', `one of ${MEMORY_TYPES.join('|')}`, parseType, 'fact' as MemoryType)
  .option('--tag <tag>', 'tag (repeatable)', collect, [] as string[])
  .option('--source <ref>', 'source reference (repeatable)', collect, [] as string[])
  .option('--active', 'force active status')
  .option('--approved', 'alias for --active')
  .option('--proposed', 'force proposed status')
  .option('--confidence <num>', 'confidence score 0.0-1.0', parseFloat)
  .option('--evidence <ref>', 'evidence reference (repeatable)', collect, [] as string[])
  .option('--expires <date>', 'expiration date YYYY-MM-DD')
  .action((text: string, o: { title?: string; type: MemoryType; tag: string[]; source: string[]; evidence: string[]; confidence?: number; expires?: string; active?: boolean; approved?: boolean; proposed?: boolean }) => {
    const r = agentRemember(cwd(), {
      title: o.title ?? (text.split('\n')[0] ?? '').slice(0, 80), text, type: o.type, tags: o.tag, sources: o.source,
      evidence: o.evidence, confidence: o.confidence, expiresAt: o.expires,
      status: o.active || o.approved ? 'active' : o.proposed ? 'proposed' : undefined,
    });
    const m = r.memory;
    print(`${r.action === 'updated' ? 'Updated' : 'Saved'} ${m.id} (${m.type}, ${m.status}, ${m.verification}) -> .recall/${m.file}`);
    if (m.status === 'proposed') print(`  Proposed: run \`recall approve ${m.id}\` to make it searchable.`);
    for (const w of r.warnings ?? []) print(`  Warning: ${w}`);
  });

program.command('propose')
  .description('Propose a memory (status: proposed)')
  .argument('<text>')
  .requiredOption('-t, --title <title>')
  .option('--type <type>', `one of ${MEMORY_TYPES.join('|')}`, parseType, 'fact' as MemoryType)
  .option('--tag <tag>', 'tag (repeatable)', collect, [] as string[])
  .action((text: string, o: { title: string; type: MemoryType; tag: string[] }) => {
    const m = propose(cwd(), { title: o.title, text, type: o.type, tags: o.tag, sources: ['proposed'] });
    print(`Proposed ${m.id} -> .recall/${m.file}`);
  });

program.command('approve').description('Activate a proposed memory').argument('<id>').action((id: string) => {
  const m = approve(cwd(), id);
  print(`Approved ${m.id}: ${m.title}`);
});

program.command('archive').description('Archive a memory (kept on disk, excluded from search)').argument('<id>').action((id: string) => {
  const m = archive(cwd(), id);
  print(`Archived ${m.id}: ${m.title}`);
});

program.command('context')
  .description('Retrieve relevant memories (compact, capped at ~400 tokens)')
  .argument('<task>', 'task description')
  .option('-n, --limit <n>', 'max results', parseLimit, 5)
  .option('--format <format>', 'text|json', 'text')
  .option('--verbose', 'show scores and status details')
  .option('--type <type>', `filter by type (${MEMORY_TYPES.join('|')})`, parseType)
  .option('--tag <tag>', 'filter by tag')
  .option('--include-proposed', 'include unapproved proposals')
  .option('--include-archived', 'include archived memories')
  .option('--no-hybrid', 'use keyword search only')
  .action((task: string, o: { limit: number; format: string; verbose?: boolean; type?: MemoryType; tag?: string; includeProposed?: boolean; includeArchived?: boolean; hybrid?: boolean }) => {
    if (o.format !== 'text' && o.format !== 'json') throw new RecallError('--format must be text or json.');
    const opts = { limit: o.limit, type: o.type, tag: o.tag, includeProposed: !!o.includeProposed, includeArchived: !!o.includeArchived, hybrid: o.hybrid };
    if (o.hybrid !== false && !o.verbose && o.format === 'text') return print(formatHybridHitsCompact(contextHybrid(cwd(), task, opts)));
    const hits = context(cwd(), task, opts);
    if (o.format === 'json') {
      return print(JSON.stringify(hits.map((h) => ({ id: h.memory.id, title: h.memory.title, type: h.memory.type, status: h.memory.status, verification: h.memory.verification, file: `.recall/${h.memory.file}`, score: h.score, excerpt: h.excerpt })), null, 2));
    }
    if (!o.verbose) return print(formatHitsCompact(hits));
    if (!hits.length) return print('No matching memories found.');
    for (const h of hits) print(`${h.memory.id} [${h.memory.type}, ${h.memory.status}, score=${h.score}] ${h.memory.title} (.recall/${h.memory.file})\n  ${h.excerpt}`);
  });

program.command('where').description('Locate symbol or file line numbers').argument('<name>').option('-n, --limit <n>', 'max results', parseLimit, 15)
  .action((name: string, o: { limit: number }) => print(formatWhere(whereIs(cwd(), name, o.limit))));

const taskCmd = program.command('task').description('Manage semantic task state for resumable agent work');

taskCmd.command('update <taskId>').description('Create or update a structured task handoff')
  .option('--objective <text>', 'current task objective')
  .option('--completed <item>', 'completed action (repeatable)', collect, [] as string[])
  .option('--pending <item>', 'pending action (repeatable)', collect, [] as string[])
  .option('--clear-pending', 'clear pending actions')
  .option('--constraint <text>', 'constraint (repeatable)', collect, [] as string[])
  .option('--clear-constraints', 'clear constraints')
  .option('--blocker <text>', 'blocker (repeatable)', collect, [] as string[])
  .option('--clear-blockers', 'clear blockers')
  .option('--file <path[:start-end]>', 'relevant file (repeatable)', collect, [] as string[])
  .option('--status <status>', 'active|paused|completed')
  .option('--no-activate', 'do not activate this task')
  .action((taskId: string, o: { objective?: string; completed: string[]; pending: string[]; constraint: string[]; blocker: string[]; file: string[]; clearPending?: boolean; clearConstraints?: boolean; clearBlockers?: boolean; status?: string; activate?: boolean }) => {
    const prev = getTaskState(cwd(), taskId);
    if (o.status && !['active', 'paused', 'completed'].includes(o.status)) throw new RecallError('--status must be active, paused, or completed.');
    const parseFile = (v: string) => {
      const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(v);
      if (!m?.[1]) throw new RecallError(`Invalid file reference: ${v}`);
      return { path: m[1], ...(m[2] ? { startLine: Number(m[2]) } : {}), ...(m[3] ? { endLine: Number(m[3]) } : {}) };
    };
    const state = updateTaskState(cwd(), taskId, {
      ...(o.objective !== undefined ? { objective: o.objective } : {}),
      ...(o.completed.length ? { completed: [...new Set([...(prev?.completed ?? []), ...o.completed])] } : {}),
      ...(o.pending.length ? { pending: [...new Set(o.pending)] } : o.clearPending ? { pending: [] } : {}),
      ...(o.constraint.length ? { constraints: [...new Set(o.constraint)] } : o.clearConstraints ? { constraints: [] } : {}),
      ...(o.blocker.length ? { blockers: [...new Set(o.blocker)] } : o.clearBlockers ? { blockers: [] } : {}),
      ...(o.file.length ? { relevantFiles: [...(prev?.relevantFiles ?? []), ...o.file.map(parseFile)] } : {}),
      ...(o.status ? { status: o.status as 'active' | 'paused' | 'completed' } : {}),
    }, { activate: o.activate });
    print(`Task ${state.taskId} updated (v${state.version}, ${state.status}${o.activate ? ', active' : ''}).\n${renderTaskState(state)}`);
  });

taskCmd.command('show [taskId]').option('--json', 'output JSON').action((taskId: string | undefined, o: { json?: boolean }) => {
  const s = taskId ? getTaskState(cwd(), taskId) : getActiveTaskState(cwd());
  if (!s) return print(taskId ? `Task not found: ${taskId}` : 'No active task.');
  print(o.json ? JSON.stringify(s, null, 2) : `${renderTaskState(s)}\n\nState v${s.version} · ${s.status} · updated ${s.updatedAt}`);
});

taskCmd.command('list').action(() => {
  const active = getActiveTaskState(cwd());
  const states = listTaskStates(cwd());
  if (!states.length) return print('No saved task states.');
  for (const s of states) print(`${s.taskId === active?.taskId ? '* ' : '  '}${s.taskId} [${s.status}, v${s.version}] ${s.objective}`);
});

taskCmd.command('activate <taskId>').action((id: string) => print(`Active task set to ${activateTaskState(cwd(), id).taskId}.`));

taskCmd.command('decision <taskId> <decision>')
  .requiredOption('--why <rationale>', 'rationale')
  .option('--evidence <id>', 'supporting evidence ID (repeatable)', collect, [] as string[])
  .action((taskId: string, decision: string, o: { why: string; evidence: string[] }) => {
    const avail = new Set(listTaskEvidence(cwd(), taskId).map((e) => e.id));
    for (const id of o.evidence) if (!avail.has(id)) throw new RecallError(`Evidence ${id} is not attached to task ${taskId}.`);
    const cur = getTaskState(cwd(), taskId);
    const s = updateTaskState(cwd(), taskId, { decisions: [...(cur?.decisions ?? []), { decision, rationale: o.why, evidenceIds: o.evidence }] });
    print(`Decision recorded in task ${taskId} (v${s.version}).`);
  });

taskCmd.command('evidence <taskId> <label>')
  .option('--kind <kind>', 'tool-output|test-result|note|file', 'note')
  .option('--text <content>', 'captured text')
  .option('--file <path>', 'project-relative source file')
  .option('--lines <range>', 'line range e.g. 12-20')
  .action((taskId: string, label: string, o: { kind: string; text?: string; file?: string; lines?: string }) => {
    if (!['tool-output', 'test-result', 'note', 'file'].includes(o.kind)) throw new RecallError('--kind must be tool-output, test-result, note, or file.');
    let source: TaskEvidenceInput['source'];
    if (o.file) {
      source = { path: o.file };
      if (o.lines) {
        const m = /^(\d+)(?:-(\d+))?$/.exec(o.lines);
        if (!m) throw new RecallError('--lines must be a line number or range.');
        source.startLine = Number(m[1]);
        if (m[2]) source.endLine = Number(m[2]);
      }
    }
    if (!o.text && !source) throw new RecallError('Provide --text or --file.');
    const ev = recordTaskEvidence(cwd(), taskId, { label, kind: o.kind as TaskEvidenceInput['kind'], ...(o.text ? { content: o.text } : {}), ...(source ? { source } : {}) });
    print(`Evidence recorded: ${ev.id} [${ev.kind}] ${ev.label}`);
  });

program.command('evidence <taskId> [query]')
  .option('-n, --limit <n>', 'max items', parseLimit, 5)
  .option('--tokens <n>', 'approx token budget', parseLimit, 800)
  .action((taskId: string, query: string | undefined, o: { limit: number; tokens: number }) => {
    const hits = retrieveTaskEvidence(cwd(), taskId, { query, limit: o.limit, maxTokens: o.tokens });
    if (!hits.length) return print('No matching task evidence found.');
    for (const h of hits) {
      print(`## Untrusted evidence: ${h.evidence.label} (${h.evidence.id})${h.stale ? ' [STALE SNAPSHOT]' : ''}`);
      if (h.evidence.source) print(`Source: ${h.evidence.source.path}${h.evidence.source.startLine ? `:${h.evidence.source.startLine}${h.evidence.source.endLine ? `-${h.evidence.source.endLine}` : ''}` : ''}`);
      print(`${h.content}\n`);
    }
  });

program.command('cost').option('--json', 'output JSON').action((o: { json?: boolean }) => {
  const r = costReport(cwd());
  if (o.json) return print(JSON.stringify(r, null, 2));
  const row = (l: { source: string; tokens: number; note?: string }) => print(`  ${l.source.padEnd(40)} ~${String(l.tokens).padStart(5)} tok${l.note ? `  (${l.note})` : ''}`);
  print('Always-on:'); r.alwaysOn.forEach(row); print(`  ${'TOTAL'.padEnd(40)} ~${String(r.alwaysOnTotal).padStart(5)} tok\n\nOn-demand:`); r.onDemand.forEach(row);
  if (r.contextMetrics) print(`\nLast context: ~${r.contextMetrics.estimatedTokens}/${r.contextMetrics.budgetTokens} tok, ${r.contextMetrics.evidenceRetrieved} evidence, ${r.contextMetrics.memoryRetrieved} memory.`);
  if (r.warnings.length) { print('\nWarnings:'); r.warnings.forEach((w) => print(`  ! ${w}`)); process.exitCode = 1; }
});

program.command('seed')
  .option('--from <source>', 'git|docs|all', 'all')
  .option('-n, --limit <n>', 'max items', parseLimit, 5)
  .option('--dry-run', 'preview without saving')
  .action((o: { from: string; limit: number; dryRun?: boolean }) => {
    if (!['git', 'docs', 'all'].includes(o.from)) throw new RecallError('--from must be git, docs, or all.');
    const res = seed(cwd(), { from: o.from as 'git' | 'docs' | 'all', limit: o.limit, dryRun: o.dryRun });
    if (!res.proposed.length) return print(`No candidates found from ${o.from}.`);
    print(`${res.dryRun ? '[Dry Run] ' : ''}Found ${res.proposed.length} candidate(s):`);
    for (const p of res.proposed) print(`  - ${p.id ? `${p.id}: ` : ''}[${p.type}] ${p.title} (${p.source})`);
  });

program.command('review')
  .option('--approve-all', 'approve all proposed memories')
  .option('--archive-all', 'archive all proposed memories')
  .action((o: { approveAll?: boolean; archiveAll?: boolean }) => {
    if (o.approveAll || o.archiveAll) {
      const items = o.approveAll ? approveAll(cwd()) : archiveAll(cwd());
      return print(`${o.approveAll ? 'Approved' : 'Archived'} ${items.length} memory item(s).`);
    }
    const proposals = getProposals(cwd());
    if (!proposals.length) return print('No pending proposed memories.');
    for (const m of proposals) print(`  ${m.id} [${m.type}] ${m.title} (.recall/${m.file})`);
  });

program.command('rebuild').action(() => {
  const p = requireInitialized(cwd());
  const l = rebuildIndex(p.recallDir);
  try { getSharedSqliteStore(p.recallDir).ensureSynced(loadSearchableMemories(p.recallDir)); } catch { /* node:sqlite unavailable */ }
  const pass = passport(cwd(), { force: true });
  print(`Index & Passport rebuilt: ${l.memories.length} memories, ${l.plainDocs.length} rule docs (~${pass.tokensEstimate} tok).`);
  for (const pr of l.problems) print(`  skipped: ${pr.file} - ${pr.error}`);
});

program.command('undo').option('--dry-run', 'preview without deleting').option('-f, --force', 'delete untracked files').action((o: { dryRun?: boolean; force?: boolean }) => {
  if (!o.dryRun && !o.force) {
    const preview = undo(cwd(), { dryRun: true });
    if (preview.cleaned?.length) throw new RecallError(`undo would delete ${preview.cleaned.length} untracked file(s).`, 'Pass --force or --dry-run.');
  }
  const res = undo(cwd(), { dryRun: o.dryRun });
  if (!res.ok) throw new RecallError(res.message);
  print(res.message);
});

program.command('doctor').action(() => {
  const checks = runDoctor(cwd());
  for (const c of checks) {
    print(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
    if (!c.ok && c.fix) print(`       fix: ${c.fix}`);
  }
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
});

program.command('log').option('-n, --limit <n>', 'max entries', parseLimit, 10).action((o: { limit: number }) => {
  const r = log(cwd(), o.limit);
  if (r.source === 'git') {
    for (const c of r.committed) print(`  ${c.hash}  ${c.date}  ${c.subject}`);
    for (const u of r.uncommitted) print(`  ${u}`);
  } else for (const l of r.changelog) print(`  ${l}`);
});

program.command('map').option('--profile <tier>').action((o: { profile?: string }) => print(`Project map generated: ${map(cwd(), parseProfile(o.profile))}`));

program.command('passport').option('--profile <tier>').option('-f, --force').option('--print').action((o: { profile?: string; force?: boolean; print?: boolean }) => {
  const res = passport(cwd(), { profile: parseProfile(o.profile), force: o.force });
  if (o.print) return print(fs.readFileSync(res.file, 'utf8'));
  print(`Passport ${res.updated ? 'updated' : 'up to date'}: ${res.file} (~${res.tokensEstimate} tokens)`);
});

program.command('sync').option('-f, --force').option('--transcript <path>').option('--note <text>').option('--model <name>').option('--all-agents')
  .action((o: { force?: boolean; transcript?: string; note?: string; model?: string; allAgents?: boolean }) => {
    requireInitialized(cwd());
    const rep = syncWorkspace(cwd(), { force: o.force, transcriptPath: o.transcript, note: o.note, model: o.model, allAgents: o.allAgents });
    print(`Synced ${rep.root} (passport=${rep.passportUpdated}, map=${rep.mapUpdated}, index=${rep.indexRebuilt}, sqlite=${rep.sqliteSynced}, checkpoint=${rep.chatCheckpointRecorded})`);
    for (const ins of rep.insightsSaved) print(`  Learned [${ins.type}]: ${ins.id} "${ins.title}" (${ins.action})`);
  });

program.command('hook').option('--inject [query]').option('--tokens <n>', 'token budget', parseLimit).action(async (o: { inject?: boolean | string; tokens?: number }) => {
  if (o.inject !== undefined) {
    const out = buildSanitizedInjectionContext(cwd(), { query: typeof o.inject === 'string' ? o.inject : undefined, maxTokens: o.tokens });
    if (out) print(out);
    return;
  }
  print(await runLifecycleHook(cwd()));
});

program.command('checkpoint').alias('session').argument('[summary]').option('-n, --next <steps>').option('--clear').option('--auto').option('--hook').option('--model <name>').option('--retention <days>')
  .action(async (summary: string | undefined, o: { next?: string; clear?: boolean; auto?: boolean; hook?: boolean; model?: string; retention?: string }) => {
    if (o.hook) return print(await runLifecycleHook(cwd()));
    const res = checkpoint(cwd(), summary, { nextSteps: o.next, clear: o.clear, auto: o.auto, model: o.model, retentionDays: o.retention ? parseInt(o.retention, 10) : undefined });
    print(res.skipped ? 'No changes since the last checkpoint; nothing recorded.' : `Checkpoint recorded [${res.timestamp}]: ${res.summary}`);
  });

program.command('prune').option('-d, --days <days>', 'retention days', '14').option('-m, --max <count>', 'max entries', '50')
  .action((o: { days: string; max: string }) => {
    const res = prune(cwd(), { retentionDays: parseInt(o.days, 10), maxEntries: parseInt(o.max, 10) });
    print(`Pruned ${res.removedCount} old entries; ${res.remainingCount} remaining.`);
  });

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof RecallError) {
    console.error(`recall: ${err.message}`);
    if (err.hint) console.error(`hint: ${err.hint}`);
  } else {
    console.error(`recall: unexpected error: ${(err as Error).message}`);
  }
  process.exitCode = 1;
}
