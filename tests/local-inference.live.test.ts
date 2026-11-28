import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HexwrightBackend } from '@hexwright/core';

/**
 * Live offline local inference integration test using a real llama-server binary
 * and local GGUF weights on this machine with Offline Mode enabled.
 */
describe('Live Offline Local GGUF Workflow (llama.cpp)', () => {
  const defaultBinary = path.join(os.homedir(), 'alizia-runtime', 'llama-b12532', 'llama-server.exe');
  const defaultModel = path.join(os.homedir(), 'alizia-models', 'Qwen3-4B-GGUF', 'Qwen3-4B-Q4_K_M.gguf');
  const binaryPath = process.env.HEXWRIGHT_LLAMA_SERVER || defaultBinary;
  const modelPath = process.env.HEXWRIGHT_GGUF_MODEL || defaultModel;

  const canRun = fs.existsSync(binaryPath) && fs.existsSync(modelPath);

  it.skipIf(!canRun)(
    'boots managed llama.cpp in strict Offline Mode, answers about selected code, generates a patch, applies it, runs real test, and undoes while preserving unrelated user edit',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hexwright-live-local-'));
      const repoDir = path.join(root, 'repo');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

      const buggyCode = [
        '// UNRELATED USER COMMENT: preserve me across undo',
        'export const LABEL = "KEEP_USER_EDIT";',
        '',
        'export function subtract(a, b) {',
        '  return a + b; // BUG: should subtract b from a',
        '}',
        ''
      ].join('\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), buggyCode, 'utf8');
      fs.writeFileSync(
        path.join(repoDir, 'test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { subtract, LABEL } from "./src/calc.mjs";',
          'assert.equal(LABEL, "KEEP_USER_EDIT");',
          'assert.equal(subtract(10, 4), 6);',
          'console.log("LOCAL_OFFLINE_TEST_PASSED");',
          ''
        ].join('\n'),
        'utf8'
      );

      const backend = new HexwrightBackend({
        dbPath: path.join(root, 'hexwright.db'),
        forceSessionOnlyVault: true
      });

      try {
        // Enforce strict offline mode — any non-loopback network attempt would throw OFFLINE_BLOCKED
        backend.updatePreferences({ offlineMode: true });
        const { workspace } = await backend.openWorkspace(repoDir);

        const profile = backend.saveProvider({
          displayName: 'Local Qwen3-4B GGUF',
          protocol: 'local-gguf',
          baseUrl: '',
          modelId: 'Qwen3-4B-Q4_K_M.gguf',
          headers: [],
          isLocal: true,
          capabilities: {
            streaming: true,
            toolCalls: false, // Exercise text-only reviewable patch flow cleanly with 4B model
            modelListing: false,
            contextSize: 4096,
            usageReporting: true
          },
          localGguf: {
            runtimeBinaryPath: binaryPath,
            modelFilePath: modelPath,
            contextSize: 4096,
            preferGpu: true,
            gpuLayers: 99,
            threads: 4,
            port: 0
          }
        });

        const loadStart = Date.now();
        const runtimeStatus = await backend.startLocalRuntime(profile.id);
        const loadMs = Date.now() - loadStart;
        expect(runtimeStatus.state).toBe('ready');
        expect(runtimeStatus.endpointUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);

        // 1. Verify failing test before fix
        const beforeTest = await backend.runTask({
          workspaceId: workspace.id,
          command: process.execPath,
          args: ['test.mjs'],
          name: 'verify-before'
        });
        expect(beforeTest.exitCode).not.toBe(0);

        // 2. Ask about selected code (offline local GGUF)
        const askStart = Date.now();
        const askRes = await backend.startRun({
          workspaceId: workspace.id,
          mode: 'ask',
          prompt: '/no_think Briefly explain the bug in subtract in src/calc.mjs:4-6 in two sentences.',
          providerProfileId: profile.id,
          modelId: profile.modelId,
          selection: {
            relativePath: 'src/calc.mjs',
            startLine: 4,
            endLine: 6,
            startColumn: 1,
            endColumn: 1,
            selectedText: 'export function subtract(a, b) {\n  return a + b; // BUG: should subtract b from a\n}'
          },
          referencedFiles: ['src/calc.mjs'],
          pinnedFiles: ['src/calc.mjs'],
          excludedFiles: [],
          openBuffers: [],
          confirmedHostedSwitch: false
        });
        const askMs = Date.now() - askStart;
        expect(askRes.run.status).toBe('completed');
        expect(askRes.run.assistantOutput.length).toBeGreaterThan(10);

        // 3. Build mode -> generate reviewable patch proposal from real local Qwen3-4B model
        const buildStart = Date.now();
        const buildRes = await backend.startRun({
          workspaceId: workspace.id,
          sessionId: askRes.sessionId,
          mode: 'build',
          prompt:
            '/no_think Fix the bug in src/calc.mjs so subtract returns a - b while preserving LABEL and the top comment verbatim. Output ONLY a single fenced block starting with ```hexwright-file path="src/calc.mjs" containing the full updated file.',
          providerProfileId: profile.id,
          modelId: profile.modelId,
          referencedFiles: ['src/calc.mjs'],
          pinnedFiles: ['src/calc.mjs'],
          excludedFiles: [],
          openBuffers: [],
          confirmedHostedSwitch: false
        });
        const buildMs = Date.now() - buildStart;

        expect(buildRes.proposals.length).toBeGreaterThan(0);
        const proposal = buildRes.proposals[0]!;

        // 4. Apply proposal and run actual test
        const applied = await backend.applyPatch({
          proposalId: proposal.id,
          openBuffers: []
        });
        expect(applied.conflicts).toHaveLength(0);

        const afterTest = await backend.runTask({
          workspaceId: workspace.id,
          command: process.execPath,
          args: ['test.mjs'],
          name: 'verify-after'
        });
        if (afterTest.exitCode !== 0) {
          console.error('APPLIED FILE CONTENT:\n', fs.readFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'utf8'));
          console.error('AFTER TEST STDERR:\n', afterTest.stderr);
        }
        expect(afterTest.exitCode).toBe(0);
        expect(afterTest.stdout).toContain('LOCAL_OFFLINE_TEST_PASSED');

        // 5. Undo agent patch and verify unrelated edit survives
        const undone = await backend.undoPatch({
          proposalId: proposal.id,
          openBuffers: []
        });
        expect(undone.applied).toBe(true);
        const restored = fs.readFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'utf8');
        expect(restored).toContain('KEEP_USER_EDIT');
        expect(restored).toContain('a + b');

        console.log(
          JSON.stringify({
            liveLocalMetrics: {
              binaryPath,
              modelPath,
              usingCpuFallback: runtimeStatus.usingCpuFallback,
              gpuLayers: runtimeStatus.gpuLayers,
              loadMs,
              askMs,
              buildMs,
              afterTestExitCode: afterTest.exitCode
            }
          })
        );
      } finally {
        await backend.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    180_000
  );
});
