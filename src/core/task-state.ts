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

export interface ExtractedTaskSemantics {
  completed: string[];
  pending: string[];
  decisions: Array<{ decision: string; rationale: string }>;
  constraints: string[];
  blockers: string[];
  hasSignal: boolean;
}

export interface TaskHandoffValidation {
  valid: boolean;
  taskId: string;
  missingEvidenceIds: string[];
  staleEvidenceIds: string[];
  missingFiles: string[];
  warnings: string[];
}

function validateTaskId(taskId: string): string {
  const clean = taskId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(clean) || clean === '.' || clean === '..') {
    throw new RecallError('Task ID must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (max 80 characters).');
  }
  return clean;
}

const statePath = (recallDir: string, taskId: string): string =>
  resolveInside(recallDir, 'sessions', 'tasks', validateTaskId(taskId), 'state.json');

const activeTaskPath = (recallDir: string): string =>
  resolveInside(recallDir, 'sessions', 'active-task.json');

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
  return [...new Set(values.map((v) => cleanText(v, field)).filter(Boolean))];
}

function cleanFileReference(root: string, ref: TaskFileReference): TaskFileReference {
  const rel = ref.path.replace(/\\/g, '/').trim();
  if (!rel || path.isAbsolute(rel) || rel.split('/').some((part) => part === '..')) {
    throw new RecallError(`Invalid task evidence path: ${ref.path}`);
  }
  if (!fs.statSync(resolveInside(root, rel)).isFile()) throw new RecallError(`Task evidence path is not a file: ${rel}`);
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
    taskId, version: 0, createdAt: timestamp, updatedAt: timestamp, objective: '',
    completed: [], pending: [], decisions: [], constraints: [], blockers: [],
    relevantFiles: [], evidenceIds: [], status: 'active', appliedOperations: [], evidenceOperations: {},
  };
}

function readStateFile(file: string): TaskState | null {
  if (!fs.existsSync(file)) return null;
  let parsed: Partial<TaskState> | null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TaskState>;
  } catch {
    throw new RecallError(`Task state is not valid JSON: ${file}`);
  }
  if (
    !parsed || typeof parsed.taskId !== 'string' || !Number.isInteger(parsed.version) ||
    !Array.isArray(parsed.completed) || !Array.isArray(parsed.pending) ||
    !Array.isArray(parsed.decisions) || !Array.isArray(parsed.evidenceIds)
  ) {
    throw new RecallError(`Task state has an invalid structure: ${file}`);
  }
  parsed.appliedOperations = Array.isArray(parsed.appliedOperations) ? parsed.appliedOperations : [];
  parsed.evidenceOperations = parsed.evidenceOperations && typeof parsed.evidenceOperations === 'object' ? parsed.evidenceOperations : {};
  return parsed as TaskState;
}

const loadTaskState = (recallDir: string, taskId: string): TaskState | null => readStateFile(statePath(recallDir, taskId));
const writeTaskState = (recallDir: string, state: TaskState): void =>
  atomicWrite(statePath(recallDir, state.taskId), `${JSON.stringify(state, null, 2)}\n`);
const setActivePointer = (recallDir: string, taskId: string, updatedAt = new Date().toISOString()): void =>
  atomicWrite(activeTaskPath(recallDir), `${JSON.stringify({ taskId, updatedAt }, null, 2)}\n`);

function readActiveTaskId(recallDir: string): string | undefined {
  try {
    const active = JSON.parse(fs.readFileSync(activeTaskPath(recallDir), 'utf8')) as { taskId?: unknown };
    return typeof active.taskId === 'string' ? active.taskId : undefined;
  } catch {
    return undefined;
  }
}

export const getTaskState = (start: string, taskId: string): TaskState | null =>
  loadTaskState(requireInitialized(start).recallDir, taskId);

export function listTaskStates(start: string): TaskState[] {
  const { recallDir } = requireInitialized(start);
  const dir = resolveInside(recallDir, 'sessions', 'tasks');
  if (!fs.existsSync(dir)) return [];
  const states: TaskState[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const state = loadTaskState(recallDir, entry.name);
    if (state) states.push(state);
  }
  return states.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getActiveTaskState(start: string): TaskState | null {
  const { recallDir } = requireInitialized(start);
  const id = readActiveTaskId(recallDir);
  return id ? loadTaskState(recallDir, id) : null;
}

export function taskStateCacheFingerprintFromDir(recallDir: string, taskId?: string): string {
  const selectedId = taskId ?? readActiveTaskId(recallDir);
  if (!selectedId) return 'no-task-state';
  const file = statePath(recallDir, selectedId);
  try {
    const stat = fs.statSync(file);
    return `${selectedId}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${selectedId}:missing`;
  }
}

export const taskStateCacheFingerprint = (start: string, taskId?: string): string =>
  taskStateCacheFingerprintFromDir(requireInitialized(start).recallDir, taskId);

export function activateTaskState(start: string, taskId: string): TaskState {
  const { recallDir } = requireInitialized(start);
  const cleanId = validateTaskId(taskId);
  const state = loadTaskState(recallDir, cleanId);
  if (!state) throw new RecallError(`Task not found: ${cleanId}`);
  setActivePointer(recallDir, cleanId);
  return state;
}

function captureFileEvidence(root: string, ref: TaskFileReference): { reference: TaskFileReference & { fingerprint: string }; content: string } {
  const clean = cleanFileReference(root, ref);
  const raw = fs.readFileSync(resolveInside(root, clean.path), 'utf8');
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

function writeEvidenceItem(
  root: string,
  recallDir: string,
  state: TaskState,
  input: TaskEvidenceInput,
  now: string,
  opts: { strictLength?: boolean; truncate?: boolean } = {},
): TaskEvidence | null {
  if (input.operationId && state.evidenceOperations[input.operationId]) {
    try {
      return JSON.parse(fs.readFileSync(evidencePath(recallDir, state.taskId, state.evidenceOperations[input.operationId]!), 'utf8')) as TaskEvidence;
    } catch {
      if (!opts.strictLength) return null;
    }
  }
  const label = cleanText(input.label, 'Evidence label');
  if (!label) {
    if (opts.strictLength) throw new RecallError('Evidence label must not be empty.');
    return null;
  }
  let content = input.content;
  let source: TaskEvidence['source'];
  if (input.source) {
    const captured = captureFileEvidence(root, input.source);
    source = captured.reference;
    if (content === undefined) content = captured.content;
  }
  if (content !== undefined && content.length > MAX_EVIDENCE_CHARS) {
    if (opts.strictLength) throw new RecallError(`Evidence content exceeds ${MAX_EVIDENCE_CHARS} characters.`);
    if (opts.truncate) content = content.slice(0, MAX_EVIDENCE_CHARS);
  }
  const safeContent = content === undefined ? undefined : redactSecrets(content).redacted;
  const evidence: TaskEvidence = {
    id: `ev_${crypto.randomUUID()}`,
    taskId: state.taskId,
    label,
    kind: input.kind,
    capturedAt: now,
    ...(safeContent !== undefined ? { content: safeContent } : {}),
    ...(source ? { source } : {}),
    contentHash: crypto.createHash('sha256').update(safeContent ?? '').digest('hex'),
    ...(input.operationId ? { operationId: input.operationId } : {}),
  };
  atomicWrite(evidencePath(recallDir, state.taskId, evidence.id), `${JSON.stringify(evidence, null, 2)}\n`);
  state.evidenceIds = [...new Set([...state.evidenceIds, evidence.id])];
  if (input.operationId) {
    state.evidenceOperations = Object.fromEntries(
      Object.entries({ ...state.evidenceOperations, [input.operationId]: evidence.id }).slice(-200),
    );
  }
  return evidence;
}

function applyPatch(
  root: string,
  state: TaskState,
  patch: TaskStatePatch,
  mergeDecisions: boolean,
  linkEvidenceIds: string[] = [],
): void {
  if (patch.objective !== undefined) state.objective = cleanText(patch.objective, 'Objective');
  if (patch.completed !== undefined) state.completed = cleanStringList(patch.completed, 'Completed actions');
  if (patch.pending !== undefined) state.pending = cleanStringList(patch.pending, 'Pending actions');
  if (patch.constraints !== undefined) state.constraints = cleanStringList(patch.constraints, 'Constraints');
  if (patch.blockers !== undefined) state.blockers = cleanStringList(patch.blockers, 'Blockers');
  if (patch.status !== undefined) {
    if (!['active', 'paused', 'completed'].includes(patch.status)) throw new RecallError('Task status must be active, paused, or completed.');
    state.status = patch.status;
  }
  if (patch.relevantFiles !== undefined) {
    state.relevantFiles = patch.relevantFiles.map((ref) => cleanFileReference(root, ref));
  }
  if (patch.decisions !== undefined) {
    if (!mergeDecisions) {
      if (patch.decisions.length > MAX_LIST_ITEMS) throw new RecallError(`Decisions cannot contain more than ${MAX_LIST_ITEMS} items.`);
      state.decisions = patch.decisions.map((item) => ({
        decision: cleanText(item.decision, 'Decision'),
        rationale: cleanText(item.rationale, 'Decision rationale'),
        evidenceIds: [...new Set(item.evidenceIds ?? [])],
      }));
    } else {
      const byKey = new Map(state.decisions.map((d) => [d.decision.toLowerCase(), d]));
      for (const item of patch.decisions) {
        const decision = cleanText(item.decision, 'Decision');
        const rationale = cleanText(item.rationale, 'Decision rationale');
        if (!decision) continue;
        const linked = [...new Set([...(item.evidenceIds ?? []), ...linkEvidenceIds])];
        const prev = byKey.get(decision.toLowerCase());
        if (prev) {
          prev.rationale = rationale || prev.rationale;
          prev.evidenceIds = [...new Set([...prev.evidenceIds, ...linked])];
        } else {
          byKey.set(decision.toLowerCase(), { decision, rationale, evidenceIds: linked });
        }
      }
      state.decisions = [...byKey.values()].slice(-MAX_LIST_ITEMS);
    }
  }
}

export function updateTaskState(start: string, taskId: string, patch: TaskStatePatch, opts: TaskUpdateOptions = {}): TaskState {
  const { root, recallDir } = requireInitialized(start);
  const cleanId = validateTaskId(taskId);
  const current = readStateFile(statePath(recallDir, cleanId));
  if (opts.expectedVersion !== undefined && (current?.version ?? 0) !== opts.expectedVersion) {
    throw new RecallError(`Task state version conflict for ${cleanId}: expected ${opts.expectedVersion}, found ${current?.version ?? 0}.`);
  }
  if (opts.operationId && current?.appliedOperations.includes(opts.operationId)) {
    if (opts.activate) setActivePointer(recallDir, cleanId);
    return current;
  }
  const now = new Date().toISOString();
  const next = current ?? createEmptyState(cleanId, now);
  applyPatch(root, next, patch, false);
  next.version += 1;
  next.updatedAt = now;
  if (opts.operationId) next.appliedOperations = [...next.appliedOperations, opts.operationId].slice(-100);
  writeTaskState(recallDir, next);
  if (opts.activate) setActivePointer(recallDir, cleanId, now);
  return next;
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
      try { isNote = (JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TaskEvidence>).kind === 'note'; } catch { /* remove */ }
      if (isNote) {
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
        toRemove--;
        continue;
      }
    }
    kept.push(id);
  }
  state.evidenceIds = kept;
}

export function extractTaskSemantics(userPrompt: string, assistantReply: string): ExtractedTaskSemantics {
  const completed: string[] = [];
  const pending: string[] = [];
  const decisions: Array<{ decision: string; rationale: string }> = [];
  const constraints: string[] = [];
  const blockers: string[] = [];

  const lines = `${userPrompt}\n${assistantReply}`
    .split(/\r?\n|(?<=[.!?])\s+(?=(?:\*\*)?(?:decision|decided|chose|architecture decision|constraint|requirement|rule|blocker|blocked|waiting on|pending|next|next step|todo|remaining|follow[- ]?up|completed|done)(?:\*\*)?:)/i)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.length >= 12 && l.length <= 360);

  for (const line of lines) {
    const dec = /^(?:\*\*)?(?:decision|decided|chose|architecture decision)(?:\*\*)?:\s*(.+)$/i.exec(line);
    if (dec?.[1]) {
      const body = dec[1].trim();
      const split = /^(.+?)\s+(?:because|since|so that|to avoid|—|--)\s+(.+)$/i.exec(body);
      decisions.push({
        decision: (split?.[1] ?? body).slice(0, 220),
        rationale: (split?.[2] ?? 'Captured from conversation context.').slice(0, 260),
      });
      continue;
    }
    const decInline = /^(?:we\s+)?(?:decided to|chose to|will use|keeping|keep)\s+(.+?)\s+(?:because|since|to avoid|instead of)\s+(.+)$/i.exec(line);
    if (decInline?.[1] && decInline[2]) {
      decisions.push({ decision: decInline[1].trim().slice(0, 220), rationale: decInline[2].trim().slice(0, 260) });
      continue;
    }
    const c = /^(?:\*\*)?(?:constraint|requirement|rule|must not|do not|never)(?:\*\*)?:\s*(.+)$/i.exec(line)
      ?? /^((?:must not|do not|never|cannot|keep .* backward[- ]compatible)\b.+)$/i.exec(line);
    if (c?.[1]) { constraints.push(c[1].trim().slice(0, 240)); continue; }
    const b = /^(?:\*\*)?(?:blocker|blocked|blocked by|waiting on)(?:\*\*)?:\s*(.+)$/i.exec(line)
      ?? /^((?:blocked by|waiting on|cannot proceed until)\b.+)$/i.exec(line);
    if (b?.[1]) { blockers.push(b[1].trim().slice(0, 240)); continue; }
    const p = /^(?:\*\*)?(?:pending|next|next step|todo|remaining|follow[- ]?up)(?:\*\*)?:\s*(.+)$/i.exec(line)
      ?? /^((?:still need to|remaining work:|next step is)\b.+)$/i.exec(line);
    if (p?.[1]) { pending.push(p[1].trim().slice(0, 240)); continue; }
    const done = /^(?:\*\*)?(?:completed|done|implemented|fixed)(?:\*\*)?:\s*(.+)$/i.exec(line);
    if (done?.[1]) completed.push(done[1].trim().slice(0, 240));
  }

  const dedup = (arr: string[]): string[] => [...new Set(arr)].slice(0, 10);
  const seen = new Set<string>();
  const uniqDecisions = decisions.filter((d) => {
    const k = d.decision.toLowerCase();
    return !seen.has(k) && (seen.add(k), true);
  }).slice(0, 8);

  const out = { completed: dedup(completed), pending: dedup(pending), decisions: uniqDecisions, constraints: dedup(constraints), blockers: dedup(blockers) };
  return { ...out, hasSignal: Boolean(out.completed.length || out.pending.length || out.decisions.length || out.constraints.length || out.blockers.length) };
}

export function recordTaskTurn(
  root: string,
  recallDir: string,
  taskId: string,
  patch: TaskStatePatch,
  evidenceInputs: TaskEvidenceInput[],
  opts: TaskUpdateOptions = {},
): { state: TaskState; evidence: TaskEvidence[]; skipped: boolean } {
  const cleanId = validateTaskId(taskId);
  const current = readStateFile(statePath(recallDir, cleanId));
  if (opts.operationId && current?.appliedOperations.includes(opts.operationId)) {
    return { state: current, evidence: [], skipped: true };
  }
  const now = new Date().toISOString();
  const next = current ?? createEmptyState(cleanId, now);
  const recordedEvidence: TaskEvidence[] = [];
  for (const input of evidenceInputs) {
    if (input.operationId && next.evidenceOperations[input.operationId]) continue;
    const ev = writeEvidenceItem(root, recallDir, next, input, now, { truncate: true });
    if (ev) recordedEvidence.push(ev);
  }
  applyPatch(root, next, patch, true, recordedEvidence.map((e) => e.id));
  pruneExcessNoteEvidence(recallDir, next);
  next.version += 1;
  next.updatedAt = now;
  if (opts.operationId) next.appliedOperations = [...next.appliedOperations, opts.operationId].slice(-100);
  writeTaskState(recallDir, next);
  if (opts.activate) setActivePointer(recallDir, cleanId, now);
  return { state: next, evidence: recordedEvidence, skipped: false };
}

export function recordTaskEvidence(start: string, taskId: string, input: TaskEvidenceInput): TaskEvidence {
  const { root, recallDir } = requireInitialized(start);
  const cleanId = validateTaskId(taskId);
  const state = loadTaskState(recallDir, cleanId) ?? updateTaskState(start, cleanId, {});
  const now = new Date().toISOString();
  const ev = writeEvidenceItem(root, recallDir, state, input, now, { strictLength: true })!;
  state.version += 1;
  state.updatedAt = ev.capturedAt;
  writeTaskState(recallDir, state);
  return ev;
}

export function listTaskEvidence(start: string, taskId: string): TaskEvidence[] {
  const { recallDir } = requireInitialized(start);
  const state = loadTaskState(recallDir, taskId);
  if (!state) return [];
  const results: TaskEvidence[] = [];
  for (const id of state.evidenceIds) {
    try { results.push(JSON.parse(fs.readFileSync(evidencePath(recallDir, taskId, id), 'utf8')) as TaskEvidence); } catch { /* ignore */ }
  }
  return results;
}

const KIND_BOOST: Record<TaskEvidence['kind'], number> = { 'test-result': 1.25, 'tool-output': 1.2, file: 1.15, note: 1.0 };

export function retrieveTaskEvidence(
  start: string,
  taskId: string,
  opts: { query?: string; limit?: number; maxTokens?: number } = {},
): RetrievedTaskEvidence[] {
  const { root, recallDir } = requireInitialized(start);
  const linked = new Set(loadTaskState(recallDir, taskId)?.decisions.flatMap((d) => d.evidenceIds) ?? []);
  const termGroups = tokenize(opts.query ?? '').map((t) => [t, ...stemCandidates(t)]);
  const limit = Math.max(1, Math.min(opts.limit ?? 5, 20));
  const candidates = listTaskEvidence(start, taskId).map((evidence) => {
    let content = evidence.content ?? '';
    let stale = false;
    if (evidence.source) {
      try {
        const cur = captureFileEvidence(root, evidence.source);
        stale = cur.reference.fingerprint !== evidence.source.fingerprint;
        if (!evidence.content) content = cur.content;
      } catch {
        stale = true;
      }
    }
    const labelL = evidence.label.toLowerCase();
    const pathL = (evidence.source?.path ?? '').toLowerCase();
    const contentL = content.toLowerCase();
    let score = termGroups.length === 0 ? 1 : 0;
    if (termGroups.length > 0) {
      for (const vars of termGroups) {
        let ts = 0;
        for (const v of vars) {
          if (labelL.includes(v)) ts = Math.max(ts, 3.0);
          else if (pathL.includes(v)) ts = Math.max(ts, 2.5);
          else if (contentL.includes(v)) ts = Math.max(ts, 1.0);
        }
        score += ts;
      }
      if (score > 0) score = score * (KIND_BOOST[evidence.kind] ?? 1.0) + (linked.has(evidence.id) ? 0.75 : 0);
    }
    return { evidence, content, stale, score };
  }).filter((item) => item.score > 0);

  candidates.sort((a, b) => b.score - a.score || b.evidence.capturedAt.localeCompare(a.evidence.capturedAt));
  let remaining = (opts.maxTokens ?? 1200) * 4;
  const results: RetrievedTaskEvidence[] = [];
  for (const item of candidates.slice(0, limit)) {
    const text = item.content.slice(0, remaining);
    if (!text && remaining <= 0) break;
    remaining -= text.length;
    results.push({ evidence: item.evidence, content: text, stale: item.stale });
  }
  return results;
}

export function validateTaskHandoff(start: string, taskId: string): TaskHandoffValidation {
  const { root, recallDir } = requireInitialized(start);
  const state = loadTaskState(recallDir, taskId);
  if (!state) {
    return { valid: false, taskId, missingEvidenceIds: [], staleEvidenceIds: [], missingFiles: [], warnings: [`Task state not found: ${taskId}`] };
  }
  const missingEvidenceIds: string[] = [];
  const staleEvidenceIds: string[] = [];
  const missingFiles: string[] = [];
  const warnings: string[] = [];
  if (!state.objective.trim()) warnings.push('Task objective is empty.');

  for (const id of new Set([...state.evidenceIds, ...state.decisions.flatMap((d) => d.evidenceIds)])) {
    try {
      const ev = JSON.parse(fs.readFileSync(evidencePath(recallDir, state.taskId, id), 'utf8')) as TaskEvidence;
      if (ev.source) {
        try {
          if (captureFileEvidence(root, ev.source).reference.fingerprint !== ev.source.fingerprint) staleEvidenceIds.push(id);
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
      if (!fs.statSync(resolveInside(root, ref.path)).isFile()) missingFiles.push(ref.path);
    } catch {
      missingFiles.push(ref.path);
    }
  }
  if (missingEvidenceIds.length) warnings.push(`Missing evidence files: ${missingEvidenceIds.join(', ')}`);
  if (staleEvidenceIds.length) warnings.push(`Stale file evidence snapshots: ${staleEvidenceIds.join(', ')}`);
  if (missingFiles.length) warnings.push(`Referenced files no longer exist: ${missingFiles.join(', ')}`);
  return { valid: missingEvidenceIds.length === 0 && warnings.length === 0, taskId: state.taskId, missingEvidenceIds, staleEvidenceIds, missingFiles, warnings };
}

export function renderTaskState(state: TaskState, maxChars = 1400): string {
  const lines: string[] = [`## Active Task: ${state.taskId}`, `- Objective: ${state.objective || '(not set)'}`];
  const add = (label: string, vals: string[]): void => { if (vals.length) lines.push(`- ${label}: ${vals.join('; ')}`); };
  add('Completed', state.completed.slice(-8));
  add('Pending', state.pending.slice(0, 8));
  add('Constraints', state.constraints.slice(0, 6));
  add('Blockers', state.blockers.slice(0, 6));
  for (const d of state.decisions.slice(-5)) {
    lines.push(`- Decision: ${d.decision} — ${d.rationale}${d.evidenceIds.length ? ` [evidence: ${d.evidenceIds.join(', ')}]` : ''}`);
  }
  add('Relevant files', state.relevantFiles.slice(0, 8).map((r) => `${r.path}${r.startLine ? `:${r.startLine}${r.endLine && r.endLine !== r.startLine ? `-${r.endLine}` : ''}` : ''}`));
  add('Evidence IDs', state.evidenceIds.slice(-8));
  const out = lines.join('\n');
  return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n...[state capped]` : out;
}
