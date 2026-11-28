import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { GitBranchInfo, GitCommitEntry, GitFileStatus, GitRepoState, HexwrightError } from '@hexwright/contracts';
import { resolveWorkspacePath } from './filesystem.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string; code?: number | string };
    throw new HexwrightError(
      'GIT_ERROR',
      (e.stderr || e.message || 'Git command failed').trim(),
      { details: { args, exitCode: e.code } }
    );
  }
}

export class GitService {
  async isGitRepository(workspaceRoot: string): Promise<boolean> {
    try {
      const { stdout } = await runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async getStatus(workspaceRoot: string): Promise<GitRepoState> {
    const isRepo = await this.isGitRepository(workspaceRoot);
    if (!isRepo) {
      return {
        isGitRepo: false,
        branch: null,
        ahead: 0,
        behind: 0,
        files: [],
        headCommit: null,
        error: null
      };
    }

    const { stdout } = await runGit(workspaceRoot, ['status', '--porcelain=v1', '-b', '-uall']);
    const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
    let branch: string | null = null;
    let ahead = 0;
    let behind = 0;
    const files: GitFileStatus[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3);
        const branchPart = header.split('...')[0] ?? header;
        branch = branchPart.replace(/^No commits yet on /, '').trim();
        const aheadMatch = /ahead (\d+)/.exec(header);
        const behindMatch = /behind (\d+)/.exec(header);
        if (aheadMatch?.[1]) ahead = Number(aheadMatch[1]);
        if (behindMatch?.[1]) behind = Number(behindMatch[1]);
        continue;
      }
      if (line.length < 4) continue;
      const indexStatus = line[0] ?? ' ';
      const workTreeStatus = line[1] ?? ' ';
      let relPath = line.slice(3).trim();
      if (relPath.startsWith('"') && relPath.endsWith('"')) {
        relPath = relPath.slice(1, -1);
      }
      if (relPath.includes(' -> ')) {
        relPath = relPath.split(' -> ').pop() ?? relPath;
      }
      const untracked = indexStatus === '?' && workTreeStatus === '?';
      files.push({
        relativePath: relPath,
        indexStatus,
        workTreeStatus,
        staged: !untracked && indexStatus !== ' ',
        unstaged: untracked || workTreeStatus !== ' ',
        untracked
      });
    }

    let headCommit: string | null = null;
    try {
      const head = await runGit(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
      headCommit = head.stdout.trim() || null;
    } catch {
      headCommit = null;
    }

    return {
      isGitRepo: true,
      branch,
      ahead,
      behind,
      files,
      headCommit,
      error: null
    };
  }

  async getDiff(workspaceRoot: string, relativePath?: string, staged = false): Promise<string> {
    if (!(await this.isGitRepository(workspaceRoot))) {
      return '';
    }
    const args = ['diff'];
    if (staged) args.push('--cached');
    if (relativePath) {
      resolveWorkspacePath(workspaceRoot, relativePath);
      args.push('--', relativePath);
    }
    const { stdout } = await runGit(workspaceRoot, args);
    if (stdout.trim().length > 0 || !relativePath || staged) {
      return stdout;
    }

    // If untracked file, synthesize unified diff preview against /dev/null
    const absPath = resolveWorkspacePath(workspaceRoot, relativePath);
    try {
      const content = await fs.readFile(absPath, 'utf8');
      const lines = content.split(/\r?\n/);
      return [
        `--- /dev/null`,
        `+++ b/${relativePath.replace(/\\/g, '/')}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((l) => `+${l}`)
      ].join('\n');
    } catch {
      return '';
    }
  }

  async stageFiles(workspaceRoot: string, relativePaths: string[]): Promise<GitRepoState> {
    for (const p of relativePaths) {
      resolveWorkspacePath(workspaceRoot, p);
    }
    await runGit(workspaceRoot, ['add', '--', ...relativePaths]);
    return this.getStatus(workspaceRoot);
  }

  async unstageFiles(workspaceRoot: string, relativePaths: string[]): Promise<GitRepoState> {
    for (const p of relativePaths) {
      resolveWorkspacePath(workspaceRoot, p);
    }
    try {
      await runGit(workspaceRoot, ['reset', 'HEAD', '--', ...relativePaths]);
    } catch {
      await runGit(workspaceRoot, ['rm', '--cached', '--', ...relativePaths]);
    }
    return this.getStatus(workspaceRoot);
  }

  async commit(workspaceRoot: string, message: string): Promise<{ commitHash: string; state: GitRepoState }> {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new HexwrightError('VALIDATION_ERROR', 'Commit message cannot be empty.');
    }
    await runGit(workspaceRoot, ['commit', '-m', trimmed]);
    const head = await runGit(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
    const state = await this.getStatus(workspaceRoot);
    return { commitHash: head.stdout.trim(), state };
  }

  async initRepo(workspaceRoot: string): Promise<GitRepoState> {
    await runGit(path.resolve(workspaceRoot), ['init']);
    return this.getStatus(workspaceRoot);
  }

  async listBranches(workspaceRoot: string): Promise<GitBranchInfo[]> {
    if (!(await this.isGitRepository(workspaceRoot))) return [];
    const { stdout } = await runGit(workspaceRoot, ['branch', '--format=%(HEAD)|%(refname:short)']);
    return stdout
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((line) => {
        const [head, name] = line.split('|');
        return { name: (name ?? '').trim(), current: head?.trim() === '*' };
      })
      .filter((b) => b.name.length > 0);
  }

  async checkoutBranch(workspaceRoot: string, branch: string, create = false): Promise<GitRepoState> {
    const clean = branch.trim();
    if (!clean || /[\s~^:?*[\]\\]/.test(clean) || clean.startsWith('-')) {
      throw new HexwrightError('VALIDATION_ERROR', `Invalid Git branch name: "${branch}"`);
    }
    const args = create ? ['checkout', '-b', clean] : ['checkout', clean];
    await runGit(workspaceRoot, args);
    return this.getStatus(workspaceRoot);
  }

  async getLog(workspaceRoot: string, limit = 15): Promise<GitCommitEntry[]> {
    if (!(await this.isGitRepository(workspaceRoot))) return [];
    try {
      const { stdout } = await runGit(workspaceRoot, [
        'log',
        `-n`,
        String(limit),
        '--pretty=format:%h%x1f%an%x1f%ar%x1f%s'
      ]);
      return stdout
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((line) => {
          const [hash = '', author = '', relativeDate = '', subject = ''] = line.split('\x1f');
          return { hash, author, relativeDate, subject };
        });
    } catch {
      // Unborn HEAD (no commits yet)
      return [];
    }
  }
}
