import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { applyPatch as applyUnifiedDiff, createTwoFilesPatch, parsePatch, structuredPatch } from 'diff';
import {
  FilePatch,
  HexwrightError,
  PatchHunk,
  PatchProposal,
  UndoConflict,
  UndoResult
} from '@hexwright/contracts';
import { findMatchingWorkspacePath, normalizeRelativePath, resolveWorkspacePath, sha256, WorkspaceFileSystem } from '@hexwright/runtime';
import { CheckpointEntry, CheckpointRecord, HexwrightStorage } from '@hexwright/storage';
import { OpenBufferInput } from './contextAssembler.js';

export interface SearchReplaceBlock {
  search: string;
  replace: string;
  replaceAll?: boolean;
}

export interface ProposedEditInput {
  relativePath: string;
  kind?: 'modify' | 'create' | 'delete';
  baseContentOverride?: string | null;
  content?: string;
  unifiedDiff?: string;
  searchReplaces?: SearchReplaceBlock[];
}

function applySearchReplaceBlocks(
  originalContent: string,
  blocks: SearchReplaceBlock[],
  relativePath: string
): string {
  const usesCrlf = originalContent.includes('\r\n');
  let working = originalContent.replace(/\r\n/g, '\n');

  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    const normSearch = blk.search.replace(/\r\n/g, '\n');
    const normReplace = blk.replace.replace(/\r\n/g, '\n');

    if (!normSearch) {
      throw new HexwrightError(
        'VALIDATION_ERROR',
        `Search block #${i + 1} for "${relativePath}" cannot be empty.`
      );
    }

    if (normSearch === normReplace) {
      throw new HexwrightError(
        'VALIDATION_ERROR',
        `Search block #${i + 1} for "${relativePath}" has identical old_string and new_string. You must provide the actual modified code in new_string.`
      );
    }

    // 1. Exact match
    if (working.includes(normSearch)) {
      if (blk.replaceAll) {
        working = working.split(normSearch).join(normReplace);
      } else {
        const idx = working.indexOf(normSearch);
        working = working.slice(0, idx) + normReplace + working.slice(idx + normSearch.length);
      }
      continue;
    }

    // 2. Line-trimmed whitespace-tolerant match (handles minor indentation differences cleanly)
    const origLines = working.split('\n');
    const searchLines = normSearch.split('\n');
    let matchStart = -1;
    for (let lineIdx = 0; lineIdx <= origLines.length - searchLines.length; lineIdx++) {
      let ok = true;
      for (let j = 0; j < searchLines.length; j++) {
        if ((origLines[lineIdx + j] ?? '').trim() !== (searchLines[j] ?? '').trim()) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchStart = lineIdx;
        break;
      }
    }

    if (matchStart >= 0) {
      const origIndent = (origLines[matchStart]?.match(/^\s*/) ?? [''])[0] ?? '';
      const searchIndent = (searchLines[0]?.match(/^\s*/) ?? [''])[0] ?? '';
      let replaceLines = normReplace.split('\n');
      if (origIndent.length > searchIndent.length && origIndent.startsWith(searchIndent)) {
        const extraIndent = origIndent.slice(searchIndent.length);
        replaceLines = replaceLines.map((l) => (l.trim().length > 0 ? extraIndent + l : l));
      }
      origLines.splice(matchStart, searchLines.length, ...replaceLines);
      working = origLines.join('\n');
      continue;
    }

    // 3. Strip accidental line-number prefixes ("6: ...") copied by local models from numbered context excerpts
    const stripLineNums = (text: string): string => text.replace(/(^|\n)\s*\d+:\s?/g, '$1');
    const strippedSearch = stripLineNums(normSearch);
    if (strippedSearch !== normSearch && strippedSearch.trim().length > 0) {
      const strippedReplace = stripLineNums(normReplace);
      const strippedSearchLines = strippedSearch.split('\n');
      let strippedMatchStart = -1;
      for (let lineIdx = 0; lineIdx <= origLines.length - strippedSearchLines.length; lineIdx++) {
        let ok = true;
        for (let j = 0; j < strippedSearchLines.length; j++) {
          if ((origLines[lineIdx + j] ?? '').trim() !== (strippedSearchLines[j] ?? '').trim()) {
            ok = false;
            break;
          }
        }
        if (ok) {
          strippedMatchStart = lineIdx;
          break;
        }
      }
      if (strippedMatchStart >= 0) {
        const origIndent = (origLines[strippedMatchStart]?.match(/^\s*/) ?? [''])[0] ?? '';
        const searchIndent = (strippedSearchLines[0]?.match(/^\s*/) ?? [''])[0] ?? '';
        let replaceLines = strippedReplace.split('\n');
        if (origIndent.length > searchIndent.length && origIndent.startsWith(searchIndent)) {
          const extraIndent = origIndent.slice(searchIndent.length);
          replaceLines = replaceLines.map((l) => (l.trim().length > 0 ? extraIndent + l : l));
        }
        origLines.splice(strippedMatchStart, strippedSearchLines.length, ...replaceLines);
        working = origLines.join('\n');
        continue;
      }
    }

    // 4. Ellipsis-aware matching (e.g. models outputting "..." or "// ..." inside old_string to represent skipped code)
    const ellipsisPattern = /(?:^|\n)\s*(?:\/\/\s*|\/\*\s*|#\s*|<!--\s*)?\.\.\.(?:\s*\*\/|\s*-->)?\s*(?:\n|$)/;
    if (ellipsisPattern.test(normSearch)) {
      const parts = normSearch.split(ellipsisPattern);
      if (parts.length === 2 && parts[0]!.trim().length > 0 && parts[1]!.trim().length > 0) {
        const headLines = stripLineNums(parts[0]!).trimEnd().split('\n');
        const tailLines = stripLineNums(parts[1]!).trimStart().split('\n');
        let headIdx = -1;
        for (let l = 0; l <= origLines.length - headLines.length; l++) {
          let matchesHead = true;
          for (let j = 0; j < headLines.length; j++) {
            if ((origLines[l + j] ?? '').trim() !== (headLines[j] ?? '').trim()) {
              matchesHead = false;
              break;
            }
          }
          if (matchesHead) {
            headIdx = l;
            break;
          }
        }
        if (headIdx >= 0) {
          let tailIdx = -1;
          const searchStart = headIdx + headLines.length;
          for (let l = searchStart; l <= origLines.length - tailLines.length; l++) {
            let matchesTail = true;
            for (let j = 0; j < tailLines.length; j++) {
              if ((origLines[l + j] ?? '').trim() !== (tailLines[j] ?? '').trim()) {
                matchesTail = false;
                break;
              }
            }
            if (matchesTail) {
              tailIdx = l;
              break;
            }
          }
          if (tailIdx >= 0 && tailIdx - headIdx <= 120) {
            const replaceLines = stripLineNums(normReplace).split('\n');
            origLines.splice(headIdx, (tailIdx + tailLines.length) - headIdx, ...replaceLines);
            working = origLines.join('\n');
            continue;
          }
        }
      }
    }

    // 5. Multi-line Anchor matching (handles non-contiguous lines copied with omitted middle lines, e.g. L3 and L6)
    const searchCleanLines = (strippedSearch !== normSearch ? strippedSearch : normSearch)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (searchCleanLines.length >= 2) {
      const firstAnchor = searchCleanLines[0]!;
      const lastAnchor = searchCleanLines[searchCleanLines.length - 1]!;
      const candidateMatches: Array<{ start: number; end: number }> = [];

      for (let l = 0; l < origLines.length; l++) {
        if ((origLines[l] ?? '').trim() === firstAnchor) {
          const maxLookahead = Math.min(origLines.length - 1, l + 80);
          for (let m = l + 1; m <= maxLookahead; m++) {
            if ((origLines[m] ?? '').trim() === lastAnchor) {
              candidateMatches.push({ start: l, end: m });
            }
          }
        }
      }

      if (candidateMatches.length === 1) {
        const { start, end } = candidateMatches[0]!;
        const origIndent = (origLines[start]?.match(/^\s*/) ?? [''])[0] ?? '';
        const searchIndent = (searchLines[0]?.match(/^\s*/) ?? [''])[0] ?? '';
        let replaceLines = stripLineNums(normReplace).split('\n');
        if (origIndent.length > searchIndent.length && origIndent.startsWith(searchIndent)) {
          const extraIndent = origIndent.slice(searchIndent.length);
          replaceLines = replaceLines.map((l) => (l.trim().length > 0 ? extraIndent + l : l));
        }
        origLines.splice(start, end - start + 1, ...replaceLines);
        working = origLines.join('\n');
        continue;
      }
    }

    const symbolHints = origLines
      .map((line, idx) => ({ line: line.trim(), num: idx + 1 }))
      .filter(({ line }) => /^(?:def |async def |class |export |function |const |interface |type )/.test(line))
      .slice(0, 12)
      .map(({ line, num }) => `L${num}: ${line.slice(0, 90)}`)
      .join(' | ');
    const hintSuffix = symbolHints ? ` Actual definitions in file: ${symbolHints}.` : '';

    throw new HexwrightError(
      'FILE_CONFLICT',
      `Could not find target snippet in "${relativePath}" for edit block #${i + 1}. Call read_file to inspect exact current lines before retrying.${hintSuffix}`
    );
  }

  return usesCrlf ? working.replace(/\n/g, '\r\n') : working;
}

function applyFuzzyDiffAsSearchReplace(original: string, diffText: string, relPath: string): string | false {
  const hunkMatches = [...diffText.matchAll(/@@[^\n]*@@\r?\n([\s\S]*?)(?=(?:@@[^\n]*@@|\r?\n---|\r?\ndiff --git|$))/g)];
  if (hunkMatches.length === 0) return false;

  let working = original;
  for (const hm of hunkMatches) {
    const hunkBody = hm[1] ?? '';
    const lines = hunkBody.split(/\r?\n/);
    const searchLines: string[] = [];
    const replaceLines: string[] = [];
    for (const l of lines) {
      if (l.startsWith('---') || l.startsWith('+++') || l.startsWith('\\')) continue;
      if (l.startsWith('-')) {
        searchLines.push(l.slice(1));
      } else if (l.startsWith('+')) {
        replaceLines.push(l.slice(1));
      } else if (l.startsWith(' ')) {
        searchLines.push(l.slice(1));
        replaceLines.push(l.slice(1));
      }
    }
    const search = searchLines.join('\n');
    const replace = replaceLines.join('\n');
    if (!search || search === replace) continue;

    try {
      working = applySearchReplaceBlocks(working, [{ search, replace }], relPath);
    } catch {
      const pureSearch = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.slice(1)).join('\n');
      const pureReplace = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
      if (pureSearch && pureSearch !== pureReplace) {
        try {
          working = applySearchReplaceBlocks(working, [{ search: pureSearch, replace: pureReplace }], relPath);
        } catch {
          return false;
        }
      } else {
        return false;
      }
    }
  }
  return working !== original ? working : false;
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

  // Apply the exact delta (base -> theirs) onto ours with zero fuzz so non-overlapping
  // human edits are preserved cleanly, while overlapping lines trigger 3-way conflict review.
  const patchText = createTwoFilesPatch('a/file', 'b/file', base, theirs, '', '', { context: 2 });
  const applied = applyUnifiedDiff(ours, patchText, { fuzzFactor: 0 });
  if (applied !== false) {
    return { merged: applied, hasConflict: false };
  }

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

    const bufferPaths = params.openBuffers.map((b) => b.relativePath);

    for (const edit of params.edits) {
      const rel = findMatchingWorkspacePath(params.workspaceRoot, edit.relativePath, bufferPaths);
      edit.relativePath = rel;
      const absPath = resolveWorkspacePath(params.workspaceRoot, rel);
      const openBuf = bufferMap.get(rel) ?? bufferMap.get(normalizeRelativePath(edit.relativePath));

      let originalContent = '';
      let existed = false;
      if (edit.baseContentOverride !== undefined) {
        originalContent = edit.baseContentOverride ?? '';
        existed = edit.baseContentOverride !== null;
      } else if (openBuf) {
        originalContent = openBuf.content;
        existed = true;
      } else if (fsSync.existsSync(absPath)) {
        const read = await this.fs.readFile(params.workspaceRoot, rel);
        originalContent = read.content;
        existed = true;
      }

      let proposedContent = edit.content ?? '';
      let kind: FilePatch['kind'] = edit.kind ?? (existed ? 'modify' : 'create');

      if (edit.searchReplaces && edit.searchReplaces.length > 0 && edit.content === undefined) {
        if (!existed) {
          throw new HexwrightError(
            'VALIDATION_ERROR',
            `Cannot apply search/replace edit to non-existent file "${rel}". Use write_file to create it first.`
          );
        }
        proposedContent = applySearchReplaceBlocks(originalContent, edit.searchReplaces, rel);
        kind = 'modify';
      } else if (edit.unifiedDiff && edit.content === undefined) {
        let matchingDiff: ReturnType<typeof parsePatch>[number] | undefined;
        try {
          const parsedDiffs = parsePatch(edit.unifiedDiff);
          matchingDiff =
            parsedDiffs.find((d) => {
              const candidate = normalizeRelativePath(
                (d.newFileName ?? d.oldFileName ?? '').replace(/^[ab]\//, '')
              );
              return candidate === rel;
            }) ?? parsedDiffs[0];
        } catch {
          // parsePatch can throw on LLM-hallucinated hunk line count headers
        }
        let applied = matchingDiff ? applyUnifiedDiff(originalContent, matchingDiff) : false;
        if (applied === false) {
          applied = applyFuzzyDiffAsSearchReplace(originalContent, edit.unifiedDiff, rel);
        }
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
      if (kind === 'modify' && existed && originalContent === proposedContent && params.source === 'tool_call') {
        throw new HexwrightError(
          'VALIDATION_ERROR',
          `The proposed edit for "${rel}" produced no changes to the file. Ensure new_string contains modified code that differs from the existing content.`
        );
      }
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

      const allHunksAccepted =
        !params.acceptedHunkIds ||
        proposal.files.every((f) => {
          const accepted = params.acceptedHunkIds?.[f.relativePath];
          if (!accepted) return true;
          const set = new Set(accepted);
          return f.hunks.every((h) => set.has(h.id));
        });
      proposal.status = allHunksAccepted ? 'applied' : 'partially_applied';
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
