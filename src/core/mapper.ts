import fs from 'node:fs';
import path from 'node:path';
import ignore from 'ignore';
import { scanLandmarks, formatLandmarksMarkdown, type FileLandmarks } from './landmarks.js';
import { loadConfig } from './config.js';
import { type ProfileTier } from '../schemas/index.js';
import { atomicWrite, resolveInside, toPosix } from '../utils/fs.js';
import { applyManagedBlock } from '../utils/managed.js';

export const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules', '.git', '.recall', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo',
  'coverage', '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode', '.gemini',
  'target', 'bin', 'obj', 'tests', 'test', '__tests__', '__test__', 'spec', 'specs',
]);

export const TEST_FILE_REGEX = /\.(?:test|spec)\.[a-zA-Z0-9]+$|_(?:test|spec)\.[a-zA-Z0-9]+$/i;

const ENTRY_FILENAMES = new Set([
  'index.ts', 'index.js', 'main.ts', 'main.js', 'app.ts', 'app.js', 'main.py', 'app.py',
  'main.go', 'main.rs', 'index.html', 'main.dart', 'mainactivity.kt', 'mainactivity.java', 'appdelegate.swift',
]);
const CONFIG_FILENAMES = new Set([
  'package.json', 'tsconfig.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod',
  'pom.xml', 'build.gradle', 'Makefile', 'Dockerfile', 'docker-compose.yml', 'vite.config.ts',
  'vite.config.js', 'next.config.js', 'next.config.mjs',
]);
const THEME_FILENAMES = new Set([
  'app_theme.dart', 'theme.dart', 'app_colors.dart', 'colors.dart', 'typography.dart',
  'tokens.css', 'theme.ts', 'theme.js', 'tailwind.config.js', 'tailwind.config.ts',
]);

const PROJECT_TYPES: Array<[string, string]> = [
  ['pubspec.yaml', 'Flutter / Dart'],
  ['package.json', 'Node.js / TypeScript / JavaScript'],
  ['Cargo.toml', 'Rust'],
  ['pyproject.toml', 'Python'],
  ['requirements.txt', 'Python'],
  ['go.mod', 'Go'],
];

const PROFILE_LIMITS: Record<ProfileTier, { minLines: number; maxFiles: number; maxSymbols: number; mapChars: number }> = {
  compact: { minLines: 300, maxFiles: 5, maxSymbols: 10, mapChars: 5600 },
  standard: { minLines: 40, maxFiles: 25, maxSymbols: 16, mapChars: 24000 },
  frontier: { minLines: 15, maxFiles: 60, maxSymbols: 30, mapChars: 80000 },
};

export interface DirectoryInfo {
  path: string;
  filesCount: number;
  extensions: string[];
}

export interface ProjectMapData {
  projectType: string;
  entryPoints: string[];
  configFiles: string[];
  themeFiles: string[];
  directories: DirectoryInfo[];
  treeView: string;
  landmarks: FileLandmarks[];
}

export function createGitignoreFilter(root: string): (relPath: string, isDir: boolean) => boolean {
  const ig = ignore();
  const ignoreFile = path.join(root, '.gitignore');
  if (fs.existsSync(ignoreFile)) {
    try { ig.add(fs.readFileSync(ignoreFile, 'utf8')); } catch { /* ignore */ }
  }
  return (relPath: string, isDir: boolean): boolean => {
    if (!relPath || relPath === '.') return false;
    try { return ig.ignores(isDir && !relPath.endsWith('/') ? `${relPath}/` : relPath); } catch { return false; }
  };
}

export interface ScanProjectOptions {
  profile?: ProfileTier;
  recallDir?: string;
  preloadedLandmarks?: FileLandmarks[];
}

export function scanProject(root: string, maxDepth = 3, opts?: ScanProjectOptions): ProjectMapData {
  const isGitignored = createGitignoreFilter(root);
  const entryPoints: string[] = [];
  const configFiles: string[] = [];
  const themeFiles: string[] = [];
  const directories: DirectoryInfo[] = [];
  const treeLines: string[] = [];

  const walk = (dir: string, depth: number, prefix: string): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    const dirs: fs.Dirent[] = [];
    const files: fs.Dirent[] = [];
    const extCount = new Map<string, number>();

    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('.')) continue;
      const rel = toPosix(path.relative(root, path.join(dir, entry.name)));
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRS.has(entry.name) && !isGitignored(rel, true)) dirs.push(entry);
      } else if (entry.isFile() && !isGitignored(rel, false) && !TEST_FILE_REGEX.test(entry.name)) {
        files.push(entry);
        const ext = path.extname(entry.name).toLowerCase();
        if (ext) extCount.set(ext, (extCount.get(ext) ?? 0) + 1);
        const lower = entry.name.toLowerCase();
        if (depth <= 2 && CONFIG_FILENAMES.has(entry.name)) configFiles.push(rel);
        if (ENTRY_FILENAMES.has(lower) || lower.endsWith('sdk.kt') || lower.endsWith('plugin.kt')) entryPoints.push(rel);
        if (THEME_FILENAMES.has(lower)) themeFiles.push(rel);
      }
    }

    const relDir = toPosix(path.relative(root, dir));
    if (relDir && relDir !== '.') {
      const extensions = [...extCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([e]) => e);
      directories.push({ path: relDir, filesCount: files.length, extensions });
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));

    dirs.forEach((d, i) => {
      const isLast = i === dirs.length - 1 && files.length === 0;
      treeLines.push(`${prefix}${isLast ? '\\-- ' : '|-- '}${d.name}/`);
      walk(path.join(dir, d.name), depth + 1, `${prefix}${isLast ? '    ' : '|   '}`);
    });

    if (depth <= 1) {
      const shown = files.slice(0, 6);
      shown.forEach((f, i) => {
        const isLast = i === shown.length - 1 && shown.length === files.length;
        treeLines.push(`${prefix}${isLast ? '\\-- ' : '|-- '}${f.name}`);
      });
      if (files.length > shown.length) treeLines.push(`${prefix}\\-- ... (${files.length - shown.length} more files)`);
    }
  };

  walk(root, 0, '');
  const projectType = PROJECT_TYPES.find(([f]) => fs.existsSync(path.join(root, f)))?.[1] ?? 'Generic project';
  const limits = PROFILE_LIMITS[opts?.profile ?? 'standard'];
  const landmarks = opts?.preloadedLandmarks
    ? opts.preloadedLandmarks
        .filter((f) => f.totalLines >= limits.minLines && f.landmarks.length > 0)
        .slice(0, limits.maxFiles)
        .map((f) => ({ ...f, landmarks: f.landmarks.slice(0, limits.maxSymbols) }))
    : scanLandmarks(root, limits.minLines, limits.maxFiles, limits.maxSymbols, opts?.recallDir);

  return {
    projectType,
    entryPoints: [...new Set(entryPoints)].sort(),
    configFiles: [...new Set(configFiles)].sort(),
    themeFiles: [...new Set(themeFiles)].sort(),
    directories,
    treeView: treeLines.join('\n'),
    landmarks,
  };
}

function listSection(title: string, items: string[], limit: number, note?: string): string[] {
  if (items.length === 0) return [];
  const out = [`## ${title}`, ...(note ? [note] : []), ...items.slice(0, limit).map((x) => `- \`${x}\``)];
  if (items.length > limit) out.push(`- _... (${items.length - limit} more)_`);
  out.push('');
  return out;
}

export function buildProjectMapMarkdown(data: ProjectMapData, maxChars = 6000): string {
  const header = [
    '# Project Map & Topology',
    '',
    '> **AI AGENTS**: Use this blueprint to locate files directly.',
    '',
    `**Project Type**: ${data.projectType}`,
    '',
    ...listSection('Primary Entry Points', data.entryPoints, 8),
    ...listSection('Design System & Theme Tokens', data.themeFiles, 5, 'Reuse tokens from:'),
    ...listSection('Configuration Files', data.configFiles, 8),
  ];

  const landmarkSection = data.landmarks.length > 0 ? `${formatLandmarksMarkdown(data.landmarks)}\n\n` : '';
  let result = `${header.join('\n')}${landmarkSection}`;

  const dirLines = data.directories.length === 0
    ? ['## Directory Topology', '_Flat directory structure._', '']
    : [
        '## Directory Topology',
        '| Directory | Files | Primary Extensions |',
        '| :--- | :--- | :--- |',
        ...data.directories.slice(0, 15).map((d) => `| \`${d.path}/\` | ${d.filesCount} | ${d.extensions.join(', ') || '-'} |`),
        ...(data.directories.length > 15 ? [`| _... (${data.directories.length - 15} more)_ | - | - |`] : []),
        '',
      ];
  const dirText = `${dirLines.join('\n')}\n`;
  result += result.length + dirText.length < maxChars
    ? dirText
    : '## Directory Topology\n> _[Omitted to protect landmark budget.]_\n\n';

  const treeSection = data.treeView.trim() ? `## Directory Tree (Top Levels)\n\`\`\`text\n${data.treeView}\n\`\`\`\n\n` : '';
  if (treeSection && result.length + treeSection.length < maxChars) {
    result += treeSection;
  } else if (treeSection && maxChars - result.length - 150 > 200) {
    const cut = treeSection.slice(0, maxChars - result.length - 150);
    result += `${cut.slice(0, Math.max(cut.lastIndexOf('\n'), 1))}\n\`\`\`\n> ... [Truncated]\n\n`;
  }

  if (result.length > maxChars) {
    const cut = result.slice(0, maxChars - 160);
    result = `${cut.slice(0, Math.max(cut.lastIndexOf('\n'), 1))}\n\n> ... [Capped at ${maxChars} chars.]\n`;
  }
  return result;
}

export const MAP_BLOCK_NAME = 'recall:project-map';

export function renderProjectMap(existing: string, data: ProjectMapData, profile: ProfileTier = 'standard'): string {
  const beginMarker = `<!-- ${MAP_BLOCK_NAME}:begin -->`;
  const idx = existing.indexOf(beginMarker);
  let base = existing;
  if (idx > 0 && existing.slice(0, idx).includes('# Project Map & Topology')) base = existing.slice(idx);
  else if (idx === -1 && existing.startsWith('# Project Map & Topology')) base = '';
  return applyManagedBlock(base.trim() ? base : '', buildProjectMapMarkdown(data, PROFILE_LIMITS[profile].mapChars), MAP_BLOCK_NAME);
}

export function generateProjectMap(
  root: string,
  recallDir: string,
  profile?: ProfileTier,
  preloadedLandmarks?: FileLandmarks[],
): string {
  let effectiveProfile: ProfileTier = profile ?? 'standard';
  if (!profile) {
    try { effectiveProfile = loadConfig(recallDir).profile ?? 'standard'; } catch { effectiveProfile = 'standard'; }
  }
  const data = scanProject(root, 3, { profile: effectiveProfile, recallDir, preloadedLandmarks });
  const file = resolveInside(recallDir, 'PROJECT_MAP.md');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const rendered = renderProjectMap(existing, data, effectiveProfile);
  if (rendered !== existing) atomicWrite(file, rendered);
  return file;
}
