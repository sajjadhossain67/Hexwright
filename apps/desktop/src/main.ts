import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HexwrightError, IPC_CHANNELS, IpcSchemas, WorkbenchEvent } from '@hexwright/contracts';
import { HexwrightBackend } from '@hexwright/core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow: BrowserWindow | null = null;
let backend: HexwrightBackend | null = null;

function resolveDbPath(): string {
  if (process.env.HEXWRIGHT_DB_PATH) {
    return path.resolve(process.env.HEXWRIGHT_DB_PATH);
  }
  const userDataDir = process.env.HEXWRIGHT_DATA_DIR || app.getPath('userData');
  return path.join(userDataDir, 'hexwright.db');
}

function getTitleBarOverlay(theme: 'glass-dark' | 'glass-light') {
  if (theme === 'glass-light') {
    return {
      color: '#eef1f600',
      symbolColor: '#1a1f2e',
      height: 38
    };
  }
  return {
    color: '#0e101400',
    symbolColor: '#e6eaf2',
    height: 38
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

  win.once('ready-to-show', () => {
    win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.HEXWRIGHT_RENDERER_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    const rendererIndex = path.join(__dirname, 'renderer', 'index.html');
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
