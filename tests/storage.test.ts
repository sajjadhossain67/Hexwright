import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HexwrightStorage } from '@hexwright/storage';

const tmpDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hexwright-storage-'));
  tmpDirs.push(dir);
  return path.join(dir, 'hexwright.db');
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite storage, vault, export redaction, and crash recovery', () => {
  it('applies migrations, preserves per-workspace settings across restarts, and never leaks secrets in exports', () => {
    const dbPath = makeTempDb();
    const secretApiKey = 'sk-super-secret-value-99887766';
    const secretHeaderVal = 'Bearer-internal-header-secret-12345';

    const s1 = new HexwrightStorage(dbPath, { allowWindowsDpapi: false, forceSessionOnlyVault: false });
    expect(s1.getSchemaVersion()).toBeGreaterThanOrEqual(2);

    const p1 = s1.saveProviderProfile({
      displayName: 'Hosted Alpha',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'alpha-1',
      apiKey: secretApiKey,
      headers: [
        { name: 'X-Public', value: 'visible', isSecret: false },
        { name: 'X-Secret-Auth', value: secretHeaderVal, isSecret: true }
      ]
    });

    const p2 = s1.saveProviderProfile({
      displayName: 'Local Ollama',
      protocol: 'local-server',
      baseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:4b',
      headers: []
    });

    const wsA = s1.openOrCreateWorkspace(path.join(os.tmpdir(), 'project-alpha'));
    const wsB = s1.openOrCreateWorkspace(path.join(os.tmpdir(), 'project-beta'));

    s1.updateWorkspaceSettings(wsA.id, {
      providerProfileId: p1.id,
      modelId: 'alpha-1',
      approvalMode: 'workspace-automation',
      autoApproveEdits: true,
      instructions: 'Alpha strict rules'
    });
    s1.updateWorkspaceSettings(wsB.id, {
      providerProfileId: p2.id,
      modelId: 'qwen3:4b',
      approvalMode: 'read-only',
      autoApproveEdits: false,
      localOnly: true
    });

    // Ensure chat message storage redacts known secrets
    const sess = s1.createSession({
      workspaceId: wsA.id,
      title: 'Test Session',
      providerProfileId: p1.id,
      modelId: 'alpha-1',
      localOnly: false
    });
    const savedMsg = s1.addMessage({
      sessionId: sess.id,
      runId: null,
      role: 'assistant',
      content: `Leaked attempt: ${secretApiKey} and ${secretHeaderVal}`,
      citations: []
    });
    expect(savedMsg.content).not.toContain(secretApiKey);
    expect(savedMsg.content).not.toContain(secretHeaderVal);

    // Updating displayName without re-entering API key or secret header must preserve both secrets!
    const updatedP1 = s1.saveProviderProfile({
      id: p1.id,
      displayName: 'Hosted Alpha Renamed',
      protocol: p1.protocol,
      baseUrl: p1.baseUrl,
      modelId: p1.modelId,
      headers: p1.headers.map((h) => ({
        name: h.name,
        value: h.value,
        secretRef: h.secretRef,
        isSecret: h.isSecret
      }))
    });
    const resolvedAfterEdit = s1.resolveProviderSecrets(updatedP1);
    expect(resolvedAfterEdit.apiKey).toBe(secretApiKey);
    expect(resolvedAfterEdit.headers['X-Secret-Auth']).toBe(secretHeaderVal);

    // Explicit clearApiKey removes only the stored API key
    const clearedP1 = s1.saveProviderProfile({
      id: p1.id,
      displayName: 'Hosted Alpha Keyless',
      protocol: p1.protocol,
      baseUrl: p1.baseUrl,
      modelId: p1.modelId,
      clearApiKey: true,
      headers: updatedP1.headers
    });
    expect(clearedP1.hasApiKey).toBe(false);
    expect(s1.resolveProviderSecrets(clearedP1).apiKey).toBeNull();

    // Restore key for export redaction assertion below
    s1.saveProviderProfile({
      id: p1.id,
      displayName: 'Hosted Alpha',
      protocol: p1.protocol,
      baseUrl: p1.baseUrl,
      modelId: p1.modelId,
      apiKey: secretApiKey,
      headers: updatedP1.headers
    });

    // Export settings must contain zero secrets
    const exportedJson = JSON.stringify(s1.exportSettingsWithoutSecrets());
    expect(exportedJson).not.toContain(secretApiKey);
    expect(exportedJson).not.toContain(secretHeaderVal);
    expect(exportedJson).toContain('"apiKeyRedacted":true');
    expect(exportedJson).toContain('visible');

    // Raw SQLite file must NEVER contain plaintext secrets
    s1.close();
    const rawDbBytes = fs.readFileSync(dbPath).toString('utf8');
    expect(rawDbBytes).not.toContain(secretApiKey);
    expect(rawDbBytes).not.toContain(secretHeaderVal);

    // Reopen DB to verify restart persistence for both workspaces independently
    const s2 = new HexwrightStorage(dbPath, { allowWindowsDpapi: false });
    const reloadedA = s2.getWorkspace(wsA.id)!;
    const reloadedB = s2.getWorkspace(wsB.id)!;
    expect(reloadedA.providerProfileId).toBe(p1.id);
    expect(reloadedA.approvalMode).toBe('workspace-automation');
    expect(reloadedB.providerProfileId).toBe(p2.id);
    expect(reloadedB.approvalMode).toBe('read-only');
    expect(reloadedB.localOnly).toBe(true);
    s2.close();
  });

  it('reconciles interrupted runs and tasks on restart without replaying commands', () => {
    const dbPath = makeTempDb();
    const s1 = new HexwrightStorage(dbPath, { forceSessionOnlyVault: true });
    const ws = s1.openOrCreateWorkspace(path.join(os.tmpdir(), 'recovery-proj'));
    const sess = s1.createSession({
      workspaceId: ws.id,
      title: 'Crash Test',
      providerProfileId: 'prov_1',
      modelId: 'm1',
      localOnly: true
    });

    s1.saveRun({
      id: 'run_in_flight',
      sessionId: sess.id,
      workspaceId: ws.id,
      mode: 'build',
      status: 'testing',
      providerProfileId: 'prov_1',
      providerName: 'Local',
      modelId: 'm1',
      isLocal: true,
      approvalMode: 'workspace-automation',
      prompt: 'Fix tests',
      assistantOutput: 'Running tests...',
      usage: null,
      error: null,
      interruptedReason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    });

    s1.saveTaskRun({
      id: 'task_in_flight',
      runId: 'run_in_flight',
      workspaceId: ws.id,
      taskName: 'test',
      command: 'npm',
      args: ['test'],
      cwd: ws.rootPath,
      isolationMode: 'restricted-env-process',
      networkDisabled: true,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 0,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null
    });
    s1.close();

    // Simulate restart
    const s2 = new HexwrightStorage(dbPath, { forceSessionOnlyVault: true });
    const report = s2.reconcileInterruptedOperations();
    expect(report.interruptedRuns).toHaveLength(1);
    expect(report.interruptedRuns[0]?.status).toBe('interrupted');
    expect(report.interruptedRuns[0]?.interruptedReason).toContain('not replayed');
    expect(report.interruptedTasks).toHaveLength(1);
    expect(report.interruptedTasks[0]?.status).toBe('interrupted');

    const persistedRun = s2.getRun('run_in_flight');
    expect(persistedRun?.status).toBe('interrupted');
    s2.close();
  });
});
