import {
  AppPreferences,
  ArtifactComment,
  ArtifactKind,
  ArtifactRecord,
  BackgroundTask,
  BrowserAction,
  BrowserVerificationRecord,
  ConnectionTestResult,
  ContextPreview,
  DiagnosticItem,
  DocumentSymbol,
  FileNode,
  GitBranchInfo,
  GitCommitEntry,
  GitRepoState,
  HoverInfo,
  InlineCompletionRequest,
  InlineCompletionResponse,
  IPC_CHANNELS,
  JobExecutionRecord,
  LocalRuntimeStatus,
  McpServerConfig,
  MessageRecord,
  MissedRunPolicy,
  ModelDescriptor,
  PatchProposal,
  ProjectSearchMatch,
  ProviderProfile,
  ProviderProfileInput,
  RewindPreview,
  RunRecord,
  ScheduledJob,
  SessionRecord,
  StartRunRequest,
  SteeringNote,
  SymbolLocation,
  TaskExecutionResult,
  ToolCallLog,
  UndoResult,
  WorkbenchEvent,
  WorkspaceCustomizationSummary,
  WorkspaceSettings
} from '@hexwright/contracts';

declare global {
  interface Window {
    hexwright?: {
      invoke<T = unknown>(channel: string, payload?: unknown): Promise<T>;
      onEvent(listener: (event: WorkbenchEvent) => void): () => void;
    };
  }
}

function bridge() {
  if (!window.hexwright) {
    throw new Error('Hexwright desktop bridge is unavailable. Launch inside the Hexwright desktop application.');
  }
  return window.hexwright;
}

export interface AppBootstrapInfo {
  preferences: AppPreferences;
  vaultBackend: string;
  isolationInfo: { mode: string; note: string };
  platform: string;
  appVersion: string;
}

export interface SessionDetailBundle {
  session: SessionRecord;
  messages: MessageRecord[];
  runs: RunRecord[];
  toolCallsByRun: Record<string, ToolCallLog[]>;
  proposals: PatchProposal[];
}

export const ipc = {
  onEvent: (listener: (event: WorkbenchEvent) => void): (() => void) =>
    window.hexwright ? window.hexwright.onEvent(listener) : () => {},

  getPreferences: () => bridge().invoke<AppBootstrapInfo>(IPC_CHANNELS.APP_GET_PREFERENCES),
  updatePreferences: (patch: Partial<AppPreferences>) =>
    bridge().invoke<AppPreferences>(IPC_CHANNELS.APP_UPDATE_PREFERENCES, patch),
  getRecoveryState: () =>
    bridge().invoke<{
      interruptedRuns: RunRecord[];
      interruptedTasks: TaskExecutionResult[];
      pendingCheckpoints: unknown[];
    }>(IPC_CHANNELS.APP_GET_RECOVERY_STATE),
  exportSettings: () => bridge().invoke<Record<string, unknown>>(IPC_CHANNELS.APP_EXPORT_SETTINGS),
  selectFolder: () => bridge().invoke<string | null>(IPC_CHANNELS.APP_SELECT_FOLDER),
  selectFile: () => bridge().invoke<string | null>(IPC_CHANNELS.APP_SELECT_FILE),

  openWorkspace: (rootPath: string) =>
    bridge().invoke<{ workspace: WorkspaceSettings; recoveredCheckpoints: number }>(IPC_CHANNELS.WORKSPACE_OPEN, {
      rootPath
    }),
  listWorkspaces: () => bridge().invoke<WorkspaceSettings[]>(IPC_CHANNELS.WORKSPACE_LIST),
  updateWorkspaceSettings: (payload: { workspaceId: string } & Partial<WorkspaceSettings>) =>
    bridge().invoke<WorkspaceSettings>(IPC_CHANNELS.WORKSPACE_UPDATE_SETTINGS, payload),
  deleteWorkspaceHistory: (workspaceId: string) =>
    bridge().invoke<{ deleted: boolean }>(IPC_CHANNELS.WORKSPACE_DELETE_HISTORY, { workspaceId }),

  listTree: (workspaceId: string) => bridge().invoke<FileNode[]>(IPC_CHANNELS.FS_LIST_TREE, { workspaceId }),
  readFile: (workspaceId: string, relativePath: string) =>
    bridge().invoke<{ relativePath: string; content: string; hash: string; language: string }>(
      IPC_CHANNELS.FS_READ_FILE,
      { workspaceId, relativePath }
    ),
  writeFile: (payload: {
    workspaceId: string;
    relativePath: string;
    content: string;
    expectedDiskHash?: string | null;
    force?: boolean;
  }) => bridge().invoke<{ relativePath: string; hash: string }>(IPC_CHANNELS.FS_WRITE_FILE, payload),
  createFile: (workspaceId: string, relativePath: string, isDirectory = false, content = '') =>
    bridge().invoke<{ relativePath: string; hash: string | null }>(IPC_CHANNELS.FS_CREATE_FILE, {
      workspaceId,
      relativePath,
      isDirectory,
      content
    }),
  renamePath: (workspaceId: string, oldRelativePath: string, newRelativePath: string) =>
    bridge().invoke<{ oldRelativePath: string; newRelativePath: string }>(IPC_CHANNELS.FS_RENAME_PATH, {
      workspaceId,
      oldRelativePath,
      newRelativePath
    }),
  deletePath: (workspaceId: string, relativePath: string) =>
    bridge().invoke<void>(IPC_CHANNELS.FS_DELETE_PATH, { workspaceId, relativePath }),
  searchProject: (workspaceId: string, query: string, caseSensitive = false, regex = false) =>
    bridge().invoke<ProjectSearchMatch[]>(IPC_CHANNELS.FS_SEARCH, { workspaceId, query, caseSensitive, regex }),
  replaceInProject: (
    workspaceId: string,
    query: string,
    replacement: string,
    caseSensitive = false,
    regex = false
  ) =>
    bridge().invoke<{ filesModified: string[]; totalReplacements: number }>(IPC_CHANNELS.FS_REPLACE, {
      workspaceId,
      query,
      replacement,
      caseSensitive,
      regex
    }),

  getDiagnostics: (workspaceId: string, relativePath: string, content?: string) =>
    bridge().invoke<DiagnosticItem[]>(IPC_CHANNELS.LANG_DIAGNOSTICS, { workspaceId, relativePath, content }),
  getDefinition: (workspaceId: string, relativePath: string, line: number, column: number, content?: string) =>
    bridge().invoke<SymbolLocation[]>(IPC_CHANNELS.LANG_DEFINITION, {
      workspaceId,
      relativePath,
      line,
      column,
      content
    }),
  getHover: (workspaceId: string, relativePath: string, line: number, column: number, content?: string) =>
    bridge().invoke<HoverInfo | null>(IPC_CHANNELS.LANG_HOVER, {
      workspaceId,
      relativePath,
      line,
      column,
      content
    }),
  getSymbols: (workspaceId: string, relativePath: string, content?: string) =>
    bridge().invoke<DocumentSymbol[]>(IPC_CHANNELS.LANG_SYMBOLS, { workspaceId, relativePath, content }),
  getReferences: (workspaceId: string, relativePath: string, line: number, column: number, content?: string) =>
    bridge().invoke<SymbolLocation[]>(IPC_CHANNELS.LANG_REFERENCES, {
      workspaceId,
      relativePath,
      line,
      column,
      content
    }),
  formatDocument: (workspaceId: string, relativePath: string, content: string, tabSize = 2) =>
    bridge().invoke<{ formatted: string }>(IPC_CHANNELS.LANG_FORMAT, {
      workspaceId,
      relativePath,
      content,
      tabSize
    }),

  gitStatus: (workspaceId: string) => bridge().invoke<GitRepoState>(IPC_CHANNELS.GIT_STATUS, { workspaceId }),
  gitDiff: (workspaceId: string, relativePath?: string, staged = false) =>
    bridge().invoke<string>(IPC_CHANNELS.GIT_DIFF, { workspaceId, relativePath, staged }),
  gitStage: (workspaceId: string, paths: string[]) =>
    bridge().invoke<GitRepoState>(IPC_CHANNELS.GIT_STAGE, { workspaceId, paths }),
  gitUnstage: (workspaceId: string, paths: string[]) =>
    bridge().invoke<GitRepoState>(IPC_CHANNELS.GIT_UNSTAGE, { workspaceId, paths }),
  gitCommit: (workspaceId: string, message: string) =>
    bridge().invoke<{ commitHash: string; state: GitRepoState }>(IPC_CHANNELS.GIT_COMMIT, { workspaceId, message }),
  gitBranches: (workspaceId: string) => bridge().invoke<GitBranchInfo[]>(IPC_CHANNELS.GIT_BRANCHES, { workspaceId }),
  gitCheckout: (workspaceId: string, branch: string, create = false) =>
    bridge().invoke<GitRepoState>(IPC_CHANNELS.GIT_CHECKOUT, { workspaceId, branch, create }),
  gitLog: (workspaceId: string, limit = 15) =>
    bridge().invoke<GitCommitEntry[]>(IPC_CHANNELS.GIT_LOG, { workspaceId, limit }),

  createTerminal: (workspaceId: string, cols: number, rows: number) =>
    bridge().invoke<{ terminalId: string; shell: string }>(IPC_CHANNELS.TERM_CREATE, { workspaceId, cols, rows }),
  writeTerminal: (terminalId: string, data: string) =>
    bridge().invoke<{ ok: boolean }>(IPC_CHANNELS.TERM_WRITE, { terminalId, data }),
  resizeTerminal: (terminalId: string, cols: number, rows: number) =>
    bridge().invoke<{ ok: boolean }>(IPC_CHANNELS.TERM_RESIZE, { terminalId, cols, rows }),
  killTerminal: (terminalId: string) => bridge().invoke<{ ok: boolean }>(IPC_CHANNELS.TERM_KILL, { terminalId }),

  listProviders: () =>
    bridge().invoke<{ profiles: ProviderProfile[]; protocols: Array<{ protocol: string; displayName: string }> }>(
      IPC_CHANNELS.PROVIDER_LIST
    ),
  saveProvider: (input: ProviderProfileInput) => bridge().invoke<ProviderProfile>(IPC_CHANNELS.PROVIDER_SAVE, input),
  deleteProvider: (profileId: string) =>
    bridge().invoke<{ deleted: boolean }>(IPC_CHANNELS.PROVIDER_DELETE, { profileId }),
  testProvider: (profileId: string, modelId?: string) =>
    bridge().invoke<ConnectionTestResult>(IPC_CHANNELS.PROVIDER_TEST, { profileId, modelId }),
  listProviderModels: (profileId: string) =>
    bridge().invoke<{ supported: boolean; models: ModelDescriptor[]; warning?: string }>(
      IPC_CHANNELS.PROVIDER_LIST_MODELS,
      { profileId }
    ),

  getLocalRuntimeStatus: () => bridge().invoke<LocalRuntimeStatus>(IPC_CHANNELS.LOCAL_RUNTIME_STATUS),
  startLocalRuntime: (profileId: string) =>
    bridge().invoke<LocalRuntimeStatus>(IPC_CHANNELS.LOCAL_RUNTIME_START, { profileId }),
  stopLocalRuntime: () => bridge().invoke<LocalRuntimeStatus>(IPC_CHANNELS.LOCAL_RUNTIME_STOP),
  detectLocalAssets: () =>
    bridge().invoke<{
      runtimeBinaries: string[];
      ggufFiles: string[];
      runningServers: Array<{ name: string; baseUrl: string; models: string[] }>;
    }>(IPC_CHANNELS.LOCAL_RUNTIME_DETECT),

  previewContext: (payload: {
    workspaceId: string;
    sessionId?: string;
    providerProfileId: string | null;
    modelId: string | null;
    prompt: string;
    selection?: {
      relativePath: string;
      startLine: number;
      endLine: number;
      startColumn: number;
      endColumn: number;
      selectedText: string;
    } | null;
    referencedFiles: string[];
    pinnedFiles: string[];
    excludedFiles: string[];
    openBuffers: Array<{ relativePath: string; content: string; version: number; isDirty: boolean }>;
  }) => bridge().invoke<ContextPreview>(IPC_CHANNELS.AGENT_PREVIEW_CONTEXT, payload),

  startRun: (req: StartRunRequest) =>
    bridge().invoke<{
      run: RunRecord;
      sessionId: string;
      proposals: PatchProposal[];
      tasks: TaskExecutionResult[];
    }>(IPC_CHANNELS.AGENT_START_RUN, req),
  stopRun: (runId: string) => bridge().invoke<{ stopped: boolean }>(IPC_CHANNELS.AGENT_STOP_RUN, { runId }),
  listSessions: (workspaceId: string) =>
    bridge().invoke<SessionRecord[]>(IPC_CHANNELS.AGENT_LIST_SESSIONS, { workspaceId }),
  getSession: (sessionId: string) => bridge().invoke<SessionDetailBundle>(IPC_CHANNELS.AGENT_GET_SESSION, { sessionId }),
  deleteSession: (sessionId: string) =>
    bridge().invoke<{ deleted: boolean }>(IPC_CHANNELS.AGENT_DELETE_SESSION, { sessionId }),
  exportSession: (sessionId: string) =>
    bridge().invoke<Record<string, unknown>>(IPC_CHANNELS.AGENT_EXPORT_SESSION, { sessionId }),

  applyPatch: (payload: {
    proposalId: string;
    acceptedHunkIds?: Record<string, string[]>;
    openBuffers: Array<{ relativePath: string; content: string; version: number; isDirty: boolean }>;
    forceApplyOnConflict?: boolean;
  }) =>
    bridge().invoke<{
      proposal: PatchProposal;
      appliedFiles: Array<{ relativePath: string; content: string; hash: string; deleted?: boolean }>;
      conflicts: PatchProposal['files'];
    }>(IPC_CHANNELS.PATCH_APPLY, payload),
  rejectPatch: (proposalId: string) => bridge().invoke<PatchProposal>(IPC_CHANNELS.PATCH_REJECT, { proposalId }),
  undoPatch: (payload: {
    proposalId: string;
    openBuffers: Array<{ relativePath: string; content: string; version: number; isDirty: boolean }>;
  }) => bridge().invoke<UndoResult>(IPC_CHANNELS.PATCH_UNDO, payload),
  applyResolvedPatch: (payload: {
    proposalId: string;
    resolvedFiles: Array<{ relativePath: string; content: string }>;
    markAs: 'applied' | 'undone';
  }) => bridge().invoke<PatchProposal>(IPC_CHANNELS.PATCH_APPLY_RESOLVED, payload),

  runTask: (payload: {
    workspaceId: string;
    taskId?: string;
    command?: string;
    args?: string[];
    name?: string;
    runId?: string | null;
  }) => bridge().invoke<TaskExecutionResult>(IPC_CHANNELS.TASK_RUN, payload),
  stopTask: (taskId: string) => bridge().invoke<{ stopped: boolean }>(IPC_CHANNELS.TASK_STOP, { taskId }),
  listTasks: (workspaceId: string) => bridge().invoke<TaskExecutionResult[]>(IPC_CHANNELS.TASK_LIST, { workspaceId }),

  // Workflows: Inbox, Artifacts, Jobs, Customization/MCP, Browser, Inline Completion, Fork/Rewind
  listInboxTasks: (workspaceId?: string) =>
    bridge().invoke<BackgroundTask[]>(IPC_CHANNELS.INBOX_LIST_TASKS, workspaceId ? { workspaceId } : {}),
  startInboxTask: (payload: {
    workspaceId: string;
    title: string;
    prompt: string;
    role: 'builder' | 'reviewer' | 'specialist';
    providerProfileId: string;
    modelId: string;
  }) => bridge().invoke<BackgroundTask>(IPC_CHANNELS.INBOX_START_TASK, payload),
  steerInboxTask: (taskId: string, content: string, kind: 'steering' | 'follow_up' | 'review_comment' = 'steering', anchor?: string) =>
    bridge().invoke<SteeringNote>(IPC_CHANNELS.INBOX_STEER_TASK, { taskId, content, kind, anchor }),
  applyInboxTask: (taskId: string) =>
    bridge().invoke<{ task: BackgroundTask; proposal: PatchProposal | null; conflicts: PatchProposal['files'] }>(
      IPC_CHANNELS.INBOX_APPLY_TASK,
      { taskId }
    ),
  discardInboxTask: (taskId: string) => bridge().invoke<BackgroundTask>(IPC_CHANNELS.INBOX_DISCARD_TASK, { taskId }),
  stopInboxTask: (taskId: string) => bridge().invoke<{ stopped: boolean }>(IPC_CHANNELS.INBOX_STOP_TASK, { taskId }),

  listArtifacts: (filter?: { workspaceId?: string; taskId?: string }) =>
    bridge().invoke<ArtifactRecord[]>(IPC_CHANNELS.ARTIFACT_LIST, filter ?? {}),
  createArtifact: (payload: {
    workspaceId: string;
    kind: ArtifactKind;
    title: string;
    content: string;
    taskId?: string | null;
  }) => bridge().invoke<ArtifactRecord>(IPC_CHANNELS.ARTIFACT_CREATE, payload),
  commentOnArtifact: (artifactId: string, anchor: string, body: string, steerAssociatedTask = true) =>
    bridge().invoke<{ comment: ArtifactComment; revisedArtifact?: ArtifactRecord }>(IPC_CHANNELS.ARTIFACT_COMMENT, {
      artifactId,
      anchor,
      body,
      steerAssociatedTask
    }),

  listScheduledJobs: (workspaceId?: string) =>
    bridge().invoke<ScheduledJob[]>(IPC_CHANNELS.JOB_LIST, workspaceId ? { workspaceId } : {}),
  saveScheduledJob: (payload: {
    workspaceId: string;
    name: string;
    jobKind: 'review' | 'build' | 'test';
    promptOrCommand: string;
    providerProfileId?: string | null;
    modelId?: string | null;
    intervalMinutes: number;
    missedRunPolicy: MissedRunPolicy;
    enabled: boolean;
  }) => bridge().invoke<ScheduledJob>(IPC_CHANNELS.JOB_SAVE, payload),
  deleteScheduledJob: (jobId: string) => bridge().invoke<{ deleted: boolean }>(IPC_CHANNELS.JOB_DELETE, { jobId }),
  tickScheduledJobs: () => bridge().invoke<JobExecutionRecord[]>(IPC_CHANNELS.JOB_TICK, {}),

  getCustomization: (workspaceId: string) =>
    bridge().invoke<WorkspaceCustomizationSummary>(IPC_CHANNELS.CUSTOMIZATION_GET, { workspaceId }),
  setWorkspaceTrust: (workspaceId: string, trusted: boolean) =>
    bridge().invoke<{ trusted: boolean }>(IPC_CHANNELS.CUSTOMIZATION_SET_TRUST, { workspaceId, trusted }),
  setHookEnabled: (workspaceId: string, hookId: string, enabled: boolean) =>
    bridge().invoke<{ ok: boolean }>(IPC_CHANNELS.CUSTOMIZATION_SET_HOOK, { workspaceId, hookId, enabled }),
  saveMcpServer: (payload: Omit<McpServerConfig, 'id'> & { id?: string }) =>
    bridge().invoke<McpServerConfig>(IPC_CHANNELS.MCP_SAVE_SERVER, payload),
  deleteMcpServer: (serverId: string) => bridge().invoke<{ deleted: boolean }>(IPC_CHANNELS.MCP_DELETE_SERVER, { serverId }),
  listMcpTools: (workspaceId: string, serverId: string) =>
    bridge().invoke<Array<{ name: string; description?: string }>>(IPC_CHANNELS.MCP_LIST_TOOLS, { workspaceId, serverId }),

  verifyBrowser: (payload: {
    workspaceId: string;
    url: string;
    actions: BrowserAction[];
    runId?: string | null;
    taskId?: string | null;
  }) => bridge().invoke<BrowserVerificationRecord>(IPC_CHANNELS.BROWSER_VERIFY, payload),
  listBrowserVerifications: (workspaceId: string) =>
    bridge().invoke<BrowserVerificationRecord[]>(IPC_CHANNELS.BROWSER_LIST, { workspaceId }),

  inlineComplete: (req: InlineCompletionRequest) =>
    bridge().invoke<InlineCompletionResponse>(IPC_CHANNELS.INLINE_COMPLETE, req),
  forkSession: (sessionId: string, upToMessageId: string, title?: string) =>
    bridge().invoke<SessionRecord>(IPC_CHANNELS.SESSION_FORK, { sessionId, upToMessageId, title }),
  previewRewind: (
    proposalId: string,
    openBuffers: Array<{ relativePath: string; content: string; version: number; isDirty: boolean }>
  ) => bridge().invoke<RewindPreview>(IPC_CHANNELS.PATCH_REWIND_PREVIEW, { proposalId, openBuffers })
};
