import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import ignoreFactory from 'ignore';
import { FileNode, HexwrightError, ProjectSearchMatch } from '@hexwright/contracts';

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.vite',
  'release',
  '.pytest_cache',
  '.pytest-local',
  '__pycache__',
  'pgdata',
  '.venv',
  'venv',
  '.mypy_cache',
  '.ruff_cache',
  '.aider.tags.cache.v4',
  '.turbo',
  'coverage',
  'htmlcov'
]);
const MAX_SEARCH_FILE_BYTES = 1024 * 1024; // 1MB

export function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export function normalizeRelativePath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function detectLanguageFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const map: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.json': 'json',
    '.json5': 'json',
    '.md': 'markdown',
    '.css': 'css',
    '.scss': 'scss',
    '.html': 'html',
    '.xml': 'xml',
    '.yaml': 'yaml',
    '.yml': 'yaml',
    '.py': 'python',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.cs': 'csharp',
    '.cpp': 'cpp',
    '.c': 'c',
    '.h': 'c',
    '.sh': 'shell',
    '.ps1': 'powershell',
    '.sql': 'sql',
    '.toml': 'ini'
  };
  return map[ext] ?? 'plaintext';
}

function escapesRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
}

export function resolveWorkspacePath(workspaceRoot: string, targetRelativePath: string): string {
  if (targetRelativePath.includes('\0')) {
    throw new HexwrightError(
      'VALIDATION_ERROR',
      `Invalid path "${targetRelativePath.replace(/\0/g, '\\0')}": null bytes are forbidden.`
    );
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const candidate = path.resolve(resolvedRoot, targetRelativePath);
  const rel = path.relative(resolvedRoot, candidate);

  if (escapesRoot(rel)) {
    throw new HexwrightError(
      'PATH_OUTSIDE_WORKSPACE',
      `Access denied: path "${targetRelativePath}" resolves outside workspace root.`
    );
  }

  // Also check realpath on existing ancestors to block symlink escapes
  let checkPath = candidate;
  while (!fsSync.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  if (fsSync.existsSync(resolvedRoot) && fsSync.existsSync(checkPath)) {
    const realRoot = fsSync.realpathSync(resolvedRoot);
    const realCheck = fsSync.realpathSync(checkPath);
    const realRel = path.relative(realRoot, realCheck);
    if (escapesRoot(realRel)) {
      throw new HexwrightError(
        'PATH_OUTSIDE_WORKSPACE',
        `Access denied: symlink path "${targetRelativePath}" escapes workspace root.`
      );
    }
  }

  return candidate;
}

export function findMatchingWorkspacePath(
  workspaceRoot: string,
  requestedRel: string,
  openBufferPaths: string[] = []
): string {
  const norm = normalizeRelativePath(requestedRel.trim().replace(/^['"`]|['"`]$/g, ''));
  if (!norm) return norm;

  // 1. Direct match on disk
  try {
    const absDirect = path.resolve(workspaceRoot, norm);
    if (fsSync.existsSync(absDirect)) return norm;
  } catch {
    // ignore
  }

  // 2. Direct match in open buffers
  const bufMatch = openBufferPaths.find((b) => normalizeRelativePath(b) === norm);
  if (bufMatch) return normalizeRelativePath(bufMatch);

  // Gather existing workspace files
  const files: string[] = [];
  const walk = (dir: string): void => {
    try {
      for (const e of fsSync.readdirSync(dir, { withFileTypes: true })) {
        if (DEFAULT_IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
        } else {
          files.push(normalizeRelativePath(path.relative(workspaceRoot, full)));
        }
      }
    } catch {
      // ignore
    }
  };
  try {
    walk(path.resolve(workspaceRoot));
  } catch {
    return norm;
  }

  const allCandidates = [...new Set([...files, ...openBufferPaths.map(normalizeRelativePath)])];
  const normLower = norm.toLowerCase();

  // 3. Exact suffix match (e.g. 'accounts/views.py' matching 'kraken pay backend/accounts/views.py')
  const suffixMatches = allCandidates.filter(
    (c) => c.toLowerCase().endsWith('/' + normLower) || c.toLowerCase() === normLower
  );
  if (suffixMatches.length === 1) return suffixMatches[0]!;

  // 4. Right-to-left segment scoring
  // E.g. 'backend/accounts/views.py' vs 'kraken pay backend/accounts/views.py'
  // or 'frontend/app/page.tsx' vs 'kraken pay Frontend/app/page.tsx'
  const normSegments = normLower.split('/');
  let bestCandidate: string | null = null;
  let bestScore = 0;
  let bestLenDiff = Infinity;

  for (const c of allCandidates) {
    const cSegments = c.toLowerCase().split('/');
    if (cSegments[cSegments.length - 1] !== normSegments[normSegments.length - 1]) continue;

    let score = 0;
    let nIdx = normSegments.length - 1;
    let cIdx = cSegments.length - 1;

    while (nIdx >= 0 && cIdx >= 0) {
      const nSeg = normSegments[nIdx]!;
      const cSeg = cSegments[cIdx]!;
      if (
        cSeg === nSeg ||
        cSeg.endsWith(' ' + nSeg) ||
        cSeg.endsWith('-' + nSeg) ||
        cSeg.endsWith('_' + nSeg) ||
        (nIdx === 0 && cSeg.includes(nSeg))
      ) {
        score++;
        nIdx--;
        cIdx--;
      } else {
        break;
      }
    }

    if (score === normSegments.length) {
      const lenDiff = Math.abs(cSegments.length - normSegments.length);
      if (score > bestScore || (score === bestScore && lenDiff < bestLenDiff)) {
        bestScore = score;
        bestLenDiff = lenDiff;
        bestCandidate = c;
      }
    }
  }

  if (bestCandidate) return bestCandidate;

  // 5. Unique basename match (e.g. 'invite_user.py' matching 'kraken pay backend/accounts/management/commands/invite_user.py')
  const baseName = normSegments[normSegments.length - 1]!;
  const baseMatches = allCandidates.filter((c) => {
    const cBase = c.toLowerCase().split('/').pop();
    return cBase === baseName;
  });
  if (baseMatches.length === 1) return baseMatches[0]!;

  return norm;
}

export function buildIgnoreMatcher(workspaceRoot: string, extraExclusions: string[] = []): (relPath: string) => boolean {
  const ig = ignoreFactory();
  ig.add([
    '.git/',
    'node_modules/',
    '.next/',
    '.vite/',
    'release/',
    '.pytest_cache/',
    '**/.pytest_cache/**',
    '.pytest-local/',
    '**/.pytest-local/**',
    '__pycache__/',
    '**/__pycache__/**',
    '**/pgdata/**',
    '.venv/',
    '**/.venv/**',
    'venv/',
    '**/venv/**',
    '.mypy_cache/',
    '.ruff_cache/',
    '.aider.tags.cache.v4/',
    '.aider.chat.history.md',
    '.aider.input.history'
  ]);
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  if (fsSync.existsSync(gitignorePath)) {
    try {
      const content = fsSync.readFileSync(gitignorePath, 'utf8');
      ig.add(content);
    } catch {
      // ignore unreadable .gitignore
    }
  }
  if (extraExclusions.length > 0) {
    ig.add(extraExclusions);
  }
  return (relPath: string) => {
    const normalized = normalizeRelativePath(relPath);
    if (!normalized) return false;
    try {
      return ig.ignores(normalized);
    } catch {
      return false;
    }
  };
}

export class WorkspaceFileSystem {
  async listTree(workspaceRoot: string, excludedPaths: string[] = [], maxDepth = 8): Promise<FileNode[]> {
    const isIgnored = buildIgnoreMatcher(workspaceRoot, excludedPaths);

    const walk = async (absDir: string, depth: number): Promise<FileNode[]> => {
      if (depth > maxDepth) return [];
      const entries = await fs.readdir(absDir, { withFileTypes: true });
      const nodes: FileNode[] = [];

      for (const entry of entries) {
        if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        const absPath = path.join(absDir, entry.name);
        const relPath = normalizeRelativePath(path.relative(workspaceRoot, absPath));
        if (isIgnored(entry.isDirectory() ? `${relPath}/` : relPath)) continue;

        if (entry.isDirectory()) {
          const children = await walk(absPath, depth + 1);
          nodes.push({
            name: entry.name,
            path: absPath,
            relativePath: relPath,
            type: 'directory',
            children
          });
        } else if (entry.isFile()) {
          let size: number | undefined;
          try {
            size = (await fs.stat(absPath)).size;
          } catch {
            size = undefined;
          }
          nodes.push({
            name: entry.name,
            path: absPath,
            relativePath: relPath,
            type: 'file',
            size
          });
        }
      }

      nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
      return nodes;
    };

    return walk(path.resolve(workspaceRoot), 0);
  }

  async readFile(
    workspaceRoot: string,
    relativePath: string
  ): Promise<{ relativePath: string; content: string; hash: string; language: string }> {
    let resolvedRel = relativePath;
    let absPath: string;
    try {
      absPath = resolveWorkspacePath(workspaceRoot, relativePath);
      if (!fsSync.existsSync(absPath)) {
        resolvedRel = findMatchingWorkspacePath(workspaceRoot, relativePath);
        absPath = resolveWorkspacePath(workspaceRoot, resolvedRel);
      }
    } catch {
      resolvedRel = findMatchingWorkspacePath(workspaceRoot, relativePath);
      absPath = resolveWorkspacePath(workspaceRoot, resolvedRel);
    }
    try {
      const content = await fs.readFile(absPath, 'utf8');
      const normalized = normalizeRelativePath(path.relative(path.resolve(workspaceRoot), absPath));
      return {
        relativePath: normalized,
        content,
        hash: sha256(content),
        language: detectLanguageFromPath(absPath)
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new HexwrightError('FILE_NOT_FOUND', `File not found: ${relativePath}`);
      }
      throw err;
    }
  }

  async writeFile(
    workspaceRoot: string,
    relativePath: string,
    content: string,
    options?: { expectedDiskHash?: string | null; force?: boolean }
  ): Promise<{ relativePath: string; hash: string }> {
    const absPath = resolveWorkspacePath(workspaceRoot, relativePath);
    const normalized = normalizeRelativePath(path.relative(path.resolve(workspaceRoot), absPath));

    if (!options?.force && options?.expectedDiskHash !== undefined && fsSync.existsSync(absPath)) {
      const currentDisk = await fs.readFile(absPath, 'utf8');
      const currentHash = sha256(currentDisk);
      if (options.expectedDiskHash !== null && currentHash !== options.expectedDiskHash) {
        throw new HexwrightError(
          'FILE_CONFLICT',
          `File "${normalized}" was modified on disk since it was opened.`,
          { details: { relativePath: normalized, diskContent: currentDisk, diskHash: currentHash } }
        );
      }
    }

    await fs.mkdir(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.hexwright-tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, absPath);
    return { relativePath: normalized, hash: sha256(content) };
  }

  async createEntry(
    workspaceRoot: string,
    relativePath: string,
    isDirectory: boolean,
    content = ''
  ): Promise<{ relativePath: string; hash: string | null }> {
    const absPath = resolveWorkspacePath(workspaceRoot, relativePath);
    const normalized = normalizeRelativePath(path.relative(path.resolve(workspaceRoot), absPath));
    if (isDirectory) {
      await fs.mkdir(absPath, { recursive: true });
      return { relativePath: normalized, hash: null };
    }
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf8');
    return { relativePath: normalized, hash: sha256(content) };
  }

  async renameEntry(
    workspaceRoot: string,
    oldRelativePath: string,
    newRelativePath: string
  ): Promise<{ oldRelativePath: string; newRelativePath: string }> {
    const absOld = resolveWorkspacePath(workspaceRoot, oldRelativePath);
    const absNew = resolveWorkspacePath(workspaceRoot, newRelativePath);
    await fs.mkdir(path.dirname(absNew), { recursive: true });
    await fs.rename(absOld, absNew);
    return {
      oldRelativePath: normalizeRelativePath(path.relative(path.resolve(workspaceRoot), absOld)),
      newRelativePath: normalizeRelativePath(path.relative(path.resolve(workspaceRoot), absNew))
    };
  }

  async deleteEntry(workspaceRoot: string, relativePath: string): Promise<void> {
    const absPath = resolveWorkspacePath(workspaceRoot, relativePath);
    if (absPath === path.resolve(workspaceRoot)) {
      throw new HexwrightError('VALIDATION_ERROR', 'Refusing to delete workspace root.');
    }
    await fs.rm(absPath, { recursive: true, force: true });
  }

  async searchProject(
    workspaceRoot: string,
    query: string,
    options?: { caseSensitive?: boolean; regex?: boolean; maxResults?: number; excludedPaths?: string[] }
  ): Promise<ProjectSearchMatch[]> {
    const maxResults = options?.maxResults ?? 150;
    const caseSensitive = options?.caseSensitive ?? false;
    const useRegex = options?.regex ?? false;
    let compiledRegex: RegExp | null = null;
    if (useRegex) {
      try {
        compiledRegex = new RegExp(query, caseSensitive ? 'g' : 'gi');
      } catch (err) {
        throw new HexwrightError(
          'VALIDATION_ERROR',
          `Invalid search regular expression "${query}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    const needle = caseSensitive ? query : query.toLowerCase();
    const isIgnored = buildIgnoreMatcher(workspaceRoot, options?.excludedPaths ?? []);
    const matches: ProjectSearchMatch[] = [];

    const walk = async (absDir: string): Promise<void> => {
      if (matches.length >= maxResults) return;
      const entries = await fs.readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= maxResults) return;
        if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        const absPath = path.join(absDir, entry.name);
        const relPath = normalizeRelativePath(path.relative(workspaceRoot, absPath));
        if (isIgnored(entry.isDirectory() ? `${relPath}/` : relPath)) continue;

        if (entry.isDirectory()) {
          await walk(absPath);
        } else if (entry.isFile()) {
          let stat;
          try {
            stat = await fs.stat(absPath);
          } catch {
            continue;
          }
          if (stat.size > MAX_SEARCH_FILE_BYTES) continue;
          let buf: Buffer;
          try {
            buf = await fs.readFile(absPath);
          } catch {
            continue;
          }
          // Skip binary files containing null bytes in first 2KB
          if (buf.subarray(0, 2048).includes(0)) continue;
          const text = buf.toString('utf8');
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const lineText = lines[i] ?? '';
            if (compiledRegex) {
              compiledRegex.lastIndex = 0;
              const m = compiledRegex.exec(lineText);
              if (m && m[0].length > 0) {
                matches.push({
                  relativePath: relPath,
                  line: i + 1,
                  column: m.index + 1,
                  lineText: lineText.slice(0, 240),
                  matchText: m[0]
                });
                if (matches.length >= maxResults) return;
              }
            } else {
              const hay = caseSensitive ? lineText : lineText.toLowerCase();
              const idx = hay.indexOf(needle);
              if (idx !== -1) {
                matches.push({
                  relativePath: relPath,
                  line: i + 1,
                  column: idx + 1,
                  lineText: lineText.slice(0, 240),
                  matchText: lineText.slice(idx, idx + query.length)
                });
                if (matches.length >= maxResults) return;
              }
            }
          }
        }
      }
    };

    await walk(path.resolve(workspaceRoot));
    return matches;
  }

  async replaceInProject(
    workspaceRoot: string,
    query: string,
    replacement: string,
    options?: { caseSensitive?: boolean; regex?: boolean; includePaths?: string[]; excludedPaths?: string[] }
  ): Promise<{ filesModified: string[]; totalReplacements: number }> {
    const caseSensitive = options?.caseSensitive ?? false;
    const useRegex = options?.regex ?? false;
    let matcher: RegExp;
    try {
      const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      matcher = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
    } catch (err) {
      throw new HexwrightError(
        'VALIDATION_ERROR',
        `Invalid replace pattern "${query}": ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const candidates =
      options?.includePaths && options.includePaths.length > 0
        ? options.includePaths.map(normalizeRelativePath)
        : await this.listAllFiles(workspaceRoot, options?.excludedPaths ?? []);

    const filesModified: string[] = [];
    let totalReplacements = 0;

    for (const rel of candidates) {
      const absPath = resolveWorkspacePath(workspaceRoot, rel);
      let stat;
      try {
        stat = await fs.stat(absPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) continue;
      const rawBuf = await fs.readFile(absPath);
      if (rawBuf.subarray(0, 2048).includes(0)) continue;
      const original = rawBuf.toString('utf8');
      let fileCount = 0;
      const updated = original.replace(matcher, (...args) => {
        fileCount++;
        if (useRegex) {
          // Support $1, $2 capture groups cleanly via single-match replace
          const matched = String(args[0] ?? '');
          return matched.replace(new RegExp(query, caseSensitive ? '' : 'i'), replacement);
        }
        return replacement;
      });
      if (fileCount > 0 && updated !== original) {
        await this.writeFile(workspaceRoot, rel, updated, { force: true });
        filesModified.push(rel);
        totalReplacements += fileCount;
      }
    }

    return { filesModified, totalReplacements };
  }

  async listAllFiles(workspaceRoot: string, excludedPaths: string[] = []): Promise<string[]> {
    const isIgnored = buildIgnoreMatcher(workspaceRoot, excludedPaths);
    const files: string[] = [];
    const walk = async (absDir: string): Promise<void> => {
      const entries = await fs.readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        const absPath = path.join(absDir, entry.name);
        const relPath = normalizeRelativePath(path.relative(workspaceRoot, absPath));
        if (isIgnored(entry.isDirectory() ? `${relPath}/` : relPath)) continue;
        if (entry.isDirectory()) {
          await walk(absPath);
        } else if (entry.isFile()) {
          files.push(relPath);
        }
      }
    };
    await walk(path.resolve(workspaceRoot));
    return files;
  }
}
