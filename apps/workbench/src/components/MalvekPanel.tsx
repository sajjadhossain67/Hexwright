import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileDiff,
  History,
  ImagePlus,
  Pin,
  Plus,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X
} from 'lucide-react';
import {
  AgentMode,
  ContextPreview,
  EditorSelection,
  ImageAttachment,
  MessageRecord,
  PatchProposal,
  ProviderProfile,
  RunRecord,
  SessionRecord,
  ToolCallLog
} from '@hexwright/contracts';

/** Zero-dependency XSS-safe fenced code block renderer with one-click Copy & Apply to Active File */
const MessageBody: React.FC<{
  content: string;
  activeFilePath: string | null;
  onApplySnippet?: (code: string, targetPath?: string) => void;
}> = ({ content, activeFilePath, onApplySnippet }) => {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [appliedIdx, setAppliedIdx] = useState<number | null>(null);
  const parts: Array<{ type: 'text' | 'code'; lang?: string; pathHint?: string; value: string }> = [];
  const regex = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(content)) !== null) {
    if (m.index > lastIdx) {
      parts.push({ type: 'text', value: content.slice(lastIdx, m.index) });
    }
    const info = (m[1] || '').trim();
    const pathMatch =
      /path=["']([^"']+)["']/.exec(info) ||
      /:\s*([A-Za-z0-9_./ -]+\.[A-Za-z0-9]{1,10})$/.exec(info) ||
      /\s([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,10})$/.exec(info);
    const lang = info.split(/[\s:]/)[0] || 'code';
    parts.push({
      type: 'code',
      lang,
      pathHint: pathMatch?.[1],
      value: (m[2] ?? '').replace(/\n$/, '')
    });
    lastIdx = regex.lastIndex;
  }
  if (lastIdx < content.length) {
    parts.push({ type: 'text', value: content.slice(lastIdx) });
  }
  if (parts.length === 0) return <div>{content}</div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {parts.map((part, idx) =>
        part.type === 'text' ? (
          <div key={idx} style={{ whiteSpace: 'pre-wrap' }}>
            {part.value}
          </div>
        ) : (
          <div
            key={idx}
            style={{
              borderRadius: 10,
              border: '1px solid var(--hw-border)',
              background: 'var(--hw-editor-surface)',
              overflow: 'hidden'
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '4px 8px',
                borderBottom: '1px solid var(--hw-hairline)',
                fontSize: 10.5,
                color: 'var(--hw-text-muted)',
                background: 'var(--hw-glass-subtle)',
                gap: 6
              }}
            >
              <span className="hw-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {part.pathHint ? `${part.pathHint} (${part.lang})` : part.lang}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                {onApplySnippet && (part.pathHint || activeFilePath) && (
                  <button
                    type="button"
                    className="hw-btn hw-btn-ghost"
                    style={{ height: 20, padding: '0 6px', fontSize: 10.5, color: 'var(--hw-accent-bright)' }}
                    title={`Apply code block to ${part.pathHint || activeFilePath}`}
                    onClick={() => {
                      onApplySnippet(part.value, part.pathHint || activeFilePath || undefined);
                      setAppliedIdx(idx);
                      setTimeout(() => setAppliedIdx((c) => (c === idx ? null : c)), 1800);
                    }}
                    data-testid={`btn-apply-snippet-${idx}`}
                  >
                    {appliedIdx === idx ? <Check size={10} /> : <FileDiff size={10} />}
                    {appliedIdx === idx ? 'Applied' : 'Apply'}
                  </button>
                )}
                <button
                  type="button"
                  className="hw-btn hw-btn-ghost"
                  style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    void navigator.clipboard?.writeText(part.value);
                    setCopiedIdx(idx);
                    setTimeout(() => setCopiedIdx((c) => (c === idx ? null : c)), 1800);
                  }}
                >
                  {copiedIdx === idx ? <Check size={10} /> : <Copy size={10} />}
                  {copiedIdx === idx ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
            <pre className="hw-mono" style={{ margin: 0, padding: '8px 10px', fontSize: 11.5, overflowX: 'auto', lineHeight: 1.45 }}>
              {part.value}
            </pre>
          </div>
        )
      )}
    </div>
  );
};

interface MalvekPanelProps {
  style?: React.CSSProperties;
  agentName: string;
  workspaceId: string | null;
  activeFilePath: string | null;
  autoApplyEdits: boolean;
  onToggleAutoApplyEdits: (enabled: boolean) => void;
  onApplyCodeSnippet: (code: string, targetPath?: string) => Promise<void>;
  mode: AgentMode;
  onModeChange: (m: AgentMode) => void;
  profiles: ProviderProfile[];
  selectedProfileId: string | null;
  selectedModelId: string;
  onSelectProvider: (profileId: string, modelId: string) => void;
  onModelIdOverride: (modelId: string) => void;
  onOpenSettings: (tab?: 'models' | 'local' | 'workspace' | 'appearance') => void;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onDeleteSession: (sessionId: string) => void;
  onExportSession: (sessionId: string) => void;
  messages: MessageRecord[];
  runs: RunRecord[];
  toolCallsByRun: Record<string, ToolCallLog[]>;
  proposals: PatchProposal[];
  activeRun: RunRecord | null;
  streamingText: string;
  selection: EditorSelection | null;
  contextPreview: ContextPreview | null;
  workspaceFiles: string[];
  pinnedFiles: string[];
  excludedFiles: string[];
  attachedImages: ImageAttachment[];
  onAddImage: (img: ImageAttachment) => void;
  onRemoveImage: (idx: number) => void;
  onTogglePinFile: (relPath: string) => void;
  onToggleExcludeFile: (relPath: string) => void;
  prompt: string;
  onPromptChange: (val: string) => void;
  onSend: (confirmedHostedSwitch?: boolean, promptOverride?: string) => Promise<void>;
  onStop: () => Promise<void>;
  onOpenCitation: (relativePath: string, line: number) => void;
  onInspectProposal: (proposal: PatchProposal) => void;
  onApplyProposal: (proposalId: string) => Promise<void>;
  onUndoProposal: (proposalId: string) => Promise<void>;
  onPreviewRewind: (proposalId: string) => Promise<void>;
  onRejectProposal: (proposalId: string) => Promise<void>;
  onForkAtMessage: (messageId: string) => Promise<void>;
  onCollapse: () => void;
  recoveryInterruptedRuns: RunRecord[];
}

export const MalvekPanel: React.FC<MalvekPanelProps> = ({
  style,
  agentName,
  workspaceId,
  activeFilePath,
  autoApplyEdits,
  onToggleAutoApplyEdits,
  onApplyCodeSnippet,
  mode,
  onModeChange,
  profiles,
  selectedProfileId,
  selectedModelId,
  onSelectProvider,
  onModelIdOverride,
  onOpenSettings,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  onExportSession,
  messages,
  runs,
  toolCallsByRun,
  proposals,
  activeRun,
  streamingText,
  selection,
  contextPreview,
  workspaceFiles,
  pinnedFiles,
  excludedFiles,
  attachedImages,
  onAddImage,
  onRemoveImage,
  onTogglePinFile,
  onToggleExcludeFile,
  prompt,
  onPromptChange,
  onSend,
  onStop,
  onOpenCitation,
  onInspectProposal,
  onApplyProposal,
  onUndoProposal,
  onPreviewRewind,
  onRejectProposal,
  onForkAtMessage,
  onCollapse,
  recoveryInterruptedRuns
}) => {
  const [showContextDrawer, setShowContextDrawer] = useState(false);
  const [pendingHostedConfirm, setPendingHostedConfirm] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeProfile = profiles.find((p) => p.id === selectedProfileId) ?? null;
  const isRunning = Boolean(
    activeRun && ['planning', 'streaming', 'applying', 'testing'].includes(activeRun.status)
  );

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!prompt.trim() || isRunning) return;
    if (contextPreview?.switchingFromLocalToHosted && !pendingHostedConfirm) {
      setPendingHostedConfirm(true);
      return;
    }
    setPendingHostedConfirm(false);
    await onSend(true);
  };

  return (
    <aside className="hw-glass-pane hw-right-agent" style={style} aria-label={`${agentName} coding agent panel`} data-testid="malvek-panel">
      {/* Header */}
      <div className="hw-pane-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Sparkles size={15} style={{ color: 'var(--hw-accent-bright)' }} />
          <span style={{ fontWeight: 650 }}>{agentName}</span>
          {activeProfile && (
            <span className={`hw-badge ${activeProfile.isLocal ? 'hw-badge-local' : 'hw-badge-hosted'}`}>
              {activeProfile.isLocal ? 'Local' : 'Hosted'}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="hw-btn hw-btn-ghost hw-btn-icon"
            title="New session"
            aria-label="New session"
            onClick={onNewSession}
            data-testid="btn-new-session"
          >
            <Plus size={14} />
          </button>
          {activeSessionId && (
            <>
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                title="Export session JSON"
                aria-label="Export session"
                onClick={() => onExportSession(activeSessionId)}
              >
                <Download size={13} />
              </button>
              <button
                type="button"
                className="hw-btn hw-btn-ghost hw-btn-icon"
                title="Delete session"
                aria-label="Delete session"
                onClick={() => onDeleteSession(activeSessionId)}
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
          <button
            type="button"
            className="hw-btn hw-btn-ghost hw-btn-icon"
            title={`Collapse ${agentName}`}
            aria-label={`Collapse ${agentName}`}
            onClick={onCollapse}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      </div>

      {/* Mode Switcher & Model Selector Bar */}
      <div style={{ padding: '9px 12px', borderBottom: '1px solid var(--hw-hairline)', display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div className="hw-pill-segment" role="tablist" aria-label="Agent mode" style={{ flexShrink: 0 }}>
            {(['ask', 'plan', 'build'] as AgentMode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className={mode === m ? 'active' : ''}
                onClick={() => onModeChange(m)}
                data-testid={`agent-mode-${m}`}
              >
                {m.charAt(0).toUpperCase() + m.slice(1)}
              </button>
            ))}
          </div>

          {sessions.length > 0 && (
            <select
              className="hw-select"
              style={{ flex: 1, minWidth: 0, padding: '4px 8px', fontSize: 11.5 }}
              aria-label="Session history"
              value={activeSessionId ?? ''}
              onChange={(e) => e.target.value && onSelectSession(e.target.value)}
            >
              <option value="">New Session</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          )}
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <select
            className="hw-select"
            style={{ flex: 1, padding: '5px 8px', fontSize: 12 }}
            aria-label="Active model profile"
            value={selectedProfileId ?? ''}
            onChange={(e) => {
              const p = profiles.find((pr) => pr.id === e.target.value);
              if (p) onSelectProvider(p.id, p.modelId);
            }}
            data-testid="select-agent-provider"
          >
            {profiles.length === 0 ? (
              <option value="">Configure a model in Settings...</option>
            ) : (
              profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  [{p.isLocal ? 'Local' : 'Hosted'}] {p.displayName} — {p.modelId}
                </option>
              ))
            )}
          </select>
          <button type="button" className="hw-btn" onClick={() => onOpenSettings('models')}>
            Models
          </button>
        </div>

        {activeProfile && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              className="hw-input hw-mono"
              style={{ flex: 1, minWidth: 0, padding: '4px 8px', fontSize: 11.5 }}
              aria-label="Model ID override"
              placeholder="Model ID..."
              value={selectedModelId}
              onChange={(e) => onModelIdOverride(e.target.value)}
              data-testid="input-agent-model-override"
            />
            {mode === 'build' && workspaceId && (
              <div className="hw-pill-segment" role="group" aria-label="Edit application policy" style={{ flexShrink: 0 }}>
                <button
                  type="button"
                  className={!autoApplyEdits ? 'active' : ''}
                  title="Preview every edit in Diff Review before writing to disk"
                  onClick={() => onToggleAutoApplyEdits(false)}
                  data-testid="btn-policy-review"
                >
                  Review
                </button>
                <button
                  type="button"
                  className={autoApplyEdits ? 'active' : ''}
                  title="Apply Malvek edits automatically to workspace files (always undoable)"
                  onClick={() => onToggleAutoApplyEdits(true)}
                  data-testid="btn-policy-autoapply"
                >
                  Auto-Apply
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Transcript & Proposals */}
      <div className="hw-scroll" style={{ padding: 10 }}>
        {recoveryInterruptedRuns.length > 0 && (
          <div className="hw-banner-warn" style={{ marginBottom: 8 }} data-testid="recovery-banner">
            <strong>Restart Recovery:</strong> {recoveryInterruptedRuns.length} run(s) were interrupted during restart and marked{' '}
            <code>interrupted</code>. Pending commands were not automatically replayed.
          </div>
        )}

        {!workspaceId ? (
          <div className="hw-card" style={{ color: 'var(--hw-text-secondary)' }}>
            Open a repository folder first. You can edit files right away and connect a hosted or local model whenever ready.
          </div>
        ) : messages.length === 0 && !isRunning ? (
          <div className="hw-card" style={{ color: 'var(--hw-text-secondary)', lineHeight: 1.5 }}>
            <div style={{ fontWeight: 600, color: 'var(--hw-text-primary)', marginBottom: 4 }}>
              {mode === 'ask' && 'Ask with file & line citations'}
              {mode === 'plan' && 'Plan ordered multi-file changes'}
              {mode === 'build' && 'Build with reviewable patches & real test execution'}
            </div>
            Select code in the editor or describe a bug below. You can inspect every file sent to the model before clicking Send.
          </div>
        ) : null}

        {messages.map((m) => (
          <div key={m.id} className={`hw-msg ${m.role === 'user' ? 'hw-msg-user' : ''}`} data-testid={`chat-msg-${m.role}`}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ fontSize: 10.5, fontWeight: 650, color: 'var(--hw-text-muted)', textTransform: 'uppercase' }}>
                {m.role === 'user' ? 'You' : agentName}
              </span>
              {activeSessionId && (
                <button
                  type="button"
                  className="hw-btn hw-btn-ghost"
                  style={{ height: 18, fontSize: 10, padding: '0 5px' }}
                  title="Fork conversation from this turn"
                  onClick={() => void onForkAtMessage(m.id)}
                >
                  Fork here
                </button>
              )}
            </div>
            <MessageBody
              content={m.content}
              activeFilePath={activeFilePath}
              onApplySnippet={m.role === 'assistant' ? (code, targetPath) => void onApplyCodeSnippet(code, targetPath) : undefined}
            />
            {m.citations.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 8 }}>
                {m.citations.map((c, idx) => (
                  <button
                    key={`${c.relativePath}:${c.startLine}:${idx}`}
                    type="button"
                    className="hw-badge hw-badge-accent"
                    style={{ cursor: 'pointer' }}
                    onClick={() => onOpenCitation(c.relativePath, c.startLine)}
                  >
                    {c.relativePath}:{c.startLine}
                    {c.endLine > c.startLine ? `-${c.endLine}` : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}

        {/* Live streaming output */}
        {isRunning && (
          <div className="hw-msg" data-testid="malvek-streaming-msg">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <span className="hw-badge hw-badge-accent">
                {activeRun?.status.toUpperCase()} · {activeRun?.modelId}
              </span>
            </div>
            <div>{streamingText || 'Thinking...'}</div>
          </div>
        )}

        {/* Recent Runs Status & Tool Calls */}
        {runs.slice(0, 3).map((r) => {
          const tcs = toolCallsByRun[r.id] ?? [];
          return (
            <div key={r.id} className="hw-card" style={{ fontSize: 11.5 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                <span
                  className={`hw-badge ${
                    r.status === 'completed'
                      ? 'hw-badge-local'
                      : r.status === 'failed'
                        ? 'hw-badge-error'
                        : r.status === 'interrupted' || r.status === 'cancelled'
                          ? 'hw-badge-warn'
                          : 'hw-badge-accent'
                  }`}
                >
                  {r.status.toUpperCase()}
                </span>
                <span style={{ color: 'var(--hw-text-secondary)' }}>
                  {r.providerName} / {r.modelId}
                </span>
                <span style={{ color: 'var(--hw-text-muted)' }}>
                  {r.usage?.known ? `${r.usage.totalTokens ?? '?'} tok` : 'Usage: unknown'}
                </span>
              </div>
              {r.error && (
                <div className="hw-banner-error" style={{ marginTop: 6 }}>
                  <strong>{r.error.code}:</strong> {r.error.message}
                </div>
              )}
              {r.interruptedReason && (
                <div className="hw-banner-warn" style={{ marginTop: 6 }}>
                  {r.interruptedReason}
                </div>
              )}
              {(r.status === 'interrupted' || r.status === 'failed' || r.status === 'cancelled') && !isRunning && (
                <div style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="hw-btn"
                    style={{ height: 24, fontSize: 11 }}
                    onClick={() => void onSend(true, r.prompt)}
                    data-testid={`btn-retry-run-${r.id}`}
                  >
                    <RotateCcw size={11} /> Explicit Retry
                  </button>
                </div>
              )}
              {tcs.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                  {tcs.map((tc) => (
                    <div key={tc.id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span
                        className={`hw-badge ${
                          tc.status === 'denied' || tc.status === 'failed'
                            ? 'hw-badge-error'
                            : tc.status === 'deduplicated'
                              ? 'hw-badge-warn'
                              : 'hw-badge-local'
                        }`}
                      >
                        {tc.toolName}: {tc.status}
                      </span>
                      <span style={{ color: 'var(--hw-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {tc.resultSummary}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}

        {/* Proposed / Applied Multi-File Patches */}
        {proposals.map((p) => (
          <div key={p.id} className="hw-card" data-testid={`proposal-card-${p.id}`}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <FileDiff size={14} style={{ color: 'var(--hw-accent-bright)' }} />
                <span style={{ fontWeight: 600 }}>{p.summary}</span>
              </div>
              <span
                className={`hw-badge ${
                  p.status === 'applied' || p.status === 'partially_applied'
                    ? 'hw-badge-local'
                    : p.status === 'conflict' || p.status === 'rejected'
                      ? 'hw-badge-error'
                      : 'hw-badge-accent'
                }`}
              >
                {p.status}
              </span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 8 }}>
              {p.files.map((f) => (
                <span key={f.relativePath} className="hw-badge hw-mono">
                  {f.relativePath} ({f.hunks.length} hunk{f.hunks.length === 1 ? '' : 's'})
                </span>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="hw-btn"
                onClick={() => onInspectProposal(p)}
                data-testid={`btn-review-proposal-${p.id}`}
              >
                <Eye size={12} /> Review Diff
              </button>
              {(p.status === 'pending' || p.status === 'conflict') && (
                <>
                  <button
                    type="button"
                    className="hw-btn hw-btn-primary"
                    onClick={() => void onApplyProposal(p.id)}
                    data-testid={`btn-apply-proposal-${p.id}`}
                  >
                    <Check size={12} /> Apply
                  </button>
                  <button type="button" className="hw-btn hw-btn-danger" onClick={() => void onRejectProposal(p.id)}>
                    <X size={12} /> Reject
                  </button>
                </>
              )}
              {(p.status === 'applied' || p.status === 'partially_applied') && (
                <>
                  <button
                    type="button"
                    className="hw-btn"
                    onClick={() => void onPreviewRewind(p.id)}
                    data-testid={`btn-preview-rewind-${p.id}`}
                  >
                    <History size={12} /> Preview Rewind
                  </button>
                  <button
                    type="button"
                    className="hw-btn"
                    onClick={() => void onUndoProposal(p.id)}
                    data-testid={`btn-undo-proposal-${p.id}`}
                  >
                    <RotateCcw size={12} /> Undo Agent Edits
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Composer + Outgoing Context Disclosure */}
      <form onSubmit={handleSubmit} className="hw-composer-dock">
        {/* Local-to-Hosted Switch Preview Confirmation */}
        {pendingHostedConfirm && contextPreview && (
          <div className="hw-banner-warn" style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="hosted-switch-warning">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <ShieldAlert size={14} /> Switching Local Session to Hosted Provider
            </div>
            <div>
              Destination: <strong>{contextPreview.destination.providerName}</strong> ({contextPreview.destination.endpointUrl})
              <br />
              Will transmit <strong>{contextPreview.conversationTurnsIncluded}</strong> prior turn(s) and{' '}
              <strong>{contextPreview.included.length}</strong> context item(s):{' '}
              {contextPreview.included
                .map((i) => i.relativePath || i.kind)
                .filter(Boolean)
                .join(', ')}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="hw-btn hw-btn-primary" onClick={() => void handleSubmit()}>
                Confirm & Send to Hosted
              </button>
              <button type="button" className="hw-btn" onClick={() => setPendingHostedConfirm(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Active Selection & Outgoing Context Summary Row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="hw-btn"
            style={{ height: 24, fontSize: 11 }}
            onClick={() => setShowContextDrawer((v) => !v)}
            data-testid="btn-toggle-context-preview"
          >
            <Eye size={11} />
            Context: {contextPreview?.included.length ?? 0} item(s)
            {selection ? ` · Sel ${selection.relativePath}:${selection.startLine}-${selection.endLine}` : ''}
          </button>
          <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>
            → {activeProfile ? `${activeProfile.displayName} (${selectedModelId || activeProfile.modelId})` : 'No model'}
          </span>
        </div>

        {/* Overflow alert */}
        {contextPreview?.overflowed && (
          <div className="hw-banner-warn" style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={13} />
            <span>
              {contextPreview.pinnedOverflowed
                ? 'Pinned selection exceeds context limit. Narrow pinned files before sending.'
                : `${contextPreview.dropped.length} non-pinned item(s) dropped to fit context window.`}
            </span>
          </div>
        )}

        {/* Expandable Outgoing Context Inspector */}
        {showContextDrawer && contextPreview && (
          <div className="hw-card" style={{ margin: 0, maxHeight: 150, overflow: 'auto', fontSize: 11.5 }} data-testid="context-preview-drawer">
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              Outgoing Payload ({contextPreview.totalChars.toLocaleString()} / {contextPreview.budgetChars.toLocaleString()} chars ·{' '}
              {contextPreview.destination.isLocal ? 'Local' : contextPreview.destination.endpointUrl})
            </div>
            {contextPreview.included.map((item) => (
              <div key={item.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 0' }}>
                <span>
                  {item.pinned ? '📌 ' : ''}
                  {item.relativePath ?? item.kind}
                  {item.isDirty ? ` (unsaved v${item.bufferVersion})` : ''}
                </span>
                {item.relativePath && (
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="hw-btn hw-btn-ghost"
                      style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                      onClick={() => onTogglePinFile(item.relativePath!)}
                    >
                      <Pin size={10} /> {pinnedFiles.includes(item.relativePath) ? 'Unpin' : 'Pin'}
                    </button>
                    <button
                      type="button"
                      className="hw-btn hw-btn-ghost"
                      style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                      onClick={() => onToggleExcludeFile(item.relativePath!)}
                    >
                      {excludedFiles.includes(item.relativePath) ? 'Include' : 'Exclude'}
                    </button>
                  </div>
                )}
              </div>
            ))}
            {contextPreview.dropped.length > 0 && (
              <div style={{ marginTop: 6, color: 'var(--hw-warning)' }}>
                Dropped: {contextPreview.dropped.map((d) => d.relativePath ?? d.kind).join(', ')}
              </div>
            )}
          </div>
        )}

        {/* @git, @problems & @file Mention Autocomplete Dropdown */}
        {(() => {
          const match = /(?:^|\s)@([^\s]*)$/.exec(prompt);
          if (!match) return null;
          const q = (match[1] ?? '').toLowerCase();
          const specialMentions = [
            { token: 'git', label: '@git — Attach working-tree Git diff' },
            { token: 'problems', label: '@problems — Attach active TS/JS diagnostics' }
          ].filter((s) => s.token.includes(q));
          const fileSuggestions = workspaceFiles.filter((f) => f.toLowerCase().includes(q)).slice(0, 6);
          if (specialMentions.length === 0 && fileSuggestions.length === 0) return null;
          return (
            <div className="hw-card" style={{ margin: 0, padding: 6 }} data-testid="mention-autocomplete">
              <div style={{ fontSize: 10.5, color: 'var(--hw-text-muted)', marginBottom: 4 }}>
                Attach Context (@git, @problems, or @file)
              </div>
              {specialMentions.map((s) => (
                <button
                  key={s.token}
                  type="button"
                  className="hw-tree-row hw-mono"
                  style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--hw-accent-bright)' }}
                  onClick={() => {
                    const replaced = prompt.replace(/@([^\s]*)$/, `@${s.token} `);
                    onPromptChange(replaced);
                  }}
                >
                  {s.label}
                </button>
              ))}
              {fileSuggestions.map((rel) => (
                <button
                  key={rel}
                  type="button"
                  className="hw-tree-row hw-mono"
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  onClick={() => {
                    const replaced = prompt.replace(/@([^\s]*)$/, `@${rel} `);
                    onPromptChange(replaced);
                    if (!pinnedFiles.includes(rel)) onTogglePinFile(rel);
                  }}
                >
                  @{rel}
                </button>
              ))}
            </div>
          );
        })()}

        {/* Attached Vision Image Chips */}
        {attachedImages.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }} data-testid="attached-images-strip">
            {attachedImages.map((img, idx) => (
              <span key={`${img.name ?? 'img'}-${idx}`} className="hw-badge" style={{ gap: 6 }}>
                <img
                  src={`data:${img.mimeType};base64,${img.dataBase64}`}
                  alt={img.name || 'attachment'}
                  style={{ width: 18, height: 18, borderRadius: 4, objectFit: 'cover' }}
                />
                <span>{img.name || `image-${idx + 1}`}</span>
                <button
                  type="button"
                  className="hw-btn hw-btn-ghost hw-btn-icon"
                  style={{ width: 14, height: 14 }}
                  aria-label="Remove image"
                  onClick={() => onRemoveImage(idx)}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            {activeProfile && !activeProfile.capabilities.imageInput && (
              <span className="hw-badge hw-badge-warn" style={{ fontSize: 10.5 }}>
                Text-only model: image omitted unless vision enabled
              </span>
            )}
          </div>
        )}

        <textarea
          className="hw-textarea"
          rows={3}
          placeholder={
            mode === 'ask'
              ? `Ask ${agentName} about the selected code (@file, @git, @problems)...`
              : mode === 'plan'
                ? `Ask ${agentName} to plan a multi-file change (@file, @git, @problems)...`
                : `Tell ${agentName} what bug to fix or feature to build (@file, @git, @problems)...`
          }
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          data-testid="input-malvek-prompt"
        />

        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result || '');
              const base64 = res.includes(',') ? res.split(',')[1] ?? '' : res;
              if (base64) {
                onAddImage({ name: file.name, mimeType: file.type || 'image/png', dataBase64: base64 });
              }
            };
            reader.readAsDataURL(file);
            e.target.value = '';
          }}
        />

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="hw-btn hw-btn-ghost hw-btn-icon"
              style={{ width: 26, height: 26 }}
              title="Attach screenshot/image (uses model vision capability if enabled)"
              aria-label="Attach image"
              onClick={() => fileInputRef.current?.click()}
              data-testid="btn-attach-image"
            >
              <ImagePlus size={13} />
            </button>
            <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>Ctrl+Enter to send</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {isRunning && (
              <button
                type="button"
                className="hw-btn hw-btn-danger"
                onClick={() => void onStop()}
                data-testid="btn-malvek-stop"
              >
                <Square size={12} /> Stop
              </button>
            )}
            <button
              type="submit"
              className="hw-btn hw-btn-primary"
              disabled={!workspaceId || !selectedProfileId || !prompt.trim() || isRunning}
              data-testid="btn-malvek-send"
            >
              <Send size={12} /> Send
            </button>
          </div>
        </div>
      </form>
    </aside>
  );
};
