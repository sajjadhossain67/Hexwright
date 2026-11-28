import { z } from 'zod';
import { AppPreferencesSchema } from './common.js';
import { ProviderProfileInputSchema } from './provider.js';
import { StartRunRequestSchema } from './agent.js';
import { ApprovalModeSchema, EditorSelectionSchema, NamedTaskSchema } from './workspace.js';

export const IPC_CHANNELS = {
  // App & Preferences
  APP_GET_PREFERENCES: 'hexwright:app:getPreferences',
  APP_UPDATE_PREFERENCES: 'hexwright:app:updatePreferences',
  APP_GET_RECOVERY_STATE: 'hexwright:app:getRecoveryState',
  APP_EXPORT_SETTINGS: 'hexwright:app:exportSettings',
  APP_SELECT_FOLDER: 'hexwright:app:selectFolder',
  APP_SELECT_FILE: 'hexwright:app:selectFile',

  // Workspaces & Files
  WORKSPACE_OPEN: 'hexwright:workspace:open',
  WORKSPACE_LIST: 'hexwright:workspace:list',
  WORKSPACE_UPDATE_SETTINGS: 'hexwright:workspace:updateSettings',
  WORKSPACE_DELETE_HISTORY: 'hexwright:workspace:deleteHistory',
  FS_LIST_TREE: 'hexwright:fs:listTree',
  FS_READ_FILE: 'hexwright:fs:readFile',
  FS_WRITE_FILE: 'hexwright:fs:writeFile',
  FS_CREATE_FILE: 'hexwright:fs:createFile',
  FS_RENAME_PATH: 'hexwright:fs:renamePath',
  FS_DELETE_PATH: 'hexwright:fs:deletePath',
  FS_SEARCH: 'hexwright:fs:search',
  FS_REPLACE: 'hexwright:fs:replace',

  // Language Service (TS/JS)
  LANG_DIAGNOSTICS: 'hexwright:lang:diagnostics',
  LANG_DEFINITION: 'hexwright:lang:definition',
  LANG_HOVER: 'hexwright:lang:hover',
  LANG_SYMBOLS: 'hexwright:lang:symbols',
  LANG_REFERENCES: 'hexwright:lang:references',
  LANG_FORMAT: 'hexwright:lang:format',

  // Git
  GIT_STATUS: 'hexwright:git:status',
  GIT_DIFF: 'hexwright:git:diff',
  GIT_STAGE: 'hexwright:git:stage',
  GIT_UNSTAGE: 'hexwright:git:unstage',
  GIT_COMMIT: 'hexwright:git:commit',
  GIT_BRANCHES: 'hexwright:git:branches',
  GIT_CHECKOUT: 'hexwright:git:checkout',
  GIT_LOG: 'hexwright:git:log',

  // Terminal
  TERM_CREATE: 'hexwright:term:create',
  TERM_WRITE: 'hexwright:term:write',
  TERM_RESIZE: 'hexwright:term:resize',
  TERM_KILL: 'hexwright:term:kill',

  // Providers & Local Runtime
  PROVIDER_LIST: 'hexwright:provider:list',
  PROVIDER_SAVE: 'hexwright:provider:save',
  PROVIDER_DELETE: 'hexwright:provider:delete',
  PROVIDER_TEST: 'hexwright:provider:test',
  PROVIDER_LIST_MODELS: 'hexwright:provider:listModels',
  LOCAL_RUNTIME_STATUS: 'hexwright:local:status',
  LOCAL_RUNTIME_START: 'hexwright:local:start',
  LOCAL_RUNTIME_STOP: 'hexwright:local:stop',
  LOCAL_RUNTIME_DETECT: 'hexwright:local:detect',

  // Agent (Malvek) & Sessions
  AGENT_PREVIEW_CONTEXT: 'hexwright:agent:previewContext',
  AGENT_START_RUN: 'hexwright:agent:startRun',
  AGENT_STOP_RUN: 'hexwright:agent:stopRun',
  AGENT_LIST_SESSIONS: 'hexwright:agent:listSessions',
  AGENT_GET_SESSION: 'hexwright:agent:getSession',
  AGENT_DELETE_SESSION: 'hexwright:agent:deleteSession',
  AGENT_EXPORT_SESSION: 'hexwright:agent:exportSession',
  PATCH_APPLY: 'hexwright:patch:apply',
  PATCH_REJECT: 'hexwright:patch:reject',
  PATCH_UNDO: 'hexwright:patch:undo',
  PATCH_APPLY_RESOLVED: 'hexwright:patch:applyResolved',
  TASK_RUN: 'hexwright:task:run',
  TASK_STOP: 'hexwright:task:stop',
  TASK_LIST: 'hexwright:task:list',

  // Events stream (main -> renderer)
  EVENT_STREAM: 'hexwright:event'
} as const;

export const IpcSchemas = {
  [IPC_CHANNELS.APP_UPDATE_PREFERENCES]: AppPreferencesSchema.partial(),
  [IPC_CHANNELS.WORKSPACE_OPEN]: z.object({ rootPath: z.string().min(1) }),
  [IPC_CHANNELS.WORKSPACE_UPDATE_SETTINGS]: z.object({
    workspaceId: z.string().min(1),
    providerProfileId: z.string().nullable().optional(),
    modelId: z.string().nullable().optional(),
    instructions: z.string().optional(),
    approvalMode: ApprovalModeSchema.optional(),
    autoApproveEdits: z.boolean().optional(),
    allowedTasks: z.array(NamedTaskSchema).optional(),
    excludedPaths: z.array(z.string()).optional(),
    localOnly: z.boolean().optional()
  }),
  [IPC_CHANNELS.WORKSPACE_DELETE_HISTORY]: z.object({ workspaceId: z.string().min(1) }),
  [IPC_CHANNELS.FS_LIST_TREE]: z.object({ workspaceId: z.string().min(1) }),
  [IPC_CHANNELS.FS_READ_FILE]: z.object({ workspaceId: z.string().min(1), relativePath: z.string().min(1) }),
  [IPC_CHANNELS.FS_WRITE_FILE]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    content: z.string(),
    expectedDiskHash: z.string().nullable().optional(),
    force: z.boolean().optional()
  }),
  [IPC_CHANNELS.FS_CREATE_FILE]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    isDirectory: z.boolean().default(false),
    content: z.string().default('')
  }),
  [IPC_CHANNELS.FS_RENAME_PATH]: z.object({
    workspaceId: z.string().min(1),
    oldRelativePath: z.string().min(1),
    newRelativePath: z.string().min(1)
  }),
  [IPC_CHANNELS.FS_DELETE_PATH]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1)
  }),
  [IPC_CHANNELS.FS_SEARCH]: z.object({
    workspaceId: z.string().min(1),
    query: z.string().min(1),
    caseSensitive: z.boolean().default(false),
    regex: z.boolean().default(false),
    maxResults: z.number().int().min(1).max(500).default(150)
  }),
  [IPC_CHANNELS.FS_REPLACE]: z.object({
    workspaceId: z.string().min(1),
    query: z.string().min(1),
    replacement: z.string(),
    caseSensitive: z.boolean().default(false),
    regex: z.boolean().default(false),
    includePaths: z.array(z.string()).optional()
  }),
  [IPC_CHANNELS.LANG_DIAGNOSTICS]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    content: z.string().optional()
  }),
  [IPC_CHANNELS.LANG_DEFINITION]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    content: z.string().optional()
  }),
  [IPC_CHANNELS.LANG_HOVER]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    content: z.string().optional()
  }),
  [IPC_CHANNELS.LANG_SYMBOLS]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    content: z.string().optional()
  }),
  [IPC_CHANNELS.LANG_REFERENCES]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    content: z.string().optional()
  }),
  [IPC_CHANNELS.LANG_FORMAT]: z.object({
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1),
    content: z.string(),
    tabSize: z.number().int().min(2).max(8).default(2)
  }),
  [IPC_CHANNELS.GIT_STATUS]: z.object({ workspaceId: z.string().min(1) }),
  [IPC_CHANNELS.GIT_DIFF]: z.object({ workspaceId: z.string().min(1), relativePath: z.string().optional(), staged: z.boolean().default(false) }),
  [IPC_CHANNELS.GIT_STAGE]: z.object({ workspaceId: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
  [IPC_CHANNELS.GIT_UNSTAGE]: z.object({ workspaceId: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
  [IPC_CHANNELS.GIT_COMMIT]: z.object({ workspaceId: z.string().min(1), message: z.string().min(1) }),
  [IPC_CHANNELS.GIT_BRANCHES]: z.object({ workspaceId: z.string().min(1) }),
  [IPC_CHANNELS.GIT_CHECKOUT]: z.object({
    workspaceId: z.string().min(1),
    branch: z.string().min(1),
    create: z.boolean().default(false)
  }),
  [IPC_CHANNELS.GIT_LOG]: z.object({
    workspaceId: z.string().min(1),
    limit: z.number().int().min(1).max(100).default(15)
  }),
  [IPC_CHANNELS.TERM_CREATE]: z.object({ workspaceId: z.string().min(1), cols: z.number().int().min(10).default(100), rows: z.number().int().min(5).default(24) }),
  [IPC_CHANNELS.TERM_WRITE]: z.object({ terminalId: z.string().min(1), data: z.string() }),
  [IPC_CHANNELS.TERM_RESIZE]: z.object({ terminalId: z.string().min(1), cols: z.number().int().min(10), rows: z.number().int().min(5) }),
  [IPC_CHANNELS.TERM_KILL]: z.object({ terminalId: z.string().min(1) }),
  [IPC_CHANNELS.PROVIDER_SAVE]: ProviderProfileInputSchema,
  [IPC_CHANNELS.PROVIDER_DELETE]: z.object({ profileId: z.string().min(1) }),
  [IPC_CHANNELS.PROVIDER_TEST]: z.object({ profileId: z.string().min(1), modelId: z.string().optional() }),
  [IPC_CHANNELS.PROVIDER_LIST_MODELS]: z.object({ profileId: z.string().min(1) }),
  [IPC_CHANNELS.LOCAL_RUNTIME_START]: z.object({ profileId: z.string().min(1) }),
  [IPC_CHANNELS.AGENT_PREVIEW_CONTEXT]: z.object({
    workspaceId: z.string().min(1),
    sessionId: z.string().optional(),
    providerProfileId: z.string().nullable(),
    modelId: z.string().nullable(),
    prompt: z.string().default(''),
    selection: EditorSelectionSchema.nullable().optional(),
    referencedFiles: z.array(z.string()).default([]),
    pinnedFiles: z.array(z.string()).default([]),
    excludedFiles: z.array(z.string()).default([]),
    openBuffers: z.array(
      z.object({
        relativePath: z.string(),
        content: z.string(),
        version: z.number().int().min(1),
        isDirty: z.boolean()
      })
    ).default([])
  }),
  [IPC_CHANNELS.AGENT_START_RUN]: StartRunRequestSchema,
  [IPC_CHANNELS.AGENT_STOP_RUN]: z.object({ runId: z.string().min(1) }),
  [IPC_CHANNELS.AGENT_LIST_SESSIONS]: z.object({ workspaceId: z.string().min(1) }),
  [IPC_CHANNELS.AGENT_GET_SESSION]: z.object({ sessionId: z.string().min(1) }),
  [IPC_CHANNELS.AGENT_DELETE_SESSION]: z.object({ sessionId: z.string().min(1) }),
  [IPC_CHANNELS.AGENT_EXPORT_SESSION]: z.object({ sessionId: z.string().min(1) }),
  [IPC_CHANNELS.PATCH_APPLY]: z.object({
    proposalId: z.string().min(1),
    acceptedHunkIds: z.record(z.array(z.string())).optional(),
    openBuffers: z.array(
      z.object({
        relativePath: z.string(),
        content: z.string(),
        version: z.number().int().min(1),
        isDirty: z.boolean()
      })
    ).default([]),
    forceApplyOnConflict: z.boolean().default(false)
  }),
  [IPC_CHANNELS.PATCH_REJECT]: z.object({ proposalId: z.string().min(1) }),
  [IPC_CHANNELS.PATCH_UNDO]: z.object({
    proposalId: z.string().min(1),
    openBuffers: z.array(
      z.object({
        relativePath: z.string(),
        content: z.string(),
        version: z.number().int().min(1),
        isDirty: z.boolean()
      })
    ).default([])
  }),
  [IPC_CHANNELS.PATCH_APPLY_RESOLVED]: z.object({
    proposalId: z.string().min(1),
    resolvedFiles: z.array(z.object({ relativePath: z.string(), content: z.string() })),
    markAs: z.enum(['applied', 'undone'])
  }),
  [IPC_CHANNELS.TASK_RUN]: z.object({
    workspaceId: z.string().min(1),
    taskId: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    name: z.string().optional(),
    runId: z.string().nullable().optional()
  }),
  [IPC_CHANNELS.TASK_STOP]: z.object({ taskId: z.string().min(1) }),
  [IPC_CHANNELS.TASK_LIST]: z.object({ workspaceId: z.string().min(1) })
} as const;
