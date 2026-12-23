import fs from 'node:fs';
import path from 'node:path';
import { toPosix } from '../utils/fs.js';
import { DEFAULT_IGNORED_DIRS, TEST_FILE_REGEX, createGitignoreFilter } from './mapper.js';

export interface Landmark {
  name: string;
  kind: 'class' | 'method' | 'function' | 'section' | 'interface' | 'type' | 'const';
  line: number;
  exported?: boolean;
}

export interface FileLandmarks {
  relativePath: string;
  totalLines: number;
  landmarks: Landmark[];
}

export interface CacheRecord {
  v?: number;
  size?: number;
  mtimeMs: number;
  ctimeMs?: number;
  totalLines: number;
  landmarks: Landmark[];
}

export interface OtherFileRecord {
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
  totalLines?: number;
}

export interface LandmarksCacheStore {
  v: number;
  gitignoreStat: string;
  files: Record<string, CacheRecord>;
  otherFiles: Record<string, OtherFileRecord>;
}

const SUPPORTED_EXTS = new Set([
  '.dart', '.kt', '.java', '.swift', '.ts', '.tsx', '.js', '.jsx',
  '.py', '.rs', '.go', '.cs', '.c', '.cpp', '.h', '.hpp', '.php', '.rb',
]);

const SKIP_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'when', 'assert', 'setState',
  'constructor', 'return', 'throw', 'else', 'try', 'finally', 'do', 'new', 'function',
]);

interface LangRule {
  type?: RegExp;
  fn?: RegExp;
  fnKind?: Landmark['kind'];
}

const SIMPLE_LANG_RULES: Record<string, LangRule> = {
  '.kt': {
    type: /^(?:(?:data|sealed|open|abstract|internal|public|private)\s+)*(?:class|interface|object)\s+([A-Za-z0-9_]+)/,
    fn: /^(?:(?:override|open|suspend|private|public|internal)\s+)*fun\s+(?:<[^>]+>\s+)?([A-Za-z0-9_]+)\s*\(/,
  },
  '.java': {
    type: /^(?:public|protected|private)?\s*(?:static)?\s*(?:abstract|final)?\s*(?:class|interface|enum)\s+([A-Za-z0-9_]+)/,
    fn: /^(?:public|protected|private)\s+(?:static\s+)?(?:final\s+)?(?:[A-Za-z0-9_<>[\],]+\s+)+([a-z][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:throws\s+[^{]+)?\{/,
    fnKind: 'method',
  },
  '.swift': {
    type: /^(?:public|private|internal|open|final)?\s*(?:class|struct|enum|protocol|extension)\s+([A-Za-z0-9_]+)/,
    fn: /^(?:public|private|internal|override|static)?\s*func\s+([A-Za-z0-9_]+)\s*\(/,
  },
  '.py': {
    type: /^\s*class\s+([A-Za-z0-9_]+)/,
    fn: /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  },
  '.go': {
    type: /^type\s+([A-Za-z0-9_]+)\s+(?:struct|interface)/,
    fn: /^func\s+(?:\([^)]+\)\s+)?([A-Za-z0-9_]+)/,
  },
  '.rs': {
    type: /^(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/,
    fn: /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
  },
  '.cs': {
    type: /^(?:(?:public|private|protected|internal|static|abstract|sealed|partial)\s+)*(?:class|interface|struct|record)\s+([A-Za-z0-9_]+)/,
    fn: /^(?:(?:public|private|protected|internal|static|virtual|override|async)\s+)+[A-Za-z0-9_<>?[\]]+\s+([A-Za-z0-9_]+)\s*\([^)]*\)\s*(?:=>|\{)/,
    fnKind: 'method',
  },
  '.php': {
    type: /^(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+([A-Za-z0-9_]+)/,
    fn: /^(?:(?:public|protected|private|static|final)\s+)*function\s+([A-Za-z0-9_]+)\s*\(/,
  },
  '.rb': {
    type: /^\s*(?:class|module)\s+([A-Za-z0-9_:]+)/,
    fn: /^\s*def\s+([A-Za-z0-9_!?.]+)/,
    fnKind: 'method',
  },
};

const C_LIKE_RULE: LangRule = {
  type: /^(?:class|struct)\s+([A-Za-z0-9_]+)\s*(?::|\{)/,
  fn: /^(?:[A-Za-z0-9_*&<>]+\s+)+([A-Za-z0-9_]+)\s*\([^;)]*\)\s*(?:const)?\s*\{/,
};

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx']);
const C_EXTS = new Set(['.c', '.cpp', '.h', '.hpp']);

export function extractLandmarks(content: string, ext: string): Landmark[] {
  const lines = content.split('\n');
  const landmarks: Landmark[] = [];
  const isTs = TS_JS_EXTS.has(ext);
  const simpleRule = SIMPLE_LANG_RULES[ext] ?? (C_EXTS.has(ext) ? C_LIKE_RULE : undefined);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) {
      if (line.includes('MARK:') || line.startsWith('// ===') || line.startsWith('// ---') || line.includes('SECTION:')) {
        const clean = line.replace(/^\/\/\s*[-=]*\s*/, '').replace(/[-=]*$/, '').trim();
        if (clean.length > 3 && clean.length < 50) {
          landmarks.push({ name: clean, kind: 'section', line: lineNum });
        }
      }
      continue;
    }

    if (ext === '.dart') {
      const cls = /^(?:abstract\s+)?class\s+([A-Za-z0-9_]+)/.exec(line);
      if (cls) {
        landmarks.push({ name: cls[1]!, kind: 'class', line: lineNum, exported: !cls[1]!.startsWith('_') });
        continue;
      }
      const m = /^(?:(?:static|override|final|late|const)\s+)*(?:[A-Za-z0-9_<>?]+\s+)?(_?[a-z][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:async\s*)?(?:=>|\{)/.exec(line);
      if (m && !SKIP_KEYWORDS.has(m[1]!)) {
        landmarks.push({ name: m[1]!, kind: 'method', line: lineNum, exported: indent === 0 && !m[1]!.startsWith('_') });
      }
    } else if (isTs) {
      const exported = line.startsWith('export ');
      const cls = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_]+)/.exec(line);
      if (cls) { landmarks.push({ name: cls[1]!, kind: 'class', line: lineNum, exported }); continue; }
      const iface = /^(?:export\s+)?interface\s+([A-Za-z0-9_]+)/.exec(line);
      if (iface) { landmarks.push({ name: iface[1]!, kind: 'interface', line: lineNum, exported }); continue; }
      const typeM = /^(?:export\s+)?type\s+([A-Za-z0-9_]+)\s*(?:<[^=]+>)?\s*=/.exec(line);
      if (typeM) { landmarks.push({ name: typeM[1]!, kind: 'type', line: lineNum, exported }); continue; }
      const fn = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function(?:\s*\*|\s+([A-Za-z0-9_$]+))\s*(?:\(|<)/.exec(line);
      if (fn?.[1]) {
        if (exported || indent === 0) landmarks.push({ name: fn[1], kind: 'function', line: lineNum, exported });
        continue;
      }
      const arrow = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*(?::\s*[^=]+)?\s*=\s*(?:async\s*)?(?:<[^>]+>\s*)?(?:\([^)]*\)|[a-zA-Z0-9_$]+)\s*(?::\s*[^=]+)?\s*=>/.exec(line);
      if (arrow) {
        if (exported || indent === 0) landmarks.push({ name: arrow[1]!, kind: 'function', line: lineNum, exported });
        continue;
      }
      if (exported && indent === 0) {
        const ec = /^export\s+(?:const|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
        if (ec?.[1]) { landmarks.push({ name: ec[1], kind: 'const', line: lineNum, exported: true }); continue; }
      }
      if (indent >= 2 && indent <= 4) {
        const meth = /^(?:(?:public|private|protected|static|async|\*|override|readonly|get|set)\s+)*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?::\s*[^{;]+)?\{/.exec(line);
        if (meth?.[1] && !SKIP_KEYWORDS.has(meth[1])) {
          landmarks.push({ name: meth[1], kind: 'method', line: lineNum, exported: false });
        }
      }
    } else if (simpleRule) {
      const t = simpleRule.type?.exec(line);
      if (t?.[1]) { landmarks.push({ name: t[1], kind: 'class', line: lineNum }); continue; }
      const f = simpleRule.fn?.exec(line);
      if (f?.[1] && !SKIP_KEYWORDS.has(f[1])) {
        landmarks.push({ name: f[1], kind: simpleRule.fnKind ?? 'function', line: lineNum });
      }
    }
  }

  return landmarks;
}

const LANDMARK_CACHE_VERSION = 6;
const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;
const memoryCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; store: LandmarksCacheStore }>();

export function computeGitignoreStatKey(root: string): string {
  try {
    const st = fs.statSync(path.join(root, '.gitignore'));
    return `${st.size}:${Math.floor(st.mtimeMs)}:${Math.floor(st.ctimeMs)}`;
  } catch {
    return 'none';
  }
}

export function isCacheStatFresh(
  cached: { size?: number; mtimeMs: number; ctimeMs?: number; v?: number } | undefined,
  stat: fs.Stats,
  requireVersion = false,
): boolean {
  if (!cached) return false;
  if (requireVersion && cached.v !== LANDMARK_CACHE_VERSION) return false;
  if (cached.size !== stat.size) return false;
  if (Math.floor(cached.mtimeMs) !== Math.floor(stat.mtimeMs)) return false;
  if (cached.ctimeMs !== undefined && Math.floor(cached.ctimeMs) !== Math.floor(stat.ctimeMs)) return false;
  return true;
}

export function landmarksCachePath(recallDir: string): string {
  return path.join(recallDir, '.cache', 'landmarks-cache.json');
}

export function loadLandmarksCache(recallDir: string): LandmarksCacheStore | null {
  const file = landmarksCachePath(recallDir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    memoryCache.delete(file);
    return null;
  }
  const hit = memoryCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.ctimeMs === stat.ctimeMs && hit.size === stat.size) {
    return hit.store;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LandmarksCacheStore>;
    if (
      parsed?.v === LANDMARK_CACHE_VERSION &&
      typeof parsed.gitignoreStat === 'string' &&
      parsed.files && typeof parsed.files === 'object' &&
      parsed.otherFiles && typeof parsed.otherFiles === 'object'
    ) {
      const store = parsed as LandmarksCacheStore;
      memoryCache.set(file, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, store });
      return store;
    }
  } catch {
    // ignore corrupt/legacy cache
  }
  return null;
}

export function saveLandmarksCache(recallDir: string, store: LandmarksCacheStore): void {
  const file = landmarksCachePath(recallDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(store), 'utf8');
    const st = fs.statSync(file);
    memoryCache.set(file, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, store });
  } catch {
    // ignore cache write failures
  }
}

const exportedSignature = (lms: Landmark[]): string =>
  lms.filter((lm) => lm.kind !== 'section').map((lm) => `${lm.exported ? 'E' : 'I'}:${lm.kind}:${lm.name}`).join(',');

export function materializeFileLandmarks(
  store: LandmarksCacheStore,
  minLines = 1,
  maxFiles = Number.POSITIVE_INFINITY,
  maxSymbols = Number.POSITIVE_INFINITY,
): FileLandmarks[] {
  return Object.entries(store.files)
    .filter(([, rec]) => rec.totalLines >= minLines && rec.landmarks.length > 0)
    .map(([relativePath, rec]) => ({
      relativePath,
      totalLines: rec.totalLines,
      landmarks: maxSymbols === Number.POSITIVE_INFINITY ? rec.landmarks : rec.landmarks.slice(0, maxSymbols),
    }))
    .sort((a, b) => b.totalLines - a.totalLines)
    .slice(0, maxFiles);
}

export function readCachedLandmarks(
  recallDir: string,
  minLines = 1,
  maxFiles = Number.POSITIVE_INFINITY,
  maxSymbols = Number.POSITIVE_INFINITY,
): FileLandmarks[] | null {
  const store = loadLandmarksCache(recallDir);
  return store ? materializeFileLandmarks(store, minLines, maxFiles, maxSymbols) : null;
}

export interface IncrementalLandmarksResult {
  files: FileLandmarks[];
  store: LandmarksCacheStore;
  changedCount: number;
  deletedCount: number;
  exportedSurfaceChanged: boolean;
}

export function syncLandmarksIncremental(
  root: string,
  recallDir?: string,
  opts: { changedFiles?: string[]; minLines?: number; maxFiles?: number; maxSymbols?: number } = {},
): IncrementalLandmarksResult {
  const minLines = opts.minLines ?? 1;
  const maxFiles = opts.maxFiles ?? Number.POSITIVE_INFINITY;
  const maxSymbols = opts.maxSymbols ?? Number.POSITIVE_INFINITY;

  const gitignoreStat = computeGitignoreStatKey(root);
  const existing = recallDir ? loadLandmarksCache(recallDir) : null;
  const gitignoreChanged = !existing || existing.gitignoreStat !== gitignoreStat;
  const store: LandmarksCacheStore = existing ?? { v: LANDMARK_CACHE_VERSION, gitignoreStat, files: {}, otherFiles: {} };
  store.gitignoreStat = gitignoreStat;

  let cacheDirty = !existing || gitignoreChanged;
  let changedCount = 0;
  let deletedCount = 0;
  let exportedSurfaceChanged = !existing;

  const deleteEntry = (rel: string): void => {
    if (store.files[rel]) {
      delete store.files[rel];
      deletedCount++;
      exportedSurfaceChanged = true;
      cacheDirty = true;
    }
    if (store.otherFiles[rel]) {
      delete store.otherFiles[rel];
      deletedCount++;
      cacheDirty = true;
    }
  };

  const indexFile = (rel: string, fullPath: string, depth: number, trackOther: boolean): void => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      deleteEntry(rel);
      return;
    }
    if (!stat.isFile() || stat.size > MAX_INDEX_FILE_BYTES) return;
    const ext = path.extname(rel).toLowerCase();
    if (SUPPORTED_EXTS.has(ext)) {
      const cached = store.files[rel];
      if (!isCacheStatFresh(cached, stat, true)) {
        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          const landmarks = extractLandmarks(content, ext);
          if (!cached || exportedSignature(cached.landmarks) !== exportedSignature(landmarks)) {
            exportedSurfaceChanged = true;
          }
          store.files[rel] = {
            v: LANDMARK_CACHE_VERSION,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            totalLines: content.split('\n').length,
            landmarks,
          };
          changedCount++;
          cacheDirty = true;
        } catch {
          // ignore unreadable
        }
      }
    } else if (trackOther || depth <= 5) {
      const cached = store.otherFiles[rel];
      if (!isCacheStatFresh(cached, stat, false)) {
        store.otherFiles[rel] = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
        changedCount++;
        cacheDirty = true;
      }
    }
  };

  const isGitignored = createGitignoreFilter(root);

  if (existing && !gitignoreChanged && opts.changedFiles) {
    for (const rawRel of opts.changedFiles) {
      const rel = toPosix(rawRel).replace(/^\/+/, '');
      if (!rel || rel.startsWith('.recall/') || DEFAULT_IGNORED_DIRS.has(rel.split('/')[0] ?? '')) continue;
      if (isGitignored(rel, false) || TEST_FILE_REGEX.test(path.basename(rel))) deleteEntry(rel);
      else indexFile(rel, path.join(root, rel), 0, true);
    }
  } else {
    const seenCode = new Set<string>();
    const seenOther = new Set<string>();
    const walk = (dir: string, depth: number): void => {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const rel = toPosix(path.relative(root, full));
        if (entry.isDirectory()) {
          if (!DEFAULT_IGNORED_DIRS.has(entry.name) && !isGitignored(rel, true)) walk(full, depth + 1);
        } else if (entry.isFile() && !isGitignored(rel, false) && !TEST_FILE_REGEX.test(entry.name)) {
          const isCode = SUPPORTED_EXTS.has(path.extname(entry.name).toLowerCase());
          if (isCode) seenCode.add(rel);
          else if (depth <= 5) seenOther.add(rel);
          else continue;
          indexFile(rel, full, depth, false);
        }
      }
    };
    walk(root, 0);
    for (const key of Object.keys(store.files)) if (!seenCode.has(key)) deleteEntry(key);
    for (const key of Object.keys(store.otherFiles)) if (!seenOther.has(key)) deleteEntry(key);
  }

  if (recallDir && cacheDirty) saveLandmarksCache(recallDir, store);
  return {
    files: materializeFileLandmarks(store, minLines, maxFiles, maxSymbols),
    store,
    changedCount,
    deletedCount,
    exportedSurfaceChanged,
  };
}

export function scanLandmarks(
  root: string,
  minLines = 300,
  maxFiles = 5,
  maxSymbols = 12,
  recallDir?: string,
): FileLandmarks[] {
  return syncLandmarksIncremental(root, recallDir, { minLines, maxFiles, maxSymbols }).files;
}

export function formatLandmarksMarkdown(files: FileLandmarks[]): string {
  if (files.length === 0) return '';
  const lines = [
    '## Large File Landmarks & Codebase API Surface (Direct Jump Targets)',
    '> **AI AGENTS**: Use these line numbers and symbol signatures directly.',
    '',
  ];
  for (const f of files) {
    lines.push(`### \`${f.relativePath}\` (${f.totalLines.toLocaleString()} lines)`);
    for (const lm of f.landmarks) lines.push(`- **L${lm.line}**: \`${lm.name}\` (${lm.kind})`);
    lines.push('');
  }
  return lines.join('\n');
}
