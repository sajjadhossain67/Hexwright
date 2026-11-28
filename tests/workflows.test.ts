import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HexwrightBackend } from '@hexwright/core';
import { runMalvekCli } from '../apps/cli/src/index.js';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

describe('Codex / Claude Code / Antigravity Workflows in Hexwright', () => {
  let mockServer: http.Server;
  let mockOrigin = '';

  beforeAll(async () => {
    mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        messages?: Array<{ role: string; content: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content).join('\n');

      // Delayed inline completion for v1 (so v2 cancels/supersedes it)
      if (allText.includes('DELAY_V1_MARKER')) {
        await new Promise((r) => setTimeout(r, 400));
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'stale_v1()' } }] }));
        return;
      }
      if (allText.includes('FAST_V2_MARKER')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'fresh_v2()' } }] }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: `Planned response acknowledging: ${(body.messages ?? []).at(-1)?.content.slice(0, 60)}`
              }
            }
          ]
        })
      );
    });
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    const addr = mockServer.address();
    if (typeof addr === 'object' && addr) mockOrigin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => mockServer.close(() => r()));
  });

  it('loads scoped instructions, skills, persistent disabled hooks, and calls a local fixture MCP server only when trusted', async () => {
    const root = makeTmp('hexwright-custom-');
    const repo = path.join(root, 'repo');
    const dbPath = path.join(root, 'hexwright.db');
    fs.mkdirSync(path.join(repo, '.hexwright', 'skills', 'code-formatter'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hexwright', 'INSTRUCTIONS.md'), 'Always format exports alphabetically.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, '.hexwright', 'skills', 'code-formatter', 'SKILL.md'),
      '---\nname: code-formatter\ndescription: Repository formatting rules\n---\nUse 2-space indentation.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, '.hexwright', 'hooks.json'),
      JSON.stringify({
        hooks: [{ id: 'post-patch-echo', event: 'post_patch', command: process.execPath, args: ['-e', 'console.log("HOOK_RAN")'] }]
      }),
      'utf8'
    );

    // Local fixture stdio JSON-RPC 2.0 MCP server
    const mcpScript = path.join(root, 'mcp-fixture.mjs');
    fs.writeFileSync(
      mcpScript,
      [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "fixture-mcp", version: "1.0.0" }, capabilities: { tools: {} } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_repo", description: "Returns repo pong" }] } }) + "\\n");',
        '  } else if (msg.method === "tools/call") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "MCP_PONG:" + (msg.params?.arguments?.tag || "") }] } }) + "\\n");',
        '  }',
        '});'
      ].join('\n'),
      'utf8'
    );

    const b1 = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    const { workspace } = await b1.openWorkspace(repo);
    const custom1 = await b1.workflows.getCustomization(workspace.id);
    expect(custom1.instructions.some((i) => i.origin === '.hexwright/INSTRUCTIONS.md')).toBe(true);
    expect(custom1.skills.some((s) => s.name === 'code-formatter')).toBe(true);
    expect(custom1.hooks.some((h) => h.id === 'post-patch-echo' && h.enabled)).toBe(true);

    // Save MCP server -> blocked until workspace is trusted
    const srv = b1.storage.saveMcpServer({
      workspaceId: workspace.id,
      name: 'Fixture MCP',
      command: process.execPath,
      args: [mcpScript],
      env: {},
      enabled: true
    });
    await expect(b1.workflows.listMcpTools(workspace.id, srv.id)).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });

    // Trust workspace -> MCP tools/list & tools/call succeed!
    b1.storage.setWorkspaceTrust(workspace.id, true);
    const tools = await b1.workflows.listMcpTools(workspace.id, srv.id);
    expect(tools.some((t) => t.name === 'ping_repo')).toBe(true);
    const callRes = (await b1.workflows.callMcpTool(workspace.id, srv.id, 'ping_repo', { tag: 'hex' })) as {
      content?: Array<{ text?: string }>;
    };
    expect(callRes.content?.[0]?.text).toBe('MCP_PONG:hex');

    // Disable hook and reopen DB -> disabled hook must STAY disabled and NOT run
    b1.storage.setHookEnabled(workspace.id, 'post-patch-echo', false);
    await b1.shutdown();

    const b2 = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    try {
      const custom2 = await b2.workflows.getCustomization(workspace.id);
      expect(custom2.hooks.find((h) => h.id === 'post-patch-echo')?.enabled).toBe(false);
      const hookResults = await b2.workflows.runLifecycleHooks(workspace.id, 'post_patch', {});
      expect(hookResults[0]?.ran).toBe(false);
    } finally {
      await b2.shutdown();
    }
  });

  it('deduplicates scheduled job occurrences across two concurrent app instances and honors missed-run policy', async () => {
    const root = makeTmp('hexwright-sched-');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const dbPath = path.join(root, 'hexwright.db');

    const b1 = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    const b2 = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    try {
      const { workspace } = await b1.openWorkspace(repo);
      const pastDue = new Date(Date.now() - 120_000).toISOString();

      const runOnceJob = b1.storage.saveScheduledJob({
        workspaceId: workspace.id,
        name: 'Nightly Smoke',
        jobKind: 'test',
        promptOrCommand: `"${process.execPath}" -e "console.log('JOB_OK')"`,
        providerProfileId: null,
        modelId: null,
        intervalMinutes: 60,
        missedRunPolicy: 'run-once',
        enabled: true,
        nextRunAt: pastDue
      });

      const skipJob = b1.storage.saveScheduledJob({
        workspaceId: workspace.id,
        name: 'Skip Missed Job',
        jobKind: 'test',
        promptOrCommand: `${process.execPath} -e console.log("SHOULD_SKIP")`,
        providerProfileId: null,
        modelId: null,
        intervalMinutes: 1,
        missedRunPolicy: 'skip',
        enabled: true,
        nextRunAt: new Date(Date.now() - 300_000).toISOString()
      });

      // Two app instances tick simultaneously across the same due time!
      const [exec1, exec2] = await Promise.all([b1.workflows.tickScheduledJobs(), b2.workflows.tickScheduledJobs()]);
      const combinedRunOnce = [...exec1, ...exec2].filter((e) => e.jobId === runOnceJob.id);
      expect(combinedRunOnce).toHaveLength(1);
      expect(combinedRunOnce[0]?.status).toBe('completed');

      const combinedSkip = [...exec1, ...exec2].filter((e) => e.jobId === skipJob.id);
      expect(combinedSkip).toHaveLength(1);
      expect(combinedSkip[0]?.status).toBe('skipped');
    } finally {
      await b1.shutdown();
      await b2.shutdown();
    }
  });

  it('cancels stale inline completions when the developer types ahead to a newer buffer version', async () => {
    const root = makeTmp('hexwright-inline-');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const backend = new HexwrightBackend({ dbPath: path.join(root, 'hexwright.db'), forceSessionOnlyVault: true });
    try {
      const { workspace } = await backend.openWorkspace(repo);
      const profile = backend.saveProvider({
        displayName: 'Fast Inline',
        protocol: 'local-server',
        baseUrl: `${mockOrigin}/v1`,
        modelId: 'inline-fast',
        headers: [],
        capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 4096, usageReporting: false }
      });
      backend.updatePreferences({ inlineProviderProfileId: profile.id, inlineModelId: 'inline-fast' });

      const p1 = backend.workflows.inlineComplete({
        workspaceId: workspace.id,
        relativePath: 'app.ts',
        content: '// DELAY_V1_MARKER\nconst x = ',
        bufferVersion: 1,
        line: 2,
        column: 11
      });
      // Developer types ahead 50ms later -> bufferVersion 2 cancels v1!
      await new Promise((r) => setTimeout(r, 50));
      const p2 = backend.workflows.inlineComplete({
        workspaceId: workspace.id,
        relativePath: 'app.ts',
        content: '// FAST_V2_MARKER\nconst x = ',
        bufferVersion: 2,
        line: 2,
        column: 11
      });

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.stale).toBe(true);
      expect(r1.suggestion).toBe('');
      expect(r2.stale).toBe(false);
      expect(r2.suggestion).toBe('fresh_v2()');
    } finally {
      await backend.shutdown();
    }
  });

  it('shares sessions seamlessly between Malvek CLI and Desktop backend, prevents duplicate concurrent commands, and supports conversation forking', async () => {
    const root = makeTmp('hexwright-cli-');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const dbPath = path.join(root, 'hexwright.db');

    const desktop = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    const { workspace } = await desktop.openWorkspace(repo);
    const profile = desktop.saveProvider({
      displayName: 'CLI Local',
      protocol: 'local-server',
      baseUrl: `${mockOrigin}/v1`,
      modelId: 'cli-model',
      headers: [],
      capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: false }
    });
    desktop.storage.updateWorkspaceSettings(workspace.id, { providerProfileId: profile.id, modelId: 'cli-model' });
    await desktop.shutdown();

    // 1. Start a plan in the Malvek CLI
    const cliPlan = await runMalvekCli(['plan', 'Draft orders CSV export plan', '--workspace', repo, '--db', dbPath]);
    expect(cliPlan.exitCode).toBe(0);
    const sessionMatch = /SESSION_ID=(sess_[^\s]+)/.exec(cliPlan.stdout);
    expect(sessionMatch?.[1]).toBeTruthy();
    const sessionId = sessionMatch![1]!;

    // 2. Revise the SAME session in the Desktop IDE backend + test session lock prevents simultaneous CLI duplication
    const desktop2 = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    const ideRun = await desktop2.startRun({
      workspaceId: workspace.id,
      sessionId,
      mode: 'plan',
      prompt: 'Revise plan in IDE to preserve sort order',
      providerProfileId: profile.id,
      modelId: 'cli-model',
      referencedFiles: [],
      pinnedFiles: [],
      excludedFiles: [],
      openBuffers: [],
      confirmedHostedSwitch: true
    });
    expect(ideRun.run.status).toBe('completed');

    // Acquire lock from IDE -> CLI resume with follow-up must refuse with exit code 2 (no duplicate command!)
    expect(desktop2.storage.acquireSessionLock(sessionId, 'ide-owner')).toBe(true);
    const blockedCli = await runMalvekCli(['resume', sessionId, 'Concurrent follow-up', '--workspace', repo, '--db', dbPath]);
    expect(blockedCli.exitCode).toBe(2);
    desktop2.storage.releaseSessionLock(sessionId, 'ide-owner');

    // Fork conversation at turn 1
    const msgs = desktop2.storage.listMessages(sessionId);
    const forked = desktop2.storage.forkSession(sessionId, msgs[0]!.id, 'Orders Fork');
    expect(desktop2.storage.listMessages(forked.id)).toHaveLength(1);
    await desktop2.shutdown();

    // 3. Return to the SAME session from the Malvek CLI -> sees BOTH CLI + IDE turns!
    const cliResume = await runMalvekCli(['resume', sessionId, 'Final CLI confirmation', '--workspace', repo, '--db', dbPath]);
    expect(cliResume.exitCode).toBe(0);
    expect(cliResume.stdout).toContain('Revise plan in IDE to preserve sort order');
    expect(cliResume.stdout).toContain('RESUMED RUN');
  });
});
