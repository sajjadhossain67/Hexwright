import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { HexwrightError } from '@hexwright/contracts';
import { normalizeRelativePath } from './filesystem.js';

const execFileAsync = promisify(execFile);

export interface WorktreeHandle {
  isWorktree: boolean;
  rootPath: string;
  baseRevision: string | null;
  branchName: string | null;
}

export interface WorktreeDiffEntry {
  relativePath: string;
  kind: 'modify' | 'create' | 'delete';
  baseContent: string | null;
  content: string;
}

export class WorktreeManager {
  private readonly nonGitWriteLocks = new Map<string, Promise<void>>();

  async createIsolatedWorktree(workspaceRoot: string, taskId: string): Promise<WorktreeHandle> {
    const resolvedRoot = path.resolve(workspaceRoot);
    let baseRevision: string | null = null;
    try {
      const rev = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: resolvedRoot,
        windowsHide: true
      });
      baseRevision = rev.stdout.trim() || null;
    } catch {
      // Non-Git folder or repo without initial commit -> serialized writes on workspace root
      return {
        isWorktree: false,
        rootPath: resolvedRoot,
        baseRevision: null,
        branchName: null
      };
    }

    const shortId = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-10) || crypto.randomBytes(4).toString('hex');
    const branchName = `hexwright/task-${shortId}`;
    const wtRoot = path.join(os.tmpdir(), 'hexwright-worktrees', `${path.basename(resolvedRoot)}-${shortId}`);
    await fs.mkdir(path.dirname(wtRoot), { recursive: true });
    if (fsSync.existsSync(wtRoot)) {
      await fs.rm(wtRoot, { recursive: true, force: true });
    }

    try {
      await execFileAsync('git', ['worktree', 'add', '-b', branchName, wtRoot, baseRevision!], {
        cwd: resolvedRoot,
        windowsHide: true
      });
    } catch (err) {
      throw new HexwrightError(
        'GIT_ERROR',
        `Failed to create isolated Git worktree: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    return {
      isWorktree: true,
      rootPath: wtRoot,
      baseRevision,
      branchName
    };
  }

  async collectWorktreeChanges(worktreePath: string, baseRevision: string): Promise<WorktreeDiffEntry[]> {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: worktreePath,
      windowsHide: true
    });
    const entries: WorktreeDiffEntry[] = [];
    const seen = new Set<string>();

    // Collect tracked changes vs baseRevision AND untracked files
    const diffNames = await execFileAsync('git', ['diff', '--name-status', baseRevision], {
      cwd: worktreePath,
      windowsHide: true
    }).catch(() => ({ stdout: '' }));

    const readBaseAtRev = async (rel: string): Promise<string | null> => {
      try {
        const res = await execFileAsync('git', ['show', `${baseRevision}:${rel}`], {
          cwd: worktreePath,
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true
        });
        return res.stdout;
      } catch {
        return null;
      }
    };

    for (const line of diffNames.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [status, ...rest] = line.split('\t');
      const rel = normalizeRelativePath(rest.pop() ?? '');
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      const abs = path.join(worktreePath, rel);
      const baseContent = await readBaseAtRev(rel);
      if (status?.startsWith('D') || !fsSync.existsSync(abs)) {
        entries.push({ relativePath: rel, kind: 'delete', baseContent, content: '' });
      } else {
        const content = await fs.readFile(abs, 'utf8');
        entries.push({ relativePath: rel, kind: status?.startsWith('A') ? 'create' : 'modify', baseContent, content });
      }
    }

    for (const line of stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const rel = normalizeRelativePath(line.slice(3).trim().replace(/^"|"$/g, ''));
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      const abs = path.join(worktreePath, rel);
      const baseContent = code === '??' ? null : await readBaseAtRev(rel);
      if (code.includes('D') || !fsSync.existsSync(abs)) {
        entries.push({ relativePath: rel, kind: 'delete', baseContent, content: '' });
      } else {
        const content = await fs.readFile(abs, 'utf8');
        entries.push({ relativePath: rel, kind: code === '??' ? 'create' : 'modify', baseContent, content });
      }
    }

    return entries;
  }

  async removeWorktree(workspaceRoot: string, worktreePath: string | null, branchName: string | null): Promise<void> {
    if (!worktreePath) return;
    const resolvedRoot = path.resolve(workspaceRoot);
    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: resolvedRoot,
        windowsHide: true
      });
    } catch {
      await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      await execFileAsync('git', ['worktree', 'prune'], { cwd: resolvedRoot, windowsHide: true }).catch(() => {});
    }
    if (branchName) {
      await execFileAsync('git', ['branch', '-D', branchName], { cwd: resolvedRoot, windowsHide: true }).catch(() => {});
    }
  }

  async withSerializedWorkspaceWrite<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(workspaceRoot);
    const prev = this.nonGitWriteLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    this.nonGitWriteLocks.set(key, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
