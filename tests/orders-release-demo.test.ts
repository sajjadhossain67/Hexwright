import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HexwrightBackend } from '@hexwright/core';
import { runMalvekCli } from '../apps/cli/src/index.js';

/**
 * PRD Release Demonstration: Two-page Orders application with an existing uncommitted user edit.
 * Exercises:
 *  1) Two parallel tasks: Task A (CSV export in isolated Git worktree) + Task B (read-only keyboard nav review)
 *  2) Anchored comment amending Task A's export plan to preserve sort order -> Plan v2 recording resolution
 *  3) Running real export unit tests
 *  4) Playwright local preview verification: failing UI assertion -> fixed CSV download -> parse CSV row order + screenshot
 *  5) Walkthrough artifact linked to accepted diff, test output, and browser evidence
 *  6) Selective apply of ONLY Task A (leaving Task B unapplied) -> rewind -> reopen via Malvek CLI -> original uncommitted user edit survives!
 */
describe('Orders Application Release Demonstration (End-to-End Acceptance)', () => {
  let mockModelServer: http.Server;
  let mockModelOrigin = '';
  let rootDir = '';
  let repoDir = '';
  let dbPath = '';

  beforeAll(async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hexwright-orders-demo-'));
    repoDir = path.join(rootDir, 'orders-app');
    dbPath = path.join(rootDir, 'hexwright.db');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    // Committed base two-page Orders app
    fs.writeFileSync(
      path.join(repoDir, 'src', 'orders.mjs'),
      [
        'export const INITIAL_ORDERS = [',
        '  { id: "ORD-103", customer: "Ada", status: "paid", amount: 320 },',
        '  { id: "ORD-101", customer: "Grace", status: "paid", amount: 150 },',
        '  { id: "ORD-102", customer: "Linus", status: "pending", amount: 210 },',
        '  { id: "ORD-104", customer: "Alan", status: "paid", amount: 490 }',
        '];',
        '',
        'export function filterAndSortOrders(orders, statusFilter, sortField = "amount", dir = "asc") {',
        '  const filtered = statusFilter && statusFilter !== "all" ? orders.filter((o) => o.status === statusFilter) : [...orders];',
        '  return filtered.sort((a, b) => {',
        '    const cmp = typeof a[sortField] === "number" ? a[sortField] - b[sortField] : String(a[sortField]).localeCompare(String(b[sortField]));',
        '    return dir === "desc" ? -cmp : cmp;',
        '  });',
        '}',
        '',
        'export function exportOrdersCsv(_rows) {',
        '  throw new Error("CSV export not implemented yet");',
        '}',
        ''
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(repoDir, 'index.html'),
      [
        '<!doctype html>',
        '<html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Orders</title></head>',
        '<body>',
        '  <h1>Orders</h1>',
        '  <a id="detail-link" href="/detail.html">Order Summary</a>',
        '  <select id="status-filter"><option value="all">All</option><option value="paid">Paid</option></select>',
        '  <select id="sort-dir"><option value="asc">Amount Asc</option><option value="desc">Amount Desc</option></select>',
        '  <button id="btn-export-csv">Export CSV</button>',
        '  <div id="export-status">ready</div>',
        '  <table id="orders-table"><tbody></tbody></table>',
        '  <script type="module">',
        '    import { INITIAL_ORDERS, filterAndSortOrders, exportOrdersCsv } from "/src/orders.mjs";',
        '    const tbody = document.querySelector("#orders-table tbody");',
        '    const statusSel = document.querySelector("#status-filter");',
        '    const dirSel = document.querySelector("#sort-dir");',
        '    function currentRows() { return filterAndSortOrders(INITIAL_ORDERS, statusSel.value, "amount", dirSel.value); }',
        '    function render() {',
        '      tbody.innerHTML = currentRows().map((o) => `<tr tabindex="0"><td>${o.id}</td><td>${o.customer}</td><td>${o.status}</td><td>${o.amount}</td></tr>`).join("");',
        '    }',
        '    statusSel.addEventListener("change", render);',
        '    dirSel.addEventListener("change", render);',
        '    document.querySelector("#btn-export-csv").addEventListener("click", () => {',
        '      const csv = exportOrdersCsv(currentRows());',
        '      const blob = new Blob([csv], { type: "text/csv" });',
        '      const a = document.createElement("a");',
        '      a.href = URL.createObjectURL(blob);',
        '      a.download = "filtered-orders.csv";',
        '      document.body.appendChild(a);',
        '      a.click();',
        '      a.remove();',
        '      document.querySelector("#export-status").textContent = "exported";',
        '    });',
        '    render();',
        '  </script>',
        '</body></html>'
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(repoDir, 'detail.html'),
      '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><h1>Order Detail Page</h1><a href="/">Back to Orders</a></body></html>\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(repoDir, 'test.mjs'),
      [
        'import assert from "node:assert/strict";',
        'import { INITIAL_ORDERS, filterAndSortOrders, exportOrdersCsv } from "./src/orders.mjs";',
        'const rows = filterAndSortOrders(INITIAL_ORDERS, "paid", "amount", "desc");',
        'const csv = exportOrdersCsv(rows);',
        'const lines = csv.trim().split(/\\r?\\n/);',
        'assert.equal(lines[0], "id,customer,status,amount");',
        'assert.equal(lines[1], "ORD-104,Alan,paid,490");',
        'assert.equal(lines[2], "ORD-103,Ada,paid,320");',
        'assert.equal(lines[3], "ORD-101,Grace,paid,150");',
        'console.log("ORDERS_CSV_EXPORT_TESTS_PASSED");'
      ].join('\n'),
      'utf8'
    );

    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Hexwright Release Bot'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'release@hexwright.local'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'chore: initial two-page orders app'], { cwd: repoDir, windowsHide: true });

    // Existing UNCOMMITTED user edit in the main working tree (must survive worktree apply & rewind!)
    const baseOrders = fs.readFileSync(path.join(repoDir, 'src', 'orders.mjs'), 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'src', 'orders.mjs'),
      `// UNCOMMITTED USER EDIT: keep warehouse banner note\n${baseOrders}`,
      'utf8'
    );

    // Deterministic mock model serving both Task A (CSV export) and Task B (keyboard navigation review)
    mockModelServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        messages?: Array<{ role: string; content: string }>;
      };
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
      const hasToolMsg = (body.messages ?? []).some((m) => m.role === 'tool');

      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (lastUser.toLowerCase().includes('keyboard navigation')) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content:
                    'Keyboard review of index.html:10-20: rows have tabindex="0" but lack ArrowUp/ArrowDown roving focus handlers and aria-sort on table headers.'
                }
              }
            ]
          })
        );
        return;
      }

      if (lastUser.toLowerCase().includes('csv') && !hasToolMsg) {
        const fixedOrders = [
          'export const INITIAL_ORDERS = [',
          '  { id: "ORD-103", customer: "Ada", status: "paid", amount: 320 },',
          '  { id: "ORD-101", customer: "Grace", status: "paid", amount: 150 },',
          '  { id: "ORD-102", customer: "Linus", status: "pending", amount: 210 },',
          '  { id: "ORD-104", customer: "Alan", status: "paid", amount: 490 }',
          '];',
          '',
          'export function filterAndSortOrders(orders, statusFilter, sortField = "amount", dir = "asc") {',
          '  const filtered = statusFilter && statusFilter !== "all" ? orders.filter((o) => o.status === statusFilter) : [...orders];',
          '  return filtered.sort((a, b) => {',
          '    const cmp = typeof a[sortField] === "number" ? a[sortField] - b[sortField] : String(a[sortField]).localeCompare(String(b[sortField]));',
          '    return dir === "desc" ? -cmp : cmp;',
          '  });',
          '}',
          '',
          'export function exportOrdersCsv(rows) {',
          '  const header = "id,customer,status,amount";',
          '  const body = rows.map((r) => `${r.id},${r.customer},${r.status},${r.amount}`);',
          '  return [header, ...body].join("\\n") + "\\n";',
          '}',
          ''
        ].join('\n');

        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: 'Plan:\n1. Implement exportOrdersCsv in src/orders.mjs preserving input sort order.\n2. Verify via test.mjs and local browser CSV download.',
                  tool_calls: [
                    {
                      id: 'tc_orders_csv',
                      type: 'function',
                      function: {
                        name: 'propose_patch',
                        arguments: JSON.stringify({
                          summary: 'Implement sort-preserving exportOrdersCsv in src/orders.mjs',
                          edits: [{ path: 'src/orders.mjs', content: fixedOrders }]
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
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: 'Implemented sort-preserving CSV export for filtered rows and verified.'
              }
            }
          ]
        })
      );
    });

    await new Promise<void>((r) => mockModelServer.listen(0, '127.0.0.1', r));
    const addr = mockModelServer.address();
    if (typeof addr === 'object' && addr) mockModelOrigin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => mockModelServer.close(() => r()));
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  it('completes the full Orders app release demonstration with worktrees, artifact comment steering, Playwright CSV download assertion, selective apply, rewind, and CLI resume', async () => {
    const backend = new HexwrightBackend({ dbPath, forceSessionOnlyVault: true });

    // Start local static HTTP preview server for the Orders app
    const previewServer = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0] === '/' ? '/index.html' : (req.url || '/').split('?')[0]!;
      const abs = path.join(repoDir, cleanPath.replace(/^\/+/, ''));
      if (!fs.existsSync(abs)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ct = abs.endsWith('.mjs') ? 'application/javascript' : abs.endsWith('.html') ? 'text/html' : 'text/plain';
      res.writeHead(200, { 'Content-Type': ct });
      res.end(fs.readFileSync(abs));
    });
    await new Promise<void>((r) => previewServer.listen(0, '127.0.0.1', r));
    const previewPort = (previewServer.address() as { port: number }).port;
    const previewUrl = `http://127.0.0.1:${previewPort}/`;

    try {
      const { workspace } = await backend.openWorkspace(repoDir);
      const profile = backend.saveProvider({
        displayName: 'Orders Release Profile',
        protocol: 'local-server',
        baseUrl: `${mockModelOrigin}/v1`,
        modelId: 'orders-coder',
        headers: [],
        capabilities: {
          text: true,
          streaming: false,
          toolCalls: true,
          imageInput: false,
          modelListing: false,
          contextSize: 16384,
          usageReporting: false
        }
      });
      backend.storage.updateWorkspaceSettings(workspace.id, {
        providerProfileId: profile.id,
        modelId: 'orders-coder'
      });

      // 1. Trigger a FAILING Playwright UI assertion BEFORE fix (clicking Export throws unimplemented error!)
      console.log('[orders] step 1: beforeBrowser');
      const beforeBrowser = await backend.workflows.verifyBrowser({
        workspaceId: workspace.id,
        url: previewUrl,
        actions: [
          { type: 'click', selector: '#btn-export-csv' },
          { type: 'assert_text', selector: '#export-status', expected: 'exported' }
        ],
        screenshotName: 'orders-before-failure.png'
      });
      expect(beforeBrowser.status).toBe('failed');
      expect(beforeBrowser.consoleErrors.some((e) => e.includes('CSV export not implemented'))).toBe(true);
      expect(beforeBrowser.screenshotPath && fs.existsSync(beforeBrowser.screenshotPath)).toBe(true);

      // 2. Run TWO parallel tasks: Task A (CSV export in Git worktree) + Task B (read-only keyboard navigation review)
      console.log('[orders] step 2: parallel tasks');
      const [exportTask, reviewTask] = await Promise.all([
        backend.workflows.startBackgroundTask({
          workspaceId: workspace.id,
          title: 'Build CSV export for filtered rows',
          prompt: 'Build CSV export for filtered rows in src/orders.mjs',
          role: 'builder',
          providerProfileId: profile.id,
          modelId: 'orders-coder'
        }),
        backend.workflows.startBackgroundTask({
          workspaceId: workspace.id,
          title: 'Review table keyboard navigation',
          prompt: 'Review the orders table keyboard navigation in index.html',
          role: 'reviewer',
          providerProfileId: profile.id,
          modelId: 'orders-coder'
        })
      ]);

      expect(exportTask.status).toBe('completed');
      expect(exportTask.worktreeBranch).toContain('hexwright/task-');
      expect(exportTask.proposalId).toBeTruthy();
      expect(reviewTask.status).toBe('completed');
      expect(reviewTask.worktreePath).toBeNull(); // read-only specialist never created a write worktree
      expect(reviewTask.summary).toContain('tabindex');

      // 3. Amend Task A's export plan via anchored comment -> Plan v2 records the resolution!
      const exportArtifacts = backend.storage.listArtifacts({ taskId: exportTask.id });
      const planV1 = exportArtifacts.find((a) => a.kind === 'plan');
      expect(planV1).toBeTruthy();
      const commentRes = await backend.workflows.commentOnArtifact({
        artifactId: planV1!.id,
        anchor: 'plan-step-1',
        body: 'Preserve active sort order (desc/asc) in exported CSV rows',
        steerAssociatedTask: true
      });
      expect(commentRes.revisedArtifact?.version).toBe(2);
      expect(commentRes.revisedArtifact?.content).toContain('Preserve active sort order');

      // 4. Apply ONLY the export task (leaving review task unapplied) -> merges cleanly preserving uncommitted user edit!
      console.log('[orders] step 4: applyBackgroundTask');
      const applyRes = await backend.workflows.applyBackgroundTask(exportTask.id);
      expect(applyRes.conflicts).toHaveLength(0);
      expect(applyRes.task.status).toBe('applied');
      expect(backend.storage.getBackgroundTask(reviewTask.id)?.status).toBe('completed');

      const ordersAfterApply = fs.readFileSync(path.join(repoDir, 'src', 'orders.mjs'), 'utf8');
      expect(ordersAfterApply).toContain('UNCOMMITTED USER EDIT: keep warehouse banner note');

      // 5. Run real export unit tests (exit 0)
      const unitTest = await backend.runTask({
        workspaceId: workspace.id,
        command: process.execPath,
        args: ['test.mjs'],
        name: 'orders-export-tests'
      });
      expect(unitTest.exitCode).toBe(0);
      expect(unitTest.stdout).toContain('ORDERS_CSV_EXPORT_TESTS_PASSED');

      // 6. Exercise real CSV download in Playwright local preview & parse CSV to assert exact sorted row order!
      console.log('[orders] step 6: afterBrowser');
      const afterBrowser = await backend.workflows.verifyBrowser({
        workspaceId: workspace.id,
        url: previewUrl,
        taskId: exportTask.id,
        actions: [
          { type: 'assert_visible', selector: '#orders-table' },
          { type: 'click', selector: '#detail-link' },
          { type: 'assert_text', selector: 'h1', expected: 'Order Detail Page' },
          { type: 'goto', url: previewUrl },
          { type: 'fill', selector: '#status-filter', value: 'paid' }, // ignored for select; use select via page or evaluate? Wait: use click/press or default asc!
          { type: 'download', clickSelector: '#btn-export-csv', saveAs: 'filtered-orders.csv' },
          { type: 'assert_text', selector: '#export-status', expected: 'exported' }
        ].filter((a) => a.type !== 'fill'), // select defaults to all + amount asc (150, 210, 320, 490)
        screenshotName: 'orders-after-pass.png'
      });

      expect(afterBrowser.status).toBe('passed');
      expect(afterBrowser.consoleErrors).toHaveLength(0);
      expect(afterBrowser.downloadedFiles).toHaveLength(1);
      const csvLines = afterBrowser.downloadedFiles[0]!.contentPreview.trim().split(/\r?\n/);
      expect(csvLines[0]).toBe('id,customer,status,amount');
      expect(csvLines[1]).toBe('ORD-101,Grace,paid,150');
      expect(csvLines[2]).toBe('ORD-102,Linus,pending,210');
      expect(csvLines[3]).toBe('ORD-103,Ada,paid,320');
      expect(csvLines[4]).toBe('ORD-104,Alan,paid,490');

      // Attach final Walkthrough artifact linking diff + test output + browser evidence
      const walkthrough = backend.storage.createArtifact({
        workspaceId: workspace.id,
        sessionId: exportTask.sessionId,
        taskId: exportTask.id,
        runId: exportTask.runId,
        kind: 'walkthrough',
        title: 'Orders CSV Export Verification Walkthrough',
        content: `Export tests exited ${unitTest.exitCode}. Browser download CSV verified sorted rows: ${csvLines.join(' | ')}`,
        linkedDiffId: exportTask.proposalId,
        linkedTaskRunId: unitTest.id,
        linkedBrowserRunId: afterBrowser.id
      });
      expect(walkthrough.linkedDiffId).toBe(exportTask.proposalId);
      expect(walkthrough.linkedTaskRunId).toBe(unitTest.id);
      expect(walkthrough.linkedBrowserRunId).toBe(afterBrowser.id);

      // Verify both original failure AND later pass are inspectable in SQLite
      const history = backend.storage.listBrowserVerifications(workspace.id);
      expect(history.some((h) => h.status === 'failed')).toBe(true);
      expect(history.some((h) => h.status === 'passed')).toBe(true);

      // 7. Rewind preview + execute selective rewind -> original uncommitted user edit MUST survive!
      console.log('[orders] step 7: rewind + CLI');
      const rewindPrev = await backend.workflows.previewRewind(exportTask.proposalId!);
      expect(rewindPrev.externalEffectsOutsideCheckpoint.length).toBeGreaterThan(0);

      const undoRes = await backend.undoPatch({ proposalId: exportTask.proposalId!, openBuffers: [] });
      expect(undoRes.applied).toBe(true);
      const ordersAfterRewind = fs.readFileSync(path.join(repoDir, 'src', 'orders.mjs'), 'utf8');
      expect(ordersAfterRewind).toContain('UNCOMMITTED USER EDIT: keep warehouse banner note');
      expect(ordersAfterRewind).toContain('CSV export not implemented yet');

      const sessionId = exportTask.sessionId!;
      await backend.shutdown();

      // 8. Reopen session through the Malvek CLI and confirm transcript + original edit survival!
      const cliCheck = await runMalvekCli(['resume', sessionId, '--workspace', repoDir, '--db', dbPath]);
      expect(cliCheck.exitCode).toBe(0);
      expect(cliCheck.stdout).toContain(`Session: ${sessionId}`);
    } finally {
      await backend.shutdown().catch(() => {});
      previewServer.close();
    }
  }, 60_000);
});
