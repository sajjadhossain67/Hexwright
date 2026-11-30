import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findMatchingWorkspacePath,
  GitService,
  IsolatedTaskRunner,
  TerminalManager,
  TypeScriptLanguageRuntime,
  WorkspaceFileSystem
} from '@hexwright/runtime';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  }
});

describe('Runtime services: FS sandbox, Unicode/spaces, TS nav, Git, PTY, Isolated runner', () => {
  it('enforces workspace path boundary, handles spaces & Unicode, and detects external conflicts', async () => {
    const ws = makeTempDir('hexwright space café ');
    const wfs = new WorkspaceFileSystem();

    // Reject path traversal
    await expect(wfs.readFile(ws, '../escape.txt')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_WORKSPACE' });

    // Create & read Unicode + space path
    const rel = 'src/café résumé/hello world.ts';
    const created = await wfs.createEntry(ws, rel, false, 'export const greeting = "héllo";\n');
    const read = await wfs.readFile(ws, rel);
    expect(read.content).toContain('héllo');
    expect(read.hash).toBe(created.hash);

    // Simulate external disk edit then attempt write with stale expectedDiskHash
    fs.writeFileSync(path.join(ws, rel), 'export const greeting = "external edit";\n', 'utf8');
    await expect(
      wfs.writeFile(ws, rel, 'export const greeting = "user dirty edit";\n', { expectedDiskHash: read.hash })
    ).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
  });

  it('provides TypeScript diagnostics, hover, and Go to Definition across files', async () => {
    const ws = makeTempDir('hexwright-ts-');
    const wfs = new WorkspaceFileSystem();
    await wfs.createEntry(
      ws,
      'src/math.ts',
      false,
      '/** Adds two numbers */\nexport function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n'
    );
    await wfs.createEntry(
      ws,
      'src/main.ts',
      false,
      'import { addNumbers } from "./math";\nexport const total = addNumbers(2, 3);\nexport const broken: number = "oops";\n'
    );

    const tsRuntime = new TypeScriptLanguageRuntime();
    const diags = tsRuntime.getDiagnostics(ws, 'src/main.ts');
    expect(diags.some((d) => d.severity === 'error' && d.message.includes('not assignable to type'))).toBe(true);

    // Line 2 col 24 points inside `addNumbers` call
    const defs = tsRuntime.getDefinition(ws, 'src/main.ts', 2, 24);
    expect(defs.length).toBeGreaterThan(0);
    expect(defs[0]?.relativePath).toBe('src/math.ts');
    expect(defs[0]?.line).toBe(2);

    const hover = tsRuntime.getHover(ws, 'src/main.ts', 2, 24);
    expect(hover?.contents).toContain('addNumbers');

    // Document symbols (Outline) + Find All References + Format Document
    const syms = tsRuntime.getDocumentSymbols(ws, 'src/math.ts');
    expect(syms.some((s) => s.name === 'addNumbers' && s.line === 2)).toBe(true);

    const refs = tsRuntime.getReferences(ws, 'src/math.ts', 2, 17);
    expect(refs.some((r) => r.relativePath === 'src/main.ts' && r.line === 2)).toBe(true);

    const ugly = 'export function   foo(a:number,b:number){return a+b;}\n';
    const formatted = tsRuntime.formatDocument(ws, 'src/math.ts', ugly, 2);
    expect(formatted).toContain('foo(a: number, b: number)');
    tsRuntime.disposeWorkspace(ws);
  });

  it('supports regex project search, project-wide replace, and rejects invalid regex cleanly', async () => {
    const ws = makeTempDir('hexwright-regex-');
    const wfs = new WorkspaceFileSystem();
    await wfs.createEntry(ws, 'a.ts', false, 'const foo1 = 10;\nconst foo2 = 20;\n');
    await wfs.createEntry(ws, 'b.ts', false, 'const bar = foo1 + foo2;\n');

    const matches = await wfs.searchProject(ws, 'foo\\d+', { regex: true });
    expect(matches.length).toBe(3);

    await expect(wfs.searchProject(ws, '[unclosed', { regex: true })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });

    const replaced = await wfs.replaceInProject(ws, 'foo(\\d+)', 'item_$1', { regex: true });
    expect(replaced.filesModified.length).toBe(2);
    expect(replaced.totalReplacements).toBe(4);
    expect((await wfs.readFile(ws, 'b.ts')).content).toContain('item_1 + item_2');
  });

  it('supports non-Git folders and stages/commits one file while keeping another unstaged', async () => {
    const nonGitDir = makeTempDir('hexwright-nogit-');
    const git = new GitService();
    const nonGitStatus = await git.getStatus(nonGitDir);
    expect(nonGitStatus.isGitRepo).toBe(false);

    // Now initialize git repo and test selective staging/commit
    execFileSync('git', ['init'], { cwd: nonGitDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Hexwright Tester'], { cwd: nonGitDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tester@hexwright.local'], { cwd: nonGitDir, windowsHide: true });

    fs.writeFileSync(path.join(nonGitDir, 'a.txt'), 'initial a\n');
    fs.writeFileSync(path.join(nonGitDir, 'b.txt'), 'initial b\n');
    execFileSync('git', ['add', '.'], { cwd: nonGitDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: nonGitDir, windowsHide: true });

    fs.writeFileSync(path.join(nonGitDir, 'a.txt'), 'modified a\n');
    fs.writeFileSync(path.join(nonGitDir, 'b.txt'), 'modified b\n');

    await git.stageFiles(nonGitDir, ['a.txt']);
    const beforeCommit = await git.getStatus(nonGitDir);
    expect(beforeCommit.files.find((f) => f.relativePath === 'a.txt')?.staged).toBe(true);
    expect(beforeCommit.files.find((f) => f.relativePath === 'b.txt')?.staged).toBe(false);

    const committed = await git.commit(nonGitDir, 'commit only a');
    expect(committed.commitHash.length).toBeGreaterThan(0);
    expect(committed.state.files.some((f) => f.relativePath === 'a.txt')).toBe(false);
    expect(committed.state.files.find((f) => f.relativePath === 'b.txt')?.unstaged).toBe(true);

    // Git branches, create & checkout, invalid branch rejection, and commit log
    const log = await git.getLog(nonGitDir, 5);
    expect(log[0]?.subject).toBe('commit only a');

    await git.checkoutBranch(nonGitDir, 'feature/top5', true);
    const branches = await git.listBranches(nonGitDir);
    expect(branches.some((b) => b.name === 'feature/top5' && b.current)).toBe(true);

    await expect(git.checkoutBranch(nonGitDir, 'bad branch name', true)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
  });

  it('spawns a real interactive PTY terminal, handles resize, and executes commands', async () => {
    const ws = makeTempDir('hexwright-pty-');
    const tm = new TerminalManager();
    let collected = '';
    const { terminalId } = tm.createTerminal(ws, 80, 20, {
      onData: (_id, data) => {
        collected += data;
      },
      onExit: () => {}
    });

    tm.resize(terminalId, 110, 30);
    tm.write(terminalId, 'Write-Output "HEXWRIGHT_PTY_ALIVE"\r\n');

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !collected.includes('HEXWRIGHT_PTY_ALIVE')) {
      await new Promise((r) => setTimeout(r, 120));
    }
    tm.kill(terminalId);
    expect(collected).toContain('HEXWRIGHT_PTY_ALIVE');
  });

  it('runs automated tasks with env allowlist (hiding secrets), network disabled, real exit codes, and cancellation', async () => {
    const ws = makeTempDir('hexwright-runner-');
    const runner = new IsolatedTaskRunner();
    process.env.OPENAI_API_KEY = 'sk-should-not-leak-to-task';

    try {
      const okRes = await runner.execute({
        workspaceId: 'ws1',
        workspaceRoot: ws,
        runId: 'run1',
        taskName: 'env-check',
        command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ key: process.env.OPENAI_API_KEY ?? null, netOff: process.env.HEXWRIGHT_NETWORK_DISABLED }))']
      });
      expect(okRes.exitCode).toBe(0);
      expect(okRes.status).toBe('passed');
      const parsed = JSON.parse(okRes.stdout.trim()) as { key: string | null; netOff: string };
      expect(parsed.key).toBeNull();
      expect(parsed.netOff).toBe('1');

      const failRes = await runner.execute({
        workspaceId: 'ws1',
        workspaceRoot: ws,
        runId: 'run1',
        taskName: 'fail-check',
        command: process.execPath,
        args: ['-e', 'process.exit(3)']
      });
      expect(failRes.exitCode).toBe(3);
      expect(failRes.status).toBe('failed');

      const ac = new AbortController();
      const cancelPromise = runner.execute({
        workspaceId: 'ws1',
        workspaceRoot: ws,
        runId: 'run_cancel',
        taskName: 'sleep-cancel',
        command: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("done"), 15000)'],
        signal: ac.signal
      });
      setTimeout(() => ac.abort(), 200);
      const cancelled = await cancelPromise;
      expect(cancelled.status).toBe('cancelled');
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it('resolves abbreviated, nested, and spaced workspace file paths reliably', () => {
    const ws = makeTempDir('hex-fuzzy-paths-');
    fs.mkdirSync(path.join(ws, 'kraken pay backend', 'accounts', 'management', 'commands'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'kraken pay Frontend', 'app', 'accounts'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'kraken pay backend', 'docs'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'kraken pay backend', 'accounts', 'views.py'), 'def views(): pass\n');
    fs.writeFileSync(path.join(ws, 'kraken pay backend', 'accounts', 'management', 'commands', 'invite_user.py'), 'class Command: pass\n');
    fs.writeFileSync(path.join(ws, 'kraken pay Frontend', 'app', 'page.tsx'), 'export default function Page() {}\n');
    fs.writeFileSync(path.join(ws, 'kraken pay Frontend', 'app', 'accounts', 'page.tsx'), 'export default function AccountsPage() {}\n');
    fs.writeFileSync(path.join(ws, 'kraken pay backend', 'docs', 'MIGRATION_AND_RELEASE.md'), '# Migration\n');

    // Exact match
    expect(findMatchingWorkspacePath(ws, 'kraken pay backend/accounts/views.py')).toBe('kraken pay backend/accounts/views.py');

    // Suffix / shorthand matches
    expect(findMatchingWorkspacePath(ws, 'backend/accounts/views.py')).toBe('kraken pay backend/accounts/views.py');
    expect(findMatchingWorkspacePath(ws, 'accounts/views.py')).toBe('kraken pay backend/accounts/views.py');
    expect(findMatchingWorkspacePath(ws, 'invite_user.py')).toBe('kraken pay backend/accounts/management/commands/invite_user.py');
    expect(findMatchingWorkspacePath(ws, 'frontend/app/page.tsx')).toBe('kraken pay Frontend/app/page.tsx');
    expect(findMatchingWorkspacePath(ws, 'app/accounts/page.tsx')).toBe('kraken pay Frontend/app/accounts/page.tsx');
    expect(findMatchingWorkspacePath(ws, 'MIGRATION_AND_RELEASE.md')).toBe('kraken pay backend/docs/MIGRATION_AND_RELEASE.md');

    // Completely new file keeps its requested path
    expect(findMatchingWorkspacePath(ws, 'src/new_feature.ts')).toBe('src/new_feature.ts');
  });
});
