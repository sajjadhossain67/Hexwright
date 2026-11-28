#!/usr/bin/env node
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { HexwrightBackend } from '@hexwright/core';

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function defaultDbPath(): string {
  if (process.env.HEXWRIGHT_DB_PATH) return path.resolve(process.env.HEXWRIGHT_DB_PATH);
  if (process.env.HEXWRIGHT_DATA_DIR) return path.join(path.resolve(process.env.HEXWRIGHT_DATA_DIR), 'hexwright.db');
  const appData =
    process.platform === 'win32'
      ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
      : path.join(os.homedir(), '.config');
  return path.join(appData, '@hexwright', 'desktop', 'hexwright.db');
}

function parseFlags(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string[]>;
} {
  const [command = 'help', ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        (flags[key] ??= []).push(next);
        i++;
      } else {
        (flags[key] ??= []).push('true');
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, positionals, flags };
}

export async function runMalvekCli(argv: string[]): Promise<CliResult> {
  const { command, positionals, flags } = parseFlags(argv);
  const out: string[] = [];
  const err: string[] = [];

  if (command === 'help' || command === '--help' || command === '-h') {
    out.push(
      [
        'Malvek CLI — Terminal interface sharing Hexwright desktop session store & agent backend',
        '',
        'Usage:',
        '  malvek ask "<prompt>" [--workspace <dir>] [--file <rel>] [--provider <id>] [--model <id>] [--session <id>]',
        '  malvek plan "<prompt>" [--workspace <dir>] [--file <rel>] [--session <id>]',
        '  malvek build "<prompt>" [--workspace <dir>] [--file <rel>] [--session <id>]',
        '  malvek review "<prompt>" [--workspace <dir>] [--provider <id>] [--model <id>]',
        '  malvek resume <sessionId> ["<follow-up prompt>"] [--mode ask|plan|build]',
        '  malvek rewind <proposalId> [--preview]',
        '  malvek sessions [--workspace <dir>]',
        '  malvek instructions [--workspace <dir>]'
      ].join('\n')
    );
    return { exitCode: 0, stdout: out.join('\n'), stderr: '' };
  }

  const dbPath = flags.db?.[0] ? path.resolve(flags.db[0]) : defaultDbPath();
  const workspaceDir = path.resolve(flags.workspace?.[0] || process.cwd());
  const backend = new HexwrightBackend({
    dbPath,
    allowWindowsDpapi: true
  });
  const ownerId = `cli_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;

  try {
    const { workspace } = await backend.openWorkspace(workspaceDir);

    if (command === 'sessions') {
      const sessions = backend.storage.listSessions(workspace.id);
      if (sessions.length === 0) {
        out.push(`No sessions recorded for ${workspace.rootPath}`);
      } else {
        for (const s of sessions) {
          out.push(`${s.id} | ${s.updatedAt} | ${s.modelId ?? '(unset)'} | ${s.title}`);
        }
      }
      return { exitCode: 0, stdout: out.join('\n'), stderr: '' };
    }

    if (command === 'instructions') {
      const custom = await backend.workflows.getCustomization(workspace.id);
      out.push(`Workspace: ${workspace.rootPath} (trusted=${custom.trusted})`);
      out.push(`Instructions (${custom.instructions.length}):`);
      for (const i of custom.instructions) {
        out.push(`  - [${i.scope}] ${i.origin}: ${i.content.slice(0, 120)}`);
      }
      out.push(`Skills (${custom.skills.length}): ${custom.skills.map((s) => `${s.name} (${s.originPath})`).join(', ') || 'none'}`);
      out.push(`Hooks (${custom.hooks.length}): ${custom.hooks.map((h) => `${h.id}:${h.enabled ? 'on' : 'off'}`).join(', ') || 'none'}`);
      return { exitCode: 0, stdout: out.join('\n'), stderr: '' };
    }

    if (command === 'rewind') {
      const proposalId = positionals[0];
      if (!proposalId) {
        err.push('Usage: malvek rewind <proposalId> [--preview]');
        return { exitCode: 1, stdout: '', stderr: err.join('\n') };
      }
      if (flags.preview) {
        const preview = await backend.workflows.previewRewind(proposalId);
        out.push(JSON.stringify(preview, null, 2));
        return { exitCode: 0, stdout: out.join('\n'), stderr: '' };
      }
      const res = await backend.undoPatch({ proposalId, openBuffers: [] });
      out.push(JSON.stringify(res, null, 2));
      return { exitCode: res.applied ? 0 : 2, stdout: out.join('\n'), stderr: '' };
    }

    const resolveProviderAndModel = () => {
      const profiles = backend.listProviders();
      const profileId = flags.provider?.[0] || workspace.providerProfileId || profiles[0]?.id;
      const profile = profiles.find((p) => p.id === profileId || p.displayName === profileId);
      if (!profile) {
        throw new Error('No provider profile configured. Configure one in Hexwright Settings → Models.');
      }
      const modelId = flags.model?.[0] || workspace.modelId || profile.modelId;
      return { profile, modelId };
    };

    if (command === 'resume') {
      const sessionId = positionals[0];
      if (!sessionId) {
        err.push('Usage: malvek resume <sessionId> ["<follow-up prompt>"]');
        return { exitCode: 1, stdout: '', stderr: err.join('\n') };
      }
      const session = backend.storage.getSession(sessionId);
      if (!session) {
        err.push(`Session not found: ${sessionId}`);
        return { exitCode: 1, stdout: '', stderr: err.join('\n') };
      }
      const msgs = backend.storage.listMessages(sessionId);
      out.push(`Session: ${session.id} (${session.title}) — ${msgs.length} message(s)`);
      for (const m of msgs) {
        out.push(`[${m.role.toUpperCase()}] ${m.content}`);
      }

      const followUp = positionals.slice(1).join(' ').trim();
      if (followUp) {
        if (!backend.storage.acquireSessionLock(sessionId, ownerId)) {
          err.push(`Session ${sessionId} is currently locked by another active Hexwright/CLI client.`);
          return { exitCode: 2, stdout: out.join('\n'), stderr: err.join('\n') };
        }
        try {
          const { profile, modelId } = resolveProviderAndModel();
          const mode = (flags.mode?.[0] as 'ask' | 'plan' | 'build') || 'plan';
          const res = await backend.startRun({
            workspaceId: session.workspaceId,
            sessionId,
            mode,
            prompt: followUp,
            providerProfileId: profile.id,
            modelId,
            referencedFiles: flags.file ?? [],
            pinnedFiles: flags.file ?? [],
            excludedFiles: [],
            openBuffers: [],
            confirmedHostedSwitch: true
          });
          out.push(`\n[RESUMED RUN ${res.run.id} · ${res.run.status}]\n${res.run.assistantOutput}`);
        } finally {
          backend.storage.releaseSessionLock(sessionId, ownerId);
        }
      }
      return { exitCode: 0, stdout: out.join('\n'), stderr: '' };
    }

    if (command === 'review') {
      const prompt = positionals.join(' ').trim();
      if (!prompt) {
        err.push('Usage: malvek review "<prompt>"');
        return { exitCode: 1, stdout: '', stderr: err.join('\n') };
      }
      const { profile, modelId } = resolveProviderAndModel();
      const task = await backend.workflows.startBackgroundTask({
        workspaceId: workspace.id,
        title: `CLI Review: ${prompt.slice(0, 48)}`,
        prompt,
        role: 'reviewer',
        providerProfileId: profile.id,
        modelId
      });
      out.push(`[REVIEW TASK ${task.id} · ${task.status}]\n${task.summary}`);
      return { exitCode: task.status === 'failed' ? 1 : 0, stdout: out.join('\n'), stderr: '' };
    }

    if (command === 'ask' || command === 'plan' || command === 'build') {
      const prompt = positionals.join(' ').trim();
      if (!prompt) {
        err.push(`Usage: malvek ${command} "<prompt>"`);
        return { exitCode: 1, stdout: '', stderr: err.join('\n') };
      }
      const sessionId = flags.session?.[0];
      if (sessionId && !backend.storage.acquireSessionLock(sessionId, ownerId)) {
        err.push(`Session ${sessionId} is locked by another active client.`);
        return { exitCode: 2, stdout: '', stderr: err.join('\n') };
      }
      try {
        const { profile, modelId } = resolveProviderAndModel();
        const res = await backend.startRun({
          workspaceId: workspace.id,
          sessionId,
          mode: command,
          prompt,
          providerProfileId: profile.id,
          modelId,
          referencedFiles: flags.file ?? [],
          pinnedFiles: flags.file ?? [],
          excludedFiles: [],
          openBuffers: [],
          confirmedHostedSwitch: true
        });
        out.push(`SESSION_ID=${res.sessionId}`);
        out.push(`RUN_ID=${res.run.id} STATUS=${res.run.status}`);
        out.push(res.run.assistantOutput);
        if (res.proposals.length > 0) {
          out.push(`PROPOSALS=${res.proposals.map((p) => `${p.id}:${p.status}`).join(',')}`);
        }
        return { exitCode: res.run.status === 'failed' ? 1 : 0, stdout: out.join('\n'), stderr: '' };
      } finally {
        if (sessionId) backend.storage.releaseSessionLock(sessionId, ownerId);
      }
    }

    err.push(`Unknown malvek command: ${command}`);
    return { exitCode: 1, stdout: '', stderr: err.join('\n') };
  } catch (e) {
    err.push(e instanceof Error ? e.message : String(e));
    return { exitCode: 1, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    await backend.shutdown();
  }
}

// Direct CLI entrypoint when invoked from terminal
const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('cli', 'dist', 'index.js'));
if (isMain) {
  runMalvekCli(process.argv.slice(2)).then((res) => {
    if (res.stdout) process.stdout.write(`${res.stdout}\n`);
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    process.exit(res.exitCode);
  });
}
