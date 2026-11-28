import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { applyPatch as applyUnifiedDiff, createTwoFilesPatch, merge as diffMerge, structuredPatch } from 'diff';
import {
  FilePatch,
  HexwrightError,
  PatchHunk,
  PatchProposal,
  UndoConflict,
  UndoResult
} from '@hexwright/contracts';
import { normalizeRelativePath, resolveWorkspacePath, sha256, WorkspaceFileSystem } from '@hexwright/runtime';
import { CheckpointEntry, CheckpointRecord, HexwrightStorage } from '@hexwright/storage';
import { OpenBufferInput } from './contextAssembler.js';

export interface ProposedEditInput {
  relativePath: string;
  kind?: 'modify' | 'create' | 'delete';
  content?: string;
  unifiedDiff?: string;
}

export interface ApplyProposalResult {
  proposal: PatchProposal;
  appliedFiles: Array<{ relativePath: string; content: string; hash: string; deleted?: boolean }>;
  conflicts: FilePatch[];
}

function buildHunksAndDiff(relativePath: string, originalContent: string, proposedContent: string): {
  unifiedDiff: string;
  hunks: PatchHunk[];
} {
  const norm = normalizeRelativePath(relativePath);
  const unifiedDiff = createTwoFilesPatch(
    `a/${norm}`,
    `b/${norm}`,
    originalContent,
    proposedContent,
    '',
    '',
    { context: 3 }
  );
  const parsed = structuredPatch(`a/${norm}`, `b/${norm}`, originalContent, proposedContent, '', '', { context: 3 });
  const hunks: PatchHunk[] = parsed.hunks.map((h, idx) => ({
    id: `hunk_${idx}_${h.oldStart}_${h.newStart}`,
    oldStart: h.oldStart,
    oldLines: h.oldLines,
    newStart: h.newStart,
    newLines: h.newLines,
    lines: h.lines,
    accepted: true
  }));
  return { unifiedDiff, hunks };
}

function applySelectedHunks(originalContent: string, hunks: PatchHunk[], acceptedIds?: Set<string>): string {
  const selected = acceptedIds ? hunks.filter((h) => acceptedIds.has(h.id)) : hunks.filter((h) => h.accepted);
  if (selected.length === 0) return originalContent;

  const patchLines = ['--- a/file', '+++ b/file'];
  for (const h of selected) {
    patchLines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    patchLines.push(...h.lines);
  }
  const result = applyUnifiedDiff(originalContent, patchLines.join('\n') + '\n');
  if (result === false) {
    throw new HexwrightError('FILE_CONFLICT', 'Selected hunks could not be cleanly applied to the base buffer.');
  }
  return result;
}

function threeWayMergeStrings(
  base: string,
  ours: string,
  theirs: string
): { merged: string; hasConflict: boolean } {
  if (ours === base) return { merged: theirs, hasConflict: false };
  if (theirs === base) return { merged: ours, hasConflict: false };
  if (ours === theirs) return { merged: ours, hasConflict: false };

  const structured = diffMerge(ours, theirs, base);
  let hasConflict = false;
  const outLines: string[] = [];

  for (const hunk of structured.hunks) {
    for (const line of hunk.lines) {
      if (typeof line === 'string') {
        outLines.push(line);
      } else {
        hasConflict = true;
        const conflictObj = line as { conflict: true; mine: string[]; theirs: string[] };
        outLines.push('<<<<<<< CURRENT (USER)');
        outLines.push(...conflictObj.mine);
        outLines.push('=======');
        outLines.push(...conflictObj.theirs);
        outLines.push('>>>>>>> AGENT');
      }
    }
  }

  // Fallback reconstruct when diffMerge returns hunks only for changed sections
  // Perform exact full-file merge using diff3-style line merge for guaranteed full content fidelity
  return fullThreeWayMerge(base, ours, theirs);
}

function fullThreeWayMerge(
  base: string,
  ours: string,
  theirs: string
): { merged: string; hasConflict: boolean } {
  if (ours === base) return { merged: theirs, hasConflict: false };
  if (theirs === base) return { merged: ours, hasConflict: false };
  if (ours === theirs) return { merged: ours, hasConflict: false };

  // Try applying the diff (base -> theirs) directly onto ours!
  // If non-overlapping, applyPatch cleanly preserves all edits in ours!
  const patchText = createTwoFilesPatch('a/file', 'b/file', base, theirs, '', '', { context: 2 });
  const applied = applyUnifiedDiff(ours, patchText, { fuzzFactor: 0 });
  if (applied !== false) {
    return { merged: applied, hasConflict: false };
  }

  // Overlapping changes detected -> produce explicit conflict markers for 3-way review
  const conflictDoc = [
    '<<<<<<< CURRENT (USER)',
    ours,
    '=======',
    theirs,
    '>>>>>>> INCOMING'
  ].join('\n');
  return { merged: conflictDoc, hasConflict: true };
}

export class PatchEngine {
  constructor(
    private readonly fs: WorkspaceFileSystem,
    private readonly storage: HexwrightStorage
  ) {}

  async createProposal(params: {
    runId: string;
    workspaceId: string;
    workspaceRoot: string;
    summary: string;
    source: 'tool_call' | 'text_patch';
    edits: ProposedEditInput[];
    openBuffers: OpenBufferInput[];
  }): Promise<PatchProposal> {
    const bufferMap = new Map(params.openBuffers.map((b) => [normalizeRelativePath(b.relativePath), b]));
    const files: FilePatch[] = [];

    for (const edit of params.edits) {
      const rel = normalizeRelativePath(edit.relativePath);
      const absPath = resolveWorkspacePath(params.workspaceRoot, rel);
      const openBuf = bufferMap.get(rel);

      let originalContent = '';
      let existed = false;
      if (openBuf) {
        originalContent = openBuf.content;
        existed = true;
      } else if (fsSync.existsSync(absPath)) {
        const read = await this.fs.readFile(params.workspaceRoot, rel);
        originalContent = read.content;
        existed = true;
      }

      let proposedContent = edit.content ?? '';
      let kind: FilePatch['kind'] = edit.kind ?? (existed ? 'modify' : 'create');

      if (edit.unifiedDiff && edit.content === undefined) {
        const applied = applyUnifiedDiff(originalContent, edit.unifiedDiff);
        if (applied === false) {
          throw new HexwrightError(
            'FILE_CONFLICT',
            `Proposed unified diff for "${rel}" did not match the current buffer.`
          );
        }
        proposedContent = applied;
      }

      if (kind === 'delete') {
        proposedContent = '';
      }

      const { unifiedDiff, hunks } = buildHunksAndDiff(rel, originalContent, proposedContent);
      files.push({
        relativePath: rel,
        kind,
        baseHash: existed ? sha256(originalContent) : null,
        baseBufferVersion: openBuf?.version ?? null,
        originalContent,
        proposedContent,
        unifiedDiff,
        hunks,
        hasConflict: false,
        conflictCurrentContent: null
      });
    }

    const proposal: PatchProposal = {
      id: `patch_${crypto.randomUUID()}`,
      runId: params.runId,
      workspaceId: params.workspaceId,
      summary: params.summary,
      source: params.source,
      status: 'pending',
      files,
      createdAt: new Date().toISOString(),
      appliedAt: null,
      undoneAt: null
    };

    this.storage.savePatchProposal(proposal);
    return proposal;
  }

  async applyProposal(params: {
    proposalId: string;
    workspaceRoot: string;
    acceptedHunkIds?: Record<string, string[]>;
    openBuffers: OpenBufferInput[];
    forceApplyOnConflict?: boolean;
    failAfterFileIndexForTest?: number;
  }): Promise<ApplyProposalResult> {
    const proposal = this.storage.getPatchProposal(params.proposalId);
    if (!proposal) {
      throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${params.proposalId}`);
    }

    const bufferMap = new Map(params.openBuffers.map((b) => [normalizeRelativePath(b.relativePath), b]));
    const plannedWrites: Array<{
      file: FilePatch;
      existedBefore: boolean;
      currentContent: string;
      finalContent: string;
    }> = [];
    const conflicts: FilePatch[] = [];

    // Phase 1: Validate every file against current buffer version / hash before touching disk
    for (const file of proposal.files) {
      const absPath = resolveWorkspacePath(params.workspaceRoot, file.relativePath);
      const openBuf = bufferMap.get(file.relativePath);

      let existedBefore = false;
      let currentContent = '';
      if (openBuf) {
        existedBefore = true;
        currentContent = openBuf.content;
      } else if (fsSync.existsSync(absPath)) {
        existedBefore = true;
        currentContent = (await this.fs.readFile(params.workspaceRoot, file.relativePath)).content;
      }

      const acceptedList = params.acceptedHunkIds?.[file.relativePath];
      const acceptedSet = acceptedList ? new Set(acceptedList) : undefined;
      const targetContent =
        file.kind === 'delete'
          ? ''
          : acceptedSet
            ? applySelectedHunks(file.originalContent, file.hunks, acceptedSet)
            : file.proposedContent;

      const currentHash = existedBefore ? sha256(currentContent) : null;
      const bufferChanged =
        (file.baseHash !== null && currentHash !== file.baseHash) ||
        (file.baseBufferVersion !== null && openBuf && openBuf.version !== file.baseBufferVersion && currentHash !== file.baseHash);

      if (bufferChanged && !params.forceApplyOnConflict) {
        const merged = threeWayMergeStrings(file.originalContent, currentContent, targetContent);
        if (merged.hasConflict) {
          file.hasConflict = true;
          file.conflictCurrentContent = currentContent;
          conflicts.push(file);
          continue;
        }
        plannedWrites.push({
          file,
          existedBefore,
          currentContent,
          finalContent: merged.merged
        });
      } else {
        file.hasConflict = false;
        file.conflictCurrentContent = null;
        plannedWrites.push({
          file,
          existedBefore,
          currentContent,
          finalContent: targetContent
        });
      }
    }

    if (conflicts.length > 0) {
      proposal.status = 'conflict';
      this.storage.savePatchProposal(proposal);
      return { proposal, appliedFiles: [], conflicts };
    }

    // Phase 2: Write WAL Checkpoint journal to SQLite BEFORE modifying any file on disk
    const checkpoint: CheckpointRecord = {
      id: `chk_${crypto.randomUUID()}`,
      proposalId: proposal.id,
      runId: proposal.runId,
      workspaceId: proposal.workspaceId,
      status: 'applying',
      entries: plannedWrites.map((w) => ({
        relativePath: w.file.relativePath,
        existedBefore: w.existedBefore,
        originalContent: w.existedBefore ? w.currentContent : null,
        applied: false
      })),
      createdAt: new Date().toISOString(),
      completedAt: null
    };
    this.storage.saveCheckpoint(checkpoint);

    // Phase 3: Apply edits sequentially; roll back cleanly on partial failure
    const appliedFiles: Array<{ relativePath: string; content: string; hash: string; deleted?: boolean }> = [];
    try {
      for (let i = 0; i < plannedWrites.length; i++) {
        const w = plannedWrites[i]!;
        if (params.failAfterFileIndexForTest !== undefined && i === params.failAfterFileIndexForTest) {
          throw new Error('Simulated crash during multi-file apply');
        }
        if (w.file.kind === 'delete') {
          await this.fs.deleteEntry(params.workspaceRoot, w.file.relativePath);
          appliedFiles.push({ relativePath: w.file.relativePath, content: '', hash: '', deleted: true });
        } else {
          const res = await this.fs.writeFile(params.workspaceRoot, w.file.relativePath, w.finalContent, { force: true });
          appliedFiles.push({ relativePath: w.file.relativePath, content: w.finalContent, hash: res.hash });
        }
        // Record actual applied content on the file patch so selective undo knows exact delta
        w.file.proposedContent = w.finalContent;
        w.file.originalContent = w.currentContent;
        const entry = checkpoint.entries[i];
        if (entry) entry.applied = true;
        this.storage.saveCheckpoint(checkpoint);
      }

      checkpoint.status = 'committed';
      checkpoint.completedAt = new Date().toISOString();
      this.storage.saveCheckpoint(checkpoint);

      proposal.status = params.acceptedHunkIds ? 'partially_applied' : 'applied';
      proposal.appliedAt = new Date().toISOString();
      this.storage.savePatchProposal(proposal);
      this.storage.recordApprovalDecision(proposal.runId, proposal.id, 'approved', 'proposal');

      return { proposal, appliedFiles, conflicts: [] };
    } catch (err) {
      // Automatic crash-safe rollback from journal
      await this.rollbackCheckpoint(checkpoint, params.workspaceRoot);
      throw new HexwrightError(
        'STORAGE_ERROR',
        `Multi-file apply failed and was safely rolled back from journal: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  async recoverPendingCheckpoints(workspaceId: string, workspaceRoot: string): Promise<CheckpointRecord[]> {
    const pending = this.storage.listPendingCheckpoints().filter((c) => c.workspaceId === workspaceId);
    const recovered: CheckpointRecord[] = [];
    for (const chk of pending) {
      await this.rollbackCheckpoint(chk, workspaceRoot);
      recovered.push(chk);
    }
    return recovered;
  }

  private async rollbackCheckpoint(checkpoint: CheckpointRecord, workspaceRoot: string): Promise<void> {
    for (const entry of [...checkpoint.entries].reverse()) {
      if (!entry.applied) continue;
      if (entry.existedBefore && entry.originalContent !== null) {
        await this.fs.writeFile(workspaceRoot, entry.relativePath, entry.originalContent, { force: true });
      } else if (!entry.existedBefore) {
        await this.fs.deleteEntry(workspaceRoot, entry.relativePath);
      }
    }
    checkpoint.status = 'rolled_back';
    checkpoint.completedAt = new Date().toISOString();
    this.storage.saveCheckpoint(checkpoint);
  }

  async undoProposal(params: {
    proposalId: string;
    workspaceRoot: string;
    openBuffers: OpenBufferInput[];
  }): Promise<UndoResult> {
    const proposal = this.storage.getPatchProposal(params.proposalId);
    if (!proposal) {
      throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${params.proposalId}`);
    }

    const checkpoint = this.storage.getCheckpointByProposal(proposal.id);
    const entryMap = new Map<string, CheckpointEntry>(
      (checkpoint?.entries ?? []).map((e) => [e.relativePath, e])
    );
    const bufferMap = new Map(params.openBuffers.map((b) => [normalizeRelativePath(b.relativePath), b]));

    const conflicts: UndoConflict[] = [];
    const restorations: Array<{ relativePath: string; content: string | null; deleteFile: boolean }> = [];

    for (const file of proposal.files) {
      const absPath = resolveWorkspacePath(params.workspaceRoot, file.relativePath);
      const openBuf = bufferMap.get(file.relativePath);
      const chkEntry = entryMap.get(file.relativePath);
      const existedBefore = chkEntry ? chkEntry.existedBefore : file.kind !== 'create';
      const originalBeforeAgent = chkEntry?.originalContent ?? file.originalContent;
      const agentAppliedContent = file.proposedContent;

      let currentContent = '';
      if (openBuf) {
        currentContent = openBuf.content;
      } else if (fsSync.existsSync(absPath)) {
        currentContent = (await this.fs.readFile(params.workspaceRoot, file.relativePath)).content;
      }

      if (!existedBefore) {
        if (currentContent === agentAppliedContent) {
          restorations.push({ relativePath: file.relativePath, content: null, deleteFile: true });
        } else {
          conflicts.push({
            relativePath: file.relativePath,
            baseContent: '',
            agentAppliedContent,
            currentContent,
            mergedContent: currentContent,
            hasConflict: true
          });
        }
        continue;
      }

      if (currentContent === agentAppliedContent) {
        restorations.push({ relativePath: file.relativePath, content: originalBeforeAgent, deleteFile: false });
        continue;
      }

      // User made edits AFTER Malvek applied its patch -> reverse 3-way merge
      // Base = agentAppliedContent, Ours = currentContent (user's edits), Theirs = originalBeforeAgent
      const reverseMerge = threeWayMergeStrings(agentAppliedContent, currentContent, originalBeforeAgent);
      if (reverseMerge.hasConflict) {
        conflicts.push({
          relativePath: file.relativePath,
          baseContent: originalBeforeAgent,
          agentAppliedContent,
          currentContent,
          mergedContent: reverseMerge.merged,
          hasConflict: true
        });
      } else {
        restorations.push({ relativePath: file.relativePath, content: reverseMerge.merged, deleteFile: false });
      }
    }

    if (conflicts.length > 0) {
      return { applied: false, restoredFiles: [], conflicts };
    }

    const restoredFiles: string[] = [];
    for (const r of restorations) {
      if (r.deleteFile) {
        await this.fs.deleteEntry(params.workspaceRoot, r.relativePath);
      } else if (r.content !== null) {
        await this.fs.writeFile(params.workspaceRoot, r.relativePath, r.content, { force: true });
      }
      restoredFiles.push(r.relativePath);
    }

    proposal.status = 'undone';
    proposal.undoneAt = new Date().toISOString();
    this.storage.savePatchProposal(proposal);
    return { applied: true, restoredFiles, conflicts: [] };
  }

  async applyResolvedFiles(params: {
    proposalId: string;
    workspaceRoot: string;
    resolvedFiles: Array<{ relativePath: string; content: string }>;
    markAs: 'applied' | 'undone';
  }): Promise<PatchProposal> {
    const proposal = this.storage.getPatchProposal(params.proposalId);
    if (!proposal) {
      throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${params.proposalId}`);
    }
    for (const rf of params.resolvedFiles) {
      await this.fs.writeFile(params.workspaceRoot, rf.relativePath, rf.content, { force: true });
    }
    proposal.status = params.markAs;
    if (params.markAs === 'applied') proposal.appliedAt = new Date().toISOString();
    if (params.markAs === 'undone') proposal.undoneAt = new Date().toISOString();
    for (const f of proposal.files) {
      f.hasConflict = false;
      f.conflictCurrentContent = null;
    }
    this.storage.savePatchProposal(proposal);
    return proposal;
  }

  rejectProposal(proposalId: string): PatchProposal {
    const proposal = this.storage.getPatchProposal(proposalId);
    if (!proposal) {
      throw new HexwrightError('VALIDATION_ERROR', `Patch proposal not found: ${proposalId}`);
    }
    proposal.status = 'rejected';
    this.storage.savePatchProposal(proposal);
    this.storage.recordApprovalDecision(proposal.runId, proposal.id, 'rejected', 'proposal');
    return proposal;
  }
}
