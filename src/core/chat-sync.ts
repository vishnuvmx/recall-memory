import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { syncAllAgentIntegrations } from './agent.js';
import { recordCheckpoint } from './checkpoint.js';
import { loadConfig } from './config.js';
import { isMemoryExpired, memoriesForFile } from './conflict.js';
import { gitHeadSha, hasGitDir, repoChanges } from './git.js';
import { formatHybridHitsCompact, hybridSearch } from './hybrid-retrieval.js';
import { rebuildIndex } from './index-builder.js';
import { computeGitignoreStatKey, readCachedLandmarks, syncLandmarksIncremental, type FileLandmarks } from './landmarks.js';
import { generateProjectMap } from './mapper.js';
import { computeRecallFilesStatKey, loadAll, loadSearchableMemories, type Memory } from './memory.js';
import { PASSPORT_BLOCK_NAME, computeManifestStatKey, loadFingerprint, saveFingerprint, syncPassport } from './passport.js';
import { findProject } from './project.js';
import { agentRemember } from './service.js';
import { computeMemoriesDigest, getSharedSqliteStore } from './sqlite-store.js';
import type { MemoryType, ProfileTier } from '../schemas/index.js';
import { detectPromptInjection } from '../security/poisoning.js';
import { findSecrets, redactSecrets } from '../security/secrets.js';
import { atomicWrite } from '../utils/fs.js';
import { extractManagedBlock } from '../utils/managed.js';

export interface ParsedChatTurn {
  conversationId?: string;
  model?: string;
  userPrompt: string;
  assistantReply: string;
}

export interface ExtractedInsight {
  title: string;
  text: string;
  type: MemoryType;
  tags: string[];
}

export interface SyncWorkspaceOptions {
  profile?: ProfileTier;
  force?: boolean;
  transcriptPath?: string;
  userPrompt?: string;
  assistantReply?: string;
  note?: string;
  model?: string;
  conversationId?: string;
  allAgents?: boolean;
}

export interface SyncWorkspaceReport {
  root: string;
  passportUpdated: boolean;
  mapUpdated: boolean;
  indexRebuilt: boolean;
  sqliteSynced: boolean;
  chatCheckpointRecorded: boolean;
  insightsSaved: Array<{ id: string; title: string; type: MemoryType; action: 'created' | 'updated' }>;
  agentsSynced?: string[];
}

export interface HookPayload {
  conversationId?: string; workspacePaths?: string[]; transcriptPath?: string; artifactDirectoryPath?: string;
  modelName?: string; lastUserInput?: string; hookEventName?: string; terminationReason?: string;
  executionNum?: number; fullyIdle?: boolean; continuationActive?: boolean;
  session_id?: string; conversation_id?: string; workspace_roots?: string[]; cwd?: string;
  transcript_path?: string; hook_event_name?: string; model?: string; prompt?: string; response?: string;
}

export interface InjectionOptions {
  query?: string; maxTokens?: number; maxChars?: number;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const isSafeLine = (line: string): boolean => !detectPromptInjection(line).isPoisoned && findSecrets(line).length === 0;
const humanizeModelName = (raw?: string): string | undefined => {
  const t = raw?.trim();
  return t && t !== 'auto' ? t.slice(0, 48) : undefined;
};

function stripPromptWrappers(raw: string): string {
  const req = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  const text = req?.[1] ?? raw.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|system-reminder)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|system-reminder)>/gi, '');
  return text.replace(/\s+/g, ' ').trim();
}

function extractMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (typeof p === 'string' ? p : (p as { text?: string })?.text ?? '')).filter(Boolean).join('\n');
}

function readTailUtf8(filePath: string, maxBytes = 98304): string {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return '';
    if (stat.size <= maxBytes) return fs.readFileSync(filePath, 'utf8');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const slice = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, maxBytes, Math.max(0, stat.size - maxBytes)));
      const nl = slice.indexOf('\n');
      return nl >= 0 ? slice.slice(nl + 1) : slice;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function parseTranscriptTail(transcriptPath: string): ParsedChatTurn | null {
  const raw = readTailUtf8(transcriptPath);
  if (!raw.trim()) return null;
  let lastUser = '';
  let lastAssistant = '';
  let model: string | undefined;

  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      for (const obj of JSON.parse(trimmed) as Array<Record<string, unknown>>) {
        const role = String(obj.role ?? obj.type ?? '').toLowerCase();
        const text = extractMessageContent(obj.content ?? (obj.message as Record<string, unknown> | undefined)?.content);
        if (role === 'user' && text.trim()) { lastUser = stripPromptWrappers(text); lastAssistant = ''; }
        else if ((role === 'assistant' || role === 'model') && text.trim()) lastAssistant = text.trim();
      }
      if (lastUser || lastAssistant) return { userPrompt: lastUser, assistantReply: lastAssistant, model };
    } catch { /* fall through */ }
  }

  let anyJsonl = false;
  for (const line of raw.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{') || !l.endsWith('}')) continue;
    try {
      const obj = JSON.parse(l) as Record<string, unknown>;
      anyJsonl = true;
      const msg = obj.message as Record<string, unknown> | undefined;
      if (typeof obj.model === 'string' && obj.model) model = obj.model;
      else if (typeof msg?.model === 'string' && msg.model) model = msg.model;

      const stepType = String(obj.type ?? '');
      const source = String(obj.source ?? '');
      if (stepType === 'USER_INPUT' || source === 'USER_EXPLICIT') {
        const clean = stripPromptWrappers(extractMessageContent(obj.content));
        if (clean) { lastUser = clean; lastAssistant = ''; }
      } else if (stepType === 'PLANNER_RESPONSE' || source === 'MODEL') {
        const text = extractMessageContent(obj.content).trim();
        if (text) lastAssistant = text;
      } else {
        const role = String(obj.role ?? msg?.role ?? obj.type ?? '').toLowerCase();
        const text = extractMessageContent(obj.content ?? msg?.content);
        if (role === 'user' && text.trim()) {
          const clean = stripPromptWrappers(text);
          if (clean && !clean.startsWith('[{"type":"tool_result"')) { lastUser = clean; lastAssistant = ''; }
        } else if ((role === 'assistant' || role === 'model') && text.trim()) {
          lastAssistant = text.trim();
        }
      }
    } catch { /* skip bad line */ }
  }
  if (anyJsonl && (lastUser || lastAssistant)) return { userPrompt: lastUser, assistantReply: lastAssistant, model };

  const u = [...raw.matchAll(/(?:^|\n)(?:##+\s*User|User|Human)\s*:?\s*\n?([\s\S]*?)(?=(?:\n(?:##+\s*(?:Assistant|Model|AI)|Assistant|Model|AI)\s*:?)|$)/gi)];
  const a = [...raw.matchAll(/(?:^|\n)(?:##+\s*(?:Assistant|Model|AI)|Assistant|Model|AI)\s*:?\s*\n?([\s\S]*?)(?=(?:\n(?:##+\s*User|User|Human)\s*:?)|$)/gi)];
  lastUser = stripPromptWrappers(u.at(-1)?.[1] ?? '');
  lastAssistant = (a.at(-1)?.[1] ?? '').trim();
  return lastUser || lastAssistant ? { userPrompt: lastUser, assistantReply: lastAssistant } : null;
}

const INSIGHT_PATTERNS: Array<{ re: RegExp; type: MemoryType; tag: string }> = [
  { re: /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}(?:Architectural\s+Decision|Decision)\*{0,2}\s*:\s*([^\n]{20,300})/gi, type: 'decision', tag: 'chat-decision' },
  { re: /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}(?:Architecture\s+Rule|Convention|Invariant|Project\s+Rule)\*{0,2}\s*:\s*([^\n]{20,300})/gi, type: 'convention', tag: 'chat-convention' },
  { re: /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}(?:Root\s+Cause|Bugfix|Bug\s+Fix)\*{0,2}\s*:\s*([^\n]{20,300})/gi, type: 'bugfix', tag: 'chat-bugfix' },
  { re: /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}(?:Failed\s+Approach|Dead\s+End)\*{0,2}\s*:\s*([^\n]{20,300})/gi, type: 'failed_approach', tag: 'chat-lesson' },
  { re: /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}(?:Lesson\s+Learned|Key\s+Takeaway)\*{0,2}\s*:\s*([^\n]{20,300})/gi, type: 'lesson', tag: 'chat-lesson' },
  { re: /(?:^|[.!?\n]\s*)((?:We\s+decided\s+to|Architectural\s+invariant\s+is\s+to)\s+[^.!?\n]{20,220}\.)/gi, type: 'decision', tag: 'chat-decision' },
  { re: /(?:^|[.!?\n]\s*)((?:Never|Always)\s+(?:store|commit|mutate|bypass|use|run)\s+[^.!?\n]{18,200}\.)/gi, type: 'convention', tag: 'chat-convention' },
];

export function extractDurableInsights(userPrompt: string, assistantReply: string): ExtractedInsight[] {
  const insights: ExtractedInsight[] = [];
  const seen = new Set<string>();
  const combined = `${userPrompt}\n${assistantReply}`;
  for (const pat of INSIGHT_PATTERNS) {
    pat.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pat.re.exec(combined)) !== null) {
      const clean = (m[1] ?? '').replace(/\s+/g, ' ').trim();
      if (clean.length < 20 || clean.length > 350 || clean.endsWith('?') || !isSafeLine(clean)) continue;
      const plain = clean.replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_~]+/g, '').trim();
      const clause = plain.split(/[.;:—–]/)[0]?.trim() ?? plain;
      const title = (clause.length >= 12 ? clause : plain).slice(0, 72).trim();
      const key = `${pat.type}:${title.toLowerCase()}`;
      if (!title || seen.has(key)) continue;
      seen.add(key);
      insights.push({ title, text: clean, type: pat.type, tags: [pat.tag, 'auto-chat'] });
      if (insights.length >= 4) return insights;
    }
  }
  return insights;
}

export function extractWorkspaceFileReferences(root: string, text: string): string[] {
  if (!text) return [];
  const rootAbs = path.resolve(root);
  const matches = text.match(/\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}\b|\b(?:package\.json|tsconfig\.json|Cargo\.toml|pyproject\.toml|go\.mod|AGENTS\.md|README\.md)\b/g) ?? [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const candidate of matches) {
    const rel = candidate.replace(/^\/+/, '');
    if (rel.startsWith('.recall/') || rel.startsWith('node_modules/') || seen.has(rel)) continue;
    try {
      const full = path.resolve(rootAbs, rel);
      if (full.startsWith(rootAbs) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        seen.add(rel);
        found.push(rel);
        if (found.length >= 10) break;
      }
    } catch { /* ignore */ }
  }
  return found;
}

function summarizeChatTurn(userPrompt: string, assistantReply: string, model?: string): string {
  const u = redactSecrets(stripPromptWrappers(userPrompt)).redacted.replace(/\s+/g, ' ').trim();
  const a = redactSecrets(assistantReply).redacted.split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim())
    .find((l) => l.length >= 16 && !l.startsWith('```') && !l.startsWith('>')) ?? '';
  const pfx = model ? `[${model}] ` : '';
  const su = u.length > 180 ? `${u.slice(0, 177)}...` : u;
  const sa = a.length > 220 ? `${a.slice(0, 217)}...` : a;
  if (su && sa) return `${pfx}Chat: "${su}" — ${sa}`;
  if (su) return `${pfx}Chat: "${su}"`;
  return sa ? `${pfx}Chat response: ${sa}` : '';
}

export function syncWorkspace(start: string, opts: SyncWorkspaceOptions = {}): SyncWorkspaceReport {
  const p = findProject(start);
  if (!p.initialized) {
    return { root: p.root, passportUpdated: false, mapUpdated: false, indexRebuilt: false, sqliteSynced: false, chatCheckpointRecorded: false, insightsSaved: [] };
  }

  const { root, recallDir } = p;
  let profile: ProfileTier = opts.profile ?? 'standard';
  if (!opts.profile) {
    try { profile = loadConfig(recallDir).profile ?? 'standard'; } catch { profile = 'standard'; }
  }

  let userPrompt = opts.userPrompt ? stripPromptWrappers(opts.userPrompt) : '';
  let assistantReply = opts.assistantReply?.trim() ?? '';
  let model = humanizeModelName(opts.model);
  if (opts.transcriptPath) {
    const parsed = parseTranscriptTail(opts.transcriptPath);
    if (parsed) {
      userPrompt ||= parsed.userPrompt;
      assistantReply ||= parsed.assistantReply;
      model ||= humanizeModelName(parsed.model);
    }
  }
  if (opts.note?.trim()) userPrompt = userPrompt ? `${userPrompt}\n${opts.note.trim()}` : opts.note.trim();

  const insightsSaved: SyncWorkspaceReport['insightsSaved'] = [];
  if (userPrompt || assistantReply) {
    for (const item of extractDurableInsights(userPrompt, assistantReply)) {
      try {
        const res = agentRemember(root, { ...item, sources: ['local-chat-sync'], status: 'proposed', confidence: 0.65 });
        insightsSaved.push({ id: res.memory.id, title: res.memory.title, type: res.memory.type, action: res.action });
      } catch { /* ignore validation rejection */ }
    }
  }

  const fpBefore = loadFingerprint(recallDir);
  const isGitRepo = hasGitDir(root);
  const allDirty = isGitRepo ? (repoChanges(root, { includeRenameOriginals: true }) ?? []) : [];
  const modifiedFiles = allDirty.slice(0, 20);
  const referencedFiles = userPrompt || assistantReply ? extractWorkspaceFileReferences(root, `${userPrompt}\n${assistantReply}`) : [];

  const gitHead = isGitRepo ? (gitHeadSha(root) ?? undefined) : undefined;
  const gitignoreStat = computeGitignoreStatKey(root);
  const cachedCode = isGitRepo && gitHead && fpBefore.gitHead === gitHead && fpBefore.gitignoreStatKey === gitignoreStat && !opts.force
    ? readCachedLandmarks(recallDir, 1, Number.POSITIVE_INFINITY, 16)
    : null;
  let exportedSurfaceChanged = false;
  let codeFiles: FileLandmarks[];
  const gitToSync = [...new Set([...allDirty, ...(fpBefore.lastModifiedFiles ?? [])])];
  if (cachedCode && gitToSync.length === 0) {
    codeFiles = cachedCode;
  } else {
    const inc = syncLandmarksIncremental(root, recallDir, {
      ...(cachedCode ? { changedFiles: gitToSync } : {}),
      minLines: 1, maxFiles: Number.POSITIVE_INFINITY, maxSymbols: 16,
    });
    codeFiles = inc.files;
    exportedSurfaceChanged = inc.exportedSurfaceChanged;
  }

  let chatCheckpointRecorded = false;
  let nextTurnHash = fpBefore.lastChatTurnHash;
  let nextConvId = fpBefore.lastConversationId;
  if (modifiedFiles.length || referencedFiles.length || opts.note?.trim()) {
    const turnDigest = sha256(`${opts.conversationId ?? ''}\0${modifiedFiles.join(',')}\0${referencedFiles.join(',')}\0${userPrompt}\0${assistantReply.slice(0, 400)}`);
    if (fpBefore.lastChatTurnHash !== turnDigest) {
      const summary = userPrompt || assistantReply ? summarizeChatTurn(userPrompt, assistantReply, model) : undefined;
      if (summary || modifiedFiles.length) {
        const cp = recordCheckpoint(root, recallDir, summary, { auto: true, model, referencedFiles, precomputedModifiedFiles: modifiedFiles, conversationId: opts.conversationId });
        chatCheckpointRecorded = !cp.skipped;
        nextTurnHash = turnDigest;
        if (opts.conversationId) nextConvId = opts.conversationId;
      }
    }
  }

  const memStatKey = computeRecallFilesStatKey(recallDir);
  const memoriesChanged = Boolean(opts.force) || insightsSaved.length > 0 || fpBefore.memoriesStatKey !== memStatKey || !fs.existsSync(path.join(recallDir, 'INDEX.md'));
  let indexRebuilt = false;
  let sqliteSynced = false;
  let searchable: Memory[] | undefined;
  let nextMemHash = fpBefore.memoriesHash;
  if (memoriesChanged) {
    const loaded = loadAll(recallDir);
    rebuildIndex(recallDir, loaded);
    indexRebuilt = true;
    searchable = loadSearchableMemories(recallDir, loaded);
    nextMemHash = computeMemoriesDigest(searchable);
    try { sqliteSynced = getSharedSqliteStore(recallDir).ensureSynced(searchable, memStatKey); } catch { /* node:sqlite unavailable */ }
  }

  const manifestStat = computeManifestStatKey(root);
  let passportUpdated = false;
  let nextPassHash = fpBefore.passportHash;
  if (opts.force || exportedSurfaceChanged || memoriesChanged || fpBefore.manifestStatKey !== manifestStat || !fs.existsSync(path.join(recallDir, 'PASSPORT.md'))) {
    const mems = searchable ?? loadSearchableMemories(recallDir);
    const res = syncPassport(root, recallDir, { profile, force: opts.force, memories: mems, preloadedFiles: codeFiles });
    passportUpdated = res.updated;
    nextPassHash = res.passportHash;
    nextMemHash = computeMemoriesDigest(mems);
  }

  let mapUpdated = false;
  if (opts.force) { generateProjectMap(root, recallDir, profile, codeFiles); mapUpdated = true; }

  const nextFp = {
    ...fpBefore,
    passportHash: nextPassHash,
    memoriesHash: nextMemHash,
    memoriesStatKey: memStatKey,
    manifestStatKey: manifestStat,
    gitignoreStatKey: gitignoreStat,
    gitHead,
    lastModifiedFiles: allDirty.length ? allDirty : undefined,
    lastChatTurnHash: nextTurnHash,
    lastConversationId: nextConvId,
  };
  if (JSON.stringify(fpBefore) !== JSON.stringify({ ...nextFp, version: fpBefore.version })) {
    saveFingerprint(recallDir, nextFp);
  }

  const agentsSynced = opts.allAgents ? syncAllAgentIntegrations(root, { createMissing: true }) : undefined;
  return { root, passportUpdated, mapUpdated, indexRebuilt, sqliteSynced, chatCheckpointRecorded, insightsSaved, ...(agentsSynced ? { agentsSynced } : {}) };
}

async function readStdinNonBlocking(timeoutMs = 150): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const maxBytes = 262144;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData).removeListener('end', finish).removeListener('error', finish);
      try { process.stdin.pause(); } catch { /* ignore */ }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer | string): void => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (total < maxBytes) { chunks.push(b.subarray(0, maxBytes - total)); total += b.length; }
      if (total >= maxBytes) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', onData).on('end', finish).on('error', finish);
    try { process.stdin.resume(); } catch { finish(); }
  });
}

function summarizeUnsyncedMemories(memories: Memory[], passportText: string): string[] {
  const lowerPassport = passportText.toLowerCase();
  const lines: string[] = [];
  for (const m of memories) {
    if (m.id.startsWith('doc_')) {
      for (const raw of m.body.split(/\r?\n/)) {
        const bullet = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(raw.trim())?.[1]?.trim();
        if (!bullet || bullet.startsWith('(Add ') || bullet.includes('[INDEX.md]') || !isSafeLine(bullet)) continue;
        if (!lowerPassport.includes(bullet.slice(0, 48).toLowerCase())) lines.push(`- ${bullet.length > 160 ? `${bullet.slice(0, 157)}...` : bullet}`);
      }
      continue;
    }
    if (passportText.includes(`(${m.id})`) || lowerPassport.includes(m.title.trim().toLowerCase())) continue;
    const first = m.body.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#') && !l.startsWith('---')) ?? '';
    const body = first.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
    const short = body.length > 140 ? `${body.slice(0, 137)}...` : body;
    const line = short && short.toLowerCase() !== m.title.toLowerCase() ? `- **[${m.type}] ${m.title}**: ${short} _(${m.id})_` : `- **[${m.type}] ${m.title}** _(${m.id})_`;
    if (isSafeLine(line)) lines.push(line);
  }
  return lines.slice(0, 10);
}

export function buildSanitizedInjectionContext(start: string, opts: InjectionOptions = {}): string {
  const p = findProject(start);
  if (!p.initialized) return '';
  const { recallDir } = p;
  let budget = 550;
  let injectionMode: 'direct' | 'advisory' = 'direct';
  try {
    const cfgRaw = JSON.parse(fs.readFileSync(path.join(recallDir, 'config.json'), 'utf8')) as { injectionBudgetTokens?: unknown; injectionMode?: unknown };
    if (opts.maxTokens === undefined && typeof cfgRaw.injectionBudgetTokens === 'number' && Number.isInteger(cfgRaw.injectionBudgetTokens) && cfgRaw.injectionBudgetTokens > 0 && cfgRaw.injectionBudgetTokens <= 4000) {
      budget = cfgRaw.injectionBudgetTokens;
    }
    if (cfgRaw.injectionMode === 'advisory' || cfgRaw.injectionMode === 'direct') {
      injectionMode = cfgRaw.injectionMode;
    }
  } catch { /* default */ }
  const maxTokens = opts.maxTokens ?? budget;
  const maxChars = Math.min(opts.maxChars ?? maxTokens * 4, maxTokens * 4);
  if (injectionMode === 'advisory') {
    const dirty = hasGitDir(p.root) ? (repoChanges(p.root) ?? []).filter((f) => !f.startsWith('.recall/')).slice(0, 5) : [];
    const lines = [
      'Recall project memory is initialized in `.recall/`.',
      'Query on demand: `recall context "<topic>"`, `recall context --file <path>`, or `recall where <symbol>`.',
      'Read `.recall/PASSPORT.md` for architecture and `.recall/CURRENT_STATE.md` for prior session state.',
    ];
    if (dirty.length) lines.push(`Dirty files: ${dirty.filter(isSafeLine).map((f) => `\`${f}\``).join(', ')}`);
    return lines.join('\n').slice(0, maxChars);
  }
  const query = opts.query ? stripPromptWrappers(opts.query).trim() : '';
  const liveDirty = hasGitDir(p.root) ? (repoChanges(p.root) ?? []).filter((f) => !f.startsWith('.recall/')).slice(0, 12) : [];
  const passportPath = path.join(recallDir, 'PASSPORT.md');
  const currentStatePath = path.join(recallDir, 'CURRENT_STATE.md');
  const statTag = (f: string, label: string): string => {
    try { const st = fs.statSync(f); return `${st.size}:${Math.floor(st.mtimeMs)}`; } catch { return label; }
  };
  const stateKey = `${statTag(passportPath, 'no-p')}|${statTag(currentStatePath, 'no-cs')}|${computeRecallFilesStatKey(recallDir)}|${liveDirty.join(',')}`;
  const cachePath = path.join(recallDir, '.cache', 'injection-cache.json');
  const fp = loadFingerprint(recallDir);
  const makeKey = (memHash: string): string => sha256(`v6\0${stateKey}\0${memHash}\0${query.toLowerCase()}\0${maxChars}`);
  const fastKey = fp.memoriesHash ? makeKey(fp.memoriesHash) : undefined;

  const readCache = (field: 'fastKey' | 'key', val?: string): string | null => {
    if (!val) return null;
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, unknown>;
      return cached[field] === val && typeof cached.context === 'string' ? cached.context : null;
    } catch { return null; }
  };
  const fastHit = readCache('fastKey', fastKey);
  if (fastHit !== null) return fastHit;

  const safeActive: Memory[] = [];
  const unsafeTitles = new Set<string>();
  let proposedCount = 0;
  for (const m of loadSearchableMemories(recallDir)) {
    if (m.status === 'proposed') proposedCount++;
    if (m.status !== 'active' || m.deprecated || isMemoryExpired(m) || !isSafeLine(`${m.title}\n${m.body}`)) {
      unsafeTitles.add(m.title.trim().toLowerCase());
    } else safeActive.push(m);
  }
  const cacheKey = makeKey(computeMemoriesDigest(safeActive));
  const hit = readCache('key', cacheKey);
  if (hit !== null) return hit;

  const trimBlock = (text: string, limit: number): string => {
    const clean = text.trim();
    if (!clean || limit <= 0) return '';
    if (clean.length <= limit) return clean;
    const isHeadingLine = (line: string): boolean => /^#{1,6}\s/.test(line.trim());
    const firstNl = clean.indexOf('\n');
    const firstLine = firstNl === -1 ? clean : clean.slice(0, firstNl);
    if (limit < 48) {
      if (isHeadingLine(firstLine)) return '';
      return clean.slice(0, limit).trimEnd();
    }
    const cut = clean.slice(0, limit - 16);
    const nl = cut.lastIndexOf('\n');
    if (isHeadingLine(firstLine) && (nl === -1 || nl <= firstNl)) {
      const bodyStart = firstNl === -1 ? clean.length : firstNl + 1;
      const body = clean.slice(bodyStart).trim();
      const bodyBudget = limit - firstLine.length - 5;
      if (!body || bodyBudget < 20) return '';
      const slice = body.slice(0, bodyBudget);
      const comma = slice.lastIndexOf(', ');
      const space = slice.lastIndexOf(' ');
      const end = comma > 20 ? comma : space > 20 ? space : slice.length;
      return `${firstLine}\n${slice.slice(0, end).trimEnd()}...`;
    }
    const trimmed = cut.slice(0, nl > 0 ? nl : cut.length).trimEnd();
    const lines = trimmed.split('\n').filter((l) => l.trim());
    if (lines.length === 1 && isHeadingLine(lines[0]!)) return '';
    return `${trimmed}\n...[truncated]`;
  };

  let cleanedPassport = '';
  let passportLines: string[] = [];
  if (fs.existsSync(passportPath)) {
    try {
      const raw = fs.readFileSync(passportPath, 'utf8');
      const block = extractManagedBlock(raw, PASSPORT_BLOCK_NAME) ?? raw.trim();
      cleanedPassport = block.split('\n').filter((line) => {
        if (!line.trim()) return true;
        if (!isSafeLine(line)) return false;
        const lower = line.toLowerCase();
        return ![...unsafeTitles].some((t) => t.length >= 6 && lower.includes(t));
      }).join('\n').trim();
      if (cleanedPassport) passportLines = [cleanedPassport];
    } catch { /* ignore */ }
  }
  const unsyncedLines = cleanedPassport && safeActive.length ? summarizeUnsyncedMemories(safeActive, cleanedPassport) : [];
  if (unsyncedLines.length) passportLines.push('', '## Active Project Rules & Memories', ...unsyncedLines);

  const readCsSection = (rawCs: string, marker: string, prefix?: string, limit = 8): string[] => {
    const idx = rawCs.indexOf(marker);
    if (idx === -1) return [];
    const out: string[] = [];
    for (const line of rawCs.slice(idx + marker.length).split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('## ')) break;
      if (!t || (prefix && !t.startsWith(prefix))) continue;
      if (isSafeLine(t)) out.push(t);
      if (out.length >= limit) break;
    }
    return out;
  };

  let mapLines: string[] = [];
  let recentCtxLines: string[] = [];
  if (fs.existsSync(currentStatePath)) {
    try {
      const rawCs = fs.readFileSync(currentStatePath, 'utf8');
      mapLines = readCsSection(rawCs, '## Active Working Files & Symbol Map (Skip File Discovery)', '- `', 8);
      const prevProg = readCsSection(rawCs, '## Previous Progress', undefined, 1)
        .filter((l) => l !== 'Ready for tasks. No previous work in progress.');
      const priorTurns = readCsSection(rawCs, '## Recent Turns', '- ', 2);
      recentCtxLines = [...prevProg.map((l) => `- ${l}`), ...priorTurns];
    } catch { /* ignore */ }
  }

  // Reserve bounded slots for dynamic handoff sections first so a full 4,200-char PASSPORT.md
  // never starves live edits, recent turns, symbol map, memory hits, or pending proposal count.
  const dirtyMemoryIds = new Set<string>();
  const dirtyMemoryLines: string[] = [];
  if (liveDirty.length && safeActive.length) {
    for (const f of liveDirty.slice(0, 6)) {
      for (const m of memoriesForFile(safeActive, f)) {
        if (m.id.startsWith('doc_') || dirtyMemoryIds.has(m.id)) continue;
        dirtyMemoryIds.add(m.id);
        dirtyMemoryLines.push(`- \`${f}\`: **${m.title}** _(${m.id})_`);
        if (dirtyMemoryLines.length >= 3) break;
      }
      if (dirtyMemoryLines.length >= 3) break;
    }
  }
  const activeMapRaw = mapLines.length ? ['## Active Working Files & Symbol Map (Skip File Discovery)', ...mapLines].join('\n') : '';
  const recentRaw = recentCtxLines.length ? ['## Recent Session Context', ...recentCtxLines].join('\n') : '';
  const dirtyRaw = liveDirty.length
    ? ['## Uncommitted Changes (Live Workspace)', ...liveDirty.filter(isSafeLine).map((f) => `- \`${f}\``), ...dirtyMemoryLines].join('\n')
    : '';
  const pendingRaw = proposedCount > 0 ? `Pending review: ${proposedCount} proposed memory item(s) — run \`recall review\` to approve or archive.` : '';

  const coreModulesIdx = cleanedPassport.indexOf('## 4. Core Modules & Exported Surface');
  const coreModuleNames = coreModulesIdx === -1
    ? []
    : cleanedPassport
        .slice(coreModulesIdx)
        .split(/\r?\n/)
        .map((l) => /^-\s+`([^`]+)`/.exec(l.trim())?.[1])
        .filter((x): x is string => Boolean(x))
        .slice(0, 12);
  const coreModulesRaw = coreModuleNames.length ? `## Core Modules\n${coreModuleNames.map((f) => `\`${f}\``).join(', ')}` : '';

  const pendingBlock = trimBlock(pendingRaw, Math.min(110, Math.floor(maxChars * 0.12)));
  const dirtyBlock = trimBlock(dirtyRaw, Math.min(260, Math.floor(maxChars * 0.14)));
  const recentBlock = trimBlock(recentRaw, Math.min(340, Math.floor(maxChars * 0.18)));
  const activeMapBlock = trimBlock(activeMapRaw, Math.min(340, Math.floor(maxChars * 0.18)));
  const memCap = Math.min(440, Math.floor(maxChars * 0.22));
  const passportRaw = passportLines.join('\n').trim();
  const coreReserve = Math.min(220, Math.floor(maxChars * 0.12));
  const nonMemTailLen = [activeMapBlock, recentBlock, dirtyBlock, pendingBlock].filter(Boolean).reduce((sum, b) => sum + b.length + 2, 0);
  const visiblePassportLower = passportRaw.slice(0, Math.max(0, maxChars - nonMemTailLen - memCap)).replace(/\s+/g, ' ').toLowerCase();

  let rawHits: ReturnType<typeof hybridSearch> = [];
  let memoryBlock = '';
  if (query && safeActive.length) {
    let store;
    try { store = getSharedSqliteStore(recallDir); store.ensureSynced(safeActive); } catch { store = undefined; }
    rawHits = hybridSearch(safeActive, query, { limit: 6, includeProposed: false, includeArchived: false, includeSuperseded: false, sqliteStore: store });
    const uniqueHits = rawHits.filter((h) => {
      const normExcerpt = h.excerpt.replace(/^(?:[-*]|\d+\.)\s+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
      return normExcerpt.length < 24 || !visiblePassportLower.includes(normExcerpt.slice(0, 48));
    }).slice(0, 4);
    if (uniqueHits.length) {
      memoryBlock = `## Relevant Active Memory\n${formatHybridHitsCompact(uniqueHits, 420, 105)}`;
    }
  } else if (!passportLines.length && !mapLines.length && safeActive.length) {
    const fb = safeActive.slice(0, 8);
    memoryBlock = ['# Project Memory (Sanitized Active Rules)', ...fb.map((m) => `- **[${m.type}] ${m.title}** (\`.recall/${m.file}\`)`)].join('\n');
  }

  let memBlock = trimBlock(memoryBlock, memCap);
  const includeModulesCompact = (pb: string): string =>
    coreModulesRaw && !pb.includes('## 4. Core Modules & Exported Surface') ? trimBlock(coreModulesRaw, coreReserve) : '';
  let tailBlocks = [activeMapBlock, memBlock, recentBlock, dirtyBlock, pendingBlock].filter(Boolean);
  let tailLen = tailBlocks.reduce((sum, b) => sum + b.length + 2, 0);
  let passportBlock = passportRaw ? trimBlock(passportRaw, Math.max(0, maxChars - tailLen - (coreModulesRaw ? coreReserve + 2 : 0))) : '';
  let modulesBlock = includeModulesCompact(passportBlock);

  if (rawHits.length && passportBlock) {
    const finalPassportLower = passportBlock.replace(/\s+/g, ' ').toLowerCase();
    const filteredHits = rawHits.filter((h) => {
      const normExcerpt = h.excerpt.replace(/^(?:[-*]|\d+\.)\s+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
      return normExcerpt.length < 24 || !finalPassportLower.includes(normExcerpt.slice(0, 48));
    }).slice(0, 4);
    const nextMemRaw = filteredHits.length ? `## Relevant Active Memory\n${formatHybridHitsCompact(filteredHits, 420, 105)}` : '';
    const nextMemBlock = trimBlock(nextMemRaw, memCap);
    if (nextMemBlock !== memBlock) {
      memBlock = nextMemBlock;
      tailBlocks = [activeMapBlock, memBlock, recentBlock, dirtyBlock, pendingBlock].filter(Boolean);
      tailLen = tailBlocks.reduce((sum, b) => sum + b.length + 2, 0);
      passportBlock = passportRaw ? trimBlock(passportRaw, Math.max(0, maxChars - tailLen - (coreModulesRaw ? coreReserve + 2 : 0))) : '';
      modulesBlock = includeModulesCompact(passportBlock);
    }
  }

  const ordered = [passportBlock, modulesBlock, ...tailBlocks].filter(Boolean).join('\n\n');
  const seen = new Set<string>();
  let output = ordered.split(/\r?\n/).filter((line) => {
    const k = line.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!k || k === '...[truncated]') return true;
    return !seen.has(k) && (seen.add(k), true);
  }).join('\n').trim();
  if (output.length > maxChars) {
    const cut = output.slice(0, maxChars - 16);
    const nl = cut.lastIndexOf('\n');
    output = `${cut.slice(0, nl > 0 ? nl : cut.length).trimEnd()}\n...[capped]`;
  }
  const finalCheck = detectPromptInjection(output);
  if (finalCheck.isPoisoned) output = finalCheck.neutralizedText;
  output = redactSecrets(output).redacted;

  const memSectionMatch = /## Relevant Active Memory\n([\s\S]*?)(?:\n## |$)/.exec(output);
  const renderedMemCount = memSectionMatch
    ? (memSectionMatch[1] ?? '').split('\n').filter((l) => l.startsWith('- ')).length
    : output.includes('# Project Memory (Sanitized Active Rules)')
      ? output.split('\n').filter((l) => l.startsWith('- ')).length
      : 0;

  try {
    const metrics = {
      assembledAt: new Date().toISOString(),
      chars: output.length,
      estimatedTokens: Math.ceil(output.length / 4),
      evidenceRetrieved: 0,
      memoryRetrieved: renderedMemCount,
      budgetTokens: maxTokens,
    };
    atomicWrite(cachePath, `${JSON.stringify({ key: cacheKey, fastKey, context: output, metrics }, null, 2)}\n`);
  } catch { /* non-fatal */ }
  return output;
}

function buildPromptRecallContext(start: string, query: string, maxTokens = 200): string {
  const cleanQuery = stripPromptWrappers(query).trim();
  if (!cleanQuery) return '';
  const p = findProject(start);
  if (!p.initialized) return '';
  const safeActive = loadSearchableMemories(p.recallDir).filter(
    (m) => m.status === 'active' && !m.deprecated && !isMemoryExpired(m) && isSafeLine(`${m.title}\n${m.body}`),
  );
  if (!safeActive.length) return '';
  let store;
  try { store = getSharedSqliteStore(p.recallDir); store.ensureSynced(safeActive); } catch { store = undefined; }
  const hits = hybridSearch(safeActive, cleanQuery, { limit: 3, includeProposed: false, includeArchived: false, includeSuperseded: false, sqliteStore: store });
  if (!hits.length) return '';
  const maxChars = maxTokens * 4;
  let output = `## Relevant Project Memory\n${formatHybridHitsCompact(hits, maxChars - 32, maxTokens)}`;
  const check = detectPromptInjection(output);
  if (check.isPoisoned) output = check.neutralizedText;
  return redactSecrets(output).redacted.slice(0, maxChars);
}

export function processLifecycleHookInput(rawStdin: string, fallbackCwd = process.cwd()): string {
  const trimmed = typeof rawStdin === 'string' ? rawStdin.trim() : '';
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return '{}';
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return '{}'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';

  const pl = parsed as HookPayload;
  const startDir =
    (Array.isArray(pl.workspacePaths) ? str(pl.workspacePaths[0]) : undefined) ||
    (Array.isArray(pl.workspace_roots) ? str(pl.workspace_roots[0]) : undefined) ||
    str(pl.cwd) || fallbackCwd;
  const agyEvent = str(pl.hookEventName) ?? '';
  const claudeEvent = str(pl.hook_event_name) ?? '';
  const eventName = agyEvent || claudeEvent;
  const isAgy = Boolean(agyEvent) || (!claudeEvent && (Array.isArray(pl.workspacePaths) || typeof pl.conversationId === 'string' || typeof pl.artifactDirectoryPath === 'string' || typeof pl.terminationReason === 'string' || typeof pl.executionNum === 'number'));
  const conversationId = str(pl.conversationId) || str(pl.session_id) || str(pl.conversation_id);

  if (eventName === 'UserPromptSubmit') {
    try {
      const promptQuery = str(pl.prompt) || str(pl.lastUserInput) || '';
      const additionalContext = buildPromptRecallContext(startDir, promptQuery);
      if (!additionalContext) return '{}';
      return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } });
    } catch { return '{}'; }
  }

  if (eventName === 'SessionStart' || eventName === 'PreInvocation') {
    try {
      const additionalContext = buildSanitizedInjectionContext(startDir, { query: str(pl.prompt) || str(pl.lastUserInput) });
      if (!additionalContext) return '{}';
      return isAgy
        ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: additionalContext } }] })
        : JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } });
    } catch { return '{}'; }
  }

  const isAgyStop = (isAgy && eventName.toLowerCase() === 'stop') || typeof pl.terminationReason === 'string' || typeof pl.executionNum === 'number';
  const hasSignal = eventName.toLowerCase() === 'stop' || isAgyStop || typeof pl.transcriptPath === 'string' || typeof pl.transcript_path === 'string' || typeof pl.lastUserInput === 'string' || typeof pl.prompt === 'string' || typeof pl.response === 'string';
  if (!hasSignal) return '{}';

  try {
    syncWorkspace(startDir, {
      transcriptPath: str(pl.transcriptPath) || str(pl.transcript_path),
      userPrompt: str(pl.lastUserInput) || str(pl.prompt),
      assistantReply: str(pl.response),
      model: str(pl.modelName) || str(pl.model),
      conversationId,
    });
  } catch { /* never break agent loop */ }
  return isAgyStop ? JSON.stringify({ decision: 'stop' }) : '{}';
}

export async function runLifecycleHook(fallbackCwd = process.cwd()): Promise<string> {
  return processLifecycleHookInput(await readStdinNonBlocking(), fallbackCwd);
}
