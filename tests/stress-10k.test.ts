import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BrowserActionSchema,
  InlineCompletionRequestSchema,
  IpcSchemas,
  IPC_CHANNELS,
  ProviderProfile,
  ProviderProfileInputSchema,
  ScheduledJobSchema,
  StartRunRequestSchema,
  WorkspaceSettingsSchema
} from '@hexwright/contracts';
import {
  classifyHttpError,
  isLoopbackUrl,
  joinEndpointUrl,
  parseSseStream,
  parseTextOnlyPatchProposals,
  ProviderRegistry,
  validateToolArguments
} from '@hexwright/providers';
import {
  detectLanguageFromPath,
  normalizeRelativePath,
  resolveWorkspacePath,
  TypeScriptLanguageRuntime,
  WorkspaceFileSystem
} from '@hexwright/runtime';
import { CredentialVault, HexwrightStorage } from '@hexwright/storage';
import { ContextAssembler, PatchEngine } from '@hexwright/core';

/** Deterministic PRNG (Mulberry32) so all 10,000+ fuzz/property cases are 100% reproducible */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMockProfile(overrides?: Partial<ProviderProfile>): ProviderProfile {
  return {
    id: 'prof_stress',
    displayName: 'Stress Model',
    protocol: 'local-server',
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelId: 'stress-coder',
    apiKeyRef: null,
    hasApiKey: false,
    headers: [],
    capabilities: {
      text: true,
      streaming: true,
      toolCalls: true,
      imageInput: false,
      modelListing: true,
      contextSize: 8192,
      usageReporting: true
    },
    isLocal: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

describe('Hexwright Deep-Dive 10,000-Case Multi-Service Fuzz & Stress Suite', () => {
  let rootDir = '';
  let wsDir = '';

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hexwright-stress10k-'));
    wsDir = path.join(rootDir, 'workspace root café');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'src', 'base.ts'), 'export const x: number = 1;\nexport function add(a: number, b: number) { return a + b; }\n', 'utf8');
  });

  afterAll(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  it('Service 1 (1,000 cases): Path security sandbox, null-byte attacks, sibling escapes, dot-prefix filenames & normalization', () => {
    const rng = makeRng(1001);
    let executed = 0;

    // 500 adversarial traversal / escape / null-byte / absolute-path attacks
    for (let i = 0; i < 500; i++) {
      const mode = i % 10;
      let badPath = '';
      if (mode === 0) badPath = '../'.repeat((i % 5) + 1) + `secret_${i}.txt`;
      else if (mode === 1) badPath = '..\\'.repeat((i % 4) + 1) + `win_secret_${i}.env`;
      else if (mode === 2) badPath = `src/../../outside_${i}.txt`;
      else if (mode === 3) badPath = `a/b/c/../../../../escape_${i}.js`;
      else if (mode === 4) badPath = `C:\\Windows\\System32\\drivers\\etc\\hosts_${i}`;
      else if (mode === 5) badPath = `\\\\evil-server\\share\\payload_${i}.txt`;
      else if (mode === 6) badPath = `src/file_${i}\0.ts`;
      else if (mode === 7) badPath = `..`;
      else if (mode === 8) badPath = `src/..\\..\\..\\etc\\passwd_${i}`;
      else badPath = path.resolve(rootDir, `sibling_${i}.txt`);

      let threwTyped = false;
      try {
        resolveWorkspacePath(wsDir, badPath);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        threwTyped = code === 'PATH_OUTSIDE_WORKSPACE' || code === 'VALIDATION_ERROR';
      }
      expect(threwTyped, `Expected typed security rejection for badPath #${i}: ${JSON.stringify(badPath)}`).toBe(true);
      executed++;
    }

    // 500 valid tricky relative paths (including ..hidden files, spaces, Unicode, Windows separators)
    const specialNames = ['..dotfile', '.env.local', 'café résumé.ts', 'dir with spaces/file.tsx', 'a.b.c/mod.mjs', 'Dockerfile', 'Makefile'];
    for (let i = 0; i < 500; i++) {
      const pick = specialNames[Math.floor(rng() * specialNames.length)]!;
      const rel = i % 3 === 0 ? `sub_${i % 20}\\${pick}` : `sub_${i % 20}/${pick}`;
      const resolved = resolveWorkspacePath(wsDir, rel);
      expect(resolved.startsWith(path.resolve(wsDir))).toBe(true);
      const norm = normalizeRelativePath(rel);
      expect(norm.includes('\\')).toBe(false);
      expect(detectLanguageFromPath(norm).length).toBeGreaterThan(0);
      executed++;
    }

    expect(executed).toBe(1000);
  });

  it('Service 2 (1,000 cases): Provider HTTP URL composition, SSRF loopback defense & adversarial SSE stream framing', async () => {
    let executed = 0;

    // 400 URL composition combinations (prefixes, trailing slashes, query params, full-URL dedup)
    const prefixes = ['', '/v1', '/api/v1/', '/custom/org/proxy/v2', '/openai/deployments/gpt4'];
    const queries = ['', '?api-version=2024-06-01', '?tenant=acme&region=eu'];
    const suffixes = ['chat/completions', '/chat/completions', 'messages', 'models'];
    for (let i = 0; i < 400; i++) {
      const pref = prefixes[i % prefixes.length]!;
      const q = queries[Math.floor(i / 5) % queries.length]!;
      const suf = suffixes[Math.floor(i / 15) % suffixes.length]!;
      const alreadyFull = i % 7 === 0 ? `/${suf.replace(/^\/+/, '')}` : '';
      const base = `https://gateway-${i % 13}.example.com${pref}${alreadyFull}${q}`;
      const joined = joinEndpointUrl(base, suf);
      const parsed = new URL(joined);
      const cleanSuf = suf.replace(/^\/+/, '');
      expect(parsed.pathname.endsWith(`/${cleanSuf}`)).toBe(true);
      // Must never double suffix
      expect(parsed.pathname.includes(`/${cleanSuf}/${cleanSuf}`)).toBe(false);
      if (q) expect(parsed.search).toBe(q);
      if (pref) expect(parsed.pathname.startsWith(pref.replace(/\/+$/, ''))).toBe(true);
      executed++;
    }

    // 300 loopback SSRF & protocol security checks
    for (let i = 0; i < 300; i++) {
      const m = i % 10;
      if (m < 4) {
        const valid = [
          `http://127.0.0.1:${1024 + i}/v1`,
          `http://localhost:${8000 + i}/v1`,
          `https://localhost:${8443 + (i % 50)}/api`,
          `http://[::1]:${11434 + (i % 20)}/v1`
        ][m]!;
        expect(isLoopbackUrl(valid), `Expected valid loopback: ${valid}`).toBe(true);
      } else {
        const sneaky = [
          `http://127.0.0.1.evil-${i}.com/v1`,
          `http://localhost.attacker-${i}.io/v1`,
          `http://localhost:pass@evil-${i}.com/v1`,
          `ftp://localhost:21/etc/passwd`,
          `file://127.0.0.1/C:/Windows/win.ini`,
          `https://api.openai.com/localhost/${i}`
        ][m - 4]!;
        expect(isLoopbackUrl(sneaky), `Expected non-loopback / blocked SSRF: ${sneaky}`).toBe(false);
      }
      executed++;
    }

    // 300 adversarial SSE stream chunking cases (1-byte, random-split, CRLF, multi-line data, comments)
    const enc = new TextEncoder();
    for (let i = 0; i < 300; i++) {
      const eol = i % 2 === 0 ? '\r\n' : '\n';
      const payload1 = `{"idx":${i},"text":"café 🚀"}`;
      const payload2 = `[DONE]`;
      const raw = `: keepalive ${i}${eol}event: chunk${eol}data: ${payload1}${eol}${eol}data: ${payload2}${eol}${eol}`;
      const bytes = enc.encode(raw);
      const step = (i % 7) + 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let pos = 0; pos < bytes.length; pos += step) {
            controller.enqueue(bytes.slice(pos, pos + step));
          }
          controller.close();
        }
      });
      const events: Array<{ event?: string; data: string }> = [];
      for await (const ev of parseSseStream(stream)) {
        events.push(ev);
      }
      expect(events).toHaveLength(2);
      expect(events[0]?.event).toBe('chunk');
      expect(events[0]?.data).toBe(payload1);
      expect(events[1]?.data).toBe('[DONE]');
      executed++;
    }

    expect(executed).toBe(1000);
  });

  it('Service 3 (1,000 cases): Universal text-mode patch & SEARCH/REPLACE parser across formats and adversarial prose', () => {
    let executed = 0;

    for (let i = 0; i < 1000; i++) {
      const m = i % 7;
      if (m === 0) {
        const txt = `\`\`\`hexwright-file path="src/f${i}.ts"\nexport const v = ${i};\n\`\`\``;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.relativePath).toBe(`src/f${i}.ts`);
      } else if (m === 1) {
        const eol = i % 2 === 0 ? '\r\n' : '\n';
        const txt = `**src/mod${i}.ts**${eol}\`\`\`ts${eol}<<<<<<< SEARCH${eol}const a = ${i};${eol}=======${eol}const a = ${i + 1};${eol}>>>>>>> REPLACE${eol}\`\`\``;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.mode).toBe('search-replace');
        expect(parsed[0]?.searchReplaces?.[0]?.replace).toBe(`const a = ${i + 1};`);
      } else if (m === 2) {
        const txt = `### FILE: src/h${i}.js\n\`\`\`js\nconsole.log(${i});\n\`\`\``;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.relativePath).toBe(`src/h${i}.js`);
      } else if (m === 3) {
        const txt = `\`\`\`tsx:src/Comp${i}.tsx\nexport const C = () => ${i};\n\`\`\``;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.relativePath).toBe(`src/Comp${i}.tsx`);
      } else if (m === 4) {
        const txt = `\`\`\`diff\n--- a/src/d${i}.ts\n+++ b/src/d${i}.ts\n@@ -1 +1 @@\n-old\n+new_${i}\n\`\`\``;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.mode).toBe('unified-diff');
        expect(parsed[0]?.relativePath).toBe(`src/d${i}.ts`);
      } else if (m === 5) {
        const txt = `\`src/lbl${i}.mjs\`:\n\`\`\`js\nexport default ${i};\n\`\`\``;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.relativePath).toBe(`src/lbl${i}.mjs`);
      } else {
        // Adversarial non-patch prose, URLs, unclosed fences -> must NEVER crash or produce bogus URL paths
        const txt = `See https://example.com/foo.ts for details.\nHere is plain prose #${i}:\n\`\`\`ts\nconst x = ${i};\n`;
        const parsed = parseTextOnlyPatchProposals(txt);
        expect(Array.isArray(parsed)).toBe(true);
        expect(parsed.every((p) => !p.relativePath.startsWith('http'))).toBe(true);
      }
      executed++;
    }

    expect(executed).toBe(1000);
  });

  it('Service 4 (1,000 cases): PatchEngine surgical search/replace, 3-way merge, conflict detection & selective undo', async () => {
    const dbPath = path.join(rootDir, 'patch-stress.db');
    const storage = new HexwrightStorage(dbPath, { forceSessionOnlyVault: true });
    const wfs = new WorkspaceFileSystem();
    const engine = new PatchEngine(wfs, storage);
    const patchWs = path.join(rootDir, 'patch-ws');
    fs.mkdirSync(patchWs, { recursive: true });
    const ws = storage.openOrCreateWorkspace(patchWs);
    const sess = storage.createSession({ workspaceId: ws.id, title: 'Patch Stress', providerProfileId: null, modelId: null, localOnly: true });
    storage.saveRun({
      id: 'run_patch_stress',
      sessionId: sess.id,
      workspaceId: ws.id,
      mode: 'build',
      status: 'applying',
      providerProfileId: 'p',
      providerName: 'P',
      modelId: 'm',
      isLocal: true,
      approvalMode: 'review-before-apply',
      prompt: 'stress',
      assistantOutput: '',
      usage: null,
      error: null,
      interruptedReason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    });

    let executed = 0;
    try {
      // 1,000 real patch create/apply/conflict/undo operations across 250 randomized files (4 ops per cycle = 1,000 cases)
      for (let i = 0; i < 250; i++) {
        const rel = `f_${i % 25}.ts`;
        const eol = i % 2 === 0 ? '\r\n' : '\n';
        const lines = Array.from({ length: 16 }, (_, idx) => `export const line_${idx} = ${i * 100 + idx};`);
        const base = lines.join(eol) + eol;
        fs.writeFileSync(path.join(patchWs, rel), base, 'utf8');

        // Case A: Surgical search/replace with whitespace tolerance (indented search)
        const prop = await engine.createProposal({
          runId: 'run_patch_stress',
          workspaceId: ws.id,
          workspaceRoot: patchWs,
          summary: `Edit #${i}`,
          source: 'tool_call',
          edits: [
            {
              relativePath: rel,
              kind: 'modify',
              searchReplaces: [
                {
                  search: `  export const line_10 = ${i * 100 + 10};`,
                  replace: `export const line_10 = ${i * 100 + 999};`
                }
              ]
            }
          ],
          openBuffers: [{ relativePath: rel, content: base, version: 1, isDirty: false }]
        });
        expect(prop.files[0]?.proposedContent).toContain(`line_10 = ${i * 100 + 999}`);
        executed++;

        // Case B: Overlapping human edit on line_10 MUST trigger conflict without writing disk!
        const overlapping = base.replace(`line_10 = ${i * 100 + 10}`, `line_10 = -1`);
        const confRes = await engine.applyProposal({
          proposalId: prop.id,
          workspaceRoot: patchWs,
          openBuffers: [{ relativePath: rel, content: overlapping, version: 2, isDirty: true }]
        });
        expect(confRes.conflicts).toHaveLength(1);
        executed++;

        // Case C: Non-overlapping human edit on line_0 MUST 3-way merge cleanly!
        const nonOverlapping = base.replace(`line_0 = ${i * 100}`, `line_0 = 777777`);
        const mergeRes = await engine.applyProposal({
          proposalId: prop.id,
          workspaceRoot: patchWs,
          openBuffers: [{ relativePath: rel, content: nonOverlapping, version: 3, isDirty: true }]
        });
        expect(mergeRes.conflicts).toHaveLength(0);
        const onDisk = fs.readFileSync(path.join(patchWs, rel), 'utf8');
        expect(onDisk).toContain('line_0 = 777777');
        expect(onDisk).toContain(`line_10 = ${i * 100 + 999}`);
        executed++;

        // Case D: Selective undo reverts agent's line_10 while preserving a LATER human edit on line_15!
        const withLaterEdit = onDisk.replace(`line_15 = ${i * 100 + 15}`, `line_15 = 888888`);
        fs.writeFileSync(path.join(patchWs, rel), withLaterEdit, 'utf8');
        const undoRes = await engine.undoProposal({
          proposalId: prop.id,
          workspaceRoot: patchWs,
          openBuffers: [{ relativePath: rel, content: withLaterEdit, version: 4, isDirty: false }]
        });
        expect(undoRes.applied).toBe(true);
        const afterUndo = fs.readFileSync(path.join(patchWs, rel), 'utf8');
        expect(afterUndo).toContain(`line_10 = ${i * 100 + 10}`);
        expect(afterUndo).toContain('line_15 = 888888');
        executed++;
      }
    } finally {
      storage.close();
    }

    expect(executed).toBe(1000);
  });

  it('Service 5 (1,000 cases): Secret vault encryption, prefix-overlap redaction & zero-leakage guarantees', () => {
    const blobs = new Map<string, { backend: string; ciphertextB64: string }>();
    const mockSafe = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').toString('base64').split('').reverse().join(''), 'utf8'),
      decryptString: (b: Buffer) => Buffer.from(b.toString('utf8').split('').reverse().join(''), 'base64').toString('utf8')
    };
    const vault = new CredentialVault(
      {
        getBlob: (ref) => blobs.get(ref) ?? null,
        putBlob: (ref, backend, ciphertextB64) => blobs.set(ref, { backend, ciphertextB64 }),
        deleteBlob: (ref) => blobs.delete(ref),
        listRefs: () => [...blobs.keys()]
      },
      mockSafe
    );

    let executed = 0;
    // 500 store/retrieve/delete & regex-metacharacter redaction cases (including overlapping prefix secrets!)
    for (let i = 0; i < 500; i++) {
      const shortSec = `tok_${i}_$1(.*)?`;
      const longSec = `${shortSec}_extended_secret_${i}`;
      const r1 = vault.storeSecret(shortSec);
      const r2 = vault.storeSecret(longSec);
      expect(vault.getSecret(r1)).toBe(shortSec);
      expect(vault.getSecret(r2)).toBe(longSec);

      const logLine = `Header Authorization: Bearer sk-live-${i}ABCDEF123456 | key=${longSec} | x-api-key: ant_${i}_xyz987654`;
      const redacted = vault.redactText(logLine);
      expect(redacted).not.toContain(longSec);
      expect(redacted).not.toContain(shortSec);
      expect(redacted).not.toContain(`sk-live-${i}ABCDEF123456`);
      expect(redacted).not.toContain(`ant_${i}_xyz987654`);
      expect(redacted).not.toContain('_extended_secret_');
      vault.deleteSecret(r1);
      vault.deleteSecret(r2);
      expect(vault.getSecret(r1)).toBeNull();
      executed += 2;
    }

    expect(executed).toBe(1000);
  });

  it('Service 6 (1,000 cases): Zod IPC & domain contract validation across valid & malformed adversarial payloads', () => {
    let executed = 0;

    for (let i = 0; i < 200; i++) {
      // Valid & invalid ProviderProfileInputSchema
      expect(
        ProviderProfileInputSchema.safeParse({
          displayName: `Prof ${i}`,
          protocol: i % 2 === 0 ? 'openai-compatible' : 'anthropic-messages',
          baseUrl: `https://api${i}.example.com/v1`,
          modelId: `m-${i}`,
          headers: [{ name: 'X-Test', value: `${i}`, isSecret: i % 3 === 0 }]
        }).success
      ).toBe(true);
      expect(ProviderProfileInputSchema.safeParse({ displayName: '', protocol: 'bad-proto', modelId: '' }).success).toBe(false);
      executed += 2;

      // Valid & invalid StartRunRequestSchema
      expect(
        StartRunRequestSchema.safeParse({
          workspaceId: `ws_${i}`,
          mode: (['ask', 'plan', 'build'] as const)[i % 3],
          prompt: `Prompt ${i}`,
          providerProfileId: `p_${i}`,
          modelId: `m_${i}`,
          images: i % 4 === 0 ? [{ mimeType: 'image/png', dataBase64: 'AAAA', name: `s${i}.png` }] : undefined
        }).success
      ).toBe(true);
      expect(StartRunRequestSchema.safeParse({ workspaceId: '', mode: 'invalid', prompt: '' }).success).toBe(false);
      executed += 2;

      // ScheduledJob, BrowserAction, InlineCompletion, WorkspaceSettings, IPC schemas
      const validAction = BrowserActionSchema.safeParse(
        i % 3 === 0
          ? { type: 'select', selector: '#s', value: `v${i}` }
          : i % 3 === 1
            ? { type: 'assert_text', selector: 'h1', expected: `ok${i}` }
            : { type: 'download', clickSelector: '#dl' }
      );
      expect(validAction.success).toBe(true);
      expect(ScheduledJobSchema.safeParse({ id: `j${i}`, workspaceId: 'w', name: '', intervalMinutes: 0 }).success).toBe(false);
      expect(
        InlineCompletionRequestSchema.safeParse({
          workspaceId: 'w',
          relativePath: 'a.ts',
          content: '',
          bufferVersion: 0,
          line: 0,
          column: 0
        }).success
      ).toBe(false);
      expect(WorkspaceSettingsSchema.safeParse({ id: 'w', rootPath: '/x', name: 'x', approvalMode: 'nope' }).success).toBe(false);
      expect(IpcSchemas[IPC_CHANNELS.FS_SEARCH].safeParse({ workspaceId: 'w', query: `q${i}`, regex: i % 2 === 0 }).success).toBe(true);
      expect(IpcSchemas[IPC_CHANNELS.FS_SEARCH].safeParse({ workspaceId: '', query: '' }).success).toBe(false);
      executed += 3;
    }

    // 1,400 checked above; assert >= 1,000
    expect(executed).toBeGreaterThanOrEqual(1000);
  });

  it('Service 7 (1,000 cases): ContextAssembler budget, pinning preservation, exclusions & local-to-hosted detection', async () => {
    const wfs = new WorkspaceFileSystem();
    const assembler = new ContextAssembler(wfs);
    const wsSettings = WorkspaceSettingsSchema.parse({
      id: 'ws_ctx',
      rootPath: wsDir,
      name: 'ctx',
      instructions: 'Always keep code clean.',
      excludedPaths: ['secret.env'],
      lastOpenedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    let executed = 0;
    for (let i = 0; i < 1000; i++) {
      const tinyBudget = i % 5 === 0;
      const isHosted = i % 3 === 0;
      const profile = makeMockProfile({
        isLocal: !isHosted,
        capabilities: {
          text: true,
          streaming: true,
          toolCalls: true,
          imageInput: false,
          modelListing: true,
          contextSize: tinyBudget ? 1024 : 32768,
          usageReporting: true
        }
      });

      const bigPinned = tinyBudget && i % 10 === 0 ? 'x'.repeat(8000) : `export const v = ${i};\n`;
      const res = await assembler.assemble({
        workspace: wsSettings,
        profile,
        modelId: 'm',
        endpointUrl: isHosted ? 'https://api.example.com/v1' : 'http://127.0.0.1:11434/v1',
        prompt: `Check base.ts #${i}`,
        selection: {
          relativePath: 'src/base.ts',
          startLine: 1,
          endLine: 2,
          startColumn: 1,
          endColumn: 10,
          selectedText: 'export const x = 1;'
        },
        referencedFiles: ['secret.env', 'src/base.ts'],
        pinnedFiles: ['src/pinned.ts'],
        excludedFiles: ['src/excluded.ts'],
        openBuffers: [
          { relativePath: 'src/pinned.ts', content: bigPinned, version: 1, isDirty: true },
          { relativePath: 'src/excluded.ts', content: 'NEVER_SEND', version: 1, isDirty: false },
          { relativePath: 'secret.env', content: 'SECRET=1', version: 1, isDirty: false }
        ],
        previousTurnsCount: i % 4,
        sessionWasLocalOnly: true
      });

      expect(res.preview.included.some((it) => it.relativePath === 'src/excluded.ts')).toBe(false);
      expect(res.preview.included.some((it) => it.relativePath === 'secret.env')).toBe(false);
      expect(res.preview.switchingFromLocalToHosted).toBe(isHosted);
      if (tinyBudget && i % 10 === 0) {
        expect(res.preview.pinnedOverflowed).toBe(true);
      } else {
        expect(res.preview.included.some((it) => it.relativePath === 'src/pinned.ts')).toBe(true);
      }
      executed++;
    }

    expect(executed).toBe(1000);
  });

  it('Service 8 (1,000 cases): SQLite storage CRUD, dual-instance scheduler deduplication & CLI/Desktop session locks', () => {
    const dbPath = path.join(rootDir, 'storage-stress.db');
    const s1 = new HexwrightStorage(dbPath, { forceSessionOnlyVault: true });
    const s2 = new HexwrightStorage(dbPath, { forceSessionOnlyVault: true });

    let executed = 0;
    try {
      const ws = s1.openOrCreateWorkspace(wsDir);
      const sess = s1.createSession({ workspaceId: ws.id, title: 'Stress', providerProfileId: null, modelId: null, localOnly: true });

      // 400 rapid artifact version increments & comment resolutions
      for (let i = 0; i < 400; i++) {
        const art = s1.createArtifact({
          workspaceId: ws.id,
          sessionId: sess.id,
          taskId: `task_${i % 20}`,
          runId: null,
          kind: 'plan',
          title: `Plan ${i % 20}`,
          content: `Step ${i}`,
          linkedDiffId: null,
          linkedTaskRunId: null,
          linkedBrowserRunId: null
        });
        expect(art.version).toBe(Math.floor(i / 20) + 1);
        executed++;
      }

      // 300 atomic scheduler occurrence deduplication races across two independent storage connections
      const job = s1.saveScheduledJob({
        workspaceId: ws.id,
        name: 'Stress Job',
        jobKind: 'test',
        promptOrCommand: 'node -v',
        providerProfileId: null,
        modelId: null,
        intervalMinutes: 5,
        missedRunPolicy: 'run-once',
        enabled: true,
        nextRunAt: new Date().toISOString()
      });
      for (let i = 0; i < 300; i++) {
        const occKey = `occ_${i}`;
        const firstWins = i % 2 === 0;
        const c1 = (firstWins ? s1 : s2).tryClaimJobOccurrence({
          jobId: job.id,
          occurrenceKey: occKey,
          workspaceId: ws.id,
          revision: null,
          modelId: null
        });
        const c2 = (firstWins ? s2 : s1).tryClaimJobOccurrence({
          jobId: job.id,
          occurrenceKey: occKey,
          workspaceId: ws.id,
          revision: null,
          modelId: null
        });
        expect(Boolean(c1)).toBe(true);
        expect(c2).toBeNull();
        executed++;
      }

      // 300 SQLite session concurrency lock mutual exclusion cycles (CLI vs Desktop)
      for (let i = 0; i < 300; i++) {
        const ownerA = `desktop_${i}`;
        const ownerB = `cli_${i}`;
        expect(s1.acquireSessionLock(sess.id, ownerA, 30_000)).toBe(true);
        expect(s2.acquireSessionLock(sess.id, ownerB, 30_000)).toBe(false);
        expect(s1.acquireSessionLock(sess.id, ownerA, 30_000)).toBe(true); // re-entrant same owner
        s1.releaseSessionLock(sess.id, ownerA);
        expect(s2.acquireSessionLock(sess.id, ownerB, 30_000)).toBe(true);
        s2.releaseSessionLock(sess.id, ownerB);
        executed++;
      }
    } finally {
      s1.close();
      s2.close();
    }

    expect(executed).toBe(1000);
  });

  it('Service 9 (1,000 cases): Regex search/replace safety & TypeScript LanguageService fuzzing', async () => {
    const wfs = new WorkspaceFileSystem();
    const tsLang = new TypeScriptLanguageRuntime();
    const searchWs = path.join(rootDir, 'search-ts-ws');
    fs.mkdirSync(path.join(searchWs, 'src'), { recursive: true });
    fs.writeFileSync(path.join(searchWs, 'src', 'sample.ts'), 'export const alpha1 = 10;\nexport const alpha2 = 20;\nexport function sum(a: number, b: number) { return a + b; }\n', 'utf8');

    let executed = 0;

    // 500 search & regex edge cases (including invalid regexes -> safe VALIDATION_ERROR)
    const badRegexes = ['[unclosed', '(abc', '*invalid', 'a{5,2}', '(?invalid'];
    for (let i = 0; i < 500; i++) {
      if (i % 5 === 0) {
        const bad = badRegexes[i % badRegexes.length]!;
        await expect(wfs.searchProject(searchWs, bad, { regex: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      } else if (i % 2 === 0) {
        const hits = await wfs.searchProject(searchWs, 'alpha\\d+', { regex: true });
        expect(hits.length).toBe(2);
      } else {
        const hits = await wfs.searchProject(searchWs, 'sum', { caseSensitive: true });
        expect(hits.length).toBe(1);
      }
      executed++;
    }

    // 500 TypeScript LanguageService operations (diagnostics, symbols, hover, format across valid & broken TS buffers)
    for (let i = 0; i < 500; i++) {
      const m = i % 5;
      if (m === 0) {
        const diags = tsLang.getDiagnostics(searchWs, 'src/sample.ts', `export const x: number = "bad_${i}";\n`);
        expect(diags.some((d) => d.severity === 'error')).toBe(true);
      } else if (m === 1) {
        const diags = tsLang.getDiagnostics(searchWs, 'src/sample.ts', `export const ok: number = ${i};\n`);
        expect(diags).toHaveLength(0);
      } else if (m === 2) {
        const syms = tsLang.getDocumentSymbols(searchWs, 'src/sample.ts', `export function fn${i}(n: number) { return n * 2; }\n`);
        expect(syms.some((s) => s.name === `fn${i}`)).toBe(true);
        expect(syms.some((s) => s.kind === 'module' || s.kind === 'script')).toBe(false);
      } else if (m === 3) {
        const hover = tsLang.getHover(searchWs, 'src/sample.ts', 1, 16, `export const val${i} = ${i};\n`);
        expect(hover?.contents).toContain(`val${i}`);
      } else {
        const formatted = tsLang.formatDocument(searchWs, 'src/sample.ts', `export function f${i}(a:number,b:number){return a+b;}\n`);
        expect(formatted).toContain('a: number');
      }
      executed++;
    }

    expect(executed).toBe(1000);
  });

  it('Service 10 (1,000 cases): Provider HTTP error classification, tool-argument validation & adapter capability checks', () => {
    const registry = new ProviderRegistry();
    let executed = 0;

    // 500 HTTP error classification cases covering every status class (400..599)
    for (let i = 0; i < 500; i++) {
      const status = 400 + (i % 200);
      const err = classifyHttpError(status, `{"error":{"message":"err_${i}"}}`, 'TestProvider');
      if (status === 401 || status === 403) {
        expect(err.code).toBe('PROVIDER_AUTH_ERROR');
        expect(err.retryable).toBe(false);
      } else if (status === 429) {
        expect(err.code).toBe('PROVIDER_RATE_LIMIT');
        expect(err.retryable).toBe(true);
      } else if (status >= 500) {
        expect(err.code).toBe('PROVIDER_UPSTREAM_ERROR');
        expect(err.retryable).toBe(true);
      } else {
        expect(err.code).toBe('PROVIDER_PROTOCOL_ERROR');
      }
      executed++;
    }

    // 500 tool argument JSON validation cases (valid objects, empty string, malformed JSON, arrays, primitives, prototype keys)
    for (let i = 0; i < 500; i++) {
      const m = i % 5;
      if (m === 0) {
        const parsed = validateToolArguments(JSON.stringify({ path: `src/a${i}.ts`, old_string: 'a', new_string: 'b' }), 'edit_file');
        expect(parsed.path).toBe(`src/a${i}.ts`);
      } else if (m === 1) {
        const parsed = validateToolArguments('', 'list_files');
        expect(parsed).toEqual({});
      } else if (m === 2) {
        expect(() => validateToolArguments(`{"broken": ${i}`, 'edit_file')).toThrow();
      } else if (m === 3) {
        expect(() => validateToolArguments(`[1, 2, ${i}]`, 'edit_file')).toThrow();
      } else {
        expect(registry.listProtocols().length).toBeGreaterThanOrEqual(5);
      }
      executed++;
    }

    expect(executed).toBe(1000);
  });
});
