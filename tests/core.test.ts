import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HexwrightBackend } from '@hexwright/core';

const tmpDirs: string[] = [];

function createRegressionFixture(): { repoDir: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hexwright-fixture-'));
  tmpDirs.push(root);
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  // Bug 1 in src/pricing.ts: discount is ADDED instead of SUBTRACTED
  fs.writeFileSync(
    path.join(repoDir, 'src', 'pricing.mjs'),
    [
      'export function applyDiscount(subtotal, discountPercent) {',
      '  // BUG: adds discount instead of subtracting',
      '  return subtotal + subtotal * (discountPercent / 100);',
      '}',
      ''
    ].join('\n'),
    'utf8'
  );

  // Bug 2 in src/invoice.mjs: rounds with Math.floor instead of Math.round, PLUS an unrelated user edit!
  fs.writeFileSync(
    path.join(repoDir, 'src', 'invoice.mjs'),
    [
      'import { applyDiscount } from "./pricing.mjs";',
      '',
      '// UNRELATED USER EDIT: keep this custom header note intact',
      'export const INVOICE_CURRENCY = "USD-CUSTOM";',
      '',
      'export function computeTotalCents(subtotalCents, discountPercent) {',
      '  const discounted = applyDiscount(subtotalCents, discountPercent);',
      '  // BUG: truncates instead of rounding',
      '  return Math.floor(discounted);',
      '}',
      ''
    ].join('\n'),
    'utf8'
  );

  // Real Node test script asserting both fixes
  fs.writeFileSync(
    path.join(repoDir, 'test.mjs'),
    [
      'import assert from "node:assert/strict";',
      'import { computeTotalCents, INVOICE_CURRENCY } from "./src/invoice.mjs";',
      '',
      'assert.equal(INVOICE_CURRENCY, "USD-CUSTOM");',
      'assert.equal(computeTotalCents(1000, 15), 850, "15% discount on 1000 should be 850");',
      'assert.equal(computeTotalCents(1005, 10), 905, "10% discount on 1005 should round to 905");',
      'console.log("ALL_FIXTURE_TESTS_PASSED");',
      ''
    ].join('\n'),
    'utf8'
  );

  return { repoDir, dbPath: path.join(root, 'hexwright.db') };
}

describe('Core Malvek agent loop, two-file regression, selective undo, conflicts, and WAL recovery', () => {
  let mockServer: http.Server;
  let mockOrigin = '';
  let scenario: 'ask' | 'build-two-file' | 'duplicate-tool' | 'text-only' | 'slow-stream' = 'ask';
  let buildTurn = 0;

  beforeAll(async () => {
    mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as { messages?: Array<{ role: string; content: string }> }) : {};

      if (scenario === 'ask') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content:
                    'The bug is in src/pricing.mjs:1-4 where discount is added instead of subtracted, and in src/invoice.mjs:6-10 where Math.floor truncates.'
                }
              }
            ],
            usage: { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65 }
          })
        );
        return;
      }

      if (scenario === 'build-two-file') {
        buildTurn++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (buildTurn === 1) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: 'Proposing two-file fix for pricing and invoice rounding.',
                    tool_calls: [
                      {
                        id: 'tc_patch_1',
                        type: 'function',
                        function: {
                          name: 'propose_patch',
                          arguments: JSON.stringify({
                            summary: 'Fix discount subtraction in pricing.mjs and rounding in invoice.mjs',
                            edits: [
                              {
                                path: 'src/pricing.mjs',
                                content: [
                                  'export function applyDiscount(subtotal, discountPercent) {',
                                  '  return subtotal - subtotal * (discountPercent / 100);',
                                  '}',
                                  ''
                                ].join('\n')
                              },
                              {
                                path: 'src/invoice.mjs',
                                content: [
                                  'import { applyDiscount } from "./pricing.mjs";',
                                  '',
                                  '// UNRELATED USER EDIT: keep this custom header note intact',
                                  'export const INVOICE_CURRENCY = "USD-CUSTOM";',
                                  '',
                                  'export function computeTotalCents(subtotalCents, discountPercent) {',
                                  '  const discounted = applyDiscount(subtotalCents, discountPercent);',
                                  '  return Math.round(discounted);',
                                  '}',
                                  ''
                                ].join('\n')
                              }
                            ]
                          })
                        }
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        if (buildTurn === 2) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: 'Running workspace test task to verify fix.',
                    tool_calls: [
                      {
                        id: 'tc_task_1',
                        type: 'function',
                        function: {
                          name: 'run_task',
                          arguments: JSON.stringify({ task_name: 'test' })
                        }
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'Both regressions fixed and verified with exit code 0.'
                }
              }
            ]
          })
        );
        return;
      }

      if (scenario === 'duplicate-tool') {
        const hasToolMsg = (body.messages ?? []).some((m) => m.role === 'tool');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!hasToolMsg) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      { id: 'dup_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/pricing.mjs"}' } },
                      { id: 'dup_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/pricing.mjs"}' } }
                    ]
                  }
                }
              ]
            })
          );
        } else {
          res.end(
            JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done reading.' } }]
            })
          );
        }
        return;
      }

      if (scenario === 'text-only') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content:
                    'Here is the proposed patch:\n```hexwright-file path="src/pricing.mjs"\nexport function applyDiscount(subtotal, discountPercent) {\n  return subtotal - subtotal * (discountPercent / 100);\n}\n```'
                }
              }
            ]
          })
        );
        return;
      }

      if (scenario === 'slow-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Starting long reply... ' } }] })}\n\n`);
        const timer = setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'never reached' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }, 10_000);
        req.on('close', () => clearTimeout(timer));
      }
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    if (typeof addr === 'object' && addr) mockOrigin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('runs the full defining journey: seeded 2-file failure -> Ask citations -> Build fix -> test passes -> selective undo preserves unrelated user edit', async () => {
    const { repoDir, dbPath } = createRegressionFixture();
    const backend = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });

    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      const profile = backend.saveProvider({
        displayName: 'Mock OpenAI',
        protocol: 'local-server',
        baseUrl: `${mockOrigin}/v1`,
        modelId: 'mock-coder',
        headers: [],
        capabilities: { streaming: false, toolCalls: true, modelListing: false, contextSize: 16384, usageReporting: true }
      });

      backend.storage.updateWorkspaceSettings(workspace.id, {
        providerProfileId: profile.id,
        modelId: 'mock-coder',
        approvalMode: 'workspace-automation',
        autoApproveEdits: true,
        allowedTasks: [
          {
            id: 't_test',
            name: 'test',
            command: process.execPath,
            args: ['test.mjs'],
            cwd: '.',
            allowNetwork: false,
            autoApprove: true
          }
        ]
      });

      // 1. Confirm seeded test fails BEFORE Malvek runs
      const initialTest = await backend.runTask({ workspaceId: workspace.id, taskId: 't_test' });
      expect(initialTest.exitCode).not.toBe(0);
      expect(initialTest.status).toBe('failed');

      // 2. Ask mode cites exact file paths and line ranges
      scenario = 'ask';
      const askRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'ask',
        prompt: 'Why is computeTotalCents failing?',
        providerProfileId: profile.id,
        modelId: 'mock-coder',
        referencedFiles: ['src/pricing.mjs', 'src/invoice.mjs'],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      expect(askRes.run.status).toBe('completed');
      const msgs = backend.storage.listMessages(askRes.sessionId);
      const assistantMsg = msgs.find((m) => m.role === 'assistant');
      expect(assistantMsg?.citations.some((c) => c.relativePath === 'src/pricing.mjs' && c.startLine === 1)).toBe(true);

      // 3. Build mode fixes both files AND executes the actual test (exit 0)
      scenario = 'build-two-file';
      buildTurn = 0;
      const buildRes = await backend.startRun({
        workspaceId: workspace.id,
        sessionId: askRes.sessionId,
        mode: 'build',
        prompt: 'Fix the pricing discount and rounding bugs and run the tests.',
        providerProfileId: profile.id,
        modelId: 'mock-coder',
        referencedFiles: ['src/pricing.mjs', 'src/invoice.mjs'],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });

      expect(buildRes.run.status).toBe('completed');
      expect(buildRes.proposals).toHaveLength(1);
      expect(buildRes.proposals[0]?.status).toBe('applied');
      expect(buildRes.tasks).toHaveLength(1);
      expect(buildRes.tasks[0]?.exitCode).toBe(0);
      expect(buildRes.tasks[0]?.stdout).toContain('ALL_FIXTURE_TESTS_PASSED');

      // 4. Developer makes ANOTHER unrelated edit to src/invoice.mjs AFTER Malvek's fix!
      const invoicePath = path.join(repoDir, 'src', 'invoice.mjs');
      const afterAgent = fs.readFileSync(invoicePath, 'utf8');
      const withLaterHumanEdit = afterAgent.replace('USD-CUSTOM', 'EUR-HUMAN-EDIT');
      fs.writeFileSync(invoicePath, withLaterHumanEdit, 'utf8');

      // 5. Undo ONLY Malvek's patch -> Malvek's fix is reverted, while the developer's later unrelated edit SURVIVES!
      const undoRes = await backend.undoPatch({
        proposalId: buildRes.proposals[0]!.id,
        openBuffers: []
      });
      expect(undoRes.applied).toBe(true);
      expect(undoRes.conflicts).toHaveLength(0);

      const invoiceAfterUndo = fs.readFileSync(invoicePath, 'utf8');
      expect(invoiceAfterUndo).toContain('Math.floor(discounted)'); // Malvek's fix reverted
      expect(invoiceAfterUndo).toContain('EUR-HUMAN-EDIT'); // Unrelated human edit SURVIVED!

      const afterUndoTest = await backend.runTask({ workspaceId: workspace.id, taskId: 't_test' });
      expect(afterUndoTest.exitCode).not.toBe(0);
    } finally {
      await backend.shutdown();
    }
  });

  it('detects concurrent overlapping user edits before applying a patch and recovers cleanly from WAL mid-apply failure', async () => {
    const { repoDir, dbPath } = createRegressionFixture();
    const backend = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });

    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      const originalPricing = fs.readFileSync(path.join(repoDir, 'src', 'pricing.mjs'), 'utf8');
      const originalInvoice = fs.readFileSync(path.join(repoDir, 'src', 'invoice.mjs'), 'utf8');

      const sess = backend.storage.createSession({
        workspaceId: workspace.id,
        title: 'Conflict Session',
        providerProfileId: 'prov_test',
        modelId: 'mock',
        localOnly: true
      });
      backend.storage.saveRun({
        id: 'run_conflict_test',
        sessionId: sess.id,
        workspaceId: workspace.id,
        mode: 'build',
        status: 'applying',
        providerProfileId: 'prov_test',
        providerName: 'Mock',
        modelId: 'mock',
        isLocal: true,
        approvalMode: 'review-before-apply',
        prompt: 'Concurrent edit test',
        assistantOutput: '',
        usage: null,
        error: null,
        interruptedReason: null,
        startedAt: new Date().toISOString(),
        finishedAt: null
      });

      // Create proposal bound to original version 1
      const proposal = await backend.patchEngine.createProposal({
        runId: 'run_conflict_test',
        workspaceId: workspace.id,
        workspaceRoot: repoDir,
        summary: 'Concurrent edit test',
        source: 'tool_call',
        edits: [
          {
            relativePath: 'src/pricing.mjs',
            content: 'export function applyDiscount(subtotal, discountPercent) {\n  return subtotal - subtotal * (discountPercent / 100);\n}\n'
          },
          {
            relativePath: 'src/invoice.mjs',
            content: originalInvoice.replace('Math.floor(discounted)', 'Math.round(discounted)')
          }
        ],
        openBuffers: [{ relativePath: 'src/pricing.mjs', content: originalPricing, version: 1, isDirty: false }]
      });

      // User edits the SAME line in src/pricing.mjs while Malvek is working
      const userModified = originalPricing.replace('subtotal + subtotal', 'subtotal * 0.5 + subtotal');
      const conflictRes = await backend.applyPatch({
        proposalId: proposal.id,
        openBuffers: [{ relativePath: 'src/pricing.mjs', content: userModified, version: 2, isDirty: true }]
      });
      expect(conflictRes.conflicts).toHaveLength(1);
      expect(conflictRes.proposal.status).toBe('conflict');
      // Nothing written to disk on conflict!
      expect(fs.readFileSync(path.join(repoDir, 'src', 'invoice.mjs'), 'utf8')).toBe(originalInvoice);

      // Now test WAL rollback when simulated crash occurs after writing file #0
      await expect(
        backend.patchEngine.applyProposal({
          proposalId: proposal.id,
          workspaceRoot: repoDir,
          openBuffers: [],
          forceApplyOnConflict: true,
          failAfterFileIndexForTest: 1
        })
      ).rejects.toMatchObject({ code: 'STORAGE_ERROR' });

      // File #0 (src/pricing.mjs) must be rolled back to its original content!
      expect(fs.readFileSync(path.join(repoDir, 'src', 'pricing.mjs'), 'utf8')).toBe(originalPricing);
    } finally {
      await backend.shutdown();
    }
  });

  it('enforces read-only denial, refreshes repeated reads, supports text-only patch proposals, and cancels streaming runs', async () => {
    const { repoDir, dbPath } = createRegressionFixture();
    const backend = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });

    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      const profile = backend.saveProvider({
        displayName: 'Mock Local',
        protocol: 'local-server',
        baseUrl: `${mockOrigin}/v1`,
        modelId: 'mock-coder',
        headers: [],
        capabilities: { streaming: false, toolCalls: true, modelListing: false, contextSize: 16384, usageReporting: false }
      });

      // 1. Read-only mode denies propose_patch
      backend.storage.updateWorkspaceSettings(workspace.id, { approvalMode: 'read-only' });
      scenario = 'build-two-file';
      buildTurn = 0;
      const deniedRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'Fix pricing',
        providerProfileId: profile.id,
        modelId: 'mock-coder',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      const deniedCalls = backend.storage.listToolCallsForRun(deniedRes.run.id);
      expect(deniedCalls.some((c) => c.toolName === 'propose_patch' && c.status === 'denied')).toBe(true);

      // 2. Repeated reads execute again so post-edit inspection can never return a stale cached file.
      scenario = 'duplicate-tool';
      const dupRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'Inspect pricing',
        providerProfileId: profile.id,
        modelId: 'mock-coder',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      const dupLogs = backend.storage.listToolCallsForRun(dupRes.run.id);
      expect(dupLogs.filter((c) => c.toolName === 'read_file' && c.status === 'executed')).toHaveLength(2);

      // 3. Text-only model creates reviewable patch proposal
      const textOnlyProfile = backend.saveProvider({
        displayName: 'Text-Only Local',
        protocol: 'local-server',
        baseUrl: `${mockOrigin}/v1`,
        modelId: 'text-only-7b',
        headers: [],
        capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: false }
      });
      backend.storage.updateWorkspaceSettings(workspace.id, { approvalMode: 'review-before-apply' });
      scenario = 'text-only';
      const textRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'Fix pricing',
        providerProfileId: textOnlyProfile.id,
        modelId: 'text-only-7b',
        referencedFiles: ['src/pricing.mjs'],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      expect(textRes.proposals).toHaveLength(1);
      expect(textRes.proposals[0]?.source).toBe('text_patch');
      expect(textRes.run.status).toBe('awaiting_approval');

      // 4. Local-to-hosted switch preview & confirmation guard
      const hostedProfile = backend.saveProvider({
        displayName: 'Hosted Cloud',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4.1',
        headers: [],
        isLocal: false
      });
      const preview = await backend.previewContext({
        workspaceId: workspace.id,
        sessionId: textRes.sessionId,
        providerProfileId: hostedProfile.id,
        modelId: 'gpt-4.1',
        prompt: 'Continue on hosted',
        referencedFiles: ['src/pricing.mjs'],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: []
      });
      expect(preview.switchingFromLocalToHosted).toBe(true);
      expect(preview.conversationTurnsIncluded).toBeGreaterThan(0);

      await expect(
        backend.startRun({
          workspaceId: workspace.id,
          sessionId: textRes.sessionId,
          mode: 'ask',
          prompt: 'Send without confirm',
          providerProfileId: hostedProfile.id,
          modelId: 'gpt-4.1',
          referencedFiles: [],
          pinnedFiles: [],
          excludedFiles: [],
          openBuffers: [],
          confirmedHostedSwitch: false
        })
      ).rejects.toMatchObject({ code: 'OFFLINE_BLOCKED' });

      // 5. Stop cancels active streaming inference cleanly
      const streamProfile = backend.saveProvider({
        displayName: 'Slow Stream',
        protocol: 'local-server',
        baseUrl: `${mockOrigin}/v1`,
        modelId: 'slow',
        headers: [],
        capabilities: { streaming: true, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: false }
      });
      scenario = 'slow-stream';
      let activeRunId = '';
      const unsub = backend.onEvent((ev) => {
        if (ev.type === 'run_delta' && !activeRunId) {
          activeRunId = ev.runId;
          backend.stopRun(ev.runId);
        }
      });
      const cancelledRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'ask',
        prompt: 'Stream slowly',
        providerProfileId: streamProfile.id,
        modelId: 'slow',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      unsub();
      expect(cancelledRes.run.status).toBe('cancelled');
      expect(cancelledRes.run.assistantOutput).toContain('Starting long reply');
    } finally {
      await backend.shutdown();
    }
  });

  it('supports surgical edit_file (search/replace), write_file (auto-mkdir), delete_file with WAL undo, and text-mode Auto-Apply', async () => {
    const { repoDir, dbPath } = createRegressionFixture();
    const backend = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });

    const editServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        messages?: Array<{ role: string; content: string }>;
      };
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
      const allUserText = (body.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      const hasTool = (body.messages ?? []).some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (allUserText.includes('RECOVER_PROSE_ONLY')) {
        const receivedBuildNudge = (body.messages ?? []).some(
          (m) => m.role === 'user' && m.content.includes('This is Build mode')
        );
        if (hasTool) {
          res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Implemented and verified.' } }] }));
        } else if (receivedBuildNudge) {
          res.end(JSON.stringify({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: 'Implementing now.',
                tool_calls: [{
                  id: 'tc_recovered_write',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'src/recovered.mjs', content: 'export const recovered = true;\n' })
                  }
                }]
              }
            }]
          }));
        } else {
          res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Here is a detailed explanation but no edit.' } }] }));
        }
        return;
      }

      if (allUserText.includes('TEXT_EMULATED_READ')) {
        const hasEmulatedResult = (body.messages ?? []).some(
          (m) => m.role === 'user' && m.content.startsWith('[Tool read_file result]')
        );
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: hasEmulatedResult
                    ? 'Read the current file successfully.'
                    : '<tool_call>{"name":"read_file","arguments":{"path":"src/pricing.mjs"}}</tool_call>'
                }
              }
            ]
          })
        );
        return;
      }

      if (lastUser.includes('DIRECT_COMMAND') && !hasTool) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: 'Running a direct verification command.',
                  tool_calls: [
                    {
                      id: 'tc_direct_1',
                      type: 'function',
                      function: {
                        name: 'run_task',
                        arguments: JSON.stringify({
                          command: process.execPath,
                          args: ['-e', 'process.stdout.write("direct-command-ok")'],
                          timeout_ms: 10_000
                        })
                      }
                    }
                  ]
                }
              }
            ]
          })
        );
        return;
      }

      if (lastUser.includes('TEXT_SR_AUTO')) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: [
                    '**src/invoice.mjs**',
                    '```js',
                    '<<<<<<< SEARCH',
                    '  return Math.floor(discounted);',
                    '=======',
                    '  return Math.round(discounted);',
                    '>>>>>>> REPLACE',
                    '```'
                  ].join('\n')
                }
              }
            ]
          })
        );
        return;
      }

      if (!hasTool) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: 'Using surgical edit_file + write_file + delete_file.',
                  tool_calls: [
                    {
                      id: 'tc_edit_1',
                      type: 'function',
                      function: {
                        name: 'edit_file',
                        arguments: JSON.stringify({
                          path: 'src/pricing.mjs',
                          old_string: 'return subtotal + subtotal * (discountPercent / 100);',
                          new_string: 'return subtotal - subtotal * (discountPercent / 100);',
                          summary: 'Surgically fix discount sign'
                        })
                      }
                    },
                    {
                      id: 'tc_write_1',
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({
                          path: 'src/nested/helper.mjs',
                          content: 'export const HELPER_READY = true;\n',
                          summary: 'Create nested helper file'
                        })
                      }
                    },
                    {
                      id: 'tc_del_1',
                      type: 'function',
                      function: {
                        name: 'delete_file',
                        arguments: JSON.stringify({
                          path: 'src/nested/helper.mjs',
                          summary: 'Delete helper to test WAL undo restore'
                        })
                      }
                    }
                  ]
                }
              }
            ]
          })
        );
        return;
      }

      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'All edits applied cleanly.' } }]
        })
      );
    });

    await new Promise<void>((r) => editServer.listen(0, '127.0.0.1', r));
    const editPort = (editServer.address() as { port: number }).port;

    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      backend.storage.updateWorkspaceSettings(workspace.id, {
        approvalMode: 'workspace-automation',
        autoApproveEdits: true
      });
      const profile = backend.saveProvider({
        displayName: 'Surgical Edit Profile',
        protocol: 'local-server',
        baseUrl: `http://127.0.0.1:${editPort}/v1`,
        modelId: 'surgical-coder',
        headers: [],
        capabilities: { streaming: false, toolCalls: true, modelListing: false, contextSize: 16384, usageReporting: false }
      });

      const res = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'Fix pricing and create/delete helper',
        providerProfileId: profile.id,
        modelId: 'surgical-coder',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });

      expect(res.run.status).toBe('completed');
      expect(res.proposals).toHaveLength(3);
      expect(fs.readFileSync(path.join(repoDir, 'src', 'pricing.mjs'), 'utf8')).toContain('subtotal - subtotal');
      expect(fs.existsSync(path.join(repoDir, 'src', 'nested', 'helper.mjs'))).toBe(false);

      const directCommandRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'DIRECT_COMMAND verify the workspace',
        providerProfileId: profile.id,
        modelId: 'surgical-coder',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      expect({ status: directCommandRes.run.status, error: directCommandRes.run.error }).toEqual({ status: 'completed', error: null });
      expect(directCommandRes.tasks).toHaveLength(1);
      expect(directCommandRes.tasks[0]?.stdout).toBe('direct-command-ok');
      expect(directCommandRes.tasks[0]?.exitCode).toBe(0);

      const emulatedProfile = backend.saveProvider({
        displayName: 'Text Emulated Tools',
        protocol: 'local-server',
        baseUrl: `http://127.0.0.1:${editPort}/v1`,
        modelId: 'small-instruct',
        headers: [],
        capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: false }
      });
      const emulatedRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'TEXT_EMULATED_READ inspect the current pricing implementation',
        providerProfileId: emulatedProfile.id,
        modelId: 'small-instruct',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      const emulatedLogs = backend.storage.listToolCallsForRun(emulatedRes.run.id);
      expect(emulatedRes.run.status).toBe('completed');
      expect(emulatedLogs.some((entry) => entry.toolName === 'read_file' && entry.status === 'executed')).toBe(true);

      const recoveredFromProse = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'RECOVER_PROSE_ONLY create the requested module',
        providerProfileId: profile.id,
        modelId: 'surgical-coder',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      expect(recoveredFromProse.run.status).toBe('completed');
      expect(recoveredFromProse.proposals).toHaveLength(1);
      expect(fs.readFileSync(path.join(repoDir, 'src', 'recovered.mjs'), 'utf8')).toContain('recovered = true');

      // Selective undo on delete_file restores the deleted file from WAL checkpoint!
      const delProposal = res.proposals[2]!;
      const undoDel = await backend.undoPatch({ proposalId: delProposal.id, openBuffers: [] });
      expect(undoDel.applied).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, 'src', 'nested', 'helper.mjs'), 'utf8')).toContain('HELPER_READY');

      // Text-only SEARCH/REPLACE block ALSO auto-applies cleanly when workspace-automation + autoApproveEdits is enabled!
      const textOnlyProfile = backend.saveProvider({
        displayName: 'Text SR Auto Profile',
        protocol: 'local-server',
        baseUrl: `http://127.0.0.1:${editPort}/v1`,
        modelId: 'text-only-sr',
        headers: [],
        capabilities: { streaming: false, toolCalls: false, modelListing: false, contextSize: 8192, usageReporting: false }
      });
      const srRes = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'TEXT_SR_AUTO fix invoice rounding',
        providerProfileId: textOnlyProfile.id,
        modelId: 'text-only-sr',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });
      expect(srRes.run.status).toBe('completed');
      expect(srRes.proposals[0]?.status).toBe('applied');
      expect(fs.readFileSync(path.join(repoDir, 'src', 'invoice.mjs'), 'utf8')).toContain('Math.round(discounted)');
    } finally {
      await backend.shutdown();
      editServer.close();
    }
  });

  it('executes text-embedded JSON tool calls (Ollama qwen2.5-coder / qwen3 ```json {"name":"propose_patch",...}``` & <tool_call>) and ignores cache dirs while matching PRD filenames', async () => {
    const { repoDir, dbPath } = createRegressionFixture();
    // Add a PRD-extracted.txt and a noisy .pytest-local/pgdata/pg_hba.conf cache dir (exact kraken scenario!)
    fs.writeFileSync(path.join(repoDir, 'PRD-extracted.txt'), 'PRD: discount must subtract percentage.\n', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'kraken pay backend', '.pytest-local', 'pgdata'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'kraken pay backend', '.pytest-local', 'pgdata', 'pg_hba.conf'),
      'production bogus cache file\n',
      'utf8'
    );

    const backend = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });
    let capturedPromptContext = '';

    const ollamaTextToolServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsgs = (body.messages ?? []).filter((m) => m.role === 'user');
      // The autonomous loop makes a second request after applying an embedded tool call.
      // Preserve the initial assembled workspace context rather than the later tool result.
      capturedPromptContext ||= userMsgs.find((m) => m.content.includes('Workspace File Tree'))?.content ?? '';
      const hasToolMsg = (body.messages ?? []).some((m) => m.role === 'tool');

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!hasToolMsg) {
        // Exact format emitted by Ollama qwen2.5-coder:7b in user's real DB (toolCalls: true, but model outputs ```json {"name": "propose_patch", ...} ``` in text!)
        const replyText = [
          'To ensure the codebase is production-ready according to the PRD, here is the proposed patch:',
          '',
          '```json',
          JSON.stringify(
            {
              name: 'propose_patch',
              arguments: {
                summary: 'Make code production-ready according to PRD',
                edits: [
                  {
                    kind: 'modify',
                    path: 'src/pricing.mjs',
                    content: [
                      '// UNCOMMITTED USER NOTE: do not delete this constant',
                      'export const CURRENCY = "USD-KEEP-ME";',
                      '',
                      'export function applyDiscount(subtotal, discountPercent) {',
                      '  return subtotal - subtotal * (discountPercent / 100);',
                      '}',
                      ''
                    ].join('\n')
                  }
                ]
              }
            },
            null,
            2
          ),
          '```'
        ].join('\n');

        res.end(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: replyText } }]
          })
        );
        return;
      }

      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Updated files according to PRD.' } }]
        })
      );
    });

    await new Promise<void>((r) => ollamaTextToolServer.listen(0, '127.0.0.1', r));
    const port = (ollamaTextToolServer.address() as { port: number }).port;

    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      backend.storage.updateWorkspaceSettings(workspace.id, {
        approvalMode: 'workspace-automation',
        autoApproveEdits: true
      });
      const profile = backend.saveProvider({
        displayName: 'Ollama Local',
        protocol: 'local-server',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'qwen2.5-coder:7b',
        headers: [],
        capabilities: { streaming: false, toolCalls: true, modelListing: false, contextSize: 32768, usageReporting: true }
      });

      const res = await backend.startRun({
        workspaceId: workspace.id,
        mode: 'build',
        prompt: 'edit the file and make it production ready according to prd',
        providerProfileId: profile.id,
        modelId: 'qwen2.5-coder:7b',
        referencedFiles: [],
        pinnedFiles: [],
        excludedFiles: [],
        openBuffers: [],
        confirmedHostedSwitch: false
      });

      // 1. ContextAssembler included PRD-extracted.txt and Workspace File Tree, and IGNORED .pytest-local/pgdata!
      expect(capturedPromptContext).toContain('PRD-extracted.txt');
      expect(capturedPromptContext).toContain('Workspace File Tree');
      expect(capturedPromptContext).not.toContain('pg_hba.conf');

      // 2. Malvek extracted the ```json {"name": "propose_patch", ...} ``` block from text, executed it through the tool broker, and auto-applied it to disk!
      expect(res.run.status).toBe('completed');
      expect(res.proposals).toHaveLength(1);
      expect(res.proposals[0]?.status).toBe('applied');
      expect(fs.readFileSync(path.join(repoDir, 'src', 'pricing.mjs'), 'utf8')).toContain('subtotal - subtotal');
    } finally {
      await backend.shutdown();
      ollamaTextToolServer.close();
    }
  });

  it('handles search-replace with ellipsis and anchor matching for non-contiguous excerpts', async () => {
    const { repoDir, dbPath } = createRegressionFixture();
    const backend = new HexwrightBackend({ dbPath });
    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      const sess = backend.storage.createSession({
        workspaceId: workspace.id,
        title: 'Anchor test',
        providerProfileId: null,
        modelId: null,
        localOnly: true
      });
      const testRunId = 'run-anchor-test';
      backend.storage.saveRun({
        id: testRunId,
        sessionId: sess.id,
        workspaceId: workspace.id,
        mode: 'build',
        status: 'applying',
        providerProfileId: 'prov_test',
        providerName: 'Mock',
        modelId: 'mock',
        isLocal: true,
        approvalMode: 'review-before-apply',
        prompt: 'Anchor test',
        assistantOutput: '',
        usage: null,
        error: null,
        interruptedReason: null,
        startedAt: new Date().toISOString(),
        finishedAt: null
      });

      const testFile = path.join(repoDir, 'src', 'multiline.txt');
      fs.writeFileSync(
        testFile,
        [
          '# Header line',
          'First line to match',
          'Middle line A that the model skips',
          'Middle line B that the model skips',
          'Last line to match',
          '# Footer line'
        ].join('\n'),
        'utf8'
      );

      // 1. Anchor match where model skips middle lines (like line 3 and line 6 in MIGRATION_AND_RELEASE.md)
      const proposal1 = await backend.patchEngine.createProposal({
        runId: testRunId,
        workspaceId: workspace.id,
        workspaceRoot: repoDir,
        summary: 'Anchor match test',
        source: 'tool_call',
        edits: [
          {
            relativePath: 'src/multiline.txt',
            kind: 'modify',
            searchReplaces: [
              {
                search: 'First line to match\nLast line to match',
                replace: 'Replacement line from anchor matching'
              }
            ]
          }
        ],
        openBuffers: []
      });

      const applied1 = await backend.patchEngine.applyProposal({
        proposalId: proposal1.id,
        workspaceRoot: repoDir,
        openBuffers: []
      });

      expect(applied1.conflicts).toHaveLength(0);
      const contentAfterAnchor = fs.readFileSync(testFile, 'utf8');
      expect(contentAfterAnchor).toContain('Replacement line from anchor matching');
      expect(contentAfterAnchor).not.toContain('Middle line A');

      // 2. Ellipsis match where model emits "..." between prefix and suffix
      const proposal2 = await backend.patchEngine.createProposal({
        runId: testRunId,
        workspaceId: workspace.id,
        workspaceRoot: repoDir,
        summary: 'Ellipsis match test',
        source: 'tool_call',
        edits: [
          {
            relativePath: 'src/multiline.txt',
            kind: 'modify',
            searchReplaces: [
              {
                search: '# Header line\n// ...\n# Footer line',
                replace: 'Completely replaced block'
              }
            ]
          }
        ],
        openBuffers: []
      });

      const applied2 = await backend.patchEngine.applyProposal({
        proposalId: proposal2.id,
        workspaceRoot: repoDir,
        openBuffers: []
      });

      expect(applied2.conflicts).toHaveLength(0);
      const contentAfterEllipsis = fs.readFileSync(testFile, 'utf8');
      expect(contentAfterEllipsis).toBe('Completely replaced block');

      // 3. Rejection of no-op edits
      await expect(
        backend.patchEngine.createProposal({
          runId: testRunId,
          workspaceId: workspace.id,
          workspaceRoot: repoDir,
          summary: 'No-op edit test',
          source: 'tool_call',
          edits: [
            {
              relativePath: 'src/multiline.txt',
              kind: 'modify',
              searchReplaces: [
                {
                  search: 'Completely replaced block',
                  replace: 'Completely replaced block'
                }
              ]
            }
          ],
          openBuffers: []
        })
      ).rejects.toThrow(/Search block #1.*has identical old_string and new_string/);
    } finally {
      await backend.shutdown();
    }
  });
});
