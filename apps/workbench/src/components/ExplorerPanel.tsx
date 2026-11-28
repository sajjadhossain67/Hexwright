import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2
} from 'lucide-react';
import { FileNode, GitBranchInfo, GitCommitEntry, GitRepoState, ProjectSearchMatch } from '@hexwright/contracts';

interface ExplorerPanelProps {
  style?: React.CSSProperties;
  workspaceName: string | null;
  tree: FileNode[];
  activeFile: string | null;
  dirtyFiles: Set<string>;
  gitState: GitRepoState | null;
  gitBranches: GitBranchInfo[];
  gitLog: GitCommitEntry[];
  searchResults: ProjectSearchMatch[];
  onOpenFolder: () => void;
  onSelectFile: (relativePath: string, line?: number) => void;
  onRefreshTree: () => void;
  onCreateEntry: (relativePath: string, isDirectory: boolean) => Promise<void>;
  onRenameEntry: (oldPath: string, newPath: string) => Promise<void>;
  onDeleteEntry: (relativePath: string) => Promise<void>;
  onSearch: (query: string, caseSensitive: boolean, regex: boolean) => Promise<void>;
  onReplaceAll: (query: string, replacement: string, caseSensitive: boolean, regex: boolean) => Promise<{ filesModified: string[]; totalReplacements: number }>;
  onGitRefresh: () => void;
  onGitStage: (paths: string[]) => Promise<void>;
  onGitUnstage: (paths: string[]) => Promise<void>;
  onGitCommit: (message: string) => Promise<void>;
  onGitCheckout: (branch: string, create: boolean) => Promise<void>;
  onGitInspectDiff: (relativePath: string, staged: boolean) => Promise<void>;
}

export const ExplorerPanel: React.FC<ExplorerPanelProps> = ({
  style,
  workspaceName,
  tree,
  activeFile,
  dirtyFiles,
  gitState,
  gitBranches,
  gitLog,
  searchResults,
  onOpenFolder,
  onSelectFile,
  onRefreshTree,
  onCreateEntry,
  onRenameEntry,
  onDeleteEntry,
  onSearch,
  onReplaceAll,
  onGitRefresh,
  onGitStage,
  onGitUnstage,
  onGitCommit,
  onGitCheckout,
  onGitInspectDiff
}) => {
  const [section, setSection] = useState<'explorer' | 'search' | 'git'>('explorer');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [creatingMode, setCreatingMode] = useState<'file' | 'folder' | null>(null);
  const [newEntryPath, setNewEntryPath] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [searchFeedback, setSearchFeedback] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const [gitBusy, setGitBusy] = useState(false);
  const [gitFeedback, setGitFeedback] = useState<string | null>(null);

  const toggleDir = (rel: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newEntryPath.trim() || !creatingMode) return;
    await onCreateEntry(newEntryPath.trim(), creatingMode === 'folder');
    setNewEntryPath('');
    setCreatingMode(null);
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingPath || !renameValue.trim()) return;
    await onRenameEntry(renamingPath, renameValue.trim());
    setRenamingPath(null);
    setRenameValue('');
  };

  const handleSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearchFeedback(null);
    try {
      await onSearch(searchQuery.trim(), caseSensitive, useRegex);
    } catch (err) {
      setSearchFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleReplaceAll = async () => {
    if (!searchQuery.trim()) return;
    setSearchFeedback(null);
    try {
      const res = await onReplaceAll(searchQuery.trim(), replaceText, caseSensitive, useRegex);
      setSearchFeedback(`Replaced ${res.totalReplacements} occurrence(s) across ${res.filesModified.length} file(s).`);
      await onSearch(searchQuery.trim(), caseSensitive, useRegex);
    } catch (err) {
      setSearchFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCheckout = async (branch: string, create = false) => {
    if (!branch.trim()) return;
    setGitBusy(true);
    setGitFeedback(null);
    try {
      await onGitCheckout(branch.trim(), create);
      setNewBranchName('');
      setGitFeedback(create ? `Created & switched to branch ${branch.trim()}.` : `Switched to branch ${branch.trim()}.`);
    } catch (err) {
      setGitFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGitBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!commitMessage.trim()) return;
    setGitBusy(true);
    setGitFeedback(null);
    try {
      await onGitCommit(commitMessage.trim());
      setCommitMessage('');
      setGitFeedback('Committed staged changes.');
    } catch (err) {
      setGitFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGitBusy(false);
    }
  };

  const gitFileMap = new Map((gitState?.files ?? []).map((f) => [f.relativePath, f]));

  const renderNodes = (nodes: FileNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      const isDir = node.type === 'directory';
      const isOpen = expanded.has(node.relativePath);
      const isActive = activeFile === node.relativePath;
      const isDirty = dirtyFiles.has(node.relativePath);
      const gitEntry = !isDir ? gitFileMap.get(node.relativePath) : undefined;
      const gitBadge = gitEntry
        ? gitEntry.untracked
          ? 'U'
          : gitEntry.staged && !gitEntry.unstaged
            ? gitEntry.indexStatus
            : gitEntry.workTreeStatus || gitEntry.indexStatus
        : null;

      return (
        <div key={node.relativePath}>
          <div
            className="hw-tree-item-wrap"
            style={{
              paddingLeft: `${depth * 14 + 4}px`
            }}
          >
            <button
              type="button"
              className={`hw-tree-row ${isActive ? 'active' : ''}`}
              data-testid={`tree-item-${node.relativePath}`}
              onClick={() => (isDir ? toggleDir(node.relativePath) : onSelectFile(node.relativePath))}
              title={node.relativePath}
            >
              {isDir ? (
                isOpen ? (
                  <ChevronDown size={13} />
                ) : (
                  <ChevronRight size={13} />
                )
              ) : (
                <FileCode size={13} style={{ opacity: 0.72, flexShrink: 0 }} />
              )}
              {isDir && (isOpen ? <FolderOpen size={13} /> : <Folder size={13} />)}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                {node.name}
              </span>
              {gitBadge && (
                <span
                  className={`hw-badge ${gitEntry?.staged && !gitEntry.unstaged ? 'hw-badge-local' : 'hw-badge-warn'}`}
                  style={{ padding: '0 5px', fontSize: 9.5, lineHeight: '15px' }}
                  title={`Git status: ${gitBadge}`}
                >
                  {gitBadge}
                </span>
              )}
              {isDirty && <span className="hw-dirty-dot" aria-label="Unsaved changes" />}
            </button>
            <div className="hw-tree-actions">
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                style={{ width: 22, height: 22 }}
                aria-label={`Rename ${node.name}`}
                title="Rename"
                onClick={(e) => {
                  e.stopPropagation();
                  setRenamingPath(node.relativePath);
                  setRenameValue(node.relativePath);
                }}
              >
                <Pencil size={11} />
              </button>
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                style={{ width: 22, height: 22 }}
                aria-label={`Delete ${node.name}`}
                title="Delete"
                onClick={(e) => {
                  e.stopPropagation();
                  void onDeleteEntry(node.relativePath);
                }}
              >
                <Trash2 size={11} />
              </button>
            </div>
          </div>
          {isDir && isOpen && node.children && renderNodes(node.children, depth + 1)}
        </div>
      );
    });

  const stagedFiles = (gitState?.files ?? []).filter((f) => f.staged);
  const unstagedFiles = (gitState?.files ?? []).filter((f) => f.unstaged);

  return (
    <aside className="hw-glass-pane hw-left-rail" style={style} aria-label="Workspace sidebar">
      <div className="hw-pane-header">
        <div className="hw-pill-segment" role="tablist" aria-label="Sidebar view">
          <button
            type="button"
            role="tab"
            aria-selected={section === 'explorer'}
            className={section === 'explorer' ? 'active' : ''}
            onClick={() => setSection('explorer')}
            data-testid="sidebar-tab-explorer"
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'search'}
            className={section === 'search' ? 'active' : ''}
            onClick={() => setSection('search')}
            data-testid="sidebar-tab-search"
          >
            Search
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'git'}
            className={section === 'git' ? 'active' : ''}
            onClick={() => {
              setSection('git');
              onGitRefresh();
            }}
            data-testid="sidebar-tab-git"
          >
            Git{gitState?.files.length ? ` (${gitState.files.length})` : ''}
          </button>
        </div>
      </div>

      {!workspaceName ? (
        <div className="hw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14 }}>
          <div style={{ color: 'var(--hw-text-secondary)', lineHeight: 1.5 }}>
            Open a local folder to browse files, edit with diagnostics, use the terminal, or pair with Malvek.
          </div>
          <button type="button" className="hw-btn hw-btn-primary" onClick={onOpenFolder} data-testid="explorer-open-folder">
            <FolderOpen size={14} /> Open Folder
          </button>
        </div>
      ) : section === 'explorer' ? (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '6px 10px',
              borderBottom: '1px solid var(--hw-border)'
            }}
          >
            <span
              style={{
                fontWeight: 600,
                fontSize: 11.5,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                color: 'var(--hw-text-secondary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
              title={workspaceName}
            >
              {workspaceName}
            </span>
            <div style={{ display: 'flex', gap: 2 }}>
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                aria-label="New file"
                title="New File"
                onClick={() => setCreatingMode('file')}
                data-testid="btn-new-file"
              >
                <FilePlus size={13} />
              </button>
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                aria-label="New folder"
                title="New Folder"
                onClick={() => setCreatingMode('folder')}
              >
                <FolderPlus size={13} />
              </button>
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                aria-label="Refresh explorer"
                title="Refresh"
                onClick={onRefreshTree}
              >
                <RefreshCw size={13} />
              </button>
            </div>
          </div>

          {creatingMode && (
            <form onSubmit={handleCreateSubmit} style={{ padding: 8, display: 'flex', gap: 4 }}>
              <input
                className="hw-input"
                autoFocus
                placeholder={creatingMode === 'file' ? 'src/newFile.ts' : 'src/newFolder'}
                value={newEntryPath}
                onChange={(e) => setNewEntryPath(e.target.value)}
                data-testid="input-new-entry"
              />
              <button type="submit" className="hw-btn hw-btn-primary">
                Add
              </button>
              <button type="button" className="hw-btn" onClick={() => setCreatingMode(null)}>
                ×
              </button>
            </form>
          )}

          {renamingPath && (
            <form onSubmit={handleRenameSubmit} style={{ padding: 8, display: 'flex', gap: 4 }}>
              <input
                className="hw-input"
                autoFocus
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                aria-label="New relative path"
              />
              <button type="submit" className="hw-btn hw-btn-primary">
                Save
              </button>
              <button type="button" className="hw-btn" onClick={() => setRenamingPath(null)}>
                ×
              </button>
            </form>
          )}

          <div className="hw-scroll" role="tree" aria-label="Workspace files">
            {tree.length === 0 ? (
              <div style={{ padding: 12, color: 'var(--hw-text-muted)' }}>Folder is empty.</div>
            ) : (
              renderNodes(tree)
            )}
          </div>
        </>
      ) : section === 'search' ? (
        <div className="hw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10 }}>
          <form onSubmit={handleSearchSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                className="hw-input"
                placeholder="Search across repository..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                data-testid="input-project-search"
              />
              <button type="submit" className="hw-btn hw-btn-primary" aria-label="Run search">
                <Search size={13} />
              </button>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                className="hw-input"
                placeholder="Replace with..."
                value={replaceText}
                onChange={(e) => setReplaceText(e.target.value)}
                data-testid="input-project-replace"
              />
              <button
                type="button"
                className="hw-btn"
                disabled={!searchQuery.trim()}
                onClick={() => void handleReplaceAll()}
                data-testid="btn-replace-all"
              >
                Replace
              </button>
            </div>
            <div style={{ display: 'flex', gap: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
                Aa
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                <input
                  type="checkbox"
                  checked={useRegex}
                  onChange={(e) => setUseRegex(e.target.checked)}
                  data-testid="toggle-search-regex"
                />
                Regex (.*)
              </label>
            </div>
          </form>

          {searchFeedback && (
            <div className={searchFeedback.startsWith('Error:') ? 'hw-banner-error' : 'hw-card'} style={{ fontSize: 11.5 }}>
              {searchFeedback}
            </div>
          )}

          <div style={{ fontSize: 11.5, color: 'var(--hw-text-muted)' }}>
            {searchResults.length} match{searchResults.length === 1 ? '' : 'es'}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {searchResults.map((m, i) => (
              <button
                key={`${m.relativePath}:${m.line}:${i}`}
                type="button"
                className="hw-tree-row"
                style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}
                onClick={() => onSelectFile(m.relativePath, m.line)}
              >
                <span style={{ fontWeight: 600, fontSize: 11.5, color: 'var(--hw-accent-bright)' }}>
                  {m.relativePath}:{m.line}
                </span>
                <span className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-secondary)', width: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {m.lineText.trim()}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="hw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <GitBranch size={14} />
              <span>{gitState?.isGitRepo ? gitState.branch ?? 'HEAD' : 'No Git metadata'}</span>
            </div>
            <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" onClick={onGitRefresh} aria-label="Refresh Git">
              <RefreshCw size={13} />
            </button>
          </div>

          {!gitState?.isGitRepo ? (
            <div className="hw-card" style={{ color: 'var(--hw-text-secondary)' }}>
              This folder is not a Git repository. Editor, search, terminal, and Malvek workflows still operate normally.
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <textarea
                  className="hw-textarea"
                  rows={2}
                  placeholder="Commit message for staged changes..."
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  data-testid="input-git-commit"
                />
                <button
                  type="button"
                  className="hw-btn hw-btn-primary"
                  disabled={gitBusy || stagedFiles.length === 0 || !commitMessage.trim()}
                  onClick={handleCommit}
                  data-testid="btn-git-commit"
                >
                  <GitCommitHorizontal size={14} /> Commit Staged ({stagedFiles.length})
                </button>
                {gitFeedback && (
                  <div className={gitFeedback.startsWith('Error:') ? 'hw-banner-error' : 'hw-card'} style={{ fontSize: 11.5 }}>
                    {gitFeedback}
                  </div>
                )}
              </div>

              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--hw-text-secondary)' }}>
                    STAGED ({stagedFiles.length})
                  </span>
                  {stagedFiles.length > 0 && (
                    <button
                      type="button"
                      className="hw-btn hw-btn-ghost"
                      style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                      onClick={() => void onGitUnstage(stagedFiles.map((f) => f.relativePath))}
                    >
                      Unstage All
                    </button>
                  )}
                </div>
                {stagedFiles.map((f) => (
                  <div key={`staged-${f.relativePath}`} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="hw-tree-row"
                      onClick={() => void onGitInspectDiff(f.relativePath, true)}
                    >
                      <span className="hw-badge hw-badge-local">{f.indexStatus}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.relativePath}</span>
                    </button>
                    <button
                      type="button"
                      className="hw-btn hw-btn-icon"
                      style={{ width: 22, height: 22 }}
                      title="Unstage"
                      aria-label={`Unstage ${f.relativePath}`}
                      onClick={() => void onGitUnstage([f.relativePath])}
                    >
                      <Minus size={11} />
                    </button>
                  </div>
                ))}
              </div>

              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--hw-text-secondary)' }}>
                    CHANGES ({unstagedFiles.length})
                  </span>
                  {unstagedFiles.length > 0 && (
                    <button
                      type="button"
                      className="hw-btn hw-btn-ghost"
                      style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                      onClick={() => void onGitStage(unstagedFiles.map((f) => f.relativePath))}
                    >
                      Stage All
                    </button>
                  )}
                </div>
                {unstagedFiles.map((f) => (
                  <div key={`unstaged-${f.relativePath}`} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="hw-tree-row"
                      onClick={() => void onGitInspectDiff(f.relativePath, false)}
                    >
                      <span className="hw-badge hw-badge-warn">{f.untracked ? 'U' : f.workTreeStatus}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.relativePath}</span>
                    </button>
                    <button
                      type="button"
                      className="hw-btn hw-btn-icon"
                      style={{ width: 22, height: 22 }}
                      title="Stage file"
                      aria-label={`Stage ${f.relativePath}`}
                      onClick={() => void onGitStage([f.relativePath])}
                      data-testid={`git-stage-${f.relativePath}`}
                    >
                      <Plus size={11} />
                    </button>
                  </div>
                ))}
              </div>

              {/* Branches */}
              <div style={{ borderTop: '1px solid var(--hw-border)', paddingTop: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                  BRANCHES ({gitBranches.length})
                </div>
                {gitBranches.length > 0 && (
                  <select
                    className="hw-select"
                    style={{ marginBottom: 6, fontSize: 12 }}
                    aria-label="Switch Git branch"
                    disabled={gitBusy}
                    value={gitState.branch ?? ''}
                    onChange={(e) => void handleCheckout(e.target.value, false)}
                    data-testid="select-git-branch"
                  >
                    {gitBranches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.current ? `* ${b.name}` : b.name}
                      </option>
                    ))}
                  </select>
                )}
                <div style={{ display: 'flex', gap: 4 }}>
                  <input
                    className="hw-input"
                    placeholder="New branch name..."
                    value={newBranchName}
                    onChange={(e) => setNewBranchName(e.target.value)}
                  />
                  <button
                    type="button"
                    className="hw-btn"
                    disabled={gitBusy || !newBranchName.trim()}
                    onClick={() => void handleCheckout(newBranchName, true)}
                  >
                    Create
                  </button>
                </div>
              </div>

              {/* Recent Commit History */}
              {gitLog.length > 0 && (
                <div style={{ borderTop: '1px solid var(--hw-border)', paddingTop: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--hw-text-secondary)', marginBottom: 4 }}>
                    RECENT COMMITS
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {gitLog.slice(0, 8).map((c) => (
                      <div key={c.hash} style={{ fontSize: 11.5, padding: '4px 6px', borderRadius: 6, background: 'var(--hw-glass-subtle)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                          <span className="hw-mono" style={{ color: 'var(--hw-accent-bright)', fontWeight: 600 }}>{c.hash}</span>
                          <span style={{ color: 'var(--hw-text-muted)', fontSize: 10.5 }}>{c.relativeDate}</span>
                        </div>
                        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.subject}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </aside>
  );
};
