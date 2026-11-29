import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Command,
  FolderOpen,
  Inbox,
  Maximize2,
  Moon,
  PanelRight,
  Search,
  Settings,
  Sparkles,
  Sun,
  WifiOff
} from 'lucide-react';
import {
  AgentMode,
  AppPreferences,
  AppPreferencesSchema,
  ContextPreview,
  DiagnosticItem,
  DocumentSymbol,
  EditorBuffer,
  EditorSelection,
  FileNode,
  GitBranchInfo,
  GitCommitEntry,
  GitRepoState,
  ImageAttachment,
  LocalRuntimeStatus,
  MessageRecord,
  PatchProposal,
  ProjectSearchMatch,
  ProviderProfile,
  RewindPreview,
  RunRecord,
  SessionRecord,
  SymbolLocation,
  TaskExecutionResult,
  ToolCallLog,
  WorkbenchEvent,
  WorkspaceSettings
} from '@hexwright/contracts';
import { ipc } from './lib/ipc';
import { ExplorerPanel } from './components/ExplorerPanel';
import { ActiveConflictReview, EditorPane } from './components/EditorPane';
import { TerminalPanel } from './components/TerminalPanel';
import { MalvekPanel } from './components/MalvekPanel';
import { SettingsModal } from './components/SettingsModal';
import { CommandPalette, PaletteAction } from './components/CommandPalette';
import { QuickOpenModal } from './components/QuickOpenModal';
import { AgentManagerModal } from './components/AgentManagerModal';

function flattenFileTree(nodes: FileNode[]): string[] {
  const out: string[] = [];
  const walk = (list: FileNode[]) => {
    for (const n of list) {
      if (n.type === 'file') out.push(n.relativePath);
      else if (n.children) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

export const App: React.FC = () => {
  const [preferences, setPreferences] = useState<AppPreferences>(() => AppPreferencesSchema.parse({}));
  const [vaultBackend, setVaultBackend] = useState('electron-safe-storage');
  const [isolationNote, setIsolationNote] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceSettings | null>(null);
  const [recentWorkspaces, setRecentWorkspaces] = useState<WorkspaceSettings[]>([]);
  const [leftWidth, setLeftWidth] = useState(268);
  const [rightWidth, setRightWidth] = useState(392);
  const [bottomHeight, setBottomHeight] = useState(224);
  const [tree, setTree] = useState<FileNode[]>([]);
  const [buffers, setBuffers] = useState<EditorBuffer[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [splitPath, setSplitPath] = useState<string | null>(null);
  const [selection, setSelection] = useState<EditorSelection | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [symbols, setSymbols] = useState<DocumentSymbol[]>([]);
  const [references, setReferences] = useState<SymbolLocation[]>([]);
  const [searchResults, setSearchResults] = useState<ProjectSearchMatch[]>([]);
  const [gitState, setGitState] = useState<GitRepoState | null>(null);
  const [gitBranches, setGitBranches] = useState<GitBranchInfo[]>([]);
  const [gitLog, setGitLog] = useState<GitCommitEntry[]>([]);
  const [gitDiffPreview, setGitDiffPreview] = useState<{ title: string; diff: string } | null>(null);
  const [jumpTarget, setJumpTarget] = useState<{ relativePath: string; line: number; column?: number; nonce: number } | null>(null);
  const [quickOpenMode, setQuickOpenMode] = useState<'files' | 'symbols' | null>(null);
  const [inlineEditOpen, setInlineEditOpen] = useState(false);
  const [minimapEnabled, setMinimapEnabled] = useState(true);
  const [zenMode, setZenMode] = useState(false);
  const [cursorPos, setCursorPos] = useState<{ line: number; column: number } | null>(null);

  const [profiles, setProfiles] = useState<ProviderProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [localRuntimeStatus, setLocalRuntimeStatus] = useState<LocalRuntimeStatus | null>(null);

  const [agentOpen, setAgentOpen] = useState(true);
  const [agentMode, setAgentMode] = useState<AgentMode>('build');
  const [autoSave, setAutoSave] = useState(false);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [toolCallsByRun, setToolCallsByRun] = useState<Record<string, ToolCallLog[]>>({});
  const [proposals, setProposals] = useState<PatchProposal[]>([]);
  const [activeRun, setActiveRun] = useState<RunRecord | null>(null);
  const [streamingText, setStreamingText] = useState('');
  const pendingStreamTextRef = useRef('');
  const streamFrameRef = useRef<number | null>(null);
  const [prompt, setPrompt] = useState('');
  const [pinnedFiles, setPinnedFiles] = useState<string[]>([]);
  const [excludedFiles, setExcludedFiles] = useState<string[]>([]);
  const [attachedImages, setAttachedImages] = useState<ImageAttachment[]>([]);
  const [rewindPreview, setRewindPreview] = useState<RewindPreview | null>(null);
  const [contextPreview, setContextPreview] = useState<ContextPreview | null>(null);
  const [reviewingProposal, setReviewingProposal] = useState<PatchProposal | null>(null);
  const [conflictReview, setConflictReview] = useState<ActiveConflictReview | null>(null);
  const [taskRuns, setTaskRuns] = useState<TaskExecutionResult[]>([]);
  const [recoveryInterruptedRuns, setRecoveryInterruptedRuns] = useState<RunRecord[]>([]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [agentManagerOpen, setAgentManagerOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'models' | 'local' | 'workspace' | 'appearance'>('models');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [vimStatus, setVimStatus] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const terminalEventStreamRef = useRef<((terminalId: string, data: string) => void) | null>(null);
  const buffersRef = useRef<EditorBuffer[]>(buffers);
  buffersRef.current = buffers;
  const workspaceRef = useRef<WorkspaceSettings | null>(workspace);
  workspaceRef.current = workspace;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4500);
  }, []);

  // Apply Liquid Glass theme & high-contrast attribute to document root
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', preferences.theme);
    document.documentElement.setAttribute('data-high-contrast', String(preferences.highContrast));
    document.title = preferences.branding.ideName;
  }, [preferences.theme, preferences.highContrast, preferences.branding.ideName]);

  const refreshProviders = useCallback(async () => {
    const res = await ipc.listProviders();
    setProfiles(res.profiles);
    setSelectedProfileId((cur) => {
      if (cur && res.profiles.some((p) => p.id === cur)) return cur;
      const first = res.profiles[0];
      if (first) {
        setSelectedModelId(first.modelId);
        return first.id;
      }
      return null;
    });
  }, []);

  const refreshWorkspaceData = useCallback(async (ws: WorkspaceSettings) => {
    const [nextTree, nextGit, nextBranches, nextLog, nextSessions, nextTasks] = await Promise.all([
      ipc.listTree(ws.id),
      ipc.gitStatus(ws.id),
      ipc.gitBranches(ws.id).catch(() => []),
      ipc.gitLog(ws.id, 15).catch(() => []),
      ipc.listSessions(ws.id),
      ipc.listTasks(ws.id)
    ]);
    setTree(nextTree);
    setGitState(nextGit);
    setGitBranches(nextBranches);
    setGitLog(nextLog);
    setSessions(nextSessions);
    setTaskRuns(nextTasks);
  }, []);

  const loadSession = useCallback(async (sessionId: string) => {
    const bundle = await ipc.getSession(sessionId);
    setActiveSessionId(bundle.session.id);
    setMessages(bundle.messages);
    setRuns(bundle.runs);
    setToolCallsByRun(bundle.toolCallsByRun);
    setProposals(bundle.proposals);
  }, []);

  const openWorkspaceByPath = useCallback(
    async (rootPath: string) => {
      const { workspace: ws, recoveredCheckpoints } = await ipc.openWorkspace(rootPath);
      setWorkspace(ws);
      setBuffers([]);
      setActivePath(null);
      setSplitPath(null);
      setSelection(null);
      setReviewingProposal(null);
      setConflictReview(null);
      setGitDiffPreview(null);
      setActiveSessionId(null);
      setMessages([]);
      setRuns([]);
      setProposals([]);

      if (ws.providerProfileId) {
        setSelectedProfileId(ws.providerProfileId);
        if (ws.modelId) setSelectedModelId(ws.modelId);
      }
      await refreshWorkspaceData(ws);
      const list = await ipc.listSessions(ws.id);
      if (list[0]) {
        await loadSession(list[0].id);
      }
      if (recoveredCheckpoints > 0) {
        showToast(`Recovered ${recoveredCheckpoints} interrupted patch checkpoint(s) cleanly.`);
      }
    },
    [refreshWorkspaceData, loadSession, showToast]
  );

  // Initial bootstrap
  useEffect(() => {
    let mounted = true;
    const init = async () => {
      try {
        const [boot, rec, localStatus] = await Promise.all([
          ipc.getPreferences(),
          ipc.getRecoveryState(),
          ipc.getLocalRuntimeStatus()
        ]);
        if (!mounted) return;
        setPreferences(boot.preferences);
        setVaultBackend(boot.vaultBackend);
        setIsolationNote(boot.isolationInfo.note);
        setRecoveryInterruptedRuns(rec.interruptedRuns);
        setLocalRuntimeStatus(localStatus);
        await refreshProviders();

        const recent = await ipc.listWorkspaces();
        setRecentWorkspaces(recent);
        if (recent[0]) {
          await openWorkspaceByPath(recent[0].rootPath);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    };
    void init();
    return () => {
      mounted = false;
    };
  }, [refreshProviders, openWorkspaceByPath, showToast]);

  // Subscribe to real-time backend IPC event stream
  useEffect(() => {
    const unsubscribe = ipc.onEvent((event: WorkbenchEvent) => {
      if (event.type === 'terminal_data') {
        terminalEventStreamRef.current?.(event.terminalId, event.data);
      } else if (event.type === 'run_delta') {
        pendingStreamTextRef.current += event.delta;
        if (streamFrameRef.current === null) {
          streamFrameRef.current = window.requestAnimationFrame(() => {
            const chunk = pendingStreamTextRef.current;
            pendingStreamTextRef.current = '';
            streamFrameRef.current = null;
            if (chunk) setStreamingText((prev) => prev + chunk);
          });
        }
      } else if (event.type === 'run_state') {
        setActiveRun(event.run);
        setRuns((prev) => [event.run, ...prev.filter((r) => r.id !== event.run.id)]);
      } else if (event.type === 'run_tool_call') {
        setToolCallsByRun((prev) => ({
          ...prev,
          [event.runId]: [...(prev[event.runId] ?? []).filter((t) => t.id !== event.toolCall.id), event.toolCall]
        }));
      } else if (event.type === 'patch_proposed' || event.type === 'patch_updated') {
        setProposals((prev) => [event.proposal, ...prev.filter((p) => p.id !== event.proposal.id)]);
        setReviewingProposal((cur) => (cur?.id === event.proposal.id ? event.proposal : cur));
        // If Malvek auto-applied a patch to disk, immediately refresh open editor buffers so Monaco updates live!
        if (event.type === 'patch_updated' && (event.proposal.status === 'applied' || event.proposal.status === 'partially_applied')) {
          const ws = workspaceRef.current;
          if (ws) {
            for (const f of event.proposal.files) {
              if (f.kind === 'delete') {
                setBuffers((prev) => prev.filter((b) => b.relativePath !== f.relativePath));
              } else {
                void ipc.readFile(ws.id, f.relativePath).then((disk) => {
                  setBuffers((prev) => {
                    const exists = prev.some((b) => b.relativePath === f.relativePath);
                    if (exists) {
                      return prev.map((b) =>
                        b.relativePath === f.relativePath
                          ? { ...b, content: disk.content, contentHash: disk.hash, diskHash: disk.hash, isDirty: false, version: b.version + 1, externalChangeDetected: false }
                          : b
                      );
                    }
                    return [
                      ...prev,
                      {
                        relativePath: disk.relativePath,
                        content: disk.content,
                        version: 1,
                        contentHash: disk.hash,
                        diskHash: disk.hash,
                        isDirty: false,
                        language: disk.language,
                        externalChangeDetected: false,
                        diskContentOnConflict: null
                      }
                    ];
                  });
                }).catch(() => {});
              }
            }
          }
        }
      } else if (event.type === 'task_started' || event.type === 'task_finished') {
        setTaskRuns((prev) => [event.task, ...prev.filter((t) => t.id !== event.task.id)]);
      } else if (event.type === 'task_output') {
        setTaskRuns((prev) =>
          prev.map((t) =>
            t.id === event.taskId
              ? {
                  ...t,
                  stdout: event.stream === 'stdout' ? t.stdout + event.chunk : t.stdout,
                  stderr: event.stream === 'stderr' ? t.stderr + event.chunk : t.stderr
                }
              : t
          )
        );
      } else if (event.type === 'local_runtime_status') {
        setLocalRuntimeStatus(event.status as unknown as LocalRuntimeStatus);
      } else if (event.type === 'file_changed') {
        const ws = workspaceRef.current;
        if (!ws || event.workspaceId !== ws.id) return;
        const openBuf = buffersRef.current.find((b) => b.relativePath === event.relativePath);
        if (openBuf && event.event === 'change') {
          void ipc.readFile(ws.id, event.relativePath).then((disk) => {
            setBuffers((prev) =>
              prev.map((b) => {
                if (b.relativePath !== event.relativePath) return b;
                if (disk.hash === b.diskHash) return b;
                if (!b.isDirty) {
                  return {
                    ...b,
                    content: disk.content,
                    contentHash: disk.hash,
                    diskHash: disk.hash,
                    version: b.version + 1,
                    externalChangeDetected: false,
                    diskContentOnConflict: null
                  };
                }
                return {
                  ...b,
                  externalChangeDetected: true,
                  diskContentOnConflict: disk.content
                };
              })
            );
          }).catch(() => {});
        }
        void ipc.listTree(ws.id).then(setTree).catch(() => {});
      }
    });
    return () => {
      unsubscribe();
      if (streamFrameRef.current !== null) window.cancelAnimationFrame(streamFrameRef.current);
      streamFrameRef.current = null;
      pendingStreamTextRef.current = '';
    };
  }, []);

  // Refresh outgoing Context Preview whenever workspace/provider/buffers/selection/prompt change
  useEffect(() => {
    if (!workspace) {
      setContextPreview(null);
      return;
    }
    const timer = setTimeout(() => {
      void ipc
        .previewContext({
          workspaceId: workspace.id,
          sessionId: activeSessionId ?? undefined,
          providerProfileId: selectedProfileId,
          modelId: selectedModelId || null,
          prompt,
          selection,
          referencedFiles: [],
          pinnedFiles,
          excludedFiles,
          openBuffers: buffers.map((b) => ({
            relativePath: b.relativePath,
            content: b.content,
            version: b.version,
            isDirty: b.isDirty
          }))
        })
        .then(setContextPreview)
        .catch(() => {});
    }, 180);
    return () => clearTimeout(timer);
  }, [workspace?.id, activeSessionId, selectedProfileId, selectedModelId, prompt, selection, pinnedFiles, excludedFiles, buffers]);

  // Refresh TypeScript/JavaScript diagnostics & document outline symbols for active file
  useEffect(() => {
    if (!workspace || !activePath) {
      setSymbols([]);
      return;
    }
    const buf = buffers.find((b) => b.relativePath === activePath);
    if (!buf) return;
    const timer = setTimeout(() => {
      void ipc
        .getDiagnostics(workspace.id, activePath, buf.content)
        .then((diags) => {
          setDiagnostics((prev) => [...prev.filter((d) => d.relativePath !== activePath), ...diags]);
        })
        .catch(() => {});
      void ipc
        .getSymbols(workspace.id, activePath, buf.content)
        .then(setSymbols)
        .catch(() => setSymbols([]));
    }, 260);
    return () => clearTimeout(timer);
  }, [workspace?.id, activePath, buffers]);

  // File operations
  const openFile = useCallback(
    async (relativePath: string, line?: number, column?: number) => {
      if (!workspace) return;
      const existing = buffersRef.current.find((b) => b.relativePath === relativePath);
      if (!existing) {
        const read = await ipc.readFile(workspace.id, relativePath);
        const nextBuf: EditorBuffer = {
          relativePath: read.relativePath,
          content: read.content,
          version: 1,
          contentHash: read.hash,
          diskHash: read.hash,
          isDirty: false,
          language: read.language,
          externalChangeDetected: false,
          diskContentOnConflict: null
        };
        setBuffers((prev) => [...prev, nextBuf]);
      }
      setReviewingProposal(null);
      setGitDiffPreview(null);
      setActivePath(relativePath);
      if (line) {
        setJumpTarget({ relativePath, line, column, nonce: Date.now() });
      }
    },
    [workspace]
  );

  const handleChangeBuffer = useCallback((relativePath: string, nextContent: string) => {
    setBuffers((prev) =>
      prev.map((b) =>
        b.relativePath === relativePath
          ? { ...b, content: nextContent, version: b.version + 1, isDirty: true }
          : b
      )
    );
  }, []);

  const handleSaveBuffer = useCallback(
    async (relativePath: string, force = false) => {
      if (!workspace) return;
      const buf = buffersRef.current.find((b) => b.relativePath === relativePath);
      if (!buf) return;
      try {
        const res = await ipc.writeFile({
          workspaceId: workspace.id,
          relativePath,
          content: buf.content,
          expectedDiskHash: buf.diskHash,
          force
        });
        setBuffers((prev) =>
          prev.map((b) =>
            b.relativePath === relativePath
              ? {
                  ...b,
                  isDirty: false,
                  contentHash: res.hash,
                  diskHash: res.hash,
                  externalChangeDetected: false,
                  diskContentOnConflict: null
                }
              : b
          )
        );
        const nextGit = await ipc.gitStatus(workspace.id);
        setGitState(nextGit);
      } catch (err) {
        const e = err as Error & { code?: string; details?: { diskContent?: string } };
        if (e.code === 'FILE_CONFLICT') {
          setBuffers((prev) =>
            prev.map((b) =>
              b.relativePath === relativePath
                ? { ...b, externalChangeDetected: true, diskContentOnConflict: e.details?.diskContent ?? null }
                : b
            )
          );
          showToast(`External edit conflict on ${relativePath}. Review options in editor banner.`);
        } else {
          showToast(e.message);
        }
      }
    },
    [workspace, showToast]
  );

  const handleReloadFromDisk = useCallback(
    async (relativePath: string) => {
      if (!workspace) return;
      const disk = await ipc.readFile(workspace.id, relativePath);
      setBuffers((prev) =>
        prev.map((b) =>
          b.relativePath === relativePath
            ? {
                ...b,
                content: disk.content,
                contentHash: disk.hash,
                diskHash: disk.hash,
                isDirty: false,
                version: b.version + 1,
                externalChangeDetected: false,
                diskContentOnConflict: null
              }
            : b
        )
      );
    },
    [workspace]
  );

  const handleGoToDefinition = useCallback(
    async (relativePath: string, line: number, column: number) => {
      if (!workspace) return;
      const buf = buffersRef.current.find((b) => b.relativePath === relativePath);
      const defs = await ipc.getDefinition(workspace.id, relativePath, line, column, buf?.content);
      if (defs[0]) {
        await openFile(defs[0].relativePath, defs[0].line, defs[0].column);
      } else {
        showToast('No workspace definition found at cursor.');
      }
    },
    [workspace, openFile, showToast]
  );

  const syncBuffersFromDiskPaths = useCallback(
    async (paths: string[]) => {
      if (!workspace) return;
      for (const rel of paths) {
        try {
          const disk = await ipc.readFile(workspace.id, rel);
          setBuffers((prev) =>
            prev.map((b) =>
              b.relativePath === rel
                ? {
                    ...b,
                    content: disk.content,
                    contentHash: disk.hash,
                    diskHash: disk.hash,
                    isDirty: false,
                    version: b.version + 1,
                    externalChangeDetected: false
                  }
                : b
            )
          );
        } catch {
          // file may have been deleted by undo
          setBuffers((prev) => prev.filter((b) => b.relativePath !== rel));
        }
      }
      await refreshWorkspaceData(workspace);
    },
    [workspace, refreshWorkspaceData]
  );

  const handleApplyProposal = useCallback(
    async (proposalId: string, acceptedHunkIds?: Record<string, string[]>) => {
      const res = await ipc.applyPatch({
        proposalId,
        acceptedHunkIds,
        openBuffers: buffersRef.current.map((b) => ({
          relativePath: b.relativePath,
          content: b.content,
          version: b.version,
          isDirty: b.isDirty
        }))
      });
      if (res.conflicts.length > 0) {
        setConflictReview({
          proposalId,
          mode: 'apply',
          files: res.conflicts.map((c) => ({
            relativePath: c.relativePath,
            baseContent: c.originalContent,
            currentContent: c.conflictCurrentContent ?? c.originalContent,
            incomingContent: c.proposedContent,
            resolvedContent: c.conflictCurrentContent ?? c.proposedContent
          }))
        });
        showToast('Concurrent edit conflict detected. Resolve in 3-way review before applying.');
        return;
      }
      await syncBuffersFromDiskPaths(res.appliedFiles.map((f) => f.relativePath));
      showToast(`Applied patch to ${res.appliedFiles.length} file(s).`);
    },
    [syncBuffersFromDiskPaths, showToast]
  );

  const handleUndoProposal = useCallback(
    async (proposalId: string) => {
      const res = await ipc.undoPatch({
        proposalId,
        openBuffers: buffersRef.current.map((b) => ({
          relativePath: b.relativePath,
          content: b.content,
          version: b.version,
          isDirty: b.isDirty
        }))
      });
      if (res.conflicts.length > 0) {
        setConflictReview({
          proposalId,
          mode: 'undo',
          files: res.conflicts.map((c) => ({
            relativePath: c.relativePath,
            baseContent: c.baseContent,
            currentContent: c.currentContent,
            incomingContent: c.baseContent,
            resolvedContent: c.mergedContent
          }))
        });
        showToast('Undo encountered overlapping human edits. Resolve in 3-way review.');
        return;
      }
      await syncBuffersFromDiskPaths(res.restoredFiles);
      showToast(`Undid agent edits across ${res.restoredFiles.length} file(s) while preserving your changes.`);
    },
    [syncBuffersFromDiskPaths, showToast]
  );

  const handleSendToMalvek = useCallback(
    async (confirmedHostedSwitch = false, promptOverride?: string, modeOverride?: AgentMode) => {
      const effectivePrompt = (promptOverride ?? prompt).trim();
      if (!workspace || !selectedProfileId || !effectivePrompt) return;
      const profile = profiles.find((p) => p.id === selectedProfileId);
      const modelId = selectedModelId || profile?.modelId || '';
      if (!modelId) return;

      let userPrompt = effectivePrompt;
      if (/(?:^|\s)@git\b/.test(userPrompt)) {
        try {
          const diff = await ipc.gitDiff(workspace.id, undefined, false);
          if (diff.trim()) {
            userPrompt += `\n\n### Attached @git Working-Tree Diff\n\`\`\`diff\n${diff.slice(0, 12000)}\n\`\`\``;
          }
        } catch {
          // non-Git workspace
        }
      }
      if (/(?:^|\s)@problems\b/.test(userPrompt) && diagnostics.length > 0) {
        const diagText = diagnostics
          .slice(0, 30)
          .map((d) => `- [${d.severity.toUpperCase()}] ${d.relativePath}:${d.startLine}:${d.startColumn} TS${d.code}: ${d.message}`)
          .join('\n');
        userPrompt += `\n\n### Attached @problems Diagnostics\n${diagText}`;
      }

      const imgsToSend = attachedImages.length > 0 ? [...attachedImages] : undefined;
      if (!promptOverride) {
        setPrompt('');
        setAttachedImages([]);
      }
      pendingStreamTextRef.current = '';
      setStreamingText('');
      try {
        const res = await ipc.startRun({
          workspaceId: workspace.id,
          sessionId: activeSessionId ?? undefined,
          mode: modeOverride ?? agentMode,
          prompt: userPrompt,
          providerProfileId: selectedProfileId,
          modelId,
          selection,
          referencedFiles: [],
          pinnedFiles,
          excludedFiles,
          openBuffers: buffersRef.current.map((b) => ({
            relativePath: b.relativePath,
            content: b.content,
            version: b.version,
            isDirty: b.isDirty
          })),
          images: imgsToSend,
          confirmedHostedSwitch
        });
        setActiveSessionId(res.sessionId);
        await loadSession(res.sessionId);
        const nextSessions = await ipc.listSessions(workspace.id);
        setSessions(nextSessions);
        if (res.proposals.length > 0) {
          const appliedPaths: string[] = [];
          let pendingProposal: PatchProposal | null = null;
          for (const p of res.proposals) {
            if (p.status === 'applied' || p.status === 'partially_applied') {
              for (const f of p.files) {
                if (f.kind !== 'delete') appliedPaths.push(f.relativePath);
              }
            } else if (p.status === 'pending' || p.status === 'conflict') {
              pendingProposal = p;
            }
          }
          if (appliedPaths.length > 0) {
            await syncBuffersFromDiskPaths(appliedPaths);
            // Open first modified/created file if nothing is open or it's newly created
            const firstApplied = appliedPaths[0]!;
            if (!activePath || !buffersRef.current.some((b) => b.relativePath === firstApplied)) {
              await openFile(firstApplied);
            }
            showToast(`Malvek applied edits to ${appliedPaths.length} file(s). Click Undo anytime to revert.`);
          }
          if (pendingProposal) {
            setReviewingProposal(pendingProposal);
          }
        }
        await refreshWorkspaceData(workspace);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setActiveRun(null);
        pendingStreamTextRef.current = '';
        setStreamingText('');
      }
    },
    [
      workspace,
      selectedProfileId,
      selectedModelId,
      profiles,
      prompt,
      activeSessionId,
      agentMode,
      selection,
      pinnedFiles,
      excludedFiles,
      attachedImages,
      diagnostics,
      activePath,
      openFile,
      syncBuffersFromDiskPaths,
      loadSession,
      refreshWorkspaceData,
      showToast
    ]
  );

  // Auto-save dirty buffers cleanly after 900ms idle when enabled
  useEffect(() => {
    if (!autoSave || !workspace) return;
    const dirtyPaths = buffers.filter((b) => b.isDirty && !b.externalChangeDetected).map((b) => b.relativePath);
    if (dirtyPaths.length === 0) return;
    const timer = setTimeout(() => {
      for (const rel of dirtyPaths) {
        void handleSaveBuffer(rel);
      }
    }, 900);
    return () => clearTimeout(timer);
  }, [autoSave, workspace?.id, buffers, handleSaveBuffer]);

  const handleSaveAllBuffers = useCallback(async () => {
    const dirty = buffersRef.current.filter((b) => b.isDirty);
    for (const b of dirty) {
      await handleSaveBuffer(b.relativePath);
    }
    if (dirty.length > 0) showToast(`Saved ${dirty.length} file(s).`);
  }, [handleSaveBuffer, showToast]);

  const handleOpenFolderDialog = useCallback(async () => {
    const dir = await ipc.selectFolder();
    if (dir) {
      await openWorkspaceByPath(dir);
    }
  }, [openWorkspaceByPath]);

  const handleUpdatePreferences = useCallback(async (patch: Partial<AppPreferences>) => {
    setPreferences((prev) => ({
      ...prev,
      ...patch,
      branding: patch.branding ? { ...prev.branding, ...patch.branding } : prev.branding
    }));
    const updated = await ipc.updatePreferences(patch);
    setPreferences(updated);
  }, []);

  // Global keyboard shortcuts (VS Code / Cursor / Zed / JetBrains muscle memory)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && e.shiftKey && key === 'p') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (mod && !e.shiftKey && key === 'p') {
        e.preventDefault();
        setQuickOpenMode('files');
      } else if (mod && e.shiftKey && key === 'o') {
        e.preventDefault();
        setQuickOpenMode('symbols');
      } else if (mod && !e.shiftKey && key === 'k') {
        e.preventDefault();
        if (activePath) setInlineEditOpen((v) => !v);
      } else if (mod && e.shiftKey && key === 's') {
        e.preventDefault();
        void handleSaveAllBuffers();
      } else if (mod && !e.shiftKey && key === 's') {
        if (activePath) {
          e.preventDefault();
          void handleSaveBuffer(activePath);
        }
      } else if (e.altKey && !mod && key === 'z') {
        e.preventDefault();
        void handleUpdatePreferences({ wordWrap: !preferences.wordWrap });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activePath, handleSaveBuffer, handleSaveAllBuffers, handleUpdatePreferences, preferences.wordWrap]);

  const workspaceFiles = useMemo(() => flattenFileTree(tree), [tree]);

  const paletteActions: PaletteAction[] = useMemo(
    () => [
      { id: 'quick-open', category: 'Navigation', label: 'Quick Open File...', shortcut: 'Ctrl+P', run: () => setQuickOpenMode('files') },
      { id: 'agent-manager', category: 'Workflows', label: 'Open Agent Manager (Inbox, Artifacts, Browser, Jobs, MCP)', run: () => setAgentManagerOpen(true) },
      { id: 'symbol-outline', category: 'Navigation', label: 'Go to Symbol in Editor...', shortcut: 'Ctrl+Shift+O', run: () => setQuickOpenMode('symbols') },
      { id: 'inline-edit', category: preferences.branding.agentName, label: 'Inline Edit Selection', shortcut: 'Ctrl+K', run: () => activePath && setInlineEditOpen(true) },
      {
        id: 'format-doc',
        category: 'Editor',
        label: 'Format Active Document',
        shortcut: 'Shift+Alt+F',
        run: async () => {
          if (!workspace || !activePath) return;
          const buf = buffersRef.current.find((b) => b.relativePath === activePath);
          if (!buf) return;
          const res = await ipc.formatDocument(workspace.id, activePath, buf.content, preferences.tabSize);
          if (res.formatted !== buf.content) handleChangeBuffer(activePath, res.formatted);
        }
      },
      { id: 'open-folder', category: 'Workspace', label: 'Open Folder...', run: () => void handleOpenFolderDialog() },
      {
        id: 'zen-toggle',
        category: 'View',
        label: zenMode ? 'Exit Zen Focus Mode' : 'Enter Zen Focus Mode',
        run: () => setZenMode((v) => !v)
      },
      {
        id: 'minimap-toggle',
        category: 'Editor',
        label: minimapEnabled ? 'Hide Editor Minimap' : 'Show Editor Minimap',
        run: () => setMinimapEnabled((v) => !v)
      },
      {
        id: 'theme-toggle',
        category: 'Appearance',
        label: `Switch to ${preferences.theme === 'glass-dark' ? 'Liquid Glass Light' : 'Liquid Glass Dark'}`,
        run: () =>
          void handleUpdatePreferences({ theme: preferences.theme === 'glass-dark' ? 'glass-light' : 'glass-dark' })
      },
      {
        id: 'vim-toggle',
        category: 'Editor',
        label: preferences.vimMode ? 'Disable Vim Keybindings' : 'Enable Vim Keybindings',
        run: () => void handleUpdatePreferences({ vimMode: !preferences.vimMode })
      },
      {
        id: 'contrast-toggle',
        category: 'Accessibility',
        label: preferences.highContrast ? 'Disable High Contrast' : 'Enable High Contrast',
        run: () => void handleUpdatePreferences({ highContrast: !preferences.highContrast })
      },
      {
        id: 'split-toggle',
        category: 'Editor',
        label: 'Toggle Split Editor',
        run: () => setSplitPath((cur) => (cur ? null : buffers.find((b) => b.relativePath !== activePath)?.relativePath ?? activePath))
      },
      {
        id: 'toggle-agent',
        category: preferences.branding.agentName,
        label: agentOpen ? `Collapse ${preferences.branding.agentName}` : `Show ${preferences.branding.agentName}`,
        run: () => setAgentOpen((v) => !v)
      },
      {
        id: 'settings-models',
        category: 'Settings',
        label: 'Configure Models & Providers',
        run: () => {
          setSettingsTab('models');
          setSettingsOpen(true);
        }
      },
      {
        id: 'settings-local',
        category: 'Settings',
        label: 'Manage Local GGUF Runtime',
        run: () => {
          setSettingsTab('local');
          setSettingsOpen(true);
        }
      }
    ],
    [preferences, agentOpen, buffers, activePath, workspace, zenMode, minimapEnabled, handleOpenFolderDialog, handleUpdatePreferences, handleChangeBuffer]
  );

  const startDragResize = useCallback(
    (axis: 'left' | 'right' | 'bottom', startEvent: React.MouseEvent) => {
      startEvent.preventDefault();
      const startX = startEvent.clientX;
      const startY = startEvent.clientY;
      const initLeft = leftWidth;
      const initRight = rightWidth;
      const initBottom = bottomHeight;

      const onMove = (ev: MouseEvent) => {
        if (axis === 'left') {
          setLeftWidth(Math.max(210, Math.min(440, initLeft + (ev.clientX - startX))));
        } else if (axis === 'right') {
          setRightWidth(Math.max(300, Math.min(560, initRight - (ev.clientX - startX))));
        } else {
          setBottomHeight(Math.max(130, Math.min(460, initBottom - (ev.clientY - startY))));
        }
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [leftWidth, rightWidth, bottomHeight]
  );

  const dirtySet = useMemo(() => new Set(buffers.filter((b) => b.isDirty).map((b) => b.relativePath)), [buffers]);
  const activeProfile = profiles.find((p) => p.id === selectedProfileId) ?? null;

  return (
    <div className="hw-shell" data-testid="hexwright-workbench">
      {/* Top Liquid Glass Titlebar */}
      <header className="hw-titlebar">
        <div className="hw-titlebar-group">
          <div className="hw-brand">
            <span className="hw-brand-mark" aria-hidden="true">
              H
            </span>
            <span data-testid="brand-ide-name">{preferences.branding.ideName}</span>
          </div>
          <button type="button" className="hw-btn" onClick={() => void handleOpenFolderDialog()} data-testid="btn-open-folder">
            <FolderOpen size={13} />
            {workspace ? workspace.name : 'Open Folder'}
          </button>
          <button type="button" className="hw-btn" onClick={() => setQuickOpenMode('files')} data-testid="btn-quick-open">
            <Search size={12} /> Quick Open
          </button>
          <button type="button" className="hw-btn" onClick={() => setPaletteOpen(true)} data-testid="btn-command-palette">
            <Command size={12} /> Palette
          </button>
          <button
            type="button"
            className={`hw-btn hw-btn-icon ${zenMode ? 'hw-btn-active-glass' : ''}`}
            title="Toggle Zen Focus Mode"
            aria-label="Toggle Zen Mode"
            onClick={() => setZenMode((v) => !v)}
            data-testid="btn-zen-mode"
          >
            <Maximize2 size={12} />
          </button>
        </div>

        <div className="hw-titlebar-group">
          {preferences.offlineMode && (
            <span className="hw-badge hw-badge-warn" data-testid="badge-offline-mode">
              <WifiOff size={11} /> Offline Mode
            </span>
          )}
          <button type="button" className="hw-btn" onClick={() => setAgentManagerOpen(true)} data-testid="btn-agent-manager">
            <Inbox size={12} /> Inbox
          </button>
          <button
            type="button"
            className="hw-btn"
            onClick={() => {
              setSettingsTab('models');
              setSettingsOpen(true);
            }}
            data-testid="btn-model-picker"
          >
            <Sparkles size={12} style={{ color: 'var(--hw-accent-bright)' }} />
            <span>{activeProfile ? `${activeProfile.displayName} · ${selectedModelId || activeProfile.modelId}` : 'Select Model'}</span>
            {activeProfile && (
              <span className={`hw-badge ${activeProfile.isLocal ? 'hw-badge-local' : 'hw-badge-hosted'}`}>
                {activeProfile.isLocal ? 'Local' : 'Hosted'}
              </span>
            )}
          </button>

          {/* Liquid Glass Dark / Light Segmented Model Switcher */}
          <div className="hw-pill-segment" role="group" aria-label="Liquid Glass theme switcher">
            <button
              type="button"
              className={preferences.theme === 'glass-dark' ? 'active' : ''}
              aria-pressed={preferences.theme === 'glass-dark'}
              title="Liquid Glass Dark"
              onClick={() => void handleUpdatePreferences({ theme: 'glass-dark' })}
              data-testid={preferences.theme === 'glass-light' ? 'btn-toggle-theme' : 'btn-theme-dark'}
            >
              <Moon size={11.5} /> Dark
            </button>
            <button
              type="button"
              className={preferences.theme === 'glass-light' ? 'active' : ''}
              aria-pressed={preferences.theme === 'glass-light'}
              title="Liquid Glass Light"
              onClick={() => void handleUpdatePreferences({ theme: 'glass-light' })}
              data-testid={preferences.theme === 'glass-dark' ? 'btn-toggle-theme' : 'btn-theme-light'}
            >
              <Sun size={11.5} /> Light
            </button>
          </div>

          <button
            type="button"
            className="hw-btn hw-btn-icon"
            aria-label="Open settings"
            onClick={() => {
              setSettingsTab('models');
              setSettingsOpen(true);
            }}
            data-testid="btn-open-settings"
          >
            <Settings size={14} />
          </button>

          <button
            type="button"
            className={`hw-btn hw-btn-icon ${agentOpen ? 'hw-btn-active-glass' : ''}`}
            aria-label={`Toggle ${preferences.branding.agentName} panel`}
            title={`Toggle ${preferences.branding.agentName} panel`}
            onClick={() => setAgentOpen((v) => !v)}
            data-testid="btn-toggle-malvek"
          >
            <PanelRight size={14} />
          </button>
        </div>
      </header>

      {/* Main 3-Column Liquid Glass Workbench */}
      <div className="hw-body">
        {!zenMode && (
          <>
            <ExplorerPanel
              style={{ width: leftWidth }}
              workspaceName={workspace?.name ?? null}
              tree={tree}
              activeFile={activePath}
              dirtyFiles={dirtySet}
              gitState={gitState}
              gitBranches={gitBranches}
              gitLog={gitLog}
              searchResults={searchResults}
              onOpenFolder={() => void handleOpenFolderDialog()}
              onSelectFile={(rel, line) => void openFile(rel, line)}
              onRefreshTree={() => workspace && void refreshWorkspaceData(workspace)}
              onCreateEntry={async (rel, isDir) => {
                if (!workspace) return;
                await ipc.createFile(workspace.id, rel, isDir, '');
                await refreshWorkspaceData(workspace);
                if (!isDir) await openFile(rel);
              }}
              onRenameEntry={async (oldPath, newPath) => {
                if (!workspace) return;
                await ipc.renamePath(workspace.id, oldPath, newPath);
                setBuffers((prev) => prev.map((b) => (b.relativePath === oldPath ? { ...b, relativePath: newPath } : b)));
                if (activePath === oldPath) setActivePath(newPath);
                await refreshWorkspaceData(workspace);
              }}
              onDeleteEntry={async (rel) => {
                if (!workspace) return;
                await ipc.deletePath(workspace.id, rel);
                setBuffers((prev) => prev.filter((b) => b.relativePath !== rel));
                if (activePath === rel) setActivePath(null);
                await refreshWorkspaceData(workspace);
              }}
              onSearch={async (query, caseSensitive, regex) => {
                if (!workspace) return;
                const res = await ipc.searchProject(workspace.id, query, caseSensitive, regex);
                setSearchResults(res);
              }}
              onReplaceAll={async (query, replacement, caseSensitive, regex) => {
                if (!workspace) return { filesModified: [], totalReplacements: 0 };
                const res = await ipc.replaceInProject(workspace.id, query, replacement, caseSensitive, regex);
                await syncBuffersFromDiskPaths(res.filesModified);
                return res;
              }}
              onGitRefresh={() => {
                if (!workspace) return;
                void ipc.gitStatus(workspace.id).then(setGitState);
                void ipc.gitBranches(workspace.id).then(setGitBranches).catch(() => {});
                void ipc.gitLog(workspace.id, 15).then(setGitLog).catch(() => {});
              }}
              onGitStage={async (paths) => {
                if (!workspace) return;
                setGitState(await ipc.gitStage(workspace.id, paths));
              }}
              onGitUnstage={async (paths) => {
                if (!workspace) return;
                setGitState(await ipc.gitUnstage(workspace.id, paths));
              }}
              onGitCommit={async (message) => {
                if (!workspace) return;
                const res = await ipc.gitCommit(workspace.id, message);
                setGitState(res.state);
                setGitLog(await ipc.gitLog(workspace.id, 15).catch(() => []));
                showToast(`Committed ${res.commitHash}`);
              }}
              onGitCheckout={async (branch, create) => {
                if (!workspace) return;
                const nextState = await ipc.gitCheckout(workspace.id, branch, create);
                setGitState(nextState);
                setGitBranches(await ipc.gitBranches(workspace.id).catch(() => []));
                setGitLog(await ipc.gitLog(workspace.id, 15).catch(() => []));
                await syncBuffersFromDiskPaths(buffersRef.current.map((b) => b.relativePath));
              }}
              onGitInspectDiff={async (rel, staged) => {
                if (!workspace) return;
                const diff = await ipc.gitDiff(workspace.id, rel, staged);
                setReviewingProposal(null);
                setGitDiffPreview({ title: `${staged ? 'Staged' : 'Working'} Diff: ${rel}`, diff });
              }}
            />

            <div
              className="hw-resizer-v"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              onMouseDown={(e) => startDragResize('left', e)}
            />
          </>
        )}

        <main className="hw-center-column">
          <EditorPane
            theme={preferences.theme}
            fontSize={preferences.fontSize}
            tabSize={preferences.tabSize}
            wordWrap={preferences.wordWrap}
            autoSave={autoSave}
            minimap={minimapEnabled}
            vimMode={preferences.vimMode}
            onToggleWordWrap={() => void handleUpdatePreferences({ wordWrap: !preferences.wordWrap })}
            onToggleAutoSave={() => setAutoSave((v) => !v)}
            onSaveAllBuffers={() => void handleSaveAllBuffers()}
            buffers={buffers}
            activePath={activePath}
            splitPath={splitPath}
            diagnostics={diagnostics}
            symbols={symbols}
            references={references}
            inlineEditOpen={inlineEditOpen}
            onCloseInlineEdit={() => setInlineEditOpen(false)}
            onOpenInlineEdit={() => setInlineEditOpen(true)}
            onSubmitInlineEdit={async (instruction) => {
              await handleSendToMalvek(
                true,
                `Inline edit request for ${activePath ?? 'active file'}${selection ? ` (lines ${selection.startLine}-${selection.endLine})` : ''}: ${instruction}`,
                'build'
              );
            }}
            onOpenSymbolOutline={() => setQuickOpenMode('symbols')}
            onFormatDocument={async (rel) => {
              if (!workspace) return;
              const buf = buffersRef.current.find((b) => b.relativePath === rel);
              if (!buf) return;
              const res = await ipc.formatDocument(workspace.id, rel, buf.content, preferences.tabSize);
              if (res.formatted !== buf.content) {
                handleChangeBuffer(rel, res.formatted);
                showToast(`Formatted ${rel}`);
              } else {
                showToast(`${rel} is already cleanly formatted.`);
              }
            }}
            onFindReferences={async (rel, line, col) => {
              if (!workspace) return;
              const buf = buffersRef.current.find((b) => b.relativePath === rel);
              const refs = await ipc.getReferences(workspace.id, rel, line, col, buf?.content);
              setReferences(refs);
              if (refs.length === 0) showToast('No workspace references found at cursor.');
            }}
            onClearReferences={() => setReferences([])}
            onJumpToReference={(r) => void openFile(r.relativePath, r.line, r.column)}
            onCursorPositionChange={setCursorPos}
            reviewingProposal={reviewingProposal}
            conflictReview={conflictReview}
            gitDiffPreview={gitDiffPreview}
            jumpTarget={jumpTarget}
            onSelectTab={setActivePath}
            onCloseTab={(rel) => {
              setBuffers((prev) => prev.filter((b) => b.relativePath !== rel));
              if (activePath === rel) {
                const remaining = buffers.filter((b) => b.relativePath !== rel);
                setActivePath(remaining[0]?.relativePath ?? null);
              }
              if (splitPath === rel) setSplitPath(null);
            }}
            onToggleSplit={() =>
              setSplitPath((cur) =>
                cur ? null : buffers.find((b) => b.relativePath !== activePath)?.relativePath ?? activePath
              )
            }
            onChangeBuffer={handleChangeBuffer}
            onSaveBuffer={(rel, force) => void handleSaveBuffer(rel, force)}
            onReloadFromDisk={(rel) => void handleReloadFromDisk(rel)}
            onSelectionChange={setSelection}
            onGoToDefinition={(rel, line, col) => void handleGoToDefinition(rel, line, col)}
            onRequestHover={async (rel, line, col) => {
              if (!workspace) return null;
              const buf = buffersRef.current.find((b) => b.relativePath === rel);
              return ipc.getHover(workspace.id, rel, line, col, buf?.content);
            }}
            onRequestInlineComplete={async (rel, content, bufferVersion, line, column) => {
              if (!workspace || (!selectedProfileId && !preferences.inlineProviderProfileId)) return null;
              return ipc.inlineComplete({
                workspaceId: workspace.id,
                relativePath: rel,
                content,
                bufferVersion,
                line,
                column,
                providerProfileId: preferences.inlineProviderProfileId ?? selectedProfileId,
                modelId: preferences.inlineModelId ?? (selectedModelId || null)
              });
            }}
            recentWorkspaces={recentWorkspaces}
            onOpenRecentWorkspace={(rootPath) => void openWorkspaceByPath(rootPath)}
            onOpenFolder={() => void handleOpenFolderDialog()}
            onCloseReview={() => setReviewingProposal(null)}
            onApplyProposal={handleApplyProposal}
            onRejectProposal={async (id) => {
              await ipc.rejectPatch(id);
              setReviewingProposal(null);
            }}
            onUndoProposal={handleUndoProposal}
            onApplyConflictResolution={async (proposalId, resolvedFiles, markAs) => {
              await ipc.applyResolvedPatch({ proposalId, resolvedFiles, markAs });
              setConflictReview(null);
              await syncBuffersFromDiskPaths(resolvedFiles.map((f) => f.relativePath));
              showToast(`Applied conflict resolution (${markAs}).`);
            }}
            onCloseGitDiff={() => setGitDiffPreview(null)}
            onVimStatusChange={setVimStatus}
          />

          <div
            className="hw-resizer-h"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize terminal panel"
            onMouseDown={(e) => startDragResize('bottom', e)}
          />

          <TerminalPanel
            style={{ height: bottomHeight }}
            theme={preferences.theme}
            workspaceId={workspace?.id ?? null}
            allowedTasks={workspace?.allowedTasks ?? []}
            taskRuns={taskRuns}
            diagnostics={diagnostics}
            onJumpToDiagnostic={(d) => void openFile(d.relativePath, d.startLine, d.startColumn)}
            onSendToMalvek={(text, focusPath) => {
              setAgentOpen(true);
              setAgentMode('build');
              setPrompt(text);
              if (focusPath && !pinnedFiles.includes(focusPath)) {
                setPinnedFiles((prev) => [...prev, focusPath]);
              }
            }}
            onRunTask={async (taskId, customCmd) => {
              if (!workspace) return;
              if (taskId) {
                await ipc.runTask({ workspaceId: workspace.id, taskId });
              } else if (customCmd) {
                const parts = customCmd.split(/\s+/).filter(Boolean);
                const [command, ...args] = parts;
                if (command) {
                  await ipc.runTask({ workspaceId: workspace.id, command, args, name: customCmd });
                }
              }
            }}
            onStopTask={async (taskId) => {
              await ipc.stopTask(taskId);
            }}
            terminalEventStreamRef={terminalEventStreamRef}
          />
        </main>

        {agentOpen && !zenMode && (
          <>
            <div
              className="hw-resizer-v"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize Malvek panel"
              onMouseDown={(e) => startDragResize('right', e)}
            />
            <MalvekPanel
              style={{ width: rightWidth }}
              agentName={preferences.branding.agentName}
              workspaceId={workspace?.id ?? null}
              activeFilePath={activePath}
              autoApplyEdits={Boolean(workspace?.approvalMode === 'workspace-automation' && workspace?.autoApproveEdits)}
              onToggleAutoApplyEdits={(enabled) => {
                if (!workspace) return;
                void ipc
                  .updateWorkspaceSettings({
                    workspaceId: workspace.id,
                    approvalMode: enabled ? 'workspace-automation' : 'review-before-apply',
                    autoApproveEdits: enabled
                  })
                  .then((updated) => {
                    setWorkspace(updated);
                    showToast(
                      enabled
                        ? 'Auto-Apply enabled: Malvek writes edits directly to files (always undoable).'
                        : 'Diff Review enabled: preview and approve hunks before writing.'
                    );
                  });
              }}
              onApplyCodeSnippet={async (code, targetPath) => {
                if (!workspace) return;
                const rel = targetPath || activePath;
                if (!rel) return;
                const exists = buffersRef.current.some((b) => b.relativePath === rel);
                if (!exists) {
                  try {
                    await openFile(rel);
                  } catch {
                    await ipc.createFile(workspace.id, rel, false, code);
                    await refreshWorkspaceData(workspace);
                    await openFile(rel);
                    showToast(`Created ${rel} from code block.`);
                    return;
                  }
                } else {
                  setActivePath(rel);
                }
                handleChangeBuffer(rel, code);
                showToast(`Applied snippet to ${rel} (press Ctrl+S to save or Ctrl+Z to undo).`);
              }}
              mode={agentMode}
              onModeChange={setAgentMode}
              profiles={profiles}
              selectedProfileId={selectedProfileId}
              selectedModelId={selectedModelId}
              onSelectProvider={(profileId, modelId) => {
                setSelectedProfileId(profileId);
                setSelectedModelId(modelId);
                if (workspace) {
                  void ipc.updateWorkspaceSettings({ workspaceId: workspace.id, providerProfileId: profileId, modelId });
                }
              }}
              onModelIdOverride={(modelId) => {
                setSelectedModelId(modelId);
                if (workspace && selectedProfileId) {
                  void ipc.updateWorkspaceSettings({ workspaceId: workspace.id, providerProfileId: selectedProfileId, modelId });
                }
              }}
            onOpenSettings={(t) => {
              setSettingsTab(t ?? 'models');
              setSettingsOpen(true);
            }}
            sessions={sessions}
            activeSessionId={activeSessionId}
            onSelectSession={(id) => void loadSession(id)}
            onNewSession={() => {
              setActiveSessionId(null);
              setMessages([]);
              setRuns([]);
              setProposals([]);
            }}
            onDeleteSession={async (id) => {
              await ipc.deleteSession(id);
              setActiveSessionId(null);
              setMessages([]);
              setRuns([]);
              setProposals([]);
              if (workspace) setSessions(await ipc.listSessions(workspace.id));
            }}
            onExportSession={async (id) => {
              const bundle = await ipc.exportSession(id);
              const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `hexwright-session-${id}.json`;
              a.click();
              URL.revokeObjectURL(url);
            }}
            messages={messages}
            runs={runs}
            toolCallsByRun={toolCallsByRun}
            proposals={proposals}
            activeRun={activeRun}
            streamingText={streamingText}
            selection={selection}
            contextPreview={contextPreview}
            workspaceFiles={workspaceFiles}
            pinnedFiles={pinnedFiles}
            excludedFiles={excludedFiles}
            attachedImages={attachedImages}
            onAddImage={(img) => setAttachedImages((prev) => [...prev, img])}
            onRemoveImage={(idx) => setAttachedImages((prev) => prev.filter((_, i) => i !== idx))}
            onTogglePinFile={(rel) =>
              setPinnedFiles((prev) => (prev.includes(rel) ? prev.filter((x) => x !== rel) : [...prev, rel]))
            }
            onToggleExcludeFile={(rel) =>
              setExcludedFiles((prev) => (prev.includes(rel) ? prev.filter((x) => x !== rel) : [...prev, rel]))
            }
            prompt={prompt}
            onPromptChange={setPrompt}
            onSend={handleSendToMalvek}
            onStop={async () => {
              if (activeRun) await ipc.stopRun(activeRun.id);
            }}
            onOpenCitation={(rel, line) => void openFile(rel, line)}
            onInspectProposal={(p) => {
              setGitDiffPreview(null);
              setReviewingProposal(p);
            }}
            onApplyProposal={(id) => handleApplyProposal(id)}
            onUndoProposal={handleUndoProposal}
            onPreviewRewind={async (proposalId) => {
              const prev = await ipc.previewRewind(
                proposalId,
                buffersRef.current.map((b) => ({
                  relativePath: b.relativePath,
                  content: b.content,
                  version: b.version,
                  isDirty: b.isDirty
                }))
              );
              setRewindPreview(prev);
            }}
            onRejectProposal={async (id) => {
              await ipc.rejectPatch(id);
            }}
            onForkAtMessage={async (messageId) => {
              if (!activeSessionId || !workspace) return;
              const forked = await ipc.forkSession(activeSessionId, messageId);
              setSessions(await ipc.listSessions(workspace.id));
              await loadSession(forked.id);
              showToast(`Forked conversation into "${forked.title}".`);
            }}
            onCollapse={() => setAgentOpen(false)}
            recoveryInterruptedRuns={recoveryInterruptedRuns}
          />
          </>
        )}
      </div>

      {/* Bottom Status Bar */}
      <footer className="hw-statusbar" role="status">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span>{gitState?.isGitRepo ? `Git: ${gitState.branch ?? 'HEAD'}` : 'No Git'}</span>
          <span>Problems: {diagnostics.length}</span>
          {vimStatus && (
            <span className="hw-badge hw-badge-accent" data-testid="vim-status-badge">
              {vimStatus}
            </span>
          )}
          {toast && <span style={{ color: 'var(--hw-accent-bright)', fontWeight: 600 }}>{toast}</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          {cursorPos && <span>Ln {cursorPos.line}, Col {cursorPos.column}</span>}
          {activePath && (
            <span>{buffers.find((b) => b.relativePath === activePath)?.language.toUpperCase() ?? ''}</span>
          )}
          <span>
            Tab:{' '}
            {(() => {
              const inlineProf = preferences.inlineProviderProfileId
                ? profiles.find((p) => p.id === preferences.inlineProviderProfileId)
                : activeProfile;
              return inlineProf
                ? `${inlineProf.displayName} (${preferences.inlineModelId || inlineProf.modelId})${inlineProf.isLocal ? ' [Local]' : ''}`
                : 'Off';
            })()}
          </span>
          <span>Theme: {preferences.theme === 'glass-dark' ? 'Liquid Glass Dark' : 'Liquid Glass Light'}</span>
          <span>Vault: {vaultBackend}</span>
          <span>{activePath ?? 'No file open'}</span>
        </div>
      </footer>

      {/* Liquid Glass Checkpoint Rewind Preview Modal */}
      {rewindPreview && (
        <div
          className="hw-modal-backdrop"
          onClick={() => setRewindPreview(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Checkpoint Rewind Preview"
        >
          <div className="hw-modal" style={{ width: 'min(820px, 92vw)' }} onClick={(e) => e.stopPropagation()} data-testid="rewind-preview-modal">
            <div className="hw-pane-header" style={{ padding: '12px 16px' }}>
              <strong>Checkpoint Rewind Preview</strong>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="hw-btn hw-btn-primary"
                  onClick={async () => {
                    const pid = rewindPreview.proposalId;
                    setRewindPreview(null);
                    await handleUndoProposal(pid);
                  }}
                  data-testid="btn-confirm-rewind"
                >
                  Confirm Selective Rewind
                </button>
                <button type="button" className="hw-btn" onClick={() => setRewindPreview(null)}>
                  Cancel
                </button>
              </div>
            </div>
            <div className="hw-scroll" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {rewindPreview.externalEffectsOutsideCheckpoint.length > 0 && (
                <div className="hw-banner-warn">
                  <strong>External Side Effects Outside Checkpoint (will not be automatically reversed):</strong>
                  <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                    {rewindPreview.externalEffectsOutsideCheckpoint.map((ef, i) => (
                      <li key={i}>{ef}</li>
                    ))}
                  </ul>
                </div>
              )}
              {rewindPreview.files.map((f) => (
                <div key={f.relativePath} className="hw-card">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                    <span className="hw-mono" style={{ fontWeight: 600 }}>{f.relativePath}</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {f.hasLaterHumanEdit && <span className="hw-badge hw-badge-warn">Later human edit detected</span>}
                      {f.hasConflict && <span className="hw-badge hw-badge-error">3-way conflict review required</span>}
                    </div>
                  </div>
                  <div className="hw-mono" style={{ fontSize: 11.5, background: 'var(--hw-editor-surface)', borderRadius: 8, padding: 8, overflowX: 'auto' }}>
                    {f.restoreDiff.split(/\r?\n/).map((line, i) => (
                      <div
                        key={i}
                        className={
                          line.startsWith('+') && !line.startsWith('+++')
                            ? 'hw-diff-line-add'
                            : line.startsWith('-') && !line.startsWith('---')
                              ? 'hw-diff-line-del'
                              : line.startsWith('@@')
                                ? 'hw-diff-line-hunk'
                                : ''
                        }
                      >
                        {line || ' '}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <QuickOpenModal
        mode={quickOpenMode}
        files={workspaceFiles}
        recentFiles={buffers.map((b) => b.relativePath)}
        symbols={symbols}
        activeFile={activePath}
        onSelectFile={(rel, line) => void openFile(rel, line)}
        onSelectSymbol={(sym) => activePath && void openFile(activePath, sym.line, sym.column)}
        onClose={() => setQuickOpenMode(null)}
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        preferences={preferences}
        vaultBackend={vaultBackend}
        isolationNote={isolationNote}
        profiles={profiles}
        workspace={workspace}
        localRuntimeStatus={localRuntimeStatus}
        onClose={() => setSettingsOpen(false)}
        onUpdatePreferences={handleUpdatePreferences}
        onRefreshProviders={refreshProviders}
        onUpdateWorkspace={async (patch) => {
          if (!workspace) return;
          const updated = await ipc.updateWorkspaceSettings({ workspaceId: workspace.id, ...patch });
          setWorkspace(updated);
        }}
        onDeleteWorkspaceHistory={async () => {
          if (!workspace) return;
          await ipc.deleteWorkspaceHistory(workspace.id);
          setSessions([]);
          setMessages([]);
          setRuns([]);
          setProposals([]);
          setTaskRuns([]);
          showToast('Deleted local history for this workspace.');
        }}
      />

      <CommandPalette open={paletteOpen} actions={paletteActions} onClose={() => setPaletteOpen(false)} />

      <AgentManagerModal
        open={agentManagerOpen}
        workspace={workspace}
        profiles={profiles}
        selectedProfileId={selectedProfileId}
        selectedModelId={selectedModelId}
        onClose={() => setAgentManagerOpen(false)}
        onAfterApplyTask={async () => {
          if (workspace) {
            await syncBuffersFromDiskPaths(buffersRef.current.map((b) => b.relativePath));
          }
        }}
      />
    </div>
  );
};
