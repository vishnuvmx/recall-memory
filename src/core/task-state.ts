import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { requireInitialized } from './project.js';
import { stemCandidates, tokenize } from './retrieval.js';
import { redactSecrets } from '../security/secrets.js';
import { RecallError, atomicWrite, resolveInside } from '../utils/fs.js';

const MAX_FIELD_CHARS = 4000;
const MAX_EVIDENCE_CHARS = 100_000;
const MAX_LIST_ITEMS = 100;
const MAX_EVIDENCE_ITEMS = 40;

export interface TaskDecision {
  decision: string;
  rationale: string;
  evidenceIds: string[];
}

export interface TaskFileReference {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface TaskState {
  taskId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  objective: string;
  completed: string[];
  pending: string[];
  decisions: TaskDecision[];
  constraints: string[];
  blockers: string[];
  relevantFiles: TaskFileReference[];
  evidenceIds: string[];
  status: 'active' | 'completed' | 'paused';
  /** Recent operation IDs make state updates and evidence writes idempotent. */
  appliedOperations: string[];
  evidenceOperations: Record<string, string>;
}

export interface TaskStatePatch {
  objective?: string;
  completed?: string[];
  pending?: string[];
  decisions?: Array<{ decision: string; rationale: string; evidenceIds?: string[] }>;
  constraints?: string[];
  blockers?: string[];
  relevantFiles?: TaskFileReference[];
  status?: TaskState['status'];
}

export interface TaskEvidenceInput {
  label: string;
  kind: 'tool-output' | 'test-result' | 'note' | 'file';
  content?: string;
  source?: TaskFileReference;
  operationId?: string;
}

export interface TaskEvidence {
  id: string;
  taskId: string;
  label: string;
  kind: TaskEvidenceInput['kind'];
  capturedAt: string;
  content?: string;
  source?: TaskFileReference & { fingerprint: string };
  contentHash: string;
  operationId?: string;
}

export interface RetrievedTaskEvidence {
  evidence: TaskEvidence;
  content: string;
  stale: boolean;
}

export interface TaskUpdateOptions {
  expectedVersion?: number;
  operationId?: string;
  activate?: boolean;
}

function validateTaskId(taskId: string): string {
  const clean = taskId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(clean) || clean === '.' || clean === '..') {
    throw new RecallError('Task ID must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (max 80 characters).');
  }
  return clean;
}

function ensureTaskDirectory(recallDir: string, taskId: string): string {
  const tasksRoot = resolveInside(recallDir, 'sessions', 'tasks');
  fs.mkdirSync(tasksRoot, { recursive: true });
  const directory = resolveInside(recallDir, 'sessions', 'tasks', validateTaskId(taskId));
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function statePath(recallDir: string, taskId: string): string {
  return resolveInside(recallDir, 'sessions', 'tasks', validateTaskId(taskId), 'state.json');
}

function activeTaskPath(recallDir: string): string {
  return resolveInside(recallDir, 'sessions', 'active-task.json');
}

function evidencePath(recallDir: string, taskId: string, evidenceId: string): string {
  if (!/^ev_[a-f0-9-]{36}$/.test(evidenceId)) throw new RecallError('Invalid evidence ID.');
  return resolveInside(recallDir, 'sessions', 'tasks', validateTaskId(taskId), 'evidence', `${evidenceId}.json`);
}

function cleanText(value: string, field: string): string {
  const clean = value.trim();
  if (!clean) return '';
  if (clean.length > MAX_FIELD_CHARS) throw new RecallError(`${field} exceeds ${MAX_FIELD_CHARS} characters.`);
  return redactSecrets(clean).redacted;
}

function cleanStringList(values: string[], field: string): string[] {
  if (values.length > MAX_LIST_ITEMS) throw new RecallError(`${field} cannot contain more than ${MAX_LIST_ITEMS} items.`);
  return [...new Set(values.map((value) => cleanText(value, field)).filter(Boolean))];
}

function cleanFileReference(root: string, ref: TaskFileReference): TaskFileReference {
  const rel = ref.path.replace(/\\/g, '/').trim();
  if (!rel || path.isAbsolute(rel) || rel.split('/').some((part) => part === '..')) {
    throw new RecallError(`Invalid task evidence path: ${ref.path}`);
  }
  const absolute = resolveInside(root, rel);
  const stat = fs.statSync(absolute);
  if (!stat.isFile()) throw new RecallError(`Task evidence path is not a file: ${rel}`);
  if (ref.startLine !== undefined && (!Number.isInteger(ref.startLine) || ref.startLine < 1)) {
    throw new RecallError('Evidence startLine must be a positive integer.');
  }
  if (ref.endLine !== undefined && (!Number.isInteger(ref.endLine) || ref.endLine < (ref.startLine ?? 1))) {
    throw new RecallError('Evidence endLine must be an integer greater than or equal to startLine.');
  }
  return {
    path: rel,
    ...(ref.startLine !== undefined ? { startLine: ref.startLine } : {}),
    ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {}),
  };
}

function createEmptyState(taskId: string, timestamp: string): TaskState {
  return {
    taskId,
    version: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    objective: '',
    completed: [],
    pending: [],
    decisions: [],
    constraints: [],
    blockers: [],
    relevantFiles: [],
    evidenceIds: [],
    status: 'active',
    appliedOperations: [],
    evidenceOperations: {},
  };
}

function readStateFile(file: string): TaskState | null {
  if (!fs.existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new RecallError(`Task state is not valid JSON: ${file}`);
  }
  const state = parsed as Partial<TaskState> | null;
  if (
    !state || typeof state.taskId !== 'string' || !Number.isInteger(state.version) ||
    !Array.isArray(state.completed) || !Array.isArray(state.pending) || !Array.isArray(state.decisions) ||
    !Array.isArray(state.evidenceIds)
  ) {
    throw new RecallError(`Task state has an invalid structure: ${file}`);
  }
  state.appliedOperations = Array.isArray(state.appliedOperations) ? state.appliedOperations : [];
  state.evidenceOperations = state.evidenceOperations && typeof state.evidenceOperations === 'object' ? state.evidenceOperations : {};
  return state as TaskState;
}

function loadTaskState(recallDir: string, taskId: string): TaskState | null {
  return readStateFile(statePath(recallDir, taskId));
}

function writeTaskState(recallDir: string, state: TaskState): void {
  ensureTaskDirectory(recallDir, state.taskId);
  atomicWrite(statePath(recallDir, state.taskId), `${JSON.stringify(state, null, 2)}\n`);
}

export function getTaskState(start: string, taskId: string): TaskState | null {
  const p = requireInitialized(start);
  return loadTaskState(p.recallDir, taskId);
}

export function listTaskStates(start: string): TaskState[] {
  const p = requireInitialized(start);
  const dir = resolveInside(p.recallDir, 'sessions', 'tasks');
  if (!fs.existsSync(dir)) return [];
  const states: TaskState[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const state = loadTaskState(p.recallDir, entry.name);
    if (state) states.push(state);
  }
  return states.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getActiveTaskState(start: string): TaskState | null {
  const p = requireInitialized(start);
  try {
    const active = JSON.parse(fs.readFileSync(activeTaskPath(p.recallDir), 'utf8')) as { taskId?: unknown };
    return typeof active.taskId === 'string' ? loadTaskState(p.recallDir, active.taskId) : null;
  } catch {
    return null;
  }
}

export function taskStateCacheFingerprintFromDir(recallDir: string, taskId?: string): string {
  let selectedId = taskId;
  if (!selectedId) {
    const activeFile = activeTaskPath(recallDir);
    if (!fs.existsSync(activeFile)) return 'no-task-state';
    try {
      const pointer = JSON.parse(fs.readFileSync(activeFile, 'utf8')) as { taskId?: unknown };
      if (typeof pointer.taskId === 'string') selectedId = pointer.taskId;
    } catch {
      return 'no-task-state';
    }
  }
  if (!selectedId) return 'no-task-state';
  const file = statePath(recallDir, selectedId);
  if (!fs.existsSync(file)) return `${selectedId}:missing`;
  try {
    const stat = fs.statSync(file);
    return `${selectedId}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${selectedId}:missing`;
  }
}

export function taskStateCacheFingerprint(start: string, taskId?: string): string {
  const p = requireInitialized(start);
  return taskStateCacheFingerprintFromDir(p.recallDir, taskId);
}

export function activateTaskState(start: string, taskId: string): TaskState {
  const p = requireInitialized(start);
  const cleanId = validateTaskId(taskId);
  const state = loadTaskState(p.recallDir, cleanId);
  if (!state) throw new RecallError(`Task not found: ${cleanId}`);
  atomicWrite(activeTaskPath(p.recallDir), `${JSON.stringify({ taskId: cleanId, updatedAt: new Date().toISOString() }, null, 2)}\n`);
  return state;
}

export function updateTaskState(
  start: string,
  taskId: string,
  patch: TaskStatePatch,
  opts: TaskUpdateOptions = {},
): TaskState {
  const p = requireInitialized(start);
  const cleanId = validateTaskId(taskId);
  const file = statePath(p.recallDir, cleanId);
  const current = readStateFile(file);
  if (opts.expectedVersion !== undefined && (current?.version ?? 0) !== opts.expectedVersion) {
    throw new RecallError(`Task state version conflict for ${cleanId}: expected ${opts.expectedVersion}, found ${current?.version ?? 0}.`);
  }
  if (opts.operationId && current?.appliedOperations.includes(opts.operationId)) {
    if (opts.activate) {
      atomicWrite(activeTaskPath(p.recallDir), `${JSON.stringify({ taskId: cleanId, updatedAt: new Date().toISOString() }, null, 2)}\n`);
    }
    return current;
  }

  const now = new Date().toISOString();
  const next = current ?? createEmptyState(cleanId, now);
  if (patch.objective !== undefined) next.objective = cleanText(patch.objective, 'Objective');
  if (patch.completed !== undefined) next.completed = cleanStringList(patch.completed, 'Completed actions');
  if (patch.pending !== undefined) next.pending = cleanStringList(patch.pending, 'Pending actions');
  if (patch.constraints !== undefined) next.constraints = cleanStringList(patch.constraints, 'Constraints');
  if (patch.blockers !== undefined) next.blockers = cleanStringList(patch.blockers, 'Blockers');
  if (patch.status !== undefined) {
    if (!['active', 'paused', 'completed'].includes(patch.status)) throw new RecallError('Task status must be active, paused, or completed.');
    next.status = patch.status;
  }
  if (patch.relevantFiles !== undefined) {
    next.relevantFiles = patch.relevantFiles.map((ref) => cleanFileReference(p.root, ref));
  }
  if (patch.decisions !== undefined) {
    if (patch.decisions.length > MAX_LIST_ITEMS) throw new RecallError(`Decisions cannot contain more than ${MAX_LIST_ITEMS} items.`);
    next.decisions = patch.decisions.map((item) => ({
      decision: cleanText(item.decision, 'Decision'),
      rationale: cleanText(item.rationale, 'Decision rationale'),
      evidenceIds: [...new Set(item.evidenceIds ?? [])],
    }));
  }
  next.version += 1;
  next.updatedAt = now;
  if (opts.operationId) {
    next.appliedOperations = [...next.appliedOperations, opts.operationId].slice(-100);
  }
  writeTaskState(p.recallDir, next);
  if (opts.activate) {
    atomicWrite(activeTaskPath(p.recallDir), `${JSON.stringify({ taskId: cleanId, updatedAt: now }, null, 2)}\n`);
  }
  return next;
}

function captureFileEvidence(root: string, ref: TaskFileReference): { reference: TaskFileReference & { fingerprint: string }; content: string } {
  const clean = cleanFileReference(root, ref);
  const absolute = resolveInside(root, clean.path);
  const raw = fs.readFileSync(absolute, 'utf8');
  const lines = raw.split(/\r?\n/);
  const start = clean.startLine ?? 1;
  const end = clean.endLine ?? lines.length;
  if (start > lines.length || end > lines.length) {
    throw new RecallError(`Evidence line range exceeds ${clean.path} (${lines.length} lines).`);
  }
  return {
    reference: { ...clean, fingerprint: crypto.createHash('sha256').update(raw).digest('hex') },
    content: lines.slice(start - 1, end).join('\n'),
  };
}

function pruneExcessNoteEvidence(recallDir: string, state: TaskState): void {
  if (state.evidenceIds.length <= MAX_EVIDENCE_ITEMS) return;
  const linked = new Set(state.decisions.flatMap((d) => d.evidenceIds));
  const kept: string[] = [];
  let toRemove = state.evidenceIds.length - MAX_EVIDENCE_ITEMS;
  for (const id of state.evidenceIds) {
    if (toRemove > 0 && !linked.has(id)) {
      const file = evidencePath(recallDir, state.taskId, id);
      let isNote = true;
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TaskEvidence>;
        isNote = parsed.kind === 'note';
      } catch {
        isNote = true;
      }
      if (isNote) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // ignore cleanup failure
        }
        toRemove--;
        continue;
      }
    }
    kept.push(id);
  }
  state.evidenceIds = kept;
}

export interface ExtractedTaskSemantics {
  completed: string[];
  pending: string[];
  decisions: Array<{ decision: string; rationale: string }>;
  constraints: string[];
  blockers: string[];
  hasSignal: boolean;
}

/**
 * Deterministically extracts structured task semantics (decisions, constraints, blockers,
 * pending actions, completed items) from a normal chat turn without requiring manual CLI calls.
 */
export function extractTaskSemantics(userPrompt: string, assistantReply: string): ExtractedTaskSemantics {
  const completed: string[] = [];
  const pending: string[] = [];
  const decisions: Array<{ decision: string; rationale: string }> = [];
  const constraints: string[] = [];
  const blockers: string[] = [];

  const combined = `${userPrompt}\n${assistantReply}`;
  const lines = combined
    .split(/\r?\n|(?<=[.!?])\s+(?=(?:\*\*)?(?:decision|decided|chose|architecture decision|constraint|requirement|rule|blocker|blocked|waiting on|pending|next|next step|todo|remaining|follow[- ]?up|completed|done)(?:\*\*)?:)/i)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.length >= 12 && l.length <= 360);

  for (const line of lines) {
    const decExplicit = /^(?:\*\*)?(?:decision|decided|chose|architecture decision)(?:\*\*)?:\s*(.+)$/i.exec(line);
    if (decExplicit?.[1]) {
      const body = decExplicit[1].trim();
      const split = /^(.+?)\s+(?:because|since|so that|to avoid|—|--)\s+(.+)$/i.exec(body);
      decisions.push({
        decision: (split?.[1] ?? body).slice(0, 220),
        rationale: (split?.[2] ?? 'Captured from conversation context.').slice(0, 260),
      });
      continue;
    }

    const decInline = /^(?:we\s+)?(?:decided to|chose to|will use|keeping|keep)\s+(.+?)\s+(?:because|since|to avoid|instead of)\s+(.+)$/i.exec(line);
    if (decInline?.[1] && decInline[2]) {
      decisions.push({
        decision: decInline[1].trim().slice(0, 220),
        rationale: decInline[2].trim().slice(0, 260),
      });
      continue;
    }

    const constraintMatch = /^(?:\*\*)?(?:constraint|requirement|rule|must not|do not|never)(?:\*\*)?:\s*(.+)$/i.exec(line)
      ?? /^((?:must not|do not|never|cannot|keep .* backward[- ]compatible)\b.+)$/i.exec(line);
    if (constraintMatch?.[1]) {
      constraints.push(constraintMatch[1].trim().slice(0, 240));
      continue;
    }

    const blockerMatch = /^(?:\*\*)?(?:blocker|blocked|blocked by|waiting on)(?:\*\*)?:\s*(.+)$/i.exec(line)
      ?? /^((?:blocked by|waiting on|cannot proceed until)\b.+)$/i.exec(line);
    if (blockerMatch?.[1]) {
      blockers.push(blockerMatch[1].trim().slice(0, 240));
      continue;
    }

    const pendingMatch = /^(?:\*\*)?(?:pending|next|next step|todo|remaining|follow[- ]?up)(?:\*\*)?:\s*(.+)$/i.exec(line)
      ?? /^((?:still need to|remaining work:|next step is)\b.+)$/i.exec(line);
    if (pendingMatch?.[1]) {
      pending.push(pendingMatch[1].trim().slice(0, 240));
      continue;
    }

    const completedMatch = /^(?:\*\*)?(?:completed|done|implemented|fixed)(?:\*\*)?:\s*(.+)$/i.exec(line);
    if (completedMatch?.[1]) {
      completed.push(completedMatch[1].trim().slice(0, 240));
    }
  }

  const dedup = (arr: string[]): string[] => [...new Set(arr)].slice(0, 10);
  const uniqDecisions: Array<{ decision: string; rationale: string }> = [];
  const seenDec = new Set<string>();
  for (const d of decisions) {
    const key = d.decision.toLowerCase();
    if (!seenDec.has(key)) {
      seenDec.add(key);
      uniqDecisions.push(d);
    }
  }

  const out = {
    completed: dedup(completed),
    pending: dedup(pending),
    decisions: uniqDecisions.slice(0, 8),
    constraints: dedup(constraints),
    blockers: dedup(blockers),
  };
  return {
    ...out,
    hasSignal:
      out.completed.length > 0 ||
      out.pending.length > 0 ||
      out.decisions.length > 0 ||
      out.constraints.length > 0 ||
      out.blockers.length > 0,
  };
}

/**
 * Batched single-write turn recorder used by lifecycle Stop hooks.
 * Writes each new evidence item once and persists `state.json` a single time (instead of 3x).
 */
export function recordTaskTurn(
  root: string,
  recallDir: string,
  taskId: string,
  patch: TaskStatePatch,
  evidenceInputs: TaskEvidenceInput[],
  opts: TaskUpdateOptions = {},
): { state: TaskState; evidence: TaskEvidence[]; skipped: boolean } {
  const cleanId = validateTaskId(taskId);
  const file = statePath(recallDir, cleanId);
  const current = readStateFile(file);

  if (opts.operationId && current?.appliedOperations.includes(opts.operationId)) {
    return { state: current, evidence: [], skipped: true };
  }

  const now = new Date().toISOString();
  const next = current ?? createEmptyState(cleanId, now);
  const recordedEvidence: TaskEvidence[] = [];

  for (const input of evidenceInputs) {
    if (input.operationId && next.evidenceOperations[input.operationId]) {
      continue;
    }
    const label = cleanText(input.label, 'Evidence label');
    if (!label) continue;
    let content = input.content;
    let source: TaskEvidence['source'];
    if (input.source) {
      const captured = captureFileEvidence(root, input.source);
      source = captured.reference;
      if (content === undefined) content = captured.content;
    }
    if (content !== undefined && content.length > MAX_EVIDENCE_CHARS) {
      content = content.slice(0, MAX_EVIDENCE_CHARS);
    }
    const safeContent = content === undefined ? undefined : redactSecrets(content).redacted;
    const contentHash = crypto.createHash('sha256').update(safeContent ?? '').digest('hex');
    const evidenceId = `ev_${crypto.randomUUID()}`;
    const evidence: TaskEvidence = {
      id: evidenceId,
      taskId: cleanId,
      label,
      kind: input.kind,
      capturedAt: now,
      ...(safeContent !== undefined ? { content: safeContent } : {}),
      ...(source ? { source } : {}),
      contentHash,
      ...(input.operationId ? { operationId: input.operationId } : {}),
    };
    atomicWrite(evidencePath(recallDir, cleanId, evidenceId), `${JSON.stringify(evidence, null, 2)}\n`);
    recordedEvidence.push(evidence);
    next.evidenceIds = [...new Set([...next.evidenceIds, evidenceId])];
    if (input.operationId) {
      next.evidenceOperations = { ...next.evidenceOperations, [input.operationId]: evidenceId };
    }
  }

  if (Object.keys(next.evidenceOperations).length > 200) {
    next.evidenceOperations = Object.fromEntries(Object.entries(next.evidenceOperations).slice(-200));
  }

  const newEvidenceIds = recordedEvidence.map((e) => e.id);

  if (patch.objective !== undefined) next.objective = cleanText(patch.objective, 'Objective');
  if (patch.completed !== undefined) next.completed = cleanStringList(patch.completed, 'Completed actions');
  if (patch.pending !== undefined) next.pending = cleanStringList(patch.pending, 'Pending actions');
  if (patch.constraints !== undefined) next.constraints = cleanStringList(patch.constraints, 'Constraints');
  if (patch.blockers !== undefined) next.blockers = cleanStringList(patch.blockers, 'Blockers');
  if (patch.status !== undefined) next.status = patch.status;
  if (patch.relevantFiles !== undefined) {
    next.relevantFiles = patch.relevantFiles.map((ref) => cleanFileReference(root, ref));
  }
  if (patch.decisions !== undefined) {
    const existingByKey = new Map(next.decisions.map((d) => [d.decision.toLowerCase(), d]));
    for (const item of patch.decisions) {
      const dec = cleanText(item.decision, 'Decision');
      const rat = cleanText(item.rationale, 'Decision rationale');
      if (!dec) continue;
      const linkedIds = [...new Set([...(item.evidenceIds ?? []), ...newEvidenceIds])];
      const prev = existingByKey.get(dec.toLowerCase());
      if (prev) {
        prev.rationale = rat || prev.rationale;
        prev.evidenceIds = [...new Set([...prev.evidenceIds, ...linkedIds])];
      } else {
        existingByKey.set(dec.toLowerCase(), { decision: dec, rationale: rat, evidenceIds: linkedIds });
      }
    }
    next.decisions = [...existingByKey.values()].slice(-MAX_LIST_ITEMS);
  }

  pruneExcessNoteEvidence(recallDir, next);
  next.version += 1;
  next.updatedAt = now;
  if (opts.operationId) {
    next.appliedOperations = [...next.appliedOperations, opts.operationId].slice(-100);
  }
  writeTaskState(recallDir, next);
  if (opts.activate) {
    atomicWrite(activeTaskPath(recallDir), `${JSON.stringify({ taskId: cleanId, updatedAt: now }, null, 2)}\n`);
  }
  return { state: next, evidence: recordedEvidence, skipped: false };
}

export function recordTaskEvidence(start: string, taskId: string, input: TaskEvidenceInput): TaskEvidence {
  const p = requireInitialized(start);
  const cleanId = validateTaskId(taskId);
  const state = loadTaskState(p.recallDir, cleanId) ?? updateTaskState(start, cleanId, {});
  if (input.operationId) {
    const existingId = state.evidenceOperations[input.operationId];
    if (existingId) {
      try {
        return JSON.parse(fs.readFileSync(evidencePath(p.recallDir, cleanId, existingId), 'utf8')) as TaskEvidence;
      } catch {
        // Recreate missing evidence below; the state index remains recoverable.
      }
    }
  }

  const label = cleanText(input.label, 'Evidence label');
  if (!label) throw new RecallError('Evidence label must not be empty.');
  let content = input.content;
  let source: TaskEvidence['source'];
  if (input.source) {
    const captured = captureFileEvidence(p.root, input.source);
    source = captured.reference;
    if (content === undefined) content = captured.content;
  }
  if (content !== undefined && content.length > MAX_EVIDENCE_CHARS) {
    throw new RecallError(`Evidence content exceeds ${MAX_EVIDENCE_CHARS} characters.`);
  }
  const safeContent = content === undefined ? undefined : redactSecrets(content).redacted;
  const contentHash = crypto.createHash('sha256').update(safeContent ?? '').digest('hex');

  const evidenceId = `ev_${crypto.randomUUID()}`;
  const evidence: TaskEvidence = {
    id: evidenceId,
    taskId: cleanId,
    label,
    kind: input.kind,
    capturedAt: new Date().toISOString(),
    ...(safeContent !== undefined ? { content: safeContent } : {}),
    ...(source ? { source } : {}),
    contentHash,
    ...(input.operationId ? { operationId: input.operationId } : {}),
  };
  atomicWrite(evidencePath(p.recallDir, cleanId, evidenceId), `${JSON.stringify(evidence, null, 2)}\n`);
  const nextIds = [...new Set([...state.evidenceIds, evidenceId])];
  state.evidenceIds = nextIds;
  if (input.operationId) {
    state.evidenceOperations = { ...state.evidenceOperations, [input.operationId]: evidenceId };
    const recent = Object.entries(state.evidenceOperations).slice(-200);
    state.evidenceOperations = Object.fromEntries(recent);
  }
  state.version += 1;
  state.updatedAt = evidence.capturedAt;
  writeTaskState(p.recallDir, state);
  return evidence;
}

export function listTaskEvidence(start: string, taskId: string): TaskEvidence[] {
  const p = requireInitialized(start);
  const state = loadTaskState(p.recallDir, taskId);
  if (!state) return [];
  const results: TaskEvidence[] = [];
  for (const id of state.evidenceIds) {
    try {
      results.push(JSON.parse(fs.readFileSync(evidencePath(p.recallDir, taskId, id), 'utf8')) as TaskEvidence);
    } catch {
      // Missing or damaged evidence is ignored without hiding the rest of the task state.
    }
  }
  return results;
}

export function retrieveTaskEvidence(
  start: string,
  taskId: string,
  opts: { query?: string; limit?: number; maxTokens?: number } = {},
): RetrievedTaskEvidence[] {
  const p = requireInitialized(start);
  const state = loadTaskState(p.recallDir, taskId);
  const linkedEvidenceIds = new Set(state?.decisions.flatMap((d) => d.evidenceIds) ?? []);
  const rawTerms = tokenize(opts.query ?? '');
  const termGroups = rawTerms.map((term) => [term, ...stemCandidates(term)]);
  const maxTokens = opts.maxTokens ?? 1200;
  const limit = Math.max(1, Math.min(opts.limit ?? 5, 20));
  const kindBoost: Record<TaskEvidence['kind'], number> = {
    'test-result': 1.25,
    'tool-output': 1.2,
    file: 1.15,
    note: 1.0,
  };
  const candidates = listTaskEvidence(start, taskId).map((evidence) => {
    let content = evidence.content ?? '';
    let stale = false;
    if (evidence.source) {
      try {
        const current = captureFileEvidence(p.root, evidence.source);
        stale = current.reference.fingerprint !== evidence.source.fingerprint;
        if (!evidence.content) content = current.content;
      } catch {
        stale = true;
      }
    }
    const labelLower = evidence.label.toLowerCase();
    const pathLower = (evidence.source?.path ?? '').toLowerCase();
    const contentLower = content.toLowerCase();
    let score = 0;
    if (termGroups.length === 0) {
      score = 1;
    } else {
      for (const variants of termGroups) {
        let termScore = 0;
        for (const v of variants) {
          if (labelLower.includes(v)) termScore = Math.max(termScore, 3.0);
          else if (pathLower.includes(v)) termScore = Math.max(termScore, 2.5);
          else if (contentLower.includes(v)) termScore = Math.max(termScore, 1.0);
        }
        score += termScore;
      }
      if (score > 0) {
        score *= kindBoost[evidence.kind] ?? 1.0;
        if (linkedEvidenceIds.has(evidence.id)) score += 0.75;
      }
    }
    return { evidence, content, stale, score };
  }).filter((item) => item.score > 0);
  candidates.sort((a, b) => b.score - a.score || b.evidence.capturedAt.localeCompare(a.evidence.capturedAt));

  let remainingChars = maxTokens * 4;
  const results: RetrievedTaskEvidence[] = [];
  for (const item of candidates.slice(0, limit)) {
    const text = item.content.slice(0, remainingChars);
    if (!text && remainingChars <= 0) break;
    remainingChars -= text.length;
    results.push({ evidence: item.evidence, content: text, stale: item.stale });
  }
  return results;
}

export interface TaskHandoffValidation {
  valid: boolean;
  taskId: string;
  missingEvidenceIds: string[];
  staleEvidenceIds: string[];
  missingFiles: string[];
  warnings: string[];
}

/**
 * Validates a compressed task handoff against its stored original evidence and workspace files.
 */
export function validateTaskHandoff(start: string, taskId: string): TaskHandoffValidation {
  const p = requireInitialized(start);
  const state = loadTaskState(p.recallDir, taskId);
  if (!state) {
    return {
      valid: false,
      taskId,
      missingEvidenceIds: [],
      staleEvidenceIds: [],
      missingFiles: [],
      warnings: [`Task state not found: ${taskId}`],
    };
  }

  const missingEvidenceIds: string[] = [];
  const staleEvidenceIds: string[] = [];
  const missingFiles: string[] = [];
  const warnings: string[] = [];

  if (!state.objective.trim()) {
    warnings.push('Task objective is empty.');
  }

  const allEvidenceIds = new Set([...state.evidenceIds, ...state.decisions.flatMap((d) => d.evidenceIds)]);
  for (const id of allEvidenceIds) {
    try {
      const ev = JSON.parse(fs.readFileSync(evidencePath(p.recallDir, state.taskId, id), 'utf8')) as TaskEvidence;
      if (ev.source) {
        try {
          const current = captureFileEvidence(p.root, ev.source);
          if (current.reference.fingerprint !== ev.source.fingerprint) {
            staleEvidenceIds.push(id);
          }
        } catch {
          staleEvidenceIds.push(id);
        }
      }
    } catch {
      missingEvidenceIds.push(id);
    }
  }

  for (const ref of state.relevantFiles) {
    try {
      if (!fs.statSync(resolveInside(p.root, ref.path)).isFile()) {
        missingFiles.push(ref.path);
      }
    } catch {
      missingFiles.push(ref.path);
    }
  }

  if (missingEvidenceIds.length > 0) {
    warnings.push(`Missing evidence files: ${missingEvidenceIds.join(', ')}`);
  }
  if (staleEvidenceIds.length > 0) {
    warnings.push(`Stale file evidence snapshots: ${staleEvidenceIds.join(', ')}`);
  }
  if (missingFiles.length > 0) {
    warnings.push(`Referenced files no longer exist: ${missingFiles.join(', ')}`);
  }

  return {
    valid: missingEvidenceIds.length === 0 && warnings.length === 0,
    taskId: state.taskId,
    missingEvidenceIds,
    staleEvidenceIds,
    missingFiles,
    warnings,
  };
}

export function renderTaskState(state: TaskState, maxChars = 1400): string {
  const lines: string[] = [`## Active Task: ${state.taskId}`, `- Objective: ${state.objective || '(not set)'}`];
  const appendList = (label: string, values: string[]): void => {
    if (values.length > 0) lines.push(`- ${label}: ${values.join('; ')}`);
  };
  appendList('Completed', state.completed.slice(-8));
  appendList('Pending', state.pending.slice(0, 8));
  appendList('Constraints', state.constraints.slice(0, 6));
  appendList('Blockers', state.blockers.slice(0, 6));
  for (const decision of state.decisions.slice(-5)) {
    lines.push(`- Decision: ${decision.decision} — ${decision.rationale}${decision.evidenceIds.length ? ` [evidence: ${decision.evidenceIds.join(', ')}]` : ''}`);
  }
  appendList('Relevant files', state.relevantFiles.slice(0, 8).map((ref) => `${ref.path}${ref.startLine ? `:${ref.startLine}${ref.endLine && ref.endLine !== ref.startLine ? `-${ref.endLine}` : ''}` : ''}`));
  appendList('Evidence IDs', state.evidenceIds.slice(-8));
  let output = lines.join('\n');
  if (output.length > maxChars) output = `${output.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n...[state capped]`;
  return output;
}
