import { z } from 'zod';

// --- Background Worktree Tasks & Agent Manager Inbox ---
export const BackgroundTaskStatusSchema = z.enum([
  'queued',
  'running',
  'waiting',
  'completed',
  'applied',
  'discarded',
  'failed',
  'cancelled'
]);
export type BackgroundTaskStatus = z.infer<typeof BackgroundTaskStatusSchema>;

export const SteeringNoteSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  kind: z.enum(['steering', 'follow_up', 'review_comment']),
  content: z.string(),
  anchor: z.string().nullable().default(null),
  consumed: z.boolean().default(false),
  createdAt: z.string()
});
export type SteeringNote = z.infer<typeof SteeringNoteSchema>;

export const BackgroundTaskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  sessionId: z.string().nullable().default(null),
  runId: z.string().nullable().default(null),
  parentRunId: z.string().nullable().default(null),
  title: z.string(),
  prompt: z.string(),
  role: z.enum(['builder', 'reviewer', 'specialist']).default('builder'),
  status: BackgroundTaskStatusSchema,
  providerProfileId: z.string(),
  modelId: z.string(),
  baseRevision: z.string().nullable().default(null),
  worktreePath: z.string().nullable().default(null),
  worktreeBranch: z.string().nullable().default(null),
  proposalId: z.string().nullable().default(null),
  summary: z.string().default(''),
  errorMessage: z.string().nullable().default(null),
  steeringNotes: z.array(SteeringNoteSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable().default(null)
});
export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>;

// --- Versioned Artifacts & Anchored Feedback ---
export const ArtifactKindSchema = z.enum(['plan', 'task_list', 'diff', 'walkthrough']);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactCommentSchema = z.object({
  id: z.string(),
  artifactId: z.string(),
  artifactVersion: z.number().int().min(1),
  anchor: z.string(),
  body: z.string(),
  resolvedInVersion: z.number().int().nullable().default(null),
  createdAt: z.string()
});
export type ArtifactComment = z.infer<typeof ArtifactCommentSchema>;

export const ArtifactRecordSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  sessionId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  runId: z.string().nullable().default(null),
  kind: ArtifactKindSchema,
  title: z.string(),
  version: z.number().int().min(1),
  content: z.string(),
  linkedDiffId: z.string().nullable().default(null),
  linkedTaskRunId: z.string().nullable().default(null),
  linkedBrowserRunId: z.string().nullable().default(null),
  comments: z.array(ArtifactCommentSchema).default([]),
  createdAt: z.string()
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

// --- Repeatable Scheduled Jobs ---
export const MissedRunPolicySchema = z.enum(['run-once', 'skip', 'catch-up']);
export type MissedRunPolicy = z.infer<typeof MissedRunPolicySchema>;

export const ScheduledJobSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  name: z.string().min(1),
  jobKind: z.enum(['review', 'build', 'test']),
  promptOrCommand: z.string().min(1),
  providerProfileId: z.string().nullable().default(null),
  modelId: z.string().nullable().default(null),
  intervalMinutes: z.number().int().min(1).max(10080),
  missedRunPolicy: MissedRunPolicySchema.default('run-once'),
  enabled: z.boolean().default(true),
  nextRunAt: z.string(),
  lastRunAt: z.string().nullable().default(null),
  lastRevision: z.string().nullable().default(null),
  lastOutcome: z.string().nullable().default(null),
  createdAt: z.string()
});
export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;

export const JobExecutionRecordSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  occurrenceKey: z.string(),
  workspaceId: z.string(),
  revision: z.string().nullable(),
  modelId: z.string().nullable(),
  status: z.enum(['running', 'completed', 'failed', 'skipped']),
  outputSummary: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable()
});
export type JobExecutionRecord = z.infer<typeof JobExecutionRecordSchema>;

// --- Project Customization: Instructions, Skills, Hooks, MCP, Trust ---
export const ScopedInstructionSchema = z.object({
  origin: z.string(),
  scope: z.enum(['global', 'workspace', 'directory']),
  content: z.string()
});
export type ScopedInstruction = z.infer<typeof ScopedInstructionSchema>;

export const SkillDescriptorSchema = z.object({
  name: z.string(),
  description: z.string(),
  originPath: z.string(),
  scope: z.enum(['workspace', 'user']),
  body: z.string()
});
export type SkillDescriptor = z.infer<typeof SkillDescriptorSchema>;

export const HookDefinitionSchema = z.object({
  id: z.string(),
  event: z.enum(['pre_tool', 'post_tool', 'pre_patch', 'post_patch', 'post_task']),
  command: z.string(),
  args: z.array(z.string()).default([]),
  originPath: z.string(),
  enabled: z.boolean().default(true)
});
export type HookDefinition = z.infer<typeof HookDefinitionSchema>;

export const McpServerConfigSchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullable().default(null),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
  enabled: z.boolean().default(true)
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const WorkspaceCustomizationSummarySchema = z.object({
  workspaceId: z.string(),
  trusted: z.boolean(),
  instructions: z.array(ScopedInstructionSchema),
  skills: z.array(SkillDescriptorSchema),
  hooks: z.array(HookDefinitionSchema),
  mcpServers: z.array(McpServerConfigSchema)
});
export type WorkspaceCustomizationSummary = z.infer<typeof WorkspaceCustomizationSummarySchema>;

// --- Browser Verification (Playwright) ---
export const BrowserActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('goto'), url: z.string() }),
  z.object({ type: z.literal('click'), selector: z.string() }),
  z.object({ type: z.literal('fill'), selector: z.string(), value: z.string() }),
  z.object({ type: z.literal('select'), selector: z.string(), value: z.string() }),
  z.object({ type: z.literal('press'), selector: z.string(), key: z.string() }),
  z.object({ type: z.literal('wait_for'), selector: z.string() }),
  z.object({ type: z.literal('assert_text'), selector: z.string(), expected: z.string() }),
  z.object({ type: z.literal('assert_visible'), selector: z.string() }),
  z.object({ type: z.literal('download'), clickSelector: z.string(), saveAs: z.string().optional() })
]);
export type BrowserAction = z.infer<typeof BrowserActionSchema>;

export const BrowserVerificationRecordSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  runId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  revision: z.string().nullable().default(null),
  url: z.string(),
  status: z.enum(['passed', 'failed', 'cancelled']),
  assertions: z.array(z.object({ description: z.string(), passed: z.boolean(), detail: z.string().optional() })),
  consoleErrors: z.array(z.string()),
  screenshotPath: z.string().nullable(),
  downloadedFiles: z.array(z.object({ filename: z.string(), savedPath: z.string(), contentPreview: z.string() })).default([]),
  durationMs: z.number().nonnegative(),
  createdAt: z.string()
});
export type BrowserVerificationRecord = z.infer<typeof BrowserVerificationRecordSchema>;

// --- Inline Completion & Rewind Preview ---
export const InlineCompletionRequestSchema = z.object({
  workspaceId: z.string().min(1),
  relativePath: z.string().min(1),
  content: z.string(),
  bufferVersion: z.number().int().min(1),
  line: z.number().int().min(1),
  column: z.number().int().min(1),
  providerProfileId: z.string().nullable().optional(),
  modelId: z.string().nullable().optional()
});
export type InlineCompletionRequest = z.infer<typeof InlineCompletionRequestSchema>;

export const InlineCompletionResponseSchema = z.object({
  suggestion: z.string(),
  bufferVersion: z.number().int().min(1),
  providerName: z.string(),
  modelId: z.string(),
  isLocal: z.boolean(),
  stale: z.boolean().default(false)
});
export type InlineCompletionResponse = z.infer<typeof InlineCompletionResponseSchema>;

export const RewindPreviewSchema = z.object({
  proposalId: z.string(),
  files: z.array(
    z.object({
      relativePath: z.string(),
      restoreDiff: z.string(),
      hasLaterHumanEdit: z.boolean(),
      hasConflict: z.boolean()
    })
  ),
  externalEffectsOutsideCheckpoint: z.array(z.string())
});
export type RewindPreview = z.infer<typeof RewindPreviewSchema>;
