import { z } from 'zod';

export const FileNodeSchema: z.ZodType<FileNode> = z.lazy(() =>
  z.object({
    name: z.string(),
    path: z.string(),
    relativePath: z.string(),
    type: z.enum(['file', 'directory']),
    size: z.number().int().optional(),
    children: z.array(FileNodeSchema).optional()
  })
);
export interface FileNode {
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'directory';
  size?: number;
  children?: FileNode[];
}

export const EditorBufferSchema = z.object({
  relativePath: z.string(),
  content: z.string(),
  version: z.number().int().min(1),
  contentHash: z.string(),
  diskHash: z.string().nullable(),
  isDirty: z.boolean(),
  language: z.string(),
  externalChangeDetected: z.boolean().default(false),
  diskContentOnConflict: z.string().nullable().default(null)
});
export type EditorBuffer = z.infer<typeof EditorBufferSchema>;

export const EditorSelectionSchema = z.object({
  relativePath: z.string(),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  startColumn: z.number().int().min(1).default(1),
  endColumn: z.number().int().min(1).default(1),
  selectedText: z.string()
});
export type EditorSelection = z.infer<typeof EditorSelectionSchema>;

export const ProjectSearchMatchSchema = z.object({
  relativePath: z.string(),
  line: z.number().int().min(1),
  column: z.number().int().min(1),
  lineText: z.string(),
  matchText: z.string()
});
export type ProjectSearchMatch = z.infer<typeof ProjectSearchMatchSchema>;

export const DiagnosticItemSchema = z.object({
  relativePath: z.string(),
  startLine: z.number().int().min(1),
  startColumn: z.number().int().min(1),
  endLine: z.number().int().min(1),
  endColumn: z.number().int().min(1),
  severity: z.enum(['error', 'warning', 'info']),
  code: z.union([z.number(), z.string()]),
  message: z.string(),
  source: z.string().default('typescript')
});
export type DiagnosticItem = z.infer<typeof DiagnosticItemSchema>;

export const SymbolLocationSchema = z.object({
  relativePath: z.string(),
  line: z.number().int().min(1),
  column: z.number().int().min(1),
  endLine: z.number().int().min(1).optional(),
  endColumn: z.number().int().min(1).optional(),
  preview: z.string().optional()
});
export type SymbolLocation = z.infer<typeof SymbolLocationSchema>;

export const HoverInfoSchema = z.object({
  contents: z.string(),
  documentation: z.string().optional()
});
export type HoverInfo = z.infer<typeof HoverInfoSchema>;

export const DocumentSymbolSchema = z.object({
  name: z.string(),
  kind: z.string(),
  line: z.number().int().min(1),
  column: z.number().int().min(1),
  endLine: z.number().int().min(1),
  containerName: z.string().optional()
});
export type DocumentSymbol = z.infer<typeof DocumentSymbolSchema>;

export const GitBranchInfoSchema = z.object({
  name: z.string(),
  current: z.boolean()
});
export type GitBranchInfo = z.infer<typeof GitBranchInfoSchema>;

export const GitCommitEntrySchema = z.object({
  hash: z.string(),
  author: z.string(),
  relativeDate: z.string(),
  subject: z.string()
});
export type GitCommitEntry = z.infer<typeof GitCommitEntrySchema>;

export const GitFileStatusSchema = z.object({
  relativePath: z.string(),
  indexStatus: z.string(),
  workTreeStatus: z.string(),
  staged: z.boolean(),
  unstaged: z.boolean(),
  untracked: z.boolean()
});
export type GitFileStatus = z.infer<typeof GitFileStatusSchema>;

export const GitRepoStateSchema = z.object({
  isGitRepo: z.boolean(),
  branch: z.string().nullable(),
  ahead: z.number().int().default(0),
  behind: z.number().int().default(0),
  files: z.array(GitFileStatusSchema).default([]),
  headCommit: z.string().nullable().default(null),
  error: z.string().nullable().default(null)
});
export type GitRepoState = z.infer<typeof GitRepoStateSchema>;

export const NamedTaskSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().default('.'),
  allowNetwork: z.boolean().default(false),
  autoApprove: z.boolean().default(false)
});
export type NamedTask = z.infer<typeof NamedTaskSchema>;

export const ApprovalModeSchema = z.enum(['read-only', 'review-before-apply', 'workspace-automation']);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const WorkspaceSettingsSchema = z.object({
  id: z.string().min(1),
  rootPath: z.string().min(1),
  name: z.string().min(1),
  providerProfileId: z.string().nullable().default(null),
  modelId: z.string().nullable().default(null),
  instructions: z.string().default(''),
  approvalMode: ApprovalModeSchema.default('review-before-apply'),
  autoApproveEdits: z.boolean().default(false),
  allowedTasks: z.array(NamedTaskSchema).default([]),
  excludedPaths: z.array(z.string()).default([]),
  localOnly: z.boolean().default(false),
  lastOpenedAt: z.string()
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;
