import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  activateTaskState,
  buildSanitizedInjectionContext,
  closeSharedSqliteStore,
  costReport,
  getActiveTaskState,
  getTaskState,
  initProject,
  listTaskEvidence,
  listTaskStates,
  processLifecycleHookInput,
  recordTaskEvidence,
  renderTaskState,
  retrieveTaskEvidence,
  syncWorkspace,
  updateTaskState,
  validateTaskHandoff,
} from '../dist/index.js';

function withProject(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-task-state-'));
  try {
    initProject(dir);
    return fn(dir);
  } finally {
    closeSharedSqliteStore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('semantic task state is versioned, resumable, and update retries are idempotent', () => {
  withProject((dir) => {
    const first = updateTaskState(dir, 'invoice-refactor', {
      objective: 'Move invoice totals into the domain service.',
      completed: ['Located the existing calculation.'],
      pending: ['Add regression coverage.'],
      decisions: [{ decision: 'Keep rounding in cents.', rationale: 'Avoid float drift.' }],
      constraints: ['Do not change the public response shape.'],
      blockers: ['Waiting on a fixture from the API team.'],
      relevantFiles: [],
    }, { operationId: 'turn-1', activate: true });

    assert.equal(first.version, 1);
    assert.equal(getTaskState(dir, 'invoice-refactor').objective, 'Move invoice totals into the domain service.');
    assert.equal(getActiveTaskState(dir).taskId, 'invoice-refactor');
    assert.equal(listTaskStates(dir).length, 1);

    const duplicate = updateTaskState(dir, 'invoice-refactor', { objective: 'must not replace state' }, { operationId: 'turn-1' });
    assert.equal(duplicate.version, 1);
    assert.equal(duplicate.objective, first.objective);
    assert.throws(() => updateTaskState(dir, 'invoice-refactor', { pending: [] }, { expectedVersion: 0 }), /version conflict/i);

    const resumed = updateTaskState(dir, 'invoice-refactor', { pending: ['Add regression coverage.', 'Run the focused tests.'] }, { expectedVersion: 1 });
    assert.equal(resumed.version, 2);
    assert.match(renderTaskState(resumed), /Pending: Add regression coverage\.; Run the focused tests\./);

    activateTaskState(dir, 'invoice-refactor');
    assert.equal(getActiveTaskState(dir).version, 2);
  });
});

test('task evidence preserves sanitized outputs and retrieves source ranges on demand with staleness checks', () => {
  withProject((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'totals.ts'), 'export function total() {\n  return 42;\n}\n');
    updateTaskState(dir, 'invoice-tests', { objective: 'Verify invoice total calculation.' });

    const outputEvidence = recordTaskEvidence(dir, 'invoice-tests', {
      label: 'Focused test output',
      kind: 'test-result',
      content: 'Tests passed. API token: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcd',
      operationId: 'test-run-1',
    });
    assert.doesNotMatch(outputEvidence.content, /sk-proj-/);
    assert.equal(recordTaskEvidence(dir, 'invoice-tests', {
      label: 'duplicate output',
      kind: 'test-result',
      content: 'duplicate',
      operationId: 'test-run-1',
    }).id, outputEvidence.id);

    const fileEvidence = recordTaskEvidence(dir, 'invoice-tests', {
      label: 'Current total implementation',
      kind: 'file',
      source: { path: 'src/totals.ts', startLine: 1, endLine: 2 },
    });
    const retrieved = retrieveTaskEvidence(dir, 'invoice-tests', { query: 'total implementation', maxTokens: 200 });
    assert.ok(retrieved.some((entry) => entry.evidence.id === fileEvidence.id && entry.content.includes('return 42;') && !entry.stale));
    const retrievedOutput = retrieveTaskEvidence(dir, 'invoice-tests', { query: 'focused test output' });
    assert.match(retrievedOutput[0].content, /Tests passed/);
    assert.doesNotMatch(retrievedOutput[0].content, /sk-proj-/);

    const sourceFile = path.join(dir, 'src', 'totals.ts');
    const originalStat = fs.statSync(sourceFile);
    fs.writeFileSync(sourceFile, 'export function total() {\n  return 43;\n}\n');
    fs.utimesSync(sourceFile, originalStat.atime, originalStat.mtime);
    const stale = retrieveTaskEvidence(dir, 'invoice-tests', { query: 'total implementation' });
    assert.equal(stale[0].stale, true);
    assert.match(stale[0].content, /return 42;/, 'preserved snapshot remains available when its source changes');
  });
});

test('task state rejects unsafe identifiers and paths outside the project', () => {
  withProject((dir) => {
    assert.throws(() => updateTaskState(dir, '../escape', { objective: 'bad' }), /Task ID/);
    assert.throws(() => updateTaskState(dir, 'safe-id', { relevantFiles: [{ path: '../outside.ts' }] }), /Invalid task evidence path/);
  });
});

test('lifecycle sync captures a resumable task and injects evidence only when queried', () => {
  withProject((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'totals.ts'), 'export function total() { return 42; }\n');
    const turn = {
      conversationId: 'semantic-handoff-test',
      userPrompt: 'Refactor invoice total calculation in src/totals.ts and verify tests.',
      assistantReply: 'Updated src/totals.ts. Focused test output: all assertions passed.',
    };
    syncWorkspace(dir, turn);

    const states = listTaskStates(dir);
    assert.equal(states.length, 1);
    const state = states[0];
    assert.match(state.objective, /Refactor invoice total calculation/);
    assert.ok(state.relevantFiles.some((file) => file.path === 'src/totals.ts'));
    assert.equal(listTaskEvidence(dir, state.taskId).length, 2);

    const injected = buildSanitizedInjectionContext(dir, { taskId: state.taskId, query: 'focused test output' });
    assert.match(injected, /## Active Task:/);
    assert.match(injected, /## Retrieved Task Evidence/);
    assert.match(injected, /all assertions passed/);

    const sessionStart = JSON.parse(processLifecycleHookInput(JSON.stringify({
      hook_event_name: 'SessionStart',
      session_id: turn.conversationId,
      cwd: dir,
      prompt: 'focused test output',
    }), dir));
    assert.match(JSON.stringify(sessionStart), /all assertions passed/);
    const restartedSession = JSON.parse(processLifecycleHookInput(JSON.stringify({
      hook_event_name: 'SessionStart',
      session_id: 'resumed-in-new-session',
      cwd: dir,
      prompt: 'Continue the invoice total work.',
    }), dir));
    assert.match(JSON.stringify(restartedSession), /Refactor invoice total calculation/);

    updateTaskState(dir, state.taskId, { pending: ['Review the API response shape.'] });
    const refreshed = buildSanitizedInjectionContext(dir, { taskId: state.taskId, query: 'focused test output' });
    assert.match(refreshed, /Review the API response shape/);

    syncWorkspace(dir, turn);
    assert.equal(listTaskEvidence(dir, state.taskId).length, 2, 'replayed lifecycle input must not duplicate evidence');

    const configPath = path.join(dir, '.recall', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.injectionBudgetTokens = 30;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const capped = buildSanitizedInjectionContext(dir, { taskId: state.taskId, query: 'focused test output' });
    assert.ok(capped.length <= 120, `configured injection budget should cap output, got ${capped.length} chars`);
    const metrics = costReport(dir).contextMetrics;
    assert.equal(metrics.budgetTokens, 30);
    assert.equal(metrics.estimatedTokens, Math.ceil(capped.length / 4));
    assert.equal(metrics.evidenceRetrieved, capped.includes('## Retrieved Task Evidence') ? 1 : 0);
  });
});

test('task and evidence CLI commands support an agent-managed handoff', () => {
  withProject((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'totals.ts'), 'export const total = 42;\n');
    const cli = path.resolve('dist/cli/index.js');
    execFileSync(process.execPath, [cli, 'task', 'update', 'cli-task', '--objective', 'Finish invoice totals', '--pending', 'Add a regression test'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(getActiveTaskState(dir).taskId, 'cli-task');

    const recorded = execFileSync(process.execPath, [cli, 'task', 'evidence', 'cli-task', 'Focused test run', '--kind', 'test-result', '--text', 'All invoice total assertions passed.'], {
      cwd: dir,
      encoding: 'utf8',
    });
    const evidenceId = /ev_[a-f0-9-]{36}/.exec(recorded)?.[0];
    assert.ok(evidenceId);
    execFileSync(process.execPath, [cli, 'task', 'evidence', 'cli-task', 'Source line', '--kind', 'file', '--file', 'src/totals.ts', '--lines', '1'], {
      cwd: dir,
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [cli, 'task', 'decision', 'cli-task', 'Keep rounding in cents', '--why', 'Avoid floating-point drift.', '--evidence', evidenceId], {
      cwd: dir,
      encoding: 'utf8',
    });
    const retrieved = execFileSync(process.execPath, [cli, 'evidence', 'cli-task', 'invoice assertions'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.match(retrieved, /All invoice total assertions passed/);
    assert.equal(getTaskState(dir, 'cli-task').decisions[0].evidenceIds[0], evidenceId);

    execFileSync(process.execPath, [cli, 'task', 'update', 'cli-task', '--clear-pending'], { cwd: dir, encoding: 'utf8' });
    assert.deepEqual(getTaskState(dir, 'cli-task').pending, []);
    execFileSync(process.execPath, [cli, 'task', 'update', 'background-task', '--objective', 'Background investigation', '--no-activate'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(getActiveTaskState(dir).taskId, 'cli-task');
    assert.equal(listTaskStates(dir).length, 2);
  });
});

test('automatic Stop extraction populates decisions/constraints/blockers/pending, skips idle Q&A writes, and validates handoffs', () => {
  withProject((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'billing.ts'), 'export function roundCents(n: number) { return Math.round(n); }\n');

    // 1. Pure idle Q&A turn (no files, no semantic signals) must NOT create task state or evidence files
    syncWorkspace(dir, {
      conversationId: 'idle-qa-conv',
      userPrompt: 'Thanks, that makes sense!',
      assistantReply: 'Happy to help!',
    });
    assert.equal(listTaskStates(dir).length, 0, 'Idle Q&A turns must not write task state files');

    // 2. Real task turn automatically extracts decisions (linked to evidence), constraints, blockers, pending, and test output
    syncWorkspace(dir, {
      conversationId: 'auto-extract-conv',
      userPrompt: 'Fix rounding bugs in src/billing.ts.\nConstraint: Do not change the public JSON schema.',
      assistantReply: [
        'Decision: Keep all invoice arithmetic in integer cents because floating-point math causes drift.',
        'Blocker: Waiting on staging tax fixture from payments team.',
        'Next: Add currency conversion regression tests.',
        'Focused test run: 12 tests passed, 0 failed.',
      ].join('\n'),
    });

    const states = listTaskStates(dir);
    assert.equal(states.length, 1);
    const st = states[0];
    assert.ok(st.decisions.some((d) => /integer cents/i.test(d.decision) && /floating-point/i.test(d.rationale) && d.evidenceIds.length > 0));
    assert.ok(st.constraints.some((c) => /public JSON schema/i.test(c)));
    assert.ok(st.blockers.some((b) => /staging tax fixture/i.test(b)));
    assert.ok(st.pending.some((p) => /currency conversion regression/i.test(p)));

    // Auto-classified test-result evidence is retrievable with stem-aware matching ("passing" -> "passed")
    const evList = listTaskEvidence(dir, st.taskId);
    assert.ok(evList.some((e) => e.kind === 'test-result'));
    const stemHits = retrieveTaskEvidence(dir, st.taskId, { query: 'passing tests rounding' });
    assert.ok(stemHits.length > 0 && stemHits[0].evidence.kind === 'test-result');

    // 3. Static-first prefix ordering: PASSPORT + unsynced active rules appear BEFORE volatile Active Task
    fs.writeFileSync(
      path.join(dir, '.recall', 'MEMORY.md'),
      '# Project Memory\n\n- Never ship breaking API changes without a deprecation window.\n',
    );
    const injected = buildSanitizedInjectionContext(dir, { taskId: st.taskId });
    const rulesIdx = injected.indexOf('## Active Project Rules & Memories');
    const taskIdx = injected.indexOf('## Active Task:');
    assert.ok(rulesIdx !== -1 && taskIdx !== -1 && rulesIdx < taskIdx, 'Static rules must precede volatile Active Task for prompt caching');

    // 4. Handoff validation detects valid state, then flags stale snapshot & missing file
    const fileEv = recordTaskEvidence(dir, st.taskId, {
      label: 'Billing helper',
      kind: 'file',
      source: { path: 'src/billing.ts', startLine: 1, endLine: 1 },
    });
    assert.equal(validateTaskHandoff(dir, st.taskId).valid, true);
    fs.writeFileSync(path.join(dir, 'src', 'billing.ts'), 'export function roundCents(n: number) { return Math.floor(n); }\n');
    const staleVal = validateTaskHandoff(dir, st.taskId);
    assert.equal(staleVal.valid, false);
    assert.ok(staleVal.staleEvidenceIds.includes(fileEv.id));
  });
});
