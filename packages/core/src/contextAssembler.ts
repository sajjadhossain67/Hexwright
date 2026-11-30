import crypto from 'node:crypto';
import {
  ContextItem,
  ContextPreview,
  EditorSelection,
  ProviderProfile,
  WorkspaceSettings
} from '@hexwright/contracts';
import { buildIgnoreMatcher, normalizeRelativePath, WorkspaceFileSystem } from '@hexwright/runtime';

export interface OpenBufferInput {
  relativePath: string;
  content: string;
  version: number;
  isDirty: boolean;
}

export interface AssembleContextInput {
  workspace: WorkspaceSettings;
  profile: ProviderProfile | null;
  modelId: string | null;
  endpointUrl: string;
  prompt: string;
  selection?: EditorSelection | null;
  referencedFiles: string[];
  pinnedFiles: string[];
  excludedFiles: string[];
  openBuffers: OpenBufferInput[];
  previousTurnsCount: number;
  sessionWasLocalOnly: boolean;
}

export interface AssembledContextResult {
  preview: ContextPreview;
  renderedContextText: string;
}

interface CandidateChunk {
  item: ContextItem;
  rendered: string;
  priority: number;
}

const BINARY_FILE_EXTENSIONS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp4', '.mp3', '.wav', '.ogg', '.webm', '.avi', '.mov',
  '.sqlite', '.sqlite3', '.db', '.pyc', '.pyo', '.class', '.jar', '.wasm'
]);

function isBinaryFilePath(relPath: string): boolean {
  const dotIdx = relPath.lastIndexOf('.');
  if (dotIdx < 0) return false;
  return BINARY_FILE_EXTENSIONS.has(relPath.slice(dotIdx).toLowerCase());
}

function isLikelyBinaryContent(content: string): boolean {
  if (!content) return false;
  if (content.startsWith('%PDF-')) return true;
  const sample = content.slice(0, 2048);
  return sample.includes('\0');
}

export class ContextAssembler {
  constructor(private readonly fs: WorkspaceFileSystem) {}

  async assemble(input: AssembleContextInput): Promise<AssembledContextResult> {
    const contextTokens = input.profile?.capabilities.contextSize ?? 32768;
    // Reserve ~40% of context window for conversation turns, system instructions, and completion
    const budgetChars = Math.max(4000, Math.floor(contextTokens * 3.2 * 0.6));

    const excludedSet = new Set(input.excludedFiles.map(normalizeRelativePath));
    const pinnedSet = new Set(input.pinnedFiles.map(normalizeRelativePath));
    const isIgnored = buildIgnoreMatcher(input.workspace.rootPath, input.workspace.excludedPaths);
    const bufferMap = new Map(input.openBuffers.map((b) => [normalizeRelativePath(b.relativePath), b]));

    const excludedByRules: string[] = [];
    const candidates: CandidateChunk[] = [];
    const seenPaths = new Set<string>();

    // 1. Project instructions
    if (input.workspace.instructions.trim().length > 0) {
      const rendered = `## Workspace Instructions\n${input.workspace.instructions.trim()}`;
      candidates.push({
        priority: 0,
        rendered,
        item: {
          id: `ctx_instr`,
          kind: 'instructions',
          pinned: true,
          estimatedChars: rendered.length,
          reason: 'Workspace project instructions'
        }
      });
    }

    // 2. Active editor selection (always pinned)
    if (input.selection && input.selection.selectedText.trim().length > 0) {
      const rel = normalizeRelativePath(input.selection.relativePath);
      const buf = bufferMap.get(rel);
      const numbered = input.selection.selectedText
        .split(/\r?\n/)
        .map((line, i) => `${input.selection!.startLine + i}: ${line}`)
        .join('\n');
      const rendered = `## Selected Code: ${rel}:${input.selection.startLine}-${input.selection.endLine}${buf?.isDirty ? ` (unsaved v${buf.version})` : ''}\n\`\`\`\n${numbered}\n\`\`\``;
      candidates.push({
        priority: 1,
        rendered,
        item: {
          id: `ctx_sel_${rel}`,
          kind: 'selection',
          relativePath: rel,
          startLine: input.selection.startLine,
          endLine: input.selection.endLine,
          bufferVersion: buf?.version,
          isDirty: buf?.isDirty,
          pinned: true,
          estimatedChars: rendered.length,
          reason: 'Pinned active editor selection'
        }
      });
    }

    // Helper to add a file chunk
    const addFile = async (
      rawRel: string,
      kind: 'referenced_file' | 'open_file',
      pinned: boolean,
      priority: number,
      reason: string
    ) => {
      const rel = normalizeRelativePath(rawRel);
      if (!rel || seenPaths.has(rel)) return;
      if (excludedSet.has(rel) || isIgnored(rel) || (!pinned && isBinaryFilePath(rel))) {
        excludedByRules.push(rel);
        return;
      }
      seenPaths.add(rel);

      const buf = bufferMap.get(rel);
      let content: string;
      let version: number | undefined;
      let isDirty = false;
      if (buf) {
        content = buf.content;
        version = buf.version;
        isDirty = buf.isDirty;
      } else {
        try {
          const read = await this.fs.readFile(input.workspace.rootPath, rel);
          content = read.content;
        } catch {
          return;
        }
      }

      if (!pinned && isLikelyBinaryContent(content)) {
        excludedByRules.push(rel);
        return;
      }

      const maxNonPinnedFileChars = Math.max(4000, Math.floor(budgetChars * 0.35));
      let displayContent = content;
      let truncatedNote = '';
      if (!pinned && displayContent.length > maxNonPinnedFileChars) {
        displayContent = displayContent.slice(0, maxNonPinnedFileChars);
        truncatedNote = `\n... [truncated ${content.length - maxNonPinnedFileChars} chars — use read_file(path="${rel}", start_line=..., end_line=...) to inspect the rest]`;
      }

      const numbered = displayContent
        .split(/\r?\n/)
        .map((line, idx) => `${idx + 1}: ${line}`)
        .join('\n');
      const rendered = `## File: ${rel}${isDirty ? ` (unsaved buffer v${version})` : ''}\n\`\`\`\n${numbered}${truncatedNote}\n\`\`\``;
      candidates.push({
        priority,
        rendered,
        item: {
          id: `ctx_${crypto.createHash('md5').update(rel).digest('hex').slice(0, 8)}`,
          kind,
          relativePath: rel,
          bufferVersion: version,
          isDirty,
          pinned,
          estimatedChars: rendered.length,
          reason
        }
      });
    };

    // 3. Pinned files
    for (const rel of pinnedSet) {
      await addFile(rel, 'referenced_file', true, 2, 'Pinned by developer');
    }

    // 4. Explicitly referenced files
    for (const rel of input.referencedFiles) {
      await addFile(rel, 'referenced_file', pinnedSet.has(normalizeRelativePath(rel)), 3, 'Referenced in composer');
    }

    // 5. Open buffers (prioritize dirty buffers first)
    const sortedOpen = [...input.openBuffers].sort((a, b) => Number(b.isDirty) - Number(a.isDirty));
    for (const buf of sortedOpen) {
      await addFile(
        buf.relativePath,
        'open_file',
        pinnedSet.has(normalizeRelativePath(buf.relativePath)),
        buf.isDirty ? 4 : 5,
        buf.isDirty ? `Open unsaved editor buffer (v${buf.version})` : 'Open editor tab'
      );
    }

    // 6. Workspace File Tree Overview + Filename Matches (e.g. PRD, PLAN, README, entrypoints)
    const keywords = this.extractKeywords(input.prompt);
    try {
      const allFiles = (await this.fs.listAllFiles(input.workspace.rootPath, [...input.workspace.excludedPaths, ...input.excludedFiles]))
        .map(normalizeRelativePath)
        .filter((f) => !excludedSet.has(f) && !isIgnored(f));

      if (allFiles.length > 0) {
        let treeSampleFiles = allFiles;
        if (allFiles.length > 400) {
          const byTopDir = new Map<string, string[]>();
          for (const f of allFiles) {
            const top = f.includes('/') ? f.split('/')[0]! : '.';
            const list = byTopDir.get(top) ?? [];
            list.push(f);
            byTopDir.set(top, list);
          }
          const perDirQuota = Math.max(20, Math.floor(400 / byTopDir.size));
          treeSampleFiles = [];
          for (const list of byTopDir.values()) {
            treeSampleFiles.push(...list.slice(0, perDirQuota));
          }
        }
        const treeSample = treeSampleFiles.join('\n');
        const renderedTree = `## Workspace File Tree (${allFiles.length} files)\n\`\`\`\n${treeSample}${allFiles.length > treeSampleFiles.length ? '\n...(truncated)' : ''}\n\`\`\``;
        candidates.push({
          priority: 1.5,
          rendered: renderedTree,
          item: {
            id: 'ctx_workspace_tree',
            kind: 'instructions',
            pinned: false,
            estimatedChars: renderedTree.length,
            reason: `Workspace file map (${treeSampleFiles.length} paths)`
          }
        });

        // Match prompt keywords against filenames (e.g. "prd" -> "PRD-extracted.txt", "plan" -> "PLAN.md")
        const lowerKws = keywords.map((k) => k.toLowerCase());
        const filenameMatches = allFiles.filter((rel) => {
          const base = rel.split('/').pop()?.toLowerCase() ?? '';
          if (base.endsWith('.pdf') || base.endsWith('.png') || base.endsWith('.jpg') || base.endsWith('.exe')) return false;
          return lowerKws.some((kw) => base.includes(kw) || rel.toLowerCase().includes(kw));
        });

        for (const matchedFile of filenameMatches.slice(0, 4)) {
          await addFile(matchedFile, 'referenced_file', false, 2.5, 'Filename matched prompt keyword');
        }
      }
    } catch {
      // ignore file list error
    }

    // 7. Relevant repository content matches from prompt keywords (best-effort)
    for (const kw of keywords.slice(0, 3)) {
      const matches = await this.fs.searchProject(input.workspace.rootPath, kw, {
        maxResults: 8,
        excludedPaths: [...input.workspace.excludedPaths, ...input.excludedFiles]
      });
      const uniqueMatchFiles = [...new Set(matches.map((m) => m.relativePath))].filter((p) => !seenPaths.has(p));
      for (const rel of uniqueMatchFiles.slice(0, 2)) {
        const snippetLines = matches
          .filter((m) => m.relativePath === rel)
          .slice(0, 4)
          .map((m) => `${m.line}: ${m.lineText}`)
          .join('\n');
        const rendered = `## Repository Match (${kw}): ${rel}\n\`\`\`\n${snippetLines}\n\`\`\``;
        candidates.push({
          priority: 6,
          rendered,
          item: {
            id: `ctx_match_${rel}_${kw}`,
            kind: 'search_match',
            relativePath: rel,
            pinned: false,
            estimatedChars: rendered.length,
            reason: `Matched prompt keyword "${kw}"`
          }
        });
      }
    }

    // Sort by pinned first, then priority
    candidates.sort((a, b) => {
      if (a.item.pinned !== b.item.pinned) return a.item.pinned ? -1 : 1;
      return a.priority - b.priority;
    });

    const included: ContextItem[] = [];
    const dropped: ContextItem[] = [];
    const includedParts: string[] = [];
    let totalChars = 0;
    let pinnedOverflowed = false;

    for (const c of candidates) {
      if (c.item.pinned) {
        included.push(c.item);
        includedParts.push(c.rendered);
        totalChars += c.item.estimatedChars;
        if (totalChars > budgetChars) {
          pinnedOverflowed = true;
        }
        continue;
      }

      if (totalChars + c.item.estimatedChars <= budgetChars) {
        included.push(c.item);
        includedParts.push(c.rendered);
        totalChars += c.item.estimatedChars;
      } else {
        dropped.push({
          ...c.item,
          reason: `${c.item.reason} (dropped: exceeds ${budgetChars.toLocaleString()} char context budget)`
        });
      }
    }

    const isLocal = input.profile?.isLocal ?? true;
    const switchingFromLocalToHosted = input.sessionWasLocalOnly && !isLocal;

    return {
      preview: {
        included,
        dropped,
        excludedByRules: [...new Set(excludedByRules)],
        totalChars,
        budgetChars,
        overflowed: dropped.length > 0 || pinnedOverflowed,
        pinnedOverflowed,
        destination: {
          profileId: input.profile?.id ?? null,
          providerName: input.profile?.displayName ?? 'No provider selected',
          modelId: input.modelId ?? input.profile?.modelId ?? '(none)',
          endpointUrl: input.endpointUrl || input.profile?.baseUrl || '(local)',
          isLocal
        },
        conversationTurnsIncluded: input.previousTurnsCount,
        switchingFromLocalToHosted
      },
      renderedContextText: includedParts.join('\n\n')
    };
  }

  private extractKeywords(prompt: string): string[] {
    const stop = new Set([
      'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'have', 'please',
      'explain', 'fix', 'bug', 'test', 'code', 'file', 'files', 'function', 'make', 'update',
      'change', 'what', 'does', 'edit', 'add', 'level', 'per', 'according', 'grade', 'ready'
    ]);
    const tokens = prompt
      .replace(/[^A-Za-z0-9_.-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !stop.has(t.toLowerCase()));
    return [...new Set(tokens)];
  }
}
