import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, Browser } from 'playwright-core';
import { BrowserAction, BrowserVerificationRecord, HexwrightError } from '@hexwright/contracts';

function findLocalChromiumExecutable(): string | undefined {
  if (process.env.HEXWRIGHT_BROWSER_PATH && fsSync.existsSync(process.env.HEXWRIGHT_BROWSER_PATH)) {
    return process.env.HEXWRIGHT_BROWSER_PATH;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
          ]
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];

  return candidates.find((p) => fsSync.existsSync(p));
}

export class BrowserVerificationRunner {
  private readonly activeBrowsers = new Map<string, Browser>();

  async runVerification(params: {
    workspaceId: string;
    evidenceDir: string;
    url: string;
    actions: BrowserAction[];
    runId?: string | null;
    taskId?: string | null;
    revision?: string | null;
    screenshotName?: string;
    signal?: AbortSignal;
  }): Promise<BrowserVerificationRecord> {
    const id = `bver_${crypto.randomUUID()}`;
    const startMs = Date.now();
    const executablePath = findLocalChromiumExecutable();
    if (!executablePath) {
      throw new HexwrightError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'No local Chromium/Edge/Chrome browser binary found for Playwright browser verification. Set HEXWRIGHT_BROWSER_PATH.'
      );
    }

    await fs.mkdir(params.evidenceDir, { recursive: true });
    const profileDir = path.join(os.tmpdir(), 'hexwright-browser-profiles', params.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    await fs.mkdir(profileDir, { recursive: true });
    const storageStatePath = path.join(profileDir, 'storage-state.json');

    const consoleErrors: string[] = [];
    const assertions: BrowserVerificationRecord['assertions'] = [];
    const downloadedFiles: BrowserVerificationRecord['downloadedFiles'] = [];
    let screenshotPath: string | null = null;
    let status: BrowserVerificationRecord['status'] = 'passed';

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking']
    });
    this.activeBrowsers.set(id, browser);

    const context = await browser.newContext({
      acceptDownloads: true,
      viewport: { width: 1280, height: 800 },
      storageState: fsSync.existsSync(storageStatePath) ? storageStatePath : undefined
    });

    const onAbort = () => {
      void browser.close().catch(() => {});
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const page = await context.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        consoleErrors.push(err.message);
      });

      await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });

      for (const action of params.actions) {
        if (params.signal?.aborted) {
          status = 'cancelled';
          break;
        }
        if (action.type === 'goto') {
          await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        } else if (action.type === 'click') {
          await page.click(action.selector, { timeout: 10_000 });
        } else if (action.type === 'fill') {
          await page.fill(action.selector, action.value, { timeout: 10_000 });
        } else if (action.type === 'select') {
          await page.selectOption(action.selector, action.value, { timeout: 10_000 });
        } else if (action.type === 'press') {
          await page.press(action.selector, action.key, { timeout: 10_000 });
        } else if (action.type === 'wait_for') {
          await page.waitForSelector(action.selector, { timeout: 10_000 });
        } else if (action.type === 'assert_visible') {
          const visible = await page.isVisible(action.selector);
          assertions.push({
            description: `Visible: ${action.selector}`,
            passed: visible,
            detail: visible ? 'Element is visible' : 'Element not visible'
          });
          if (!visible) status = 'failed';
        } else if (action.type === 'assert_text') {
          const actual = (await page.textContent(action.selector).catch(() => null)) ?? '';
          const passed = actual.includes(action.expected);
          assertions.push({
            description: `Text of ${action.selector} contains "${action.expected}"`,
            passed,
            detail: passed ? 'Matched' : `Actual text: "${actual.slice(0, 160)}"`
          });
          if (!passed) status = 'failed';
        } else if (action.type === 'download') {
          const [download] = await Promise.all([
            page.waitForEvent('download', { timeout: 15_000 }),
            page.click(action.clickSelector, { timeout: 10_000 })
          ]);
          const filename = action.saveAs || download.suggestedFilename() || `download-${Date.now()}.dat`;
          const savedPath = path.join(params.evidenceDir, filename);
          await download.saveAs(savedPath);
          const content = await fs.readFile(savedPath, 'utf8').catch(() => '');
          downloadedFiles.push({
            filename,
            savedPath,
            contentPreview: content.slice(0, 4000)
          });
        }
      }

      const shotFile = params.screenshotName || `${id}.png`;
      screenshotPath = path.join(params.evidenceDir, shotFile);
      await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {
        screenshotPath = null;
      });
      await context.storageState({ path: storageStatePath }).catch(() => {});
    } catch (err) {
      if (params.signal?.aborted) {
        status = 'cancelled';
      } else {
        status = 'failed';
        assertions.push({
          description: 'Browser action execution',
          passed: false,
          detail: err instanceof Error ? err.message : String(err)
        });
      }
    } finally {
      params.signal?.removeEventListener('abort', onAbort);
      this.activeBrowsers.delete(id);
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    }

    return {
      id,
      workspaceId: params.workspaceId,
      runId: params.runId ?? null,
      taskId: params.taskId ?? null,
      revision: params.revision ?? null,
      url: params.url,
      status,
      assertions,
      consoleErrors,
      screenshotPath,
      downloadedFiles,
      durationMs: Date.now() - startMs,
      createdAt: new Date().toISOString()
    };
  }

  async stopAll(): Promise<void> {
    for (const [id, browser] of [...this.activeBrowsers.entries()]) {
      this.activeBrowsers.delete(id);
      await browser.close().catch(() => {});
    }
  }
}
