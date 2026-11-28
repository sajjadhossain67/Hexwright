import { z } from 'zod';
import { TypedErrorSchema } from './common.js';
import { ImageAttachmentSchema, TokenUsageSchema } from './provider.js';
import { ApprovalModeSchema, EditorSelectionSchema } from './workspace.js';

export const AgentModeSchema = z.enum(['ask', 'plan', 'build']);
export type AgentMode = z.infer<typeof AgentModeSchema>;

export const RunStatusSchema = z.enum([
  'planning',
  'streaming',
  'awaiting_approval',
  'applying',
  'testing',
  'completed',
  'failed',
  'interrupted',
  'cancelled'
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ContextItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['selection', 'open_file', 'referenced_file', 'search_match', 'instructions', 'diagnostics']),
  relativePath: z.string().optional(),
  startLine: z.number().int().optional(),
  endLine: z.number().int().optional(),
  bufferVersion: z.number().int().optional(),
  isDirty: z.boolean().optional(),
  pinned: z.boolean().default(false),
  estimatedChars: z.number().int().nonnegative(),
  reason: z.string()
});
export type ContextItem = z.infer<typeof ContextItemSchema>;

export const ContextPreviewSchema = z.object({
  included: z.array(ContextItemSchema),
  dropped: z.array(ContextItemSchema),
  excludedByRules: z.array(z.string()),
  totalChars: z.number().int().nonnegative(),
  budgetChars: z.number().int().positive(),
  overflowed: z.boolean(),
  pinnedOverflowed: z.boolean().default(false),
  destination: z.object({
    profileId: z.string().nullable(),
    providerName: z.string(),
    modelId: z.string(),
    endpointUrl: z.string(),
    isLocal: z.boolean()
  }),
  conversationTurnsIncluded: z.number().int().nonnegative(),
  switchingFromLocalToHosted: z.boolean().default(false)
});
export type ContextPreview = z.infer<typeof ContextPreviewSchema>;

export const PatchHunkSchema = z.object({
  id: z.string(),
  oldStart: z.number().int().min(0),
  oldLines: z.number().int().min(0),
  newStart: z.number().int().min(0),
  newLines: z.number().int().min(0),
  lines: z.array(z.string()),
  accepted: z.boolean().default(true)
});
export type PatchHunk = z.infer<typeof PatchHunkSchema>;

export const FilePatchSchema = z.object({
  relativePath: z.string(),
  kind: z.enum(['modify', 'create', 'delete']),
  baseHash: z.string().nullable(),
  baseBufferVersion: z.number().int().nullable(),
  originalContent: z.string(),
  proposedContent: z.string(),
  unifiedDiff: z.string(),
  hunks: z.array(PatchHunkSchema),
  hasConflict: z.boolean().default(false),
  conflictCurrentContent: z.string().nullable().default(null)
});
export type FilePatch = z.infer<typeof FilePatchSchema>;

export const PatchProposalSchema = z.object({
  id: z.string(),
  runId: z.string(),
  workspaceId: z.string(),
  summary: z.string(),
  source: z.enum(['tool_call', 'text_patch']),
  status: z.enum(['pending', 'approved', 'partially_applied', 'applied', 'rejected', 'conflict', 'undone']),
  files: z.array(FilePatchSchema),
  createdAt: z.string(),
  appliedAt: z.string().nullable().default(null),
  undoneAt: z.string().nullable().default(null)
});
export type PatchProposal = z.infer<typeof PatchProposalSchema>;

export const UndoConflictSchema = z.object({
  relativePath: z.string(),
  baseContent: z.string(),
  agentAppliedContent: z.string(),
  currentContent: z.string(),
  mergedContent: z.string(),
  hasConflict: z.boolean()
});
export type UndoConflict = z.infer<typeof UndoConflictSchema>;

export const UndoResultSchema = z.object({
  applied: z.boolean(),
  restoredFiles: z.array(z.string()),
  conflicts: z.array(UndoConflictSchema)
});
export type UndoResult = z.infer<typeof UndoResultSchema>;

export const TaskExecutionResultSchema = z.object({
  id: z.string(),
  runId: z.string().nullable(),
  workspaceId: z.string(),
  taskName: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  isolationMode: z.enum(['isolated-runner', 'restricted-env-process', 'unavailable']),
  networkDisabled: z.boolean(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable().default(null),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean().default(false),
  durationMs: z.number().nonnegative(),
  status: z.enum(['running', 'passed', 'failed', 'cancelled', 'interrupted', 'denied']),
  startedAt: z.string(),
  finishedAt: z.string().nullable().default(null)
});
export type TaskExecutionResult = z.infer<typeof TaskExecutionResultSchema>;

export const SessionRecordSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  providerProfileId: z.string().nullable(),
  modelId: z.string().nullable(),
  localOnly: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const MessageRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  runId: z.string().nullable(),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  citations: z.array(z.object({ relativePath: z.string(), startLine: z.number().int(), endLine: z.number().int() })).default([]),
  createdAt: z.string()
});
export type MessageRecord = z.infer<typeof MessageRecordSchema>;

export const ToolCallLogSchema = z.object({
  id: z.string(),
  runId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  argumentsJson: z.string(),
  status: z.enum(['pending', 'approved', 'denied', 'deduplicated', 'executed', 'failed']),
  resultSummary: z.string().nullable(),
  createdAt: z.string()
});
export type ToolCallLog = z.infer<typeof ToolCallLogSchema>;

export const RunRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  mode: AgentModeSchema,
  status: RunStatusSchema,
  providerProfileId: z.string(),
  providerName: z.string(),
  modelId: z.string(),
  isLocal: z.boolean(),
  approvalMode: ApprovalModeSchema,
  prompt: z.string(),
  assistantOutput: z.string().default(''),
  usage: TokenUsageSchema.nullable().default(null),
  error: TypedErrorSchema.nullable().default(null),
  interruptedReason: z.string().nullable().default(null),
  startedAt: z.string(),
  finishedAt: z.string().nullable().default(null)
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const StartRunRequestSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().optional(),
  mode: AgentModeSchema,
  prompt: z.string().min(1),
  providerProfileId: z.string().min(1),
  modelId: z.string().min(1),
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
  ).default([]),
  images: z.array(ImageAttachmentSchema).optional(),
  confirmedHostedSwitch: z.boolean().default(false)
});
export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

export const WorkbenchEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run_state'), run: RunRecordSchema }),
  z.object({ type: z.literal('run_delta'), runId: z.string(), sessionId: z.string(), delta: z.string() }),
  z.object({ type: z.literal('run_tool_call'), runId: z.string(), toolCall: ToolCallLogSchema }),
  z.object({ type: z.literal('patch_proposed'), proposal: PatchProposalSchema }),
  z.object({ type: z.literal('patch_updated'), proposal: PatchProposalSchema }),
  z.object({ type: z.literal('task_started'), task: TaskExecutionResultSchema }),
  z.object({ type: z.literal('task_output'), taskId: z.string(), stream: z.enum(['stdout', 'stderr']), chunk: z.string() }),
  z.object({ type: z.literal('task_finished'), task: TaskExecutionResultSchema }),
  z.object({ type: z.literal('terminal_data'), terminalId: z.string(), data: z.string() }),
  z.object({ type: z.literal('terminal_exit'), terminalId: z.string(), exitCode: z.number().int() }),
  z.object({ type: z.literal('file_changed'), workspaceId: z.string(), relativePath: z.string(), event: z.enum(['add', 'change', 'unlink']) }),
  z.object({ type: z.literal('local_runtime_status'), status: z.record(z.unknown()) })
]);
export type WorkbenchEvent = z.infer<typeof WorkbenchEventSchema>;
