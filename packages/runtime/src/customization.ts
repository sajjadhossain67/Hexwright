import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { HookDefinition, ScopedInstruction, SkillDescriptor } from '@hexwright/contracts';

const execFileAsync = promisify(execFile);

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of (m[1] ?? '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      const k = line.slice(0, colon).trim().toLowerCase();
      const v = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
      meta[k] = v;
    }
  }
  return { meta, body: (m[2] ?? '').trim() };
}

export class WorkspaceCustomizationLoader {
  async loadInstructions(workspaceRoot: string, globalInstructions: string, workspaceSettingsInstructions: string): Promise<ScopedInstruction[]> {
    const list: ScopedInstruction[] = [];
    if (globalInstructions.trim()) {
      list.push({ origin: 'Hexwright Global Defaults', scope: 'global', content: globalInstructions.trim() });
    }
    if (workspaceSettingsInstructions.trim()) {
      list.push({ origin: 'Workspace Settings', scope: 'workspace', content: workspaceSettingsInstructions.trim() });
    }

    const candidates = [
      { rel: '.hexwright/INSTRUCTIONS.md', scope: 'workspace' as const },
      { rel: 'AGENTS.md', scope: 'workspace' as const },
      { rel: 'CLAUDE.md', scope: 'workspace' as const }
    ];
    for (const c of candidates) {
      const abs = path.join(workspaceRoot, c.rel);
      if (fsSync.existsSync(abs)) {
        try {
          const text = (await fs.readFile(abs, 'utf8')).trim();
          if (text) list.push({ origin: c.rel, scope: c.scope, content: text });
        } catch {
          // ignore unreadable file
        }
      }
    }
    return list;
  }

  async loadSkills(workspaceRoot: string): Promise<SkillDescriptor[]> {
    const skills: SkillDescriptor[] = [];
    const dirs: Array<{ dir: string; scope: 'workspace' | 'user' }> = [
      { dir: path.join(workspaceRoot, '.hexwright', 'skills'), scope: 'workspace' },
      { dir: path.join(os.homedir(), '.hexwright', 'skills'), scope: 'user' }
    ];

    for (const { dir, scope } of dirs) {
      if (!fsSync.existsSync(dir)) continue;
      let entries: fsSync.Dirent[];
      try {
        entries = fsSync.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const skillFile = path.join(dir, e.name, 'SKILL.md');
        if (!fsSync.existsSync(skillFile)) continue;
        try {
          const raw = await fs.readFile(skillFile, 'utf8');
          const { meta, body } = parseFrontmatter(raw);
          skills.push({
            name: meta.name || e.name,
            description: meta.description || `Workspace skill from ${e.name}`,
            originPath: scope === 'workspace' ? `.hexwright/skills/${e.name}/SKILL.md` : skillFile,
            scope,
            body
          });
        } catch {
          // skip unreadable skill
        }
      }
    }
    return skills;
  }

  async loadHooks(workspaceRoot: string, persistedStates: Record<string, boolean>): Promise<HookDefinition[]> {
    const hooksFile = path.join(workspaceRoot, '.hexwright', 'hooks.json');
    if (!fsSync.existsSync(hooksFile)) return [];
    try {
      const raw = JSON.parse(await fs.readFile(hooksFile, 'utf8')) as {
        hooks?: Array<{ id?: string; event?: HookDefinition['event']; command?: string; args?: string[]; enabled?: boolean }>;
      };
      const items = Array.isArray(raw.hooks) ? raw.hooks : [];
      return items
        .filter((h): h is { id?: string; event: HookDefinition['event']; command: string; args?: string[]; enabled?: boolean } =>
          Boolean(h.event && h.command)
        )
        .map((h, i) => {
          const id = h.id || `hook_${h.event}_${i}`;
          const enabled = id in persistedStates ? Boolean(persistedStates[id]) : h.enabled !== false;
          return {
            id,
            event: h.event,
            command: h.command,
            args: Array.isArray(h.args) ? h.args : [],
            originPath: '.hexwright/hooks.json',
            enabled
          };
        });
    } catch {
      return [];
    }
  }

  async executeHooks(
    hooks: HookDefinition[],
    event: HookDefinition['event'],
    workspaceRoot: string,
    trusted: boolean,
    envPayload: Record<string, string>
  ): Promise<Array<{ hookId: string; ran: boolean; exitCode: number | null; output: string }>> {
    const matching = hooks.filter((h) => h.event === event);
    const results: Array<{ hookId: string; ran: boolean; exitCode: number | null; output: string }> = [];
    for (const h of matching) {
      if (!trusted || !h.enabled) {
        results.push({
          hookId: h.id,
          ran: false,
          exitCode: null,
          output: !trusted ? 'Skipped: workspace not trusted' : 'Skipped: hook disabled'
        });
        continue;
      }
      try {
        const res = await execFileAsync(h.command, h.args, {
          cwd: workspaceRoot,
          env: { ...process.env, ...envPayload, HEXWRIGHT_HOOK_EVENT: event },
          windowsHide: true,
          timeout: 15_000
        });
        results.push({ hookId: h.id, ran: true, exitCode: 0, output: (res.stdout + res.stderr).trim() });
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
        results.push({
          hookId: h.id,
          ran: true,
          exitCode: typeof e.code === 'number' ? e.code : 1,
          output: ((e.stdout || '') + (e.stderr || e.message || '')).trim()
        });
      }
    }
    return results;
  }
}
