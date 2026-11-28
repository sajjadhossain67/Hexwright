import React, { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  FileText,
  Globe,
  Inbox,
  MessageSquarePlus,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  X
} from 'lucide-react';
import {
  ArtifactRecord,
  BackgroundTask,
  BrowserVerificationRecord,
  MissedRunPolicy,
  ProviderProfile,
  ScheduledJob,
  WorkspaceCustomizationSummary,
  WorkspaceSettings
} from '@hexwright/contracts';
import { ipc } from '../lib/ipc';

interface AgentManagerModalProps {
  open: boolean;
  workspace: WorkspaceSettings | null;
  profiles: ProviderProfile[];
  selectedProfileId: string | null;
  selectedModelId: string;
  onClose: () => void;
  onAfterApplyTask: () => Promise<void>;
}

export const AgentManagerModal: React.FC<AgentManagerModalProps> = ({
  open,
  workspace,
  profiles,
  selectedProfileId,
  selectedModelId,
  onClose,
  onAfterApplyTask
}) => {
  const [tab, setTab] = useState<'inbox' | 'artifacts' | 'browser' | 'automation'>('inbox');
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  const [browserRuns, setBrowserRuns] = useState<BrowserVerificationRecord[]>([]);
  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [custom, setCustom] = useState<WorkspaceCustomizationSummary | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // New Worktree/Specialist Task Form
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPrompt, setTaskPrompt] = useState('');
  const [taskRole, setTaskRole] = useState<'builder' | 'reviewer'>('builder');
  const [steerDrafts, setSteerDrafts] = useState<Record<string, string>>({});

  // Artifact Comment Form
  const [commentAnchor, setCommentAnchor] = useState<Record<string, string>>({});
  const [commentBody, setCommentBody] = useState<Record<string, string>>({});

  // Browser Verification Form
  const [previewUrl, setPreviewUrl] = useState('http://127.0.0.1:4173');
  const [assertSelector, setAssertSelector] = useState('body');
  const [assertExpected, setAssertExpected] = useState('');
  const [browserBusy, setBrowserBusy] = useState(false);

  // Scheduled Job Form
  const [jobName, setJobName] = useState('');
  const [jobKind, setJobKind] = useState<'test' | 'build' | 'review'>('test');
  const [jobCmd, setJobCmd] = useState('npm test');
  const [jobInterval, setJobInterval] = useState(60);
  const [jobPolicy, setJobPolicy] = useState<MissedRunPolicy>('run-once');

  // MCP Server Form
  const [mcpName, setMcpName] = useState('');
  const [mcpCmd, setMcpCmd] = useState('node');
  const [mcpArgs, setMcpArgs] = useState('');

  const refreshAll = async () => {
    const [t, a, j] = await Promise.all([
      ipc.listInboxTasks(),
      ipc.listArtifacts(workspace ? { workspaceId: workspace.id } : undefined),
      ipc.listScheduledJobs()
    ]);
    setTasks(t);
    setArtifacts(a);
    setJobs(j);
    if (workspace) {
      const [b, c] = await Promise.all([
        ipc.listBrowserVerifications(workspace.id),
        ipc.getCustomization(workspace.id)
      ]);
      setBrowserRuns(b);
      setCustom(c);
    }
  };

  useEffect(() => {
    if (open) {
      setFeedback(null);
      void refreshAll();
    }
  }, [open, workspace?.id]);

  if (!open) return null;

  const activeProfile = profiles.find((p) => p.id === selectedProfileId) ?? profiles[0] ?? null;

  return (
    <div className="hw-modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Agent Manager & Workflows">
      <div className="hw-modal" style={{ width: 'min(1040px, 95vw)' }} onClick={(e) => e.stopPropagation()} data-testid="agent-manager-modal">
        <div className="hw-pane-header" style={{ padding: '12px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Inbox size={16} style={{ color: 'var(--hw-accent-bright)' }} /> Agent Manager
            </span>
            <div className="hw-pill-segment" role="tablist">
              <button type="button" className={tab === 'inbox' ? 'active' : ''} onClick={() => setTab('inbox')} data-testid="am-tab-inbox">
                Task Inbox ({tasks.length})
              </button>
              <button type="button" className={tab === 'artifacts' ? 'active' : ''} onClick={() => setTab('artifacts')} data-testid="am-tab-artifacts">
                Artifacts ({artifacts.length})
              </button>
              <button type="button" className={tab === 'browser' ? 'active' : ''} onClick={() => setTab('browser')} data-testid="am-tab-browser">
                Browser Verify ({browserRuns.length})
              </button>
              <button type="button" className={tab === 'automation' ? 'active' : ''} onClick={() => setTab('automation')} data-testid="am-tab-automation">
                Jobs, Trust, Skills & MCP
              </button>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="hw-btn hw-btn-icon" aria-label="Refresh" onClick={() => void refreshAll()}>
              <RefreshCw size={13} />
            </button>
            <button type="button" className="hw-btn hw-btn-ghost hw-btn-icon" aria-label="Close" onClick={onClose} data-testid="btn-close-agent-manager">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="hw-scroll" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {feedback && (
            <div className={feedback.startsWith('Error:') ? 'hw-banner-error' : 'hw-card'} style={{ fontSize: 12 }}>
              {feedback}
            </div>
          )}

          {/* TAB 1: Cross-Project Worktree Task Inbox */}
          {tab === 'inbox' && (
            <>
              <form
                className="hw-card"
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!workspace || !activeProfile || !taskTitle.trim() || !taskPrompt.trim()) return;
                  setFeedback(null);
                  try {
                    await ipc.startInboxTask({
                      workspaceId: workspace.id,
                      title: taskTitle.trim(),
                      prompt: taskPrompt.trim(),
                      role: taskRole,
                      providerProfileId: activeProfile.id,
                      modelId: selectedModelId || activeProfile.modelId
                    });
                    setTaskTitle('');
                    setTaskPrompt('');
                    setFeedback(`Started ${taskRole} task in background (${taskRole === 'builder' ? 'isolated Git worktree' : 'read-only specialist'}).`);
                    await refreshAll();
                  } catch (err) {
                    setFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
              >
                <div style={{ fontWeight: 600 }}>Launch Parallel Worktree Task or Specialist Subagent</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 180px', gap: 8 }}>
                  <input
                    className="hw-input"
                    placeholder="Task title (e.g. Build CSV export for filtered rows)"
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    data-testid="input-inbox-task-title"
                  />
                  <select className="hw-select" value={taskRole} onChange={(e) => setTaskRole(e.target.value as 'builder' | 'reviewer')}>
                    <option value="builder">Builder (Git Worktree)</option>
                    <option value="reviewer">Reviewer (Read-Only)</option>
                  </select>
                </div>
                <textarea
                  className="hw-textarea"
                  rows={2}
                  placeholder="Describe the task..."
                  value={taskPrompt}
                  onChange={(e) => setTaskPrompt(e.target.value)}
                  data-testid="input-inbox-task-prompt"
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 11.5, color: 'var(--hw-text-muted)' }}>
                    Model: {activeProfile ? `${activeProfile.displayName} / ${selectedModelId || activeProfile.modelId}` : 'Configure a model first'}
                  </span>
                  <button
                    type="submit"
                    className="hw-btn hw-btn-primary"
                    disabled={!workspace || !activeProfile || !taskTitle.trim() || !taskPrompt.trim()}
                    data-testid="btn-launch-inbox-task"
                  >
                    <Play size={12} /> Launch Task
                  </button>
                </div>
              </form>

              {tasks.length === 0 ? (
                <div className="hw-card" style={{ color: 'var(--hw-text-muted)' }}>No background tasks yet across projects.</div>
              ) : (
                tasks.map((t) => (
                  <div key={t.id} className="hw-card" data-testid={`inbox-task-${t.id}`}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          className={`hw-badge ${
                            t.status === 'completed' || t.status === 'applied'
                              ? 'hw-badge-local'
                              : t.status === 'failed'
                                ? 'hw-badge-error'
                                : t.status === 'running'
                                  ? 'hw-badge-accent'
                                  : 'hw-badge-warn'
                          }`}
                        >
                          {t.status.toUpperCase()}
                        </span>
                        <strong>{t.title}</strong>
                        <span className="hw-badge">{t.workspaceName}</span>
                        <span className="hw-badge">{t.role}</span>
                        {t.baseRevision && <span className="hw-badge hw-mono">@{t.baseRevision.slice(0, 7)}</span>}
                        {t.worktreeBranch && <span className="hw-badge hw-mono">{t.worktreeBranch}</span>}
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {t.status === 'running' && (
                          <button type="button" className="hw-btn hw-btn-danger" onClick={() => void ipc.stopInboxTask(t.id).then(refreshAll)}>
                            <Square size={11} /> Stop
                          </button>
                        )}
                        {t.status === 'completed' && t.proposalId && (
                          <button
                            type="button"
                            className="hw-btn hw-btn-primary"
                            onClick={async () => {
                              const res = await ipc.applyInboxTask(t.id);
                              if (res.conflicts.length > 0) {
                                setFeedback(`Error: Merge conflict in ${res.conflicts.map((c) => c.relativePath).join(', ')} — open proposal diff to resolve.`);
                              } else {
                                setFeedback(`Applied worktree changes from "${t.title}".`);
                                await onAfterApplyTask();
                              }
                              await refreshAll();
                            }}
                          >
                            <Check size={11} /> Apply
                          </button>
                        )}
                        {(t.status === 'completed' || t.status === 'failed') && (
                          <button type="button" className="hw-btn" onClick={() => void ipc.discardInboxTask(t.id).then(refreshAll)}>
                            Discard
                          </button>
                        )}
                      </div>
                    </div>

                    {t.summary && (
                      <div style={{ marginTop: 6, fontSize: 12, color: 'var(--hw-text-secondary)', whiteSpace: 'pre-wrap' }}>
                        {t.summary.slice(0, 360)}
                      </div>
                    )}

                    {/* Mid-run steering / queued follow-up */}
                    <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                      <input
                        className="hw-input"
                        placeholder="Send mid-run steering note or follow-up comment..."
                        value={steerDrafts[t.id] ?? ''}
                        onChange={(e) => setSteerDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="hw-btn"
                        disabled={!steerDrafts[t.id]?.trim()}
                        onClick={async () => {
                          await ipc.steerInboxTask(t.id, steerDrafts[t.id]!.trim(), 'steering');
                          setSteerDrafts((prev) => ({ ...prev, [t.id]: '' }));
                          setFeedback(`Queued steering note for "${t.title}".`);
                          await refreshAll();
                        }}
                      >
                        Steer
                      </button>
                    </div>
                  </div>
                ))
              )}
            </>
          )}

          {/* TAB 2: Versioned Artifacts & Anchored Feedback */}
          {tab === 'artifacts' && (
            <>
              {artifacts.length === 0 ? (
                <div className="hw-card" style={{ color: 'var(--hw-text-muted)' }}>
                  No versioned plans, diffs, or walkthroughs stored yet. Launch a task or run Plan mode to create versioned artifacts.
                </div>
              ) : (
                artifacts.map((art) => (
                  <div key={art.id} className="hw-card" data-testid={`artifact-${art.id}`}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <FileText size={14} style={{ color: 'var(--hw-accent-bright)' }} />
                        <strong>{art.title}</strong>
                        <span className="hw-badge hw-badge-accent">{art.kind} v{art.version}</span>
                        {art.linkedDiffId && <span className="hw-badge hw-mono">diff:{art.linkedDiffId.slice(0, 10)}</span>}
                        {art.linkedBrowserRunId && <span className="hw-badge hw-badge-local">browser-verified</span>}
                      </div>
                      <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>{art.createdAt}</span>
                    </div>
                    <pre className="hw-mono" style={{ margin: 0, padding: 8, borderRadius: 8, background: 'var(--hw-editor-surface)', fontSize: 11.5, maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                      {art.content}
                    </pre>
                    {art.comments.length > 0 && (
                      <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {art.comments.map((c) => (
                          <div key={c.id} style={{ fontSize: 11.5, padding: '4px 8px', borderRadius: 6, background: 'var(--hw-glass-subtle)' }}>
                            <span className="hw-badge">{c.anchor}</span> {c.body}{' '}
                            {c.resolvedInVersion && <span className="hw-badge hw-badge-local">Resolved in v{c.resolvedInVersion}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                    <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr auto', gap: 6, marginTop: 8 }}>
                      <input
                        className="hw-input hw-mono"
                        placeholder="Anchor (e.g. step-2)"
                        value={commentAnchor[art.id] ?? 'plan-item-1'}
                        onChange={(e) => setCommentAnchor((p) => ({ ...p, [art.id]: e.target.value }))}
                      />
                      <input
                        className="hw-input"
                        placeholder="Anchored comment to revise this artifact & steer run..."
                        value={commentBody[art.id] ?? ''}
                        onChange={(e) => setCommentBody((p) => ({ ...p, [art.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="hw-btn hw-btn-primary"
                        disabled={!commentBody[art.id]?.trim()}
                        onClick={async () => {
                          const res = await ipc.commentOnArtifact(
                            art.id,
                            commentAnchor[art.id]?.trim() || 'plan-item-1',
                            commentBody[art.id]!.trim(),
                            true
                          );
                          setCommentBody((p) => ({ ...p, [art.id]: '' }));
                          setFeedback(
                            res.revisedArtifact
                              ? `Recorded anchored comment and created ${res.revisedArtifact.kind} v${res.revisedArtifact.version}.`
                              : 'Recorded anchored comment.'
                          );
                          await refreshAll();
                        }}
                      >
                        <MessageSquarePlus size={12} /> Comment & Revise
                      </button>
                    </div>
                  </div>
                ))
              )}
            </>
          )}

          {/* TAB 3: Playwright Browser Verification */}
          {tab === 'browser' && (
            <>
              <form
                className="hw-card"
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!workspace || !previewUrl.trim()) return;
                  setBrowserBusy(true);
                  setFeedback(null);
                  try {
                    const actions = assertExpected.trim()
                      ? [{ type: 'assert_text' as const, selector: assertSelector.trim() || 'body', expected: assertExpected.trim() }]
                      : [{ type: 'assert_visible' as const, selector: assertSelector.trim() || 'body' }];
                    const rec = await ipc.verifyBrowser({
                      workspaceId: workspace.id,
                      url: previewUrl.trim(),
                      actions
                    });
                    setFeedback(`Browser verification ${rec.status.toUpperCase()} (${rec.durationMs}ms, ${rec.consoleErrors.length} console errors).`);
                    await refreshAll();
                  } catch (err) {
                    setFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
                  } finally {
                    setBrowserBusy(false);
                  }
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                  <Globe size={14} style={{ color: 'var(--hw-accent-bright)' }} /> Playwright Project Preview Verification (Works Offline on Localhost)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px 1fr auto', gap: 6 }}>
                  <input className="hw-input hw-mono" placeholder="http://127.0.0.1:4173" value={previewUrl} onChange={(e) => setPreviewUrl(e.target.value)} />
                  <input className="hw-input hw-mono" placeholder="CSS selector" value={assertSelector} onChange={(e) => setAssertSelector(e.target.value)} />
                  <input className="hw-input" placeholder="Expected visible text (optional)" value={assertExpected} onChange={(e) => setAssertExpected(e.target.value)} />
                  <button type="submit" className="hw-btn hw-btn-primary" disabled={!workspace || browserBusy}>
                    {browserBusy ? 'Verifying...' : 'Run Check'}
                  </button>
                </div>
              </form>

              {browserRuns.map((br) => (
                <div key={br.id} className="hw-card">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className={`hw-badge ${br.status === 'passed' ? 'hw-badge-local' : 'hw-badge-error'}`}>{br.status.toUpperCase()}</span>
                      <span className="hw-mono" style={{ fontSize: 12 }}>{br.url}</span>
                      {br.revision && <span className="hw-badge hw-mono">@{br.revision}</span>}
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>{br.durationMs}ms</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--hw-text-secondary)' }}>
                    Assertions: {br.assertions.filter((a) => a.passed).length}/{br.assertions.length} passed · Console errors: {br.consoleErrors.length}
                    {br.screenshotPath ? ` · Screenshot: ${br.screenshotPath}` : ''}
                  </div>
                </div>
              ))}
            </>
          )}

          {/* TAB 4: Scheduled Jobs, Workspace Trust, Skills, Hooks & MCP */}
          {tab === 'automation' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              {/* Left: Scheduled Repeatable Jobs */}
              <div className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Clock size={14} /> Repeatable Scheduled Jobs
                  </strong>
                  <button
                    type="button"
                    className="hw-btn"
                    style={{ height: 24, fontSize: 11 }}
                    onClick={async () => {
                      const execs = await ipc.tickScheduledJobs();
                      setFeedback(`Scheduler tick ran ${execs.length} due occurrence(s).`);
                      await refreshAll();
                    }}
                  >
                    Run Due Now
                  </button>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px', gap: 6 }}>
                  <input className="hw-input" placeholder="Job name" value={jobName} onChange={(e) => setJobName(e.target.value)} />
                  <select className="hw-select" value={jobKind} onChange={(e) => setJobKind(e.target.value as 'test' | 'build' | 'review')}>
                    <option value="test">Test</option>
                    <option value="build">Build</option>
                    <option value="review">Review</option>
                  </select>
                </div>
                <input className="hw-input hw-mono" placeholder="Command or review prompt" value={jobCmd} onChange={(e) => setJobCmd(e.target.value)} />
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 6 }}>
                  <input type="number" className="hw-input" value={jobInterval} onChange={(e) => setJobInterval(Number(e.target.value))} title="Interval minutes" />
                  <select className="hw-select" value={jobPolicy} onChange={(e) => setJobPolicy(e.target.value as MissedRunPolicy)}>
                    <option value="run-once">Missed: Run Once</option>
                    <option value="skip">Missed: Skip</option>
                    <option value="catch-up">Missed: Catch Up</option>
                  </select>
                  <button
                    type="button"
                    className="hw-btn hw-btn-primary"
                    disabled={!workspace || !jobName.trim() || !jobCmd.trim()}
                    onClick={async () => {
                      if (!workspace) return;
                      await ipc.saveScheduledJob({
                        workspaceId: workspace.id,
                        name: jobName.trim(),
                        jobKind,
                        promptOrCommand: jobCmd.trim(),
                        providerProfileId: activeProfile?.id ?? null,
                        modelId: selectedModelId || activeProfile?.modelId || null,
                        intervalMinutes: jobInterval,
                        missedRunPolicy: jobPolicy,
                        enabled: true
                      });
                      setJobName('');
                      await refreshAll();
                    }}
                  >
                    <Plus size={12} /> Save
                  </button>
                </div>

                {jobs.map((j) => (
                  <div key={j.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 0', borderTop: '1px solid var(--hw-border)' }}>
                    <div style={{ fontSize: 11.5 }}>
                      <strong>{j.name}</strong> ({j.jobKind} · every {j.intervalMinutes}m · {j.missedRunPolicy})
                      {j.lastOutcome && <div style={{ color: 'var(--hw-text-muted)' }}>Last: {j.lastOutcome.slice(0, 80)}</div>}
                    </div>
                    <button type="button" className="hw-btn hw-btn-danger hw-btn-icon" style={{ width: 24, height: 24 }} onClick={() => void ipc.deleteScheduledJob(j.id).then(refreshAll)}>
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))}
              </div>

              {/* Right: Workspace Trust, Scoped Instructions, Skills, Hooks, MCP */}
              <div className="hw-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <ShieldCheck size={14} /> Project Customization & Trust
                  </strong>
                  {workspace && custom && (
                    <label className="hw-badge" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={custom.trusted}
                        onChange={async (e) => {
                          await ipc.setWorkspaceTrust(workspace.id, e.target.checked);
                          await refreshAll();
                        }}
                        data-testid="toggle-workspace-trust"
                      />
                      Workspace Trusted
                    </label>
                  )}
                </div>

                {custom && (
                  <>
                    <div style={{ fontSize: 11.5 }}>
                      <strong>Scoped Instructions ({custom.instructions.length}):</strong>{' '}
                      {custom.instructions.map((i) => `${i.origin} [${i.scope}]`).join(', ') || 'None'}
                    </div>
                    <div style={{ fontSize: 11.5 }}>
                      <strong>Skills ({custom.skills.length}):</strong>{' '}
                      {custom.skills.map((s) => `${s.name} (${s.originPath})`).join(', ') || 'None'}
                    </div>
                    <div style={{ fontSize: 11.5 }}>
                      <strong>Lifecycle Hooks ({custom.hooks.length}):</strong>
                      {custom.hooks.map((h) => (
                        <label key={h.id} style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                          <input
                            type="checkbox"
                            checked={h.enabled}
                            onChange={async (e) => {
                              if (!workspace) return;
                              await ipc.setHookEnabled(workspace.id, h.id, e.target.checked);
                              await refreshAll();
                            }}
                          />
                          <span className="hw-mono">{h.id}</span> ({h.event}) — {h.command}
                        </label>
                      ))}
                    </div>

                    <div style={{ borderTop: '1px solid var(--hw-border)', paddingTop: 8 }}>
                      <strong style={{ fontSize: 11.5 }}>MCP Servers ({custom.mcpServers.length})</strong>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 1fr auto', gap: 4, marginTop: 6 }}>
                        <input className="hw-input" placeholder="Name" value={mcpName} onChange={(e) => setMcpName(e.target.value)} />
                        <input className="hw-input hw-mono" placeholder="node" value={mcpCmd} onChange={(e) => setMcpCmd(e.target.value)} />
                        <input className="hw-input hw-mono" placeholder="server.mjs" value={mcpArgs} onChange={(e) => setMcpArgs(e.target.value)} />
                        <button
                          type="button"
                          className="hw-btn hw-btn-primary"
                          disabled={!workspace || !mcpName.trim() || !mcpCmd.trim()}
                          onClick={async () => {
                            if (!workspace) return;
                            await ipc.saveMcpServer({
                              workspaceId: workspace.id,
                              name: mcpName.trim(),
                              command: mcpCmd.trim(),
                              args: mcpArgs.trim().split(/\s+/).filter(Boolean),
                              env: {},
                              enabled: true
                            });
                            setMcpName('');
                            setMcpArgs('');
                            await refreshAll();
                          }}
                        >
                          Add
                        </button>
                      </div>
                      {custom.mcpServers.map((s) => (
                        <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4, fontSize: 11.5 }}>
                          <span className="hw-mono">{s.name}: {s.command} {s.args.join(' ')}</span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="hw-btn"
                              style={{ height: 22, fontSize: 10.5 }}
                              onClick={async () => {
                                if (!workspace) return;
                                try {
                                  const tools = await ipc.listMcpTools(workspace.id, s.id);
                                  setFeedback(`MCP "${s.name}" tools: ${tools.map((x) => x.name).join(', ') || 'none'}`);
                                } catch (err) {
                                  setFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
                                }
                              }}
                            >
                              Probe
                            </button>
                            <button type="button" className="hw-btn hw-btn-danger hw-btn-icon" style={{ width: 22, height: 22 }} onClick={() => void ipc.deleteMcpServer(s.id).then(refreshAll)}>
                              <Trash2 size={10} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
