import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { readCachedLandmarks, scanLandmarks, type FileLandmarks } from './landmarks.js';
import { loadSearchableMemories, type Memory } from './memory.js';
import { computeMemoriesDigest } from './sqlite-store.js';
import type { ProfileTier } from '../schemas/index.js';
import { atomicWrite, resolveInside } from '../utils/fs.js';
import { applyManagedBlock } from '../utils/managed.js';

export const PASSPORT_BLOCK_NAME = 'recall:passport';
const FINGERPRINT_VERSION = 1;
const MANIFEST_FILES = ['package.json', 'tsconfig.json', 'Cargo.toml', 'pyproject.toml', 'requirements.txt', 'go.mod', 'pubspec.yaml', 'README.md'];

export interface WorkspaceFingerprint {
  version: number;
  passportHash?: string;
  mapHash?: string;
  memoriesHash?: string;
  memoriesStatKey?: string;
  manifestStatKey?: string;
  gitignoreStatKey?: string;
  gitHead?: string;
  lastModifiedFiles?: string[];
  lastChatTurnHash?: string;
  lastConversationId?: string;
}

export interface ProjectIdentity {
  name: string;
  purpose: string;
  stack: string[];
  dependencies: string[];
  scripts: Array<{ name: string; cmd: string }>;
}

export interface PassportSyncResult {
  file: string;
  updated: boolean;
  passportHash: string;
  tokensEstimate: number;
}

export function computeManifestStatKey(root: string): string {
  const parts: string[] = [];
  for (const name of MANIFEST_FILES) {
    try {
      const st = fs.statSync(path.join(root, name));
      parts.push(`${name}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch { /* missing */ }
  }
  return parts.join('|');
}

const fingerprintPath = (recallDir: string): string => path.join(recallDir, '.cache', 'fingerprint.json');

export function loadFingerprint(recallDir: string): WorkspaceFingerprint {
  try {
    const parsed = JSON.parse(fs.readFileSync(fingerprintPath(recallDir), 'utf8')) as WorkspaceFingerprint;
    return parsed.version === FINGERPRINT_VERSION ? parsed : { version: FINGERPRINT_VERSION };
  } catch {
    return { version: FINGERPRINT_VERSION };
  }
}

export function saveFingerprint(recallDir: string, next: WorkspaceFingerprint): void {
  try {
    atomicWrite(fingerprintPath(recallDir), `${JSON.stringify({ ...next, version: FINGERPRINT_VERSION }, null, 2)}\n`);
  } catch { /* non-fatal */ }
}

function readSafe(filePath: string, maxBytes = 65536): string {
  try {
    if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) return '';
    const stat = fs.statSync(filePath);
    if (stat.size <= maxBytes) return fs.readFileSync(filePath, 'utf8');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, maxBytes, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function extractReadmeSummary(root: string): string {
  const raw = readSafe(path.join(root, 'README.md'), 8192).replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ');
  if (!raw) return '';
  const paragraphs: string[] = [];
  let cur: string[] = [];
  const flush = (): void => {
    if (!cur.length) return;
    const joined = cur.join(' ').replace(/\s+/g, ' ').trim();
    if (joined.length >= 25) paragraphs.push(joined);
    cur = [];
  };
  for (const rawLine of raw.split('\n')) {
    const l = rawLine.trim();
    if (!l || /^(?:#|!\[|\[!\[|\||---|```|- \[)|^\[[^\]]+\]\([^)]+\)\s*[•·|]/.test(l)) { flush(); continue; }
    const clean = l.replace(/^>\s*(\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])?\s*/i, '').trim();
    if (clean) cur.push(clean);
  }
  flush();
  const best = paragraphs.find((p) => !/^status:\s*alpha/i.test(p)) ?? paragraphs[0] ?? '';
  return best.length > 240 ? `${best.slice(0, 237)}...` : best;
}

export function extractProjectIdentity(root: string): ProjectIdentity {
  let name = path.basename(root);
  let purpose = '';
  const stack: string[] = [];
  const dependencies: string[] = [];
  const scripts: Array<{ name: string; cmd: string }> = [];

  const pkgRaw = readSafe(path.join(root, 'package.json'));
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as {
        name?: string; description?: string; type?: string; engines?: Record<string, string>;
        dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string>;
      };
      if (pkg.name) name = pkg.name;
      if (pkg.description) purpose = pkg.description.trim();
      const nodeVer = pkg.engines?.node ? `Node.js ${pkg.engines.node}` : 'Node.js';
      stack.push(pkg.type === 'module' ? `${nodeVer} (ESM)` : nodeVer);
      if (pkg.devDependencies?.typescript || fs.existsSync(path.join(root, 'tsconfig.json'))) stack.push('TypeScript');
      dependencies.push(...Object.keys(pkg.dependencies ?? {}).slice(0, 15));
      const prio = ['build', 'typecheck', 'test', 'lint', 'dev', 'start', 'sync', 'bench'];
      const entries = Object.entries(pkg.scripts ?? {}).sort((a, b) => {
        const ia = prio.indexOf(a[0]);
        const ib = prio.indexOf(b[0]);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a[0].localeCompare(b[0]);
      });
      for (const [k, v] of entries.slice(0, 8)) {
        if (k !== 'prepare' && k !== 'prepublishOnly' && !k.startsWith('pre') && !k.startsWith('post')) {
          scripts.push({ name: `npm run ${k}`, cmd: v });
        }
      }
    } catch { /* ignore */ }
  }

  const cargoRaw = readSafe(path.join(root, 'Cargo.toml'));
  if (cargoRaw) {
    stack.push('Rust (Cargo)');
    const mn = /^\s*name\s*=\s*"([^"]+)"/m.exec(cargoRaw)?.[1];
    const md = /^\s*description\s*=\s*"([^"]+)"/m.exec(cargoRaw)?.[1];
    if (mn && name === path.basename(root)) name = mn;
    if (md && !purpose) purpose = md;
    scripts.push({ name: 'cargo check', cmd: 'typecheck & borrow-check' }, { name: 'cargo test', cmd: 'run test suite' });
  }
  const pyRaw = readSafe(path.join(root, 'pyproject.toml'));
  if (pyRaw || fs.existsSync(path.join(root, 'requirements.txt'))) {
    stack.push('Python');
    const mn = /^\s*name\s*=\s*"([^"]+)"/m.exec(pyRaw)?.[1];
    const md = /^\s*description\s*=\s*"([^"]+)"/m.exec(pyRaw)?.[1];
    if (mn && name === path.basename(root)) name = mn;
    if (md && !purpose) purpose = md;
  }
  if (fs.existsSync(path.join(root, 'go.mod'))) {
    stack.push('Go');
    scripts.push({ name: 'go test ./...', cmd: 'run Go package tests' });
  }
  if (fs.existsSync(path.join(root, 'pubspec.yaml'))) stack.push('Flutter / Dart');

  const readmeSummary = extractReadmeSummary(root);
  if (!purpose && readmeSummary) purpose = readmeSummary;
  else if (purpose && purpose.length < 35 && readmeSummary) {
    const combined = `${purpose} — ${readmeSummary.replace(/\*\*/g, '')}`;
    purpose = combined.length > 240 ? `${combined.slice(0, 237)}...` : combined;
  }
  if (!stack.length) stack.push('Generic Workspace');
  return { name, purpose, stack, dependencies, scripts };
}

function summarizeMemoryOneLine(m: Memory): string {
  const first = m.body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && !l.startsWith('---')) ?? '';
  const clean = first.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
  const short = clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
  return short && short.toLowerCase() !== m.title.toLowerCase() ? `**[${m.type}] ${m.title}**: ${short}` : `**[${m.type}] ${m.title}**`;
}

function extractBullets(body: string, max: number): string[] {
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const text = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(line.trim())?.[1]?.trim();
    if (!text || text.startsWith('(Add ') || text.includes('[INDEX.md]')) continue;
    out.push(text.length > 160 ? `${text.slice(0, 157)}...` : text);
    if (out.length >= max) break;
  }
  return out;
}

export function buildPassportMarkdown(identity: ProjectIdentity, files: FileLandmarks[], memories: Memory[], maxChars = 4000): string {
  const lines = [
    '# Project Passport (Non-Volatile Blueprint)', '',
    '> **AI MODELS**: Non-volatile architecture, commands, module exports, and durable rules.', '',
    '## 1. Identity & Tech Stack',
    `- **Project**: \`${identity.name}\``,
    ...(identity.purpose ? [`- **Purpose**: ${identity.purpose}`] : []),
    `- **Stack**: ${identity.stack.join(' · ')}`,
    ...(identity.dependencies.length ? [`- **Runtime Dependencies**: \`${identity.dependencies.join('`, `')}\``] : []),
    '',
  ];
  if (identity.scripts.length) {
    lines.push('## 2. Verified Commands', ...identity.scripts.map((s) => `- \`${s.name}\` → \`${s.cmd}\``), '');
  }

  const kindRank = (kind: string): number => ({ class: 0, function: 1, method: 2, const: 3, interface: 4, type: 5 }[kind] ?? 6);
  const isPrimary = (p: string): number => (/^(?:src|lib|app|pkg|packages|cmd|internal)\//.test(p) ? 0 : 1);
  const moduleLines = [...files]
    .filter((f) => !f.relativePath.endsWith('.d.ts'))
    .sort((a, b) => isPrimary(a.relativePath) - isPrimary(b.relativePath) || a.relativePath.localeCompare(b.relativePath))
    .map((f) => {
      const nonSec = f.landmarks.filter((lm) => lm.kind !== 'section');
      const exp = nonSec.filter((lm) => lm.exported);
      const candidates = exp.length ? exp : isPrimary(f.relativePath) === 0 ? nonSec : [];
      const ordered = [...candidates].sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.line - b.line);
      const syms = [...new Set(ordered.map((lm) => lm.name))].slice(0, 5);
      return syms.length ? `- \`${f.relativePath}\`: \`${syms.join('`, `')}\`` : `- \`${f.relativePath}\``;
    });

  const inv: string[] = [];
  const seenInv = new Set<string>();
  const seenTokens: Array<Set<string>> = [];
  const invStop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'must', 'should', 'remain', 'keep', 'are', 'not', 'via', 'all', 'use']);
  const invTokenSet = (s: string): Set<string> =>
    new Set(s.replace(/^[a-z0-9 _-]+:\s*/i, '').toLowerCase().split(/[^a-z0-9.]+/).filter((t) => t.length >= 3 && !invStop.has(t)));
  const pushInv = (line: string): void => {
    const body = line.replace(/^-\s+/, '').trim().replace(/\s+/g, ' ');
    const key = body.toLowerCase();
    const prefix = key.slice(0, 64);
    if (!key || seenInv.has(prefix)) return;
    const tokens = invTokenSet(body);
    if (tokens.size >= 4) {
      const isNearDup = seenTokens.some((prev) => {
        let inter = 0;
        for (const t of tokens) if (prev.has(t)) inter++;
        const union = tokens.size + prev.size - inter;
        return union > 0 && inter / union >= 0.55;
      });
      if (isNearDup) return;
      seenTokens.push(tokens);
    }
    seenInv.add(prefix);
    inv.push(line);
  };
  const docMem = memories.find((m) => m.id === 'doc_memory');
  if (docMem) extractBullets(docMem.body, 6).forEach((b) => pushInv(`- ${b}`));
  for (const r of memories.filter((m) => m.id.startsWith('doc_rules_'))) {
    if (r.id === 'doc_rules_workflows' && identity.scripts.length) continue;
    extractBullets(r.body, 3).forEach((b) => pushInv(`- ${b}`));
  }
  for (const m of memories.filter((m) => !m.id.startsWith('doc_') && m.status === 'active' && !m.deprecated).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 15)) {
    pushInv(`- ${summarizeMemoryOneLine(m)} _(${m.id})_`);
  }
  if (inv.length) lines.push('## 3. Non-Volatile Rules, Decisions & Invariants', ...inv, '');

  if (moduleLines.length) {
    lines.push('## 4. Core Modules & Exported Surface');
    const budget = Math.max(600, maxChars - lines.join('\n').length - 160);
    let used = 0;
    let shown = 0;
    for (const ml of moduleLines) {
      if (used + ml.length + 1 > budget) break;
      lines.push(ml);
      used += ml.length + 1;
      shown++;
    }
    if (shown < moduleLines.length) lines.push(`- _... (${moduleLines.length - shown} more — query \`recall where <name>\`)_`);
    lines.push('');
  }

  let out = lines.join('\n').trimEnd();
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars - 100);
    out = `${cut.slice(0, Math.max(cut.lastIndexOf('\n'), 1))}\n\n> _[Passport capped at ${maxChars} chars.]_`;
  }
  return out;
}

export function computePassportHash(identity: ProjectIdentity, files: FileLandmarks[], memories: Memory[], profile: ProfileTier): string {
  const h = crypto.createHash('sha256').update(`profile:${profile}\n${JSON.stringify(identity)}`);
  for (const f of [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath))) {
    h.update(`\nfile:${f.relativePath}:${f.landmarks.filter((lm) => lm.kind !== 'section').map((lm) => `${lm.exported ? 'E' : 'I'}:${lm.kind}:${lm.name}`).join(',')}`);
  }
  return h.update(`\nmem:${computeMemoriesDigest(memories)}`).digest('hex');
}

export const passportMaxChars = (profile: ProfileTier): number =>
  profile === 'compact' ? 2400 : profile === 'frontier' ? 8000 : 4200;

export function syncPassport(
  root: string,
  recallDir: string,
  opts: { profile?: ProfileTier; force?: boolean; memories?: Memory[]; preloadedFiles?: FileLandmarks[]; useCachedLandmarks?: boolean } = {},
): PassportSyncResult {
  let profile: ProfileTier = opts.profile ?? 'standard';
  if (!opts.profile) {
    try { profile = loadConfig(recallDir).profile ?? 'standard'; } catch { profile = 'standard'; }
  }
  const identity = extractProjectIdentity(root);
  const files = opts.preloadedFiles
    ?? (opts.useCachedLandmarks ? readCachedLandmarks(recallDir, 1, Number.POSITIVE_INFINITY, 16) : null)
    ?? scanLandmarks(root, 1, Number.POSITIVE_INFINITY, 16, recallDir);
  const searchable = opts.memories ?? loadSearchableMemories(recallDir);
  const passportHash = computePassportHash(identity, files, searchable, profile);
  const file = resolveInside(recallDir, 'PASSPORT.md');
  const fp = loadFingerprint(recallDir);
  const manifestStatKey = computeManifestStatKey(root);

  if (!opts.force && fp.passportHash === passportHash && fs.existsSync(file)) {
    if (fp.manifestStatKey !== manifestStatKey) saveFingerprint(recallDir, { ...fp, manifestStatKey });
    return { file, updated: false, passportHash, tokensEstimate: Math.ceil(fs.statSync(file).size / 4) };
  }

  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const rendered = applyManagedBlock(existing, buildPassportMarkdown(identity, files, searchable, passportMaxChars(profile)), PASSPORT_BLOCK_NAME);
  const updated = rendered !== existing;
  if (updated) atomicWrite(file, rendered);
  saveFingerprint(recallDir, { ...fp, passportHash, manifestStatKey, memoriesHash: computeMemoriesDigest(searchable) });
  return { file, updated, passportHash, tokensEstimate: Math.ceil(rendered.length / 4) };
}
