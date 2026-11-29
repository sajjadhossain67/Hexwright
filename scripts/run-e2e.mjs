import { _electron as electron } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const packagedExe = path.join(repoRoot, 'release', 'win-unpacked', 'Hexwright.exe');
const usePackaged = process.env.HEXWRIGHT_E2E_PACKAGED === '1' && fs.existsSync(packagedExe);
const screenshotDir = process.env.HEXWRIGHT_SCREENSHOT_DIR || path.join(repoRoot, 'docs', 'screenshots');
fs.mkdirSync(screenshotDir, { recursive: true });

// 1. Create seeded repository with failing test + unrelated user edit
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hexwright-desktop-e2e-'));
const fixtureRepo = path.join(tmpRoot, 'fixture repo café');
const dbDir = path.join(tmpRoot, 'appdata');
fs.mkdirSync(path.join(fixtureRepo, 'src'), { recursive: true });
fs.mkdirSync(dbDir, { recursive: true });

fs.writeFileSync(
  path.join(fixtureRepo, 'src', 'pricing.mjs'),
  [
    '// USER NOTE: unrelated work in progress',
    'export const TAX_REGION = "US-KEEP";',
    '',
    'export function applyDiscount(subtotal, percent) {',
    '  return subtotal + subtotal * (percent / 100);',
    '}',
    ''
  ].join('\n'),
  'utf8'
);

fs.writeFileSync(
  path.join(fixtureRepo, 'test.mjs'),
  [
    'import assert from "node:assert/strict";',
    'import { applyDiscount, TAX_REGION } from "./src/pricing.mjs";',
    'assert.equal(TAX_REGION, "US-KEEP");',
    'assert.equal(applyDiscount(200, 10), 180);',
    'console.log("DESKTOP_E2E_TEST_PASSED");',
    ''
  ].join('\n'),
  'utf8'
);

// 2. Start deterministic local mock OpenAI-compatible model endpoint for UI E2E verification
let reqCount = 0;
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  const body = raw ? JSON.parse(raw) : {};

  if (req.url?.startsWith('/custom-auth/v1/')) {
    if (
      req.headers['authorization'] !== 'Bearer sk-custom-e2e-key-12345' ||
      req.headers['x-gateway-secret'] !== 'gw-secret-999'
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing required API key or secret header' } }));
      return;
    }
    if (req.url.endsWith('/models')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'no discovery' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'CUSTOM_AUTH_OK' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'hex-e2e-coder' }] }));
    return;
  }

  reqCount++;
  const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';

  if (lastUser.includes('Connectivity check')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (lastUser.toLowerCase().includes('explain')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'In src/pricing.mjs:4-6, applyDiscount adds the discount instead of subtracting it.' } }]
      })}\n\n`
    );
    res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // Build mode patch proposal via tool call
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const patchArgs = JSON.stringify({
    summary: 'Subtract discount in src/pricing.mjs while keeping TAX_REGION intact',
    edits: [
      {
        path: 'src/pricing.mjs',
        content: [
          '// USER NOTE: unrelated work in progress',
          'export const TAX_REGION = "US-KEEP";',
          '',
          'export function applyDiscount(subtotal, percent) {',
          '  return subtotal - subtotal * (percent / 100);',
          '}',
          ''
        ].join('\n')
      }
    ]
  });
  res.write(
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            content: 'Proposed patch to fix applyDiscount in src/pricing.mjs:4-6.',
            tool_calls: [{ index: 0, id: 'e2e_patch_1', function: { name: 'propose_patch', arguments: patchArgs } }]
          }
        }
      ]
    })}\n\n`
  );
  res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const mockBaseUrl = `http://127.0.0.1:${port}/v1`;

console.log(`[E2E] Launching ${usePackaged ? packagedExe : 'apps/desktop dev build'}...`);

const cleanEnv = { ...process.env, HEXWRIGHT_DATA_DIR: dbDir };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const launchOpts = usePackaged
  ? {
      executablePath: packagedExe,
      env: cleanEnv
    }
  : {
      args: [path.join(repoRoot, 'apps', 'desktop')],
      env: cleanEnv
    };

const electronApp = await electron.launch(launchOpts);

const consoleErrors = [];
const pageErrors = [];

try {
  const page = await electronApp.firstWindow();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.waitForSelector('[data-testid="hexwright-workbench"]', { timeout: 25000 });

  // Open fixture folder directly via IPC (simulating folder picker selection)
  await page.evaluate(async (folder) => {
    await window.hexwright.invoke('hexwright:workspace:open', { rootPath: folder });
  }, fixtureRepo);
  await page.reload();
  await page.waitForSelector('[data-testid="tree-item-src"]', { timeout: 15000 });

  // Expand src/ and open src/pricing.mjs BEFORE configuring any AI
  await page.click('[data-testid="tree-item-src"]');
  await page.waitForSelector('[data-testid="tree-item-src/pricing.mjs"]');
  await page.click('[data-testid="tree-item-src/pricing.mjs"]');
  await page.waitForSelector('[data-testid="monaco-editor-primary"]', { timeout: 15000 });
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="monaco-editor-primary"]')?.textContent || '').includes('applyDiscount'),
    null,
    { timeout: 10000 }
  );

  // Configure local server provider in Settings -> Models & Test Connection
  await page.click('[data-testid="btn-open-settings"]');
  await page.waitForSelector('[data-testid="settings-modal"]');
  // Verify adding ANY Custom Provider with API Key + Custom Prefix + Secret Header,
  // saving it in OS vault, editing without re-entering secrets, and passing Test Connection!
  await page.click('[data-testid="preset-provider-custom"]');
  await page.fill('[data-testid="input-provider-name"]', 'Private Gateway');
  await page.fill('[data-testid="input-provider-baseurl"]', `http://127.0.0.1:${port}/custom-auth/v1`);
  await page.fill('[data-testid="input-provider-model"]', 'my-custom-model-v2');
  await page.fill('[data-testid="input-provider-apikey"]', 'sk-custom-e2e-key-12345');
  await page.click('[data-testid="btn-add-header"]');
  await page.fill('[data-testid="input-header-name-0"]', 'X-Gateway-Secret');
  await page.fill('[data-testid="input-header-value-0"]', 'gw-secret-999');
  await page.check('[data-testid="toggle-header-secret-0"]');
  await page.click('[data-testid="btn-save-provider"]');
  await page.waitForSelector('[data-testid="badge-apikey-stored"]', { timeout: 5000 });

  // Rename profile WITHOUT re-typing API key or secret header, re-save, then Test Connection
  await page.fill('[data-testid="input-provider-name"]', 'Private Gateway Verified');
  await page.click('[data-testid="btn-save-provider"]');
  await page.click('[data-testid="btn-test-selected-provider"]');
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="provider-test-result"]')?.textContent || '').includes('CUSTOM_AUTH_OK'),
    null,
    { timeout: 10000 }
  );

  // Also configure local server provider for the rest of the coding workflow
  await page.click('[data-testid="btn-add-provider"]');
  await page.fill('[data-testid="input-provider-name"]', 'Local E2E Model');
  await page.selectOption('[data-testid="select-provider-protocol"]', 'local-server');
  await page.fill('[data-testid="input-provider-baseurl"]', mockBaseUrl);
  await page.fill('[data-testid="input-provider-model"]', 'hex-e2e-coder');
  await page.click('[data-testid="btn-save-provider"]');
  await page.waitForSelector('[data-testid="btn-test-selected-provider"]');
  await page.click('[data-testid="btn-test-selected-provider"]');
  await page.waitForSelector('[data-testid="provider-test-result"]', { timeout: 10000 });
  const testText = await page.textContent('[data-testid="provider-test-result"]');
  assert.ok(testText?.includes('Connection verified'), `Expected verified connection, got: ${testText}`);
  await page.click('[data-testid="btn-close-settings"]');

  // Switch active provider in Malvek to Local E2E Model (proves instant provider switching!)
  const localOptionValue = await page.evaluate(() => {
    const sel = document.querySelector('[data-testid="select-agent-provider"]');
    const opt = [...(sel?.querySelectorAll('option') || [])].find((o) => o.textContent?.includes('Local E2E Model'));
    return opt?.getAttribute('value') || '';
  });
  assert.ok(localOptionValue, 'Expected Local E2E Model option in provider selector');
  await page.selectOption('[data-testid="select-agent-provider"]', localOptionValue);

  // Ask Malvek about code in Ask mode
  await page.click('[data-testid="agent-mode-ask"]');
  await page.fill('[data-testid="input-malvek-prompt"]', 'Explain applyDiscount in src/pricing.mjs');
  await page.click('[data-testid="btn-malvek-send"]');
  await page.waitForFunction(
    () => document.body.innerText.includes('applyDiscount adds the discount instead of subtracting'),
    null,
    { timeout: 15000 }
  );

  // Capture Liquid Glass Dark screenshot
  await page.screenshot({ path: path.join(screenshotDir, 'hexwright-glass-dark.png') });

  // Switch to Build mode (Review policy so we explicitly test Diff Review + Apply) -> propose patch -> preview diff -> apply -> verify file -> undo
  await page.click('[data-testid="agent-mode-build"]');
  await page.click('[data-testid="btn-policy-review"]');
  await page.fill('[data-testid="input-malvek-prompt"]', 'Fix the discount bug in src/pricing.mjs');
  await page.click('[data-testid="btn-malvek-send"]');
  await page.waitForSelector('[data-testid="tab-patch-review"]', { timeout: 15000 });

  // Capture Patch Diff Review in Liquid Glass Dark
  await page.screenshot({ path: path.join(screenshotDir, 'hexwright-diff-review-dark.png') });

  // Apply patch from Diff Review
  await page.click('[data-testid="btn-apply-patch"]');
  await page.waitForFunction(
    () => document.body.innerText.includes('Applied patch to 1 file'),
    null,
    { timeout: 10000 }
  );

  // Verify fixed file passes the real test via Agent Task Output tab inside UI!
  const fixedContent = fs.readFileSync(path.join(fixtureRepo, 'src', 'pricing.mjs'), 'utf8');
  assert.ok(fixedContent.includes('subtotal - subtotal'), 'Expected patch to be written to disk');
  assert.ok(fixedContent.includes('US-KEEP'), 'Expected unrelated edit to remain');

  await page.click('[data-testid="bottom-tab-tasks"]');
  await page.fill('input[placeholder*="verification command"]', 'node test.mjs');
  await page.click('button:has-text("Run")');
  await page.waitForFunction(
    () => document.body.innerText.includes('DESKTOP_E2E_TEST_PASSED') && document.body.innerText.includes('PASSED (exit 0)'),
    null,
    { timeout: 15000 }
  );

  // Switch to Liquid Glass Light theme and verify document attribute + screenshot!
  await page.click('[data-testid="btn-toggle-theme"]');
  await page.waitForFunction(
    () => document.documentElement.getAttribute('data-theme') === 'glass-light',
    null,
    { timeout: 5000 }
  );
  const themeAfterToggle = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  assert.equal(themeAfterToggle, 'glass-light', 'Expected theme to switch to glass-light');
  await page.screenshot({ path: path.join(screenshotDir, 'hexwright-glass-light.png') });

  // Undo agent edits from UI and verify disk reverts bug while keeping US-KEEP
  await page.click('[data-testid="btn-undo-patch"]');
  await page.waitForFunction(
    () => document.body.innerText.includes('Undid agent edits'),
    null,
    { timeout: 10000 }
  );
  const undoneContent = fs.readFileSync(path.join(fixtureRepo, 'src', 'pricing.mjs'), 'utf8');
  assert.ok(undoneContent.includes('subtotal + subtotal'), 'Expected agent fix to be undone');
  assert.ok(undoneContent.includes('US-KEEP'), 'Expected unrelated user edit to survive undo');

  // Verify Git sidebar handles non-Git folder cleanly
  await page.click('[data-testid="sidebar-tab-git"]');
  await page.waitForFunction(() => document.body.innerText.includes('No Git metadata'), null, { timeout: 5000 });

  // Verify Settings -> Local GGUF Runtime shows auto-detected local assets & 1-click Add & Load
  await page.click('[data-testid="btn-open-settings"]');
  await page.waitForSelector('[data-testid="settings-modal"]');
  await page.click('[data-testid="settings-tab-local"]');
  await page.waitForFunction(
    () => document.body.innerText.includes('Managed llama.cpp Runtime Status') && document.body.innerText.includes('Detected Local Assets'),
    null,
    { timeout: 5000 }
  );

  // Verify Settings -> Appearance displays Liquid Glass Dark & Light cards
  await page.click('[data-testid="settings-tab-appearance"]');
  await page.waitForSelector('[data-testid="theme-card-glass-dark"]');
  await page.waitForSelector('[data-testid="theme-card-glass-light"]');
  await page.screenshot({ path: path.join(screenshotDir, 'hexwright-settings-glass-light.png') });
  await page.click('[data-testid="btn-close-settings"]');

  // Switch back to pricing.mjs editor tab and verify Quick Open (Ctrl+P), Symbol Outline (Ctrl+Shift+O), Breadcrumbs, Inline Edit (Ctrl+K), Multi-Terminal, and Command Palette
  await page.click('[data-testid="editor-tab-src/pricing.mjs"]');
  await page.waitForSelector('[data-testid="editor-breadcrumbs"]');
  await page.click('[data-testid="btn-quick-open"]');
  await page.waitForSelector('[data-testid="quick-open-modal"]');
  await page.fill('[data-testid="input-quick-open"]', 'test.mjs');
  await page.keyboard.press('Escape');

  await page.click('[data-testid="btn-symbol-outline"]');
  await page.waitForSelector('[data-testid="symbol-outline-modal"]');
  await page.waitForFunction(() => document.body.innerText.includes('applyDiscount'), null, { timeout: 5000 });
  await page.keyboard.press('Escape');

  await page.click('[data-testid="btn-inline-edit"]');
  await page.waitForSelector('[data-testid="inline-edit-bar"]');
  await page.keyboard.press('Escape');

  await page.click('[data-testid="bottom-tab-terminal"]');
  await page.click('[data-testid="btn-new-terminal"]');
  await page.waitForSelector('[data-testid="term-tab-Shell 2"]', { timeout: 8000 });

  // Verify Agent Manager Inbox modal opens cleanly across all 4 workflow tabs
  await page.click('[data-testid="btn-agent-manager"]');
  await page.waitForSelector('[data-testid="agent-manager-modal"]');
  await page.click('[data-testid="am-tab-artifacts"]');
  await page.click('[data-testid="am-tab-browser"]');
  await page.click('[data-testid="am-tab-automation"]');
  await page.click('[data-testid="btn-close-agent-manager"]');

  await page.click('[data-testid="btn-command-palette"]');
  await page.waitForSelector('[data-testid="command-palette"]');
  await page.keyboard.press('Escape');

  assert.equal(pageErrors.length, 0, `Unexpected renderer page errors: ${pageErrors.join(' | ')}`);
  assert.equal(consoleErrors.length, 0, `Unexpected renderer console errors: ${consoleErrors.join(' | ')}`);

  console.log('[E2E] ALL DESKTOP UI CHECKS PASSED!', {
    mode: usePackaged ? 'packaged-exe' : 'dev-electron',
    consoleErrors: consoleErrors.length,
    pageErrors: pageErrors.length,
    screenshots: [
      path.join(screenshotDir, 'hexwright-glass-dark.png'),
      path.join(screenshotDir, 'hexwright-diff-review-dark.png'),
      path.join(screenshotDir, 'hexwright-glass-light.png')
    ]
  });
} finally {
  await electronApp.close();
  server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
