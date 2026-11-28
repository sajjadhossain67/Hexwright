import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { AlertCircle, Play, Plus, Sparkles, Square, Terminal as TerminalIcon, X } from 'lucide-react';
import { DiagnosticItem, NamedTask, TaskExecutionResult, ThemeMode } from '@hexwright/contracts';
import { ipc } from '../lib/ipc';

interface TerminalTab {
  id: string;
  label: string;
  xterm: XTerm;
  fit: FitAddon;
  container: HTMLDivElement;
}

interface TerminalPanelProps {
  style?: React.CSSProperties;
  theme: ThemeMode;
  workspaceId: string | null;
  allowedTasks: NamedTask[];
  taskRuns: TaskExecutionResult[];
  diagnostics: DiagnosticItem[];
  onJumpToDiagnostic: (d: DiagnosticItem) => void;
  onSendToMalvek: (text: string, focusPath?: string) => void;
  onRunTask: (taskId?: string, customCommand?: string) => Promise<void>;
  onStopTask: (taskId: string) => Promise<void>;
  terminalEventStreamRef: React.MutableRefObject<((terminalId: string, data: string) => void) | null>;
}

export const TerminalPanel: React.FC<TerminalPanelProps> = ({
  style,
  theme,
  workspaceId,
  allowedTasks,
  taskRuns,
  diagnostics,
  onJumpToDiagnostic,
  onSendToMalvek,
  onRunTask,
  onStopTask,
  terminalEventStreamRef
}) => {
  const [tab, setTab] = useState<'terminal' | 'tasks' | 'problems'>('terminal');
  const [terminals, setTerminals] = useState<Array<{ id: string; label: string }>>([]);
  const [activeTermId, setActiveTermId] = useState<string | null>(null);
  const [customCmd, setCustomCmd] = useState('');
  const hostRef = useRef<HTMLDivElement | null>(null);
  const instancesRef = useRef<Map<string, TerminalTab>>(new Map());
  const counterRef = useRef(0);
  const activeTermIdRef = useRef<string | null>(null);
  activeTermIdRef.current = activeTermId;

  const getTermTheme = (t: ThemeMode) =>
    t === 'glass-light'
      ? {
          background: '#f7f9fc',
          foreground: '#141821',
          cursor: '#8e1f32',
          selectionBackground: 'rgba(142, 31, 50, 0.20)'
        }
      : {
          background: '#0f1217',
          foreground: '#edf0f6',
          cursor: '#c9465b',
          selectionBackground: 'rgba(201, 70, 91, 0.28)'
        };

  useEffect(() => {
    terminalEventStreamRef.current = (id: string, data: string) => {
      const inst = instancesRef.current.get(id);
      inst?.xterm.write(data);
    };
    return () => {
      terminalEventStreamRef.current = null;
    };
  }, [terminalEventStreamRef]);

  useEffect(() => {
    const palette = getTermTheme(theme);
    for (const inst of instancesRef.current.values()) {
      inst.xterm.options.theme = palette;
    }
  }, [theme]);

  const showActiveContainer = (targetId: string | null) => {
    if (!hostRef.current) return;
    for (const [id, inst] of instancesRef.current.entries()) {
      inst.container.style.display = id === targetId ? 'block' : 'none';
      if (id === targetId) {
        try {
          inst.fit.fit();
          void ipc.resizeTerminal(id, inst.xterm.cols, inst.xterm.rows);
        } catch {
          // ignore before layout
        }
      }
    }
  };

  useEffect(() => {
    if (tab === 'terminal') {
      showActiveContainer(activeTermId);
    }
  }, [activeTermId, tab]);

  const createNewTerminalTab = async () => {
    if (!workspaceId || !hostRef.current) return;
    counterRef.current += 1;
    const label = `Shell ${counterRef.current}`;

    const container = document.createElement('div');
    container.style.width = '100%';
    container.style.height = '100%';
    container.style.display = 'block';
    hostRef.current.appendChild(container);

    const xterm = new XTerm({
      fontSize: 12.5,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      cursorBlink: true,
      theme: getTermTheme(theme)
    });
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(container);
    fit.fit();

    const cols = Math.max(40, xterm.cols || 90);
    const rows = Math.max(8, xterm.rows || 14);
    const created = await ipc.createTerminal(workspaceId, cols, rows);

    instancesRef.current.set(created.terminalId, { id: created.terminalId, label, xterm, fit, container });
    xterm.onData((data) => {
      void ipc.writeTerminal(created.terminalId, data);
    });

    setTerminals((prev) => [...prev, { id: created.terminalId, label }]);
    setActiveTermId(created.terminalId);
    showActiveContainer(created.terminalId);
  };

  const closeTerminalTab = async (id: string) => {
    const inst = instancesRef.current.get(id);
    if (inst) {
      inst.xterm.dispose();
      inst.container.remove();
      instancesRef.current.delete(id);
    }
    await ipc.killTerminal(id).catch(() => {});
    setTerminals((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (activeTermIdRef.current === id) {
        setActiveTermId(next[next.length - 1]?.id ?? null);
      }
      return next;
    });
  };

  useEffect(() => {
    if (!hostRef.current) return;
    const obs = new ResizeObserver(() => {
      const id = activeTermIdRef.current;
      if (!id) return;
      const inst = instancesRef.current.get(id);
      if (!inst) return;
      try {
        inst.fit.fit();
        void ipc.resizeTerminal(id, inst.xterm.cols, inst.xterm.rows);
      } catch {
        // ignore resize before open
      }
    });
    obs.observe(hostRef.current);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (workspaceId && tab === 'terminal' && instancesRef.current.size === 0) {
      void createNewTerminalTab();
    }
  }, [workspaceId, tab]);

  const handleRunCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customCmd.trim()) return;
    await onRunTask(undefined, customCmd.trim());
    setCustomCmd('');
  };

  return (
    <section className="hw-glass-pane hw-bottom-pane" style={style} aria-label="Terminal and task output">
      <div className="hw-pane-header">
        <div className="hw-pill-segment" role="tablist" aria-label="Bottom panel tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'terminal'}
            className={tab === 'terminal' ? 'active' : ''}
            onClick={() => setTab('terminal')}
            data-testid="bottom-tab-terminal"
          >
            <TerminalIcon size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            Developer Terminal ({terminals.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tasks'}
            className={tab === 'tasks' ? 'active' : ''}
            onClick={() => setTab('tasks')}
            data-testid="bottom-tab-tasks"
          >
            Agent Task Output ({taskRuns.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'problems'}
            className={tab === 'problems' ? 'active' : ''}
            onClick={() => setTab('problems')}
            data-testid="bottom-tab-problems"
          >
            Problems ({diagnostics.length})
          </button>
        </div>

        <div style={{ display: 'flex', gap: 4, alignItems: 'center', overflowX: 'auto' }}>
          {tab === 'terminal' && workspaceId && (
            <>
              {terminals.map((t) => (
                <div
                  key={t.id}
                  className={`hw-tab ${activeTermId === t.id ? 'active' : ''}`}
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => setActiveTermId(t.id)}
                  data-testid={`term-tab-${t.label}`}
                >
                  <span>{t.label}</span>
                  <button
                    type="button"
                    className="hw-btn hw-btn-ghost hw-btn-icon"
                    style={{ width: 15, height: 15 }}
                    aria-label={`Close ${t.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeTerminalTab(t.id);
                    }}
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="hw-btn"
                style={{ height: 24, fontSize: 11.5 }}
                onClick={() => {
                  const inst = activeTermId ? instancesRef.current.get(activeTermId) : null;
                  const sel = inst?.xterm.getSelection()?.trim();
                  if (sel) {
                    onSendToMalvek(`Investigate this selected terminal output:\n\`\`\`\n${sel}\n\`\`\``);
                  } else {
                    onSendToMalvek('Help me diagnose the recent output in my developer terminal.');
                  }
                }}
                data-testid="btn-send-terminal-to-malvek"
              >
                <Sparkles size={11} style={{ color: 'var(--hw-accent-bright)' }} /> Send to Malvek
              </button>
              <button
                type="button"
                className="hw-btn"
                style={{ height: 24, fontSize: 11.5 }}
                onClick={() => void createNewTerminalTab()}
                data-testid="btn-new-terminal"
              >
                <Plus size={12} /> New Shell
              </button>
            </>
          )}
        </div>
      </div>

      {/* Multi-Terminal Host (stays mounted to preserve every open PTY session) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: tab === 'terminal' ? 'flex' : 'none',
          flexDirection: 'column',
          padding: 6,
          background: theme === 'glass-light' ? '#f7f9fc' : '#0f1217'
        }}
      >
        {!workspaceId ? (
          <div style={{ padding: 12, color: 'var(--hw-text-muted)' }}>Open a workspace folder to start an interactive terminal.</div>
        ) : (
          <div ref={hostRef} style={{ flex: 1, minHeight: 0, width: '100%' }} data-testid="xterm-container" />
        )}
      </div>

      {/* Agent Task Output (isolated from Developer Terminal) */}
      {tab === 'tasks' && (
        <div className="hw-scroll" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            {allowedTasks.map((t) => (
              <button
                key={t.id}
                type="button"
                className="hw-btn"
                onClick={() => void onRunTask(t.id)}
                data-testid={`btn-run-task-${t.name}`}
              >
                <Play size={11} /> {t.name}
              </button>
            ))}
            <form onSubmit={handleRunCustom} style={{ display: 'flex', gap: 4, flex: 1, minWidth: 220 }}>
              <input
                className="hw-input hw-mono"
                placeholder="Run verification command (e.g. npm test)..."
                value={customCmd}
                onChange={(e) => setCustomCmd(e.target.value)}
              />
              <button type="submit" className="hw-btn hw-btn-primary" disabled={!workspaceId || !customCmd.trim()}>
                Run
              </button>
            </form>
          </div>

          {taskRuns.length === 0 ? (
            <div style={{ color: 'var(--hw-text-muted)', padding: 6 }}>
              No automated task runs yet. Agent verification tasks execute in a sanitized environment with network disabled by default.
            </div>
          ) : (
            taskRuns.map((t) => (
              <div key={t.id} className="hw-card" data-testid={`task-run-${t.id}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span
                      className={`hw-badge ${
                        t.status === 'passed'
                          ? 'hw-badge-local'
                          : t.status === 'failed'
                            ? 'hw-badge-error'
                            : t.status === 'running'
                              ? 'hw-badge-accent'
                              : 'hw-badge-warn'
                      }`}
                    >
                      {t.status.toUpperCase()} {t.exitCode !== null ? `(exit ${t.exitCode})` : ''}
                    </span>
                    <span style={{ fontWeight: 600 }}>{t.taskName}</span>
                    <span className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-secondary)' }}>
                      {[t.command, ...t.args].join(' ')}
                    </span>
                    <span className="hw-badge">{t.networkDisabled ? 'Network Off' : 'Network Allowed'}</span>
                    <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>{t.durationMs}ms</span>
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {t.status === 'failed' && (
                      <button
                        type="button"
                        className="hw-btn"
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() =>
                          onSendToMalvek(
                            `Fix failing task "${t.taskName}" (exit ${t.exitCode}):\n\`\`\`\n${(t.stdout + '\n' + t.stderr).slice(-2000)}\n\`\`\``
                          )
                        }
                      >
                        <Sparkles size={11} /> Send to Malvek
                      </button>
                    )}
                    {t.status === 'running' && (
                      <button type="button" className="hw-btn hw-btn-danger" onClick={() => void onStopTask(t.id)}>
                        <Square size={11} /> Stop
                      </button>
                    )}
                  </div>
                </div>
                <div style={{ fontSize: 11, color: 'var(--hw-text-muted)', marginBottom: 4 }}>
                  cwd: {t.cwd} | runner: {t.isolationMode}
                </div>
                {(t.stdout || t.stderr) && (
                  <pre
                    className="hw-mono"
                    style={{
                      margin: 0,
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--hw-editor-surface)',
                      fontSize: 11.5,
                      maxHeight: 160,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap'
                    }}
                  >
                    {t.stdout}
                    {t.stderr ? `\n${t.stderr}` : ''}
                    {t.truncated ? '\n[Output truncated at runner limit]' : ''}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* TypeScript / JavaScript Diagnostics */}
      {tab === 'problems' && (
        <div className="hw-scroll" style={{ padding: 8 }}>
          {diagnostics.length === 0 ? (
            <div style={{ padding: 8, color: 'var(--hw-text-muted)' }}>No diagnostics detected in open files.</div>
          ) : (
            diagnostics.map((d, idx) => (
              <div key={`${d.relativePath}:${d.startLine}:${d.code}:${idx}`} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="hw-tree-row"
                  onClick={() => onJumpToDiagnostic(d)}
                >
                  <AlertCircle
                    size={13}
                    style={{ color: d.severity === 'error' ? 'var(--hw-error)' : 'var(--hw-warning)', flexShrink: 0 }}
                  />
                  <span className="hw-badge">{d.severity.toUpperCase()}</span>
                  <span style={{ fontWeight: 600 }}>
                    {d.relativePath}:{d.startLine}:{d.startColumn}
                  </span>
                  <span style={{ color: 'var(--hw-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {d.message} (TS{d.code})
                  </span>
                </button>
                <button
                  type="button"
                  className="hw-btn"
                  style={{ height: 22, fontSize: 10.5 }}
                  onClick={() =>
                    onSendToMalvek(
                      `Fix diagnostic TS${d.code} at ${d.relativePath}:${d.startLine}:${d.startColumn}: ${d.message}`,
                      d.relativePath
                    )
                  }
                  data-testid={`btn-send-diag-${idx}`}
                >
                  <Sparkles size={10} /> Send to Malvek
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
};
