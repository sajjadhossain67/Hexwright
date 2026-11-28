import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HexwrightError, IPC_CHANNELS, IpcSchemas, WorkbenchEvent } from '@hexwright/contracts';
import { HexwrightBackend } from '@hexwright/core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure clean OS userData path (%APPDATA%\Hexwright instead of @hexwright/desktop)
app.setName('Hexwright');

let mainWindow: BrowserWindow | null = null;
let backend: HexwrightBackend | null = null;

function resolveDataDir(): string {
  return process.env.HEXWRIGHT_DATA_DIR || app.getPath('userData');
}

function resolveDbPath(): string {
  if (process.env.HEXWRIGHT_DB_PATH) {
    return path.resolve(process.env.HEXWRIGHT_DB_PATH);
  }
  return path.join(resolveDataDir(), 'hexwright.db');
}

function appendStartupLog(message: string): void {
  try {
    const dir = resolveDataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'startup.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // ignore logging failure
  }
}

process.on('uncaughtException', (err) => {
  const detail = err instanceof Error ? err.stack || err.message : String(err);
  appendStartupLog(`UNCAUGHT_EXCEPTION: ${detail}`);
  if (app.isReady()) {
    dialog.showErrorBox('Hexwright Startup Error', detail);
  }
});

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
  appendStartupLog(`UNHANDLED_REJECTION: ${detail}`);
});

// Single-instance guard for interactive desktop launches (skipped when isolated HEXWRIGHT_DATA_DIR is passed by tests)
if (!process.env.HEXWRIGHT_DATA_DIR) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }
}

function getTitleBarOverlay(theme: 'glass-dark' | 'glass-light') {
  if (theme === 'glass-light') {
    return {
      color: '#eef2f8',
      symbolColor: '#141926',
      height: 44
    };
  }
  return {
    color: '#141821',
    symbolColor: '#eef2f9',
    height: 44
  };
}

function createWindow(): BrowserWindow {
  const prefs = backend!.getPreferences();
  const isWin = process.platform === 'win32';

  const iconPath = path.join(__dirname, 'icon.png');
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    backgroundColor: prefs.theme === 'glass-light' ? '#eef1f6' : '#0e1014',
    title: prefs.branding.ideName,
    titleBarStyle: isWin ? 'hidden' : 'hiddenInset',
    ...(isWin ? { titleBarOverlay: getTitleBarOverlay(prefs.theme) } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  });

  const revealWindow = () => {
    if (win.isDestroyed()) return;
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  };

  win.once('ready-to-show', () => {
    appendStartupLog('Window ready-to-show fired.');
    revealWindow();
  });

  // Fallback reveal timer so a delayed GPU/DWM first-paint can never leave the window hidden
  const fallbackReveal = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) {
      appendStartupLog('Fallback reveal timer triggered.');
      revealWindow();
    }
  }, 1500);
  win.once('closed', () => clearTimeout(fallbackReveal));

  win.webContents.on('did-fail-load', (_ev, code, desc, url) => {
    appendStartupLog(`RENDERER_LOAD_FAILED (${code}): ${desc} (${url})`);
    revealWindow();
  });

  win.webContents.on('render-process-gone', (_ev, details) => {
    appendStartupLog(`RENDER_PROCESS_GONE: ${details.reason} (exitCode=${details.exitCode})`);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.HEXWRIGHT_RENDERER_URL;
  if (devUrl) {
    appendStartupLog(`Loading dev URL: ${devUrl}`);
    void win.loadURL(devUrl);
  } else {
    const rendererIndex = path.join(__dirname, 'renderer', 'index.html');
    appendStartupLog(`Loading bundled renderer: ${rendererIndex}`);
    void win.loadFile(rendererIndex);
  }

  return win;
}

function formatIpcError(err: unknown): { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } } {
  if (err instanceof HexwrightError) {
    return { ok: false, error: { code: err.code, message: err.message, details: err.details } };
  }
  if (err && typeof err === 'object' && 'issues' in err) {
    return { ok: false, error: { code: 'VALIDATION_ERROR', message: `Invalid IPC payload: ${String(err)}` } };
  }
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: err instanceof Error ? err.message : String(err)
    }
  };
}

function registerIpcHandler<TReq, TRes>(
  channel: string,
  schema: { parse: (input: unknown) => TReq } | null,
  handler: (payload: TReq) => Promise<TRes> | TRes
): void {
  ipcMain.handle(channel, async (_event, rawPayload: unknown) => {
    try {
      const parsed = schema ? schema.parse(rawPayload) : (undefined as TReq);
      const data = await handler(parsed);
      return { ok: true, data };
    } catch (err) {
      return formatIpcError(err);
    }
  });
}

function registerAllHandlers(b: HexwrightBackend): void {
  registerIpcHandler(IPC_CHANNELS.APP_GET_PREFERENCES, null, () => ({
    preferences: b.getPreferences(),
    vaultBackend: b.storage.vault.getBackendKind(),
    isolationInfo: b.taskRunner.describeIsolationStatus(),
    platform: process.platform,
    appVersion: app.getVersion()
  }));

  registerIpcHandler(IPC_CHANNELS.APP_UPDATE_PREFERENCES, IpcSchemas[IPC_CHANNELS.APP_UPDATE_PREFERENCES], (patch) => {
    const updated = b.updatePreferences(patch);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(updated.branding.ideName);
      if (process.platform === 'win32') {
        mainWindow.setTitleBarOverlay(getTitleBarOverlay(updated.theme));
      }
      mainWindow.setBackgroundColor(updated.theme === 'glass-light' ? '#eef1f6' : '#0e1014');
    }
    return updated;
  });

  registerIpcHandler(IPC_CHANNELS.APP_GET_RECOVERY_STATE, null, () => b.startupRecovery);

  registerIpcHandler(IPC_CHANNELS.APP_EXPORT_SETTINGS, null, () => b.storage.exportSettingsWithoutSecrets());

  registerIpcHandler(IPC_CHANNELS.APP_SELECT_FOLDER, null, async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Open Repository Folder',
      properties: ['openDirectory']
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  registerIpcHandler(IPC_CHANNELS.APP_SELECT_FILE, null, async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select File',
      properties: ['openFile']
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  // Workspaces
  registerIpcHandler(IPC_CHANNELS.WORKSPACE_OPEN, IpcSchemas[IPC_CHANNELS.WORKSPACE_OPEN], ({ rootPath }) =>
    b.openWorkspace(rootPath)
  );
  registerIpcHandler(IPC_CHANNELS.WORKSPACE_LIST, null, () => b.storage.listWorkspaces());
  registerIpcHandler(
    IPC_CHANNELS.WORKSPACE_UPDATE_SETTINGS,
    IpcSchemas[IPC_CHANNELS.WORKSPACE_UPDATE_SETTINGS],
    ({ workspaceId, ...patch }) => b.storage.updateWorkspaceSettings(workspaceId, patch)
  );
  registerIpcHandler(
    IPC_CHANNELS.WORKSPACE_DELETE_HISTORY,
    IpcSchemas[IPC_CHANNELS.WORKSPACE_DELETE_HISTORY],
    ({ workspaceId }) => {
      b.storage.deleteWorkspaceHistory(workspaceId);
      return { deleted: true };
    }
  );

  // Filesystem
  registerIpcHandler(IPC_CHANNELS.FS_LIST_TREE, IpcSchemas[IPC_CHANNELS.FS_LIST_TREE], ({ workspaceId }) => {
    const ws = b.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return b.fs.listTree(ws.rootPath, ws.excludedPaths);
  });

  registerIpcHandler(IPC_CHANNELS.FS_READ_FILE, IpcSchemas[IPC_CHANNELS.FS_READ_FILE], ({ workspaceId, relativePath }) => {
    const ws = b.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return b.fs.readFile(ws.rootPath, relativePath);
  });

  registerIpcHandler(
    IPC_CHANNELS.FS_WRITE_FILE,
    IpcSchemas[IPC_CHANNELS.FS_WRITE_FILE],
    ({ workspaceId, relativePath, content, expectedDiskHash, force }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.fs.writeFile(ws.rootPath, relativePath, content, { expectedDiskHash, force });
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.FS_CREATE_FILE,
    IpcSchemas[IPC_CHANNELS.FS_CREATE_FILE],
    ({ workspaceId, relativePath, isDirectory, content }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.fs.createEntry(ws.rootPath, relativePath, isDirectory, content);
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.FS_RENAME_PATH,
    IpcSchemas[IPC_CHANNELS.FS_RENAME_PATH],
    ({ workspaceId, oldRelativePath, newRelativePath }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.fs.renameEntry(ws.rootPath, oldRelativePath, newRelativePath);
    }
  );

  registerIpcHandler(IPC_CHANNELS.FS_DELETE_PATH, IpcSchemas[IPC_CHANNELS.FS_DELETE_PATH], ({ workspaceId, relativePath }) => {
    const ws = b.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return b.fs.deleteEntry(ws.rootPath, relativePath);
  });

  registerIpcHandler(
    IPC_CHANNELS.FS_SEARCH,
    IpcSchemas[IPC_CHANNELS.FS_SEARCH],
    ({ workspaceId, query, caseSensitive, regex, maxResults }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.fs.searchProject(ws.rootPath, query, { caseSensitive, regex, maxResults, excludedPaths: ws.excludedPaths });
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.FS_REPLACE,
    IpcSchemas[IPC_CHANNELS.FS_REPLACE],
    ({ workspaceId, query, replacement, caseSensitive, regex, includePaths }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.fs.replaceInProject(ws.rootPath, query, replacement, {
        caseSensitive,
        regex,
        includePaths,
        excludedPaths: ws.excludedPaths
      });
    }
  );

  // Language Service
  registerIpcHandler(
    IPC_CHANNELS.LANG_DIAGNOSTICS,
    IpcSchemas[IPC_CHANNELS.LANG_DIAGNOSTICS],
    ({ workspaceId, relativePath, content }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.tsLang.getDiagnostics(ws.rootPath, relativePath, content);
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.LANG_DEFINITION,
    IpcSchemas[IPC_CHANNELS.LANG_DEFINITION],
    ({ workspaceId, relativePath, line, column, content }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.tsLang.getDefinition(ws.rootPath, relativePath, line, column, content);
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.LANG_HOVER,
    IpcSchemas[IPC_CHANNELS.LANG_HOVER],
    ({ workspaceId, relativePath, line, column, content }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.tsLang.getHover(ws.rootPath, relativePath, line, column, content);
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.LANG_SYMBOLS,
    IpcSchemas[IPC_CHANNELS.LANG_SYMBOLS],
    ({ workspaceId, relativePath, content }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.tsLang.getDocumentSymbols(ws.rootPath, relativePath, content);
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.LANG_REFERENCES,
    IpcSchemas[IPC_CHANNELS.LANG_REFERENCES],
    ({ workspaceId, relativePath, line, column, content }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return b.tsLang.getReferences(ws.rootPath, relativePath, line, column, content);
    }
  );

  registerIpcHandler(
    IPC_CHANNELS.LANG_FORMAT,
    IpcSchemas[IPC_CHANNELS.LANG_FORMAT],
    ({ workspaceId, relativePath, content, tabSize }) => {
      const ws = b.storage.getWorkspace(workspaceId);
      if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
      return { formatted: b.tsLang.formatDocument(ws.rootPath, relativePath, content, tabSize) };
    }
  );

  // Git
  registerIpcHandler(IPC_CHANNELS.GIT_STATUS, IpcSchemas[IPC_CHANNELS.GIT_STATUS], ({ workspaceId }) =>
    b.gitStatus(workspaceId)
  );
  registerIpcHandler(IPC_CHANNELS.GIT_DIFF, IpcSchemas[IPC_CHANNELS.GIT_DIFF], ({ workspaceId, relativePath, staged }) =>
    b.gitDiff(workspaceId, relativePath, staged)
  );
  registerIpcHandler(IPC_CHANNELS.GIT_STAGE, IpcSchemas[IPC_CHANNELS.GIT_STAGE], ({ workspaceId, paths }) =>
    b.gitStage(workspaceId, paths)
  );
  registerIpcHandler(IPC_CHANNELS.GIT_UNSTAGE, IpcSchemas[IPC_CHANNELS.GIT_UNSTAGE], ({ workspaceId, paths }) =>
    b.gitUnstage(workspaceId, paths)
  );
  registerIpcHandler(IPC_CHANNELS.GIT_COMMIT, IpcSchemas[IPC_CHANNELS.GIT_COMMIT], ({ workspaceId, message }) =>
    b.gitCommit(workspaceId, message)
  );
  registerIpcHandler(IPC_CHANNELS.GIT_BRANCHES, IpcSchemas[IPC_CHANNELS.GIT_BRANCHES], ({ workspaceId }) => {
    const ws = b.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return b.git.listBranches(ws.rootPath);
  });
  registerIpcHandler(IPC_CHANNELS.GIT_CHECKOUT, IpcSchemas[IPC_CHANNELS.GIT_CHECKOUT], ({ workspaceId, branch, create }) => {
    const ws = b.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return b.git.checkoutBranch(ws.rootPath, branch, create);
  });
  registerIpcHandler(IPC_CHANNELS.GIT_LOG, IpcSchemas[IPC_CHANNELS.GIT_LOG], ({ workspaceId, limit }) => {
    const ws = b.storage.getWorkspace(workspaceId);
    if (!ws) throw new HexwrightError('VALIDATION_ERROR', `Workspace not found: ${workspaceId}`);
    return b.git.getLog(ws.rootPath, limit);
  });

  // Terminal
  registerIpcHandler(IPC_CHANNELS.TERM_CREATE, IpcSchemas[IPC_CHANNELS.TERM_CREATE], ({ workspaceId, cols, rows }) =>
    b.createTerminal(workspaceId, cols, rows)
  );
  registerIpcHandler(IPC_CHANNELS.TERM_WRITE, IpcSchemas[IPC_CHANNELS.TERM_WRITE], ({ terminalId, data }) => {
    b.terminal.write(terminalId, data);
    return { ok: true };
  });
  registerIpcHandler(IPC_CHANNELS.TERM_RESIZE, IpcSchemas[IPC_CHANNELS.TERM_RESIZE], ({ terminalId, cols, rows }) => {
    b.terminal.resize(terminalId, cols, rows);
    return { ok: true };
  });
  registerIpcHandler(IPC_CHANNELS.TERM_KILL, IpcSchemas[IPC_CHANNELS.TERM_KILL], ({ terminalId }) => {
    b.terminal.kill(terminalId);
    return { ok: true };
  });

  // Providers & Local Runtime
  registerIpcHandler(IPC_CHANNELS.PROVIDER_LIST, null, () => ({
    profiles: b.listProviders(),
    protocols: b.providers.listProtocols()
  }));
  registerIpcHandler(IPC_CHANNELS.PROVIDER_SAVE, IpcSchemas[IPC_CHANNELS.PROVIDER_SAVE], (input) =>
    b.saveProvider(input)
  );
  registerIpcHandler(IPC_CHANNELS.PROVIDER_DELETE, IpcSchemas[IPC_CHANNELS.PROVIDER_DELETE], ({ profileId }) => {
    b.deleteProvider(profileId);
    return { deleted: true };
  });
  registerIpcHandler(IPC_CHANNELS.PROVIDER_TEST, IpcSchemas[IPC_CHANNELS.PROVIDER_TEST], ({ profileId, modelId }) =>
    b.testProviderConnection(profileId, modelId)
  );
  registerIpcHandler(IPC_CHANNELS.PROVIDER_LIST_MODELS, IpcSchemas[IPC_CHANNELS.PROVIDER_LIST_MODELS], ({ profileId }) =>
    b.listProviderModels(profileId)
  );
  registerIpcHandler(IPC_CHANNELS.LOCAL_RUNTIME_STATUS, null, () => b.localInference.getStatus());
  registerIpcHandler(IPC_CHANNELS.LOCAL_RUNTIME_START, IpcSchemas[IPC_CHANNELS.LOCAL_RUNTIME_START], ({ profileId }) =>
    b.startLocalRuntime(profileId)
  );
  registerIpcHandler(IPC_CHANNELS.LOCAL_RUNTIME_STOP, null, () => b.localInference.stop());
  registerIpcHandler(IPC_CHANNELS.LOCAL_RUNTIME_DETECT, null, () => b.localInference.detectInstalledAssets());

  // Malvek Agent & Sessions
  registerIpcHandler(IPC_CHANNELS.AGENT_PREVIEW_CONTEXT, IpcSchemas[IPC_CHANNELS.AGENT_PREVIEW_CONTEXT], (req) =>
    b.previewContext(req)
  );
  registerIpcHandler(IPC_CHANNELS.AGENT_START_RUN, IpcSchemas[IPC_CHANNELS.AGENT_START_RUN], (req) => b.startRun(req));
  registerIpcHandler(IPC_CHANNELS.AGENT_STOP_RUN, IpcSchemas[IPC_CHANNELS.AGENT_STOP_RUN], ({ runId }) => ({
    stopped: b.stopRun(runId)
  }));
  registerIpcHandler(IPC_CHANNELS.AGENT_LIST_SESSIONS, IpcSchemas[IPC_CHANNELS.AGENT_LIST_SESSIONS], ({ workspaceId }) =>
    b.storage.listSessions(workspaceId)
  );
  registerIpcHandler(IPC_CHANNELS.AGENT_GET_SESSION, IpcSchemas[IPC_CHANNELS.AGENT_GET_SESSION], ({ sessionId }) => {
    const session = b.storage.getSession(sessionId);
    if (!session) throw new HexwrightError('VALIDATION_ERROR', `Session not found: ${sessionId}`);
    const runs = b.storage.listRunsForSession(sessionId);
    const toolCallsByRun: Record<string, ReturnType<typeof b.storage.listToolCallsForRun>> = {};
    for (const r of runs) {
      toolCallsByRun[r.id] = b.storage.listToolCallsForRun(r.id);
    }
    return {
      session,
      messages: b.storage.listMessages(sessionId),
      runs,
      toolCallsByRun,
      proposals: b.storage.listPatchProposalsForSession(sessionId)
    };
  });
  registerIpcHandler(IPC_CHANNELS.AGENT_DELETE_SESSION, IpcSchemas[IPC_CHANNELS.AGENT_DELETE_SESSION], ({ sessionId }) => {
    b.storage.deleteSession(sessionId);
    return { deleted: true };
  });
  registerIpcHandler(IPC_CHANNELS.AGENT_EXPORT_SESSION, IpcSchemas[IPC_CHANNELS.AGENT_EXPORT_SESSION], ({ sessionId }) =>
    b.storage.exportSessionBundle(sessionId)
  );

  // Patches & Tasks
  registerIpcHandler(IPC_CHANNELS.PATCH_APPLY, IpcSchemas[IPC_CHANNELS.PATCH_APPLY], (req) => b.applyPatch(req));
  registerIpcHandler(IPC_CHANNELS.PATCH_REJECT, IpcSchemas[IPC_CHANNELS.PATCH_REJECT], ({ proposalId }) =>
    b.rejectPatch(proposalId)
  );
  registerIpcHandler(IPC_CHANNELS.PATCH_UNDO, IpcSchemas[IPC_CHANNELS.PATCH_UNDO], (req) => b.undoPatch(req));
  registerIpcHandler(IPC_CHANNELS.PATCH_APPLY_RESOLVED, IpcSchemas[IPC_CHANNELS.PATCH_APPLY_RESOLVED], (req) =>
    b.applyResolvedPatch(req)
  );
  registerIpcHandler(IPC_CHANNELS.TASK_RUN, IpcSchemas[IPC_CHANNELS.TASK_RUN], (req) => b.runTask(req));
  registerIpcHandler(IPC_CHANNELS.TASK_STOP, IpcSchemas[IPC_CHANNELS.TASK_STOP], ({ taskId }) => ({
    stopped: b.taskRunner.stopTask(taskId)
  }));
  registerIpcHandler(IPC_CHANNELS.TASK_LIST, IpcSchemas[IPC_CHANNELS.TASK_LIST], ({ workspaceId }) =>
    b.storage.listTaskRuns(workspaceId)
  );

  // Workflows: Worktree Inbox, Artifacts, Scheduler, Customization, MCP, Browser, Inline Completion, Fork/Rewind
  registerIpcHandler(IPC_CHANNELS.INBOX_LIST_TASKS, IpcSchemas[IPC_CHANNELS.INBOX_LIST_TASKS], (req) =>
    b.storage.listBackgroundTasks(req?.workspaceId)
  );
  registerIpcHandler(IPC_CHANNELS.INBOX_START_TASK, IpcSchemas[IPC_CHANNELS.INBOX_START_TASK], (req) =>
    b.workflows.startBackgroundTask({ ...req, runInBackground: true })
  );
  registerIpcHandler(IPC_CHANNELS.INBOX_STEER_TASK, IpcSchemas[IPC_CHANNELS.INBOX_STEER_TASK], (req) =>
    b.workflows.steerBackgroundTask(req.taskId, req.content, req.kind, req.anchor)
  );
  registerIpcHandler(IPC_CHANNELS.INBOX_APPLY_TASK, IpcSchemas[IPC_CHANNELS.INBOX_APPLY_TASK], ({ taskId }) =>
    b.workflows.applyBackgroundTask(taskId)
  );
  registerIpcHandler(IPC_CHANNELS.INBOX_DISCARD_TASK, IpcSchemas[IPC_CHANNELS.INBOX_DISCARD_TASK], ({ taskId }) =>
    b.workflows.discardBackgroundTask(taskId)
  );
  registerIpcHandler(IPC_CHANNELS.INBOX_STOP_TASK, IpcSchemas[IPC_CHANNELS.INBOX_STOP_TASK], ({ taskId }) => ({
    stopped: b.workflows.stopBackgroundTask(taskId)
  }));
  registerIpcHandler(IPC_CHANNELS.ARTIFACT_LIST, IpcSchemas[IPC_CHANNELS.ARTIFACT_LIST], (req) =>
    b.storage.listArtifacts(req)
  );
  registerIpcHandler(IPC_CHANNELS.ARTIFACT_CREATE, IpcSchemas[IPC_CHANNELS.ARTIFACT_CREATE], (req) =>
    b.storage.createArtifact({
      workspaceId: req.workspaceId,
      sessionId: req.sessionId ?? null,
      taskId: req.taskId ?? null,
      runId: req.runId ?? null,
      kind: req.kind,
      title: req.title,
      content: req.content,
      linkedDiffId: req.linkedDiffId ?? null,
      linkedTaskRunId: req.linkedTaskRunId ?? null,
      linkedBrowserRunId: req.linkedBrowserRunId ?? null
    })
  );
  registerIpcHandler(IPC_CHANNELS.ARTIFACT_COMMENT, IpcSchemas[IPC_CHANNELS.ARTIFACT_COMMENT], (req) =>
    b.workflows.commentOnArtifact(req)
  );
  registerIpcHandler(IPC_CHANNELS.JOB_LIST, IpcSchemas[IPC_CHANNELS.JOB_LIST], (req) =>
    b.storage.listScheduledJobs(req?.workspaceId)
  );
  registerIpcHandler(IPC_CHANNELS.JOB_SAVE, IpcSchemas[IPC_CHANNELS.JOB_SAVE], (req) =>
    b.storage.saveScheduledJob({
      id: req.id,
      workspaceId: req.workspaceId,
      name: req.name,
      jobKind: req.jobKind,
      promptOrCommand: req.promptOrCommand,
      providerProfileId: req.providerProfileId ?? null,
      modelId: req.modelId ?? null,
      intervalMinutes: req.intervalMinutes,
      missedRunPolicy: req.missedRunPolicy,
      enabled: req.enabled,
      nextRunAt: req.nextRunAt ?? new Date(Date.now() + req.intervalMinutes * 60_000).toISOString()
    })
  );
  registerIpcHandler(IPC_CHANNELS.JOB_DELETE, IpcSchemas[IPC_CHANNELS.JOB_DELETE], ({ jobId }) => {
    b.storage.deleteScheduledJob(jobId);
    return { deleted: true };
  });
  registerIpcHandler(IPC_CHANNELS.JOB_TICK, IpcSchemas[IPC_CHANNELS.JOB_TICK], (req) =>
    b.workflows.tickScheduledJobs(req?.nowIso)
  );
  registerIpcHandler(IPC_CHANNELS.CUSTOMIZATION_GET, IpcSchemas[IPC_CHANNELS.CUSTOMIZATION_GET], ({ workspaceId }) =>
    b.workflows.getCustomization(workspaceId)
  );
  registerIpcHandler(
    IPC_CHANNELS.CUSTOMIZATION_SET_TRUST,
    IpcSchemas[IPC_CHANNELS.CUSTOMIZATION_SET_TRUST],
    ({ workspaceId, trusted }) => ({ trusted: b.storage.setWorkspaceTrust(workspaceId, trusted) })
  );
  registerIpcHandler(
    IPC_CHANNELS.CUSTOMIZATION_SET_HOOK,
    IpcSchemas[IPC_CHANNELS.CUSTOMIZATION_SET_HOOK],
    ({ workspaceId, hookId, enabled }) => {
      b.storage.setHookEnabled(workspaceId, hookId, enabled);
      return { ok: true };
    }
  );
  registerIpcHandler(IPC_CHANNELS.MCP_SAVE_SERVER, IpcSchemas[IPC_CHANNELS.MCP_SAVE_SERVER], (req) =>
    b.storage.saveMcpServer(req)
  );
  registerIpcHandler(IPC_CHANNELS.MCP_DELETE_SERVER, IpcSchemas[IPC_CHANNELS.MCP_DELETE_SERVER], ({ serverId }) => {
    b.storage.deleteMcpServer(serverId);
    return { deleted: true };
  });
  registerIpcHandler(IPC_CHANNELS.MCP_LIST_TOOLS, IpcSchemas[IPC_CHANNELS.MCP_LIST_TOOLS], ({ workspaceId, serverId }) =>
    b.workflows.listMcpTools(workspaceId, serverId)
  );
  registerIpcHandler(IPC_CHANNELS.MCP_CALL_TOOL, IpcSchemas[IPC_CHANNELS.MCP_CALL_TOOL], (req) =>
    b.workflows.callMcpTool(req.workspaceId, req.serverId, req.toolName, req.args)
  );
  registerIpcHandler(IPC_CHANNELS.BROWSER_VERIFY, IpcSchemas[IPC_CHANNELS.BROWSER_VERIFY], (req) =>
    b.workflows.verifyBrowser(req)
  );
  registerIpcHandler(IPC_CHANNELS.BROWSER_LIST, IpcSchemas[IPC_CHANNELS.BROWSER_LIST], ({ workspaceId }) =>
    b.storage.listBrowserVerifications(workspaceId)
  );
  registerIpcHandler(IPC_CHANNELS.INLINE_COMPLETE, IpcSchemas[IPC_CHANNELS.INLINE_COMPLETE], (req) =>
    b.workflows.inlineComplete(req)
  );
  registerIpcHandler(IPC_CHANNELS.SESSION_FORK, IpcSchemas[IPC_CHANNELS.SESSION_FORK], ({ sessionId, upToMessageId, title }) =>
    b.storage.forkSession(sessionId, upToMessageId, title)
  );
  registerIpcHandler(IPC_CHANNELS.PATCH_REWIND_PREVIEW, IpcSchemas[IPC_CHANNELS.PATCH_REWIND_PREVIEW], (req) =>
    b.workflows.previewRewind(req.proposalId, req.openBuffers)
  );
}

app.whenReady().then(() => {
  const dbPath = resolveDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  backend = new HexwrightBackend({
    dbPath,
    safeStorage: {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (text) => safeStorage.encryptString(text),
      decryptString: (buf) => safeStorage.decryptString(buf)
    },
    onEvent: (event: WorkbenchEvent) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.EVENT_STREAM, event);
      }
    }
  });

  registerAllHandlers(backend);
  mainWindow = createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on('before-quit', async () => {
  if (backend) {
    const b = backend;
    backend = null;
    await b.shutdown();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
