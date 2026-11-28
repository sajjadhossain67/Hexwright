import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { HexwrightError, TaskExecutionResult } from '@hexwright/contracts';
import { resolveWorkspacePath } from './filesystem.js';
import { killProcessTree } from './localInference.js';

const MAX_STREAM_BYTES = 256 * 1024; // 256KB bounded output per stream

const SAFE_ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'TERM',
  'NODE_OPTIONS'
];

export interface RunTaskOptions {
  workspaceId: string;
  workspaceRoot: string;
  runId: string | null;
  taskName: string;
  command: string;
  args: string[];
  cwdRelative?: string;
  allowNetwork?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStart?: (task: TaskExecutionResult) => void;
  onOutput?: (taskId: string, stream: 'stdout' | 'stderr', chunk: string) => void;
}

export class IsolatedTaskRunner {
  private readonly activeProcesses = new Map<string, { proc: ChildProcess; runId: string | null }>();

  buildSanitizedEnv(allowNetwork: boolean): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of SAFE_ENV_ALLOWLIST) {
      const val = process.env[key];
      if (val !== undefined) {
        env[key] = val;
      }
    }
    env.CI = 'true';
    env.FORCE_COLOR = '0';
    env.HEXWRIGHT_ISOLATED_TASK = '1';
    if (!allowNetwork) {
      // Explicit proxy blackhole + marker to prevent accidental outbound network requests by tasks
      env.HEXWRIGHT_NETWORK_DISABLED = '1';
      env.HTTP_PROXY = 'http://127.0.0.1:9';
      env.HTTPS_PROXY = 'http://127.0.0.1:9';
      env.ALL_PROXY = 'http://127.0.0.1:9';
      env.NO_PROXY = '127.0.0.1,localhost';
    }
    return env;
  }

  async execute(options: RunTaskOptions): Promise<TaskExecutionResult> {
    const taskId = `task_${crypto.randomUUID()}`;
    const cwd = resolveWorkspacePath(options.workspaceRoot, options.cwdRelative || '.');
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const networkDisabled = !options.allowNetwork;

    const initial: TaskExecutionResult = {
      id: taskId,
      runId: options.runId,
      workspaceId: options.workspaceId,
      taskName: options.taskName,
      command: options.command,
      args: options.args,
      cwd,
      isolationMode: 'restricted-env-process',
      networkDisabled,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 0,
      status: 'running',
      startedAt,
      finishedAt: null
    };
    options.onStart?.(initial);

    if (options.signal?.aborted) {
      return {
        ...initial,
        status: 'cancelled',
        durationMs: 0,
        finishedAt: new Date().toISOString()
      };
    }

    const env = this.buildSanitizedEnv(!networkDisabled);
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(options.command) || options.command === 'npm' || options.command === 'npx';

    return new Promise<TaskExecutionResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let settled = false;
      let cancelled = false;

      let child: ChildProcess;
      try {
        child = spawn(options.command, options.args, {
          cwd: path.resolve(cwd),
          env,
          shell: useShell,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        resolve({
          ...initial,
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 127,
          status: 'failed',
          durationMs: Date.now() - startMs,
          finishedAt: new Date().toISOString()
        });
        return;
      }

      this.activeProcesses.set(taskId, { proc: child, runId: options.runId });

      const timeoutMs = options.timeoutMs ?? 120_000;
      const timer = setTimeout(() => {
        if (!settled && child.pid) {
          stderr += `\n[Hexwright Runner] Task exceeded ${timeoutMs}ms timeout and was terminated.`;
          killProcessTree(child.pid);
        }
      }, timeoutMs);

      const onAbort = () => {
        cancelled = true;
        if (child.pid) killProcessTree(child.pid);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const appendChunk = (stream: 'stdout' | 'stderr', buf: Buffer) => {
        const text = buf.toString('utf8');
        if (stream === 'stdout') {
          if (stdout.length < MAX_STREAM_BYTES) {
            stdout += text.slice(0, MAX_STREAM_BYTES - stdout.length);
            if (stdout.length >= MAX_STREAM_BYTES) truncated = true;
          } else {
            truncated = true;
          }
        } else {
          if (stderr.length < MAX_STREAM_BYTES) {
            stderr += text.slice(0, MAX_STREAM_BYTES - stderr.length);
            if (stderr.length >= MAX_STREAM_BYTES) truncated = true;
          } else {
            truncated = true;
          }
        }
        options.onOutput?.(taskId, stream, text);
      };

      child.stdout?.on('data', (b: Buffer) => appendChunk('stdout', b));
      child.stderr?.on('data', (b: Buffer) => appendChunk('stderr', b));

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.activeProcesses.delete(taskId);
        const status: TaskExecutionResult['status'] = cancelled
          ? 'cancelled'
          : exitCode === 0
            ? 'passed'
            : 'failed';
        resolve({
          ...initial,
          exitCode,
          signal,
          stdout,
          stderr,
          truncated,
          durationMs: Date.now() - startMs,
          status,
          finishedAt: new Date().toISOString()
        });
      };

      child.on('error', (err) => {
        stderr += (stderr ? '\n' : '') + err.message;
        finish(127, null);
      });

      child.on('close', (code, sig) => {
        finish(code, sig);
      });
    });
  }

  stopTask(taskId: string): boolean {
    const entry = this.activeProcesses.get(taskId);
    if (!entry) return false;
    if (entry.proc.pid) killProcessTree(entry.proc.pid);
    this.activeProcesses.delete(taskId);
    return true;
  }

  stopTasksForRun(runId: string): number {
    let killed = 0;
    for (const [taskId, entry] of [...this.activeProcesses.entries()]) {
      if (entry.runId === runId) {
        if (entry.proc.pid) killProcessTree(entry.proc.pid);
        this.activeProcesses.delete(taskId);
        killed++;
      }
    }
    return killed;
  }

  stopAll(): void {
    for (const taskId of [...this.activeProcesses.keys()]) {
      this.stopTask(taskId);
    }
  }

  describeIsolationStatus(): { mode: string; note: string } {
    return {
      mode: 'restricted-env-process',
      note: 'Automated tasks execute in workspace-bound child processes with an environment variable allowlist (no API keys), bounded output, process-tree cancellation, and network proxy blackholing enabled by default. For full OS-level container isolation, run verification in the developer terminal or a container environment.'
    };
  }
}

export function assertSafeCommand(command: string): void {
  if (!command || command.trim().length === 0) {
    throw new HexwrightError('VALIDATION_ERROR', 'Task command cannot be empty.');
  }
}
