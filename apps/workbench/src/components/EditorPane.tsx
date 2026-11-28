import React, { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Columns2,
  FileDiff,
  Hash,
  Link2,
  Navigation,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Wand2,
  WrapText,
  X
} from 'lucide-react';
import {
  DiagnosticItem,
  DocumentSymbol,
  EditorBuffer,
  EditorSelection,
  HoverInfo,
  PatchProposal,
  SymbolLocation,
  ThemeMode,
  WorkspaceSettings
} from '@hexwright/contracts';
import { attachVimController, VimModeState } from '../lib/vimController';

export interface ActiveConflictReview {
  proposalId: string;
  mode: 'apply' | 'undo';
  files: Array<{
    relativePath: string;
    baseContent: string;
    currentContent: string;
    incomingContent: string;
    resolvedContent: string;
  }>;
}

interface EditorPaneProps {
  theme: ThemeMode;
  fontSize: number;
  tabSize: number;
  wordWrap: boolean;
  autoSave: boolean;
  minimap: boolean;
  vimMode: boolean;
  onToggleWordWrap: () => void;
  onToggleAutoSave: () => void;
  onSaveAllBuffers: () => void;
  buffers: EditorBuffer[];
  activePath: string | null;
  splitPath: string | null;
  diagnostics: DiagnosticItem[];
  symbols: DocumentSymbol[];
  references: SymbolLocation[];
  inlineEditOpen: boolean;
  onCloseInlineEdit: () => void;
  onSubmitInlineEdit: (instruction: string) => Promise<void>;
  onOpenInlineEdit: () => void;
  onOpenSymbolOutline: () => void;
  onFormatDocument: (relativePath: string) => Promise<void>;
  onFindReferences: (relativePath: string, line: number, column: number) => Promise<void>;
  onClearReferences: () => void;
  onJumpToReference: (ref: SymbolLocation) => void;
  onCursorPositionChange: (pos: { line: number; column: number } | null) => void;
  reviewingProposal: PatchProposal | null;
  conflictReview: ActiveConflictReview | null;
  gitDiffPreview: { title: string; diff: string } | null;
  jumpTarget: { relativePath: string; line: number; column?: number; nonce: number } | null;
  onSelectTab: (relativePath: string) => void;
  onCloseTab: (relativePath: string) => void;
  onToggleSplit: () => void;
  onChangeBuffer: (relativePath: string, nextContent: string) => void;
  onSaveBuffer: (relativePath: string, force?: boolean) => void;
  onReloadFromDisk: (relativePath: string) => void;
  onSelectionChange: (sel: EditorSelection | null) => void;
  onGoToDefinition: (relativePath: string, line: number, column: number) => void;
  onRequestHover: (relativePath: string, line: number, column: number) => Promise<HoverInfo | null>;
  onRequestInlineComplete: (relativePath: string, content: string, bufferVersion: number, line: number, column: number) => Promise<{ suggestion: string; stale: boolean } | null>;
  recentWorkspaces: WorkspaceSettings[];
  onOpenRecentWorkspace: (rootPath: string) => void;
  onOpenFolder: () => void;
  onCloseReview: () => void;
  onApplyProposal: (proposalId: string, acceptedHunkIds?: Record<string, string[]>) => Promise<void>;
  onRejectProposal: (proposalId: string) => Promise<void>;
  onUndoProposal: (proposalId: string) => Promise<void>;
  onApplyConflictResolution: (
    proposalId: string,
    resolvedFiles: Array<{ relativePath: string; content: string }>,
    markAs: 'applied' | 'undone'
  ) => Promise<void>;
  onCloseGitDiff: () => void;
  onVimStatusChange: (status: string | null) => void;
}

function inferMonacoLanguage(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript';
  if (lower.endsWith('.json') || lower.endsWith('.json5')) return 'json';
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.less')) return 'css';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.sql')) return 'sql';
  if (lower.endsWith('.sh') || lower.endsWith('.bash')) return 'shell';
  if (lower.endsWith('.ps1')) return 'powershell';
  return 'plaintext';
}

export const EditorPane: React.FC<EditorPaneProps> = ({
  theme,
  fontSize,
  tabSize,
  wordWrap,
  autoSave,
  minimap,
  vimMode,
  onToggleWordWrap,
  onToggleAutoSave,
  onSaveAllBuffers,
  buffers,
  activePath,
  splitPath,
  diagnostics,
  symbols,
  references,
  inlineEditOpen,
  onCloseInlineEdit,
  onSubmitInlineEdit,
  onOpenInlineEdit,
  onOpenSymbolOutline,
  onFormatDocument,
  onFindReferences,
  onClearReferences,
  onJumpToReference,
  onCursorPositionChange,
  reviewingProposal,
  conflictReview,
  gitDiffPreview,
  jumpTarget,
  onSelectTab,
  onCloseTab,
  onToggleSplit,
  onChangeBuffer,
  onSaveBuffer,
  onReloadFromDisk,
  onSelectionChange,
  onGoToDefinition,
  onRequestHover,
  onRequestInlineComplete,
  recentWorkspaces,
  onOpenRecentWorkspace,
  onOpenFolder,
  onCloseReview,
  onApplyProposal,
  onRejectProposal,
  onUndoProposal,
  onApplyConflictResolution,
  onCloseGitDiff,
  onVimStatusChange
}) => {
  const primaryMountRef = useRef<HTMLDivElement | null>(null);
  const splitMountRef = useRef<HTMLDivElement | null>(null);
  const diffMountRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const splitEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const suppressChangeRef = useRef(false);
  const modelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, monaco.editor.ICodeEditorViewState | null>>(new Map());
  const prevActivePathRef = useRef<string | null>(null);

  const [selectedProposalFileIdx, setSelectedProposalFileIdx] = useState(0);
  const [hunkAcceptance, setHunkAcceptance] = useState<Record<string, Set<string>>>({});
  const [resolvedConflictDrafts, setResolvedConflictDrafts] = useState<Record<string, string>>({});
  const [inlinePrompt, setInlinePrompt] = useState('');
  const [inlineBusy, setInlineBusy] = useState(false);
  const [cursorLine, setCursorLine] = useState(1);
  const [diffSideBySide, setDiffSideBySide] = useState(true);

  const activeBuffer = buffers.find((b) => b.relativePath === activePath) ?? null;
  const splitBuffer = splitPath ? buffers.find((b) => b.relativePath === splitPath) ?? null : null;
  const monacoTheme = theme === 'glass-light' ? 'hexwright-glass-light' : 'hexwright-glass-dark';

  const getOrCreateModel = (buf: EditorBuffer): monaco.editor.ITextModel => {
    const existing = modelsRef.current.get(buf.relativePath);
    if (existing && !existing.isDisposed()) {
      const lang = buf.language || inferMonacoLanguage(buf.relativePath);
      if (existing.getLanguageId() !== lang) {
        monaco.editor.setModelLanguage(existing, lang);
      }
      return existing;
    }
    const uri = monaco.Uri.parse(`file:///${buf.relativePath.replace(/^\/+/, '')}`);
    const existingByUri = monaco.editor.getModel(uri);
    const lang = buf.language || inferMonacoLanguage(buf.relativePath);
    const model = existingByUri && !existingByUri.isDisposed()
      ? existingByUri
      : monaco.editor.createModel(buf.content, lang, uri);
    modelsRef.current.set(buf.relativePath, model);
    return model;
  };

  // Dispose Monaco models for tabs that were closed so memory never leaks
  useEffect(() => {
    const openSet = new Set(buffers.map((b) => b.relativePath));
    for (const [rel, model] of [...modelsRef.current.entries()]) {
      if (!openSet.has(rel)) {
        if (!model.isDisposed()) model.dispose();
        modelsRef.current.delete(rel);
        viewStatesRef.current.delete(rel);
      }
    }
  }, [buffers]);

  // Dispose all cached models on unmount
  useEffect(() => {
    return () => {
      for (const model of modelsRef.current.values()) {
        if (!model.isDisposed()) model.dispose();
      }
      modelsRef.current.clear();
      viewStatesRef.current.clear();
    };
  }, []);

  // Reset hunk selections when switching proposal
  useEffect(() => {
    if (!reviewingProposal) return;
    setSelectedProposalFileIdx(0);
    const map: Record<string, Set<string>> = {};
    for (const f of reviewingProposal.files) {
      map[f.relativePath] = new Set(f.hunks.filter((h) => h.accepted).map((h) => h.id));
    }
    setHunkAcceptance(map);
  }, [reviewingProposal?.id]);

  // Reset conflict resolution drafts when conflict review opens
  useEffect(() => {
    if (!conflictReview) return;
    const drafts: Record<string, string> = {};
    for (const f of conflictReview.files) {
      drafts[f.relativePath] = f.resolvedContent;
    }
    setResolvedConflictDrafts(drafts);
  }, [conflictReview]);

  // Mount primary Monaco editor
  useEffect(() => {
    if (!primaryMountRef.current || reviewingProposal || conflictReview || gitDiffPreview) {
      editorRef.current?.dispose();
      editorRef.current = null;
      return;
    }
    const initialModel = activeBuffer ? getOrCreateModel(activeBuffer) : null;
    const ed = monaco.editor.create(primaryMountRef.current, {
      model: initialModel,
      theme: monacoTheme,
      automaticLayout: true,
      minimap: { enabled: minimap },
      fontSize,
      tabSize,
      wordWrap: wordWrap ? 'on' : 'off',
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      fontLigatures: true,
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      cursorSmoothCaretAnimation: 'on',
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: true, indentation: true },
      stickyScroll: { enabled: true },
      autoClosingBrackets: 'always',
      autoClosingQuotes: 'always',
      autoIndent: 'full',
      formatOnPaste: true,
      linkedEditing: true,
      quickSuggestions: true,
      suggestOnTriggerCharacters: true,
      inlineSuggest: { enabled: true },
      padding: { top: 10, bottom: 10 }
    });
    editorRef.current = ed;
    prevActivePathRef.current = activeBuffer?.relativePath ?? null;

    const changeSub = ed.onDidChangeModelContent(() => {
      if (suppressChangeRef.current) return;
      const curPath = activePathRef.current;
      if (curPath) {
        onChangeBuffer(curPath, ed.getValue());
      }
    });

    const posSub = ed.onDidChangeCursorPosition((ev) => {
      setCursorLine(ev.position.lineNumber);
      onCursorPositionChange({ line: ev.position.lineNumber, column: ev.position.column });
    });

    const selSub = ed.onDidChangeCursorSelection(() => {
      const curPath = activePathRef.current;
      const model = ed.getModel();
      const sel = ed.getSelection();
      if (!curPath || !model || !sel || sel.isEmpty()) {
        onSelectionChange(null);
        return;
      }
      onSelectionChange({
        relativePath: curPath,
        startLine: sel.startLineNumber,
        endLine: sel.endLineNumber,
        startColumn: sel.startColumn,
        endColumn: sel.endColumn,
        selectedText: model.getValueInRange(sel)
      });
    });

    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      if (activePathRef.current) onSaveBuffer(activePathRef.current);
    });

    ed.addCommand(monaco.KeyCode.F12, () => {
      const pos = ed.getPosition();
      if (activePathRef.current && pos) {
        onGoToDefinition(activePathRef.current, pos.lineNumber, pos.column);
      }
    });

    ed.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F12, () => {
      const pos = ed.getPosition();
      if (activePathRef.current && pos) {
        void onFindReferences(activePathRef.current, pos.lineNumber, pos.column);
      }
    });

    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK, () => {
      onOpenInlineEdit();
    });

    ed.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => {
      if (activePathRef.current) void onFormatDocument(activePathRef.current);
    });

    const hoverProviders = ['typescript', 'javascript'].map((lang) =>
      monaco.languages.registerHoverProvider(lang, {
        provideHover: async (_model, position) => {
          const curPath = activePathRef.current;
          if (!curPath) return null;
          try {
            const info = await onRequestHover(curPath, position.lineNumber, position.column);
            if (!info || !info.contents) return null;
            const contents: monaco.IMarkdownString[] = [{ value: `\`\`\`ts\n${info.contents}\n\`\`\`` }];
            if (info.documentation) contents.push({ value: info.documentation });
            return { contents };
          } catch {
            return null;
          }
        }
      })
    );

    const inlineProvider = monaco.languages.registerInlineCompletionsProvider(['typescript', 'javascript', 'json', 'markdown'], {
      provideInlineCompletions: async (model, position, _context, token) => {
        const curPath = activePathRef.current;
        if (!curPath) return { items: [] };
        const startVersion = model.getVersionId();
        await new Promise((r) => setTimeout(r, 320));
        if (token.isCancellationRequested || model.getVersionId() !== startVersion) {
          return { items: [] };
        }
        try {
          const res = await onRequestInlineComplete(
            curPath,
            model.getValue(),
            startVersion,
            position.lineNumber,
            position.column
          );
          if (!res || res.stale || !res.suggestion || token.isCancellationRequested || model.getVersionId() !== startVersion) {
            return { items: [] };
          }
          return {
            items: [
              {
                insertText: res.suggestion,
                range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
              }
            ]
          };
        } catch {
          return { items: [] };
        }
      },
      freeInlineCompletions: () => {}
    });

    return () => {
      if (prevActivePathRef.current) {
        viewStatesRef.current.set(prevActivePathRef.current, ed.saveViewState());
      }
      changeSub.dispose();
      posSub.dispose();
      selSub.dispose();
      for (const hp of hoverProviders) hp.dispose();
      inlineProvider.dispose();
      ed.setModel(null);
      ed.dispose();
      editorRef.current = null;
    };
  }, [Boolean(activeBuffer), Boolean(reviewingProposal), Boolean(conflictReview), Boolean(gitDiffPreview)]);

  const activePathRef = useRef<string | null>(activePath);
  activePathRef.current = activePath;

  // Swap per-file Monaco ITextModel on tab switch (preserving full Ctrl+Z undo stack & scroll/cursor view state!)
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || !activeBuffer) return;

    const prevPath = prevActivePathRef.current;
    if (prevPath && prevPath !== activeBuffer.relativePath) {
      viewStatesRef.current.set(prevPath, ed.saveViewState());
    }

    const model = getOrCreateModel(activeBuffer);
    if (ed.getModel() !== model) {
      suppressChangeRef.current = true;
      ed.setModel(model);
      const savedView = viewStatesRef.current.get(activeBuffer.relativePath);
      if (savedView) ed.restoreViewState(savedView);
      suppressChangeRef.current = false;
    }
    prevActivePathRef.current = activeBuffer.relativePath;

    // Push external updates (e.g., Malvek apply / format / disk reload) without destroying Monaco undo history
    if (model.getValue() !== activeBuffer.content) {
      suppressChangeRef.current = true;
      const pos = ed.getPosition();
      model.pushEditOperations(
        [],
        [{ range: model.getFullModelRange(), text: activeBuffer.content }],
        () => null
      );
      if (pos) ed.setPosition(pos);
      suppressChangeRef.current = false;
    }
  }, [activeBuffer?.relativePath, activeBuffer?.content, activeBuffer?.language]);

  // Sync theme and editor options
  useEffect(() => {
    monaco.editor.setTheme(monacoTheme);
    editorRef.current?.updateOptions({
      fontSize,
      tabSize,
      wordWrap: wordWrap ? 'on' : 'off',
      minimap: { enabled: minimap }
    });
    splitEditorRef.current?.updateOptions({ fontSize, tabSize, wordWrap: wordWrap ? 'on' : 'off' });
  }, [monacoTheme, fontSize, tabSize, wordWrap, minimap]);

  // Attach optional Vim controller
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || !vimMode) {
      onVimStatusChange(null);
      return;
    }
    const handle = attachVimController(ed, {
      onModeChange: (m: VimModeState, pending: string) => {
        onVimStatusChange(pending ? `VIM ${m} ${pending}` : `VIM ${m}`);
      },
      onSave: () => {
        if (activePathRef.current) onSaveBuffer(activePathRef.current);
      }
    });
    return () => handle.dispose();
  }, [vimMode, Boolean(reviewingProposal), Boolean(conflictReview), Boolean(gitDiffPreview)]);

  // Sync TS/JS diagnostics markers
  useEffect(() => {
    const ed = editorRef.current;
    const model = ed?.getModel();
    if (!model || !activePath) return;
    const fileDiags = diagnostics.filter((d) => d.relativePath === activePath);
    monaco.editor.setModelMarkers(
      model,
      'hexwright-ts',
      fileDiags.map((d) => ({
        startLineNumber: d.startLine,
        startColumn: d.startColumn,
        endLineNumber: d.endLine,
        endColumn: d.endColumn,
        message: `${d.message} (TS${d.code})`,
        severity:
          d.severity === 'error'
            ? monaco.MarkerSeverity.Error
            : d.severity === 'warning'
              ? monaco.MarkerSeverity.Warning
              : monaco.MarkerSeverity.Info
      }))
    );
  }, [diagnostics, activePath]);

  // Handle jump-to-line targets
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || !jumpTarget || jumpTarget.relativePath !== activePath) return;
    ed.revealLineInCenter(jumpTarget.line);
    ed.setPosition({ lineNumber: jumpTarget.line, column: jumpTarget.column ?? 1 });
    ed.focus();
  }, [jumpTarget?.nonce, activePath]);

  // Mount secondary split Monaco editor sharing the same live ITextModel for real-time synced editing
  useEffect(() => {
    if (!splitMountRef.current || !splitBuffer || reviewingProposal || conflictReview || gitDiffPreview) {
      splitEditorRef.current?.setModel(null);
      splitEditorRef.current?.dispose();
      splitEditorRef.current = null;
      return;
    }
    const splitModel = getOrCreateModel(splitBuffer);
    const ed = monaco.editor.create(splitMountRef.current, {
      model: splitModel,
      theme: monacoTheme,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize,
      tabSize,
      wordWrap: wordWrap ? 'on' : 'off',
      readOnly: false,
      bracketPairColorization: { enabled: true },
      autoClosingBrackets: 'always',
      autoClosingQuotes: 'always',
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace"
    });
    splitEditorRef.current = ed;
    const sub = ed.onDidChangeModelContent(() => {
      if (suppressChangeRef.current) return;
      onChangeBuffer(splitBuffer.relativePath, ed.getValue());
    });
    return () => {
      sub.dispose();
      ed.setModel(null);
      ed.dispose();
      splitEditorRef.current = null;
    };
  }, [splitBuffer?.relativePath, Boolean(reviewingProposal), Boolean(conflictReview), Boolean(gitDiffPreview)]);

  // Mount syntax-highlighted Monaco DiffEditor for Patch Proposal review (supports Side-by-Side & Inline)
  useEffect(() => {
    if (!reviewingProposal || !diffMountRef.current) {
      diffEditorRef.current?.dispose();
      diffEditorRef.current = null;
      return;
    }
    const file = reviewingProposal.files[selectedProposalFileIdx];
    if (!file) return;

    const lang = inferMonacoLanguage(file.relativePath);
    const diffEd = monaco.editor.createDiffEditor(diffMountRef.current, {
      theme: monacoTheme,
      automaticLayout: true,
      readOnly: true,
      renderSideBySide: diffSideBySide,
      fontSize,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace"
    });
    const origModel = monaco.editor.createModel(file.originalContent, lang);
    const modModel = monaco.editor.createModel(file.proposedContent, lang);
    diffEd.setModel({ original: origModel, modified: modModel });
    diffEditorRef.current = diffEd;

    return () => {
      diffEd.dispose();
      origModel.dispose();
      modModel.dispose();
      diffEditorRef.current = null;
    };
  }, [reviewingProposal?.id, selectedProposalFileIdx, monacoTheme, fontSize, diffSideBySide]);

  const toggleHunk = (relativePath: string, hunkId: string) => {
    setHunkAcceptance((prev) => {
      const next = { ...prev };
      const set = new Set(next[relativePath] ?? []);
      if (set.has(hunkId)) set.delete(hunkId);
      else set.add(hunkId);
      next[relativePath] = set;
      return next;
    });
  };

  return (
    <section className="hw-glass-pane hw-editor-pane" aria-label="Editor workbench">
      {/* Tabs & Editor Toolbar */}
      <div className="hw-tabs-bar" role="tablist" aria-label="Open files">
        {buffers.map((b) => {
          const isActive = b.relativePath === activePath && !reviewingProposal && !conflictReview && !gitDiffPreview;
          return (
            <div
              key={b.relativePath}
              role="tab"
              aria-selected={isActive}
              className={`hw-tab ${isActive ? 'active' : ''}`}
              onClick={() => {
                onCloseReview();
                onCloseGitDiff();
                onSelectTab(b.relativePath);
              }}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(b.relativePath);
                }
              }}
              data-testid={`editor-tab-${b.relativePath}`}
            >
              <span>{b.relativePath.split('/').pop()}</span>
              {b.isDirty && <span className="hw-dirty-dot" title="Unsaved changes" />}
              {b.externalChangeDetected && (
                <span className="hw-badge hw-badge-warn" style={{ padding: '0 4px', fontSize: 10 }}>
                  Disk Changed
                </span>
              )}
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                style={{ width: 16, height: 16 }}
                aria-label={`Close ${b.relativePath}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(b.relativePath);
                }}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}

        {reviewingProposal && (
          <div className="hw-tab active" data-testid="tab-patch-review">
            <FileDiff size={13} />
            <span>Patch Review ({reviewingProposal.files.length})</span>
            <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" style={{ width: 16, height: 16 }} onClick={onCloseReview}>
              <X size={11} />
            </button>
          </div>
        )}

        {gitDiffPreview && (
          <div className="hw-tab active">
            <FileDiff size={13} />
            <span>{gitDiffPreview.title}</span>
            <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" style={{ width: 16, height: 16 }} onClick={onCloseGitDiff}>
              <X size={11} />
            </button>
          </div>
        )}

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
          {activeBuffer && !reviewingProposal && !conflictReview && (
            <>
              <button
                type="button"
                className="hw-btn"
                title="Inline Malvek Edit (Ctrl+K)"
                onClick={onOpenInlineEdit}
                data-testid="btn-inline-edit"
              >
                <Sparkles size={12} style={{ color: 'var(--hw-accent-bright)' }} /> Inline Edit
              </button>
              <button
                type="button"
                className="hw-btn"
                title="Go to Definition (F12)"
                onClick={() => {
                  const pos = editorRef.current?.getPosition();
                  if (pos) onGoToDefinition(activeBuffer.relativePath, pos.lineNumber, pos.column);
                }}
                data-testid="btn-go-to-definition"
              >
                <Navigation size={12} /> Def
              </button>
              <button
                type="button"
                className="hw-btn"
                title="Find All References (Shift+F12)"
                onClick={() => {
                  const pos = editorRef.current?.getPosition();
                  if (pos) void onFindReferences(activeBuffer.relativePath, pos.lineNumber, pos.column);
                }}
                data-testid="btn-find-references"
              >
                <Link2 size={12} /> Refs
              </button>
              <button
                type="button"
                className="hw-btn"
                title="Format Document (Shift+Alt+F)"
                onClick={() => void onFormatDocument(activeBuffer.relativePath)}
                data-testid="btn-format-document"
              >
                <Wand2 size={12} /> Format
              </button>
              <button
                type="button"
                className="hw-btn hw-btn-icon"
                title="Find & Replace in File (Ctrl+H)"
                aria-label="Find and Replace"
                onClick={() => {
                  editorRef.current?.focus();
                  editorRef.current?.trigger('hexwright', 'editor.action.startFindReplaceAction', null);
                }}
                data-testid="btn-editor-find"
              >
                <Search size={12} />
              </button>
              <button
                type="button"
                className={`hw-btn hw-btn-icon ${wordWrap ? 'hw-btn-active-glass' : ''}`}
                title="Toggle Word Wrap (Alt+Z)"
                aria-label="Toggle word wrap"
                onClick={onToggleWordWrap}
                data-testid="btn-toggle-wrap"
              >
                <WrapText size={12} />
              </button>
              <button
                type="button"
                className={`hw-btn ${autoSave ? 'hw-btn-active-glass' : ''}`}
                title="Automatically save edits after 900ms idle"
                onClick={onToggleAutoSave}
                data-testid="btn-toggle-autosave"
              >
                Auto {autoSave ? 'On' : 'Off'}
              </button>
              <button
                type="button"
                className="hw-btn"
                disabled={!activeBuffer.isDirty}
                onClick={() => onSaveBuffer(activeBuffer.relativePath)}
                data-testid="btn-save-file"
              >
                <Save size={12} /> Save
              </button>
              {buffers.filter((b) => b.isDirty).length > 1 && (
                <button
                  type="button"
                  className="hw-btn"
                  title="Save All Open Files (Ctrl+Shift+S)"
                  onClick={onSaveAllBuffers}
                  data-testid="btn-save-all"
                >
                  Save All
                </button>
              )}
              <button
                type="button"
                className="hw-btn hw-btn-icon"
                title="Toggle Split Editor"
                aria-label="Toggle split editor"
                onClick={onToggleSplit}
                data-testid="btn-split-editor"
              >
                <Columns2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Liquid Glass Breadcrumbs + Active Symbol */}
      {activeBuffer && !reviewingProposal && !conflictReview && !gitDiffPreview && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '4px 12px',
            borderBottom: '1px solid var(--hw-border)',
            fontSize: 11.5,
            color: 'var(--hw-text-secondary)',
            gap: 8
          }}
          data-testid="editor-breadcrumbs"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, overflow: 'hidden' }}>
            {activeBuffer.relativePath.split('/').map((seg, i, arr) => (
              <React.Fragment key={`${seg}-${i}`}>
                {i > 0 && <ChevronRight size={11} style={{ opacity: 0.6 }} />}
                <span style={{ color: i === arr.length - 1 ? 'var(--hw-text-primary)' : undefined, fontWeight: i === arr.length - 1 ? 600 : 400 }}>
                  {seg}
                </span>
              </React.Fragment>
            ))}
            {(() => {
              const activeSym = [...symbols]
                .filter((s) => cursorLine >= s.line && cursorLine <= s.endLine)
                .sort((a, b) => a.endLine - a.line - (b.endLine - b.line))[0];
              return activeSym ? (
                <>
                  <ChevronRight size={11} style={{ opacity: 0.6 }} />
                  <button
                    type="button"
                    className="hw-badge hw-badge-accent"
                    style={{ cursor: 'pointer', padding: '1px 6px' }}
                    onClick={onOpenSymbolOutline}
                  >
                    <Hash size={10} /> {activeSym.name}
                  </button>
                </>
              ) : null;
            })()}
          </div>
          <button
            type="button"
            className="hw-btn hw-btn-ghost"
            style={{ height: 22, fontSize: 11, padding: '0 6px' }}
            onClick={onOpenSymbolOutline}
            data-testid="btn-symbol-outline"
          >
            <Hash size={11} /> Outline ({symbols.length})
          </button>
        </div>
      )}

      {/* Cursor-style Inline Malvek Edit Bar (Ctrl+K) */}
      {inlineEditOpen && activeBuffer && !reviewingProposal && !conflictReview && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!inlinePrompt.trim() || inlineBusy) return;
            setInlineBusy(true);
            try {
              await onSubmitInlineEdit(inlinePrompt.trim());
              setInlinePrompt('');
              onCloseInlineEdit();
            } finally {
              setInlineBusy(false);
            }
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            margin: '8px 12px 0',
            padding: '8px 10px',
            borderRadius: 12,
            background: 'var(--hw-glass-elevated)',
            border: '1px solid var(--hw-accent-border)',
            boxShadow: 'var(--hw-specular), var(--hw-shadow-glass)'
          }}
          data-testid="inline-edit-bar"
        >
          <Sparkles size={14} style={{ color: 'var(--hw-accent-bright)', flexShrink: 0 }} />
          <input
            className="hw-input"
            autoFocus
            placeholder={`Inline edit ${activeBuffer.relativePath} with Malvek (generates reviewable diff)...`}
            value={inlinePrompt}
            onChange={(e) => setInlinePrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onCloseInlineEdit();
            }}
            data-testid="input-inline-edit"
          />
          <button type="submit" className="hw-btn hw-btn-primary" disabled={inlineBusy || !inlinePrompt.trim()}>
            {inlineBusy ? 'Generating...' : 'Generate Diff'}
          </button>
          <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" onClick={onCloseInlineEdit} aria-label="Close inline edit">
            <X size={13} />
          </button>
        </form>
      )}

      {/* Find All References Inline Drawer */}
      {references.length > 0 && !reviewingProposal && !conflictReview && (
        <div
          className="hw-card"
          style={{ margin: '8px 12px 0', maxHeight: 140, overflow: 'auto' }}
          data-testid="references-drawer"
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
            <strong style={{ fontSize: 11.5 }}>References ({references.length})</strong>
            <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" style={{ width: 20, height: 20 }} onClick={onClearReferences}>
              <X size={11} />
            </button>
          </div>
          {references.map((r, i) => (
            <button
              key={`${r.relativePath}:${r.line}:${r.column}:${i}`}
              type="button"
              className="hw-tree-row"
              style={{ justifyContent: 'space-between', padding: '4px 6px', fontSize: 11.5 }}
              onClick={() => onJumpToReference(r)}
            >
              <span className="hw-mono" style={{ color: 'var(--hw-accent-bright)', fontWeight: 600 }}>
                {r.relativePath}:{r.line}:{r.column}
              </span>
              <span className="hw-mono" style={{ color: 'var(--hw-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '65%' }}>
                {r.preview}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* External Disk Edit Conflict Banner */}
      {activeBuffer?.externalChangeDetected && !reviewingProposal && !conflictReview && (
        <div
          className="hw-banner-warn"
          style={{ margin: '8px 10px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
          data-testid="external-conflict-banner"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={15} />
            <span>
              <strong>External Edit Conflict:</strong> {activeBuffer.relativePath} changed on disk while you have unsaved edits.
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="hw-btn" onClick={() => onReloadFromDisk(activeBuffer.relativePath)}>
              Reload Disk Version
            </button>
            <button type="button" className="hw-btn hw-btn-primary" onClick={() => onSaveBuffer(activeBuffer.relativePath, true)}>
              Keep & Overwrite Disk
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area: 3-Way Conflict Review | Patch Diff Review | Git Diff | Monaco Editor */}
      {conflictReview ? (
        <div className="hw-scroll" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="three-way-conflict-view">
          <div className="hw-banner-error" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>
              <strong>3-Way Conflict Review ({conflictReview.mode === 'undo' ? 'Selective Undo' : 'Concurrent Edit'}):</strong>{' '}
              The same lines were modified by you and Malvek. Review and edit the resolved file content below before applying.
            </span>
            <button
              type="button"
              className="hw-btn hw-btn-primary"
              onClick={() =>
                void onApplyConflictResolution(
                  conflictReview.proposalId,
                  conflictReview.files.map((f) => ({
                    relativePath: f.relativePath,
                    content: resolvedConflictDrafts[f.relativePath] ?? f.resolvedContent
                  })),
                  conflictReview.mode === 'undo' ? 'undone' : 'applied'
                )
              }
              data-testid="btn-apply-conflict-resolution"
            >
              <Check size={13} /> Apply Resolved Files
            </button>
          </div>

          {conflictReview.files.map((f) => (
            <div key={f.relativePath} className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 600 }}>{f.relativePath}</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>Current (Your Buffer)</div>
                  <pre className="hw-mono" style={{ fontSize: 11.5, margin: 0, padding: 8, background: 'var(--hw-editor-surface)', borderRadius: 8, overflow: 'auto', maxHeight: 160 }}>
                    {f.currentContent}
                  </pre>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                    {conflictReview.mode === 'undo' ? 'Original Before Agent' : 'Incoming Agent Patch'}
                  </div>
                  <pre className="hw-mono" style={{ fontSize: 11.5, margin: 0, padding: 8, background: 'var(--hw-editor-surface)', borderRadius: 8, overflow: 'auto', maxHeight: 160 }}>
                    {f.incomingContent}
                  </pre>
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>Resolved Output (Editable)</div>
                <textarea
                  className="hw-textarea hw-mono"
                  rows={8}
                  value={resolvedConflictDrafts[f.relativePath] ?? f.resolvedContent}
                  onChange={(e) => setResolvedConflictDrafts((prev) => ({ ...prev, [f.relativePath]: e.target.value }))}
                />
              </div>
            </div>
          ))}
        </div>
      ) : reviewingProposal ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 12px',
              borderBottom: '1px solid var(--hw-border)',
              gap: 8,
              flexWrap: 'wrap'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                className={`hw-badge ${
                  reviewingProposal.status === 'applied' || reviewingProposal.status === 'partially_applied'
                    ? 'hw-badge-local'
                    : reviewingProposal.status === 'conflict' || reviewingProposal.status === 'rejected'
                      ? 'hw-badge-error'
                      : 'hw-badge-accent'
                }`}
              >
                {reviewingProposal.status}
              </span>
              <span style={{ fontWeight: 600 }}>{reviewingProposal.summary}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <button
                type="button"
                className="hw-btn"
                title="Toggle Side-by-Side or Inline Diff View"
                onClick={() => setDiffSideBySide((v) => !v)}
                data-testid="btn-toggle-diff-layout"
              >
                {diffSideBySide ? 'Inline Diff' : 'Side-by-Side'}
              </button>
              {reviewingProposal.status === 'pending' || reviewingProposal.status === 'conflict' ? (
                <>
                  <button
                    type="button"
                    className="hw-btn hw-btn-primary"
                    onClick={() => {
                      const accepted: Record<string, string[]> = {};
                      for (const [rel, set] of Object.entries(hunkAcceptance)) {
                        accepted[rel] = [...set];
                      }
                      void onApplyProposal(reviewingProposal.id, accepted);
                    }}
                    data-testid="btn-apply-patch"
                  >
                    <Check size={13} /> Apply Selected Hunks
                  </button>
                  <button
                    type="button"
                    className="hw-btn hw-btn-danger"
                    onClick={() => void onRejectProposal(reviewingProposal.id)}
                    data-testid="btn-reject-patch"
                  >
                    <X size={13} /> Reject
                  </button>
                </>
              ) : reviewingProposal.status === 'applied' || reviewingProposal.status === 'partially_applied' ? (
                <button
                  type="button"
                  className="hw-btn"
                  onClick={() => void onUndoProposal(reviewingProposal.id)}
                  data-testid="btn-undo-patch"
                >
                  <RotateCcw size={13} /> Undo Agent Patch
                </button>
              ) : null}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 6, padding: '6px 12px', borderBottom: '1px solid var(--hw-border)', overflowX: 'auto' }}>
            {reviewingProposal.files.map((f, idx) => (
              <button
                key={f.relativePath}
                type="button"
                className={`hw-tab ${idx === selectedProposalFileIdx ? 'active' : ''}`}
                onClick={() => setSelectedProposalFileIdx(idx)}
              >
                <span>{f.relativePath}</span>
                <span className="hw-badge">{f.hunks.length} hunk{f.hunks.length === 1 ? '' : 's'}</span>
              </button>
            ))}
          </div>

          {/* Hunk selector strip */}
          {reviewingProposal.files[selectedProposalFileIdx] && (
            <div style={{ display: 'flex', gap: 8, padding: '6px 12px', borderBottom: '1px solid var(--hw-border)', flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>Hunks:</span>
              {reviewingProposal.files[selectedProposalFileIdx]!.hunks.map((h, i) => {
                const rel = reviewingProposal.files[selectedProposalFileIdx]!.relativePath;
                const checked = hunkAcceptance[rel]?.has(h.id) ?? true;
                return (
                  <label key={h.id} className="hw-badge" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleHunk(rel, h.id)}
                    />
                    Hunk #{i + 1} (L{h.oldStart}→L{h.newStart})
                  </label>
                );
              })}
            </div>
          )}

          <div ref={diffMountRef} style={{ flex: 1, minHeight: 0 }} />
        </div>
      ) : gitDiffPreview ? (
        <div className="hw-scroll" style={{ padding: 12, background: 'var(--hw-editor-surface)' }}>
          <div className="hw-mono" style={{ fontSize: 12, lineHeight: 1.55 }}>
            {(gitDiffPreview.diff || '(No diff output)').split(/\r?\n/).map((line, i) => {
              const cls = line.startsWith('+') && !line.startsWith('+++')
                ? 'hw-diff-line-add'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'hw-diff-line-del'
                  : line.startsWith('@@')
                    ? 'hw-diff-line-hunk'
                    : '';
              return (
                <div key={i} className={cls} style={{ padding: '0 8px', whiteSpace: 'pre-wrap' }}>
                  {line || ' '}
                </div>
              );
            })}
          </div>
        </div>
      ) : !activeBuffer ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 14,
            color: 'var(--hw-text-secondary)',
            padding: 24,
            textAlign: 'center'
          }}
        >
          <div style={{ fontSize: 19, fontWeight: 650, color: 'var(--hw-text-primary)', letterSpacing: '-0.02em' }}>
            Ready to build
          </div>
          <div style={{ maxWidth: 440, lineHeight: 1.55 }}>
            Open a file from the Explorer on the left, press <kbd>Ctrl+Shift+P</kbd> for the Command Palette, or select a function and ask Malvek on the right.
          </div>
          <button type="button" className="hw-btn hw-btn-primary" onClick={onOpenFolder}>
            Open Repository Folder
          </button>
          {recentWorkspaces.length > 0 && (
            <div className="hw-card" style={{ width: 'min(420px, 90%)', textAlign: 'left' }}>
              <div style={{ fontSize: 11, fontWeight: 650, color: 'var(--hw-text-muted)', textTransform: 'uppercase', marginBottom: 6 }}>
                Recent Workspaces
              </div>
              {recentWorkspaces.slice(0, 5).map((ws) => (
                <button
                  key={ws.id}
                  type="button"
                  className="hw-tree-row"
                  style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 1 }}
                  onClick={() => onOpenRecentWorkspace(ws.rootPath)}
                >
                  <span style={{ fontWeight: 600 }}>{ws.name}</span>
                  <span className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>
                    {ws.rootPath}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', background: 'var(--hw-editor-surface)' }}>
          <div ref={primaryMountRef} style={{ flex: 1, minWidth: 0, height: '100%' }} data-testid="monaco-editor-primary" />
          {splitBuffer && (
            <div
              style={{
                flex: 1,
                minWidth: 0,
                height: '100%',
                borderLeft: '1px solid var(--hw-border)',
                display: 'flex',
                flexDirection: 'column'
              }}
            >
              <div style={{ padding: '4px 10px', fontSize: 11.5, color: 'var(--hw-text-secondary)', borderBottom: '1px solid var(--hw-border)' }}>
                Split: {splitBuffer.relativePath}
              </div>
              <div ref={splitMountRef} style={{ flex: 1, minHeight: 0 }} />
            </div>
          )}
        </div>
      )}
    </section>
  );
};
