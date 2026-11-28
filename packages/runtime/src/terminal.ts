import crypto from 'node:crypto';
import path from 'node:path';
import * as pty from '@lydell/node-pty';

export interface TerminalHandlers {
  onData: (terminalId: string, data: string) => void;
  onExit: (terminalId: string, exitCode: number) => void;
}

export class TerminalManager {
  private readonly sessions = new Map<string, pty.IPty>();

  createTerminal(
    workspaceRoot: string,
    cols: number,
    rows: number,
    handlers: TerminalHandlers
  ): { terminalId: string; shell: string } {
    const terminalId = `term_${crypto.randomUUID()}`;
    const shell =
      process.platform === 'win32'
        ? process.env.ComSpec && process.env.HEXWRIGHT_SHELL === 'cmd'
          ? process.env.ComSpec
          : 'powershell.exe'
        : process.env.SHELL || '/bin/bash';
    const args = process.platform === 'win32' && shell.toLowerCase().includes('powershell') ? ['-NoLogo'] : [];

    const ptyProcess = pty.spawn(shell, args, {
      name: 'xterm-256color',
      cols: Math.max(20, cols),
      rows: Math.max(5, rows),
      cwd: path.resolve(workspaceRoot),
      env: process.env as Record<string, string>,
      useConpty: process.platform === 'win32'
    });

    ptyProcess.onData((data) => handlers.onData(terminalId, data));
    ptyProcess.onExit(({ exitCode }) => {
      this.sessions.delete(terminalId);
      handlers.onExit(terminalId, exitCode ?? 0);
    });

    this.sessions.set(terminalId, ptyProcess);
    return { terminalId, shell };
  }

  write(terminalId: string, data: string): void {
    const proc = this.sessions.get(terminalId);
    if (proc) proc.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const proc = this.sessions.get(terminalId);
    if (proc) {
      proc.resize(Math.max(10, cols), Math.max(5, rows));
    }
  }

  kill(terminalId: string): void {
    const proc = this.sessions.get(terminalId);
    if (proc) {
      this.sessions.delete(terminalId);
      try {
        proc.kill();
      } catch {
        // ignore already exited
      }
    }
  }

  killAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.kill(id);
    }
  }

  hasTerminal(terminalId: string): boolean {
    return this.sessions.has(terminalId);
  }
}
