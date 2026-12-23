import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { repoChanges } from './git.js';
import { extractLandmarks, loadLandmarksCache } from './landmarks.js';
import { redactSecrets } from '../security/secrets.js';
import { atomicWrite, resolveInside, today } from '../utils/fs.js';

export interface CheckpointOptions {
  nextSteps?: string;
  clear?: boolean;
  auto?: boolean;
  retentionDays?: number;
  maxEntries?: number;
  model?: string;
  referencedFiles?: string[];
  precomputedModifiedFiles?: string[];
  conversationId?: string;
}

export interface CheckpointResult {
  timestamp: string;
  summary: string;
  nextSteps?: string;
  modifiedFiles: string[];
  referencedFiles?: string[];
  activeFileMap?: string[];
  recentTurns?: string[];
  model?: string;
  skipped?: boolean;
}

export interface SessionLogEntry {
  timestamp: string;
  date: Date;
  summary: string;
  nextSteps?: string;
  modifiedFiles?: string[];
  rawText: string;
}

export interface PruneOptions {
  retentionDays?: number;
  maxEntries?: number;
  now?: Date;
}

export const getCurrentTimestamp = (): string => new Date().toISOString().replace('T', ' ').substring(0, 19);

export function parseSessionLogEntries(logContent: string): SessionLogEntry[] {
  const entries: SessionLogEntry[] = [];
  let header: { timestamp: string; date: Date } | null = null;
  let lines: string[] = [];
  let summary = '';
  let nextSteps: string | undefined;
  let modifiedFiles: string[] | undefined;

  const flush = (): void => {
    if (header) {
      entries.push({ timestamp: header.timestamp, date: header.date, summary: summary || 'Task checkpoint', nextSteps, modifiedFiles, rawText: lines.join('\n').trim() });
    }
    header = null; lines = []; summary = ''; nextSteps = undefined; modifiedFiles = undefined;
  };

  for (const line of logContent.split('\n')) {
    const m = /^###\s*\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})\]\s*Checkpoint/i.exec(line);
    if (m) {
      flush();
      const d = new Date(`${m[1]!.replace(' ', 'T')}Z`);
      header = { timestamp: m[1]!, date: isNaN(d.getTime()) ? new Date() : d };
      lines.push(line);
      continue;
    }
    if (!header) continue;
    lines.push(line);
    const s = /^-\s*\*\*Summary\*\*:\s*(.*)$/i.exec(line);
    if (s) summary = s[1]!.trim();
    const n = /^-\s*\*\*Next\*\*:\s*(.*)$/i.exec(line);
    if (n) nextSteps = n[1]!.trim();
    const mod = /^-\s*\*\*Modified\*\*:\s*(.*)$/i.exec(line);
    if (mod) modifiedFiles = mod[1]!.split(',').map((f) => f.trim()).filter(Boolean);
  }
  flush();
  return entries;
}

function getRetention(recallDir: string, opts: PruneOptions): { retentionDays: number; maxEntries: number } {
  let retentionDays = 14;
  let maxEntries = 50;
  try {
    const cfg = loadConfig(recallDir);
    retentionDays = cfg.retentionDays || retentionDays;
    maxEntries = cfg.maxLogEntries || maxEntries;
  } catch { /* defaults */ }
  return { retentionDays: opts.retentionDays ?? retentionDays, maxEntries: opts.maxEntries ?? maxEntries };
}

export function pruneSessionLog(logContent: string, opts: PruneOptions = {}): { content: string; retained: SessionLogEntry[]; removedCount: number } {
  const entries = parseSessionLogEntries(logContent);
  if (!entries.length) return { content: logContent.trim() || '# Session Log', retained: [], removedCount: 0 };
  const cutoff = (opts.now ?? new Date()).getTime() - (opts.retentionDays ?? 14) * 86_400_000;
  const maxEntries = opts.maxEntries ?? 50;
  const retained = entries.filter((e) => e.date.getTime() >= cutoff).slice(-maxEntries);
  const body = retained.map((e) => e.rawText).join('\n\n');
  return { content: body ? `# Session Log\n\n${body}\n` : '# Session Log\n', retained, removedCount: entries.length - retained.length };
}

export function pruneSessions(recallDir: string, opts: PruneOptions = {}): { removedCount: number; remainingCount: number } {
  const logFile = path.join(recallDir, 'sessions', 'session-log.md');
  if (!fs.existsSync(logFile)) return { removedCount: 0, remainingCount: 0 };
  const res = pruneSessionLog(fs.readFileSync(logFile, 'utf8'), { ...getRetention(recallDir, opts), now: opts.now });
  atomicWrite(logFile, res.content);
  return { removedCount: res.removedCount, remainingCount: res.retained.length };
}

const CODE_FILE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|cs|rb|php|dart|kt|swift)$/i;
interface TaskContextCache { conversationId?: string; referencedFiles: string[]; updatedAt: string; }

function loadTaskContext(recallDir: string): TaskContextCache {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(recallDir, '.cache', 'task-context.json'), 'utf8')) as Partial<TaskContextCache>;
    if (Array.isArray(parsed.referencedFiles)) {
      return {
        conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : undefined,
        referencedFiles: parsed.referencedFiles.filter((f): f is string => typeof f === 'string'),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
    }
  } catch { /* ignore */ }
  return { referencedFiles: [], updatedAt: '' };
}

export function buildActiveFileSymbolMap(root: string, files: string[], recallDir?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const rootAbs = path.resolve(root);
  const store = recallDir ? loadLandmarksCache(recallDir) : null;
  for (const raw of files) {
    const rel = raw.replace(/\\/g, '/').trim();
    if (!rel || seen.has(rel) || !CODE_FILE_EXT_RE.test(rel)) continue;
    seen.add(rel);
    const abs = path.resolve(rootAbs, rel);
    if (!abs.startsWith(rootAbs + path.sep) && abs !== rootAbs) continue;
    let stat: fs.Stats;
    try { stat = fs.statSync(abs); if (!stat.isFile() || stat.size > 262144) continue; } catch { continue; }
    let lineCount = 0;
    let symbols: Array<{ name: string; line: number }> = [];
    const cached = store?.files[rel];
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      lineCount = cached.totalLines;
      symbols = cached.landmarks.filter((lm) => lm.kind !== 'section').slice(0, 12);
    } else {
      try {
        const content = fs.readFileSync(abs, 'utf8');
        lineCount = content.split(/\r?\n/).length;
        symbols = extractLandmarks(content, path.extname(rel).toLowerCase()).filter((lm) => lm.kind !== 'section').slice(0, 12);
      } catch { continue; }
    }
    out.push(symbols.length ? `- \`${rel}\` (${lineCount} lines): ${symbols.map((s) => `\`${s.name}\` (:${s.line})`).join(', ')}` : `- \`${rel}\` (${lineCount} lines)`);
    if (out.length >= 8) break;
  }
  return out;
}

export function buildCurrentStateMarkdown(result: CheckpointResult): string {
  const lines = [
    '# Previous Iteration State (Historical Context Only)', '',
    `> **Last Updated**: ${result.timestamp}${result.model ? ` · **Model**: ${result.model}` : ''}`,
    "> **AI AGENTS**: Historical context only. Always prioritize the user's current prompt.", '',
    '## Previous Progress', result.summary, '',
  ];
  if (result.nextSteps) lines.push('## Previous Task Next Steps (Conditional on User Request)', result.nextSteps, '');
  if (result.recentTurns?.length) lines.push('## Recent Turns', ...result.recentTurns.map((t) => `- ${t}`), '');
  if (result.activeFileMap?.length) lines.push('## Active Working Files & Symbol Map (Skip File Discovery)', ...result.activeFileMap, '');
  lines.push('## Files Modified in Previous Task', ...(result.modifiedFiles.length ? result.modifiedFiles.map((f) => `- \`${f}\``) : ['_Working directory clean or no uncommitted changes._']));
  if (result.referencedFiles?.length) lines.push('', '## Files Discussed / Referenced in Chat', ...result.referencedFiles.slice(0, 10).map((f) => `- \`${f}\``));
  return `${lines.join('\n')}\n`;
}

export function recordCheckpoint(root: string, recallDir: string, summary?: string, opts: CheckpointOptions = {}): CheckpointResult {
  const modifiedFiles = opts.clear ? [] : (opts.precomputedModifiedFiles ?? repoChanges(root) ?? []).slice(0, 20);
  let cleanSummary = summary?.trim();
  if (opts.clear) cleanSummary = 'Previous task completed. Ready for new instructions.';
  else if (!cleanSummary || cleanSummary === 'Task checkpoint') {
    cleanSummary = modifiedFiles.length
      ? `Session update: modified ${modifiedFiles.slice(0, 3).join(', ')}${modifiedFiles.length > 3 ? ` (+${modifiedFiles.length - 3} more)` : ''}`
      : 'Session chat iteration completed (working directory clean)';
  }
  cleanSummary = redactSecrets(cleanSummary).redacted;
  const nextSteps = opts.clear || !opts.nextSteps?.trim() ? undefined : redactSecrets(opts.nextSteps.trim()).redacted;
  const timestamp = getCurrentTimestamp();
  const sessionDir = path.join(recallDir, 'sessions');
  const logFile = path.join(sessionDir, 'session-log.md');
  const existingRaw = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';

  const prevCtx = opts.clear ? { referencedFiles: [], updatedAt: '' } : loadTaskContext(recallDir);
  const incomingRef = opts.clear ? [] : (opts.referencedFiles ?? []);
  const carry = !opts.clear && (!opts.conversationId || !prevCtx.conversationId || prevCtx.conversationId === opts.conversationId);
  const referenced = [...new Set(carry ? [...incomingRef, ...prevCtx.referencedFiles] : incomingRef)].filter((f) => !modifiedFiles.includes(f)).slice(0, 10);

  if (opts.auto && !opts.clear) {
    const last = parseSessionLogEntries(existingRaw).at(-1);
    const sameFiles = last && (last.modifiedFiles?.length ?? 0) === modifiedFiles.length && (last.modifiedFiles ?? []).every((f, i) => f === modifiedFiles[i]);
    const sameSummary = last && (last.summary === cleanSummary || (!summary?.trim() && last.summary.startsWith('Session ')));
    if (last && sameFiles && sameSummary && !incomingRef.length) {
      return { timestamp: last.timestamp, summary: last.summary, modifiedFiles, skipped: true };
    }
  }

  const activeFileMap = buildActiveFileSymbolMap(root, [...modifiedFiles, ...referenced], recallDir);
  if (opts.clear || incomingRef.length || prevCtx.conversationId !== opts.conversationId) {
    try { atomicWrite(path.join(recallDir, '.cache', 'task-context.json'), `${JSON.stringify({ conversationId: opts.conversationId, referencedFiles: referenced, updatedAt: timestamp }, null, 2)}\n`); } catch { /* non-fatal */ }
  }

  const priorEntries = opts.clear ? [] : parseSessionLogEntries(existingRaw);
  const recentTurns = priorEntries
    .map((e) => e.summary.trim())
    .filter((s) => s && s !== cleanSummary && !s.startsWith('Previous task completed.'))
    .reverse()
    .filter((s, i, arr) => arr.indexOf(s) === i)
    .slice(0, 2);

  const result: CheckpointResult = {
    timestamp, summary: cleanSummary, nextSteps, modifiedFiles,
    ...(referenced.length ? { referencedFiles: referenced } : {}),
    ...(activeFileMap.length ? { activeFileMap } : {}),
    ...(recentTurns.length ? { recentTurns } : {}),
    ...(opts.model ? { model: opts.model } : {}),
  };
  atomicWrite(resolveInside(recallDir, 'CURRENT_STATE.md'), buildCurrentStateMarkdown(result));
  fs.mkdirSync(sessionDir, { recursive: true });
  const entry = [
    `### [${timestamp}] Checkpoint`,
    `- **Summary**: ${cleanSummary}`,
    ...(opts.model ? [`- **Model**: ${opts.model}`] : []),
    ...(nextSteps ? [`- **Next**: ${nextSteps}`] : []),
    ...(modifiedFiles.length ? [`- **Modified**: ${modifiedFiles.join(', ')}`] : referenced.length ? [`- **Referenced**: ${referenced.join(', ')}`] : []),
  ].join('\n');
  const combined = `${existingRaw ? existingRaw.trimEnd() : '# Session Log'}\n\n${entry}\n\n`;
  atomicWrite(logFile, pruneSessionLog(combined, getRetention(recallDir, opts)).content);
  return result;
}

export const initialCurrentStateMarkdown = (): string =>
  `# Project State (Ready)\n\n> **Initialized**: ${today()}\n> **AI AGENTS**: Project initialized. Always prioritize the user's immediate prompt.\n\n## Status\nReady for tasks. No previous work in progress.\n`;
